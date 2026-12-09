import ICAL from 'ical.js';
import { isHtmlDescription, sanitizeDescriptionHtml } from './richText.js';

export interface ICalProperty {
  name: string;
  parameters: Record<string, string | undefined>;
  value: string;
}

export interface ParsedICalendarEvent {
  uid: string;
  startsAt: Date;
  endsAt: Date;
  allDay: boolean;
  timeZone: string | null;
  summary: string | null;
  description: string | null;
  location: string | null;
  url: string | null;
  organizer: string | null;
  attendees: string[];
  raw: string;
}

export type ZoneResolver = (tzid: string) => ICAL.Timezone | null;

// Resolve TZID references against the VTIMEZONE definitions of one calendar
// resource. `parsedRoot` lets a caller that already parsed the document reuse
// that parse instead of paying for a second one.
export function calendarZoneResolver(raw: string, parsedRoot: ICAL.Component | null = null): ZoneResolver {
  let component: ICAL.Component | null = parsedRoot;
  // The cache is scoped to this resolver, i.e. to one resource and its current
  // revision. Two different documents may declare the same TZID with different
  // offsets, so a TZID alone is never a valid cache key across resources.
  const zones = new Map<string, ICAL.Timezone | null>();
  return (tzid: string): ICAL.Timezone | null => {
    try {
      if (zones.has(tzid)) return zones.get(tzid) ?? null;
      component ??= new ICAL.Component(ICAL.parse(raw));
      const definition = component.getAllSubcomponents('vtimezone').find((zone: ICAL.Component) => zone.getFirstPropertyValue('tzid') === tzid);
      // An empty context cannot define an offset; use Intl for known IANA IDs.
      let resolved = null;
      if (definition?.getAllSubcomponents().some((child: ICAL.Component) => ['standard', 'daylight'].includes(child.name))) {
        resolved = new ICAL.Timezone({ component: definition, tzid });
      }
      zones.set(tzid, resolved);
      return resolved;
    } catch { return null; }
  };
}

function unfoldICalendarLines(raw: string): string[] {
  const lines: string[] = [];
  for (const physicalLine of raw.split(/\r\n|\n|\r/)) {
    if (/^[ \t]/.test(physicalLine) && lines.length) lines[lines.length - 1] += physicalLine.slice(1);
    else if (physicalLine) lines.push(physicalLine);
  }
  return lines;
}

