import { calendarSenders, calendarSenderValue } from '../utils/calendarSenders.ts';
import { useCalendarColorPreview } from './accountUi/calendarPreview.ts';
import { readableText } from './accountUi/model.ts';
import { safeHttpUrl } from '../utils/contactLinks.ts';
import { calendarDescriptionBody } from '../utils/richText.ts';
import { readStoredCalendarView, storeCalendarView } from '../utils/calendarPreferences.ts';
import { openDeepLinkMessage } from '../utils/gtd.ts';
import type { GtdThread } from '../utils/gtd.ts';
import MobileFloatingAction from './MobileFloatingAction.tsx';
import { localizeContactCalendar, localizeContactEvent } from '../utils/contactDateLabels.ts';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { CalendarViewEvent, CalendarEventForm } from './calendarView.ts';
import { api, isAbortError } from '../utils/api.ts';
import { useStore } from '../store/index.ts';
import { useMobile } from '../hooks/useMobile.ts';
import { calendarVisibleRange, centeredScrollLeft, createDayEventsResolver, eventPayload, layoutAllDayEvents, layoutTimedEvents, monthRange, recurrenceFormFromStored, shiftCalendarAnchor, toDateTimeLocal, toggleAllDayTimes, weekFocusIndex, weekRange, workHoursGeometry } from './calendarView.ts';
import CalendarSidebar from './CalendarSidebar.tsx';
import CalendarDeleteScopeDialog from './CalendarDeleteScopeDialog.tsx';
import { createInvitationOperationController } from './calendarInvitationRetry.ts';
import CalendarContextMenu from './CalendarContextMenu.tsx';
import CalendarAgenda from './CalendarAgenda.tsx';
import MessageBodyRenderer from './MessageBodyRenderer.tsx';
import RichTextEditor from './RichTextEditor.tsx';
import { Button, Dialog, PanelResizeHandle } from './ui.tsx';
import { MobileModuleHeader, HeaderAction } from './MobileModuleHeader.tsx';
import { useCompactLayout } from '../hooks/useCompactLayout.ts';
import { applyAgendaWidth, beginAgendaResize, beginPanelResize, readAgendaWidth } from '../utils/panelWidth.ts';
import './calendar.css';
import type { StoreMessageRow, StoreState } from '../store/index.ts';
import { toAppError } from '../utils/errors.ts';

/** The add/edit dialog's form state: the payload fields plus the dialog mode and event identity. */
type CalendarEventFormState = CalendarEventForm & {
  mode: 'create' | 'edit';
  id?: string;
  calendarId: string;
  attendees: string[];
  cancellationDelivery?: { outboxId: string; status: string | null; lastError?: string | null } | null;
};

/** A calendar event as the read-only preview dialog reads it. */
interface CalendarEventPreview {
  read_only?: boolean;
  source?: string | null;
  source_account_id?: string | null;
  source_folder?: string | null;
  source_message_id?: string | null;
  all_day?: boolean;
  starts_at?: string | number | Date | null;
  ends_at?: string | number | Date | null;
  location?: string | null;
  url?: string | null;
  organizer?: string | null;
  attendees?: string[] | null;
  [key: string]: unknown;
}

/** A view event plus the form-facing string fields its index signature would hide. */
interface CalendarFormEvent extends CalendarViewEvent {
  description?: string | null;
  url?: string | null;
  organizer?: string | null;
  invite_account_id?: string | null;
}

/** The identity of the event (or occurrence) a delete acts on. */
interface CalendarDeleteTarget {
  id: string;
  calendarId: string;
  recurrenceId?: string | null;
  [key: string]: unknown;
}

/** `new Date(value)` for the union the event fields carry: `null` stays the epoch and
 * `undefined` stays an invalid date, exactly as the Date constructor coerces them. */
function previewDate(value: string | number | Date | null | undefined): Date {
  if (value === undefined) return new Date(Number.NaN);
  if (value === null) return new Date(0);
  return new Date(value);
}

function isStoreMessageRow(message: GtdThread): message is GtdThread & StoreMessageRow {
  return typeof message.id === 'string' && typeof message.account_id === 'string';
}

// The fields a scope switch restores; identity (id/calendar/recurrence) is kept.
function editableSnapshot(source: Partial<CalendarEventFormState>) {
  return {
    summary: source.summary ?? '', description: source.description ?? '', location: source.location ?? '',
    url: source.url ?? '', organizer: source.organizer ?? '',
    attendees: Array.isArray(source.attendees) ? source.attendees : [],
    sendInvites: Boolean(source.sendInvites), inviteAccountId: source.inviteAccountId ?? '', inviteAliasId: source.inviteAliasId ?? '',
    allDay: Boolean(source.allDay), startsAt: source.startsAt ?? '', endsAt: source.endsAt ?? '',
  };
}

const DATE_LOCALE_OVERRIDES: Record<string, string> = { zhCN: 'zh-CN' };

// The i18n instance always reports a language, so a definite tag goes in and comes out;
// it only needs the override lookup and the `_`→`-` normalisation.
function resolveDateLocale(language: string): string {
  return DATE_LOCALE_OVERRIDES[language] || language.replace('_', '-');
}

const emptyForm = (calendarId = '', date = new Date(), inviteAccountId = '', inviteAliasId = '') => ({ calendarId, summary: '', description: '', location: '', url: '', organizer: '', attendees: [], sendInvites: false, inviteAccountId, inviteAliasId, allDay: false, startsAt: toDateTimeLocal(date), endsAt: toDateTimeLocal(new Date(date.getTime() + 3600000)), recurrence: { frequency: 'none' as const, interval: 1, byWeekday: [] as number[], end: 'never' as const, until: '', count: 1 } });
function iso(date: Date) { return date.toISOString(); }
function calendarDays(anchor: Date, weekStartsOn = 1) {
  const { start } = monthRange(anchor); const first = new Date(start); first.setDate(first.getDate() - ((first.getDay() - weekStartsOn + 7) % 7));
  return Array.from({ length: 42 }, (_, i) => { const day = new Date(first); day.setDate(first.getDate() + i); return day; });
}
function weekDays(anchor: Date, workWeek: boolean, weekStartsOn = 1, workDays: number[] = [1, 2, 3, 4, 5]) {
  const { start } = weekRange(anchor, weekStartsOn);
  if (!workWeek) return Array.from({ length: 7 }, (_, index) => { const day = new Date(start); day.setDate(day.getDate() + index); return day; });
  return [...workDays].sort((a: number, b: number) => ((a - weekStartsOn + 7) % 7) - ((b - weekStartsOn + 7) % 7)).map(dayOfWeek => { const day = new Date(start); day.setDate(day.getDate() + ((dayOfWeek - weekStartsOn + 7) % 7)); return day; });
}
// Formatters are stateless and comparatively expensive to construct, so the hot
// grid render reuses one instance instead of building one per cell.
const EVENT_TIME_FORMAT = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
function isToday(day: Date, todayKey: string) { return day.toDateString() === todayKey; }
function eventTime(event: { starts_at?: string | number | Date | null; [key: string]: unknown }) {
  const date = new Date(String(event.starts_at ?? ''));
  // Intl.format throws on an invalid date where toLocaleTimeString returned its
  // own "Invalid Date"; keep the lenient output for malformed events.
  if (Number.isNaN(date.getTime())) return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return EVENT_TIME_FORMAT.format(date);
}
function isWeekend(day: Date) { const weekday = day.getDay(); return weekday === 0 || weekday === 6; }
// "Now" marker for the time grid — the caller reads the clock once per render
// (the line refreshes whenever the view re-renders; purely presentational, no timers).
function nowMinutes(now: Date) { return now.getHours() * 60 + now.getMinutes(); }

