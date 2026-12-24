# ZLambda

Dynamic GitHub release gateway for Render Free. ZLambda downloads a GitHub release (binary asset or source archive), runs it as a managed service on a local port, and exposes it under a route like `/app1` through a single public Caddy listener. Services are managed via a cookie-authenticated admin REST API, a black-and-white admin console, or a remote MCP server with a self-contained OAuth 2.1 authorization server.

User accounts and login sessions live in a **Google Sheet** (`ZLambda Auth DB`: `Users` and `Sessions` tabs) accessed via a Google service account; service definitions (routes) live in a private **GitHub Gist** (or local JSON file for development). Passwords are hashed with scrypt and sessions use `HttpOnly` cookies.

Zero npm dependencies: Node.js >= 20 built-ins plus vendored `caddy` and `eget` binaries built by `scripts/build.sh`.

## What it does

- **User accounts + sessions** — stored in Google Sheet tabs `Users` (`id, email, password_hash, created_at, updated_at`) and `Sessions` (`token_hash, user_id, email, expires_at, created_at, updated_at`); missing tabs and headers are created automatically. Passwords hashed with scrypt (`N=16384, r=8, p=1`, 64-byte key, 16-byte random salt); login sets a `zsession` cookie (`HttpOnly`, `SameSite=Lax`, `Secure` on https, `Max-Age` from `SESSION_TTL_MS`). No shared admin password/secret is configured anywhere.
- **Bootstrap user** — on boot, if `BOOTSTRAP_EMAIL` and `BOOTSTRAP_PASSWORD` are set, ZLambda inserts that user into the `Users` tab when the email does not exist yet. Existing users are never overwritten.
- **Deploy from GitHub releases** — `eget` downloads the matching asset (substring match, e.g. `linux-amd64`) or `source` archive into a staging directory.
- **Process supervision** — each service gets a free port from `PORT_START..PORT_END`, a restricted environment, health check, crash auto-restart with exponential backoff, and process-group shutdown.
- **Routing** — Caddy listens on `PORT` (public) and proxies `/<route>` to the service on `127.0.0.1:<port>` with `X-Forwarded-Prefix`; control plane stays on `127.0.0.1:CONTROL_PORT`.
- **State persistence** — service definitions (including their `env`) are stored in a private GitHub Gist (Render) or a local atomic JSON file (local dev), then rehydrated on boot. Google Sheets stores users and sessions only; the local `STATE_BACKEND=file` auth backend stores them in `AUTH_FILE` (default `${STATE_DIR}/auth.json`).
- **Admin console + API** — dark monochrome UI at `/` with Dashboard and Manage Services screens, backed by `/_admin/*` (cookie session required).
- **Remote MCP + OAuth** — `POST /mcp` exposes Streamable HTTP (JSON response mode) MCP tools; OAuth 2.1 Dynamic Client Registration, Authorization Code + PKCE S256, rotating refresh tokens, and a consent page where the resource owner signs in with their ZLambda account email/password (or approves from an existing session). OAuth tokens carry the user's email in `sub`.

## Architecture

