import { NS, child, children, escapeXml, parseXml, type XmlNode } from './xml';
import {
  allpropList,
  calHref,
  ctag,
  emptyPropXml,
  objHref,
  parseSyncToken,
  renderProp,
  resHref,
  syncToken,
} from './props';
import {
  changesSince,
  createCalendar,
  deleteCalendar,
  deleteObject,
  findUidConflict,
  getCalendar,
  getCalendars,
  getObject,
  multiget,
  listObjects,
  putObject,
  updateCalendarProps,
  type ListFilter,
} from './db';
import { parseIcs } from './ical';
import { candidates, eventMatcher, ExpansionLimit } from './occurrences';
import { sha1Hex } from './auth';
import type { Calendar, CalObject, Env, Res, User } from './types';

const XML_HEADERS = { 'Content-Type': 'application/xml; charset=utf-8' };
const ICS_HEADERS = { 'Content-Type': 'text/calendar; charset=utf-8' };
export const MAX_OBJECT_BYTES = 512 * 1024;

// ---------------------------------------------------------------------------
// Response building blocks
// ---------------------------------------------------------------------------

function multistatus(body: string, status = 207): Response {
  const xml =
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"' +
    ' xmlns:CS="http://calendarserver.org/ns/" xmlns:A="http://apple.com/ns/ical/">' +
    body +
    '</D:multistatus>';
  return new Response(xml, { status, headers: XML_HEADERS });
}

/** RFC 3253-style error body, e.g. davError(409, '<C:no-uid-conflict/>'). */
export function davError(status: number, conditionXml: string): Response {
  const xml =
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<D:error xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">' +
    conditionXml +
    '</D:error>';
  return new Response(xml, { status, headers: XML_HEADERS });
}

function propstatXml(propsXml: string[], status: string): string {
  if (!propsXml.length) return '';
  return (
    `<D:propstat><D:prop>${propsXml.join('')}</D:prop>` +
    `<D:status>HTTP/1.1 ${status}</D:status></D:propstat>`
  );
}

function responseXml(href: string, inner: string): string {
  return `<D:response><D:href>${escapeXml(href)}</D:href>${inner}</D:response>`;
}

type PropMode =
  | { type: 'allprop' }
  | { type: 'propname' }
  | { type: 'prop'; props: Array<[string, string]> };

/** Pull the requested property list out of a propfind/report body. */
function requestedProps(root: XmlNode | null): PropMode {
  if (!root) return { type: 'allprop' };
  if (child(root, NS.DAV, 'propname')) return { type: 'propname' };
  const propEl = child(root, NS.DAV, 'prop');
  if (!propEl) return { type: 'allprop' };
  return { type: 'prop', props: propEl.children.map((c) => [c.ns, c.name]) };
}

/** Build the <D:response> for one resource under the given property mode. */
function buildResponse(res: Res, mode: PropMode): string {
  const href = resHref(res);
  if (mode.type === 'propname') {
    const names = allpropList(res.kind)
      .map(([ns, name]) => emptyPropXml(ns, name))
      .filter((x): x is string => x !== null);
    return responseXml(href, propstatXml(names, '200 OK'));
  }

  const wanted: Array<[string, string]> =
    mode.type === 'allprop' ? allpropList(res.kind) : mode.props;

  const found: string[] = [];
  const missing: string[] = [];
  for (const [ns, name] of wanted) {
    const rendered = renderProp(res, ns, name);
    if (rendered !== null) {
      found.push(rendered);
    } else if (mode.type === 'prop') {
      const empty = emptyPropXml(ns, name);
      if (empty) missing.push(empty);
    }
  }

  let inner = propstatXml(found, '200 OK') + propstatXml(missing, '404 Not Found');
  if (!inner) inner = '<D:propstat><D:prop/><D:status>HTTP/1.1 200 OK</D:status></D:propstat>';
  return responseXml(href, inner);
}

// ---------------------------------------------------------------------------
// PROPFIND
// ---------------------------------------------------------------------------