export default function CalendarPage({ isActive = true }) {
  const { t, i18n } = useTranslation();
  const locale = resolveDateLocale(i18n.resolvedLanguage || i18n.language);
  // Subscribe to the individual fields this page reads. Selecting the whole store
  // would re-render the calendar on every unrelated change (new mail, unread
  // counts, sidebar state, and so on) — the calendar is expensive to render, so
  // it must not be dragged along by mail activity.
  const accounts = useStore((state: StoreState) => state.accounts);
  const calendarWeekStartsOn = useStore((state: StoreState) => state.calendarWeekStartsOn);
  const calendarWorkDays = useStore((state: StoreState) => state.calendarWorkDays);
  const calendarWorkHoursStart = useStore((state: StoreState) => state.calendarWorkHoursStart);
  const calendarWorkHoursEnd = useStore((state: StoreState) => state.calendarWorkHoursEnd);
  // Sender preselected for invitations (Settings → Calendar).
  const calendarShowAgenda = useStore((state: StoreState) => state.calendarShowAgenda);
  const calendarInviteAliasId = useStore((state: StoreState) => state.calendarInviteAliasId);
  const calendarInviteAccountId = useStore((state: StoreState) => state.calendarInviteAccountId);
  const visibleCalendarIds = useStore((state: StoreState) => state.visibleCalendarIds);
  const setSelectedMessage = useStore((state: StoreState) => state.setSelectedMessage);
  const setThreadMessages = useStore((state: StoreState) => state.setThreadMessages);
  const setSelectedAccount = useStore((state: StoreState) => state.setSelectedAccount);
  const setShowCalendar = useStore((state: StoreState) => state.setShowCalendar);
  const setShowContacts = useStore((state: StoreState) => state.setShowContacts);
  const setVisibleCalendarIds = useStore((state: StoreState) => state.setVisibleCalendarIds);
  const isMobile = useMobile();
  const compactViewport = useCompactLayout();
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const railResizeRef = useRef<(() => void) | null>(null);
  const agendaResizeRef = useRef<(() => void) | null>(null);
  // The rail carries the shared list width (Mail, Contacts, Calendar rail stay in
  // step). The day agenda is a supplementary column and keeps its own persisted
  // width, so resizing either one never disturbs the other.
  const handleRailResizeMouseDown = useCallback((event: React.MouseEvent) => {
    railResizeRef.current?.();
    railResizeRef.current = beginPanelResize(event, { edge: 'right' });
  }, []);
  const handleAgendaResizeMouseDown = useCallback((event: React.MouseEvent) => {
    agendaResizeRef.current?.();
    agendaResizeRef.current = beginAgendaResize(event, { edge: 'left' });
  }, []);
  // Publish the stored agenda width on mount so the first paint already uses the
  // user's value instead of the stylesheet default.
  useEffect(() => {
    applyAgendaWidth(readAgendaWidth());
    return () => {
      railResizeRef.current?.();
      agendaResizeRef.current?.();
    };
  }, []);
  const [surfaceWidth, setSurfaceWidth] = useState(Infinity);
  const compact = compactViewport || surfaceWidth < 1100;
  useEffect(() => {
    const observer = new ResizeObserver(() => {
      setSurfaceWidth(surfaceRef.current?.clientWidth || Infinity);
    });
    const surface = surfaceRef.current;
    if (surface) observer.observe(surface);
    return () => observer.disconnect();
  }, []);
  const [dayPanelOpen, setDayPanelOpen] = useState(false);
  const [preview, setPreview] = useState<CalendarEventPreview | null>(null);
  const [anchor, setAnchor] = useState(() => new Date());
  const loadGeneration = useRef(0);
  // The last view is remembered per device, so leaving the calendar and coming back
  // (the page unmounts) or reloading the app keeps month/week/work-week/agenda.
  const [view, setViewState] = useState(readStoredCalendarView);
  const setView = useCallback((value: string) => setViewState(storeCalendarView(value)), []);
  const [rawCalendars, setCalendars] = useState<Array<{ id: string; name?: string | null; color?: string | null; [key: string]: unknown }>>([]); const [rawEvents, setEvents] = useState<CalendarViewEvent[]>([]);
  const calendars = useMemo(() => rawCalendars.map(calendar => localizeContactCalendar(calendar, t)), [rawCalendars, t]);
  const colorPreview = useCalendarColorPreview();
  const events = useMemo(() => {
    const colors = new Map(calendars.map(calendar => [calendar.id, calendar.color]));
    return rawEvents.map(event => {
      const id = typeof event.calendar_id === 'string' ? event.calendar_id : '';
      return localizeContactEvent({ ...event, calendar_color: colorPreview[id] ?? colors.get(id) ?? event.calendar_color }, t);
    });
  }, [rawEvents, calendars, colorPreview, t]);
  const [error, setError] = useState<string | null>(null); const [loading, setLoading] = useState(true); const [form, setForm] = useState<CalendarEventFormState | null>(null); const [saving, setSaving] = useState(false);
  // Read-only events (imported/synced sources) are shown in a preview dialog whose
  // description is rendered by the mail body renderer.
  const descriptionBody = useMemo(() => calendarDescriptionBody(preview?.description), [preview]);
  // Set when the server could not expand every series within its budget. The
  // events that are shown stay valid, but the view must say it is incomplete
  // rather than silently presenting a partial month as the whole truth.
  const [incompleteSeries, setIncompleteSeries] = useState(0);
  // One operation controller for the page's lifetime; the lazy state initializer
  // builds it once and keeps it across renders (the same object the ref held before).
  const [invitation] = useState(createInvitationOperationController);
  const [mobilePanelOpen, setMobilePanelOpen] = useState(false);
  const settingsOpen = useStore(state => state.showAdmin);
  useEffect(() => { if (settingsOpen) setMobilePanelOpen(false); }, [settingsOpen]);
  const range = useMemo(() => calendarVisibleRange(anchor, view, calendarWeekStartsOn), [anchor, calendarWeekStartsOn, view]);
  const rangeStart = iso(range.start); const rangeEnd = iso(range.end);
  // Requests in flight for this page. Every new load aborts the previous one, and
  // unmounting aborts whatever is still running, so a superseded range cannot
  // keep fetching, and the backend stops expanding work nobody will display.
  const abortRef = useRef<AbortController | null>(null);
  // The selection is sent to the server so unselected series are not expanded at
  // all. `null` keeps the historical "every calendar" semantics.
  const selectionKey = visibleCalendarIds == null ? null : [...visibleCalendarIds].sort().join(',');
  const load = useCallback(async () => {
    const generation = ++loadGeneration.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true); setError(null);
    try {
      const calendarIds = selectionKey == null ? null : (selectionKey ? selectionKey.split(',') : []);
      const [calendarResult, eventResult] = await Promise.all([
        api.calendar.listCalendars({ signal: controller.signal }),
        api.calendar.listEvents(rangeStart, rangeEnd, { signal: controller.signal, calendarIds }),
      ]);
      if (generation === loadGeneration.current) {
        setCalendars(calendarResult.calendars || []);
        setEvents(eventResult.events || []);
        setIncompleteSeries(Array.isArray(eventResult.incompleteSeries) ? eventResult.incompleteSeries.length : 0);
      }
    } catch (err) {
      // A cancelled load is not a failure: a newer load (or an unmount) replaced
      // it, so it must not overwrite state or raise an error banner.
      if (!isAbortError(err) && generation === loadGeneration.current) { setError(toAppError(err).message || t('calendar.loadFailed')); setIncompleteSeries(0); }
    } finally { if (generation === loadGeneration.current) setLoading(false); }
  }, [rangeStart, rangeEnd, selectionKey, t]);
  useEffect(() => {
    load();
    // Abort the in-flight load on unmount (leaving the calendar module) so the
    // backend is not left expanding a window the user has already navigated away
    // from, and no stale response is applied to an unmounted tree.
    return () => { loadGeneration.current += 1; abortRef.current?.abort(); abortRef.current = null; };
  }, [load]);
  useEffect(() => {
    const refresh = () => load();
    window.addEventListener('inboxora:calendar-changed', refresh);
    return () => window.removeEventListener('inboxora:calendar-changed', refresh);
  }, [load]);
  useEffect(() => {
    if (!isMobile || !isActive) return;
    invitation.reset();
    setForm(null);
    setMobilePanelOpen(false);
    setDayPanelOpen(false);
    setPreview(null);
  }, [invitation, isActive, isMobile]);
  const writable = useMemo(() => calendars.filter(calendar => !calendar.read_only), [calendars]);
  const senderAccounts = useMemo(() => accounts.filter(account => calendarSenders([account]).length > 0), [accounts]);
  const openCreate = useCallback((date = anchor) => {
    if (!writable.length) return;
    invitation.reset();
    // The sender chosen in Settings → Calendar is preselected. A default whose
    // account can no longer send is ignored rather than carried as a dead value.
    const defaultSender = calendarSenders(senderAccounts).find(sender => sender.value === calendarSenderValue(calendarInviteAccountId, calendarInviteAliasId));
    const defaultInviteAccountId = defaultSender?.accountId || '';
    setForm({ ...emptyForm(writable[0]?.id || '', date, defaultInviteAccountId, defaultSender?.aliasId || ''), mode: 'create' });
  }, [anchor, calendarInviteAccountId, calendarInviteAliasId, invitation, senderAccounts, writable]);
  // The dialog fetches the series master and the delivery status itself; the page
  // only hands it the event row that was opened.
  const openEdit = useCallback((event: CalendarFormEvent) => {
    invitation.reset();
    const id = String(event.series_id || event.id);
    const recurring = Boolean(event.recurring && event.recurrence_id);
    const outboxId = typeof event.cancellation_outbox_id === 'string' ? event.cancellation_outbox_id : null;
    setForm({ mode: 'edit', ...event, id, seriesId: event.series_id ? String(event.series_id) : undefined, editScope: recurring ? 'single' : undefined, recurrenceId: recurring ? event.recurrence_id : undefined, calendarId: event.calendar_id || '', summary: event.summary || '', description: event.description || '', location: event.location || '', url: event.url || '', organizer: event.organizer || '', attendees: Array.isArray(event.attendees) ? event.attendees : [], sendInvites: Boolean(event.invite_account_id && event.attendees?.length), inviteAccountId: event.invite_account_id || '', inviteAliasId: typeof event.invite_alias_id === 'string' ? event.invite_alias_id : '', cancellationDelivery: outboxId ? { outboxId, status: null } : null, allDay: Boolean(event.all_day), startsAt: event.all_day ? String(event.starts_at).slice(0, 10) : toDateTimeLocal(event.starts_at), endsAt: event.all_day ? String(event.ends_at).slice(0, 10) : toDateTimeLocal(event.ends_at) });
  }, [invitation]);
  // Saves the draft the dialog committed. A retryable invitation result (or a
  // failed save) comes back as a patch the dialog applies to its own draft, so
  // the page never holds the in-progress form.
  const saveEvent = async (draft: CalendarEventFormState): Promise<Partial<CalendarEventFormState> | null> => {
    const payload = eventPayload(draft);
    if (!payload) { setError(t('calendar.invalidEvent')); return null; }
    setSaving(true); setError(null);
    try {
      // `api.calendar.updateEvent` takes a definite id while the retry controller may
      // pass `undefined`; `String(id)` serialises exactly as the API's own template does.
      const { result, retryable } = await invitation.save(draft, payload, {
        createEvent: (data, key) => api.calendar.createEvent(data, key),
        updateEvent: (id, data, key) => api.calendar.updateEvent(String(id), data, key),
      });
      if (retryable) {
        const message = result?.invitationError || t('calendar.invitationPending', 'Invitation delivery is still pending; retry to check its status.');
        const operation = result?.invitationOperation?.kind === 'cancellation' ? result.invitationOperation : null;
        setError(message);
        return {
          ...(typeof operation?.outboxId === 'string' ? { cancellationDelivery: { outboxId: operation.outboxId, status: typeof result?.invitationStatus?.status === 'string' ? result.invitationStatus.status : null, lastError: typeof result?.invitationStatus?.lastError === 'string' ? result.invitationStatus.lastError : null } } : {}),
          invitationError: message,
        };
      }
      setForm(null); await load();
      return null;
    } catch (err) {
      const message = toAppError(err).message || t('calendar.saveFailed');
      setError(message);
      return payload.sendInvites ? { invitationError: message } : null;
    } finally { setSaving(false); }
  };
  // `scope` decides the request shape: 'single' and 'following' address one occurrence, 'all'
  // removes the event outright — the path that also notifies invited attendees.
  const performDelete = async (target: CalendarDeleteTarget, scope: string) => {
    try {
      await api.calendar.deleteEvent(
        target.id,
        target.calendarId,
        scope === 'all' ? undefined : target.recurrenceId,
        scope === 'following' ? 'following' : undefined,
      );
      invitation.reset();
      setDeleteTarget(null);
      setForm(null);
      await load();
    } catch (err) {
      setError(toAppError(err).message || t('calendar.deleteFailed'));
      setDeleteTarget(null);
    }
  };
  const remove = async (draft: CalendarEventFormState) => {
    if (!draft.id) return;
    const target = { id: draft.id, calendarId: draft.calendarId, recurrenceId: draft.recurrenceId };
    // An event opened from a series is one occurrence, so which of the three things to remove is
    // the user's choice rather than something to assume.
    if (draft.recurrenceId) { setDeleteTarget(target); return; }
    if (!window.confirm(t('calendar.confirmDelete'))) return;
    setSaving(true);
    try { await performDelete(target, 'all'); } finally { setSaving(false); }
  };
  const retryCancellation = async (draft: CalendarEventFormState): Promise<Partial<CalendarEventFormState> | null> => {
    if (!draft.id || !draft.cancellationDelivery?.outboxId) return null;
    const eventId = draft.id;
    const outboxId = draft.cancellationDelivery.outboxId;
    const operationError = draft.invitationError || null;
    setSaving(true);
    try {
      const result = await api.calendar.retryCancellationDelivery(eventId);
      const status = result?.invitationStatus;
      const deliveryStatus = typeof status?.status === 'string' ? status.status : null;
      if (deliveryStatus === 'sent') setError(current => current === operationError ? null : current);
      return {
        cancellationDelivery: { outboxId, status: deliveryStatus, lastError: typeof status?.lastError === 'string' ? status.lastError : null },
        ...(deliveryStatus === 'sent' && draft.invitationError === operationError ? { invitationError: null } : {}),
      };
    } catch (err) { setError(toAppError(err).message || t('calendar.saveFailed')); return null; }
    finally { setSaving(false); }
  };
  const deleteEvent = async (event: CalendarViewEvent) => {
    const id = event.series_id || event.id;
    if (!id) return;
    const target: CalendarDeleteTarget = { id, calendarId: event.calendar_id || '', recurrenceId: event.recurrence_id };
    // A series can be removed from here on, entirely, or just at this occurrence. Asking is the
    // only honest option: the three answers produce three different calendars.
    if (event.recurring && event.recurrence_id) { setDeleteTarget(target); return; }
    if (!window.confirm(t('calendar.confirmDelete'))) return;
    await performDelete(target, 'all');
  };
  const [deleteTarget, setDeleteTarget] = useState<CalendarDeleteTarget | null>(null);
  const [contextMenu, setContextMenu] = useState<{ event: CalendarViewEvent; x: number; y: number; triggerRef: { current: unknown } } | null>(null);
  const days = useMemo(() => view === 'month' ? calendarDays(anchor, calendarWeekStartsOn) : weekDays(anchor, view === 'workweek', calendarWeekStartsOn, calendarWorkDays), [anchor, calendarWorkDays, calendarWeekStartsOn, view]);
  const visibleEvents = useMemo(() => visibleCalendarIds == null ? events : events.filter(event => typeof event.calendar_id === 'string' && visibleCalendarIds.includes(event.calendar_id)), [events, visibleCalendarIds]);
  // One parse-and-bucket pass per event list, reused by every day cell and every
  // render, instead of re-filtering and re-sorting the whole array per day.
  const dayEventsFor = useMemo(() => createDayEventsResolver(visibleEvents), [visibleEvents]);
  const toggleCalendar = useCallback((id: string) => {
    const current = visibleCalendarIds == null ? calendars.map((calendar: { id: string }) => calendar.id) : visibleCalendarIds;
    setVisibleCalendarIds(current.includes(id) ? current.filter(value => value !== id) : [...current, id]);
  }, [calendars, setVisibleCalendarIds, visibleCalendarIds]);
  const monthTitleFormat = useMemo(() => new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric' }), [locale]);
  const shortDayFormat = useMemo(() => new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }), [locale]);
  const mediumDayFormat = useMemo(() => new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', year: 'numeric' }), [locale]);
  const title = useMemo(() => view === 'month' || view === 'agenda'
    ? monthTitleFormat.format(anchor)
    : `${shortDayFormat.format(days[0])} – ${mediumDayFormat.format(days[days.length - 1])}`, [anchor, days, mediumDayFormat, monthTitleFormat, shortDayFormat, view]);
  const step = useCallback((direction: number) => setAnchor(current => shiftCalendarAnchor(current, view, direction)), [view]);
  const shiftMiniMonth = useCallback((direction: number) => setAnchor(current => shiftCalendarAnchor(current, 'month', direction)), []);
  const openEvent = useCallback((event: CalendarViewEvent) => {
    // Always open the mail-like preview first, for every event. Editing is one tap
    // away from it, so opening a local event no longer skips the readable view (the
    // description is only ever rendered like a message body in the preview).
    invitation.reset();
    setPreview(event);
  }, [invitation]);
  const editablePreview = Boolean(preview && !preview.read_only);
  // Validate the preview's link once, so the guard and the anchor share the narrowed value.
  const previewUrl = preview ? safeHttpUrl(preview.url) : null;
  // The message an invitation was accepted from may sit in another account or folder
  // and is therefore not in the loaded list: fetching it by id and publishing it as a
  // one-message thread is what keeps the reader from opening blank.
  const openSourceMessage = async () => {
    const messageId = preview?.source_message_id;
    if (!messageId) return;
    setPreview(null);
    setShowCalendar(false);
    setShowContacts(false);
    if (preview.source_account_id) setSelectedAccount(preview.source_account_id, preview.source_folder || 'INBOX');
    await openDeepLinkMessage(messageId, {
      getMessage: async (id) => {
        const message = await api.getMessage(id);
        return message && isStoreMessageRow(message) ? message : null;
      },
      setThreadMessages: (key, messages) => {
        const storeMessages: StoreMessageRow[] = [];
        for (const message of messages) {
          if (!isStoreMessageRow(message)) throw new Error('Deep link returned a non-store message');
          storeMessages.push(message);
        }
        setThreadMessages(key, storeMessages);
      },
      setSelectedMessage,
    });
  };
  const selectDay = useCallback((day: Date) => { setAnchor(day); if (compact) setDayPanelOpen(true); }, [compact]);
  const openContextMenu = useCallback((event: CalendarViewEvent, x: number, y: number, trigger?: unknown) => {
    setContextMenu({ event, x, y, triggerRef: { current: trigger } });
  }, []);
  const resetInvitation = useCallback(() => invitation.reset(), [invitation]);
  const sidebarProps = { anchor, calendars, visibleCalendarIds, weekStartsOn: calendarWeekStartsOn, locale,
    onSelectDate: setAnchor, onShiftMonth: shiftMiniMonth, onToggleCalendar: toggleCalendar, onSetCalendarVisibility: setVisibleCalendarIds,
    onSourcesChanged: load, onCalendarsChanged: load, onCreate: () => openCreate(), canCreate: writable.length > 0, t };
  const agendaProps = { events: visibleEvents, anchor, locale, onOpen: openEvent, t };
  return <div ref={surfaceRef} data-testid="calendar-page" className={`calendar-page calendar-v3${compact ? ' calendar-compact' : ''}${isMobile ? ' calendar-mobile' : ''}`}>
    {isActive && <MobileFloatingAction label={t('calendar.newEvent')} onClick={() => openCreate()} disabled={!writable.length || Boolean(form)} />}
    {isMobile && <MobileModuleHeader title={t('calendar.title')} subtitle={title}>
      <HeaderAction icon="calendars" label={t('calendar.calendars')} data-testid="calendar-mobile-panel" onClick={() => setMobilePanelOpen(true)} />
      <HeaderAction icon="agenda" label={t('calendar.dayAgenda')} data-testid="calendar-open-day" onClick={() => setDayPanelOpen(true)} />
      <HeaderAction icon="add" label={t('calendar.newEvent')} data-testid="calendar-header-new" disabled={!writable.length || Boolean(form)} onClick={() => openCreate()} />
    </MobileModuleHeader>}
    {!isMobile && <CalendarSidebar {...sidebarProps} />}
    {!isMobile && <PanelResizeHandle testId="calendar-rail-resize" onMouseDown={handleRailResizeMouseDown} />}
    <main className="calendar-main">
      <header className="calendar-header">
        {!isMobile && <h1>{title}</h1>}
        <div className="calendar-toolbar">
          {isMobile ? <select data-testid="calendar-view-select" aria-label={t('calendar.view')} value={view} onChange={event => setView(event.target.value)} className="calendar-view-select">
            {['month', 'week', 'workweek', 'agenda'].map(value => <option key={value} value={value}>{t(value === 'workweek' ? 'calendar.workWeek' : `calendar.${value}`)}</option>)}
          </select> : <div role="group" className="calendar-segments" aria-label={t('calendar.view')}>
            {[['month', t('calendar.month')], ['week', t('calendar.week')], ['workweek', t('calendar.workWeek')], ['agenda', t('calendar.agenda')]].map(([value, label]) => <button type="button" key={value} data-testid={`calendar-view-${value}`} onClick={() => setView(value)} aria-pressed={view === value}>{label}</button>)}
          </div>}
          <div className="calendar-date-controls">
            <Button variant="ghost" onClick={() => step(-1)} aria-label={t('calendar.previous')}>‹</Button>
            <Button variant="ghost" onClick={() => step(1)} aria-label={t('calendar.next')}>›</Button>
            <Button onClick={() => setAnchor(new Date())}>{t('calendar.today')}</Button>
            {compact && !isMobile && <Button data-testid="calendar-open-day" onClick={() => setDayPanelOpen(true)}>{t('calendar.dayAgenda')}</Button>}
          </div>
        </div>
      </header>
      {error && !form && <div role="alert" className="ui-alert">{error}<Button variant="ghost" onClick={load}>{t('calendar.retry')}</Button></div>}
      {incompleteSeries > 0 && <div role="status" data-testid="calendar-incomplete" className="calendar-notice">{t('calendar.incompleteSeries', { n: incompleteSeries })}</div>}
      {!writable.length && !loading && <div className="calendar-notice">{t('calendar.noWritable')}</div>}
      {loading && <div role="status" className="calendar-notice">{t('calendar.loading')}</div>}
      <div className="calendar-body" aria-busy={loading}>
        {view === 'agenda' ? <CalendarAgenda {...agendaProps} monthly /> : <CalendarGrid days={days} dayEventsFor={dayEventsFor} view={view} anchor={anchor} isMobile={isMobile} locale={locale} onSelectDay={selectDay} openCreate={openCreate} openEdit={openEvent} openContextMenu={openContextMenu} t={t} calendarWorkHoursStart={calendarWorkHoursStart} calendarWorkHoursEnd={calendarWorkHoursEnd} />}
      </div>
    </main>
    {!compact && calendarShowAgenda && <PanelResizeHandle testId="calendar-agenda-resize" onMouseDown={handleAgendaResizeMouseDown} />}
    {!compact && calendarShowAgenda && <aside className="calendar-agenda" aria-label={t('calendar.dayAgenda')}><CalendarAgenda {...agendaProps} /></aside>}
    {/* Narrow screens show both calendar panels as the same bottom sheet the
        contact and mail lists use, instead of two differently placed drawers. */}
    {compact && dayPanelOpen && <Dialog title={t('calendar.dayAgenda')} closeLabel={t('calendar.close')} onClose={() => setDayPanelOpen(false)} testId="calendar-day-sheet" className="calendar-day-dialog ui-sheet"><CalendarAgenda {...agendaProps} /></Dialog>}
    {isMobile && mobilePanelOpen && <Dialog title={t('calendar.panel')} closeLabel={t('calendar.close')} onClose={() => setMobilePanelOpen(false)} testId="calendar-mobile-dock" className="calendar-panel-dialog ui-sheet">
      <CalendarSidebar {...sidebarProps} onSelectDate={day => { setAnchor(day); setMobilePanelOpen(false); }} />
    </Dialog>}
    {form && <EventDialog form={form} error={error} calendars={writable} accounts={senderAccounts} saving={saving} fullScreen={isMobile} onSave={saveEvent} onRetryCancellation={retryCancellation} onDelete={remove} onResetInvitation={resetInvitation} onClose={() => { invitation.reset(); setForm(null); setError(null); }} t={t} />}
    {preview && <Dialog
      title={localizeContactEvent(preview, t).summary || t('calendar.untitled')}
      closeLabel={t('calendar.close')}
      onClose={() => setPreview(null)}
      testId="calendar-event-preview"
      className={isMobile ? 'calendar-event-dialog-full ui-fullscreen' : ''}
      footer={<>
        <div>{editablePreview && <Button variant="danger" disabled={saving} onClick={() => deleteEvent(preview)}>{t('calendar.delete')}</Button>}</div>
        <div style={{ display: 'flex', gap: 8 }}>
          {preview.source_message_id && <Button data-testid="calendar-open-source-message" onClick={openSourceMessage}>{t('calendar.openSourceMessage')}</Button>}
          {editablePreview && <Button data-testid="calendar-preview-edit" variant="primary" onClick={() => { const event = preview; setPreview(null); openEdit(event); }}>{t('calendar.edit')}</Button>}
        </div>
      </>}
    >
      <div className="ui-form">{!editablePreview && <span className="calendar-readonly">{t('calendar.readOnly')}</span>}
        <p>{preview.all_day ? `${String(preview.starts_at).slice(0, 10)} · ${t('calendar.allDay')}` : `${previewDate(preview.starts_at).toLocaleString(locale)} – ${previewDate(preview.ends_at).toLocaleString(locale)}`}</p>
        {preview.location && <p>{preview.location}</p>}
        {/* The description is rendered exactly like a message body: the same
            sanitized, script-free iframe. Invitations accepted from mail arrive
            with HTML (X-ALT-DESC or markup inside DESCRIPTION); plain text keeps
            the mail reader's text treatment. */}
        {(descriptionBody.html || descriptionBody.text) && <div className="calendar-event-description" data-testid="calendar-event-description-body"><MessageBodyRenderer {...descriptionBody} title={t('calendar.description')} showQuotedTextLabel={t('conversation.showQuotedText')} hideQuotedTextLabel={t('conversation.hideQuotedText')} /></div>}
        {previewUrl && <p><a href={previewUrl} target="_blank" rel="noopener noreferrer">{preview.url}</a></p>}
        {preview.attendees && preview.attendees.length > 0 && <p>{t('calendar.attendees')}: {preview.attendees.join(', ')}</p>}
        {preview.organizer && <p>{t('calendar.organizer')}: {preview.organizer}</p>}
      </div>
    </Dialog>}
    {contextMenu && <CalendarContextMenu {...contextMenu} isMobile={isMobile} onEdit={() => openEdit(contextMenu.event)} onDelete={() => deleteEvent(contextMenu.event)} onClose={() => setContextMenu(null)} t={t} />}
    {deleteTarget && <CalendarDeleteScopeDialog event={deleteTarget} busy={saving} onSelect={scope => performDelete(deleteTarget, scope)} onClose={() => setDeleteTarget(null)} t={t} />}
  </div>;
}

