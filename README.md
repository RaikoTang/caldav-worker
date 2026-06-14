# caldav-worker

A small CalDAV server that runs entirely on Cloudflare Workers with D1 as
storage — the same deployment shape as
[warden-worker](https://github.com/qaz741wsd856/warden-worker), but for
calendars instead of passwords. One worker, one D1 database, no servers to
keep alive, and it fits comfortably in the free tier for personal use.

It is written in TypeScript with zero runtime dependencies. CalDAV is mostly
XML and iCalendar string handling plus Web Crypto, all of which the Workers
runtime provides natively, so there is no WASM toolchain or framework
involved — `src/` is the whole server.

## What works

Calendar discovery per RFC 6764 (`/.well-known/caldav`, current-user-principal,
calendar-home-set), so clients can find everything from the base URL. Objects
are stored byte-for-byte as uploaded and served back verbatim with strong
ETags; If-Match / If-None-Match preconditions are honored. The server
implements PROPFIND (depth 0/1, prop/allprop/propname), PROPPATCH
(displayname, description, Apple calendar-color), calendar-multiget,
calendar-query with time-range filtering (including a conservative RRULE
window so recurring events are never missed), and RFC 6578 sync-collection
with tombstones, which is what DAVx5 and Thunderbird/Betterbird use for fast
incremental sync. UID uniqueness is enforced per calendar (409 with the
conflicting href, as the spec requires). A plain GET on a calendar collection
returns a merged `.ics` export of the whole calendar, handy for read-only
subscriptions or backups. Users are managed through a token-protected admin
API, passwords are stored as PBKDF2-SHA256, and verified credentials are
cached per-isolate so steady-state requests skip the key derivation cost.

## What is deliberately not here

No scheduling or invitations (iTIP/iMIP — no emails get sent), no CardDAV
(contacts), no attachments, no WebDAV locking (LOCK/UNLOCK return 405, which
clients handle fine), no server-side recurrence expansion, and no shared or
public calendars beyond the per-user model. These are the features that turn
a weekend-sized CalDAV server into a monster; every mainstream client works
without them for personal calendar sync.

## Deploy

You need a Cloudflare account and `npm`. From the project directory:

```sh
npm install

# 1. Create the D1 database and paste the database_id it prints
#    into wrangler.toml (replacing the placeholder id).
npx wrangler d1 create caldav

# 2. Create the tables.
npm run db:init

# 3. Set the admin token (any long random string; this protects /admin).
npx wrangler secret put ADMIN_TOKEN

# 4. Ship it.
npx wrangler deploy
```

The worker is now live at `caldav-worker.<your-subdomain>.workers.dev`. To
serve it from your own hostname instead (e.g. `cal.example.com` on a zone you
have in Cloudflare), uncomment the `[[routes]]` block in `wrangler.toml`, set
the pattern, and redeploy — `custom_domain = true` creates the DNS record and
certificate for you.

## Managing users

Everything is curl against the admin API. Creating a user also creates their
`default` calendar:

```sh
BASE=https://cal.example.com
TOKEN=...   # the ADMIN_TOKEN you set above

# create a user
curl -X POST $BASE/admin/user \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"username":"scott","password":"correct-horse-battery"}'

# extra calendars (clients can also create them via extended MKCOL)
curl -X POST $BASE/admin/user/scott/calendar \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"slug":"work","displayname":"Work","color":"#FF6600"}'

# change a password / list users / delete a user (and all their data)
curl -X POST $BASE/admin/user/scott/password -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"password":"new-password-here"}'
curl $BASE/admin/users -H "Authorization: Bearer $TOKEN"
curl -X DELETE $BASE/admin/user/scott -H "Authorization: Bearer $TOKEN"
```

## Pointing clients at it

DAVx5 (Android): add an account with "Advanced login (URL and user name)",
base URL `https://cal.example.com/`, and it will discover the principal and
all calendars on its own.

Thunderbird / Betterbird: New Calendar → On the Network → enter the username
and the full calendar URL, e.g. `https://cal.example.com/c/scott/default/`.
Discovery from the bare hostname also works in recent versions.

Apple Calendar (macOS/iOS): add a CalDAV account with Advanced settings if
needed; server `cal.example.com`, the rest is discovered.

One caveat: Cloudflare's HTTP front end rejects the literal `MKCALENDAR`
verb (501) before it reaches the worker, so clients that create calendars
with that exact method can't — use the admin API or any client that speaks
RFC 5689 extended MKCOL, which this server supports. Everything else
(PROPFIND, REPORT, PUT, etc.) passes through fine.

## Migrating from Radicale

Radicale stores each calendar as a directory of one-object-per-file `.ics`
files (under `collections/collection-root/<user>/<calendar>/`), which maps
1:1 onto CalDAV PUTs. After creating your user:

```sh
./scripts/import-ics.sh \
  https://cal.example.com/c/scott/default/ \
  scott:correct-horse-battery \
  /path/to/radicale/collections/collection-root/scott/<calendar-uuid>
```

It uploads every `.ics` in the directory and reports anything that failed.

## Operational notes

Workers free tier allows 10 ms CPU per request. PBKDF2 at the default
100,000 iterations eats most of that, which is the same constraint
warden-worker solves with Durable Objects; here a per-isolate auth cache
(10 minutes) makes it a non-issue in steady state, since only the first
request after a cold start pays the derivation cost. If you ever see 1102
(CPU exceeded) errors on busy cold starts, either lower `PBKDF2_ITERATIONS`
in `wrangler.toml` (it is a tradeoff against offline cracking of the D1
contents) or move to the $5/mo paid plan, which raises the limit to 30 s.

Back up the database with `npx wrangler d1 export caldav --remote
--output=backup.sql`. Restoring is `wrangler d1 execute` with that file.

For local development: `npm run db:init:local` then `npm run dev` starts the
server on `http://127.0.0.1:8787` with the admin token from `.dev.vars`
(default `dev-admin-token`). `npm test` runs the end-to-end suite — it boots
a throwaway local instance and exercises discovery, auth, CRUD, reports,
sync and the admin API (50 assertions).

## Layout

```
schema.sql            users / calendars / objects (tombstoned, seq-versioned)
src/index.ts          routing, auth gate, method dispatch
src/dav.ts            PROPFIND, REPORT, PUT/GET/DELETE, MKCALENDAR/MKCOL, PROPPATCH
src/props.ts          WebDAV/CalDAV property rendering
src/xml.ts            namespace-aware XML parser (no dependencies)
src/ical.ts           minimal iCalendar parse: UID, component, time window
src/auth.ts           Basic auth, PBKDF2, per-isolate credential cache
src/db.ts             all SQL, atomic seq bumps via batched writes
src/admin.ts          token-protected user/calendar management
test/e2e.sh           end-to-end tests against wrangler dev
scripts/import-ics.sh bulk importer for Radicale-style .ics directories
```
