-- caldav-worker D1 schema
-- Apply with:  npx wrangler d1 execute caldav --remote --file=./schema.sql

CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS calendars (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL,
  slug        TEXT NOT NULL,
  displayname TEXT NOT NULL,
  description TEXT,
  color       TEXT,
  components  TEXT NOT NULL DEFAULT 'VEVENT,VTODO',
  seq         INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  UNIQUE (user_id, slug)
);

CREATE TABLE IF NOT EXISTS objects (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  calendar_id      INTEGER NOT NULL,
  uri              TEXT NOT NULL,
  uid              TEXT,
  etag             TEXT NOT NULL DEFAULT '',
  data             TEXT,
  component        TEXT,
  first_occurrence INTEGER,
  last_occurrence  INTEGER,
  deleted          INTEGER NOT NULL DEFAULT 0,
  seq              INTEGER NOT NULL DEFAULT 0,
  updated_at       INTEGER NOT NULL,
  UNIQUE (calendar_id, uri)
);

CREATE INDEX IF NOT EXISTS idx_objects_cal_seq ON objects (calendar_id, seq);
CREATE INDEX IF NOT EXISTS idx_objects_cal_uid ON objects (calendar_id, uid);
CREATE UNIQUE INDEX IF NOT EXISTS live_calendar_uid ON objects (calendar_id, uid) WHERE deleted = 0;
CREATE INDEX IF NOT EXISTS idx_calendars_user ON calendars (user_id);
