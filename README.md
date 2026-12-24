# ZLambda

Dynamic GitHub release gateway for Render Free. ZLambda downloads a GitHub release (binary asset or source archive), runs it as a managed service on a local port, and exposes it under a route like `/app1` through a single public Caddy listener. Services can be managed via an admin REST API, a black-and-white admin console, or a remote MCP server with a self-contained OAuth 2.1 authorization server.

Zero npm dependencies: Node.js >= 20 built-ins plus vendored `caddy` and `eget` binaries built by `scripts/build.sh`.

## What it does

- **Deploy from GitHub releases** — `eget` downloads the matching asset (substring match, e.g. `linux-amd64`) or `source` archive into a per-release directory under `SERVICES_DIR/<slug>/releases/<uuid>`.
- **Process supervision** — each service gets a free port from `PORT_START..PORT_END`, a restricted environment, health check, crash auto-restart with exponential backoff, and process-group shutdown.
- **Routing** — Caddy listens on `PORT` (public) and proxies `/<route>` to the service on `127.0.0.1:<port>` with `X-Forwarded-Prefix`; control plane stays on `127.0.0.1:CONTROL_PORT`.
- **State persistence** — service definitions are stored in a private GitHub Gist (Render) or a local atomic JSON file (local dev), then rehydrated on boot.
- **Admin console + API** — dark monochrome UI at `/` with Dashboard and Manage Services screens, backed by `/_admin/*`.
- **Remote MCP + OAuth** — `POST /mcp` exposes Streamable HTTP (JSON response mode) MCP tools; OAuth 2.1 Dynamic Client Registration, Authorization Code + PKCE S256, rotating refresh tokens, and an admin-secret consent page.

## Architecture

```
                        Render (public HTTPS via $PORT)
                                     |
                                 +-------+
                                 | Caddy |  public listener :PORT
                                 +---+---+
                     /_admin/*       |        /, /ui/*, /mcp, /oauth/*, /.well-known/*
        +---------------------------+---------------------------+
        |  exact Bearer guard       |                           |
        v                           v                           v
  +-------------+          +--------------------------------------------------+
  | Node control|          |  Control server (127.0.0.1:CONTROL_PORT)          |
  | server      |<---------|  /_admin/*  admin API + UI static files           |
  | (auth check)|          |  /oauth/*   authorize, token, register + consent  |
  +-------------+          |  /mcp       MCP tools (JSON-RPC, stateless)        |
        |                  +--------------------------------------------------+
        | ServiceManager                   ^                    |
        |                                  | rehydrate / persist|
        v                                  |                    v
  +----------------+            +---------------------+   +--------------------+
  | services/<slug>/ |--spawn--->| service processes   |   | file store /       |
  |   releases/<uuid>|           | 127.0.0.1:PORT_START|   | private Gist       |
  +----------------+            | ..PORT_END          |   +--------------------+
       ^                        +---------------------+
       | eget download
  GitHub Releases
```

Components: `src/index.js` (boot/shutdown), `src/control-server.js` (HTTP API, OAuth/MCP routes, static UI), `src/service-manager.js` (deploy/remove/rehydrate queue, ports, jobs, metrics), `src/process-supervisor.js` (child process groups + restart), `src/caddy.js` (Caddy config/admin client), `src/downloader.js` (eget), `src/health.js`, `src/metrics.js`, `src/validate.js`, `src/config.js`, `src/oauth.js`, `src/mcp.js`, `src/state/{file-store,gist-store}.js`, `public/` (console UI).

## Render Free constraints and how ZLambda respects them