/** Shared props for the month and time grids. */
interface CalendarGridProps {
  days: Date[];
  dayEventsFor: (day: Date) => CalendarViewEvent[];
  view: string;
  anchor: Date;
  isMobile: boolean;
  locale: string;
  onSelectDay: (day: Date) => void;
  openCreate: (date?: Date) => void;
  openEdit: (event: CalendarViewEvent) => void;
  openContextMenu: (event: CalendarViewEvent, x: number, y: number, trigger?: unknown) => void;
  t: TFunction;
  calendarWorkHoursStart: string;
  calendarWorkHoursEnd: string;
}

/** The add/edit event dialog. */
interface EventDialogProps {
  form: CalendarEventFormState;
  error: string | null;
  calendars: Array<{ id: string; name?: string | null; color?: string | null; [key: string]: unknown }>;
  accounts: Array<{ id: string; email_address?: string | null; name?: string | null; [key: string]: unknown }>;
  saving: boolean;
  onSave: (form: CalendarEventFormState) => Promise<Partial<CalendarEventFormState> | null>;
  onRetryCancellation: (form: CalendarEventFormState) => Promise<Partial<CalendarEventFormState> | null>;
  onDelete: (form: CalendarEventFormState) => void;
  onResetInvitation: () => void;
  onClose: () => void;
  t: TFunction;
  fullScreen?: boolean;
}
const CalendarGrid = memo(function CalendarGrid({ days, dayEventsFor, view, anchor, isMobile, locale, onSelectDay, openCreate, openEdit, openContextMenu, t, calendarWorkHoursStart, calendarWorkHoursEnd }: CalendarGridProps) {
  const month = view === 'month';
  // One clock read and one formatter set per render, shared by all 42 cells.
  const todayKey = new Date().toDateString();
  const weekdayFormat = useMemo(() => new Intl.DateTimeFormat(locale, { weekday: 'long' }), [locale]);
  const fullDayFormat = useMemo(() => new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }), [locale]);
  if (!month) return <TimeGrid days={days} dayEventsFor={dayEventsFor} view={view} isMobile={isMobile} locale={locale} openCreate={openCreate} openEdit={openEdit} openContextMenu={openContextMenu} onSelectDay={onSelectDay} anchor={anchor} t={t} calendarWorkHoursStart={calendarWorkHoursStart} calendarWorkHoursEnd={calendarWorkHoursEnd} />;
  return <div data-testid="calendar-grid" style={{ ...calendarSurface, flex: 1, minWidth: 0 }}>
    <div style={monthDow}>{days.slice(0, 7).map(day => <div key={`header-${day.toISOString()}`} style={monthDowCell}><span data-testid="calendar-weekday" style={monthDowLabel}>{weekdayFormat.format(day)}</span></div>)}</div>
    <div data-testid="calendar-month-grid" style={{ ...dayGrid, gridTemplateColumns: `repeat(7, minmax(${isMobile && !month ? 112 : 0}px, 1fr))`, gridAutoRows: 'minmax(108px, 1fr)', gap: 1, background: 'var(--border-subtle)', borderTop: '1px solid var(--border-subtle)' }}>
      {days.map(day => {
        const inMonth = day.getMonth() === anchor.getMonth(); const dayEvents = dayEventsFor(day); const visibleDayEvents = dayEvents.slice(0, 3); const hiddenCount = dayEvents.length - visibleDayEvents.length;
        return <section key={day.toDateString()} className="cal-cell" data-selected={day.toDateString() === anchor.toDateString()} onClick={event => { if (event.target === event.currentTarget) onSelectDay(day); }} onDoubleClick={event => { if (event.target === event.currentTarget) openCreate(day); }} style={{ ...monthCell, ...(isWeekend(day) ? weekendCell : {}), ...(inMonth ? {} : outCell) }}>
          <button type="button" className="calendar-day-select" aria-label={fullDayFormat.format(day)} aria-pressed={day.toDateString() === anchor.toDateString()} onClick={() => onSelectDay(day)} style={{ ...dateChip, ...(isToday(day, todayKey) ? dateChipToday : {}) }}>{day.getDate()}</button>
          <div style={eventStack}>{visibleDayEvents.map(event => {
            const showMenu = (target: React.MouseEvent<HTMLButtonElement>) => openContextMenu(event, target.clientX, target.clientY, target.currentTarget);
            const invokeMenu = (keyboardEvent: React.KeyboardEvent<HTMLButtonElement>) => {
              if (keyboardEvent.key !== 'ContextMenu' && !(keyboardEvent.shiftKey && keyboardEvent.key === 'F10')) return;
              keyboardEvent.preventDefault();
              openContextMenu(event, keyboardEvent.currentTarget.getBoundingClientRect().right, keyboardEvent.currentTarget.getBoundingClientRect().bottom, keyboardEvent.currentTarget);
            };
            return <div key={event.id} style={eventRow}>
              <button className="cal-ev" onClick={() => openEdit(event)} onContextMenu={event => { event.preventDefault(); showMenu(event); }} onKeyDown={invokeMenu} title={event.read_only ? t('calendar.readOnly') : t('calendar.edit')} style={{ ...eventCard, background: event.calendar_color || 'var(--accent)', color: readableText(event.calendar_color || ''), cursor: 'pointer' }}>{!(event.all_day || event.allDay) && <strong style={eventCardTime}>{eventTime(event)}</strong>}<span>{month ? event.summary || t('calendar.untitled') : `${eventTime(event)}  ${event.summary || t('calendar.untitled')}`}</span>{!month && event.location && <small>{event.location}</small>}</button>
            </div>;
          })}{hiddenCount > 0 && <button type="button" className="calendar-more" onClick={() => onSelectDay(day)} style={eventMoreChip}>{t('calendar.moreEvents', { n: hiddenCount })}</button>}</div>
        </section>;
      })}
    </div>
  </div>;
});

