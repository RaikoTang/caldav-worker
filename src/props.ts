import { NS, escapeXml } from './xml';
import type { Res } from './types';

// ---------------------------------------------------------------------------
// Hrefs
// ---------------------------------------------------------------------------

export function principalHref(username: string): string {
  return `/p/${encodeURIComponent(username)}/`;
}

export function homeHref(username: string): string {
  return `/c/${encodeURIComponent(username)}/`;
}

export function calHref(username: string, slug: string): string {
  return `${homeHref(username)}${encodeURIComponent(slug)}/`;
}

export function objHref(username: string, slug: string, uri: string): string {
  return `${calHref(username, slug)}${encodeURIComponent(uri)}`;
}

export function resHref(res: Res): string {
  switch (res.kind) {
    case 'root':
      return '/';
    case 'principal':
      return principalHref(res.user.username);
    case 'home':
      return homeHref(res.user.username);
    case 'calendar':
      return calHref(res.user.username, res.cal.slug);
    case 'object':
      return objHref(res.user.username, res.cal.slug, res.uri);
  }
}

export function syncToken(calId: number, seq: number): string {
  return `urn:caldav-worker:sync/${calId}/${seq}`;
}

/** Parse one of our sync tokens; returns null when unrecognized. */
export function parseSyncToken(token: string): { calId: number; seq: number } | null {
  const m = /^urn:caldav-worker:sync\/(\d+)\/(\d+)$/.exec(token.trim());
  if (!m) return null;
  return { calId: parseInt(m[1], 10), seq: parseInt(m[2], 10) };
}

export function ctag(calId: number, seq: number): string {
  return `cw-${calId}-${seq}`;
}

// ---------------------------------------------------------------------------
// Property rendering
// ---------------------------------------------------------------------------

const PROP_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const encoder = new TextEncoder();

/**
 * An empty (valueless) element for a requested property, used in 404
 * propstats and in propname responses. Unknown namespaces get a local
 * declaration; invalid names are dropped.
 */
export function emptyPropXml(ns: string, name: string): string | null {
  if (!PROP_NAME_RE.test(name)) return null;
  switch (ns) {
    case NS.DAV:
      return `<D:${name}/>`;
    case NS.CALDAV:
      return `<C:${name}/>`;
    case NS.CS:
      return `<CS:${name}/>`;
    case NS.APPLE:
      return `<A:${name}/>`;
    case '':
      return `<${name}/>`;
    default:
      return `<U:${name} xmlns:U="${escapeXml(ns)}"/>`;
  }
}

const PRIVILEGES = ['read', 'write', 'write-content', 'write-properties', 'bind', 'unbind'];

/**
 * Render a property for a resource. Returns the full element XML, or null if
 * the property does not exist on this resource.
 */
