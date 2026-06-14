import type { Calendar, CalObject } from './types';

function now(): number {
  return Math.floor(Date.now() / 1000);
}

// ---------------------------------------------------------------------------
// Calendars
// ---------------------------------------------------------------------------

export async function getCalendars(db: D1Database, userId: number): Promise<Calendar[]> {
  const r = await db
    .prepare('SELECT * FROM calendars WHERE user_id = ?1 ORDER BY id')
    .bind(userId)
    .all<Calendar>();
  return r.results ?? [];
}

export async function getCalendar(
  db: D1Database,
  userId: number,
  slug: string,
): Promise<Calendar | null> {
  return await db
    .prepare('SELECT * FROM calendars WHERE user_id = ?1 AND slug = ?2')
    .bind(userId, slug)
    .first<Calendar>();
}

export async function createCalendar(
  db: D1Database,
  userId: number,
  slug: string,
  displayname: string,
  description?: string | null,
  color?: string | null,
  components?: string | null,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO calendars (user_id, slug, displayname, description, color, components, seq, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7)`,
    )
    .bind(
      userId,
      slug,
      displayname,
      description ?? null,
      color ?? null,
      components && components.length ? components : 'VEVENT,VTODO',
      now(),
    )
    .run();
}

export async function deleteCalendar(db: D1Database, calId: number): Promise<void> {
  await db.batch([
    db.prepare('DELETE FROM objects WHERE calendar_id = ?1').bind(calId),
    db.prepare('DELETE FROM calendars WHERE id = ?1').bind(calId),
  ]);
}

export interface CalendarPropUpdate {
  displayname?: string;
  description?: string | null;
  color?: string | null;
}

/** Apply property changes and bump the sync sequence (so ctag changes). */
export async function updateCalendarProps(
  db: D1Database,
  calId: number,
  update: CalendarPropUpdate,
): Promise<void> {
  const sets: string[] = ['seq = seq + 1'];
  const binds: unknown[] = [];
  let n = 2;
  if (update.displayname !== undefined) {
    sets.push(`displayname = ?${n++}`);
    binds.push(update.displayname);
  }
  if (update.description !== undefined) {
    sets.push(`description = ?${n++}`);
    binds.push(update.description);
  }
  if (update.color !== undefined) {
    sets.push(`color = ?${n++}`);
    binds.push(update.color);
  }
  await db
    .prepare(`UPDATE calendars SET ${sets.join(', ')} WHERE id = ?1`)
    .bind(calId, ...binds)
    .run();
}

export async function currentSeq(db: D1Database, calId: number): Promise<number> {
  const r = await db
    .prepare('SELECT seq FROM calendars WHERE id = ?1')
    .bind(calId)
    .first<{ seq: number }>();
  return r?.seq ?? 0;
}

// ---------------------------------------------------------------------------
// Objects
// ---------------------------------------------------------------------------

export interface ListFilter {
  component?: string;
  /** Epoch seconds; keep objects whose window intersects [start, end). */
  start?: number;
  end?: number;
}

export async function listObjects(
  db: D1Database,
  calId: number,
  filter?: ListFilter,
): Promise<CalObject[]> {
  let sql = 'SELECT * FROM objects WHERE calendar_id = ?1 AND deleted = 0';
  const binds: unknown[] = [calId];
  let n = 2;
  if (filter?.component) {
    sql += ` AND component = ?${n++}`;
    binds.push(filter.component);
  }
  if (filter?.start !== undefined) {
    sql += ` AND (last_occurrence IS NULL OR last_occurrence >= ?${n++})`;
    binds.push(filter.start);
  }
  if (filter?.end !== undefined) {
    sql += ` AND (first_occurrence IS NULL OR first_occurrence < ?${n++})`;
    binds.push(filter.end);
  }
  sql += ' ORDER BY uri';
  const r = await db.prepare(sql).bind(...binds).all<CalObject>();
  return r.results ?? [];
}

export async function getObject(
  db: D1Database,
  calId: number,
  uri: string,
): Promise<CalObject | null> {
  return await db
    .prepare('SELECT * FROM objects WHERE calendar_id = ?1 AND uri = ?2 AND deleted = 0')
    .bind(calId, uri)
    .first<CalObject>();
}

/** Return the uri of a live object in this calendar with the same UID, if any. */
export async function findUidConflict(
  db: D1Database,
  calId: number,
  uid: string,
  excludeUri: string,
): Promise<string | null> {
  const r = await db
    .prepare(
      'SELECT uri FROM objects WHERE calendar_id = ?1 AND uid = ?2 AND uri != ?3 AND deleted = 0 LIMIT 1',
    )
    .bind(calId, uid, excludeUri)
    .first<{ uri: string }>();
  return r?.uri ?? null;
}

/** Insert or update an object, bumping the calendar sequence atomically. */
export async function putObject(
  db: D1Database,
  calId: number,
  uri: string,
  uid: string,
  etag: string,
  data: string,
  component: string,
  firstOccurrence: number | null,
  lastOccurrence: number | null,
): Promise<void> {
  await db.batch([
    db.prepare('UPDATE calendars SET seq = seq + 1 WHERE id = ?1').bind(calId),
    db
      .prepare(
        `INSERT INTO objects
           (calendar_id, uri, uid, etag, data, component, first_occurrence, last_occurrence, deleted, seq, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 0, (SELECT seq FROM calendars WHERE id = ?1), ?9)
         ON CONFLICT (calendar_id, uri) DO UPDATE SET
           uid = excluded.uid,
           etag = excluded.etag,
           data = excluded.data,
           component = excluded.component,
           first_occurrence = excluded.first_occurrence,
           last_occurrence = excluded.last_occurrence,
           deleted = 0,
           seq = excluded.seq,
           updated_at = excluded.updated_at`,
      )
      .bind(calId, uri, uid, etag, data, component, firstOccurrence, lastOccurrence, now()),
  ]);
}

/** Tombstone an object (kept for sync-collection) and bump the sequence. */
export async function deleteObject(db: D1Database, calId: number, uri: string): Promise<void> {
  await db.batch([
    db.prepare('UPDATE calendars SET seq = seq + 1 WHERE id = ?1').bind(calId),
    db
      .prepare(
        `UPDATE objects
           SET deleted = 1, data = NULL, etag = '',
               seq = (SELECT seq FROM calendars WHERE id = ?1),
               updated_at = ?3
         WHERE calendar_id = ?1 AND uri = ?2 AND deleted = 0`,
      )
      .bind(calId, uri, now()),
  ]);
}

/** All changes (including tombstones) after the given sequence number. */
export async function changesSince(
  db: D1Database,
  calId: number,
  sinceSeq: number,
): Promise<CalObject[]> {
  const r = await db
    .prepare('SELECT * FROM objects WHERE calendar_id = ?1 AND seq > ?2 ORDER BY seq')
    .bind(calId, sinceSeq)
    .all<CalObject>();
  return r.results ?? [];
}