- **Ephemeral filesystem** — nothing durable is kept on disk. Service definitions are persisted to a private GitHub Gist via `GITHUB_TOKEN` and restored on every boot. Services are re-downloaded from GitHub on cold start.
- **Sleep / spin-down / restarts** — on boot ZLambda rehydrates saved services sequentially; on shutdown (`SIGTERM`/`SIGINT`) it stops the control server, all services and Caddy in order. If Caddy crashes unexpectedly after boot, the process exits non-zero so Render restarts it.
- **Single public port** — Caddy owns `$PORT`; the control plane binds `127.0.0.1:CONTROL_PORT`, the Caddy admin API binds `127.0.0.1:CADDY_ADMIN_PORT`, and services bind `127.0.0.1:PORT_START..PORT_END`. Nothing else listens publicly.
- **512 MB RAM shared** — small Node control plane, static Caddy, no npm dependencies; `MAX_SERVICES` defaults to 8 and is enforced.
- **No root, no system packages** — `scripts/build.sh` downloads static `caddy` and `eget` binaries into `bin/` during the build.

## Quick deploy to Render (Blueprint)

1. Push this repository to GitHub.
2. In Render, **New → Blueprint** and select the repo (`render.yaml` defines a single free `web` service named `zlambda`, build `bash scripts/build.sh`, start `node src/index.js`).
3. Set these environment variables (Blueprint handles some automatically):

| Variable | Required | Notes |
| --- | --- | --- |
| `ADMIN_SECRET` | Yes | Auto-generated by Blueprint (`generateValue: true`). Must be at least 16 chars. Use hex/alphanumeric only (see Caddy secret caveat). Used for console login, API Bearer auth, and OAuth consent. |
| `GITHUB_TOKEN` | Yes for gist backend | Classic personal access token with `gist` + `repo` scopes (or `public_repo` if all source repos are public; `gist` is always required). Set manually in Render (`sync: false`). |
| `GIST_ID` | Recommended | Id of the private Gist used for state. If omitted, ZLambda discovers an existing gist named `zlambda-state` with `zlambda-state.json` or creates a new private one and logs its id. Set it to reuse the same gist reliably across restarts. |
| `OAUTH_SECRET` | Recommended | Auto-generated by Blueprint (`generateValue: true`). HMAC signing key for OAuth codes/tokens/client ids. If unset, derived deterministically from `ADMIN_SECRET`. |
| `STATE_BACKEND` | No | `gist` (default) or `file`. Blueprint sets `gist`. |
| `PUBLIC_URL` | No | Defaults to `RENDER_EXTERNAL_URL` (e.g. `https://zlambda.onrender.com`), then `http://127.0.0.1:${PORT}`. No trailing slash. Drives OAuth issuer/redirect metadata. |
| `MAX_SERVICES` | No | Default `8`; Blueprint sets `8`. |

4. Deploy. Open `https://<your-service>.onrender.com/` and login with `ADMIN_SECRET`.
5. MCP endpoint: `https://<your-service>.onrender.com/mcp`.

### GitHub token and Gist setup

- Create a **classic** PAT at GitHub → Settings → Developer settings → Personal access tokens → Tokens (classic) with scopes `gist` and `repo` (or `gist` + `public_repo`). Fine-grained tokens are not supported by the Gist API.
- **State auto-discovery**: when `GIST_ID` is empty, ZLambda pages through your gists looking for `description === "zlambda-state"` with a `zlambda-state.json` file whose content is valid state, and uses it. Otherwise it creates a new private gist with that description/filename and logs `Created private state gist <id>; set GIST_ID=<id> to reuse it across restarts`. Set `GIST_ID` in Render to pin it.
- The gist stores service definitions including `env` values in plain text. Treat the gist and token as secrets.

## Admin REST API

All `/_admin/*` requests require `Authorization: Bearer <ADMIN_SECRET>` (Caddy rejects mismatches first, then Node re-checks timing-safely). Errors are JSON `{"error":"message"}` with `Content-Type: application/json; charset=utf-8` and `Cache-Control: no-store`. Bodies are size-limited.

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
export ADMIN_SECRET=your-admin-secret

# health
curl -H "Authorization: Bearer $ADMIN_SECRET" "$ZLAMBDA/_admin/health"

