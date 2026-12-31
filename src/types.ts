export interface Env {
  DB: D1Database;
  /** Default zone for floating dates and all-day events. */
  DEFAULT_TIMEZONE?: string;
  /** Optional dedicated app login mapped to selected calendar IDs of one owner. */
  ASSISTANT_BINDING?: { loginId: number; ownerId: number; calendarIds: number[] };
  /** Bearer token for /admin. Admin API is disabled when unset. */
  ADMIN_TOKEN?: string;
  /** PBKDF2 iteration count (string var). Defaults to 100000. */
  PBKDF2_ITERATIONS?: string;
}

export interface User {
  id: number;
  username: string;
  password_hash: string;
  calendarIds?: number[];
  created_at: number;
}

export interface Calendar {
  id: number;
  user_id: number;
  slug: string;
  displayname: string;
  description: string | null;
  color: string | null;
  components: string; // comma separated, e.g. "VEVENT,VTODO"
  seq: number;
  created_at: number;
}

export interface CalObject {
  id: number;
  calendar_id: number;
  uri: string;
  uid: string | null;
  etag: string;
  data: string | null;
  component: string | null;
  first_occurrence: number | null;
  last_occurrence: number | null;
  deleted: number;
  seq: number;
  updated_at: number;
}

/** A resolved DAV resource, used by PROPFIND/REPORT rendering. */
export type Res =
  | { kind: 'root'; user: User }
  | { kind: 'principal'; user: User }
  | { kind: 'home'; user: User }
  | { kind: 'calendar'; user: User; cal: Calendar }
  | { kind: 'object'; user: User; cal: Calendar; uri: string; obj: CalObject };