export async function handlePropfind(env: Env, req: Request, res: Res): Promise<Response> {
  const depthHeader = (req.headers.get('Depth') ?? '0').trim().toLowerCase();
  if (depthHeader === 'infinity') {
    return davError(403, '<D:propfind-finite-depth/>');
  }
  const depth = depthHeader === '0' ? 0 : 1;

  const body = await req.text();
  let root: XmlNode | null = null;
  if (body.trim().length) {
    root = parseXml(body);
    if (!root || root.ns !== NS.DAV || root.name !== 'propfind') {
      return new Response('bad propfind body\n', { status: 400 });
    }
  }
  const mode = requestedProps(root);

  const targets: Res[] = [res];
  if (depth === 1) {
    switch (res.kind) {
      case 'root':
        targets.push({ kind: 'principal', user: res.user });
        targets.push({ kind: 'home', user: res.user });
        break;
      case 'home': {
        const cals = await getCalendars(env.DB, res.user);
        for (const cal of cals) targets.push({ kind: 'calendar', user: res.user, cal });
        break;
      }
      case 'calendar': {
        const objs = await listObjects(env.DB, res.cal.id);
        for (const obj of objs) {
          targets.push({ kind: 'object', user: res.user, cal: res.cal, uri: obj.uri, obj });
        }
        break;
      }
      default:
        break; // principals and objects have no children
    }
  }

  return multistatus(targets.map((t) => buildResponse(t, mode)).join(''));
}

// ---------------------------------------------------------------------------
// REPORT
// ---------------------------------------------------------------------------

/**
 * Resolve a client-supplied href to an object uri inside the given calendar.
 * Accepts absolute URLs or absolute paths; returns null for anything outside
 * this calendar.
 */
export function uriFromHref(href: string, username: string, slug: string): string | null {
  let path = href.trim();
  if (!path) return null;
  if (/^https?:\/\//i.test(path)) {
    try {
      path = new URL(path).pathname;
    } catch {
      return null;
    }
  }
  if (!path.startsWith('/')) return null;
  const segs = path.split('/').filter((s) => s.length);
  if (segs.length !== 4) return null;
  let decoded: string[];
  try {
    decoded = segs.map((s) => decodeURIComponent(s));
  } catch {
    return null;
  }
  if (decoded[0] !== 'c' || decoded[1] !== username || decoded[2] !== slug) return null;
  return decoded[3];
}

export async function handleReport(
  env: Env,
  req: Request,
  res: Extract<Res, { kind: 'calendar' }>,
): Promise<Response> {
  const body = await req.text();
  const root = parseXml(body);
  if (!root) return new Response('bad report body\n', { status: 400 });

  if (root.ns === NS.CALDAV && root.name === 'calendar-multiget') {
    return reportMultiget(env, root, res);
  }
  if (root.ns === NS.CALDAV && root.name === 'calendar-query') {
    return reportQuery(env, root, res);
  }
  if (root.ns === NS.DAV && root.name === 'sync-collection') {
    return reportSync(env, root, res);
  }
  return davError(403, '<D:supported-report/>');
}

async function reportMultiget(
  env: Env,
  root: XmlNode,
  res: Extract<Res, { kind: 'calendar' }>,
): Promise<Response> {
  const mode = requestedProps(root);
  const hrefs = children(root, NS.DAV, 'href').map((h) => h.text.trim());
  const uris = hrefs.map(h => uriFromHref(h, res.user.username, res.cal.slug));
  const objects = await multiget(env.DB, res.cal.id, uris.filter((u): u is string => !!u));
  const parts: string[] = [];
  for (const [i, href] of hrefs.entries()) {
    const uri = uris[i];
    const obj = uri ? objects.get(uri) : null;
    if (!obj) {
      parts.push(
        responseXml(href, '<D:status>HTTP/1.1 404 Not Found</D:status>'),
      );
      continue;
    }
    parts.push(
      buildResponse(
        { kind: 'object', user: res.user, cal: res.cal, uri: obj.uri, obj },
        mode,
      ),
    );
  }
  return multistatus(parts.join(''));
}

/** Extract component + time-range from a calendar-query filter, leniently. */
function parseQueryFilter(root: XmlNode): ListFilter {
  const filter: ListFilter = {};
  const filterEl = child(root, NS.CALDAV, 'filter');
  const vcal = filterEl
    ? children(filterEl, NS.CALDAV, 'comp-filter').find(
        (c) => (c.attrs['name'] ?? '').toUpperCase() === 'VCALENDAR',
      )
    : null;
  const inner = vcal ? children(vcal, NS.CALDAV, 'comp-filter') : [];
  if (inner.length === 1) {
    const compName = (inner[0].attrs['name'] ?? '').toUpperCase();
    if (compName) filter.component = compName;
    const tr = child(inner[0], NS.CALDAV, 'time-range');
    if (tr) {
      const start = tr.attrs['start'] ? icsAttrToEpoch(tr.attrs['start']) : null;
      const end = tr.attrs['end'] ? icsAttrToEpoch(tr.attrs['end']) : null;
      if (start !== null) filter.start = start;
      if (end !== null) filter.end = end;
    }
  }
  return filter;
}

