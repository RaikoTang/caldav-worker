import { constantTimeEqual, hashPassword, invalidateUserAuthCache, iterations } from './auth';
import { SLUG_RE } from './dav';
import { createCalendar } from './db';
import type { Env, User } from './types';

export const USERNAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const MIN_PASSWORD_LEN = 8;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body) + '\n', {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function adminAuthorized(env: Env, req: Request): boolean {
  if (!env.ADMIN_TOKEN) return false;
  const header = req.headers.get('Authorization') ?? '';
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!m) return false;
  const enc = new TextEncoder();
  return constantTimeEqual(enc.encode(m[1]), enc.encode(env.ADMIN_TOKEN));
}

async function readJsonBody(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const v = await req.json();
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export async function handleAdmin(env: Env, req: Request, segs: string[]): Promise<Response> {
  if (!env.ADMIN_TOKEN) {
    return json(403, { error: 'admin API disabled (no ADMIN_TOKEN configured)' });
  }
  if (!adminAuthorized(env, req)) {
    return json(401, { error: 'unauthorized' });
  }

  // GET /admin/users
  if (req.method === 'GET' && segs.length === 2 && segs[1] === 'users') {
    const r = await env.DB.prepare(
      'SELECT username, created_at FROM users ORDER BY username',
    ).all<{ username: string; created_at: number }>();
    return json(200, { users: r.results ?? [] });
  }

  // POST /admin/user  {username, password}
  if (req.method === 'POST' && segs.length === 2 && segs[1] === 'user') {
    const body = await readJsonBody(req);
    const username = typeof body?.username === 'string' ? body.username : '';
    const password = typeof body?.password === 'string' ? body.password : '';
    if (!USERNAME_RE.test(username)) {
      return json(400, { error: 'invalid username (letters, digits, . _ - only, max 64)' });
    }
    if (password.length < MIN_PASSWORD_LEN) {
      return json(400, { error: `password must be at least ${MIN_PASSWORD_LEN} characters` });
    }
    const existing = await env.DB.prepare('SELECT id FROM users WHERE username = ?1')
      .bind(username)
      .first();
    if (existing) return json(409, { error: 'user already exists' });

    const hash = await hashPassword(password, iterations(env));
    const result = await env.DB.prepare(
      'INSERT INTO users (username, password_hash, created_at) VALUES (?1, ?2, ?3)',
    )
      .bind(username, hash, Math.floor(Date.now() / 1000))
      .run();
    const userId = Number(result.meta.last_row_id);
    await createCalendar(env.DB, userId, 'default', 'Default');
    return json(201, { username, calendar: `/c/${encodeURIComponent(username)}/default/` });
  }

  // POST /admin/user/<name>/calendar  {slug, displayname?, description?, color?, components?}
  if (
    req.method === 'POST' &&
    segs.length === 4 &&
    segs[1] === 'user' &&
    segs[3] === 'calendar'
  ) {
    const username = segs[2];
    const user = await env.DB.prepare('SELECT * FROM users WHERE username = ?1')
      .bind(username)
      .first<User>();
    if (!user) return json(404, { error: 'no such user' });

    const body = await readJsonBody(req);
    const slug = typeof body?.slug === 'string' ? body.slug : '';
    if (!SLUG_RE.test(slug)) {
      return json(400, { error: 'invalid slug (letters, digits, . _ ~ - only, max 64)' });
    }
    const existing = await env.DB.prepare(
      'SELECT id FROM calendars WHERE user_id = ?1 AND slug = ?2',
    )
      .bind(user.id, slug)
      .first();
    if (existing) return json(409, { error: 'calendar already exists' });

    const displayname =
      typeof body?.displayname === 'string' && body.displayname.trim()
        ? body.displayname.trim()
        : slug;
    const description =
      typeof body?.description === 'string' && body.description.trim()
        ? body.description.trim()
        : null;
    const color =
      typeof body?.color === 'string' && body.color.trim() ? body.color.trim() : null;
    let components: string | null = null;
    if (typeof body?.components === 'string' && body.components.trim()) {
      const comps = body.components
        .split(',')
        .map((c) => c.trim().toUpperCase())
        .filter((c) => /^V[A-Z]+$/.test(c));
      if (comps.length) components = comps.join(',');
    }

    await createCalendar(env.DB, user.id, slug, displayname, description, color, components);
    return json(201, {
      calendar: `/c/${encodeURIComponent(username)}/${encodeURIComponent(slug)}/`,
    });
  }

  // POST /admin/user/<name>/password  {password}
  if (
    req.method === 'POST' &&
    segs.length === 4 &&
    segs[1] === 'user' &&
    segs[3] === 'password'
  ) {
    const username = segs[2];
    const body = await readJsonBody(req);
    const password = typeof body?.password === 'string' ? body.password : '';
    if (password.length < MIN_PASSWORD_LEN) {
      return json(400, { error: `password must be at least ${MIN_PASSWORD_LEN} characters` });
    }
    const user = await env.DB.prepare('SELECT * FROM users WHERE username = ?1')
      .bind(username)
      .first<User>();
    if (!user) return json(404, { error: 'no such user' });
    const hash = await hashPassword(password, iterations(env));
    await env.DB.prepare('UPDATE users SET password_hash = ?1 WHERE id = ?2')
      .bind(hash, user.id)
      .run();
    invalidateUserAuthCache(username);
    return new Response(null, { status: 204 });
  }

  // DELETE /admin/user/<name>
  if (req.method === 'DELETE' && segs.length === 3 && segs[1] === 'user') {
    const username = segs[2];
    const user = await env.DB.prepare('SELECT * FROM users WHERE username = ?1')
      .bind(username)
      .first<User>();
    if (!user) return json(404, { error: 'no such user' });
    await env.DB.batch([
      env.DB.prepare(
        'DELETE FROM objects WHERE calendar_id IN (SELECT id FROM calendars WHERE user_id = ?1)',
      ).bind(user.id),
      env.DB.prepare('DELETE FROM calendars WHERE user_id = ?1').bind(user.id),
      env.DB.prepare('DELETE FROM users WHERE id = ?1').bind(user.id),
    ]);
    invalidateUserAuthCache(username);
    return new Response(null, { status: 204 });
  }

  return json(404, { error: 'unknown admin endpoint' });
}