# deploy / replace a service (blocks until healthy)
curl -X POST "$ZLAMBDA/_admin/deploy" \
  -H "Authorization: Bearer $ADMIN_SECRET" \
  -H "Content-Type: application/json" \
  -d '{
    "route": "/app1",
    "repo": "owner/repo",
    "tag": "latest",
    "asset": "linux-amd64",
    "startCmd": "node server.mjs",
    "env": { "APP_VERSION": "v1" }
  }'

# list services
curl -H "Authorization: Bearer $ADMIN_SECRET" "$ZLAMBDA/_admin/routes"

# metrics
curl -H "Authorization: Bearer $ADMIN_SECRET" "$ZLAMBDA/_admin/metrics"

# delete /app1 (slug without leading slash; %2Fapp1 also works)
curl -X DELETE -H "Authorization: Bearer $ADMIN_SECRET" "$ZLAMBDA/_admin/routes/app1"

# malformed / invalid routes return 400; unknown routes 404; service cap 409
```

Validation rules for deploy: `route` matches `^/[a-z0-9][a-z0-9._-]{0,62}$` and is not reserved (`/_admin`, `/ui`, `/mcp`, `/oauth`, `/.well-known`); `repo` is `owner/name`; `tag` defaults to `latest`; `asset` defaults to `source`; `startCmd` is a non-empty shell command; `env` is an object of string values (max 64 entries, keys `[A-Za-z_][A-Za-z0-9_]*`, values max 4096 chars; `PORT`, `HOST`, `HOSTNAME`, `BIND_HOST` are reserved).

## Admin Console UI

- Served at `/` (static files from `public/`; `/ui/*`). It is admin-only: all data comes from `/_admin/*`; the login screen validates `ADMIN_SECRET` against `GET /_admin/health` and keeps the secret in `sessionStorage` only (never in URLs).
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

Public OAuth/MCP endpoints send permissive CORS (`Access-Control-Allow-Origin: *`, exposed `WWW-Authenticate`, `MCP-Protocol-Version`) and answer preflight `OPTIONS` with `204`; admin UI/API endpoints do not send CORS headers. `401`/`403` on `/mcp` include `WWW-Authenticate: Bearer ... resource_metadata="<PUBLIC_URL>/.well-known/oauth-protected-resource"`.

### OAuth flow summary

1. Client discovers metadata from `/.well-known/oauth-protected-resource` (or from the `WWW-Authenticate` hint on a `401` from `/mcp`).
2. Client registers via `POST /oauth/register` with `redirect_uris` (1–10 https URLs, or http for `localhost`/`127.0.0.1`/`[::1]`, no fragments/credentials) and optional `client_name`, `token_endpoint_auth_method` (`none` default, or `client_secret_post`). Response contains a signed `client_id` (and one-time `client_secret` for confidential clients; only its SHA-256 hash is embedded in `client_id`). Registration is rate-limited to 20/min per IP.
3. Client generates PKCE `code_verifier` and `code_challenge = base64url(sha256(verifier))`, then opens `/oauth/authorize?response_type=code&client_id=...&redirect_uri=...&code_challenge=...&code_challenge_method=S256&scope=mcp:deploy&resource=<PUBLIC_URL>/mcp&state=...`.
4. Browser shows the ZLambda consent page listing the client name, exact redirect URI, scope and resource, with a warning that approving allows the client to deploy/delete services via MCP. The admin enters `ADMIN_SECRET` and clicks `AUTHORIZE` (or `DENY`). Bad secret re-renders the page with `401 ACCESS DENIED — INVALID ADMIN SECRET`.
5. Redirect to the exact registered `redirect_uri` with `code`, `state`, `iss` (or `error`, `error_description`, `state`, `iss` on failure/denial).
6. `POST /oauth/token` (form-urlencoded): `grant_type=authorization_code`, `code`, `redirect_uri`, `client_id`, `code_verifier` (plus `client_secret` for confidential clients). Returns `{access_token, token_type:"Bearer", expires_in:3600, refresh_token, scope:"mcp:deploy"}` with `Cache-Control: no-store`, `Pragma: no-cache`.
7. Refresh: `grant_type=refresh_token&refresh_token=...&client_id=...` rotates both tokens (old refresh token is consumed and cannot be reused; scope can only narrow, never broaden).

Token lifetimes: auth code 300s, access token 3600s, refresh token 30 days. Token format: `base64url(JSON).base64url(HMAC-SHA256)`. Client ids and tokens are signed with `OAUTH_SECRET`.

### Client setup (generic)

- In any MCP client that supports remote Streamable HTTP servers, add a server with URL `https://<your-service>.onrender.com/mcp`.
- On first connect the client should discover OAuth metadata, register itself (DCR) or accept a pre-registered client, then open the authorization URL in a browser. Approve on the ZLambda consent page using `ADMIN_SECRET`.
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
2. Enforce `MAX_SERVICES` for new routes (replacement does not count twice).
3. Create a fresh per-release directory `SERVICES_DIR/<slug>/releases/<uuid>` and download with `eget` into it (asset substring or `--source`); source archives with a single top-level directory are flattened. Release directories are stable and never renamed while a process runs, so apps that cache their working directory or binary path at startup keep working.
4. Allocate a free port from `PORT_START..PORT_END` and start the candidate process from its release directory on that port (detached process group, `shell: true`, restricted env). The health check polls `GET /` on `127.0.0.1:<port>` until any status `< 500`; it fails fast if the process exits, times out with `504`, or fails with `502`.
5. Update Caddy atomically: read the current route array and `PATCH` the whole array with the new route (`@id` `zlambda-svc-<slug>`, matching `/<slug>` and `/<slug>/*`, stripping the prefix, setting `X-Forwarded-Prefix: /<slug>`, reverse proxy to the new port), replacing any existing route with that id in one config load (`upsertServiceRoute`). The old process keeps serving on its old port until commit.
6. Persist state (`file`: write temp + atomic rename; `gist`: PATCH).
7. Commit: promote the candidate (enable auto-restart, keep its cwd on the release directory), register it as active (including the release directory and the `SERVICES_DIR/<slug>` root), stop the old process and release its old port, then delete only the old release directory asynchronously — the shared `SERVICES_DIR/<slug>` root stays.

**Failure/rollback**: before commit, a failure restores the previous Caddy route atomically with one `PATCH` (`upsertServiceRoute(oldRouteConfig)` on the same route id, or removes the new route when there was no previous instance), stops the candidate, deletes only the candidate's release directory, releases the new port, and best-effort re-saves the previous state. For a brand-new service the now-empty `SERVICES_DIR/<slug>` root is also removed. The old service and its release directory remain untouched and routed. If state persistence fails, the deployment is rolled back the same way (old route restored, candidate removed). Replacements allocate a new port while the old process is alive, so a replaced service usually moves to a different port.

**Caddy routing updates**: `CaddyClient.ensureControlRoutes()` installs the three control routes (`zlambda-admin-auth`, `zlambda-admin`, `zlambda-public`), preserving any existing non-control routes, with one atomic `PATCH` of the whole route array — no transient missing guard/proxy routes while booting. Service route installs and replacements use the same atomic whole-array `PATCH` (`upsertServiceRoute`); a single route removal uses `DELETE /id/<route-id>`. Rollback restores the old service route in one atomic `PATCH`.

**Delete**: removes the Caddy route, stops the process group, releases the port, deletes the runtime directory `SERVICES_DIR/<slug>` (all releases), then saves state.

**Auto-restart**: promoted processes restart on unexpected exit with exponential backoff (`RESTART_BASE_DELAY_MS` doubling to `RESTART_MAX_DELAY_MS`); restart count is shown in routes/metrics and resets after 30s of stability.

## Security model and limitations

- **Admin auth**: `/_admin/*` requires the exact `Authorization: Bearer <ADMIN_SECRET>` header, checked by a Caddy matcher guard and again in Node with a timing-safe comparison. The console keeps the secret in `sessionStorage` only.
- **Self-contained OAuth AS**: ZLambda is its own OAuth 2.1 authorization server using HMAC-SHA256 signed tokens; no external IdP or database. Consent requires `ADMIN_SECRET`, so only an admin can authorize a client. Redirect URIs must exactly match a registered URI; invalid `client_id`/`redirect_uri` render an HTML error and never redirect. PKCE `S256` is mandatory; state is echoed; `iss` is included.
- **Replay protection is in-memory**: consumed auth-code and refresh-token `jti`s live in a bounded in-memory map. A process restart loses that map, so a still-unexpired code/refresh token captured before restart could be replayed once after restart. Access tokens are stateless and not tracked. Restart is infrequent on Render Free (spin-down after inactivity), and codes live 5 minutes.
- **Revocation**: rotate `OAUTH_SECRET` to immediately invalidate all issued OAuth access/refresh tokens, authorization codes and registered `client_id`s. Rotate `ADMIN_SECRET` to change console/API access and OAuth consent (when `OAUTH_SECRET` is unset it also derives from `ADMIN_SECRET`, so OAuth tokens are invalidated too; set `OAUTH_SECRET` explicitly to rotate them independently).
- **Token lifetimes**: access tokens 1 hour; refresh tokens 30 days, rotating single-use; auth codes 5 minutes, single-use.
- **Service isolation**: services receive only allowlisted base env vars (`PATH`, `HOME`, `LANG`, `LC_ALL`, `TZ`, `TMPDIR`, `TMP`, `TEMP`, `LD_LIBRARY_PATH`, `SSL_CERT_FILE`, `SSL_CERT_DIR`) plus the deployer's `env`; `ADMIN_SECRET`, `OAUTH_SECRET`, `GITHUB_TOKEN` and other host env variables are never injected. `PORT`, `HOST`, `HOSTNAME`, `BIND_HOST` are forced to the allocated port and `127.0.0.1` (`HOST`/`HOSTNAME`/`BIND_HOST` cannot be overridden).
- **Shell trust boundary**: `startCmd` is executed with `shell: true` as the same OS user as ZLambda. Anyone who can deploy (admin secret, admin API, or an authorized MCP client) has effective admin/code-execution control. Only authorize MCP clients you trust; the consent page warns about this.
- **Transport/headers**: HTML responses carry a strict CSP (`default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`) and `X-Frame-Options: DENY`; all responses include `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`; API/OAuth responses use `Cache-Control: no-store` (metadata `public, max-age=300`). Request logs record method, pathname (no query string), and status — never `Authorization` headers or tokens.
- **CORS**: only `/mcp`, `/oauth/*`, and `/.well-known/*` send CORS headers.

### Caveats and limits

- **512 MB RAM is shared** by Caddy, the Node control plane, and all service processes. `MAX_SERVICES` defaults to 8; deploy fewer/smaller services if memory is tight. The default port range `3001..3999` limits concurrent services to `min(MAX_SERVICES, PORT_END - PORT_START + 1)`.
- **Cold-start rehydration is sequential**: services are restored one at a time, each downloading its release and waiting for health. Boot time grows with service count and download size (`DOWNLOAD_TIMEOUT_MS` default 180s, `HEALTH_TIMEOUT_MS` default 30s per service).
- **eget asset selection**: `asset` is passed as `--asset=<value>` (a substring/filename pattern matched by eget, with `--file=* --all --quiet`); `source` uses `--source` for the repository archive. Source archives with one top-level directory are flattened into the service directory.
- **Health check**: any HTTP response with status `< 500` at `GET /` counts as healthy (including 404). Services must bind `127.0.0.1:$PORT` (or `process.env.HOST`).
- **Logs**: service stdout/stderr are prefixed with `[svc:<slug>]` and written to the process log; the last 12 lines per service are kept in memory for health-failure diagnostics. There is no persistent log storage.
- **Gist single-instance assumption**: the gist store does an unconditional GET/PATCH with no ETag/locking. Run only one ZLambda instance per `GIST_ID`; concurrent instances would overwrite each other's state.
- **Admin secret alphabet**: the admin auth guard embeds `Bearer <ADMIN_SECRET>` in a Caddy header matcher, where `*` and `?` act as wildcards. `loadConfig` therefore rejects secrets outside the safe glob-free alphabet `[A-Za-z0-9._~+/=-]` (letters, digits, `. _ ~ + / = -`; no spaces, `*`, `?`, or non-ASCII). Hex, base64url, and Render's generated values are accepted.
- **State contents**: service `env` values are stored in the state file/gist in plain text (needed to restart services). The file backend writes mode `0600`; the gist must remain private.
- **Render Free spin-down**: the public URL sleeps when idle; the first request after sleep waits for cold start and rehydration. Caddy terminates HTTP only; Render terminates TLS and forwards to `$PORT`. Set `PUBLIC_URL` (or rely on `RENDER_EXTERNAL_URL`) to the `https://` URL so OAuth issuer/metadata use the public origin.
- **Admin deploy is synchronous**: `POST /_admin/deploy` holds the HTTP request open while downloading, starting, and health-checking. MCP `deploy_service` is asynchronous by design.

## Local development

Requirements: Node.js >= 20, bash/curl/tar (only needed to fetch binaries).

```bash
# 1. Download vendored caddy + eget into ./bin
npm run build

# 2. Create an env file (file backend needs no GitHub token)
cat > .env <<'EOF'
PORT=10000
CONTROL_PORT=9000
CADDY_ADMIN_PORT=2019
ADMIN_SECRET=local-admin-secret-0123456789
OAUTH_SECRET=local-oauth-secret-0123456789
PUBLIC_URL=http://127.0.0.1:10000
STATE_BACKEND=file
STATE_DIR=/tmp/zlambda
SERVICES_DIR=/tmp/services
EOF

# 3. Start (Node 20+ --env-file; otherwise export vars from .env)
node --env-file=.env src/index.js

# Open http://127.0.0.1:10000 and login with ADMIN_SECRET
# MCP endpoint: http://127.0.0.1:10000/mcp

# Run all tests (unit + MCP + OAuth + gist + real-Caddy e2e)
npm test

# Syntax check
node --check src/index.js
```

For gist state locally set `STATE_BACKEND=gist`, `GITHUB_TOKEN=...`, and optionally `GIST_ID=...`. If `bin/caddy` is absent, the e2e test is skipped automatically; the rest still runs. `node --test test/oauth.test.js` etc. run individual suites.

## Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `10000` | Public Caddy listener port (Render sets this). |
| `CONTROL_PORT` | `9000` | Node control server port on `127.0.0.1` (never public). |
| `CADDY_ADMIN_PORT` | `2019` | Caddy admin API port on `127.0.0.1`. |
| `ADMIN_SECRET` | — (required) | Admin password/Bearer token, min 16 chars. Use hex/alphanumeric. |
| `OAUTH_SECRET` | derived from `ADMIN_SECRET` via HMAC-SHA256 | OAuth HMAC signing key. Set explicitly to decouple rotation. |
| `PUBLIC_URL` | `RENDER_EXTERNAL_URL` or `http://127.0.0.1:${PORT}` | Public origin (no trailing slash) used for OAuth issuer/resource metadata. |
| `GITHUB_TOKEN` | empty | Classic PAT with `gist` + `repo`/`public_repo`; required when `STATE_BACKEND=gist`. Also passed to `eget` for private repos. |
| `GIST_ID` | empty | State gist id; auto-discovered/created when empty. |
| `GIST_FILENAME` | `zlambda-state.json` | File name inside the gist. |
| `STATE_BACKEND` | `gist` | `gist` or `file`. |
| `STATE_DIR` | `/tmp/zlambda` | Directory for Caddy runtime files and default state file. |
| `STATE_FILE` | `${STATE_DIR}/state.json` | File state path (file backend). |
| `SERVICES_DIR` | `/tmp/services` | Root for per-service release dirs (`<slug>/releases/<uuid>`). |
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
