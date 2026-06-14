#!/usr/bin/env bash
# End-to-end tests: boots `wrangler dev` against a fresh local D1 database and
# exercises discovery, auth, PUT/GET/DELETE, reports, sync and admin endpoints.
set -u

cd "$(dirname "$0")/.."

BASE="http://127.0.0.1:8787"
ADMIN="dev-admin-token"
USER="scott"
PASS_PW="correct-horse-battery"
LOG=/tmp/wrangler-dev.log

PASS=0
FAIL=0

t() { # t <name> <expected-substring> <haystack>
  local name="$1" want="$2" got="$3"
  if [[ "$got" == *"$want"* ]]; then
    PASS=$((PASS + 1)); echo "ok   - $name"
  else
    FAIL=$((FAIL + 1)); echo "FAIL - $name"
    echo "       wanted substring: $want"
    echo "       got: $(echo "$got" | tr '\n' ' ' | head -c 500)"
  fi
}

not() { # not <name> <unwanted-substring> <haystack>
  local name="$1" bad="$2" got="$3"
  if [[ "$got" != *"$bad"* ]]; then
    PASS=$((PASS + 1)); echo "ok   - $name"
  else
    FAIL=$((FAIL + 1)); echo "FAIL - $name"
    echo "       found unwanted substring: $bad"
    echo "       got: $(echo "$got" | tr '\n' ' ' | head -c 500)"
  fi
}

# req <method> <path> [extra curl args...] -> sets STATUS, BODY, HDRS
req() {
  local method="$1" path="$2"
  shift 2
  STATUS=$(curl -s -o /tmp/e2e_body -D /tmp/e2e_hdrs -w '%{http_code}' \
    -X "$method" "$BASE$path" "$@")
  BODY=$(cat /tmp/e2e_body)
  HDRS=$(cat /tmp/e2e_hdrs)
}

cleanup() {
  [[ -n "${WRANGLER_PID:-}" ]] && kill "$WRANGLER_PID" 2>/dev/null
  pkill -f workerd 2>/dev/null
  true
}
trap cleanup EXIT

# --- Boot ------------------------------------------------------------------
echo "# resetting local D1 state"
rm -rf .wrangler/state
CI=1 WRANGLER_SEND_METRICS=false npx wrangler d1 execute caldav --local \
  --file=./schema.sql >/dev/null 2>&1 || { echo "schema init failed"; exit 1; }

echo "# starting wrangler dev (log: $LOG)"
CI=1 WRANGLER_SEND_METRICS=false npx wrangler dev --port 8787 >"$LOG" 2>&1 &
WRANGLER_PID=$!

ready=0
for _ in $(seq 1 60); do
  if curl -s -o /dev/null -m 2 "$BASE/"; then ready=1; break; fi
  sleep 1
done
if [[ $ready -ne 1 ]]; then
  echo "wrangler dev never became ready; last log lines:"
  tail -20 "$LOG"
  exit 1
fi
echo "# server up"

AUTH=(-u "$USER:$PASS_PW")

# --- Discovery & auth gates --------------------------------------------------
req OPTIONS /
t "OPTIONS advertises calendar-access" "calendar-access" "$HDRS"

req GET /.well-known/caldav
t "well-known caldav redirects" "301" "$STATUS"
t "well-known Location is /" "location: /" "$(echo "$HDRS" | tr 'A-Z' 'a-z')"

req PROPFIND /c/scott/ -H 'Depth: 0'
t "unauthenticated PROPFIND -> 401" "401" "$STATUS"
t "401 carries WWW-Authenticate Basic" "Basic realm" "$HDRS"

# --- Admin API ---------------------------------------------------------------
req POST /admin/user -H 'Authorization: Bearer wrong-token' \
  -H 'Content-Type: application/json' \
  --data '{"username":"scott","password":"correct-horse-battery"}'
t "admin with bad token -> 401" "401" "$STATUS"

