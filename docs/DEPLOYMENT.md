# Production deployment

Production runs on GoDaddy Node.js Hosting. A release reaches production only through `.github/workflows/deploy.yml`:

PR → `Validate` and review → merge to `main` → `Validate` succeeds on the push to `main` → `Deploy production` (triggered automatically via `workflow_run`, or explicitly via `workflow_dispatch` for redeploys/rollbacks) deploys that exact commit → post-deployment verification.

## Architecture

| Item | Value |
|---|---|
| GoDaddy app | `TypeCheck`, ID `NODEJS-mxa13say2y`, Node 22, attached to the Web Hosting subscription |
| Production URL | `https://mxa13say2y.c24.airoapp.ai` (GoDaddy platform hostname, TLS certificate issued by Google Trust Services) |
| Variants | `PREVIEW` (GoDaddy-login gated) and `PUBLISH` (production). Source import builds `PREVIEW`, and `deployment publish` promotes that build to `PUBLISH`. |
| Supported mechanism | `gddy hosting source github` (unique signed release branch) → verified import → `gddy hosting deployment publish` → verified deployment provenance. There is no rollback API; rollback redeploys a guarded known-good commit. |
| Database | GoDaddy managed MySQL (`8.0.16+`) shared by `PREVIEW` and `PUBLISH`. `DB_*` credentials (`DB_HOST` including IPv6 literals, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`) are injected into the runtime only; CI cannot connect directly. Releases with pending expand-only migrations back up the database via streaming `backupMySql` before migrating (see [Backups and restore](#backups-and-restore)). GoDaddy's dashboard **Export SQL** is not a usable backup because it serializes JSON columns as `[object Object]`. |
| Edge / DNS | GoDaddy's Cloudflare-fronted platform domain (`cf-cache-status: DYNAMIC` on HTML and `/api/*`). |
| Discord Activity | URL mapping `/` → production host. `https://1560495911358955540.discordsays.com/api/health` reaches the production process. |
| GitHub link | Connected repository (`source: GITHUB`, `Jev-Engineering/TypeCheck`). GoDaddy rejects ZIP uploads on a connected repo (HTTP 422), and the GitHub App has no push webhook; the workflow imports unique release branches explicitly. |

### Why deployment cannot bypass CI

- `Deploy production` runs automatically via `workflow_run` only when `Validate` completes with `conclusion == 'success'` on a `push` event to `main` in this repository. Pull request runs, other branches, and failed or cancelled runs never deploy.
- Manual `workflow_dispatch` requires a full 40-character SHA on `origin/main` that already has a successful `Validate` push run; the workflow verifies both before creating a release branch.
- `GODADDY_PAT` lives solely in the `production` GitHub environment (restricted to `main`). The workflow uses `contents: write` only to create signed `releases/<run>-<sha>-<mode>` artifact branches and never pushes to `main`.

## GitHub and runtime configuration

Environment `production` (deployment branch policy: `main`):

| Kind | Name | Purpose |
|---|---|---|
| Secret | `GODADDY_PAT` | Dedicated GoDaddy PAT with minimal scopes: `hosting.application:read`, `hosting.source:read`, `hosting.source:write`, `hosting.deployment:execute`, `hosting.log:read`. |
| Variable | `GODADDY_APP_ID` | `NODEJS-mxa13say2y` |
| Variable | `PRODUCTION_URL` | `https://mxa13say2y.c24.airoapp.ai` |
| Variable | `DISCORD_CLIENT_ID` | Public Discord application ID, used to verify the Activity proxy. |

Application runtime secrets and configuration stay in GoDaddy (**Settings → Environment variables**, per variant) and are never modified by the deployment pipeline:
- Required secrets & core settings: `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, `DISCORD_BOT_TOKEN`, `CREDENTIAL_MASTER_KEY`, `PUBLIC_ORIGIN` (HTTPS required in production), `ACCEPTANCE_APPROVED` (keep `0` until all [docs/ACCEPTANCE.md](ACCEPTANCE.md) gates pass).
- Jev & proxy defaults: `JEV_MODEL` (defaults to `jev-1.16.0` if unset; legacy `jev-1.14.0`/`jev-1.13.0` supported), optional `JEV_REGION` (`global` | `us`), `JEV_GATEWAY` (`typesafe` | `openrouter`), `JEV_ZSTD` (`1` default), and `TRUST_PROXY_HOPS` (`0..10`, matching the exact number of trusted reverse-proxy hops in front of the app).
- Database & storage: platform-managed `DB_HOST` (hostnames, IPv4, or bare/bracketed IPv6), `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`, optional `DB_SSL=1` / `DB_SSL_CA` (PEM CA), or `DB_SSL_SERVERNAME` when the certificate names another host. Leave `MIGRATE_ON_START` unset in production; migrations run only when `release-guard.mjs` marks `"migrate": true` in `release.json`.

To rotate `GODADDY_PAT`, create a replacement token with the five scopes above at `https://developer.godaddy.com/personal-access-token`, run `gh secret set GODADDY_PAT --env production -R Jev-Engineering/TypeCheck`, and revoke the old token.

## Release pipeline (`deploy.yml` & `scripts/godaddy-release.sh`)

1. **Provenance:** Confirms the candidate is a 40-character SHA on `origin/main` with a successful `Validate` push run.
2. **Live release check:** Reads `/api/health` (`release`, `storage`), falling back to the newest successful `production` GitHub deployment for older releases.
3. **Ordering and migration guard (`scripts/release-guard.mjs`):**
   - Refuses candidates older than live unless dispatched with `rollback: true` (for out-of-order automatic `workflow_run` completions, exits cleanly as `superseded`).
   - Refuses diverged histories (`live_and_candidate_diverged`).
   - Classifies every changed `db/**/*.sql` file between live and candidate:
     - **Expand-only (`expand`):** Newly added (`status: A`) paired PostgreSQL (`db/<name>.sql`) and MySQL (`db/mysql/<name>.sql`) files containing only `CREATE TABLE IF NOT EXISTS`, `CREATE INDEX` (non-unique secondary indexes on any table, e.g. `005_indexes_and_precision.sql`), `CREATE UNIQUE INDEX` restricted to tables created in that same migration, and `INSERT INTO` restricted to created tables or `schema_migrations`.
     - **Incompatible (`incompatible`):** Any modification/deletion of shipped migrations, unpaired PG/MySQL migration, `ALTER`, `DROP`, `UPDATE`, `DELETE`, or unique index on an existing table. Blocks automatic deploy (`migration_requires_maintenance_window`) and rollback (`rollback_target_incompatible_with_live_schema`).
   - Sets `migrate=true` only for forward `deploy` actions with `expand` migrations; rollbacks never migrate.
4. **Record deployment:** Creates a GitHub deployment (`in_progress`) against the exact candidate commit.
5. **Ship (`scripts/godaddy-release.sh ship`):**
   - `scripts/release-source.mjs` creates a unique `releases/<run>-<candidate>-<migrate|no-migrate>` branch and appends a signed commit adding only `release.json` (`commit`, `run`, `migrate`).
   - Imports the branch into `PREVIEW` via `gddy hosting source github`, polls import status (up to 40 polls × 15s, tolerating up to 5 transient CLI errors), verifies import provenance (`scripts/verify-provider-source.mjs`), publishes to `PUBLISH`, and verifies completed deployment provenance.
6. **Streaming backup, then migration (when `release.migrate === true`):**
   - At startup under `GET_LOCK('typecheck:migrate', 60)`, if any migration in `001`–`005` is pending, `preMigrationBackupHook()` executes streaming `backupMySql()` (`server/backup.ts`: `REPEATABLE READ` consistent snapshot, keyset-paginated 500-row chunks written to mode-`0600` temp file with incremental SHA-256 and atomic rename to `OBJECT_DIR/backups/<time>-pre-migration.sql`).
   - Applies pending DDL statements (idempotent against `ER_DUP_KEYNAME` / errno `1061` for non-unique `CREATE INDEX` recovery) and writes the `schema_migrations` version receipt last. If backup fails, nothing is migrated and startup aborts.
   - Emits a structured `TYPECHECK_MIGRATION_RECEIPT_V1 {...}` log line (`mode: "migration"` or `"schema_check"`).
7. **Verify & bounded controller handoff (`scripts/godaddy-release.sh verify` + `scripts/verify-production.mjs`):**
   - Verifies HTTPS, `/api/health.release == CANDIDATE`, unchanged `.storage-id` marker, `/api/ready` (`200`), `Cache-Control: no-store` on HTML/API, release-scoped `/r/<commit[0:12]>/...` assets, Discord proxy parity, and `PUBLISH` controller leadership.
   - If `PUBLISH` remains `standby` (exit code `3`), restarts `PREVIEW` up to twice (`restart_preview` retries GoDaddy 404 settle errors up to 4 times with `15s`/`30s`/`45s` backoff) so `PREVIEW`'s 30-second election delay lets running `PUBLISH` (retrying every 5s) acquire the database lock. Fails if `PUBLISH` never becomes `leader`.
8. **Migration receipt retrieval (`scripts/godaddy-release.sh receipt`):**
   - Polls `PREVIEW` and `PUBLISH` STDOUT logs up to 12 times (15s apart, 500 entries per variant, 30s timeout) and validates `TYPECHECK_MIGRATION_RECEIPT_V1` records via `scripts/migration-receipt.mjs`. Missing or incomplete receipts explicitly report `unknown: migration receipt unavailable` (or `not requested; startup schema receipt unavailable`); readiness never substitutes for backup evidence.
9. **Failure diagnostics & guarded rollback:**
   - On failure or cancellation, `scripts/godaddy-release.sh logs` fetches `PUBLISH` and `PREVIEW` logs, pipes every line through `scripts/redact-logs.mjs` to strip secrets/tokens/headers, and uploads `deployment-diagnostics-<run>` (14-day retention).
   - If publishing had already started, automatically redeploys and verifies the previous live commit with `migrate=false` (safe because `release-guard.mjs` admitted only expand-only schema changes).

Concurrency group `production-deploy` (`cancel-in-progress: false`) ensures one release runs at a time without cancelling an active migration or cutover.

## Docker vs. GoDaddy runtime build stripping

- **GoDaddy Node.js Hosting:** Runs `npm ci` / `npm install` on `dependencies` before invoking `npm run build`, so `typescript`, `esbuild`, `@types/node`, and `@discord/embedded-app-sdk` stay in `package.json` `dependencies`.
- **Docker container (`Dockerfile`):** Uses multi-stage digest-pinned `node:22-alpine3.24`. After `npm run build && npm test && npm prune --omit=dev`, the build stage explicitly strips `dist/tests`, all `dist/**/*.js.map` source maps, build tools (`typescript`, `esbuild`, `@types/node`), and `@discord/embedded-app-sdk` (already bundled into `dist/activity/vendor/discord-sdk.js` with `THIRD_PARTY_NOTICES.txt`), and removes `npm`/`npx`/`corepack`/`yarn` from the non-root runtime stage.

## Persistent storage and edge caching

- **Private Storage (`/private`):** GoDaddy rebuilds `/app` on every deploy; only `/private` persists. `defaultObjectDir()` (`server/config.ts`) automatically selects `/private/objects` when `/private` exists and `OBJECT_DIR` is unset. `.storage-id` is reported by `/api/health` and verified unchanged across releases.
- **Cache-busting:** GoDaddy's edge caches `.js` and `.css` for 31 days (`max-age=2678400`). `server/routes/static.ts` rewrites HTML references to release-scoped `/r/<version>/...` URLs so clients never mix assets across releases, while HTML and `/api/*` responses stay `Cache-Control: no-store`.

## Shipped migrations and rollback (`001`–`005`)

Every shipped migration after `001_initial.sql` is expand-only across both `db/` and `db/mysql/`:
- `002_usage.sql` (cost/usage attempt & rate ledger tables)
- `003_historical.sql` (historical scan tables)
- `004_packs.sql` (`pack_definitions` and `moderation_packs` tables)
- `005_indexes_and_precision.sql` (non-unique secondary indexes on evaluations, action ledger, nonces, and pack tables)

Earlier application versions ignore newer tables and secondary indexes, so rolling back to an earlier release is schema-compatible (never drop tables or indexes during code rollback). To roll back manually:
1. Identify the last known-good commit from GitHub **Deployments → `production`**.
2. Run **Actions → Deploy production → Run workflow** with `commit=<40-char SHA>`, `rollback=true`, and `reason=<explanation>`.

If a future migration is ever incompatible (`ALTER`/`DROP`/`UPDATE`/`DELETE`), `release-guard.mjs` blocks automatic deploy and rollback; use a manual maintenance window (pause enforcement, stop `PREVIEW` and `PUBLISH`, back up, migrate, deploy, verify, resume).

## Backups and restore

Pre-migration MySQL backups live at `OBJECT_DIR/backups/<timestamp>-pre-migration.sql` (mode `0600`). They contain guild settings and AES-GCM encrypted guild credentials; treat backups as confidential.

Verify a downloaded backup against its run-summary SHA-256 on disposable MySQL:
```bash
sha256sum 2026-...-pre-migration.sql
docker run -d --name restore-check -e MYSQL_ROOT_PASSWORD=local-only -e MYSQL_DATABASE=typecheck mysql:8.0
docker exec -i restore-check mysql -uroot -plocal-only typecheck < 2026-...-pre-migration.sql
docker exec restore-check mysql -uroot -plocal-only typecheck -e "SELECT version FROM schema_migrations"
docker rm -f restore-check
```

Before restoring production via **Settings → Hosted Database → Import SQL**, follow [docs/OPERATIONS.md](OPERATIONS.md): pause enforcement, keep Gateway offline until post-backup actions in `action_ledger` are reconciled, and preserve reference objects separately from Private Storage (`/private/objects`).

## Manual operations and troubleshooting

```bash
export GDDY_PAT=...          # never commit
gddy hosting app status --app-id NODEJS-mxa13say2y
gddy hosting deployment list --app-id NODEJS-mxa13say2y
gddy hosting log list --app-id NODEJS-mxa13say2y --variant PUBLISH --limit 100
PRODUCTION_URL=https://mxa13say2y.c24.airoapp.ai DISCORD_CLIENT_ID=1560495911358955540 node scripts/verify-production.mjs
```

| Symptom / message | Check |
|---|---|
| Deploy job skipped | Confirm `Validate` succeeded on a **push** to `main` (PR runs never deploy). |
| `no successful Validate push run on main` | Manual dispatch targeted an unvalidated or non-`main` commit. |
| `candidate_older_than_live_release` | Newer commit is already live (`superseded` on automatic run; use `rollback: true` deliberately on manual dispatch). |
| `migration_requires_maintenance_window` | Diff under `db/` is not expand-only or lacks PG/MySQL pair parity. |
| `release not serving` on a migration release | Startup failed during pre-migration `backupMySql` or migration DDL; inspect `PREVIEW` logs (`deployment-diagnostics-<run>`). |
| `complete migration receipt unavailable for <sha>; backup status unknown` / `unknown: migration receipt unavailable` | Platform logs lagged or rotated past 12 bounded receipt polls; verify the backup file directly under GoDaddy **Files → Private Storage → `objects/backups/`**. |
| `AUTH_REQUIRED` from `gddy` | `GODADDY_PAT` expired or missing one of the five required scopes. |
| Source or receipt mismatch | Do not publish; inspect operation ID, provider repo/branch, signed release branch head, and provider receipt via **Inspect hosting source**. |
| `release not serving before timeout` | Startup failure on `PUBLISH` (e.g., `migration_005_required`, `migration_004_required`, invalid `JEV_MODEL`/`TRUST_PROXY_HOPS`, or missing secret). Check redacted `PUBLISH` log artifact. |
| `object storage persisted` failed | Private volume was replaced (`.storage-id` changed); restore reference images before enabling enforcement. |
| `PUBLISH` stays `standby` after bounded handoff | Another instance holds `GET_LOCK('typecheck:leader', 0)`. Verify only `PREVIEW`/`PUBLISH` connect to this database and bot. |

## Provider source provenance and custom domains

- **Nullable provider hashes:** GoDaddy GitHub imports may return `gitHash: null` on the completed import while `Application.sourceDetails` identifies the exact submitted repository and signed release branch. `scripts/verify-provider-source.mjs` enforces completed operation ID, `GITHUB` import type, exact repository/branch, unchanged signed GitHub branch head, and internal deployment receipt-hash consistency; `scripts/verify-production.mjs` independently confirms `/api/health.release == CANDIDATE`.
- **Custom domain (not configured):** Moving off the platform domain requires attaching the domain in GoDaddy, DNS/SSL Full (strict) configuration, cache bypass rules for `/api/*`, and updating `PUBLIC_ORIGIN`, Discord Activity URL mapping, and `PRODUCTION_URL` as a separately approved change.
