# ZLambda

Dynamic GitHub release gateway for Render Free. ZLambda downloads a GitHub release (binary asset or source archive), runs it as a managed service on a local port, and exposes it under a route like `/app1` through a single public Caddy listener. Services are managed via a cookie-authenticated admin REST API, a black-and-white admin console, or a remote MCP server with a self-contained OAuth 2.1 authorization server.

User accounts, login sessions and a managed database provider live in **Firebase Cloud Firestore** (Spark/free plan, single `(default)` database) accessed via a service account; service definitions (routes) live in a private **GitHub Gist** (or local JSON file for development). Passwords are hashed with scrypt and sessions use `HttpOnly` cookies.

Zero npm dependencies: Node.js >= 20 built-ins (`fetch`, `crypto`, `node:http`, `node:fs`) plus vendored `caddy` and `eget` binaries built by `scripts/build.sh`.

## What it does

- **User accounts + sessions** — Firestore collections `zlambda_auth_users` (document id = lowercased email; fields `id, email, passwordHash, createdAt`) and `zlambda_auth_sessions` (document id = token hash; fields `tokenHash, userId, email, expiresAt, createdAt`). Passwords hashed with scrypt (`N=16384, r=8, p=1`, 64-byte key, 16-byte random salt); login sets a `zsession` cookie (`HttpOnly`, `SameSite=Lax`, `Secure` on https, `Max-Age` from `SESSION_TTL_MS`). No shared admin password/secret is configured anywhere.
- **Bootstrap user** — on boot, if `BOOTSTRAP_EMAIL` and `BOOTSTRAP_PASSWORD` are set, ZLambda creates that user document when the email does not exist yet. Existing users are never overwritten.
- **Managed database provider** — create logical databases and tables via `/_admin/databases` and use them with an API key through `/db/v1` (tables, rows, equality filters, ordering, pagination). Logical databases share the single Firestore `(default)` database, namespaced as `zlambda_databases/<slug>`, `zlambda_databases/<slug>/tables/<table>` and row collections `zdb_<slug>__<table>`. Reads are cached in memory with TTL/LRU invalidation and `/db/v1` + Firestore telemetry is exposed through `GET /_admin/metrics` (`database` field). Deployed services use scoped `/db/v1` API keys, never Firebase credentials.
- **Deploy from GitHub releases** — `eget` downloads the matching asset (substring match, e.g. `linux-amd64`) or `source` archive into a staging directory.
- **Process supervision** — each service gets a free port from `PORT_START..PORT_END`, a restricted environment, health check, crash auto-restart with exponential backoff, and process-group shutdown.
- **Routing** — Caddy listens on `PORT` (public) and proxies `/<route>` to the service on `127.0.0.1:<port>` with `X-Forwarded-Prefix`; control plane stays on `127.0.0.1:CONTROL_PORT`.
- **State persistence** — service definitions (including their `env`) are stored in a private GitHub Gist (Render) or a local atomic JSON file (local dev), then rehydrated on boot. Firestore stores users, sessions and managed database tables/rows.
- **Admin console + API** — dark monochrome UI at `/` with Dashboard and Manage Services screens, backed by `/_admin/*` (cookie session required).
- **Remote MCP + OAuth** — `POST /mcp` exposes Streamable HTTP (JSON response mode) MCP tools; OAuth 2.1 Dynamic Client Registration, Authorization Code + PKCE S256, rotating refresh tokens, and a consent page where the resource owner signs in with their ZLambda account email/password (or approves from an existing session). OAuth tokens carry the user's email in `sub`.

## Architecture

```
                  Render (public HTTPS via $PORT)          Firebase Firestore
                              |                           +--------------------+
                          +-------+                       | zlambda_auth_users |
                          | Caddy |  listener :PORT       | zlambda_auth_sess. |
                          +---+---+                       | zlambda_databases  |
                                                          | zdb_<slug>__<table>|
                                                          +---------+----------+
        /_admin/*             | /auth/*                            ^
   +--------------------------+--------------------------+          | AuthService
   | (no Caddy auth guard)    |                          |          | (scrypt, tokens)
   v                          v                          v          |
 +------------------------------------------------------------------+---+
 |  Control server (127.0.0.1:CONTROL_PORT)                             |
 |  /auth/login|logout|me   cookie sessions (zsession, HttpOnly)        |
 |  /_admin/*               session cookie + same-origin mutation check |
 |  /oauth/*                authorize consent (account login), token,   |
 |                          register + metadata; MCP Bearer tokens      |
 |  /mcp                    MCP JSON-RPC tools (sub = account email)    |
 |  /, /ui/*                static admin console (CSP, monochrome)      |
 +------+---------------------------------------------------------------+
        | ServiceManager (serial queue, rehydrate on boot)
        v
 +---------------------+        +-------------------------+      +-------------------+
 | services/<slug>/    |--spawn>| service processes       |      | file store /      |
 | releases/<uuid>/    |        | 127.0.0.1:PORT_START..  |      | private Gist      |
 +---------------------+        +-------------------------+      | (route definitions)|
        ^                                                       +-------------------+
        | eget download
   GitHub Releases
```

Components: `src/index.js` (boot/shutdown, auth/DB init + bootstrap user), `src/auth.js` (scrypt hashing, `FirestoreUserStore` wrapper, `MemoryUserStore`, `AuthService`), `src/firestore.js` (zero-dependency Firestore REST client, JWT auth, value conversions, `FirestoreUserStore`), `src/firestore-compat.js` (loopback Firestore-emulator facade for AgentDM), `src/database-manager.js` (logical databases/tables/rows on Firestore), `src/db-telemetry.js` (DB cache/Firestore telemetry), `src/control-server.js` (auth routes, admin API, `/db/v1` provider API, OAuth/MCP routes, static UI), `src/oauth.js` (OAuth 2.1 AS + consent HTML), `src/mcp.js` (MCP tools), `src/service-manager.js` (deploy/remove/rehydrate, ports, jobs, metrics), `src/process-supervisor.js`, `src/caddy.js`, `src/downloader.js`, `src/health.js`, `src/metrics.js`, `src/validate.js`, `src/config.js`, `src/state/{file-store,gist-store}.js`, `public/` (console UI), `scripts/add-user.js`, `scripts/build.sh`.

## Render Free constraints and how ZLambda respects them