function icsAttrToEpoch(v: string): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(v.trim());
  if (!m) return null;
  return Math.floor(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) / 1000);
}

async function reportQuery(
  env: Env,
  root: XmlNode,
  res: Extract<Res, { kind: 'calendar' }>,
): Promise<Response> {
  const mode = requestedProps(root);
  const filter = parseQueryFilter(root);
  let objs = await listObjects(env.DB, res.cal.id, candidates(filter));
  if (filter.component === 'VEVENT' && (filter.start !== undefined || filter.end !== undefined)) {
    try {
      const matches = eventMatcher(filter, env.DEFAULT_TIMEZONE || 'Asia/Shanghai',
        child(root, NS.CALDAV, 'timezone')?.text.trim());
      objs = objs.filter(obj => matches(obj.data!));
    } catch (e) {
      if (e instanceof ExpansionLimit) return davError(507, '<D:number-of-matches-within-limits/>');
      return davError(403, '<C:valid-calendar-data/>');
    }
  }
  const parts = objs.map((obj) =>
    buildResponse({ kind: 'object', user: res.user, cal: res.cal, uri: obj.uri, obj }, mode),
  );
  return multistatus(parts.join(''));
}

async function reportSync(
  env: Env,
  root: XmlNode,
  res: Extract<Res, { kind: 'calendar' }>,
): Promise<Response> {
  const mode = requestedProps(root);
  const token = child(root, NS.DAV, 'sync-token');
  if (!token) return davError(403, '<D:valid-sync-token/>');
  const tokenText = token.text.trim();
  const parsed = tokenText ? parseSyncToken(tokenText) : null;
  if (tokenText && (!parsed || parsed.calId !== res.cal.id || parsed.seq > res.cal.seq ||
      tokenText !== syncToken(res.cal.id, parsed.seq))) {
    return davError(403, '<D:valid-sync-token/>');
  }
  // RFC 6578 §3.4: only incremental sync includes removed member URLs.
  const changes = parsed ? await changesSince(env.DB, res.cal.id, parsed.seq)
                         : await listObjects(env.DB, res.cal.id);
  let maxSeq = res.cal.seq;
  const parts: string[] = [];
  for (const obj of changes) {
    if (obj.seq > maxSeq) maxSeq = obj.seq;
    const href = objHref(res.user.username, res.cal.slug, obj.uri);
    if (obj.deleted) {
      parts.push(responseXml(href, '<D:status>HTTP/1.1 404 Not Found</D:status>'));
    } else {
      parts.push(
        buildResponse(
          { kind: 'object', user: res.user, cal: res.cal, uri: obj.uri, obj },
          mode,
        ),
      );
    }
  }
  parts.push(`<D:sync-token>${syncToken(res.cal.id, maxSeq)}</D:sync-token>`);
  return multistatus(parts.join(''));
}

// ---------------------------------------------------------------------------
// GET / HEAD
// ---------------------------------------------------------------------------

export function handleObjectGet(
  res: Extract<Res, { kind: 'object' }>,
  includeBody: boolean,
): Response {
  const headers = new Headers(ICS_HEADERS);
  headers.set('ETag', res.obj.etag);
  headers.set('Last-Modified', new Date(res.obj.updated_at * 1000).toUTCString());
  return new Response(includeBody ? res.obj.data ?? '' : null, { status: 200, headers });
}

const STRIP_EXPORT_LINE = /^(BEGIN:VCALENDAR|END:VCALENDAR|VERSION[:;]|PRODID[:;]|CALSCALE[:;]|METHOD[:;])/i;