export function propertyFromLine(line: string): ICalProperty | null {
  let quoted = false;
  let separator = -1;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '"') quoted = !quoted;
    if (line[i] === ':' && !quoted) { separator = i; break; }
  }
  if (separator < 1) return null;
  const [name, ...parameterParts] = line.slice(0, separator).split(/;(?=(?:[^"]*"[^"]*")*[^"]*$)/);
  const parameters: Record<string, string> = Object.fromEntries(parameterParts.map((part): [string, string] => {
    const parameterSeparator = part.indexOf('=');
    if (parameterSeparator < 1) return [part.toUpperCase(), ''];
    return [part.slice(0, parameterSeparator).toUpperCase(), part.slice(parameterSeparator + 1).replace(/^"|"$/g, '')];
  }));
  return { name: name.toUpperCase(), parameters, value: line.slice(separator + 1) };
}

function unescapeICalendarText(value: string): string {
  return value.replace(/\\([\\;,nN])/g, (_match, escaped) => (escaped.toLowerCase() === 'n' ? '\n' : escaped));
}

function utcDate(year: number, month: number, day: number, hour = 0, minute = 0, second = 0): Date | null {
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    && date.getUTCHours() === hour && date.getUTCMinutes() === minute && date.getUTCSeconds() === second ? date : null;
}

// Constructing an Intl.DateTimeFormat is expensive relative to formatting, and a
// single recurrence expansion asks for the same zone hundreds of times. The
// formatter is immutable and safe to share, so keep a small LRU keyed by zone.
// A null entry records an unusable zone id so it is not probed again.
const TIME_ZONE_FORMATTER_LIMIT = 64;
const timeZoneFormatters = new Map<string, Intl.DateTimeFormat | null>();

function timeZoneFormatter(timeZone: string): Intl.DateTimeFormat | null {
  const cached = timeZoneFormatters.get(timeZone);
  if (cached !== undefined) {
    // Refresh recency so a hot zone survives the eviction below.
    timeZoneFormatters.delete(timeZone);
    timeZoneFormatters.set(timeZone, cached);
    return cached;
  }
  let formatter: Intl.DateTimeFormat | null;
  try {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
  } catch {
    formatter = null;
  }
  if (timeZoneFormatters.size >= TIME_ZONE_FORMATTER_LIMIT) {
    const oldest = timeZoneFormatters.keys().next().value;
    if (oldest !== undefined) timeZoneFormatters.delete(oldest);
  }
  timeZoneFormatters.set(timeZone, formatter);
  return formatter;
}

function timeZoneParts(date: Date, timeZone: string): Record<string, number> | null {
  const formatter = timeZoneFormatter(timeZone);
  if (!formatter) return null;
  try {
    const parts = formatter.formatToParts(date);
    return Object.fromEntries(parts.filter((part) => part.type !== 'literal').map((part): [string, number] => [part.type, Number(part.value)]));
  } catch {
    return null;
  }
}

function localDateInTimeZone(year: number, month: number, day: number, hour: number, minute: number, second: number, timeZone: string): Date | null {
  const wallTime = utcDate(year, month, day, hour, minute, second);
  if (!wallTime) return null;
  let instant = wallTime;
  for (let attempt = 0; attempt < 3; attempt++) {
    const parts = timeZoneParts(instant, timeZone);
    if (!parts) return null;
    const offset = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - instant.getTime();
    instant = new Date(wallTime.getTime() - offset);
  }
  const resolved = timeZoneParts(instant, timeZone);
  return resolved && resolved.year === year && resolved.month === month && resolved.day === day
    && resolved.hour === hour && resolved.minute === minute && resolved.second === second ? instant : null;
}

export function parseUtc(value: string | null | undefined): Date | null {
  if (typeof value !== 'string' || !/^\d{8}T\d{6}Z$/.test(value)) return null;
  return utcDate(Number(value.slice(0, 4)), Number(value.slice(4, 6)), Number(value.slice(6, 8)), Number(value.slice(9, 11)), Number(value.slice(11, 13)), Number(value.slice(13, 15)));
}

export function parseICalendarDate(property: Pick<ICalProperty, 'value' | 'parameters'>, zoneFor?: ZoneResolver): { date: Date; allDay: boolean; timeZone: string | null } | null {
  const { value, parameters } = property;
  const dateOnly = parameters.VALUE?.toUpperCase() === 'DATE' || /^\d{8}$/.test(value);
  if (dateOnly) {
    if (!/^\d{8}$/.test(value)) return null;
    const date = utcDate(Number(value.slice(0, 4)), Number(value.slice(4, 6)), Number(value.slice(6, 8)));
    return date && { date, allDay: true, timeZone: null };
  }
  const match = value.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/);
  if (!match || (parameters.VALUE && parameters.VALUE.toUpperCase() !== 'DATE-TIME')) return null;
  const [, year, month, day, hour, minute, second, utc] = match;
  const numeric = [year, month, day, hour, minute, second].map(Number) as [number, number, number, number, number, number];
  if (utc) {
    if (parameters.TZID) return null;
    const date = utcDate(...numeric);
    return date && { date, allDay: false, timeZone: null };
  }
  const timeZone = parameters.TZID;
  if (!timeZone) {
    // RFC 5545 allows a floating time. It names no instant, so it is read as
    // UTC - the same rule the provider adapters apply to unzoned stamps.
    const date = utcDate(...numeric);
    return date && { date, allDay: false, timeZone: null };
  }
  if (!utcDate(...numeric)) return null;
  let date;
  const zone = zoneFor?.(timeZone);
  if (zone) {
    try {
      const [year, month, day, hour, minute, second] = numeric;
      date = ICAL.Time.fromData({ year, month, day, hour, minute, second }, zone).toJSDate();
    } catch { return null; }
  } else date = localDateInTimeZone(...numeric, timeZone);
  return date && { date, allDay: false, timeZone };
}

function parseDuration(value: string): number | null {
  const match = value.match(/^P(?:(\d+)W|(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?)$/);
  if (!match) return null;
  const milliseconds = ((Number(match[1] || 0) * 7 + Number(match[2] || 0)) * 24 * 60 * 60
    + Number(match[3] || 0) * 60 * 60 + Number(match[4] || 0) * 60 + Number(match[5] || 0)) * 1000;
  return milliseconds > 0 ? milliseconds : null;
}

// `parsedRoot` lets a caller that already parsed the document (for grouping,
// for example) reuse that parse instead of paying for another one here.
export function parseCalendarEvent(raw: unknown, parsedRoot: ICAL.Component | null = null): ParsedICalendarEvent | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 1024 * 1024) return null;
  const lines = unfoldICalendarLines(raw);
  const componentLines = lines.map((line) => line.toUpperCase());
  const starts = componentLines.filter((line) => line === 'BEGIN:VEVENT');
  const ends = componentLines.filter((line) => line === 'END:VEVENT');
  const start = componentLines.indexOf('BEGIN:VEVENT');
  const end = componentLines.indexOf('END:VEVENT');
  if (starts.length > 1 && starts.length === ends.length) {
    try {
      // The caller's component is never mutated: this branch removes exception
      // components before normalizing the master.
      const root = parsedRoot
        ? new ICAL.Component(structuredClone(parsedRoot.toJSON()))
        : new ICAL.Component(ICAL.parse(raw));
      const events = root.getAllSubcomponents('vevent');
      const uid = events[0]?.getFirstPropertyValue('uid');
      if (!uid || events.some(event => event.getFirstPropertyValue('uid') !== uid) || events.filter(event => !event.hasProperty('recurrence-id')).length > 1) return null;
      const master = events.find(event => !event.hasProperty('recurrence-id')) || events[0];
      for (const event of events) if (event !== master) root.removeSubcomponent(event);
      const parsed = parseCalendarEvent(root.toString(), root);
      return parsed && { ...parsed, raw };
    } catch { return null; }
  }
  if (starts.length !== 1 || ends.length !== 1 || start < 0 || end <= start) return null;
  // VALARM and other nested components may carry their own DTSTART/SUMMARY.
  let depth = 0;
  const rawProperties = lines.slice(start + 1, end).filter(line => {
    if (/^BEGIN:/i.test(line)) { depth++; return false; }
    if (/^END:/i.test(line)) { depth--; return false; }
    return depth === 0;
  }).map(propertyFromLine);
  if (rawProperties.some((property) => !property)) return null;
  const properties = rawProperties.filter((property): property is ICalProperty => property !== null);
  const zoneFor = calendarZoneResolver(raw, parsedRoot);
  // Recurrence, alarms, attendees and other standard properties remain in the
  // raw object for round-trip interoperability. The normalized row is the
  // base-event projection. Recurrence information is retained in the resource.
  const named = (name: string) => properties.filter((property) => property.name === name);
  const [uid] = named('UID');
  const [startProperty] = named('DTSTART');
  const [endProperty] = named('DTEND');
  const [durationProperty] = named('DURATION');
  if (!uid || !uid.value.trim() || named('UID').length !== 1 || !startProperty || named('DTSTART').length !== 1
    || named('DTEND').length > 1 || named('DURATION').length > 1 || (endProperty && durationProperty)) return null;
  const startsAt = parseICalendarDate(startProperty, zoneFor);
  if (!startsAt) return null;
  let endsAt: { date: Date; allDay: boolean; timeZone?: string | null };
  let implicitEnd = false;
  if (endProperty) {
    const end = parseICalendarDate(endProperty, zoneFor);
    if (!end || end.allDay !== startsAt.allDay) return null;
    endsAt = end;
  } else if (durationProperty) {
    const duration = parseDuration(durationProperty.value);
    if (!duration || (startsAt.allDay && duration % (24 * 60 * 60 * 1000))) return null;
    endsAt = { date: new Date(startsAt.date.getTime() + duration), allDay: startsAt.allDay };
  } else if (startsAt.allDay) {
    endsAt = { date: new Date(startsAt.date.getTime() + 24 * 60 * 60 * 1000), allDay: true, timeZone: null };
  } else {
    // DTEND and DURATION are both optional: a timed event without either is
    // instantaneous at its start rather than invalid.
    endsAt = { date: startsAt.date, allDay: false, timeZone: startsAt.timeZone };
    implicitEnd = true;
  }
  if (!implicitEnd && endsAt.date <= startsAt.date) return null;
  const [summary] = named('SUMMARY');
  return {
    uid: uid.value,
    startsAt: startsAt.date,
    endsAt: endsAt.date,
    allDay: startsAt.allDay,
    timeZone: startsAt.timeZone,
    summary: summary ? unescapeICalendarText(summary.value) : null,
    description: eventDescription(named, raw),
    location: named('LOCATION')[0] ? unescapeICalendarText(named('LOCATION')[0].value) : null,
    url: named('URL')[0]?.value || null,
    organizer: named('ORGANIZER')[0]?.value.replace(/^mailto:/i, '') || null,
    attendees: named('ATTENDEE').map(property => property.value.replace(/^mailto:/i, '')),
    raw,
  };
}


// The description a mail-derived invitation should display. RFC 5545 keeps the
// text in DESCRIPTION and the HTML alternative in X-ALT-DESC;FMTTYPE=text/html.
// Rendering the HTML when a sender provided it is what makes an invitation
// accepted from mail look like the mail it came from. When only DESCRIPTION
// exists it is used verbatim (raw HTML in DESCRIPTION is rendered as HTML by the
// reader), and an unparsable resource still falls back to the flattened text.
function eventDescription(named: (name: string) => ICalProperty[], raw: string): string | null {
  const htmlAlternative = named('X-ALT-DESC').find((property) => /html/i.test(String(property.parameters?.FMTTYPE || '')));
  if (htmlAlternative) {
    const html = sanitizeDescriptionHtml(unescapeICalendarText(htmlAlternative.value));
    if (isHtmlDescription(html)) return html;
  }
  const plain = named('DESCRIPTION')[0];
  if (plain) return sanitizeDescriptionHtml(unescapeICalendarText(plain.value));
  try {
    return calendarDescription(new ICAL.Component(ICAL.parse(raw)).getFirstSubcomponent('vevent'));
  } catch {
    return null;
  }
}

// The description of a parsed component, ready for the mail-like reader: the
// HTML alternative when the sender provided one, otherwise DESCRIPTION verbatim
// (raw markup in DESCRIPTION is rendered as HTML). Anything HTML is sanitized
// with the same policy as a compose body before it leaves this module.
export function calendarDescription(component: ICAL.Component | null): string | null {
  if (!component) return null;
  const html = component.getAllProperties('x-alt-desc').find(property => /html/i.test(String(property.getParameter('fmttype'))))?.getFirstValue();
  const sanitizedHtml = html ? sanitizeDescriptionHtml(String(html)) : null;
  if (isHtmlDescription(sanitizedHtml)) return sanitizedHtml;
  const plain = component.getFirstPropertyValue('description');
  return plain ? sanitizeDescriptionHtml(String(plain)) : null;
}
