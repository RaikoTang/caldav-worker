import { authenticate } from './auth';
import { handleAdmin } from './admin';
import { getCalendar, getObject } from './db';
import {
  handleCalendarDelete,
  handleCalendarGet,
  handleHomeGet,
  handleMkcalendar,
  handleObjectDelete,
  handleObjectGet,
  handlePropfind,
  handleProppatch,
  handlePut,
  handleReport,
} from './dav';
import type { Env, Res, User } from './types';

const DAV_HEADER = '1, 3, calendar-access, extended-mkcol';
const ALLOW =
  'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, REPORT, MKCOL';

function options(): Response {
  return new Response(null, {
    status: 200,
    headers: { DAV: DAV_HEADER, Allow: ALLOW, 'Content-Length': '0' },
  });
}

function unauthorized(): Response {
  return new Response('authentication required\n', {
    status: 401,
    headers: {
      'WWW-Authenticate': 'Basic realm="caldav-worker", charset="UTF-8"',
      'Content-Type': 'text/plain; charset=utf-8',
    },
  });
}

function methodNotAllowed(): Response {
  return new Response('method not allowed\n', {
    status: 405,
    headers: { Allow: ALLOW },
  });
}

function notFound(msg = 'not found\n'): Response {
  return new Response(msg, { status: 404 });
}

function crossUserForbidden(authedAs: string, owner: string): Response {
  return new Response(
    `forbidden: authenticated as '${authedAs}' but this resource belongs to '${owner}'\n`,
    { status: 403 },
  );
}

// A separate app login uses the owner's canonical DAV URLs. Bind numeric IDs
// so deleting/recreating a calendar or account does not transfer the grant.
async function davIdentity(env: Env, login: User): Promise<User | null> {
  const grant = env.ASSISTANT_BINDING;
  if (!grant || login.id !== grant.loginId) return login;
  if (login.id === grant.ownerId || !Array.isArray(grant.calendarIds)) return null;
  const owner = await env.DB.prepare('SELECT id, username FROM users WHERE id = ?1')
    .bind(grant.ownerId).first<Pick<User, 'id' | 'username'>>();
  if (!owner) return null;
  return { ...login, ...owner, calendarIds: grant.calendarIds };
}

const INFO_PAGE = `caldav-worker - a small CalDAV server on Cloudflare Workers

Point a CalDAV client at this server's base URL for auto-discovery, or use:

  principal:      /p/<username>/
  calendar home:  /c/<username>/
  a calendar:     /c/<username>/default/

Authentication is HTTP Basic. Users are managed via the /admin API.
`;

async function route(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;

  // Discovery: RFC 6764 well-known redirect.
  if (path === '/.well-known/caldav' || path === '/.well-known/caldav/') {
    return new Response(null, { status: 301, headers: { Location: '/' } });
  }

  let segs: string[];
  try {
    segs = path
      .split('/')
      .filter((s) => s.length)
      .map((s) => decodeURIComponent(s));
  } catch {
    return new Response('bad request path\n', { status: 400 });
  }

  if (segs[0] === 'admin') {
    return handleAdmin(env, req, segs);
  }

  if (req.method === 'OPTIONS') return options();

  // Root GET is the only other unauthenticated endpoint.
  if (!segs.length && (req.method === 'GET' || req.method === 'HEAD')) {
    return new Response(req.method === 'GET' ? INFO_PAGE : null, {
      status: 200,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

  const login = await authenticate(env, req);
  if (!login) return unauthorized();
  const user = await davIdentity(env, login);
  if (!user) return new Response(null, {status: 403});

  // --- Root ---------------------------------------------------------------
  if (!segs.length) {
    if (req.method === 'PROPFIND') {
      return handlePropfind(env, req, { kind: 'root', user });
    }
    return methodNotAllowed();
  }

  const area = segs[0];

  // --- Principal: /p/<user>/ ------------------------------------------------
  if (area === 'p') {
    if (segs.length !== 2) return notFound();
    if (segs[1] !== user.username) return crossUserForbidden(user.username, segs[1]);
    if (req.method === 'PROPFIND') {
      return handlePropfind(env, req, { kind: 'principal', user });
    }
    return methodNotAllowed();
  }

  // --- Calendars: /c/<user>/[<slug>/[<object>]] -----------------------------
  if (area === 'c') {
    if (segs.length < 2 || segs.length > 4) return notFound();
    if (segs[1] !== user.username) return crossUserForbidden(user.username, segs[1]);

    // Calendar home
    if (segs.length === 2) {
      switch (req.method) {
        case 'PROPFIND':
          return handlePropfind(env, req, { kind: 'home', user });
        case 'GET':
          return handleHomeGet(env, user);
        default:
          return methodNotAllowed();
      }
    }

    const slug = segs[2];
    const cal = await getCalendar(env.DB, user.id, slug);
    if (user.calendarIds) {
      if (!cal || !user.calendarIds.includes(cal.id)) return notFound();
      if (segs.length === 3 && !['GET','HEAD','REPORT','PROPFIND'].includes(req.method)) {
        return new Response(null, { status: 403 });
      }
      if (req.method === 'PUT' || req.method === 'DELETE') {
        const creating = req.method === 'PUT' && req.headers.get('If-None-Match') === '*';
        if (!creating && !/^"[^"\r\n]+"$/.test(req.headers.get('If-Match') || '')) {
          return new Response(null, { status: 428 });
        }
      }
    }

    // Calendar collection
    if (segs.length === 3) {
      if (req.method === 'MKCALENDAR' || req.method === 'MKCOL') {
        if (cal) return methodNotAllowed(); // exists already
        return handleMkcalendar(env, req, user, slug);
      }
      if (!cal) return notFound('no such calendar\n');
      const res: Extract<Res, { kind: 'calendar' }> = { kind: 'calendar', user, cal };
      switch (req.method) {
        case 'PROPFIND':
          return handlePropfind(env, req, res);
        case 'REPORT':
          return handleReport(env, req, res);
        case 'PROPPATCH':
          return handleProppatch(env, req, res);
        case 'DELETE':
          return handleCalendarDelete(env, cal);
        case 'GET':
          return handleCalendarGet(env, res, true);
        case 'HEAD':
          return handleCalendarGet(env, res, false);
        default:
          return methodNotAllowed();
      }
    }

    // Calendar object
    if (!cal) return notFound('no such calendar\n');
    const uri = segs[3];

    if (req.method === 'PUT') {
      return handlePut(env, req, user, cal, uri);
    }

    const obj = await getObject(env.DB, cal.id, uri);

    switch (req.method) {
      case 'GET':
      case 'HEAD': {
        if (!obj) return notFound();
        return handleObjectGet(
          { kind: 'object', user, cal, uri, obj },
          req.method === 'GET',
        );
      }
      case 'DELETE':
        return handleObjectDelete(env, req, cal, obj);
      case 'PROPFIND': {
        if (!obj) return notFound();
        return handlePropfind(env, req, { kind: 'object', user, cal, uri, obj });
      }
      case 'LOCK':
      case 'UNLOCK':
      case 'MOVE':
      case 'COPY':
        return methodNotAllowed();
      default:
        return methodNotAllowed();
    }
  }

  return notFound();
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    try {
      return await route(req, env);
    } catch (err) {
      console.error('unhandled error:', err);
      return new Response('internal server error\n', { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;

// Re-exported for tests / future use.
export type { User };