export function renderProp(res: Res, ns: string, name: string): string | null {
  if (!PROP_NAME_RE.test(name)) return null;

  if (ns === NS.DAV) {
    switch (name) {
      case 'resourcetype':
        switch (res.kind) {
          case 'object':
            return '<D:resourcetype/>';
          case 'principal':
            return '<D:resourcetype><D:principal/></D:resourcetype>';
          case 'calendar':
            return '<D:resourcetype><D:collection/><C:calendar/></D:resourcetype>';
          default:
            return '<D:resourcetype><D:collection/></D:resourcetype>';
        }
      case 'displayname': {
        let dn: string;
        switch (res.kind) {
          case 'root':
            dn = 'caldav-worker';
            break;
          case 'principal':
            dn = res.user.username;
            break;
          case 'home':
            dn = `${res.user.username}'s calendars`;
            break;
          case 'calendar':
            dn = res.cal.displayname;
            break;
          case 'object':
            dn = res.uri;
            break;
        }
        return `<D:displayname>${escapeXml(dn)}</D:displayname>`;
      }
      case 'current-user-principal':
        return `<D:current-user-principal><D:href>${principalHref(
          res.user.username,
        )}</D:href></D:current-user-principal>`;
      case 'principal-URL':
        if (res.kind !== 'principal') return null;
        return `<D:principal-URL><D:href>${principalHref(
          res.user.username,
        )}</D:href></D:principal-URL>`;
      case 'owner':
        if (res.kind === 'root' || res.kind === 'principal') return null;
        return `<D:owner><D:href>${principalHref(res.user.username)}</D:href></D:owner>`;
      case 'current-user-privilege-set':
        if (res.kind === 'root' || res.kind === 'principal') return null;
        return (
          '<D:current-user-privilege-set>' +
          PRIVILEGES.filter(p => !res.user.calendarIds || p === 'read' ||
            (res.kind === 'object' && p === 'write-content') ||
            (res.kind === 'calendar' && (p === 'bind' || p === 'unbind')))
            .map((p) => `<D:privilege><D:${p}/></D:privilege>`).join('') +
          '</D:current-user-privilege-set>'
        );
      case 'supported-report-set':
        if (res.kind !== 'calendar') return null;
        return (
          '<D:supported-report-set>' +
          '<D:supported-report><D:report><C:calendar-multiget/></D:report></D:supported-report>' +
          '<D:supported-report><D:report><C:calendar-query/></D:report></D:supported-report>' +
          '<D:supported-report><D:report><D:sync-collection/></D:report></D:supported-report>' +
          '</D:supported-report-set>'
        );
      case 'sync-token':
        if (res.kind !== 'calendar') return null;
        return `<D:sync-token>${syncToken(res.cal.id, res.cal.seq)}</D:sync-token>`;
      case 'getetag':
        if (res.kind !== 'object') return null;
        return `<D:getetag>${escapeXml(res.obj.etag)}</D:getetag>`;
      case 'getcontenttype':
        if (res.kind !== 'object') return null;
        return '<D:getcontenttype>text/calendar; charset=utf-8</D:getcontenttype>';
      case 'getcontentlength': {
        if (res.kind !== 'object' || res.obj.data == null) return null;
        return `<D:getcontentlength>${encoder.encode(res.obj.data).length}</D:getcontentlength>`;
      }
      case 'getlastmodified':
        if (res.kind !== 'object') return null;
        return `<D:getlastmodified>${new Date(
          res.obj.updated_at * 1000,
        ).toUTCString()}</D:getlastmodified>`;
      default:
        return null;
    }
  }

  if (ns === NS.CALDAV) {
    switch (name) {
      case 'calendar-home-set':
        if (res.kind !== 'principal' && res.kind !== 'root') return null;
        return `<C:calendar-home-set><D:href>${homeHref(
          res.user.username,
        )}</D:href></C:calendar-home-set>`;
      case 'calendar-user-address-set':
        if (res.kind !== 'principal') return null;
        return `<C:calendar-user-address-set><D:href>${principalHref(
          res.user.username,
        )}</D:href></C:calendar-user-address-set>`;
      case 'supported-calendar-component-set':
        if (res.kind !== 'calendar') return null;
        return (
          '<C:supported-calendar-component-set>' +
          res.cal.components
            .split(',')
            .map((c) => c.trim())
            .filter((c) => c.length)
            .map((c) => `<C:comp name="${escapeXml(c)}"/>`)
            .join('') +
          '</C:supported-calendar-component-set>'
        );
      case 'calendar-description':
        if (res.kind !== 'calendar' || !res.cal.description) return null;
        return `<C:calendar-description>${escapeXml(res.cal.description)}</C:calendar-description>`;
      case 'calendar-data':
        if (res.kind !== 'object' || res.obj.data == null) return null;
        return `<C:calendar-data>${escapeXml(res.obj.data)}</C:calendar-data>`;
      default:
        return null;
    }
  }

  if (ns === NS.CS) {
    if (name === 'getctag' && res.kind === 'calendar') {
      return `<CS:getctag>${ctag(res.cal.id, res.cal.seq)}</CS:getctag>`;
    }
    return null;
  }

  if (ns === NS.APPLE) {
    if (name === 'calendar-color' && res.kind === 'calendar' && res.cal.color) {
      return `<A:calendar-color>${escapeXml(res.cal.color)}</A:calendar-color>`;
    }
    return null;
  }

  return null;
}

/** Properties returned for allprop / propname, per resource kind. */
export function allpropList(kind: Res['kind']): Array<[string, string]> {
  const D = NS.DAV;
  const C = NS.CALDAV;
  switch (kind) {
    case 'root':
      return [
        [D, 'resourcetype'],
        [D, 'displayname'],
        [D, 'current-user-principal'],
      ];
    case 'principal':
      return [
        [D, 'resourcetype'],
        [D, 'displayname'],
        [D, 'current-user-principal'],
        [D, 'principal-URL'],
        [C, 'calendar-home-set'],
        [C, 'calendar-user-address-set'],
      ];
    case 'home':
      return [
        [D, 'resourcetype'],
        [D, 'displayname'],
        [D, 'current-user-principal'],
        [D, 'owner'],
        [D, 'current-user-privilege-set'],
      ];
    case 'calendar':
      return [
        [D, 'resourcetype'],
        [D, 'displayname'],
        [D, 'current-user-principal'],
        [D, 'owner'],
        [D, 'current-user-privilege-set'],
        [D, 'supported-report-set'],
        [D, 'sync-token'],
        [NS.CS, 'getctag'],
        [C, 'supported-calendar-component-set'],
        [C, 'calendar-description'],
        [NS.APPLE, 'calendar-color'],
      ];
    case 'object':
      // calendar-data is intentionally not part of allprop (RFC 4791 §5.3.4).
      return [
        [D, 'resourcetype'],
        [D, 'getetag'],
        [D, 'getcontenttype'],
        [D, 'getcontentlength'],
        [D, 'getlastmodified'],
      ];
  }
}