req POST /admin/user -H "Authorization: Bearer $ADMIN" \
  -H 'Content-Type: application/json' \
  --data '{"username":"scott","password":"correct-horse-battery"}'
t "admin create user -> 201" "201" "$STATUS"

req GET /admin/users -H "Authorization: Bearer $ADMIN"
t "admin list users includes scott" "scott" "$BODY"

# --- Principal / home discovery ----------------------------------------------
req PROPFIND / "${AUTH[@]}" -H 'Depth: 0' --data-binary \
'<?xml version="1.0" encoding="utf-8" ?>
<D:propfind xmlns:D="DAV:"><D:prop><D:current-user-principal/></D:prop></D:propfind>'
t "root advertises current-user-principal" "/p/scott/" "$BODY"

req PROPFIND /p/scott/ "${AUTH[@]}" -H 'Depth: 0' --data-binary \
'<?xml version="1.0" encoding="utf-8" ?>
<D:propfind xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop><C:calendar-home-set/></D:prop>
</D:propfind>'
t "principal advertises calendar-home-set" "/c/scott/" "$BODY"

req PROPFIND /c/scott/ "${AUTH[@]}" -H 'Depth: 1'
t "home depth:1 lists default calendar" "/c/scott/default/" "$BODY"
t "calendar has caldav resourcetype" ":calendar" "$BODY"

req PROPFIND /c/scott/ "${AUTH[@]}" -H 'Depth: infinity'
t "Depth: infinity -> 403" "403" "$STATUS"
t "infinity error names propfind-finite-depth" "propfind-finite-depth" "$BODY"

# --- PUT / GET ---------------------------------------------------------------
EVENT1='BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//e2e//test//EN
BEGIN:VEVENT
UID:event-1@example.com
DTSTAMP:20260601T120000Z
DTSTART:20260715T170000Z
DTEND:20260715T180000Z
SUMMARY:Homelab maintenance window
END:VEVENT
END:VCALENDAR'

req PUT /c/scott/default/event-1.ics "${AUTH[@]}" \
  -H 'Content-Type: text/calendar' --data-binary "$EVENT1"
t "PUT new event -> 201" "201" "$STATUS"
t "PUT returns ETag" "etag:" "$(echo "$HDRS" | tr 'A-Z' 'a-z')"

req PUT /c/scott/default/event-1.ics "${AUTH[@]}" \
  -H 'Content-Type: text/calendar' -H 'If-None-Match: *' --data-binary "$EVENT1"
t "If-None-Match:* on existing -> 412" "412" "$STATUS"

req PUT /c/scott/default/garbage.ics "${AUTH[@]}" \
  -H 'Content-Type: text/calendar' --data-binary 'this is not an icalendar body'
t "PUT non-ics body -> 415" "415" "$STATUS"

req GET /c/scott/default/event-1.ics "${AUTH[@]}"
t "GET object -> 200" "200" "$STATUS"
t "GET object returns the UID" "UID:event-1@example.com" "$BODY"

req PROPFIND /c/scott/default/ "${AUTH[@]}" -H 'Depth: 1' --data-binary \
'<?xml version="1.0" encoding="utf-8" ?>
<D:propfind xmlns:D="DAV:"><D:prop><D:getetag/></D:prop></D:propfind>'
t "calendar depth:1 lists event-1" "event-1.ics" "$BODY"

req PROPFIND /c/scott/default/ "${AUTH[@]}" -H 'Depth: 0' --data-binary \
'<?xml version="1.0" encoding="utf-8" ?>
<D:propfind xmlns:D="DAV:" xmlns:CS="http://calendarserver.org/ns/">
  <D:prop><CS:getctag/></D:prop>
</D:propfind>'
t "calendar exposes a ctag" "cw-" "$BODY"

