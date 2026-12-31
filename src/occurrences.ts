import ICAL from 'ical.js';
import { TZDateMini } from '@date-fns/tz';
import type { ListFilter } from './db';

type Zone = InstanceType<typeof ICAL.Timezone>;
type Component = InstanceType<typeof ICAL.Component>;
type Time = InstanceType<typeof ICAL.Time>;
const DAY = 86400;
const MAX_INSTANCES = 10000;

// Old D1 rows use wall-clock seconds. Keep them usable without a destructive
// rebuild. The widened SQL window is only a candidate filter, never the result.
export function candidates(filter: ListFilter): ListFilter {
  if (filter.component !== 'VEVENT') return filter;
  return { ...filter,
    start: filter.start === undefined ? undefined : filter.start - DAY,
    end: filter.end === undefined ? undefined : filter.end + DAY,
  };
}

// ical.js reads embedded VTIMEZONEs. Supply the runtime's IANA data for
// clients that send just TZID. Keep the resolver local to a single REPORT.
function ianaZone(tzid: string): Zone {
  const zone = new ICAL.Timezone({ tzid });
  zone.utcOffset = t => {
    const args = [t.year, t.month - 1, t.day, t.hour, t.minute, t.second] as const;
    const instant = new TZDateMini(...args, tzid).getTime();
    if (!Number.isFinite(instant)) throw new Error('Unknown time zone');
    return (Date.UTC(...args) - instant) / 1000;
  };
  return zone;
}

export class ExpansionLimit extends Error {}

export function eventMatcher(filter: ListFilter, defaultZone: string, queryZone?: string) {
  const lo = filter.start ?? -Infinity;
  const hi = filter.end ?? Infinity;
  const zones = new Map<string, Zone>();
  const zoneFor = (name: string) => {
    if (!zones.has(name)) zones.set(name, ianaZone(name));
    return zones.get(name)!;
  };
  let floating = zoneFor(defaultZone);
  if (queryZone) {
    const component = new ICAL.Component(ICAL.parse(queryZone));
    const tz = component.name === 'vtimezone' ? component : component.getFirstSubcomponent('vtimezone');
    if (!tz) throw new Error('Invalid query time zone');
    floating = new ICAL.Timezone(tz);
  }

  function bindZones(component: Component) {
    for (const name of ['dtstart', 'dtend', 'recurrence-id', 'rdate', 'exdate']) {
      for (const property of component.getAllProperties(name)) {
        const id = property.getParameter('tzid');
        for (const value of property.getValues()) {
          if (value instanceof ICAL.Time && value.zone === ICAL.Timezone.localTimezone) {
            value.zone = typeof id === 'string' ? zoneFor(id) : floating;
          }
        }
      }
    }
  }

  function overlaps(start: Time, end: Time): boolean {
    const a = start.toUnixTime(), b = end.toUnixTime();
    return a < hi && (a === b ? a >= lo : b > lo);
  }

  function matches(text: string): boolean {
    const components = new ICAL.Component(ICAL.parse(text)).getAllSubcomponents('vevent');
    const master = components.find(c => !c.hasProperty('recurrence-id'));
    for (const c of components) bindZones(c);
    // An exception may be moved *before* the start of its original slot, even
    // before DTSTART. Check the explicit instances before stopping the iterator.
    for (const c of components) {
      if (c === master || !c.hasProperty('dtstart')) continue;
      const override = new ICAL.Event(c);
      if (overlaps(override.startDate, override.endDate)) return true;
    }
    if (!master) return false;
    const event = new ICAL.Event(master);
    if (!event.isRecurring()) return overlaps(event.startDate, event.endDate);
    // RecurExpansion doesn't include DTSTART on its own for RDATE-only sets.
    if (master.hasProperty('rdate') && !master.hasProperty('rrule')) {
      master.addPropertyWithValue('rdate', event.startDate.clone());
    }
    const instances = event.iterator();
    let advance = 0;
    for (const c of components) {
      if (c.getFirstProperty('recurrence-id')?.getParameter('range') === 'THISANDFUTURE') {
        const e = new ICAL.Event(c);
        advance = Math.max(advance, e.recurrenceId.toUnixTime() - e.startDate.toUnixTime() + DAY);
      }
    }
    for (let i = 0; i < MAX_INSTANCES; i++) {
      const next = instances.next();
      if (!next || next.toUnixTime() >= hi + advance) return false;
      const detail = event.getOccurrenceDetails(next);
      if (detail.startDate && overlaps(detail.startDate, detail.endDate)) return true;
    }
    // Never report an empty/free slot if expansion could not finish.
    throw new ExpansionLimit();
  }
  return matches;
}
