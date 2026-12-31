-- Existing databases only. Back up first. A duplicate live UID will abort
-- index creation: resolve it manually, never silently discard a user's event.
CREATE UNIQUE INDEX IF NOT EXISTS live_calendar_uid ON objects (calendar_id, uid) WHERE deleted = 0;
-- Widen the old rough index for dates not covered by DTSTART/UNTIL.
-- These are derived bounds only: no changes to ICS, ETags or sync tokens.
UPDATE objects SET first_occurrence = NULL, last_occurrence = NULL
WHERE component = 'VEVENT' AND deleted = 0 AND (data LIKE '%RDATE%' OR data LIKE '%RECURRENCE-ID%');