# --- REPORT: multiget ----------------------------------------------------------
req REPORT /c/scott/default/ "${AUTH[@]}" -H 'Depth: 1' --data-binary \
'<?xml version="1.0" encoding="utf-8" ?>
<C:calendar-multiget xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop><D:getetag/><C:calendar-data/></D:prop>
  <D:href>/c/scott/default/event-1.ics</D:href>
  <D:href>/c/scott/default/missing.ics</D:href>
</C:calendar-multiget>'
t "multiget returns calendar-data" "UID:event-1@example.com" "$BODY"
t "multiget marks missing href 404" "404" "$BODY"

# --- REPORT: calendar-query time-range ----------------------------------------
QUERY_HIT='<?xml version="1.0" encoding="utf-8" ?>
<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop><D:getetag/></D:prop>
  <C:filter>
    <C:comp-filter name="VCALENDAR">
      <C:comp-filter name="VEVENT">
        <C:time-range start="20260701T000000Z" end="20260801T000000Z"/>
      </C:comp-filter>
    </C:comp-filter>
  </C:filter>
</C:calendar-query>'

QUERY_MISS='<?xml version="1.0" encoding="utf-8" ?>
<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop><D:getetag/></D:prop>
  <C:filter>
    <C:comp-filter name="VCALENDAR">
      <C:comp-filter name="VEVENT">
        <C:time-range start="20250701T000000Z" end="20250801T000000Z"/>
      </C:comp-filter>
    </C:comp-filter>
  </C:filter>
</C:calendar-query>'

req REPORT /c/scott/default/ "${AUTH[@]}" -H 'Depth: 1' --data-binary "$QUERY_HIT"
t "time-range query (July 2026) finds event" "event-1.ics" "$BODY"

req REPORT /c/scott/default/ "${AUTH[@]}" -H 'Depth: 1' --data-binary "$QUERY_MISS"
not "time-range query (2025) excludes event" "event-1.ics" "$BODY"

# --- sync-collection -----------------------------------------------------------
sync_body() {
  printf '<?xml version="1.0" encoding="utf-8" ?>\n<D:sync-collection xmlns:D="DAV:">\n  <D:sync-token>%s</D:sync-token>\n  <D:sync-level>1</D:sync-level>\n  <D:prop><D:getetag/></D:prop>\n</D:sync-collection>\n' "$1"
}

req REPORT /c/scott/default/ "${AUTH[@]}" --data-binary "$(sync_body '')"
t "initial sync lists event-1" "event-1.ics" "$BODY"
TOKEN1=$(grep -o 'urn:caldav-worker:sync/[0-9]*/[0-9]*' /tmp/e2e_body | head -1)
t "initial sync yields a token" "urn:caldav-worker:sync/" "$TOKEN1"

EVENT2='BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//e2e//test//EN
BEGIN:VEVENT
UID:event-2@example.com
DTSTAMP:20260601T120000Z
DTSTART:20260720T090000Z
DTEND:20260720T100000Z
SUMMARY:RMA the bad RAM stick
END:VEVENT
END:VCALENDAR'

req PUT /c/scott/default/event-2.ics "${AUTH[@]}" \
  -H 'Content-Type: text/calendar' --data-binary "$EVENT2"
t "PUT second event -> 201" "201" "$STATUS"

req REPORT /c/scott/default/ "${AUTH[@]}" --data-binary "$(sync_body "$TOKEN1")"
t "incremental sync includes event-2" "event-2.ics" "$BODY"
not "incremental sync excludes unchanged event-1" "event-1.ics" "$BODY"
TOKEN2=$(grep -o 'urn:caldav-worker:sync/[0-9]*/[0-9]*' /tmp/e2e_body | head -1)

# --- UID conflict ---------------------------------------------------------------
req PUT /c/scott/default/event-1-dup.ics "${AUTH[@]}" \
  -H 'Content-Type: text/calendar' --data-binary "$EVENT1"
t "same UID at new uri -> 409" "409" "$STATUS"
t "409 names no-uid-conflict" "no-uid-conflict" "$BODY"