```
                  Render (public HTTPS via $PORT)          Google Sheets API
                              |                           +------------------+
                          +-------+                       | Users            |
                          | Caddy |  listener :PORT       | Sessions         |
                          +---+---+                       +--------+---------+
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

Components: `src/index.js` (boot/shutdown, auth init + bootstrap user), `src/auth.js` (scrypt hashing, `GoogleSheetsClient`, `GoogleSheetsUserStore`, `JsonUserStore`/`FileAuthBackend`, `MemoryUserStore`, `AuthService`), `src/control-server.js` (auth routes, admin API, OAuth/MCP routes, static UI), `src/oauth.js` (OAuth 2.1 AS + consent HTML), `src/mcp.js` (MCP tools), `src/service-manager.js` (deploy/remove/rehydrate, ports, jobs, metrics), `src/process-supervisor.js`, `src/caddy.js`, `src/downloader.js`, `src/health.js`, `src/metrics.js`, `src/validate.js`, `src/config.js`, `src/state/{file-store,gist-store}.js`, `public/` (console UI), `scripts/add-user.js`, `scripts/build.sh`.

## Render Free constraints and how ZLambda respects them

- **Ephemeral web filesystem** — nothing durable is kept on the web instance's disk (so a local SQLite or JSON file would be lost on restart/redeploy). Service definitions are persisted to a private GitHub Gist via `GITHUB_TOKEN`; users and sessions are persisted in a Google Sheet via a service account. Services are re-downloaded from GitHub on cold start.
- **Sleep / spin-down / restarts** — on boot ZLambda ensures the Google Sheet tabs/headers exist, seeds the optional bootstrap user, and rehydrates saved services sequentially. On shutdown (`SIGTERM`/`SIGINT`) it stops the control server, all services, and Caddy in order. If Caddy crashes unexpectedly after boot, the process exits non-zero so Render restarts it. Users and sessions survive restarts because they live outside the instance.
- **Single public port** — Caddy owns `$PORT`; the control plane binds `127.0.0.1:CONTROL_PORT`, the Caddy admin API binds `127.0.0.1:CADDY_ADMIN_PORT`, and services bind `127.0.0.1:PORT_START..PORT_END`. Nothing else listens publicly.
- **512 MB RAM shared** — small Node control plane, static Caddy, no database driver or heavy dependencies; `MAX_SERVICES` defaults to 8 and is enforced.
- **No root, no system packages, no npm packages** — `scripts/build.sh` downloads static `caddy` and `eget` binaries into `bin/` during the build; the app uses Node.js >= 20 built-ins only.

## Quick deploy to Render (Blueprint)

1. Push this repository to GitHub.
2. Create the auth spreadsheet in Google Drive (recommended folder structure: `My Drive > Databases > Zlambda`, sheet title `ZLambda Auth DB`). Tabs `Users` and `Sessions` are created automatically with headers if missing, so a blank sheet works. Share the sheet with your Google service account email as **Editor** (e.g. `your-service-account@your-project.iam.gserviceaccount.com`). Keep the sheet private (do not enable public link sharing).
3. In Render, **New → Blueprint** and select the repo. `render.yaml` defines a single free `web` service `zlambda` with build `bash scripts/build.sh` and start `node src/index.js` (no Render database resource). `OAUTH_SECRET` and `PORT=10000`, `STATE_BACKEND=gist`, `MAX_SERVICES=8` are set by the Blueprint. Set the remaining variables manually:

| Variable | Required | Notes |
| --- | --- | --- |
| `GOOGLE_SHEET_ID` | Yes | Spreadsheet ID from the Google Sheet URL (`https://docs.google.com/spreadsheets/d/<GOOGLE_SHEET_ID>/edit`). Set manually (`sync: false`). |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | Yes | Service account key JSON (raw JSON string, or base64-encoded JSON) with `client_email` and `private_key`; the sheet must be shared with `client_email` as Editor. Keep secret, set manually (`sync: false`). |
| `OAUTH_SECRET` | Yes (auto via Blueprint) | HMAC signing key for OAuth codes, access/refresh tokens and client ids. At least 16 characters; `generateValue: true`. |
| `GITHUB_TOKEN` | Yes for gist backend | Classic personal access token with `gist` + `repo` scopes (or `public_repo` if all source repos are public; `gist` is always required). Set manually (`sync: false`). |
| `GIST_ID` | Recommended | Id of the private Gist used for service route state (`zlambda-state.json`). If omitted, ZLambda discovers an existing gist named `zlambda-state` with `zlambda-state.json` or creates one and logs its id. |
| `BOOTSTRAP_EMAIL` | Optional (recommended for first boot) | Email of the initial account. Must be set together with `BOOTSTRAP_PASSWORD`. Set manually (`sync: false`); use a real address you control. |
| `BOOTSTRAP_PASSWORD` | Optional (recommended for first boot) | Password for the initial account, 8–256 characters. Must be set together with `BOOTSTRAP_EMAIL`. Set manually (`sync: false`). |
| `STATE_BACKEND` | No | `gist` (default) or `file`. Blueprint sets `gist`; with `gist`, the Google Sheets env vars are required. |
| `PUBLIC_URL` | No | Defaults to `RENDER_EXTERNAL_URL` (e.g. `https://zlambda.onrender.com`), then `http://127.0.0.1:${PORT}`. No trailing slash. Drives OAuth issuer/redirect metadata and same-origin checks. |
| `MAX_SERVICES` | No | Default `8`; Blueprint sets `8`. |

4. Deploy. Open `https://<your-service>.onrender.com/` and log in with the bootstrap email/password you configured.
5. MCP endpoint: `https://<your-service>.onrender.com/mcp`.

### Users, bootstrap and password management

- On every boot, if both `BOOTSTRAP_EMAIL` and `BOOTSTRAP_PASSWORD` are set:
  - If no user with that normalized (trimmed, lowercased) email exists in the `Users` tab, ZLambda creates it with a scrypt hash and logs `[auth] Seeded user <email>` / `[auth] Seeded bootstrap user <email>`.
  - If the user already exists, its password is **never overwritten**; ZLambda logs `[auth] Bootstrap user already exists`.
- After the first successful boot you may remove `BOOTSTRAP_EMAIL` and `BOOTSTRAP_PASSWORD` from Render (or leave them; they are a no-op once the user exists). Changing `BOOTSTRAP_PASSWORD` later does **not** change the stored password.
- The Google Sheet has two tabs (missing tabs/headers are auto-created on boot or by `npm run user:add`):
  - `Users`: `id`, `email`, `password_hash`, `created_at`, `updated_at` (emails stored trimmed/lowercased; ids are incrementing decimal strings).
  - `Sessions`: `token_hash`, `user_id`, `email`, `expires_at`, `created_at`, `updated_at` (`expires_at` is epoch milliseconds; `token_hash` is `sha256(raw_token)` hex).