- **Ephemeral web filesystem** — nothing durable is kept on the web instance's disk. Service definitions are persisted to a private GitHub Gist via `GITHUB_TOKEN`; users, sessions and managed database tables/rows are persisted in Firebase Cloud Firestore. Services are re-downloaded from GitHub on cold start.
- **Sleep / spin-down / restarts** — on boot ZLambda initializes auth from Firestore, seeds the optional bootstrap user, and rehydrates saved services sequentially. On shutdown (`SIGTERM`/`SIGINT`) it stops the control server, all services, and Caddy in order. If Caddy crashes unexpectedly after boot, the process exits non-zero so Render restarts it. Users, sessions and databases survive restarts because they live outside the instance.
- **Single public port** — Caddy owns `$PORT`; the control plane binds `127.0.0.1:CONTROL_PORT`, the Caddy admin API binds `127.0.0.1:CADDY_ADMIN_PORT`, and services bind `127.0.0.1:PORT_START..PORT_END`. Nothing else listens publicly.
- **512 MB RAM shared** — small Node control plane, static Caddy, no database driver or heavy dependencies; `MAX_SERVICES` defaults to 8 and is enforced.
- **No root, no system packages, no npm packages** — `scripts/build.sh` downloads static `caddy` and `eget` binaries into `bin/` during the build; the app uses Node.js >= 20 built-ins only.
- **Firestore Spark plan** — free tier quotas (1 GiB storage, 50k reads / 20k writes / 20k deletes per day) are sufficient for small admin usage; Firestore pauses operations when quotas are exceeded instead of charging because billing is disabled.

## Quick deploy to Render (Blueprint)

1. Push this repository to GitHub.
2. Prepare Firebase: create a Firebase/Google Cloud project with billing disabled (Spark plan), create a **Firestore Native** database `(default)` (e.g. `nam5`), enable the Firestore API, and create a service account with the **Cloud Datastore User** role (`roles/datastore.user`). Firestore is called directly over REST with this service account.
3. In Render, **New → Blueprint** and select the repo. `render.yaml` defines a single free `web` service `zlambda` with build `bash scripts/build.sh` and start `node src/index.js` (no Render database resource). `OAUTH_SECRET` and `PORT=10000`, `STATE_BACKEND=gist`, `MAX_SERVICES=8` are set by the Blueprint. Set the remaining variables manually:

| Variable | Required | Notes |
| --- | --- | --- |
| `FIREBASE_PROJECT_ID` | Yes | Firebase/Google Cloud project id containing the Firestore `(default)` database (e.g. `your-firebase-project-id`). Non-secret; set manually (`sync: false`). |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | Yes | Service account key JSON (raw JSON string, or base64-encoded JSON) with `project_id`, `client_email` and `private_key`, granted `roles/datastore.user`. Keep secret, set manually (`sync: false`). |
| `FIRESTORE_DATABASE_ID` | No | Firestore database id; defaults to `(default)`. Spark plan allows one database, so logical databases are namespaced inside it. |
| `OAUTH_SECRET` | Yes (auto via Blueprint) | HMAC signing key for OAuth codes, access/refresh tokens and client ids. At least 16 characters; `generateValue: true`. |
| `GITHUB_TOKEN` | Yes for gist backend | Classic personal access token with `gist` + `repo` scopes (or `public_repo` if all source repos are public; `gist` is always required). Set manually (`sync: false`). |
| `GIST_ID` | Recommended | Id of the private Gist used for service route state (`zlambda-state.json`). If omitted, ZLambda discovers an existing gist named `zlambda-state` with `zlambda-state.json` or creates one and logs its id. |
| `BOOTSTRAP_EMAIL` | Optional (recommended for first boot) | Email of the initial account. Must be set together with `BOOTSTRAP_PASSWORD`. Set manually (`sync: false`); use a real address you control. |
| `BOOTSTRAP_PASSWORD` | Optional (recommended for first boot) | Password for the initial account, 8–256 characters. Must be set together with `BOOTSTRAP_EMAIL`. Set manually (`sync: false`). |
| `STATE_BACKEND` | No | `gist` (default) or `file`. Blueprint sets `gist`; this only controls route state storage. Auth and managed databases always use Firestore. |
| `PUBLIC_URL` | No | Defaults to `RENDER_EXTERNAL_URL` (e.g. `https://zlambda.onrender.com`), then `http://127.0.0.1:${PORT}`. No trailing slash. Drives OAuth issuer/redirect metadata and same-origin checks. |
| `MAX_SERVICES` | No | Default `8`; Blueprint sets `8`. |

4. Deploy. Open `https://<your-service>.onrender.com/` and log in with the bootstrap email/password you configured.
5. MCP endpoint: `https://<your-service>.onrender.com/mcp`.
6. Database provider base URL: `https://<your-service>.onrender.com/db/v1` (create a logical database first via `/_admin/databases`).

### Users, bootstrap and password management

- On every boot, if both `BOOTSTRAP_EMAIL` and `BOOTSTRAP_PASSWORD` are set:
  - If no user with that normalized (trimmed, lowercased) email exists in `zlambda_auth_users/<email>`, ZLambda creates it with a scrypt hash and logs `[auth] Seeded user <email>` / `[auth] Seeded bootstrap user <email>`.
  - If the user already exists, its password is **never overwritten**; ZLambda logs `[auth] Bootstrap user already exists`.
- After the first successful boot you may remove `BOOTSTRAP_EMAIL` and `BOOTSTRAP_PASSWORD` from Render (or leave them; they are a no-op once the user exists). Changing `BOOTSTRAP_PASSWORD` later does **not** change the stored password.
- Firestore auth collections:
  - `zlambda_auth_users/<email>`: `{ id: <email>, email: <lowercase email>, passwordHash: "scrypt$...", createdAt: <ISO> }`.
  - `zlambda_auth_sessions/<tokenHash>`: `{ tokenHash: <sha256 hex>, userId: <email>, email: <email>, expiresAt: <epoch ms number>, createdAt: <ISO> }`.
- Add another user (existing emails are left unchanged):
  ```bash
  FIREBASE_PROJECT_ID='<project-id>' \
  FIREBASE_SERVICE_ACCOUNT_JSON='<service-account-json-or-base64>' \
  npm run user:add -- admin@example.com 'change-me-now'
  ```
- To rotate a password: update the user document's `passwordHash` field with a new scrypt hash, or delete the user document and that user's session documents and re-add the user via `npm run user:add` or the bootstrap env vars. Deleting session documents immediately invalidates those cookie sessions.
- `tokenHash` is only the SHA-256 of the raw session token; the raw token exists only in the browser's `zsession` cookie.
- Emails are trimmed and lowercased; validation is a simple `local@domain.tld` check (max 254 chars). Passwords must be 8–256 characters.

### GitHub token and Gist setup

- Create a **classic** PAT at GitHub → Settings → Developer settings → Personal access tokens → Tokens (classic) with scopes `gist` and `repo` (or `gist` + `public_repo`). Fine-grained tokens are not supported by the Gist API.
- **State auto-discovery**: when `GIST_ID` is empty, ZLambda pages through your gists looking for `description === "zlambda-state"` with a `zlambda-state.json` file whose content is valid state, and uses it. Otherwise it creates a new private gist with that description/filename and logs `Created private state gist <id>; set GIST_ID=<id> to reuse it across restarts`. Set `GIST_ID` in Render to pin it.
- The gist stores service definitions including `env` values in plain text. Treat the gist and token as secrets. Firestore stores users, sessions and managed database data (no service route state).

