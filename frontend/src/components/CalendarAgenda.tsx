import { useMemo } from 'react';
import { agendaDays, sortedDayEvents } from './calendarView.ts';
import type { TFunction } from 'i18next';
import type { CalendarViewEvent } from './calendarView';
import { EmptyState } from './ui.tsx';

function formatEventTime(value: CalendarViewEvent['starts_at'], locale: string): string {
  if (value instanceof Date) return value.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
  if (typeof value === 'string' || typeof value === 'number') {
    return new Date(value).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
  }
  return '';
}

function isReadOnly(value: unknown): boolean {
  return value === true;
}

function AgendaEntries({ events, locale, onOpen, t }: {
  events: CalendarViewEvent[];
  locale: string;
  onOpen: (event: CalendarViewEvent) => void;
  t: TFunction;
}) {
  return events.map(event => <button key={event.id} type="button" className="calendar-agenda-entry" onClick={() => onOpen(event)}>
    <span className="calendar-agenda-color" style={{ background: event.calendar_color || 'var(--accent)' }} />
    <span className="calendar-agenda-time">{event.all_day || event.allDay ? t('calendar.allDay') : <>{formatEventTime(event.starts_at, locale)}<br />{formatEventTime(event.ends_at, locale)}</>}</span>
    <span className="calendar-agenda-text"><strong>{event.summary || t('calendar.untitled')}</strong>{event.location && <small>{event.location}</small>}{isReadOnly(event.read_only) && <small>{t('calendar.readOnly')}</small>}</span>
  </button>);
}

export default function CalendarAgenda({ events, anchor, locale, onOpen, t, monthly = false }: {
  events: CalendarViewEvent[];
  anchor: Date;
  locale: string;
  onOpen: (event: CalendarViewEvent) => void;
  t: TFunction;
  monthly?: boolean;
}) {
  // Both views derive from the same event list and anchor, so a parent
  // re-render that changes neither reuses the previous grouping and sorting.
  const groups = useMemo(() => monthly ? agendaDays(events, anchor) : null, [anchor, events, monthly]);
  const entries = useMemo(() => monthly ? [] : sortedDayEvents(events, anchor), [anchor, events, monthly]);
  if (monthly) {
    return <div data-testid="calendar-agenda-view" className="calendar-month-agenda">
      {groups?.length ? groups.map(({ day, events: dayEvents }) => <section key={day.toISOString()}>
        <h3>{day.toLocaleDateString(locale, { weekday: 'long', day: 'numeric', month: 'long' })}</h3>
        <AgendaEntries events={dayEvents} locale={locale} onOpen={onOpen} t={t} />
      </section>) : <EmptyState title={t('calendar.emptyMonth')} />}
    </div>;
  }
  return <div data-testid="calendar-day-agenda">
    <h2>{anchor.toLocaleDateString(locale, { weekday: 'long', day: 'numeric', month: 'long' })}</h2>
    <p className="calendar-agenda-count">{t('calendar.eventCount', { count: entries.length })}</p>
    {entries.length ? <AgendaEntries events={entries} locale={locale} onOpen={onOpen} t={t} /> : <EmptyState title={t('calendar.emptyDay')} />}
  </div>;
}