function timeToMinutes(value: unknown) {
  const [hours, minutes] = String(value || '09:00').split(':').map(Number);
  return (Number.isFinite(hours) ? hours : 9) * 60 + (Number.isFinite(minutes) ? minutes : 0);
}

const TimeGrid = memo(function TimeGrid({ days, dayEventsFor, view, isMobile, locale, openCreate, openEdit, openContextMenu, onSelectDay, anchor, t, calendarWorkHoursStart, calendarWorkHoursEnd }: CalendarGridProps) {
  const scroller = useRef<HTMLDivElement | null>(null);
  const centeredGridKey = useRef<string | null>(null);
  useEffect(() => {
    if (scroller.current) scroller.current.scrollTop = Math.max(0, Math.min(timeToMinutes(calendarWorkHoursStart), timeToMinutes(calendarWorkHoursEnd)) - 120);
  }, [calendarWorkHoursEnd, calendarWorkHoursStart, view]);
  const columns = `52px repeat(${days.length}, minmax(${isMobile ? 150 : 0}px, 1fr))`;
  const workHours = workHoursGeometry(calendarWorkHoursStart, calendarWorkHoursEnd);
  // One clock read and one formatter set per render, shared by every day column.
  const now = new Date();
  const todayKey = now.toDateString();
  const nowMinute = nowMinutes(now);
  const weekdayFormat = useMemo(() => new Intl.DateTimeFormat(locale, { weekday: 'short' }), [locale]);
  const fullDayFormat = useMemo(() => new Intl.DateTimeFormat(locale, { dateStyle: 'full' }), [locale]);
  // All-day and multi-day events are laid out per day and drawn as full-height bands
  // inside the day columns, so one that covers a day actually fills it instead of
  // shrinking to a chip in a thin row above the grid. The layout is memoized per
  // day: a render that changes neither the days nor their events reuses it.
  const dayLayouts = useMemo(() => days.map(day => {
    const dayEvents = dayEventsFor(day);
    return { allDay: layoutAllDayEvents(dayEvents, day), timed: layoutTimedEvents(dayEvents, day) };
  }), [days, dayEventsFor]);
  // One scroll container owns both axes. Splitting them across nested elements (an outer
  // horizontal scroller around an inner vertical one) made touch panning stutter: a
  // gesture locks to a single container and axis, so every sideways drag had to be handed
  // off between the two, which read as the grid "catching" mid-swipe. A single container
  // pans in both directions natively.
  const gridKey = `${days.map(day => day.toDateString()).join('|')}|${view}|${isMobile}`;
  useLayoutEffect(() => {
    // Selecting a day inside the existing grid keeps its scroll position.
    if (centeredGridKey.current === gridKey) return;
    const container = scroller.current;
    if (!container?.clientWidth) return;
    const index = weekFocusIndex(days, anchor);
    if (index < 0) return;
    const column = container.querySelector(`[data-calendar-day-index="${index}"]`);
    if (!column) return;
    // Measure the column as laid out rather than deriving its width, so a wide screen
    // (where the columns share the available space) lands on 0 and is left untouched.
    const columnRect = column.getBoundingClientRect();
    const containerRect = container.getBoundingClientRect();
    container.scrollLeft = centeredScrollLeft({
      columnStart: columnRect.left - containerRect.left + container.scrollLeft,
      columnWidth: columnRect.width,
      viewportWidth: container.clientWidth,
      contentWidth: container.scrollWidth,
    });
    centeredGridKey.current = gridKey;
  }, [anchor, days, gridKey]);
  const showMenu = (event: CalendarViewEvent, target: React.MouseEvent<HTMLButtonElement>) => openContextMenu(event, target.clientX, target.clientY, target.currentTarget);
  const invokeMenu = (event: CalendarViewEvent, keyboardEvent: React.KeyboardEvent<HTMLButtonElement>) => {
    if (keyboardEvent.key !== 'ContextMenu' && !(keyboardEvent.shiftKey && keyboardEvent.key === 'F10')) return;
    keyboardEvent.preventDefault();
    const target = keyboardEvent.currentTarget;
    const rect = target.getBoundingClientRect();
    openContextMenu(event, rect.right, rect.bottom, target);
  };
  return <div data-testid="calendar-grid" style={{ ...calendarSurface, flex: 1, minWidth: 0, minHeight: 0, display: 'flex', overflow: 'hidden' }}>
    <div
      data-testid="calendar-time-grid-scroll"
      ref={scroller}
      style={{ flex: 1, minWidth: 0, minHeight: 0, width: '100%', overflow: 'auto', overflowAnchor: 'none', overscrollBehavior: 'contain' }}
    >
      <div style={{ width: isMobile ? 52 + days.length * 150 : '100%', minWidth: isMobile ? 52 + days.length * 150 : 0 }}>
        <div style={{ display: 'grid', gridTemplateColumns: columns, position: 'sticky', top: 0, zIndex: 3, background: 'var(--bg-secondary)' }}>
          <div style={timeAxisHeader} />{days.map((day, index) => <button type="button" key={day.toDateString()} data-calendar-day-index={index} data-calendar-today={isToday(day, todayKey) ? 'true' : undefined} aria-label={fullDayFormat.format(day)} aria-pressed={day.toDateString() === anchor.toDateString()} onClick={() => onSelectDay(day)} style={{ ...dayHeader, borderTop: 0, borderLeft: 0, borderRight: 0, cursor: 'pointer' }}><span style={dayHeaderWeekday}>{weekdayFormat.format(day)}</span><strong style={{ ...dayHeaderDay, ...(isToday(day, todayKey) ? todayDayChip : {}) }}>{day.getDate()}</strong></button>)}
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: columns }}>
          <div style={timeAxis}>{Array.from({ length: 24 }, (_, hour) => <span key={hour} style={{ ...timeAxisSpan, top: hour * 60 }}>{`${String(hour).padStart(2, '0')}:00`}</span>)}</div>
          {days.map((day, dayIndex) => {
            const { allDay: allDayEvents, timed } = dayLayouts[dayIndex];
            return <div key={day.toDateString()} onDoubleClick={() => openCreate(day)} style={{ ...timeColumn, ...(isWeekend(day) ? weekendColumn : {}) }}>{Array.from({ length: 24 }, (_, hour) => <i key={hour} style={{ top: hour * 60 }} />)}{allDayEvents.map(({ event, column, columns: allDayColumns, continuesFrom, continuesTo }) => <div key={event.id} data-testid="calendar-allday-band" className="calendar-allday-band" style={{ left: `calc(${column * 100 / allDayColumns}% + ${continuesFrom ? 0 : 3}px)`, width: `calc(${100 / allDayColumns}% - ${(continuesFrom ? 0 : 3) + (continuesTo ? 0 : 3)}px)`, borderLeftWidth: continuesFrom ? 0 : 1, borderRightWidth: continuesTo ? 0 : 1, borderTopLeftRadius: continuesFrom ? 0 : 6, borderBottomLeftRadius: continuesFrom ? 0 : 6, borderTopRightRadius: continuesTo ? 0 : 6, borderBottomRightRadius: continuesTo ? 0 : 6, background: `color-mix(in srgb, ${event.calendar_color || 'var(--accent)'} 18%, transparent)`, borderColor: event.calendar_color || 'var(--accent)' }}><button className="cal-ev calendar-allday-band-label" data-testid="calendar-allday-band-label" onClick={() => openEdit(event)} onContextMenu={keyboardEvent => { keyboardEvent.preventDefault(); showMenu(event, keyboardEvent); }} onKeyDown={keyboardEvent => invokeMenu(event, keyboardEvent)} title={event.read_only ? t('calendar.readOnly') : t('calendar.edit')} style={{ background: event.calendar_color || 'var(--accent)', color: readableText(event.calendar_color || '') }}>{event.summary || t('calendar.untitled')}</button></div>)}<div aria-label={`${t('calendar.workHoursStart', 'Working hours start')} ${calendarWorkHoursStart} – ${t('calendar.workHoursEnd', 'Working hours end')} ${calendarWorkHoursEnd}`} data-testid="calendar-work-hours-boundary" style={{ ...workHoursBoundary, ...(isToday(day, todayKey) ? workHoursBoundaryToday : {}), top: workHours.start, height: Math.max(0, workHours.end - workHours.start) }} />{isToday(day, todayKey) && <div aria-hidden="true" style={{ ...nowLine, top: nowMinute }}><span style={nowLineDot} /></div>}{timed.map(({ event, geometry, column, columns: count }) => <div key={event.id} style={{ ...timedEvent, top: geometry.start, height: Math.max(18, geometry.end - geometry.start), left: `calc(${column * 100 / count}% + 3px)`, width: `calc(${100 / count}% - 6px)`, padding: 0, display: 'flex', overflow: 'visible' }}><button className="cal-ev" onClick={() => openEdit(event)} onContextMenu={keyboardEvent => { keyboardEvent.preventDefault(); showMenu(event, keyboardEvent); }} onKeyDown={keyboardEvent => invokeMenu(event, keyboardEvent)} title={event.read_only ? t('calendar.readOnly') : t('calendar.edit')} style={{ ...timedEvent, position: 'absolute', inset: 0, width: '100%', height: '100%', background: event.calendar_color || 'var(--accent)', color: readableText(event.calendar_color || ''), cursor: event.read_only ? 'default' : 'pointer' }}><strong style={timedEventTime}>{eventTime(event)}</strong> {event.summary || t('calendar.untitled')}{geometry.end - geometry.start > 30 && event.location && <span style={timedEventLoc}>{event.location}</span>}</button></div>)}</div>;
          })}
        </div>
      </div>
    </div>
  </div>;
});