## Authentication endpoints (cookie sessions)

All responses are JSON with `Content-Type: application/json; charset=utf-8` and `Cache-Control: no-store`. Cookie: `zsession=<raw token>; Path=/; HttpOnly; SameSite=Lax; Max-Age=<seconds>` plus `; Secure` when `PUBLIC_URL` starts with `https://`.

| Method & path | Body / auth | Response |
| --- | --- | --- |
| `POST /auth/login` | JSON `{"email":"...","password":"..."}` (max 16 KB) + same-origin `Origin` (or `Referer`/`Sec-Fetch-Site`) | `200 {"ok":true,"user":{"id":"<id>","email":"<email>"}}` + `Set-Cookie: zsession=...`; `401 {"error":"invalid_credentials"}` on any bad email/password; `429 {"error":"too_many_attempts","error_description":"..."}` after 10 failed attempts in 5 minutes for the same IP+email bucket or the same email globally, or when login scrypt capacity is saturated |
| `POST /auth/logout` | Cookie (optional) | Deletes the session if present, clears cookie (`Max-Age=0`), `200 {"ok":true}` |
| `GET /auth/me` | Cookie | `200 {"user":{"id":"<id>","email":"<email>"}}` or `401 {"error":"unauthorized"}` |

- **Rate limiting**: 10 failed login attempts per 5 minutes per `ip|normalized-email` bucket **and** per normalized email (`email|*`) bucket (in-memory). A successful login clears both buckets; malformed emails are bucketed under their trimmed, lowercased string. `ip` comes from the first `X-Forwarded-For` entry, falling back to the socket address; Caddy's default `reverse_proxy` replaces any inbound `X-Forwarded-For` with the immediate peer IP, so clients cannot spoof the value Node sees, and the per-email bucket caps brute force even when IP attribution is coarse. Login-path scrypt work is concurrency-limited (`maxScryptConcurrent=2`, queue `maxScryptQueue=20`); excess concurrent logins get `429 {"error":"too_many_attempts"}` without starting a scrypt computation.
- **Same-origin / CSRF protection (fail closed)**: state-changing cookie/browser endpoints (`POST /auth/login`, `POST /auth/logout`, non-GET/HEAD `/_admin/*`, `POST /oauth/authorize`) require same-origin evidence and otherwise reject with `403 {"error":"cross_origin_request"}`. If `Origin` is present it must exactly match the `PUBLIC_URL` origin. Otherwise `Sec-Fetch-Site` (if present) must be `same-origin` or `none`, and `Referer` (if present) must match the `PUBLIC_URL` origin. A request with **none** of `Origin`, `Referer`, or `Sec-Fetch-Site` is denied. Browsers send these headers automatically; non-browser clients (curl, scripts) must send `-H "Origin: $ZLAMBDA"` (or a matching `Referer`/`Sec-Fetch-Site: same-origin`). OAuth token/register/metadata and MCP endpoints are machine-to-machine and keep their existing behavior (CORS on public MCP/OAuth endpoints).
- **Error semantics**: login never reveals whether the email or the password was wrong (`401 invalid_credentials`); validation errors on registration/seed are `400`; Firestore failures map to generic `502`/`500` without leaking credentials or tokens.

## Admin REST API

All `/_admin/*` requests require a valid `zsession` cookie (checked in Node on every request). Errors are JSON `{"error":"message"}` with `Cache-Control: no-store`. Non-GET/HEAD requests also require the same-origin check described above.

| Method & path | Description |
| --- | --- |
| `GET /_admin/health` | `{"ok":true}` |
| `GET /_admin/routes` | `{"routes":[descriptor, ...]}` |
| `GET /_admin/metrics` | Totals, control-plane RSS/heap, uptime, per-service memory/CPU/restarts |
| `POST /_admin/deploy` | Synchronous deploy/replace: validates, downloads, starts, health-checks, persists. Returns `{"route": descriptor}` |
| `DELETE /_admin/routes/<slug>` | Remove service, stop process, delete files, update Caddy and state. `<slug>` is the route without its leading `/` (URL-encoded; `%2Fslug` is also accepted). Returns `{"deleted":true,"route":"/<slug>"}` |
| `GET /_admin/databases` | List logical databases: `{"databases":[{"slug","name","createdAt","updatedAt"}]}` (never includes API keys or hashes) |
| `POST /_admin/databases` | Body `{"name":"My App","slug":"my-app"}` (`slug` optional, derived from name). Creates `zlambda_databases/<slug>` and returns `201 {"database":{"slug","name","apiKey","createdAt","urls":{"api":"/db/v1","publicUrlBase":"/db/v1"}}}`. The raw `apiKey` (`zdb_<slug>.<random>`, strict regex `^zdb_([a-z0-9][a-z0-9_-]{0,47})\.([A-Za-z0-9_-]{16,128})$`, dot is not allowed in slugs so parsing is unambiguous) is shown only here and on rotate. |
| `DELETE /_admin/databases/<slug>` | Delete logical database: drops all tables and rows, deletes metadata. Returns `{"deleted":true,"slug"}` |
| `POST /_admin/databases/<slug>/rotate-key` | Generate a new API key (old key stops working immediately). Returns `{"slug","apiKey"}` |

Service descriptor fields: `route, status, repo, tag, asset, startCmd, env, port, pid, restarts, startedAt, createdAt, updatedAt, error?, url`. Statuses: `running`, `restarting`, `stopped`, `exited`, `error`.

```bash
export ZLAMBDA=https://zlambda.onrender.com
# local dev: export ZLAMBDA=http://127.0.0.1:10000
export COOKIES=/tmp/zlambda-cookies.txt

# login (writes the zsession cookie into the cookie jar)
# Non-browser clients must send a same-origin Origin header on state-changing requests.
curl -sS -c "$COOKIES" -X POST "$ZLAMBDA/auth/login" \
  -H "Origin: $ZLAMBDA" \
  -H 'Content-Type: application/json' \
  -d '{"email":"admin@example.com","password":"change-me-now"}'

# who am I
curl -sS -b "$COOKIES" "$ZLAMBDA/auth/me"

# health
curl -sS -b "$COOKIES" "$ZLAMBDA/_admin/health"

# deploy / replace a service (blocks until healthy)
curl -sS -b "$COOKIES" -X POST "$ZLAMBDA/_admin/deploy" \
  -H "Origin: $ZLAMBDA" \
  -H 'Content-Type: application/json' \
  -d '{
    "route": "/app1",
    "repo": "owner/repo",
    "tag": "latest",
    "asset": "linux-amd64",
    "startCmd": "node server.mjs",
    "env": { "APP_VERSION": "v1" }
  }'

# list services
curl -sS -b "$COOKIES" "$ZLAMBDA/_admin/routes"

# metrics
curl -sS -b "$COOKIES" "$ZLAMBDA/_admin/metrics"

# delete /app1 (slug without leading slash; %2Fapp1 also works)
curl -sS -b "$COOKIES" -X DELETE "$ZLAMBDA/_admin/routes/app1" \
  -H "Origin: $ZLAMBDA"

# logout (invalidates the session server-side and clears the cookie)
curl -sS -b "$COOKIES" -X POST "$ZLAMBDA/auth/logout" \
  -H "Origin: $ZLAMBDA"
```