# --- DELETE + tombstone sync ----------------------------------------------------
req DELETE /c/scott/default/event-1.ics "${AUTH[@]}"
t "DELETE event-1 -> 204" "204" "$STATUS"

req GET /c/scott/default/event-1.ics "${AUTH[@]}"
t "GET deleted object -> 404" "404" "$STATUS"

req REPORT /c/scott/default/ "${AUTH[@]}" --data-binary "$(sync_body "$TOKEN2")"
t "sync after delete reports event-1" "event-1.ics" "$BODY"
t "deleted entry carries 404 status" "404" "$BODY"

# --- Calendar export -------------------------------------------------------------
req GET /c/scott/default/ "${AUTH[@]}"
t "calendar export contains live event" "UID:event-2@example.com" "$BODY"
not "calendar export omits deleted event" "UID:event-1@example.com" "$BODY"
t "export is a single VCALENDAR" "X-WR-CALNAME" "$BODY"

# --- Calendar creation (extended MKCOL + admin) + PROPPATCH -----------------
# Note: the bare MKCALENDAR verb is rejected by workerd's HTTP parser with 501
# before it reaches the worker, so calendar creation goes through RFC 5689
# extended MKCOL (same handler) or the admin API.
req MKCOL /c/scott/work/ "${AUTH[@]}" --data-binary \
'<?xml version="1.0" encoding="utf-8" ?>
<D:mkcol xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:set>
    <D:prop>
      <D:resourcetype><D:collection/><C:calendar/></D:resourcetype>
      <D:displayname>Work</D:displayname>
    </D:prop>
  </D:set>
</D:mkcol>'
t "extended MKCOL -> 201" "201" "$STATUS"

req MKCOL /c/scott/work/ "${AUTH[@]}"
t "MKCOL on existing calendar -> 405" "405" "$STATUS"

req POST /admin/user/scott/calendar -H "Authorization: Bearer $ADMIN" \
  -H 'Content-Type: application/json' \
  --data '{"slug":"family","displayname":"Family","color":"#2E7D32"}'
t "admin calendar create -> 201" "201" "$STATUS"

req PROPFIND /c/scott/ "${AUTH[@]}" -H 'Depth: 1'
t "home lists admin-created calendar" "/c/scott/family/" "$BODY"

req PROPPATCH /c/scott/work/ "${AUTH[@]}" --data-binary \
'<?xml version="1.0" encoding="utf-8" ?>
<D:propertyupdate xmlns:D="DAV:" xmlns:A="http://apple.com/ns/ical/">
  <D:set>
    <D:prop>
      <D:displayname>Work stuff</D:displayname>
      <A:calendar-color>#FF6600</A:calendar-color>
    </D:prop>
  </D:set>
</D:propertyupdate>'
t "PROPPATCH -> 207" "207" "$STATUS"

req PROPFIND /c/scott/work/ "${AUTH[@]}" -H 'Depth: 0'
t "PROPPATCH displayname persisted" "Work stuff" "$BODY"
t "PROPPATCH color persisted" "#FF6600" "$BODY"

# --- Auth boundaries ---------------------------------------------------------------
req PROPFIND /c/scott/ -u "scott:wrong-password" -H 'Depth: 0'
t "wrong password -> 401" "401" "$STATUS"

req POST /admin/user -H "Authorization: Bearer $ADMIN" \
  -H 'Content-Type: application/json' \
  --data '{"username":"bob","password":"hunter22-hunter22"}'
t "admin create second user -> 201" "201" "$STATUS"

req PROPFIND /c/scott/ -u "bob:hunter22-hunter22" -H 'Depth: 0'
t "cross-user access -> 403" "403" "$STATUS"

# --- Summary -----------------------------------------------------------------------
echo
echo "passed: $PASS  failed: $FAIL"
[[ $FAIL -eq 0 ]] || exit 1
exit 0
