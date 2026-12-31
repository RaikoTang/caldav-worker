// Minimal iCalendar parsing: enough to extract the UID, the main component
// type and a conservative [first_occurrence, last_occurrence] window for
// time-range filtering. We never rewrite the user's data; the original bytes
// are stored and served verbatim.

/** 9999-12-31T23:59:59Z - used for open-ended recurrences. */
export const MAX_TIME = 253402300799;

export interface IcsProp {
  name: string;
  params: Record<string, string>;
  value: string;
}

export interface ParsedIcs {
  uid: string | null;
  /** VEVENT | VTODO | VJOURNAL of the first scheduling component found. */
  component: string | null;
  firstOccurrence: number | null;
  lastOccurrence: number | null;
}

/** Join folded lines (continuations start with a space or tab). */
export function unfoldLines(text: string): string[] {
  const raw = text.split(/\r\n|\n|\r/);
  const out: string[] = [];
  for (const line of raw) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && out.length) {
      out[out.length - 1] += line.slice(1);
    } else if (line.length) {
      out.push(line);
    }
  }
  return out;
}

/** Parse `NAME;PARAM=a;OTHER="q:uoted":value` into its parts. */
export function parseLine(line: string): IcsProp | null {
  let inQuote = false;
  let colon = -1;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') inQuote = !inQuote;
    else if (c === ':' && !inQuote) {
      colon = i;
      break;
    }
  }
  if (colon === -1) return null;
  const left = line.slice(0, colon);
  const value = line.slice(colon + 1);

  // Split the left side on ';' outside quotes.
  const parts: string[] = [];
  let start = 0;
  inQuote = false;
  for (let i = 0; i < left.length; i++) {
    const c = left[i];
    if (c === '"') inQuote = !inQuote;
    else if (c === ';' && !inQuote) {
      parts.push(left.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(left.slice(start));

  const name = parts[0].trim().toUpperCase();
  if (!name) return null;
  const params: Record<string, string> = {};
  for (let i = 1; i < parts.length; i++) {
    const eq = parts[i].indexOf('=');
    if (eq === -1) continue;
    const pName = parts[i].slice(0, eq).trim().toUpperCase();
    let pVal = parts[i].slice(eq + 1).trim();
    if (pVal.startsWith('"') && pVal.endsWith('"') && pVal.length >= 2) {
      pVal = pVal.slice(1, -1);
    }
    params[pName] = pVal;
  }
  return { name, params, value };
}

/**
 * Convert an iCalendar DATE or DATE-TIME value to epoch seconds.
 * This is only the coarse SQL index. occurrences.ts widens the range before
 * doing the precise time zone and recurrence check for VEVENT queries.
 */
export function icsDateToEpoch(value: string): number | null {
  const v = value.trim();
  let m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/.exec(v);
  if (m) {
    return Math.floor(
      Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) / 1000,
    );
  }
  m = /^(\d{4})(\d{2})(\d{2})$/.exec(v);
  if (m) {
    return Math.floor(Date.UTC(+m[1], +m[2] - 1, +m[3]) / 1000);
  }
  return null;
}

function isDateOnly(prop: IcsProp): boolean {
  if ((prop.params['VALUE'] ?? '').toUpperCase() === 'DATE') return true;
  return /^\d{8}$/.test(prop.value.trim());
}

/** Parse an RFC 5545 duration (e.g. P1D, PT1H30M, -PT15M) into seconds. */
export function durationToSeconds(value: string): number | null {
  const m =
    /^([+-]?)P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(
      value.trim(),
    );
  if (!m) return null;
  const sign = m[1] === '-' ? -1 : 1;
  const weeks = m[2] ? +m[2] : 0;
  const days = m[3] ? +m[3] : 0;
  const hours = m[4] ? +m[4] : 0;
  const mins = m[5] ? +m[5] : 0;
  const secs = m[6] ? +m[6] : 0;
  const total =
    weeks * 604800 + days * 86400 + hours * 3600 + mins * 60 + secs;
  return sign * total;
}

const SCHEDULING_COMPONENTS = new Set(['VEVENT', 'VTODO', 'VJOURNAL']);

interface Instance {
  type: string;
  props: IcsProp[];
}

function prop(inst: Instance, name: string): IcsProp | null {
  for (const p of inst.props) if (p.name === name) return p;
  return null;
}

/**
 * Extract UID, component type and a conservative occurrence window from an
 * iCalendar stream. Multiple instances of the same component (recurrence
 * overrides) are merged. Open-ended recurrences extend to MAX_TIME.
 */
export function parseIcs(text: string): ParsedIcs {
  const lines = unfoldLines(text);
  const instances: Instance[] = [];
  const stack: string[] = [];
  let current: Instance | null = null;

  for (const line of lines) {
    const p = parseLine(line);
    if (!p) continue;
    if (p.name === 'BEGIN') {
      const type = p.value.trim().toUpperCase();
      stack.push(type);
      // Only collect components that sit directly inside VCALENDAR.
      if (
        SCHEDULING_COMPONENTS.has(type) &&
        current === null &&
        stack.length >= 1
      ) {
        current = { type, props: [] };
      }
      continue;
    }
    if (p.name === 'END') {
      const type = p.value.trim().toUpperCase();
      while (stack.length && stack[stack.length - 1] !== type) stack.pop();
      if (stack.length) stack.pop();
      if (current && current.type === type) {
        instances.push(current);
        current = null;
      }
      continue;
    }
    // Properties directly inside the scheduling component (not inside VALARM).
    if (current && stack[stack.length - 1] === current.type) {
      current.props.push(p);
    }
  }
  if (current) instances.push(current);

  if (!instances.length) {
    return { uid: null, component: null, firstOccurrence: null, lastOccurrence: null };
  }

  const component = instances[0].type;
  let uid: string | null = null;
  let first: number | null = null;
  let last: number | null = null;
  let openEnded = false;

  for (const inst of instances) {
    if (inst.type !== component) continue;
    if (uid === null) {
      const u = prop(inst, 'UID');
      if (u && u.value.trim()) uid = u.value.trim();
    }

    const dtstartProp = prop(inst, 'DTSTART');
    const dtstart = dtstartProp ? icsDateToEpoch(dtstartProp.value) : null;
    const allDay = dtstartProp ? isDateOnly(dtstartProp) : false;

    let start: number | null = dtstart;
    let end: number | null = null;

    if (component === 'VEVENT') {
      const dtendProp = prop(inst, 'DTEND');
      const durProp = prop(inst, 'DURATION');
      if (dtendProp) end = icsDateToEpoch(dtendProp.value);
      else if (durProp && dtstart !== null) {
        const d = durationToSeconds(durProp.value);
        end = d !== null ? dtstart + d : null;
      } else if (dtstart !== null) {
        end = allDay ? dtstart + 86400 : dtstart;
      }
    } else if (component === 'VTODO') {
      const dueProp = prop(inst, 'DUE');
      const durProp = prop(inst, 'DURATION');
      const due = dueProp ? icsDateToEpoch(dueProp.value) : null;
      if (start === null) start = due;
      if (due !== null) end = due;
      else if (durProp && dtstart !== null) {
        const d = durationToSeconds(durProp.value);
        end = d !== null ? dtstart + d : dtstart;
      } else end = start;
    } else {
      // VJOURNAL
      if (dtstart !== null) end = allDay ? dtstart + 86400 : dtstart;
    }

    if (start !== null && (first === null || start < first)) first = start;
    if (end !== null && (last === null || end > last)) last = end;
    if (start !== null && (last === null || start > last)) last = start;

    // Recurrence handling: be conservative. Anything we cannot bound exactly
    // extends the window to MAX_TIME, which only ever over-matches.
    if (prop(inst, 'RDATE')) openEnded = true;
    const rrule = prop(inst, 'RRULE');
    if (rrule) {
      const untilMatch = /(?:^|;)UNTIL=([^;]+)/i.exec(rrule.value);
      const hasCount = /(?:^|;)COUNT=/i.test(rrule.value);
      if (untilMatch && !hasCount) {
        const until = icsDateToEpoch(untilMatch[1]);
        if (until !== null) {
          // Last occurrence may start at UNTIL; add the instance duration.
          const dur =
            start !== null && end !== null && end > start ? end - start : 0;
          const lastEnd = Math.min(until + dur, MAX_TIME);
          if (last === null || lastEnd > last) last = lastEnd;
        } else {
          openEnded = true;
        }
      } else {
        openEnded = true;
      }
    }
  }

  if (openEnded) last = MAX_TIME;
  // RDATE may precede DTSTART. A range override can shift the final instance.
  if (instances.some(inst => prop(inst, 'RDATE'))) first = null;
  if (instances.some(inst => prop(inst, 'RECURRENCE-ID')?.params.RANGE)) last = null;
  return { uid, component, firstOccurrence: first, lastOccurrence: last };
}