For local HTTP (no TLS) use `-H "Origin: http://127.0.0.1:10000"` on POST/DELETE requests.

Validation rules for deploy: `route` matches `^/[a-z0-9][a-z0-9._-]{0,62}$` and is not reserved (`/_admin`, `/ui`, `/db`, `/v1`, `/mcp`, `/oauth`, `/.well-known`); `repo` is `owner/name`; `tag` defaults to `latest`; `asset` defaults to `source`; `startCmd` is a non-empty shell command; `env` is an object of string values (max 64 entries, keys `[A-Za-z_][A-Za-z0-9_]*`, values max 4096 chars; `PORT`, `HOST`, `HOSTNAME`, `BIND_HOST` are reserved).

## Admin console UI

Served at `/` (static files under `public/ui/`). Strict monochrome: only pure `#000` and `#fff` are used; icons are inline monochrome SVGs.

- **Login:** email + password (`POST /auth/login`) sets the HttpOnly `zsession` cookie. Logout calls `POST /auth/logout`. No passwords or tokens are stored in browser storage; the cookie is not readable by JavaScript.
- **Dashboard (`#/dashboard`):** service metrics (running/total, CPU, memory, control-plane RSS, restarts, uptime) + running services table, refreshed every 5s or via **REFRESH**.
- **Database activity (`DATABASE ACTIVITY` on the Dashboard):** DB calls, DB errors, cache hit rate, cache entries/max, TTL, Firestore calls (reads/writes), average/max DB latency, and a `DATABASE OPERATIONS` table (calls, errors, avg/max ms per operation). Data comes from the `database` object in `GET /_admin/metrics`; shows `NO DATABASE ACTIVITY YET` / `DATABASE METRICS UNAVAILABLE` fallbacks.
- **Manage Services (`#/services`):** deploy/replace form (route, repo, tag, asset, startCmd, env `KEY=VALUE` lines), edit prefill, inline two-click delete confirmation, and operation status. Services can be opened via the route link.
- **Icons:** inline SVG icon set (dashboard, database, refresh, logout, deploy, edit, trash, server, activity, CPU, memory, clock, alerts, key, table, shield, terminal, etc.) used on nav, metric cards, panels, buttons, and status messages; decorative SVGs are `aria-hidden`.
- Missing/failed metrics or routes show non-fatal status messages; an expired session (401) returns to the login screen.

## Managed database provider (`/db/v1`)

ZLambda exposes a small JSON database API backed by Firestore, with one or more **logical databases** (namespaced inside the single Spark `(default)` database). Each logical database has its own API key.

### Admin lifecycle (session cookie + same-origin)

```bash
# create a logical database (returns apiKey once)
curl -sS -b "$COOKIES" -X POST "$ZLAMBDA/_admin/databases" \
  -H "Origin: $ZLAMBDA" \
  -H 'Content-Type: application/json' \
  -d '{"name":"My App","slug":"my-app"}'
# -> 201 {"database":{"slug":"my-app","name":"My App","apiKey":"zdb_my-app.<random>","urls":{"api":"/db/v1","publicUrlBase":"/db/v1"}}}

curl -sS -b "$COOKIES" "$ZLAMBDA/_admin/databases"

# rotate key (old key immediately invalid)
curl -sS -b "$COOKIES" -X POST "$ZLAMBDA/_admin/databases/my-app/rotate-key" \
  -H "Origin: $ZLAMBDA"

# delete database (drops tables and rows)
curl -sS -b "$COOKIES" -X DELETE "$ZLAMBDA/_admin/databases/my-app" \
  -H "Origin: $ZLAMBDA"
```

### Data API (`/db/v1`)

Base URL: `https://<your-service>.onrender.com/db/v1` (internal `http://127.0.0.1:9000/db/v1`). Authenticate with `X-API-Key: zdb_<slug>.<random>` or `Authorization: Bearer zdb_<slug>.<random>` (the `.` delimiter separates slug from the random suffix; keys using the old underscore delimiter are rejected). Missing/invalid keys return `401 {"error":"unauthorized"}`. CORS is enabled for `/db/*` (`Access-Control-Allow-Origin: *`, methods `GET, POST, PATCH, DELETE, OPTIONS`, headers `Authorization, Content-Type, X-API-Key`). All responses are JSON with `Cache-Control: no-store`; errors are `{"error":"message"}` with HTTP status `400/401/404/409/502`.

| Method & path | Description |
| --- | --- |
| `GET /db/v1` | Service info (`{"ok":true,"service":"zlambda-db","version":1,"endpoints":[...]}`); no key required |
| `GET /db/v1/tables` | List tables with columns and metadata |
| `POST /db/v1/tables` | Create table: `{"name":"notes","columns":[{"name":"title","type":"TEXT"},{"name":"done"}]}` (`columns` optional, max 64). Table names `^[a-z][a-z0-9_]{0,47}$`; column names `^[A-Za-z_][A-Za-z0-9_]{0,63}$` and must not start with `_` |
| `DELETE /db/v1/tables/:table?ifExists=true` | Drop table and all its rows |
| `GET /db/v1/tables/:table/rows` | List rows. Query params: `limit` (0–1000, default 100), `offset` (>=0), `orderBy=<column>`, `order=asc\|desc`, `where=<JSON object>` (equality filters combined with AND). Returns `{"rows":[...],"limit":n,"offset":m}`; each row has `_id` plus fields |
| `POST /db/v1/tables/:table/rows` | Insert one object or an array of 1–500 objects. Returns `201 {"inserted":n,"ids":[...]}` in one atomic Firestore commit |
| `POST /db/v1/tables/:table/rows/query` | Same as list with JSON body `{"where":{...},"orderBy":"...","order":"asc","limit":100,"offset":0}` |
| `GET /db/v1/tables/:table/rows/:id` | Get row (`{"row":{"_id":...}}`) or 404 |
| `PATCH /db/v1/tables/:table/rows/:id` | Merge/patch fields (`{"field":value}`); returns updated row |
| `DELETE /db/v1/tables/:table/rows/:id` | Delete row (`{"deleted":true,"id":...}`) or 404 |
| `PATCH /db/v1/tables/:table/rows` | Update matching rows: body `{"where":{...},"set":{...}}`; returns `{"updated":n}` (first 500 matches) |
| `DELETE /db/v1/tables/:table/rows` | Delete matching rows: body `{"where":{...}}`; returns `{"deleted":n}` (first 500 matches) |

