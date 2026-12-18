# Operations and troubleshooting

## Runtime model and standby leadership

TypeCheck runs on Node.js 22 (`>=22.13.0`) with either **PostgreSQL 16** (`DATABASE_URL=postgres://...` or `postgresql://...`) or **MySQL 8.0.16+** (`DATABASE_URL=mysql://...` or GoDaddy `DB_HOST`/`DB_PORT`/`DB_NAME`/`DB_USER`/`DB_PASSWORD`). MariaDB and MySQL `< 8.0.16` fail closed with `mysql_8_0_16_required`.

Every running process serves the HTTP API and Activity frontend immediately, while controller leadership (`server/leadership.ts`) ensures **at most one active Gateway + Worker leader** per database/bot:
- **PostgreSQL:** Dedicated session advisory lock (`pg_try_advisory_lock`).
- **MySQL:** Dedicated connection holding `GET_LOCK('typecheck:leader', 0)` with 5-second ownership verification and 120-second idle timeout; lock connections are always destroyed after release or error so named locks never leak into the 5-connection pool.
- **Standby behavior:** Non-leader processes stay `standby`, continue serving authenticated HTTP/API traffic, report `200 ready` on `/api/ready`, and retry election every 5 seconds. In production or release deployments (`NODE_ENV=production` or `release.json` present), new processes wait 30 seconds before their first election attempt so an already-running PUBLISH instance can take leadership cleanly during cutover.
- **Fail-closed lock loss:** If the active leader loses its lock or a background controller loop exits unexpectedly, `Leadership` stops local controllers, emits `worker_leadership_lost`, and exits with code `1` for process supervision to restart.
- **`API_ONLY=1`:** Development-only flag that skips Gateway/worker startup while still enforcing real Discord OAuth/REST checks. Rejected when `NODE_ENV=production` (`api_only_is_development_only`). The offline preview (`scripts/preview.mjs`) is a separate script and is never bundled into the Docker runtime.

## Environment variables (`server/config.ts`, `server/throttle.ts`)

| Variable | Default / format | Purpose |
|---|---|---|
| `NODE_ENV` | `development` (`production` for hosted) | Enforces HTTPS `PUBLIC_ORIGIN`, `__Host-` OAuth cookies, `Strict-Transport-Security`, 30s election delay, blocks `API_ONLY=1`, and enforces `ACCEPTANCE_APPROVED=1` before production enforcement. |
| `PORT` | `3000` (`1..65535`) | HTTP listen port on `0.0.0.0`. |
| `PUBLIC_ORIGIN` | Required URL | Exact public origin (`https://...` mandatory in production; no credentials). |
| `TRUST_PROXY_HOPS` | `0` (`0..10`) | Exact number of trusted reverse-proxy hops in front of TypeCheck for right-to-left `X-Forwarded-For` IP extraction. `0` ignores `X-Forwarded-For`. |
| `DISCORD_CLIENT_ID` | Required snowflake | Discord application ID; also pins Activity CSP `https://<id>.discordsays.com`. |
| `DISCORD_CLIENT_SECRET` | Required secret | Discord OAuth2 client secret. |
| `DISCORD_BOT_TOKEN` | Required secret | Discord bot token for Gateway v10 and REST API. |
| `CREDENTIAL_MASTER_KEY` | Required 32-byte base64 | AES-256-GCM key + HKDF parent key for guild Jev API keys and pack preview MACs. |
| `DATABASE_URL` | `postgresql://...` or `mysql://...` | Primary database connection URI. Takes precedence over `DB_*` variables. |
| `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` | `DB_PORT` defaults `3306` | MySQL fallback variables when `DATABASE_URL` is unset. `DB_HOST` accepts hostnames, IPv4, and bare or bracketed IPv6 literals. |
| `DB_SSL`, `DB_SSL_CA` | `DB_SSL` `0` or `1`; `DB_SSL_CA` optional PEM | `DB_SSL=1` enables TLS certificate and hostname/IP verification; `DB_SSL_CA` supplies a trusted PEM CA (requires `DB_SSL=1`). |
| `OBJECT_DIR` | `/private/objects` if `/private` exists, else `./objects` | Private content-addressed store for normalized reference images, `.storage-id` marker, and pre-migration MySQL backups (`OBJECT_DIR/backups/`). |
| `JEV_MODEL` | `jev-1.16.0` | Default pinned versioned Jev model for new guilds (`jev-1.16.0`, `jev-1.14.0`, or `jev-1.13.0`). Aliases rejected. |
| `JEV_REGION` | `global` (`global` \| `us`) | Default TypeSafe AI endpoint region (`us` routes to `api.us.typesafe.ai` at `1.1x` input cost; incompatible with `openrouter`). |
| `JEV_GATEWAY` | `typesafe` (`typesafe` \| `openrouter`) | Default Jev gateway (`openrouter` requires `global` region and `jev-1.16.0`). |
| `JEV_ZSTD` | `1` (`1`/`true` or `0`/`false`) | Enables/disables Node 22 built-in `node:zlib` `zstd` request compression (`ZSTD_c_windowLog <= 23`). |
| `MIGRATE_ON_START` | `0` (`1` for opt-in first boot) | Runs pending migrations at startup under the migration lock. Keep unset/`0` in GoDaddy production where `release.json` controls admitted expand-only migrations. |
| `ACCEPTANCE_APPROVED` | `0` | Operator attestation gate. Keep `0` until all [docs/ACCEPTANCE.md](ACCEPTANCE.md) live gates pass; blocks production automatic enforcement at both Settings API and Worker dispatch. |
| `API_ONLY` | `0` | Development-only API-without-Gateway mode. Rejected in production. |
| `DISCORD_MIN_INTERVAL_MS`, `JEV_MIN_INTERVAL_MS`, `JEV_DAILY_REQUEST_LIMIT`, `JEV_ACCOUNT_SCOPE` | `40`, `1000`, `1000`, `deployment` | Local durable throttling ceilings backed by SQL `durable_work` (not published provider entitlements). |