/** Per-event reminder override. The override lives beside the event on the server
 * (not in the dialog's save payload), so it loads and saves through its own
 * endpoints and read-only events can still customize reminders. */
function EventReminderField({ eventId }: { eventId: string }) {
  const { t } = useTranslation();
  const [choice, setChoice] = useState<'inherit' | 'on' | 'off' | null>(null);
  const [minutes, setMinutes] = useState(30);
  const [mode, setMode] = useState<'inherit' | 'notification' | 'alarm'>('inherit');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api.calendar.getEventReminder(eventId)
      .then((response: { reminder?: { enabled?: boolean; minutesBefore?: number; mode?: string | null } | null }) => {
        if (cancelled) return;
        const reminder = response?.reminder;
        if (!reminder) { setChoice('inherit'); return; }
        setChoice(reminder.enabled === false ? 'off' : 'on');
        if (typeof reminder.minutesBefore === 'number') setMinutes(reminder.minutesBefore);
        setMode(reminder.mode === 'alarm' || reminder.mode === 'notification' ? reminder.mode : 'inherit');
      })
      .catch(() => { if (!cancelled) setChoice('inherit'); });
    return () => { cancelled = true; };
  }, [eventId]);

  const apply = async (nextChoice: 'inherit' | 'on' | 'off', nextMinutes: number, nextMode: 'inherit' | 'notification' | 'alarm') => {
    setBusy(true);
    setError(false);
    try {
      if (nextChoice === 'inherit') {
        await api.calendar.clearEventReminder(eventId);
      } else {
        await api.calendar.setEventReminder(eventId, { enabled: nextChoice === 'on', minutesBefore: nextMinutes, mode: nextMode === 'inherit' ? null : nextMode });
      }
      setChoice(nextChoice);
      setMinutes(nextMinutes);
      setMode(nextMode);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  };

  if (choice === null) return null;
  return (
    <div data-testid="calendar-event-reminder">
      {error && <div role="alert" className="ui-alert">{t('calendar.reminderError')}</div>}
      <div className="ui-form-columns">
        <label>{t('calendar.reminder')}
          <select value={choice} disabled={busy} aria-label={t('calendar.reminder')} onChange={e => { const value = e.target.value === 'on' ? 'on' as const : e.target.value === 'off' ? 'off' as const : 'inherit' as const; void apply(value, minutes, mode); }}>
            <option value="inherit">{t('calendar.reminderInherit')}</option>
            <option value="on">{t('calendar.reminderOn')}</option>
            <option value="off">{t('calendar.reminderOff')}</option>
          </select>
        </label>
        {choice === 'on' && (
          <div className="ui-form-columns" style={{ gridColumn: '1 / -1', paddingLeft: 18 }}>
            <label>{t('calendar.reminderMinutes')}
              <select value={String(minutes)} disabled={busy} onChange={e => { const value = Number(e.target.value); void apply(choice, value, mode); }}>
                {![0, 5, 10, 15, 30, 60, 120, 1440].includes(minutes) ? <option value={String(minutes)}>{minutes}</option> : null}
                {[0, 5, 10, 15, 30, 60, 120, 1440].map(value => <option key={value} value={String(value)}>{value === 0 ? t('accountUi.reminderAtStart') : value >= 60 ? t('calendar.reminderHours', { count: value / 60 }) : String(value)}</option>)}
              </select>
            </label>
            <label>{t('calendar.reminderMode')}
              <select value={mode} disabled={busy} onChange={e => { const value = e.target.value === 'alarm' ? 'alarm' as const : e.target.value === 'notification' ? 'notification' as const : 'inherit' as const; void apply(choice, minutes, value); }}>
                <option value="inherit">{t('calendar.reminderInherit')}</option>
                <option value="notification">{t('calendar.reminderModeNotification')}</option>
                <option value="alarm">{t('calendar.reminderModeAlarm')}</option>
              </select>
            </label>
          </div>
        )}
      </div>
    </div>
  );
}