```bash
export DB="$ZLAMBDA/db/v1"
export KEY='zdb_my-app.<random>'

# create table
curl -sS -X POST "$DB/tables" -H "X-API-Key: $KEY" -H 'Content-Type: application/json' \
  -d '{"name":"notes","columns":[{"name":"title"},{"name":"done"}]}'

# insert rows
curl -sS -X POST "$DB/tables/notes/rows" -H "X-API-Key: $KEY" -H 'Content-Type: application/json' \
  -d '[{"title":"Buy milk","done":false},{"title":"Ship release","done":true}]'

# list with filter, order and paging
curl -sS -G "$DB/tables/notes/rows" -H "Authorization: Bearer $KEY" \
  --data-urlencode 'where={"done":false}' --data-urlencode 'orderBy=title' --data-urlencode 'limit=20'

# query via JSON body
curl -sS -X POST "$DB/tables/notes/rows/query" -H "X-API-Key: $KEY" -H 'Content-Type: application/json' \
  -d '{"where":{"done":false},"orderBy":"title","order":"asc","limit":20}'

# update/delete rows by id or by where
curl -sS -X PATCH "$DB/tables/notes/rows/<id>" -H "X-API-Key: $KEY" -H 'Content-Type: application/json' -d '{"done":true}'
curl -sS -X PATCH "$DB/tables/notes/rows" -H "X-API-Key: $KEY" -H 'Content-Type: application/json' \
  -d '{"where":{"done":true},"set":{"done":false}}'
curl -sS -X DELETE "$DB/tables/notes/rows" -H "X-API-Key: $KEY" -H 'Content-Type: application/json' \
  -d '{"where":{"done":false}}'
```

Data model and limits:
- Logical database slug: `^[a-z0-9][a-z0-9_-]{0,47}$`; metadata at `zlambda_databases/<slug>` (`slug, name, apiKeyHash, createdAt, updatedAt`). API keys are only stored as SHA-256 hashes; rotate via admin endpoint.
- Table metadata at `zlambda_databases/<slug>/tables/<table>` (`name, columns, createdAt, updatedAt`); rows live in top-level Firestore collection `zdb_<slug>__<table>` with auto-generated `_id` document ids.
- API keys use the format `zdb_<slug>.<random>` (random suffix is base64url: letters, digits, `_`, `-`; the `.` delimiter is forbidden in slugs, so keys are parsed unambiguously and malformed keys are rejected). Rotating a key reads fresh database metadata from Firestore (bypassing the read cache) before writing the new hash.
- Rows are flat objects with column keys (if a table declares columns, keys must be in that list; with no columns any non-`_` column name is allowed). Values must be JSON-serializable (strings, finite numbers, booleans, null, arrays, plain objects, Dates become ISO timestamps). Keys starting with `_` (including `_id`) are reserved and rejected.
- Writes are batch Firestore commits (atomic within one call, up to 500 row writes); inserts enforce `currentDocument.exists=false`. Update/delete-by-where operate on up to 500 matching rows per call.
- `listRows`/`rows/query` support equality filters combined with AND, one `orderBy` column and direction, `offset`, and `limit` up to 1000. Firestore may require a composite index for combinations of multiple equality filters and/or filter + orderBy on different fields; if Firestore returns an index error the API returns `502` with the Firestore message (create the suggested index or simplify the query).
- Firestore Spark plan quotas apply to every auth and database operation (reads/writes/deletes per day, 1 GiB storage); when exceeded Firestore pauses operations and API calls fail until quotas reset.

### Database caching and telemetry

Deployed services should use ZLambda's `/db/v1` API (or the loopback Firestore-compatible `/v1` facade) with a scoped per-database API key; they never receive Firebase service-account credentials or direct Firestore access. ZLambda sits between Firestore and its callers: Firestore -> ZLambda database provider (`/db/v1`) -> deployed services.

**Read cache** — in-memory LRU-ish Map with TTL in `DatabaseManager`:
- `DB_CACHE_TTL_MS` (default `15000`, `0` disables caching, max `3600000`) and `DB_CACHE_MAX_ENTRIES` (default `500`, range `1..10000`) in `src/config.js`.
- Cached keys: `databases`, `tables:<slug>`, `tablemeta:<slug>:<table>`, `dbmeta:<slug>`, `row:<slug>:<table>:<id>`, and `rows:<slug>:<table>:<canonicalQueryJSON>` (where keys sorted; includes orderBy/order/limit/offset). API-key authentication in `authenticateApiKey` is always verified live against Firestore and is never served from cache.
- Only successful reads are cached; errors and missing rows are not. Cached values are `structuredClone`d on storage/read so callers cannot mutate cached state. Expired entries are dropped on access; least-recently-used entries are evicted when `DB_CACHE_MAX_ENTRIES` is reached.
- Invalidation: `createDatabase` clears `databases`; `deleteDatabase` clears `databases`, `dbmeta:<slug>`, `tables:<slug>`, and all `tablemeta:<slug>:*`/`rows:<slug>:*`/`row:<slug>:*`; `rotateApiKey` clears `dbmeta:<slug>` (and `databases` because `updatedAt` changes); `createTable`/`dropTable` clear `tables:<slug>`, `tablemeta:<slug>:<table>`, `rows:<slug>:<table>:*`, `row:<slug>:<table>:*`; any row mutation (`insertRows`, `updateRow`, `deleteRow`, `updateRows`, `deleteRows`) clears `rows:<slug>:<table>:*` and `row:<slug>:<table>:*`.
- The cache lowers Firestore read consumption on Spark quotas; writes still go directly to Firestore. Telemetry cache counters are in-memory and reset on process restart.

**Telemetry** — `DbTelemetry` (`src/db-telemetry.js`), wired into `DatabaseManager`, `FirestoreClient` (`onRequest` callback), the control server and `/_admin/metrics`:
- `GET /_admin/metrics` keeps the existing service metrics and adds `database: <snapshot>`.
- Snapshot shape:
  ```json
  {
    "requests": 0,
    "errors": 0,
    "cache": { "hits": 0, "misses": 0, "hitRate": 0, "entries": 0, "maxEntries": 500, "ttlMs": 15000 },
    "firestore": { "reads": 0, "writes": 0, "total": 0 },
    "latency": { "avgMs": 0, "maxMs": 0, "totalMs": 0 },
    "operations": { "rows.list": { "calls": 1, "errors": 0, "avgMs": 1.23, "maxMs": 1.23 } },
    "uptimeSeconds": 0,
    "startedAt": "2026-01-01T00:00:00.000Z"
  }
  ```