/** GET on a calendar collection: a merged .ics export of all live objects. */
export async function handleCalendarGet(
  env: Env,
  res: Extract<Res, { kind: 'calendar' }>,
  includeBody: boolean,
): Promise<Response> {
  const objs = await listObjects(env.DB, res.cal.id);
  const out: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//caldav-worker//EN',
    `X-WR-CALNAME:${res.cal.displayname.replace(/[\r\n]/g, ' ')}`,
  ];
  for (const obj of objs) {
    if (obj.data == null) continue;
    const lines = obj.data.split(/\r\n|\n|\r/);
    let skipping = false;
    for (const line of lines) {
      if (line.startsWith(' ') || line.startsWith('\t')) {
        if (!skipping && line.length) out.push(line);
        continue;
      }
      skipping = STRIP_EXPORT_LINE.test(line);
      if (!skipping && line.length) out.push(line);
    }
  }
  out.push('END:VCALENDAR');
  const body = out.join('\r\n') + '\r\n';
  const headers = new Headers(ICS_HEADERS);
  headers.set('ETag', `"${ctag(res.cal.id, res.cal.seq)}"`);
  return new Response(includeBody ? body : null, { status: 200, headers });
}

export async function handleHomeGet(env: Env, user: User): Promise<Response> {
  const cals = await getCalendars(env.DB, user);
  const lines = cals.map((c) => `${calHref(user.username, c.slug)}  ${c.displayname}`);
  return new Response(
    `Calendars for ${user.username}:\n\n${lines.join('\n')}\n`,
    { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' } },
  );
}

// ---------------------------------------------------------------------------
// PUT
// ---------------------------------------------------------------------------

function conditionsMet(req: Request, existing: CalObject | null): boolean {
  const match = req.headers.get('If-Match');
  if (match !== null && (!existing || (match.trim() !== '*' &&
      !match.split(',').some(tag => tag.trim() === existing.etag)))) return false;
  const none = req.headers.get('If-None-Match');
  return !existing || none === null || (none.trim() !== '*' &&
    !none.split(',').some(tag => tag.trim().replace(/^W\//, '') === existing.etag));
}

export async function handlePut(
  env: Env,
  req: Request,
  user: User,
  cal: Calendar,
  uri: string,
): Promise<Response> {
  if (uri.length > 255) {
    return new Response('resource name too long\n', { status: 400 });
  }
  const body = await req.text();
  if (new TextEncoder().encode(body).length > MAX_OBJECT_BYTES) {
    return new Response('calendar object too large\n', { status: 413 });
  }
  if (!/^\s*BEGIN:VCALENDAR/i.test(body)) {
    return new Response('expected an iCalendar (text/calendar) body\n', { status: 415 });
  }

  const parsed = parseIcs(body);
  if (!parsed.component || !parsed.uid) {
    return davError(403, '<C:valid-calendar-object-resource/>');
  }
  const allowed = cal.components.split(',').map((c) => c.trim().toUpperCase());
  if (!allowed.includes(parsed.component)) {
    return davError(403, '<C:supported-calendar-component/>');
  }

  const existing = await getObject(env.DB, cal.id, uri);

  if (!conditionsMet(req, existing)) return new Response(null, { status: 412 });

  const etag = `"${await sha1Hex(body)}"`;
  const saved = await putObject(
    env.DB,
    cal.id,
    uri,
    parsed.uid,
    etag,
    body,
    parsed.component,
    parsed.firstOccurrence,
    parsed.lastOccurrence,
    existing,
  );
  if (!saved) {
    const conflict = await findUidConflict(env.DB, cal.id, parsed.uid, uri);
    if (conflict) {
      const href = escapeXml(objHref(user.username, cal.slug, conflict));
      return davError(409, `<C:no-uid-conflict><D:href>${href}</D:href></C:no-uid-conflict>`);
    }
    return new Response(null, { status: 412 });
  }

  return new Response(null, {
    status: existing ? 204 : 201,
    headers: { ETag: etag },
  });
}

// ---------------------------------------------------------------------------
// DELETE
// ---------------------------------------------------------------------------

export async function handleObjectDelete(
  env: Env,
  req: Request,
  cal: Calendar,
  existing: CalObject | null,
): Promise<Response> {
  if (!conditionsMet(req, existing)) return new Response(null, { status: 412 });
  if (!existing) return new Response('not found\n', { status: 404 });
  const removed = await deleteObject(env.DB, cal.id, existing);
  return new Response(null, { status: removed ? 204 : 412 });
}

export async function handleCalendarDelete(env: Env, cal: Calendar): Promise<Response> {
  await deleteCalendar(env.DB, cal.id);
  return new Response(null, { status: 204 });
}

// ---------------------------------------------------------------------------
// MKCALENDAR
// ---------------------------------------------------------------------------

export const SLUG_RE = /^[A-Za-z0-9._~-]{1,64}$/;

export async function handleMkcalendar(
  env: Env,
  req: Request,
  user: User,
  slug: string,
): Promise<Response> {
  if (!SLUG_RE.test(slug)) {
    return new Response(
      'invalid calendar name (allowed: letters, digits, . _ ~ -)\n',
      { status: 400 },
    );
  }

  let displayname = slug;
  let description: string | null = null;
  let color: string | null = null;
  let components: string | null = null;

  const body = await req.text();
  if (body.trim().length) {
    const root = parseXml(body);
    // RFC 4791 MKCALENDAR and RFC 5689 extended MKCOL share the same
    // <set><prop> structure; accept either root element.
    const isMkcalendar = root && root.ns === NS.CALDAV && root.name === 'mkcalendar';
    const isMkcol = root && root.ns === NS.DAV && root.name === 'mkcol';
    if (!isMkcalendar && !isMkcol) {
      return new Response('bad mkcalendar/mkcol body\n', { status: 400 });
    }
    const propEl = child(child(root, NS.DAV, 'set'), NS.DAV, 'prop');
    if (propEl) {
      const dn = child(propEl, NS.DAV, 'displayname');
      if (dn && dn.text.trim()) displayname = dn.text.trim();
      const desc = child(propEl, NS.CALDAV, 'calendar-description');
      if (desc && desc.text.trim()) description = desc.text.trim();
      const col = child(propEl, NS.APPLE, 'calendar-color');
      if (col && col.text.trim()) color = col.text.trim();
      const compSet = child(propEl, NS.CALDAV, 'supported-calendar-component-set');
      if (compSet) {
        const comps = children(compSet, NS.CALDAV, 'comp')
          .map((c) => (c.attrs['name'] ?? '').trim().toUpperCase())
          .filter((c) => /^V[A-Z]+$/.test(c));
        if (comps.length) components = comps.join(',');
      }
    }
  }

  await createCalendar(env.DB, user.id, slug, displayname, description, color, components);
  return new Response(null, { status: 201 });
}

// ---------------------------------------------------------------------------
// PROPPATCH
// ---------------------------------------------------------------------------

export async function handleProppatch(
  env: Env,
  req: Request,
  res: Extract<Res, { kind: 'calendar' }>,
): Promise<Response> {
  const body = await req.text();
  const root = parseXml(body);
  if (!root || root.ns !== NS.DAV || root.name !== 'propertyupdate') {
    return new Response('bad proppatch body\n', { status: 400 });
  }

  const update: { displayname?: string; description?: string | null; color?: string | null } = {};
  const ok: string[] = [];
  const forbidden: string[] = [];

  const consider = (el: XmlNode, removing: boolean): void => {
    const empty = emptyPropXml(el.ns, el.name);
    if (!empty) return;
    if (el.ns === NS.DAV && el.name === 'displayname' && !removing) {
      const v = el.text.trim();
      if (v) {
        update.displayname = v;
        ok.push(empty);
        return;
      }
    } else if (el.ns === NS.CALDAV && el.name === 'calendar-description') {
      update.description = removing ? null : el.text.trim() || null;
      ok.push(empty);
      return;
    } else if (el.ns === NS.APPLE && el.name === 'calendar-color') {
      update.color = removing ? null : el.text.trim() || null;
      ok.push(empty);
      return;
    }
    forbidden.push(empty);
  };

  for (const setEl of children(root, NS.DAV, 'set')) {
    const propEl = child(setEl, NS.DAV, 'prop');
    if (propEl) for (const el of propEl.children) consider(el, false);
  }
  for (const removeEl of children(root, NS.DAV, 'remove')) {
    const propEl = child(removeEl, NS.DAV, 'prop');
    if (propEl) for (const el of propEl.children) consider(el, true);
  }

  // RFC 2518/4918: PROPPATCH is atomic. If anything is forbidden, nothing
  // is applied and the acceptable props are reported as 424.
  if (forbidden.length) {
    const inner =
      propstatXml(forbidden, '403 Forbidden') +
      propstatXml(ok, '424 Failed Dependency');
    return multistatus(responseXml(resHref(res), inner));
  }

  if (Object.keys(update).length) {
    await updateCalendarProps(env.DB, res.cal.id, update);
  }
  return multistatus(responseXml(resHref(res), propstatXml(ok.length ? ok : [], '200 OK') ||
    '<D:propstat><D:prop/><D:status>HTTP/1.1 200 OK</D:status></D:propstat>'));
}
