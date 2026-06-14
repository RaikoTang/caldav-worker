import type { Env, User } from './types';

const encoder = new TextEncoder();

export function hex(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

function unhex(s: string): Uint8Array | null {
  if (s.length % 2 !== 0 || /[^0-9a-fA-F]/.test(s)) return null;
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export async function sha1Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-1', encoder.encode(s));
  return hex(new Uint8Array(d));
}

export async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', encoder.encode(s));
  return hex(new Uint8Array(d));
}

export function iterations(env: Env): number {
  const n = parseInt(env.PBKDF2_ITERATIONS ?? '', 10);
  if (Number.isFinite(n) && n >= 1000 && n <= 5_000_000) return n;
  return 100000;
}

async function pbkdf2(
  password: string,
  salt: Uint8Array,
  iter: number,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter },
    key,
    256,
  );
  return new Uint8Array(bits);
}

/** Format: pbkdf2-sha256$<iterations>$<salt hex>$<dk hex> */
export async function hashPassword(password: string, iter: number): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const dk = await pbkdf2(password, salt, iter);
  return `pbkdf2-sha256$${iter}$${hex(salt)}$${hex(dk)}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2-sha256') return false;
  const iter = parseInt(parts[1], 10);
  if (!Number.isFinite(iter) || iter < 1 || iter > 10_000_000) return false;
  const salt = unhex(parts[2]);
  const expected = unhex(parts[3]);
  if (!salt || !expected) return false;
  const dk = await pbkdf2(password, salt, iter);
  return constantTimeEqual(dk, expected);
}

// ---------------------------------------------------------------------------
// Per-isolate auth cache. PBKDF2 with a high iteration count can eat most of
// the free-tier CPU budget; once a username/password pair has been verified
// we remember a cheap SHA-256 probe for a few minutes so steady-state client
// polling does not re-run the KDF on every request. The cache lives only in
// this isolate's memory and binds the probe to the current stored hash, so a
// password change invalidates it naturally.
// ---------------------------------------------------------------------------

const AUTH_CACHE_TTL_MS = 10 * 60 * 1000;
const AUTH_CACHE_MAX = 500;

interface CacheEntry {
  probe: string;
  expires: number;
}

const authCache = new Map<string, CacheEntry>();

export function invalidateUserAuthCache(username: string): void {
  authCache.delete(username);
}

function parseBasicAuth(req: Request): { username: string; password: string } | null {
  const header = req.headers.get('Authorization');
  if (!header) return null;
  const m = /^Basic\s+(.+)$/i.exec(header.trim());
  if (!m) return null;
  let decoded: string;
  try {
    const bin = atob(m[1]);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    decoded = new TextDecoder('utf-8', { fatal: false, ignoreBOM: false }).decode(bytes);
  } catch {
    return null;
  }
  const colon = decoded.indexOf(':');
  if (colon <= 0) return null;
  return { username: decoded.slice(0, colon), password: decoded.slice(colon + 1) };
}

/** Returns the authenticated user, or null. */
export async function authenticate(env: Env, req: Request): Promise<User | null> {
  const creds = parseBasicAuth(req);
  if (!creds || !creds.password) return null;

  const row = await env.DB.prepare('SELECT * FROM users WHERE username = ?1')
    .bind(creds.username)
    .first<User>();
  if (!row) return null;

  const probe = await sha256Hex(`${row.password_hash}|${creds.password}`);
  const now = Date.now();
  const cached = authCache.get(creds.username);
  if (cached && cached.expires > now && cached.probe === probe) {
    return row;
  }

  const ok = await verifyPassword(creds.password, row.password_hash);
  if (!ok) return null;

  if (authCache.size >= AUTH_CACHE_MAX) {
    const oldest = authCache.keys().next();
    if (!oldest.done) authCache.delete(oldest.value);
  }
  authCache.set(creds.username, { probe, expires: now + AUTH_CACHE_TTL_MS });
  return row;
}