- `requests`/`errors`/`operations` count `/db/v1` calls (exact operation labels: `health` for `GET /db/v1`, `auth` for unauthorized `/db/v1` attempts, `tables.list`, `tables.create`, `tables.drop`, `rows.insert`, `rows.list`, `rows.query`, `rows.get`, `rows.update`, `rows.delete`, `rows.updateWhere`, `rows.deleteWhere`, and `other` for unknown routes). CORS `OPTIONS` preflights are not counted. Latency is measured per request and rounded to 2 decimals in snapshots; `hitRate` is `hits/(hits+misses)` or `0` when there are no cache lookups.
- `firestore.reads/writes/total` count every Firestore REST API attempt made by ZLambda (auth collections and managed databases, including retries and failed attempts; OAuth token endpoint calls are not counted). `DatabaseManager` accepts an injectable `telemetry`/`now` for deterministic tests; in `src/index.js` a single `DbTelemetry` instance is shared by `FirestoreClient` (`onRequest`), `DatabaseManager` and the control server.
- All counters live in memory and reset on process start (`startedAt` reports the telemetry start time). Metrics reflect only the current instance.

## AgentDM integration (loopback Firestore-emulator facade)

ZLambda's control server (`127.0.0.1:${CONTROL_PORT}`, default `9000`) exposes a loopback-only Firestore-emulator-compatible REST subset so AgentDM can later run as a ZLambda-managed service with **zero AgentDM code changes** and **no Firebase credentials** in AgentDM. Architecture remains Firestore -> ZLambda -> deployed services.

Implemented facade (`src/firestore-compat.js`, mounted at `/v1` on the loopback control server only):
- Base URL `http://127.0.0.1:9000/v1`; no Authorization header is required (AgentDM emulator mode sends none).
- Path format `/v1/projects/{project}/databases/{database}/documents/...`. The facade ignores/overrides the `{project}`/`{database}` values from the request path and always uses ZLambda's configured Firestore project and `(default)` database via the service account.
- **Collection allowlist**: only AgentDM's root collections `clients`, `pairings`, and `agents` are accessible (configurable via `allowedCollections`, default those three). Both the collection from the document/list path and every `structuredQuery.from[*].collectionId` are validated against the allowlist; any other collection — including `zlambda_auth_users`, `zlambda_auth_sessions`, `zlambda_databases`, `zdb_*`, and all names starting with `zlambda_` or `zdb_` even if configured — is rejected with Firestore-shaped `403 PERMISSION_DENIED` before touching Firestore. Only root-level `collection/docId` paths are accepted; nested/extra path segments, empty collection/docId segments, and encoded `/` are rejected with `400 INVALID_ARGUMENT`.
- Methods: `GET`/`PATCH`/`DELETE /documents/{collection}/{docId}`; `GET /documents/{collection}` with `pageSize`/`pageToken`; `POST /documents:runQuery` with `structuredQuery.from[0].collectionId`, `where.fieldFilter` (`EQUAL`), and `limit`.
- `PATCH` supports `updateMask.fieldPaths` (merge the listed fields, remove masked fields absent from the body; no mask replaces all fields), `currentDocument.exists=true|false` preconditions (404 `NOT_FOUND`/409 `ALREADY_EXISTS`), and `currentDocument.updateTime` optimistic concurrency (409 `FAILED_PRECONDITION` on mismatch). Documents returned use the requested project/database name prefix and Firestore wire `fields`.
- Errors use Firestore JSON shape `{"error":{"code":<http status>,"message":"...","status":"NOT_FOUND|ALREADY_EXISTS|FAILED_PRECONDITION|INVALID_ARGUMENT|..."}}`. Unknown endpoints return `404 NOT_FOUND`; malformed JSON/arguments return `400 INVALID_ARGUMENT`.
- AgentDM root collections (`clients`, `pairings`, `agents`) are stored at the root of Firestore `(default)`, alongside ZLambda's namespaced collections (`zlambda_auth_*`, `zlambda_databases`, `zdb_<slug>__<table>`); no collisions. Existing AgentDM data can be exported/imported or users can re-pair. Facade calls go straight to Firestore (not through the `/db/v1` cache), so they consume Spark quota per request.

Security: the `/v1` facade is **loopback-only** and unauthenticated because AgentDM's emulator client sends no Authorization header. It runs with ZLambda's Firestore service account, so it is **allowlist-scoped** to AgentDM's collections (`clients`, `pairings`, `agents`) and cannot read or modify ZLambda auth/session or database-provider collections (`zlambda_*`, `zdb_*` all return `403 PERMISSION_DENIED`). It is intentionally **not** added to Caddy's public proxy routes and must never be exposed publicly; only services running in the same container can reach `127.0.0.1:${CONTROL_PORT}/v1`. `/db` and `/v1` are reserved service routes. External callers must use `/db/v1` with per-database API keys. Services deployed via `/_admin/deploy` only receive allowlisted host env vars; `FIREBASE_SERVICE_ACCOUNT_JSON` is never injected. Residual trust boundary: same-host deployed services can reach AgentDM's own collections through the loopback facade (Firestore emulator model), so only deploy trusted services while AgentDM uses the facade; per-service network isolation is future hardening.