## Graceful shutdown (`createShutdown` in `server/main.ts`)

On `SIGINT` or `SIGTERM`, `createShutdown()` performs an ordered drain with a `30`-second hard-stop timeout (`hardStopMs = 30000`, unref'd):
1. Cancels the hourly maintenance interval (`clearMaintenance()`).
2. Closes the HTTP server to new connections and closes idle keep-alive connections (`http.close()` + `http.closeIdleConnections()`).
3. Drains background HTTP tasks (`drainHttp()`, waiting for any in-flight starter-reference seeding) and awaits any active hourly maintenance sweep.
4. Calls `leadership.stop()`, cancelling any startup delay, stopping Gateway and Worker loops, awaiting in-flight jobs, and releasing the database leadership lock only after controllers have drained.
5. Closes the PostgreSQL or MySQL connection pool (`pool.end()`) and exits cleanly (`0` on clean drain, `1` if any drain/stop/pool step failed).

## Health, monitoring, and message scope

- `GET /api/health` returns liveness, controller state (`leader`, `standby`, `api_only`), `release` SHA, and `storage` marker.
- `GET /api/ready` returns `200 ready` when SQL responds to `SELECT 1` and the process is `api_only`, `standby`, or (`leader` with `discord.online`), otherwise `503 not_ready`. Docker `HEALTHCHECK` polls `/api/ready`.
- Structured operational logs use `TYPECHECK_EVENT_V1 {...}` and `TYPECHECK_MIGRATION_RECEIPT_V1 {...}` prefixes so hosting log processors do not collapse fields, and never log tokens, API keys, or raw user message content.
- **Monitored scope:** No selected channels means no monitoring; excluded channels override selected channels. Supported live inputs include image attachments in selected text/announcement channels, opt-in native text (`textModerationEnabled`), opt-in Discord embeds (`embedModerationEnabled`), opt-in multimodal whole-message state combining up to 4 attachments + overflow per-attachment fallback (`multimodalStateEnabled`), and opt-in same-guild `repliedTo` context (`replyContextEnabled`). Server owners, Discord administrators, and exempt roles are protected; bots/webhooks are ignored unless enabled, and webhooks never receive user sanctions.

## Migrations (`001`–`005`) and streaming backups

TypeCheck ships five expand-only migrations in `db/` (PostgreSQL) and `db/mysql/` (MySQL parity):
- `001_initial.sql`: core guild records, settings, jobs, sessions, nonces, action ledger, durable work.
- `002_usage.sql`: immutable `usage_attempts`, `usage_rates`, `usage_legacy`, and tracking metadata. *(Immutable legacy file preserved verbatim for `release-guard.mjs`.)*
- `003_historical.sql`: durable review-only historical scan state.
- `004_packs.sql`: `pack_definitions` and `moderation_packs` import receipts.
- `005_indexes_and_precision.sql`: expand-only non-unique secondary indexes (`idx_image_evaluations_guild_message`, `action_ledger_guild_created`, `auth_nonces_expiry`, plus PostgreSQL `pack_definitions_guild_updated` and `moderation_packs_guild_updated`).

Startup always calls `assertMigrated()`, requiring receipts `001`–`005` (failing with `migration_005_required`, etc. if missing). `scripts/release-guard.mjs` verifies that any migration diff between live and candidate releases adds paired PostgreSQL/MySQL expand-only files (new tables, non-unique secondary indexes, or inserts into created tables/`schema_migrations`) without altering or deleting shipped migrations.

**Streaming MySQL backups (`backupMySql` in `server/backup.ts`):** When a GoDaddy release starts with `release.migrate === true` and pending MySQL migrations exist, `migrateDatabase()` holds `GET_LOCK('typecheck:migrate', 60)` and invokes `backupMySql()` before executing any DDL:
- Opens a `REPEATABLE READ` `START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY` transaction (300s query timeout).
- Streams each table in bounded keyset-paginated chunks (`BACKUP_CHUNK_SIZE = 500` rows) directly to a mode-`0600` temporary file inside `OBJECT_DIR/backups/` while incrementally computing SHA-256, avoiding unbounded memory usage on large tables.
- Hex-encodes binary columns (`X'...'`) and UTF-8 text columns (`CONVERT(X'...' USING utf8mb4)`), skips generated columns so MySQL recomputes them on restore, flushes, and atomically renames to `<timestamp>-pre-migration.sql`.
- If backup fails, no migration DDL runs and startup aborts cleanly.

## Docker vs. GoDaddy runtime stripping

GoDaddy Node.js Hosting installs `dependencies` before running `npm run build`, so `typescript`, `esbuild`, `@types/node`, and `@discord/embedded-app-sdk` remain declared in `package.json` `dependencies`. In the separate multi-stage `Dockerfile` (`node:22-alpine3.24`), after `npm run build && npm test && npm prune --omit=dev`, the build stage explicitly strips build/test/browser-only artifacts before copying into the minimal non-root runtime image:
- Removes `dist/tests` and all `dist/**/*.js.map` source maps.
- Uninstalls `typescript`, `esbuild`, `@types/node`, and `@discord/embedded-app-sdk` (the browser SDK is already compiled into `dist/activity/vendor/discord-sdk.js` alongside `THIRD_PARTY_NOTICES.txt`).
- Removes `/usr/local/lib/node_modules`, `npm`, `npx`, `corepack`, and `yarn` from the runtime layer.

## Unknown or failed moderation and recovery

- Inspect **Moderation events** and the **Durable action ledger** (`/actions`) under Logs alongside Discord's audit log. Never blindly retry `unknown` outcomes; the ledger enforces at-most-once dispatch.
- On restart, interrupted `processing` jobs reset to `queued` (only by the elected leader), and `attempting` action claims convert to `unknown` tombstones. Jobs erase raw payloads on completion (and never persist `content`, `embeds`, or `repliedTo`).
- For incidents, click **Pause** (`POST /pause`), revoke destructive bot permissions if necessary, stop the worker, and investigate before resuming.
- Never restore an old database snapshot against live Discord without pausing enforcement and reconciling actions taken since the backup; stale ledgers could otherwise permit duplicate sanctions.

## Common error codes

| Symptom / code | Check |
|---|---|
| No live events | Message Content intent/access, exact selected channel IDs, bot channel permissions, enabled rules/opt-ins (`textModerationEnabled`, `scoreRulesEnabled`, `choiceRulesEnabled`, `embedModerationEnabled`, `multimodalStateEnabled`). |
| `gateway_fatal_4004` / `4013` / `4014` | Bot token validity (`4004`) or requested/approved Gateway intents (`4013`/`4014`) in Discord Developer Portal. |
| `worker_leadership_lost` / `leadership_acquire_failed` | Database connectivity, MySQL `GET_LOCK` session timeout, or unexpected background controller exit; standby takes over or supervision restarts the process. |
| `migration_005_required` (or `001`–`004`) | Run `npm run migrate` (or ship an admitted migration release via `.github/workflows/deploy.yml`). |
| `mysql_8_0_16_required` | Target database is MariaDB or MySQL `< 8.0.16`; upgrade to MySQL `8.0.16+`. |
| `calibration_approval_required` / `deployment_acceptance_required` | Test and approve current rule fingerprint (`POST /rules/{id}/approve`); verify `ACCEPTANCE_APPROVED=1` only after all live acceptance gates pass. |
| `high_impact_disabled` / `protected_or_exempt_member` | Kick/ban require `highImpactEnabled` + second verification; owners, admins, and exempt roles cannot be sanctioned. |
| `low_confidence` / `insufficient_evidence` | Routed non-punitively to human review (`confidenceGate`, unreadability, or missing context). Inspect calibration histograms under Cost & Usage. |
| `jev_long_context_disabled` / `jev_long_context_unsupported` / `jev_context_limit_exceeded` | Payload exceeded standard window (128K on `jev-1.16.0`, 32K on `1.13`/`1.14`) or 262K hard cap; enable `longContextEnabled` on `jev-1.16.0` or reduce attachments/context. |
| `box_localization_unsupported_by_model` | Switch guild model to `jev-1.16.0` (or `jev-1.14.0`) before enabling `boxLocalizationEnabled` or `rule.localize`. |
| `jev_authentication_failed` / `jev_http_429` / `jev_overloaded` | Check Jev API key, region/gateway compatibility, provider status, and daily quota. Non-auth `4xx` (`400`/`413`/`415`/`422`) never poison a valid stored credential (`isJevCredentialError()`). |
| `image_byte_limit` / `image_decoder_busy` | Attachment exceeded 8 MiB / 24 MP or decoder semaphore waiting room saturated under load. |
| `revision_conflict` / `pack_preview_stale_retry` / `plan_stale` | Reload current record or re-run preview/plan after concurrent changes. |
| `request_rate_limit` | Verify `TRUST_PROXY_HOPS` matches the exact number of trusted reverse-proxy hops so all clients do not collapse to one proxy IP. |

## CI, scaling limits, and restore drills

- **Active CI & deploy:** `.github/workflows/ci.yml` (`Validate`) runs automated unit/script tests, PostgreSQL 16 and MySQL 8.0 harnesses (including startup, TLS, cost upgrades, and pre-migration backup/restore), Compose drills, Trivy Alpine + lockfile scans, and browser smoke checks on every push/PR. Production GoDaddy deployment follows [docs/DEPLOYMENT.md](DEPLOYMENT.md) and `scripts/godaddy-release.sh` (which redacts secrets from diagnostic logs via `scripts/redact-logs.mjs` and performs bounded PREVIEW restart and receipt-poll retries).
- **Operational caps:** Up to `250` references/rules/definitions per guild, `100` groups, `8` active rules each for `content`, `text`, `score`, and `choice` (`104` total active content questions), `4` attachments per multimodal whole-message call (overflow falls back to per-attachment evaluation), `4` curated exemplars per rule, `1,000` queued/processing jobs per guild, one serial worker per bot, and bounded per-guild daily Jev call caps.
- **Restore drills:** `npm run test:compose` validates PostgreSQL `pg_dump -Fc` / `pg_restore` and private object volume restoration; `node scripts/test-backup-databases.mjs` validates streaming `backupMySql` dump and byte-for-byte `mysql` restoration on MySQL 8.0. Target-host off-site encrypted backups and live DR drills remain operator responsibilities.