- Add another user (existing emails are left unchanged):
  ```bash
  # Google Sheets backend (production): put the service account JSON value in the env var
  GOOGLE_SHEET_ID='<spreadsheet-id>' \
  GOOGLE_SERVICE_ACCOUNT_JSON='<service-account-json-or-base64>' \
  npm run user:add -- admin@example.com 'change-me-now'

  # Local file backend (default AUTH_FILE: ${STATE_DIR:-/tmp/zlambda}/auth.json)
  AUTH_FILE=/tmp/zlambda/auth.json npm run user:add -- admin@example.com 'change-me-now'
  ```
- To rotate a password: update the `password_hash` cell in `Users` with a new scrypt hash, or delete the user row (and that user's rows in `Sessions`) and re-add the user via `npm run user:add` or the bootstrap env vars. Deleting session rows immediately invalidates those cookie sessions.
- `token_hash` stores only the SHA-256 of the raw session token; the raw token exists only in the browser's `zsession` cookie.
- Emails are trimmed and lowercased; validation is a simple `local@domain.tld` check (max 254 chars). Passwords must be 8–256 characters.

### GitHub token and Gist setup

- Create a **classic** PAT at GitHub → Settings → Developer settings → Personal access tokens → Tokens (classic) with scopes `gist` and `repo` (or `gist` + `public_repo`). Fine-grained tokens are not supported by the Gist API.
- **State auto-discovery**: when `GIST_ID` is empty, ZLambda pages through your gists looking for `description === "zlambda-state"` with a `zlambda-state.json` file whose content is valid state, and uses it. Otherwise it creates a new private gist with that description/filename and logs `Created private state gist <id>; set GIST_ID=<id> to reuse it across restarts`. Set `GIST_ID` in Render to pin it.
- The gist stores service definitions including `env` values in plain text. Treat the gist and token as secrets. The Google Sheet stores only user accounts and sessions (no service state).

## Authentication endpoints (cookie sessions)

All responses are JSON with `Content-Type: application/json; charset=utf-8` and `Cache-Control: no-store`. Cookie: `zsession=<raw token>; Path=/; HttpOnly; SameSite=Lax; Max-Age=<seconds>` plus `; Secure` when `PUBLIC_URL` starts with `https://`.

| Method & path | Body / auth | Response |
| --- | --- | --- |
| `POST /auth/login` | JSON `{"email":"...","password":"..."}` (max 16 KB) + same-origin `Origin` (or `Referer`/`Sec-Fetch-Site`) | `200 {"ok":true,"user":{"id":"<id>","email":"<email>"}}` + `Set-Cookie: zsession=...`; `401 {"error":"invalid_credentials"}` on any bad email/password; `429 {"error":"too_many_attempts","error_description":"..."}` after 10 failed attempts in 5 minutes for the same IP+email bucket or the same email globally, or when login scrypt capacity is saturated |
| `POST /auth/logout` | Cookie (optional) | Deletes the session if present, clears cookie (`Max-Age=0`), `200 {"ok":true}` |
| `GET /auth/me` | Cookie | `200 {"user":{"id":"<id>","email":"<email>"}}` or `401 {"error":"unauthorized"}` |

- **Rate limiting**: 10 failed login attempts per 5 minutes per `ip|normalized-email` bucket **and** per normalized email (`email|*`) bucket (in-memory). A successful login clears both buckets; malformed emails are bucketed under their trimmed, lowercased string. `ip` comes from the first `X-Forwarded-For` entry, falling back to the socket address; Caddy's default `reverse_proxy` replaces any inbound `X-Forwarded-For` with the immediate peer IP, so clients cannot spoof the value Node sees, and the per-email bucket caps brute force even when IP attribution is coarse. Login-path scrypt work is concurrency-limited (`maxScryptConcurrent=2`, queue `maxScryptQueue=20`); excess concurrent logins get `429 {"error":"too_many_attempts"}` without starting a scrypt computation.
- **Same-origin / CSRF protection (fail closed)**: state-changing cookie/browser endpoints (`POST /auth/login`, `POST /auth/logout`, non-GET/HEAD `/_admin/*`, `POST /oauth/authorize`) require same-origin evidence and otherwise reject with `403 {"error":"cross_origin_request"}`. If `Origin` is present it must exactly match the `PUBLIC_URL` origin. Otherwise `Sec-Fetch-Site` (if present) must be `same-origin` or `none`, and `Referer` (if present) must match the `PUBLIC_URL` origin. A request with **none** of `Origin`, `Referer`, or `Sec-Fetch-Site` is denied. Browsers send these headers automatically; non-browser clients (curl, scripts) must send `-H "Origin: $ZLAMBDA"` (or a matching `Referer`/`Sec-Fetch-Site: same-origin`). OAuth token/register/metadata and MCP endpoints are machine-to-machine and keep their existing behavior (CORS on public MCP/OAuth endpoints).
- **Error semantics**: login never reveals whether the email or the password was wrong (`401 invalid_credentials`); validation errors on registration/seed are `400`; auth-storage/Google API failures map to generic `500` without leaking credentials.

## Admin REST API

All `/_admin/*` requests require a valid `zsession` cookie (checked in Node on every request). Errors are JSON `{"error":"message"}` with `Cache-Control: no-store`. Non-GET/HEAD requests also require the same-origin check described above.

| Method & path | Description |
| --- | --- |
| `GET /_admin/health` | `{"ok":true}` |
| `GET /_admin/routes` | `{"routes":[descriptor, ...]}` |
| `GET /_admin/metrics` | Totals, control-plane RSS/heap, uptime, per-service memory/CPU/restarts |
| `POST /_admin/deploy` | Synchronous deploy/replace: validates, downloads, starts, health-checks, persists. Returns `{"route": descriptor}` |
| `DELETE /_admin/routes/<slug>` | Remove service, stop process, delete files, update Caddy and state. `<slug>` is the route without its leading `/` (URL-encoded; `%2Fslug` is also accepted). Returns `{"deleted":true,"route":"/<slug>"}` |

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

Validation rules for deploy: `route` matches `^/[a-z0-9][a-z0-9._-]{0,62}$` and is not reserved (`/_admin`, `/ui`, `/mcp`, `/oauth`, `/.well-known`); `repo` is `owner/name`; `tag` defaults to `latest`; `asset` defaults to `source`; `startCmd` is a non-empty shell command; `env` is an object of string values (max 64 entries, keys `[A-Za-z_][A-Za-z0-9_]*`, values max 4096 chars; `PORT`, `HOST`, `HOSTNAME`, `BIND_HOST` are reserved).

## Admin Console UI

- Served at `/` (static files from `public/`; `/ui/*`). All data comes from `/auth/*` and `/_admin/*`. The console signs in with email + password via `POST /auth/login` (session cookie is `HttpOnly`, so JavaScript never handles the session token) and logs out via `POST /auth/logout`.
- **Dashboard** — running/total services, service CPU, service memory, control-plane RSS, total restarts, uptime; live service table (route, repo:tag, status, port, pid, CPU, memory, uptime, restarts), polling every 5s with manual refresh.
- **Manage Services** — deploy/replace form (route, repo, tag, asset, startCmd, env lines), edit (populates form), delete with two-step confirmation, status line for operation results.
- **Strict monochrome**: only pure `#000` / `#fff` (CSS custom properties `--b`, `--w`); no grays, opacity, shadows or gradients. CSP `default-src 'self'; style-src 'self'; script-src 'self'; ... frame-ancestors 'none'` on HTML; no inline scripts/styles.

## MCP + OAuth

ZLambda exposes a remote MCP server at:

```
https://<your-service>.onrender.com/mcp
```

It is stateless Streamable HTTP with JSON responses (no SSE stream): send `POST /mcp` with `Authorization: Bearer <access_token>`, `Content-Type: application/json`, `Accept: application/json, text/event-stream`. JSON-RPC batches are supported (processed sequentially). Notifications (`notifications/initialized`, etc.) return `202` with an empty body.

### Discovery endpoints

| Endpoint | Purpose |
| --- | --- |
| `GET /.well-known/oauth-protected-resource` (also `/mcp` suffix) | Resource metadata: `resource` = `${PUBLIC_URL}/mcp`, `authorization_servers` = `[PUBLIC_URL]`, `scopes_supported: ["mcp:deploy"]`, `bearer_methods_supported: ["header"]` |
| `GET /.well-known/oauth-authorization-server` (also `/mcp` suffix) | AS metadata: issuer, `authorization_endpoint`, `token_endpoint`, `registration_endpoint` (DCR), `S256` PKCE, grants `authorization_code` + `refresh_token` |
| `POST /oauth/register` | Dynamic Client Registration (RFC 7591) |
| `GET/POST /oauth/authorize` | Consent page + decision |
| `POST /oauth/token` | Authorization Code + PKCE and Refresh Token grants |

Public OAuth/MCP endpoints send permissive CORS (`Access-Control-Allow-Origin: *`, exposed `WWW-Authenticate`, `MCP-Protocol-Version`) and answer preflight `OPTIONS` with `204`; admin UI/API and `/auth/*` endpoints do not send CORS headers. `401`/`403` on `/mcp` include `WWW-Authenticate: Bearer ... resource_metadata="<PUBLIC_URL>/.well-known/oauth-protected-resource"`.

### OAuth flow summary

1. Client discovers metadata from `/.well-known/oauth-protected-resource` (or from the `WWW-Authenticate` hint on a `401` from `/mcp`).
2. Client registers via `POST /oauth/register` with `redirect_uris` (1–10 https URLs, or http for `localhost`/`127.0.0.1`/`[::1]`, no fragments/credentials) and optional `client_name`, `token_endpoint_auth_method` (`none` default, or `client_secret_post`). Response contains a signed `client_id` (and one-time `client_secret` for confidential clients; only its SHA-256 hash is embedded in `client_id`). Registration is rate-limited to 20/min per IP.
3. Client generates PKCE `code_verifier` and `code_challenge = base64url(sha256(verifier))`, then opens `/oauth/authorize?response_type=code&client_id=...&redirect_uri=...&code_challenge=...&code_challenge_method=S256&scope=mcp:deploy&resource=<PUBLIC_URL>/mcp&state=...`.
4. Browser shows the ZLambda consent page listing the client name, exact redirect URI, scope and resource, with a warning that approving allows the client to deploy/delete services via MCP.
   - **Not signed in**: the page asks for the ZLambda account `EMAIL` and `PASSWORD` (no shared secret). Submitting `AUTHORIZE` with valid credentials logs the user in (sets a `zsession` cookie on the redirect response) and issues the authorization code; wrong credentials re-render the page with `401 ACCESS DENIED — INVALID EMAIL OR PASSWORD`. `DENY` works without signing in.
   - **Already signed in** (valid `zsession` cookie): the page shows `SIGNED IN AS <email>` and only the `AUTHORIZE` / `DENY` buttons (no password fields).
   - Same-origin check applies to `POST /oauth/authorize` (cross-origin form posts get `403 cross_origin_request`). Browsers send `Origin` automatically on the form POST; non-browser clients must send `-H "Origin: <PUBLIC_URL>"` (or matching `Referer`/`Sec-Fetch-Site: same-origin`).
5. Redirect to the exact registered `redirect_uri` with `code`, `state`, `iss` (or `error`, `error_description`, `state`, `iss` on failure/denial).
6. `POST /oauth/token` (form-urlencoded): `grant_type=authorization_code`, `code`, `redirect_uri`, `client_id`, `code_verifier` (plus `client_secret` for confidential clients). Returns `{access_token, token_type:"Bearer", expires_in:3600, refresh_token, scope:"mcp:deploy"}` with `Cache-Control: no-store`, `Pragma: no-cache`.
7. Refresh: `grant_type=refresh_token&refresh_token=...&client_id=...` rotates both tokens (old refresh token is consumed and cannot be reused; scope can only narrow, never broaden; the user `sub` is preserved).

Token lifetimes: auth code 300s, access token 3600s, refresh token 30 days. Token format: `base64url(JSON).base64url(HMAC-SHA256)`. Client ids and tokens are signed with `OAUTH_SECRET`. The `sub` claim is the signed-in user's email on authorization codes, access tokens and refresh tokens.

### Client setup (generic)

- In any MCP client that supports remote Streamable HTTP servers, add a server with URL `https://<your-service>.onrender.com/mcp`.
- On first connect the client should discover OAuth metadata, register itself (DCR) or accept a pre-registered client, then open the authorization URL in a browser. Sign in on the ZLambda consent page with a ZLambda account email/password (or approve directly if already signed in to the console).
- Clients that support OAuth should use PKCE S256; clients with pre-configured credentials can use `client_secret_post`.
- Tools appear after `initialize` → `notifications/initialized` → `tools/list`.

### Async deploy workflow

`deploy_service` validates input synchronously (invalid definitions return a tool error immediately) and queues the deployment on the manager's serial queue, returning a job immediately. Poll `get_deployment` with the returned `jobId` until `status` is `succeeded` or `failed`:

```
tools/call deploy_service {route:"/app2", repo:"owner/two", startCmd:"node server.mjs", env:{APP_VERSION:"v2"}}
  -> {jobId:"...", route:"/app2", status:"queued", ...}
tools/call get_deployment {jobId:"..."}
  -> {jobId:"...", status:"queued"|"running"|"succeeded"|"failed", service:<descriptor>|null, error:...}
```

Jobs are kept in memory (max 50; finished jobs pruned after 1 hour). Deployment jobs and admin deploy/remove operations share one serialized queue.

### MCP tools

| Tool | Arguments | Returns |
| --- | --- | --- |
| `deploy_service` | `route` (required), `repo` (required), `startCmd` (required), `tag` (default `latest`), `asset` (default `source`), `env` (object of strings) | Job snapshot `{jobId, route, status:"queued", createdAt, startedAt, finishedAt, service, error}` |
| `get_deployment` | `jobId` (required) | Job snapshot; status `queued`/`running`/`succeeded`/`failed`; `service` descriptor when succeeded, `error`/`statusCode` when failed |
| `list_services` | none | `{routes:[descriptor, ...]}` |
| `delete_service` | `route` (required, e.g. `/app1`) | `{deleted:true, route:"/app1"}` |
| `get_dashboard_metrics` | none | Same metrics object as `GET /_admin/metrics` |

MCP protocol versions supported: `2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05` (fallback `2025-06-18`). Tool failures return a normal result with `isError: true` and text `Error: <safe message>` (internal errors show `Error: Internal server error`); unknown tools/methods are JSON-RPC errors (`-32602` / `-32601`), malformed JSON is `-32700`, invalid requests `-32600`.

## Deploy pipeline, ordering and rollback

1. Validate the definition; reject non-object input and reserved/invalid routes.
2. Enforce `MAX_SERVICES` for new routes (replacement does not count twice) and allocate a free port from `PORT_START..PORT_END`.
3. Download with `eget` into a fresh immutable release directory `SERVICES_DIR/<slug>/releases/<uuid>` (asset substring or `--source`); source archives with a single top-level directory are flattened. The release directory is never renamed while the process runs, so apps that cache `cwd` keep working.
4. Start the candidate process from that release directory on the new port (detached process group, `shell: true`, restricted env). The health check polls `GET /` on `127.0.0.1:<port>` until any status `< 500`; it fails fast if the process exits, times out with `504`, or fails with `502`.
5. Update Caddy atomically: `upsertServiceRoute` PATCHes the route array with the route `@id` `zlambda-svc-<slug>` (`/<slug>` and `/<slug>/*`, strip prefix, `X-Forwarded-Prefix: /<slug>`, reverse proxy to the new port). The old process keeps serving on its old port until commit.
6. Persist state (`file`: write temp + atomic rename; `gist`: PATCH).
7. Commit: promote the candidate (enable auto-restart), stop the old process and release its old port, remove the previous release directory asynchronously.

**Failure/rollback**: before commit, a failure restores the previous Caddy route (upserting the old route config, or removing the new route for a brand-new service), stops the candidate, removes only the candidate's release directory (and the empty slug root for a brand-new service), releases the new port, and best-effort re-saves the previous state. The old service remains running and routed on its old port/release directory. If state persistence fails, the deployment is rolled back (old route restored). Replacements allocate a new port while the old process is alive, so a replaced service usually moves to a different port.

**Delete**: removes Caddy route, stops process group, releases port, deletes `SERVICES_DIR/<slug>`, then saves state.

**Auto-restart**: promoted processes restart on unexpected exit with exponential backoff (`RESTART_BASE_DELAY_MS` doubling to `RESTART_MAX_DELAY_MS`); restart count is shown in routes/metrics and resets after 30s of stability.

## Security model and limitations

- **Account auth**: every `/_admin/*` request is authenticated in Node from the `zsession` cookie by looking up `sha256(token)` in the `Sessions` tab (resolving the user and checking `expires_at`). No shared admin password exists in env or Caddy config. Cookies are `HttpOnly`, `SameSite=Lax`, `Path=/`, and `Secure` when `PUBLIC_URL` is https. Logout deletes the session row and expires the cookie.
- **Password storage**: scrypt (async, N=16384, r=8, p=1, 64-byte key, 16-byte random salt) encoded as `scrypt$16384$8$1$<salt-b64url>$<hash-b64url>`; verification uses timing-safe comparison and parses parameters from the stored hash. Login performs a dummy scrypt verification for unknown emails to reduce timing differences and always returns the same `invalid_credentials` error.
- **CSRF / same-origin (fail closed)**: cookie-authenticated mutations (`/_admin/*` non-GET/HEAD, `/auth/login`, `/auth/logout`, `/oauth/authorize` POST) require same-origin evidence: an exact same-origin `Origin`, or (when `Origin` is absent) a matching `Referer` and/or `Sec-Fetch-Site: same-origin`/`none`. Requests with none of those headers, or with cross-origin values, receive `403 cross_origin_request`. Non-browser clients (curl, scripts) must explicitly send `-H "Origin: $ZLAMBDA"` (or a matching `Referer`/`Sec-Fetch-Site`).
- **Self-contained OAuth AS**: ZLambda is its own OAuth 2.1 authorization server using HMAC-SHA256 signed tokens; no external IdP or database for OAuth state. Consent requires signing in to a real ZLambda user account (or an existing session). Redirect URIs must exactly match a registered URI; invalid `client_id`/`redirect_uri` render an HTML error and never redirect. PKCE `S256` is mandatory; state is echoed; `iss` is included.
- **OAuth replay protection is in-memory**: consumed auth-code and refresh-token `jti`s live in a bounded in-memory map. A process restart loses that map, so a still-unexpired code/refresh token captured before restart could be replayed once after restart. Access tokens are stateless and not tracked.
- **Revocation**: rotate `OAUTH_SECRET` to immediately invalidate all issued OAuth access/refresh tokens, authorization codes and registered `client_id`s. Sessions are independent: delete the user's rows in `Sessions` (or call `POST /auth/logout`) to revoke cookie sessions. Removing a user from `Users` (and their `Sessions` rows) prevents future logins and invalidates cookie sessions, but already-issued stateless OAuth tokens remain valid until expiry (access 1h, refresh up to 30d) unless `OAUTH_SECRET` is rotated.
- **Token lifetimes**: access tokens 1 hour; refresh tokens 30 days, rotating single-use; auth codes 5 minutes, single-use. Session lifetime defaults to 7 days (`SESSION_TTL_MS`) and is enforced in Node and by the stored `expires_at`; expired session rows are deleted lazily and pruned on init.
- **Service isolation**: services receive only allowlisted base env vars (`PATH`, `HOME`, `LANG`, `LC_ALL`, `TZ`, `TMPDIR`, `TMP`, `TEMP`, `LD_LIBRARY_PATH`, `SSL_CERT_FILE`, `SSL_CERT_DIR`) plus the deployer's `env`; `GOOGLE_SERVICE_ACCOUNT_JSON`, `GOOGLE_SHEET_ID`, `OAUTH_SECRET`, `BOOTSTRAP_PASSWORD`, `GITHUB_TOKEN` and other host env variables are never injected. `PORT`, `HOST`, `HOSTNAME`, `BIND_HOST` are forced to the allocated port and `127.0.0.1` (`HOST`/`HOSTNAME`/`BIND_HOST` cannot be overridden).
- **Shell trust boundary**: `startCmd` is executed with `shell: true` as the same OS user as ZLambda. Anyone who can sign in (or approve an MCP client) has effective service code-execution control. Only authorize MCP clients you trust; the consent page warns about this.
- **Transport/headers**: HTML responses carry a strict CSP (`default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`) and `X-Frame-Options: DENY`; all responses include `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`; API/OAuth/auth responses use `Cache-Control: no-store` (metadata `public, max-age=300`). Request logs record method, pathname (no query string), and status — never `Authorization`, `Cookie` headers, passwords, or tokens.
- **CORS**: only `/mcp`, `/oauth/*`, and `/.well-known/*` send CORS headers.

### Caveats and limits

- **512 MB RAM is shared** by Caddy, the Node control plane, and all service processes. `MAX_SERVICES` defaults to 8; deploy fewer/smaller services if memory is tight. The default port range `3001..3999` limits concurrent services to `min(MAX_SERVICES, PORT_END - PORT_START + 1)`.
- **Google Sheets auth store**: `Users` and `Sessions` live in one private Google Sheet (`ZLambda Auth DB`). Share it only with the service account (Editor); anyone with edit access could alter password hashes or sessions. Every auth mutation writes to the sheet via the Google Sheets API: login appends a session row, logout/expiry deletes a row, `user:add`/bootstrap appends a user row, and expired-session pruning performs batch deletes. That is fine for small admin teams, but Google Sheets API quotas (per-minute write limits) make it unsuitable for high login/session throughput. Missing tabs/headers are created automatically; existing rows are read with `UNFORMATTED_VALUE`. If the spreadsheet is deleted/unshared or the service account key is invalid, logins/session checks fail (boot also fails during auth init); restoring access fixes it without re-seeding because users/sessions live in the sheet. The service account JSON is sent only to Google OAuth/Sheets endpoints and is never logged or injected into services.
- **Cold-start rehydration is sequential**: services are restored one at a time, each downloading its release and waiting for health. Boot time grows with service count and download size (`DOWNLOAD_TIMEOUT_MS` default 180s, `HEALTH_TIMEOUT_MS` default 30s per service).
- **eget asset selection**: `asset` is passed as `--asset=<value>` (a substring/filename pattern matched by eget, with `--file=* --all --quiet`); `source` uses `--source` for the repository archive. Source archives with one top-level directory are flattened into the release directory.
- **Health check**: any HTTP response with status `< 500` at `GET /` counts as healthy (including 404). Services must bind `127.0.0.1:$PORT` (or `process.env.HOST`).
- **Logs**: service stdout/stderr are prefixed with `[svc:<slug>]` and written to the process log; the last 12 lines per service are kept in memory for health-failure diagnostics. There is no persistent log storage.
- **Single-instance assumption**: the gist state store does an unconditional GET/PATCH with no ETag/locking, and the Google Sheets auth store updates rows without spreadsheet-level locking. Run only one ZLambda instance per `GIST_ID` / auth sheet; concurrent instances could overwrite route state or duplicate user/session rows.
- **State contents**: service `env` values are stored in the state file/gist in plain text (needed to restart services). The file backend writes mode `0600`; the gist must remain private. User password hashes and session token hashes are stored in the Google Sheet (or local `AUTH_FILE`), never in service state files.
- **Render Free spin-down**: the public URL sleeps when idle; the first request after sleep waits for cold start and rehydration. Caddy terminates HTTP only; Render terminates TLS and forwards to `$PORT`. Set `PUBLIC_URL` (or rely on `RENDER_EXTERNAL_URL`) to the `https://` URL so OAuth issuer/metadata, same-origin checks, and `Secure` cookies use the public origin.
- **Admin deploy is synchronous**: `POST /_admin/deploy` holds the HTTP request open while downloading, starting, and health-checking. MCP `deploy_service` is asynchronous by design.

## Local development

Requirements: Node.js >= 20, bash/curl/tar (only needed to fetch Caddy/eget binaries). No npm dependencies and no database server are required.

```bash
# 1. Download vendored caddy + eget into ./bin
npm run build

# 2. Create an env file (file backend keeps service state and auth locally)
cat > .env <<'EOF'
PORT=10000
CONTROL_PORT=9000
CADDY_ADMIN_PORT=2019
OAUTH_SECRET=local-oauth-secret-0123456789
PUBLIC_URL=http://127.0.0.1:10000
STATE_BACKEND=file
STATE_DIR=/tmp/zlambda
SERVICES_DIR=/tmp/services
AUTH_FILE=/tmp/zlambda/auth.json
BOOTSTRAP_EMAIL=admin@example.com
BOOTSTRAP_PASSWORD=change-me-now
EOF

# 3. Start (Node 20+ --env-file; otherwise export vars from .env)
node --env-file=.env src/index.js

# Open http://127.0.0.1:10000 and log in with the bootstrap email/password
# MCP endpoint: http://127.0.0.1:10000/mcp
# curl POST/DELETE locally: add -H "Origin: http://127.0.0.1:10000"

# Add another user later (local JSON file auth backend)
AUTH_FILE=/tmp/zlambda/auth.json npm run user:add -- someone@example.com 'another-password-123'

# Run all tests (unit + auth + Google Sheets client + MCP + OAuth + gist + real-Caddy e2e)
npm test

# Syntax check
node --check src/index.js
```

For local Google Sheets auth set `GOOGLE_SHEET_ID=...` and `GOOGLE_SERVICE_ACCOUNT_JSON=...` (points the auth store at the sheet). For gist route state set `STATE_BACKEND=gist`, `GITHUB_TOKEN=...`, and optionally `GIST_ID=...`; with `STATE_BACKEND=gist` the Google Sheets env vars are required. Tests use the in-memory user store, temporary local auth files, and fake Google Sheets/API transports; no Google credentials or network access are required for `npm test`. If `bin/caddy` is absent, the e2e test is skipped automatically; the rest still runs. `node --test test/auth.test.js` etc. run individual suites.

## Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `10000` | Public Caddy listener port (Render sets this). |
| `CONTROL_PORT` | `9000` | Node control server port on `127.0.0.1` (never public). |
| `CADDY_ADMIN_PORT` | `2019` | Caddy admin API port on `127.0.0.1`. |
| `GOOGLE_SHEET_ID` | empty | Google Sheets spreadsheet ID for the auth database (`ZLambda Auth DB`). Required together with `GOOGLE_SERVICE_ACCOUNT_JSON`; also required when `STATE_BACKEND=gist`. |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | empty | Google service account key JSON (raw or base64 JSON) with `client_email`/`private_key`. Required together with `GOOGLE_SHEET_ID`; share the sheet with `client_email` as Editor. |
| `GOOGLE_SHEET_USERS_TAB` | `Users` | Tab name for users. |
| `GOOGLE_SHEET_SESSIONS_TAB` | `Sessions` | Tab name for sessions. |
| `OAUTH_SECRET` | — (required) | OAuth HMAC signing key, at least 16 characters (`generateValue: true` in Blueprint). |
| `BOOTSTRAP_EMAIL` | empty | Initial user email; must be set together with `BOOTSTRAP_PASSWORD`. Inserted only if the email does not exist. |
| `BOOTSTRAP_PASSWORD` | empty | Initial user password, 8–256 characters; must be set together with `BOOTSTRAP_EMAIL`. Never overwrites an existing user. |
| `SESSION_TTL_MS` | `604800000` (7 days) | Session cookie and `Sessions.expires_at` lifetime in milliseconds. Cookie name is `zsession`. |
| `PUBLIC_URL` | `RENDER_EXTERNAL_URL` or `http://127.0.0.1:${PORT}` | Public origin (no trailing slash) used for OAuth issuer/resource metadata, same-origin checks, and `Secure` cookies. |
| `GITHUB_TOKEN` | empty | Classic PAT with `gist` + `repo`/`public_repo`; required when `STATE_BACKEND=gist`. Also passed to `eget` for private repos. |
| `GIST_ID` | empty | State gist id; auto-discovered/created when empty. |
| `GIST_FILENAME` | `zlambda-state.json` | File name inside the gist. |
| `STATE_BACKEND` | `gist` | `gist` or `file`. |
| `STATE_DIR` | `/tmp/zlambda` | Directory for Caddy runtime files and default state/auth files. |
| `STATE_FILE` | `${STATE_DIR}/state.json` | File route-state path (file backend). |
| `AUTH_FILE` | `${STATE_DIR}/auth.json` | Local JSON auth database path (used when Google Sheets env vars are not set; local dev). |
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