function EventDialog({ form: initialForm, error, calendars, accounts, saving, onSave, onRetryCancellation, onDelete, onResetInvitation, onClose, t, fullScreen = false }: EventDialogProps) {
  const { i18n } = useTranslation();
  // The draft lives in the dialog: typing re-renders only this subtree, and the
  // page (with its month and time grids) is not involved until Save commits.
  const [form, setForm] = useState(initialForm);
  // Editing a recurring event asks which occurrence the change applies to. The list
  // only carries occurrences, so the master fields (including its rule) are fetched
  // when the dialog opens; both snapshots let a scope switch swap the form values
  // without losing the user's editing.
  const [seriesSnapshot, setSeriesSnapshot] = useState<Partial<CalendarEventFormState> | null>(null);
  const [occurrenceSnapshot, setOccurrenceSnapshot] = useState<Partial<CalendarEventFormState> | null>(() => initialForm.recurrenceId ? editableSnapshot(initialForm) : null);
  // A new seed (another event, or the editor reopened) replaces the whole draft.
  useEffect(() => {
    setForm(initialForm);
    setSeriesSnapshot(null);
    setOccurrenceSnapshot(initialForm.recurrenceId ? editableSnapshot(initialForm) : null);
  }, [initialForm]);
  const seriesId = form.seriesId;
  const occurrenceId = form.recurrenceId;
  const openedId = initialForm.id;
  useEffect(() => {
    if (!seriesId || !occurrenceId) return;
    let cancelled = false;
    // The master carries the rule and the series' own start/end; the row we were
    // clicked on is only one occurrence of it.
    api.calendar.getEvent(seriesId).then(result => {
      if (cancelled) return;
      const master = result?.event;
      if (!master || typeof master !== 'object') return;
      const masterRecord = master as Record<string, unknown>;
      const allDay = Boolean(masterRecord.all_day);
      const stored = recurrenceFormFromStored(masterRecord.recurrence as Parameters<typeof recurrenceFormFromStored>[0], allDay);
      const snapshot: Partial<CalendarEventFormState> = {
        summary: String(masterRecord.summary ?? ''),
        description: String(masterRecord.description ?? ''),
        location: String(masterRecord.location ?? ''),
        url: String(masterRecord.url ?? ''),
        organizer: String(masterRecord.organizer ?? ''),
        attendees: Array.isArray(masterRecord.attendees) ? masterRecord.attendees as string[] : [],
        sendInvites: Boolean(masterRecord.invite_account_id && Array.isArray(masterRecord.attendees) && masterRecord.attendees.length),
        inviteAccountId: String(masterRecord.invite_account_id ?? ''), inviteAliasId: String(masterRecord.invite_alias_id ?? ''),
        allDay,
        startsAt: allDay ? String(masterRecord.starts_at ?? '').slice(0, 10) : toDateTimeLocal(masterRecord.starts_at),
        endsAt: allDay ? String(masterRecord.ends_at ?? '').slice(0, 10) : toDateTimeLocal(masterRecord.ends_at),
        ...stored,
      };
      setSeriesSnapshot(snapshot);
      // A user who switched to "whole series" before the fetch resolved gets the
      // master values now instead of keeping the occurrence's.
      setForm(current => current?.id === openedId && current.editScope === 'series'
        ? { ...current, ...snapshot, editScope: 'series', seriesId, id: openedId }
        : current);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [occurrenceId, openedId, seriesId]);
  const outboxId = form.cancellationDelivery?.outboxId;
  const formId = form.id;
  useEffect(() => {
    if (!formId || !outboxId) return;
    let cancelled = false;
    api.calendar.getCancellationDelivery(formId).then(result => {
      if (cancelled) return;
      const operation = result?.operation;
      const status = result?.invitationStatus;
      if (operation?.kind !== 'cancellation' || operation.outboxId !== outboxId) return;
      setForm(current => current?.id === formId && current.cancellationDelivery?.outboxId === outboxId
        ? { ...current, cancellationDelivery: { outboxId, status: typeof status?.status === 'string' ? status.status : null, lastError: typeof status?.lastError === 'string' ? status.lastError : null } }
        : current);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [formId, outboxId]);
  const changeEditScope = (scope: 'single' | 'following' | 'series') => {
    // "This and following" keeps the occurrence's own time (the remainder starts there) but takes the
    // series' rule fields, so the editor can state what the rest of the series will repeat as.
    const snapshot = scope === 'series'
      ? seriesSnapshot
      : scope === 'following'
        ? (occurrenceSnapshot && seriesSnapshot
          ? { ...occurrenceSnapshot, recurrence: seriesSnapshot.recurrence, recurrencePreserve: seriesSnapshot.recurrencePreserve }
          : occurrenceSnapshot)
        : occurrenceSnapshot;
    if (!snapshot) return;
    onResetInvitation();
    setForm(current => ({ ...current, ...snapshot, editScope: scope }));
  };
  const onChange = (key: string, value: unknown) => { onResetInvitation(); setForm(current => ({ ...current, [key]: value, invitationError: null })); };
  const onAllDayChange = (allDay: boolean) => {
    onResetInvitation();
    setForm(current => ({ ...toggleAllDayTimes(current, allDay), mode: current.mode, calendarId: current.calendarId, attendees: current.attendees }));
  };
  // Save commits the draft; the page returns a patch only for a retryable or
  // failed save, which is merged back into the still-open draft.
  const save = async () => {
    const patch = await onSave(form);
    if (patch) setForm(current => ({ ...current, ...patch }));
  };
  const retryCancellation = async () => {
    const patch = await onRetryCancellation(form);
    if (patch) setForm(current => ({ ...current, ...patch }));
  };
  const attendeeValue = form.attendees.join(', ');
  // A new event may be recurring, and a series edit must be able to change the
  // rule. Editing one occurrence never touches the series rule.
  const recurrenceMode = form.mode === 'create' || form.editScope === 'series' || form.editScope === 'following';
  const recurrence = form.recurrence ?? { frequency: 'none' as const, interval: 1, byWeekday: [] as number[], end: 'never' as const, until: '', count: 1 };
  const setRecurrence = (patch: Partial<typeof recurrence>) => onChange('recurrence', { ...recurrence, ...patch });
  const weekdayOrder = [1, 2, 3, 4, 5, 6, 0];
  const weekdayFormatter = useMemo(() => new Intl.DateTimeFormat(i18n.language, { weekday: 'short' }), [i18n.language]);
  const senderOptions = useMemo(() => calendarSenders(accounts), [accounts]);
  return <Dialog title={form.mode === 'edit' ? t('calendar.editEvent') : t('calendar.newEvent')} closeLabel={t('calendar.close')} onClose={onClose} busy={saving} testId="calendar-event-dialog" className={fullScreen ? 'calendar-event-dialog-full ui-fullscreen' : ''} footer={<>
    <div>{form.mode === 'edit' && <Button variant="danger" disabled={saving} onClick={() => onDelete(form)}>{t('calendar.delete')}</Button>}</div>
    <div style={{ display: 'flex', gap: 8 }}>
      {form.cancellationDelivery && form.cancellationDelivery.status !== 'sent' && <Button disabled={saving} onClick={retryCancellation}>{t('calendar.retrySave')}</Button>}
      <Button disabled={saving} onClick={onClose}>{t('calendar.cancel')}</Button><Button variant="primary" disabled={saving} onClick={save}>{saving ? t('calendar.saving') : t('calendar.save')}</Button>
    </div>
  </>}>
    <div className="ui-form">
      {error && <div role="alert" className="ui-alert">{error}</div>}
      {form.cancellationDelivery?.status && <div role="status" className="ui-alert">{form.cancellationDelivery.status === 'sent' ? t('calendar.invitationCancellationSent') : `${t('calendar.invitationCancellationStatus', { status: form.cancellationDelivery.status })}${form.cancellationDelivery.lastError ? ` (${form.cancellationDelivery.lastError})` : ''}`}</div>}
      {form.mode === 'edit' && form.seriesId && (
        <div className="calendar-edit-scope" data-testid="calendar-edit-scope">
          <span className="calendar-edit-scope-label">{t('calendar.recurrenceScope')}</span>
          <div role="radiogroup" aria-label={t('calendar.recurrenceScope')} className="calendar-edit-scope-options">
            <button type="button" role="radio" aria-checked={form.editScope === 'single'} disabled={!form.editScope} data-testid="calendar-edit-scope-single" onClick={() => changeEditScope('single')}>{t('calendar.deleteScopeSingle')}</button>
            <button type="button" role="radio" aria-checked={form.editScope === 'following'} disabled={seriesSnapshot === null} data-testid="calendar-edit-scope-following" onClick={() => changeEditScope('following')}>{t('calendar.deleteScopeFollowing')}</button>
            <button type="button" role="radio" aria-checked={form.editScope === 'series'} disabled={seriesSnapshot === null} data-testid="calendar-edit-scope-series" onClick={() => changeEditScope('series')}>{t('calendar.deleteScopeAll')}</button>
          </div>
          {form.editScope === 'single' && <p className="calendar-edit-scope-hint">{t('calendar.editOccurrence')}</p>}
          {form.editScope === 'following' && <p className="calendar-edit-scope-hint">{t('calendar.editFollowing')}</p>}
        </div>
      )}
      <label>{t('calendar.titleField')}<input autoFocus value={form.summary} onChange={e => onChange('summary', e.target.value)} /></label>
      <label className="ui-check"><input type="checkbox" checked={form.allDay} onChange={e => onAllDayChange(e.target.checked)} />{t('calendar.allDay')}</label>
      <div className="ui-form-columns"><label>{t('calendar.starts')}<input type={form.allDay ? 'date' : 'datetime-local'} value={form.startsAt} onChange={e => onChange('startsAt', e.target.value)} /></label><label>{t('calendar.ends')}<input type={form.allDay ? 'date' : 'datetime-local'} value={form.endsAt} onChange={e => onChange('endsAt', e.target.value)} /></label></div>
      <label>{t('calendar.calendar')}<select value={form.calendarId} onChange={e => onChange('calendarId', e.target.value)}>{calendars.map(calendar => <option key={calendar.id} value={calendar.id}>{calendar.name}</option>)}</select></label>
      {form.mode === 'edit' && form.id && <EventReminderField eventId={form.id} />}
      <label>{t('calendar.location')}<input value={form.location} onChange={e => onChange('location', e.target.value)} /></label>
      {recurrenceMode && (
        <div className="calendar-recurrence" data-testid="calendar-recurrence">
          <label>{t('calendar.recurrence')}
            <select value={recurrence.frequency} onChange={e => setRecurrence({ frequency: e.target.value as typeof recurrence.frequency })} disabled={form.recurrencePreserve}>
              <option value="none">{t('calendar.recurrenceNone')}</option>
              <option value="daily">{t('calendar.recurrenceDaily')}</option>
              <option value="weekly">{t('calendar.recurrenceWeekly')}</option>
              <option value="monthly">{t('calendar.recurrenceMonthly')}</option>
              <option value="yearly">{t('calendar.recurrenceYearly')}</option>
            </select>
          </label>
          {form.recurrencePreserve && (
            <div role="status" className="ui-alert calendar-recurrence-custom" data-testid="calendar-recurrence-custom">
              <span>{t('calendar.recurrenceCustomHint', { rule: form.recurrenceRaw || '' })}</span>
              <Button onClick={() => onChange('recurrencePreserve', false)}>{t('calendar.recurrenceReplace')}</Button>
            </div>
          )}
          {recurrence.frequency !== 'none' && (
            <div className="calendar-recurrence-options" aria-disabled={form.recurrencePreserve || undefined}>
              <div className="ui-form-columns">
                <label>{t('calendar.recurrenceIntervalLabel')}<input type="number" min={1} max={999} value={recurrence.interval ?? 1} disabled={form.recurrencePreserve} onChange={e => setRecurrence({ interval: Number(e.target.value) })} /></label>
                <label>{t('calendar.recurrenceEndsLabel')}<select value={recurrence.end ?? 'never'} disabled={form.recurrencePreserve} onChange={e => setRecurrence({ end: e.target.value as typeof recurrence.end })}>
                  <option value="never">{t('calendar.recurrenceEndNever')}</option>
                  <option value="until">{t('calendar.recurrenceEndUntil')}</option>
                  <option value="count">{t('calendar.recurrenceEndCount')}</option>
                </select></label>
              </div>
              {recurrence.end === 'until' && <label>{t('calendar.recurrenceEndsLabel')}<input type={form.allDay ? 'date' : 'datetime-local'} value={recurrence.until || ''} disabled={form.recurrencePreserve} onChange={e => setRecurrence({ until: e.target.value })} /></label>}
              {recurrence.end === 'count' && <label>{t('calendar.recurrenceCountLabel')}<input type="number" min={1} max={1000} value={recurrence.count ?? 1} disabled={form.recurrencePreserve} onChange={e => setRecurrence({ count: Number(e.target.value) })} /></label>}
              {recurrence.frequency === 'weekly' && (
                <div className="calendar-recurrence-weekdays" role="group" aria-label={t('calendar.recurrenceWeekdays')}>
                  <span>{t('calendar.recurrenceWeekdays')}</span>
                  <div className="calendar-recurrence-weekday-options">
                    {weekdayOrder.map(day => {
                      const active = (recurrence.byWeekday ?? []).includes(day);
                      return <button key={day} type="button" aria-pressed={active} disabled={form.recurrencePreserve} onClick={() => setRecurrence({ byWeekday: active ? (recurrence.byWeekday ?? []).filter(value => value !== day) : [...(recurrence.byWeekday ?? []), day].sort((left, right) => left - right) })}>{weekdayFormatter.format(new Date(Date.UTC(2024, 0, 7 + day)))}</button>;
                    })}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
      <div className="calendar-description"><span className="calendar-description-label">{t('calendar.description')}</span><RichTextEditor value={form.description} onChange={(html: string) => onChange('description', html)} placeholder={t('calendar.descriptionPlaceholder')} label={t('calendar.description')} testId="calendar-event-description" /></div>
      <div className="calendar-invites ui-form"><label className="ui-check"><input type="checkbox" checked={form.sendInvites} onChange={e => onChange('sendInvites', e.target.checked)} />{t('calendar.sendInvites')}</label>
        {form.sendInvites && <><label>{t('calendar.attendees')}<input value={attendeeValue} onChange={e => onChange('attendees', e.target.value.split(',').map(email => email.trim()).filter(Boolean))} placeholder={t('calendar.attendeesPlaceholder')} /></label>
          <label>{t('calendar.senderAccount')}<select value={calendarSenderValue(form.inviteAccountId || '', form.inviteAliasId)} onChange={e => { const sender = senderOptions.find(item => item.value === e.target.value); onChange('inviteAccountId', sender?.accountId || ''); onChange('inviteAliasId', sender?.aliasId || ''); }}><option value="">{t('calendar.chooseSender')}</option>{senderOptions.map(sender => <option key={sender.value} value={sender.value}>{sender.label}</option>)}</select></label>
          {!accounts.length && <p>{t('calendar.noSenderAccounts')}</p>}</>}
      </div>
    </div>
  </Dialog>;
}


 const calendarSurface: CSSProperties = { overflow: 'auto', display: 'flex', flexDirection: 'column', minHeight: 0, background: 'var(--bg-secondary)' }; const dayGrid: CSSProperties = { display: 'grid', flex: 1, minWidth: 0 }; const dayHeader: CSSProperties = { position: 'sticky', top: 0, zIndex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, minWidth: 0, padding: '7px 6px', borderBottom: '1px solid var(--border-subtle)', background: 'var(--bg-secondary)' }; const dayHeaderWeekday: CSSProperties = { fontFamily: 'var(--font-mono, ui-monospace, monospace)', fontSize: 9.5, letterSpacing: '0.07em', textTransform: 'uppercase', color: 'var(--text-tertiary)' }; const dayHeaderDay: CSSProperties = { fontFamily: 'var(--font-mono, ui-monospace, monospace)', fontSize: 14, fontWeight: 600, color: 'var(--text-primary)', lineHeight: 1 }; const todayDayChip: CSSProperties = { background: 'var(--accent)', color: 'var(--accent-text)', width: 26, height: 26, borderRadius: '50%', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }; const monthCell: CSSProperties = { minWidth: 0, padding: 6, background: 'var(--bg-primary)', display: 'flex', flexDirection: 'column', gap: 2, minHeight: 108, boxSizing: 'border-box', cursor: 'pointer' }; const outCell: CSSProperties = { opacity: .5 }; const weekendCell: CSSProperties = { background: 'color-mix(in srgb, var(--bg-secondary) 55%, var(--bg-primary))' }; const dateChip: CSSProperties = { fontFamily: 'var(--font-mono, ui-monospace, monospace)', fontSize: 11, color: 'var(--text-secondary)', marginBottom: 6, width: 20, height: 20, borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }; const dateChipToday: CSSProperties = { background: 'var(--accent)', color: 'var(--accent-text)', fontWeight: 600 }; const eventStack: CSSProperties = { display: 'grid', minWidth: 0, gap: 2 }; const eventRow: CSSProperties = { display: 'flex', minWidth: 0, gap: 2 }; const eventCard: CSSProperties = { display: 'block', minWidth: 0, gap: 2, flex: 1, width: '100%', textAlign: 'left', border: 0, borderRadius: 4, padding: '2px 6px', color: 'white', fontSize: 11, lineHeight: 1.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }; const eventCardTime: CSSProperties = { fontFamily: 'var(--font-mono, ui-monospace, monospace)', fontSize: 9.5, fontWeight: 400, opacity: .85, marginRight: 4 };
const timeAxisHeader: CSSProperties = { borderRight: '1px solid var(--border-subtle)' }; const timeAxis: CSSProperties = { position: 'relative', height: 1440, borderRight: '1px solid var(--border-subtle)', background: 'var(--bg-tertiary)', color: 'var(--text-tertiary)', fontSize: 10 }; const timeAxisSpan: CSSProperties = { position: 'absolute', right: 8, transform: 'translateY(-50%)', fontFamily: 'var(--font-mono, ui-monospace, monospace)', fontSize: 9.5, color: 'var(--text-tertiary)' }; const timeColumn: CSSProperties = { position: 'relative', height: 1440, background: 'var(--bg-primary)', borderRight: '1px solid var(--border-subtle)', backgroundImage: 'repeating-linear-gradient(to bottom, transparent 0, transparent 59px, var(--border-subtle) 59px, var(--border-subtle) 60px)' }; const weekendColumn: CSSProperties = { background: 'color-mix(in srgb, var(--bg-secondary) 55%, var(--bg-primary))' }; const timedEvent: CSSProperties = { position: 'absolute', zIndex: 1, margin: 0, overflow: 'hidden', border: 0, borderRadius: 4, padding: '2px 6px', color: 'white', textAlign: 'left', fontSize: 11, lineHeight: 1.45, boxSizing: 'border-box' }; const timedEventTime: CSSProperties = { fontFamily: 'var(--font-mono, ui-monospace, monospace)', fontSize: 9.5, fontWeight: 400, opacity: .85, marginRight: 2 }; const timedEventLoc: CSSProperties = { display: 'block', fontSize: 10, opacity: .8, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' };
const workHoursBoundary: CSSProperties = { position: 'absolute', left: 0, right: 0, zIndex: 0, borderTop: '1px solid color-mix(in srgb, var(--accent) 25%, transparent)', borderBottom: '1px solid color-mix(in srgb, var(--accent) 25%, transparent)', background: 'color-mix(in srgb, var(--accent) 5%, transparent)', pointerEvents: 'none' }; const workHoursBoundaryToday: CSSProperties = { background: 'color-mix(in srgb, var(--accent) 7%, transparent)' };
const nowLine: CSSProperties = { position: 'absolute', left: 0, right: 0, height: 2, background: 'var(--red)', zIndex: 4, pointerEvents: 'none' }; const nowLineDot: CSSProperties = { position: 'absolute', left: -1, top: -3, width: 8, height: 8, borderRadius: '50%', background: 'var(--red)' };

const monthDow: CSSProperties = { display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', borderBottom: '1px solid var(--border-subtle)', background: 'var(--bg-secondary)' };
const monthDowCell: CSSProperties = { minWidth: 0, overflow: 'hidden' };
const monthDowLabel: CSSProperties = { display: 'block', padding: '7px 8px', fontFamily: 'var(--font-mono, ui-monospace, monospace)', fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase', color: 'var(--text-tertiary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' };
const eventMoreChip: CSSProperties = { display: 'block', width: '100%', textAlign: 'left', border: 0, borderRadius: 4, padding: '2px 6px', fontSize: 10, fontFamily: 'var(--font-mono, ui-monospace, monospace)', color: 'var(--text-secondary)', background: 'var(--bg-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', cursor: 'pointer' };