Hosting AgentDM as a ZLambda service (env/infra only, no AgentDM edits):
1. Deploy AgentDM with the normal deploy API/MCP tools (`startCmd` per AgentDM's entrypoint/build output) in the same container.
2. Set only AgentDM's environment:
   - `FIRESTORE_EMULATOR_HOST=127.0.0.1:9000`
   - `GOOGLE_CLOUD_PROJECT=zlambda` (any value; ignored by the facade, only the path is echoed in returned document names)
   - `FIRESTORE_DATABASE=(default)` (ignored by the facade)
   - existing AgentDM variables (bot tokens, etc.). Do not pass Firebase credentials.
3. AgentDM's emulator client uses plain HTTP to `http://127.0.0.1:9000/v1`, which reaches ZLambda's control server bound on loopback. No `/v1` route exists on Caddy's public listener.
4. If AgentDM stays on a GCP Cloud Function, the loopback facade is not reachable; that deployment would need a separate authenticated exposure or direct Firestore access (not the preferred path). The preferred path is hosting AgentDM as a ZLambda service as above. Spark quotas (reads/writes/deletes per day, 1 GiB) still apply to AgentDM's collections.

## Security model and limitations

- **Account auth**: every `/_admin/*` request is authenticated in Node from the `zsession` cookie by reading `zlambda_auth_sessions/<sha256(token)>` from Firestore (resolving `userId`/`email` and checking `expiresAt`). No shared admin password exists in env or Caddy config. Cookies are `HttpOnly`, `SameSite=Lax`, `Path=/`, and `Secure` when `PUBLIC_URL` is https. Logout deletes the session document and expires the cookie.
- **Password storage**: scrypt (async, N=16384, r=8, p=1, 64-byte key, 16-byte random salt) encoded as `scrypt$16384$8$1$<salt-b64url>$<hash-b64url>`; verification uses timing-safe comparison and parses parameters from the stored hash. Login performs a dummy scrypt verification for unknown emails to reduce timing differences and always returns the same `invalid_credentials` error.
- **CSRF / same-origin (fail closed)**: cookie-authenticated mutations (`/_admin/*` non-GET/HEAD, `/auth/login`, `/auth/logout`, `/oauth/authorize` POST) require same-origin evidence: an exact same-origin `Origin`, or (when `Origin` is absent) a matching `Referer` and/or `Sec-Fetch-Site: same-origin`/`none`. Requests with none of those headers, or with cross-origin values, receive `403 cross_origin_request`. Non-browser clients (curl, scripts) must explicitly send `-H "Origin: $ZLAMBDA"` (or a matching `Referer`/`Sec-Fetch-Site`).
- **Self-contained OAuth AS**: ZLambda is its own OAuth 2.1 authorization server using HMAC-SHA256 signed tokens; no external IdP or database for OAuth state. Consent requires signing in to a real ZLambda user account (or an existing session). Redirect URIs must exactly match a registered URI; invalid `client_id`/`redirect_uri` render an HTML error and never redirect. PKCE `S256` is mandatory; state is echoed; `iss` is included.
- **OAuth replay protection is in-memory**: consumed auth-code and refresh-token `jti`s live in a bounded in-memory map. A process restart loses that map, so a still-unexpired code/refresh token captured before restart could be replayed once after restart. Access tokens are stateless and not tracked.
- **Revocation**: rotate `OAUTH_SECRET` to immediately invalidate all issued OAuth access/refresh tokens, authorization codes and registered `client_id`s. Sessions are independent: delete the user's documents in `zlambda_auth_sessions` (or call `POST /auth/logout`) to revoke cookie sessions. Removing a user document from `zlambda_auth_users` (and their session documents) prevents future logins and invalidates cookie sessions, but already-issued stateless OAuth tokens remain valid until expiry (access 1h, refresh up to 30d) unless `OAUTH_SECRET` is rotated.
- **Token lifetimes**: access tokens 1 hour; refresh tokens 30 days, rotating single-use; auth codes 5 minutes, single-use. Session lifetime defaults to 7 days (`SESSION_TTL_MS`) and is enforced in Node and by the stored `expiresAt`; expired session documents are deleted lazily and by `deleteExpiredSessions` (query on `expiresAt <= now`).
- **Service isolation**: services receive only allowlisted base env vars (`PATH`, `HOME`, `LANG`, `LC_ALL`, `TZ`, `TMPDIR`, `TMP`, `TEMP`, `LD_LIBRARY_PATH`, `SSL_CERT_FILE`, `SSL_CERT_DIR`) plus the deployer's `env`; `FIREBASE_SERVICE_ACCOUNT_JSON`, `FIREBASE_PROJECT_ID`, `OAUTH_SECRET`, `BOOTSTRAP_PASSWORD`, `GITHUB_TOKEN` and other host env variables are never injected. `PORT`, `HOST`, `HOSTNAME`, `BIND_HOST` are forced to the allocated port and `127.0.0.1` (`HOST`/`HOSTNAME`/`BIND_HOST` cannot be overridden).
- **Shell trust boundary**: `startCmd` is executed with `shell: true` as the same OS user as ZLambda. Anyone who can sign in (or approve an MCP client) has effective service code-execution control. Only authorize MCP clients you trust; the consent page warns about this.
- **Transport/headers**: HTML responses carry a strict CSP (`default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`) and `X-Frame-Options: DENY`; all responses include `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`; API/OAuth/auth responses use `Cache-Control: no-store` (metadata `public, max-age=300`). Request logs record method, pathname (no query string), and status — never `Authorization`, `Cookie` headers, passwords, or tokens.
- **CORS**: only `/mcp`, `/oauth/*`, `/.well-known/*`, and `/db/*` send CORS headers. Admin, auth and UI endpoints do not.
- **Database provider auth**: `/db/v1` uses per-database API keys (`X-API-Key` or `Authorization: Bearer zdb_<slug>.<random>`), verified against a SHA-256 hash stored in `zlambda_databases/<slug>`; keys are parsed with a strict `^zdb_<slug>\.[A-Za-z0-9_-]{16,128}$` pattern; the raw key is returned only on create/rotate. Admin database lifecycle management requires the `zsession` cookie plus same-origin checks. Never expose API keys in URLs or logs.

### Caveats and limits

- **512 MB RAM is shared** by Caddy, the Node control plane, and all service processes. `MAX_SERVICES` defaults to 8; deploy fewer/smaller services if memory is tight. The default port range `3001..3999` limits concurrent services to `min(MAX_SERVICES, PORT_END - PORT_START + 1)`.
- **Firestore Spark quotas and persistence**: Firestore is the only durable store for auth and managed databases. Spark plan limits (currently 1 GiB stored, 50k document reads, 20k writes, 20k deletes per day; check Firebase's current limits) apply across login/session checks, `/db/v1` calls, bootstrap/seed and admin operations. With billing disabled, exceeding a quota pauses Firestore operations rather than charging; requests fail until the daily quota resets. Firestore is strongly consistent for document reads/writes; no SQL/joins are available and queries are limited to the supported equality filters/orderBy above. The service account JSON is sent only to Google OAuth/Firestore endpoints and is never logged or injected into services; failed Firestore calls map to `502` without leaking tokens or keys.
- **One physical Firestore database**: Spark allows a single `(default)` Firestore database. Logical databases/tables are namespaced collections inside it (`zlambda_databases`, `zlambda_databases/<slug>/tables`, `zdb_<slug>__<table>`), not isolated storage or security boundaries beyond API-key scoping. Use one ZLambda deployment as the writer for a given database/table; concurrent writers race last-write-wins on the same row/document.
- **Database batch semantics**: inserts/updates/deletes commit atomically per request (up to 500 row writes); there are no multi-request transactions or SQL `BEGIN/COMMIT`. `updateRows`/`deleteRows` match at most 500 rows per call. Schema types on columns are documentation only (Firestore is schemaless); values are stored with Firestore types (Numbers as integers/doubles, arrays/maps, timestamps).
- **Cold-start rehydration is sequential**: services are restored one at a time, each downloading its release and waiting for health. Boot time grows with service count and download size (`DOWNLOAD_TIMEOUT_MS` default 180s, `HEALTH_TIMEOUT_MS` default 30s per service).
- **eget asset selection**: `asset` is passed as `--asset=<value>` (a substring/filename pattern matched by eget, with `--file=* --all --quiet`); `source` uses `--source` for the repository archive. Source archives with one top-level directory are flattened into the release directory.
- **Health check**: any HTTP response with status `< 500` at `GET /` counts as healthy (including 404). Services must bind `127.0.0.1:$PORT` (or `process.env.HOST`).
- **Logs**: service stdout/stderr are prefixed with `[svc:<slug>]` and written to the process log; the last 12 lines per service are kept in memory for health-failure diagnostics. There is no persistent log storage.
- **Single-instance assumption**: the gist state store does an unconditional GET/PATCH with no ETag/locking. Run only one ZLambda instance per `GIST_ID` to avoid route-state overwrites; Firestore document writes are atomic per document, but concurrent multi-row logical operations can still race (last-write-wins).
- **State contents**: service `env` values are stored in the state file/gist in plain text (needed to restart services). The file backend writes mode `0600`; the gist must remain private. User password hashes, session token hashes and managed database rows are stored in Firestore, never in service state files.
- **Render Free spin-down**: the public URL sleeps when idle; the first request after sleep waits for cold start and rehydration. Caddy terminates HTTP only; Render terminates TLS and forwards to `$PORT`. Set `PUBLIC_URL` (or rely on `RENDER_EXTERNAL_URL`) to the `https://` URL so OAuth issuer/metadata, same-origin checks, and `Secure` cookies use the public origin.
- **Admin deploy is synchronous**: `POST /_admin/deploy` holds the HTTP request open while downloading, starting, and health-checking. MCP `deploy_service` is asynchronous by design.

## Local development

Requirements: Node.js >= 20, bash/curl/tar (only needed to fetch Caddy/eget binaries). No npm dependencies. Auth and managed databases require a Firebase project + Firestore service account key even for local runs (`STATE_BACKEND=file` only keeps service route state local).

```bash
# 1. Download vendored caddy + eget into ./bin
npm run build

# 2. Create an env file (Firebase project with Firestore (default) + service account key)
cat > .env <<'EOF'
PORT=10000
CONTROL_PORT=9000
CADDY_ADMIN_PORT=2019
OAUTH_SECRET=local-oauth-secret-0123456789
PUBLIC_URL=http://127.0.0.1:10000
STATE_BACKEND=file
STATE_DIR=/tmp/zlambda
SERVICES_DIR=/tmp/services
FIREBASE_PROJECT_ID=your-firebase-project-id
FIREBASE_SERVICE_ACCOUNT_JSON={"project_id":"your-firebase-project-id","client_email":"service-account@your-project.iam.gserviceaccount.com","private_key":"..."}
BOOTSTRAP_EMAIL=admin@example.com
BOOTSTRAP_PASSWORD=change-me-now
EOF

# 3. Start (Node 20+ --env-file; otherwise export vars from .env)
node --env-file=.env src/index.js

# Open http://127.0.0.1:10000 and log in with the bootstrap email/password
# MCP endpoint: http://127.0.0.1:10000/mcp
# Database API: http://127.0.0.1:10000/db/v1
# curl POST/DELETE/PATCH locally: add -H "Origin: http://127.0.0.1:10000"

# Add another user later
FIREBASE_PROJECT_ID=your-firebase-project-id \
FIREBASE_SERVICE_ACCOUNT_JSON='<service-account-json-or-base64>' \
npm run user:add -- someone@example.com 'another-password-123'

# Run all tests (unit + Firestore client/store + database manager + MCP + OAuth + gist + real-Caddy e2e)
npm test

# Syntax check
node --check src/index.js
```

Tests use the in-memory user store plus a fake Firestore backend (`test-helpers/fake-firestore.js` and fake `fetch` transports); no Firebase credentials or network access are required for `npm test`. If `bin/caddy` is absent, the e2e test is skipped automatically; the rest still runs. `node --test test/firestore.test.js` etc. run individual suites.

## Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `10000` | Public Caddy listener port (Render sets this). |
| `CONTROL_PORT` | `9000` | Node control server port on `127.0.0.1` (never public). |
| `CADDY_ADMIN_PORT` | `2019` | Caddy admin API port on `127.0.0.1`. |
| `FIREBASE_PROJECT_ID` | — (required) | Firebase/Google Cloud project id containing the Firestore database. |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | — (required) | Service account key JSON (raw or base64) with `project_id`, `client_email`, `private_key`; needs `roles/datastore.user`. |
| `FIRESTORE_DATABASE_ID` | `(default)` | Firestore database id used in REST URLs (`databases/<id>`). |
| `OAUTH_SECRET` | — (required) | OAuth HMAC signing key, at least 16 characters (`generateValue: true` in Blueprint). |
| `BOOTSTRAP_EMAIL` | empty | Initial user email; must be set together with `BOOTSTRAP_PASSWORD`. Inserted only if the email does not exist. |
| `BOOTSTRAP_PASSWORD` | empty | Initial user password, 8–256 characters; must be set together with `BOOTSTRAP_EMAIL`. Never overwrites an existing user. |
| `SESSION_TTL_MS` | `604800000` (7 days) | Session cookie and session document `expiresAt` lifetime in milliseconds. Cookie name is `zsession`. |
| `DB_CACHE_TTL_MS` | `15000` | Database read-cache TTL in milliseconds; `0` disables caching. Allowed `0..3600000`. |
| `DB_CACHE_MAX_ENTRIES` | `500` | Maximum in-memory database read-cache entries. Allowed `1..10000`. |
| `PUBLIC_URL` | `RENDER_EXTERNAL_URL` or `http://127.0.0.1:${PORT}` | Public origin (no trailing slash) used for OAuth issuer/resource metadata, same-origin checks, and `Secure` cookies. |
| `GITHUB_TOKEN` | empty | Classic PAT with `gist` + `repo`/`public_repo`; required when `STATE_BACKEND=gist`. Also passed to `eget` for private repos. |
| `GIST_ID` | empty | State gist id; auto-discovered/created when empty. |
| `GIST_FILENAME` | `zlambda-state.json` | File name inside the gist. |
| `STATE_BACKEND` | `gist` | `gist` or `file`. |
| `STATE_DIR` | `/tmp/zlambda` | Directory for Caddy runtime files and default state file. |
| `STATE_FILE` | `${STATE_DIR}/state.json` | File route-state path (file backend). |
| `SERVICES_DIR` | `/tmp/services` | Service release directories (`<slug>/releases/<uuid>`). |
| `PORT_START` | `3001` | First service port. |
| `PORT_END` | `3999` | Last service port (must be > `PORT_START`). |
| `MAX_SERVICES` | `8` | Max concurrently deployed services (1–1000). |
| `HEALTH_TIMEOUT_MS` | `30000` | Health check timeout per deploy. |
| `HEALTH_INTERVAL_MS` | `250` | Health probe interval. |
| `STOP_GRACE_MS` | `5000` | Grace period before SIGKILL on service stop. |
| `DOWNLOAD_TIMEOUT_MS` | `180000` | `eget` download timeout. |
| `CADDY_READY_TIMEOUT_MS` | `15000` | Wait for Caddy admin API readiness. |
| `RESTART_BASE_DELAY_MS` | `500` | Initial crash-restart delay. |
| `RESTART_MAX_DELAY_MS` | `30000` | Maximum crash-restart backoff delay. |
| `CADDY_BIN` | `<root>/bin/caddy` | Caddy binary path (relative to repo root or absolute). |
| `EGET_BIN` | `<root>/bin/eget` | eget binary path (relative to repo root or absolute). |

## License

MIT — see [LICENSE](LICENSE). Copyright (c) 2026 ZLambda contributors.
