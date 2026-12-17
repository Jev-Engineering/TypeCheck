# Production deployment

Production runs on GoDaddy Node.js Hosting. A release reaches it only through `.github/workflows/deploy.yml`:

PR → `Validate` and review → merge to `main` → `Validate` succeeds on the push to `main` → `Deploy production` (started automatically by that successful run, or by manual dispatch) deploys that exact commit → post-deployment verification.

## Architecture (release source updated 2026-10-17)

| Item | Value |
|---|---|
| GoDaddy app | `TypeCheck`, ID `NODEJS-mxa13say2y`, Node 22, attached to the Web Hosting subscription |
| Production URL | https://mxa13say2y.c24.airoapp.ai (GoDaddy platform hostname, TLS certificate issued by Google Trust Services) |
| Variants | PREVIEW (GoDaddy-login gated) and PUBLISH (production). An upload builds PREVIEW, and `deployment publish` promotes that build to PUBLISH. |
| Supported mechanism | `gddy hosting source github` (unique release branch) → verified import → `gddy hosting deployment publish` → verified deployment provenance. There is no rollback API, so rollback redeploys a known-good commit. |
| Database | GoDaddy managed MySQL shared by PREVIEW and PUBLISH. Its `DB_*` credentials are injected into the runtime only: neither the dashboard ("no manual login") nor the API reveals them, so CI cannot connect to the database. The release backs the database up itself before migrating (see [Backups and restore](#backups-and-restore)). The dashboard's **Export SQL** is not a usable backup: it writes every JSON value as the text `[object Object]`, and its output fails to restore (verified 2026-10-17). |
| Edge / DNS | GoDaddy's own Cloudflare-fronted platform domain. The project's Cloudflare zones contain no record for this app, so there is nothing to change there unless a custom domain is adopted (see below). |
| Discord Activity | URL mapping `/` → production host. `https://1560495911358955540.discordsays.com/api/health` reaches the production process. |
| GitHub link | The app uses `source: GITHUB`. GoDaddy rejects ZIP replacement for a connected repository (HTTP 422). Imports use the linked `Jev-Engineering/TypeCheck` repository with a unique release branch, preserving the connection. The GitHub App has no push webhook; the release workflow explicitly imports and publishes. |

### Why deployment cannot bypass CI

- Production publication runs automatically when `Validate` succeeds on a push to `main`: merging a PR deploys it once CI passes. Pull request runs, other branches and failed or cancelled runs never deploy. Manual `workflow_dispatch` remains available for redeploys and rollbacks.
- Manual dispatch must name a full SHA that is on `main` and has a successful `Validate` push run. The workflow checks both.
- Nothing else can deploy. GoDaddy has no push webhook, and the GoDaddy PAT exists only in the `production` environment, which is restricted to `main`.
- Review remains a process requirement: the repository is public, but main currently has no branch protection or ruleset. Direct pushes still require successful main CI before this deployment workflow runs. The deployment job has `contents: write` only to create release artifact branches; its code never writes main. It uses the short-lived workflow token, not a new credential.

## GitHub configuration

Environment `production` (deployment branch policy: `main`):

| Kind | Name | Purpose |
|---|---|---|
| Secret | `GODADDY_PAT` | Dedicated GoDaddy PAT. Scopes: `hosting.application:read`, `hosting.source:read`, `hosting.source:write`, `hosting.deployment:execute`, `hosting.log:read`. No secret, database, domain or purchase scopes. This is the only secret. |
| Variable | `GODADDY_APP_ID` | `NODEJS-mxa13say2y` |
| Variable | `PRODUCTION_URL` | `https://mxa13say2y.c24.airoapp.ai` |
| Variable | `DISCORD_CLIENT_ID` | Public application ID, used to check the Activity proxy |

Application runtime secrets stay in GoDaddy (Settings → Environment variables, per variant) and are not managed by the pipeline: `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, `DISCORD_BOT_TOKEN`, `CREDENTIAL_MASTER_KEY`, `PUBLIC_ORIGIN`, `JEV_MODEL`, `ACCEPTANCE_APPROVED`. The `DB_*` values are platform-managed. Deployment never changes `ACCEPTANCE_APPROVED`, enforcement or high-impact settings. `MIGRATE_ON_START` stays unset: a release migrates only when the workflow marks it with `"migrate": true` in `release.json`.

To rotate the GoDaddy PAT, create a new token with the scopes above at https://developer.godaddy.com/personal-access-token. Then run `gh secret set GODADDY_PAT --env production -R Jev-Engineering/TypeCheck` (the value is read from a hidden prompt) and revoke the old token.

## What a release does

1. **Provenance.** The candidate must be a 40-character SHA on `main` with a successful `Validate` push run.
2. **Live release.** The workflow reads `/api/health` (`release`, `storage`). For releases that predate release reporting, it falls back to the newest successful GitHub deployment for `production`.
3. **Guard** (`scripts/release-guard.mjs`):
   - A candidate older than the live release is refused unless dispatched with `rollback: true`. For an automatic run this means a newer release is already live (CI runs finished out of order), so the run ends as a successful no-op (`superseded`).
   - A diverged history is refused.
   - Migrations are classified by diffing the `.sql` files in `db/` and `db/mysql/`; other files there are ignored. *Expand-only* means new files that only create tables and indexes, and write rows only into those new tables or `schema_migrations`. Anything else (ALTER, DROP, UPDATE, DELETE, edits to shipped migrations, a migration added for only one of PostgreSQL and MySQL) is *incompatible* and blocks deployment.
   - A forward release with an expand-only migration is marked `migrate`. Rollbacks never are.
4. **Record.** A GitHub deployment is created for the exact candidate SHA (`in_progress`). It links to the run.
5. **Ship.** `scripts/release-source.mjs` creates a fresh `releases/<run>-<candidate>-<migration-mode>` branch at the approved commit, then uses GitHub `createCommitOnBranch` with an expected-head check to add only `release.json` (`commit`, `run`, `migrate`). The commit must be signed, have exactly the candidate as its parent, and preserve every source tree entry except the added metadata file. GoDaddy imports this branch into PREVIEW. The completed operation ID/type, provider source repository/branch and unchanged GitHub branch head must identify that artifact before publishing and after deployment. Provider hashes identify GoDaddy operations, not GitHub commits. A deployment hash returned in the initial publish receipt must match the completed deployment; null import hashes are recorded as unavailable. GitHub identity is bound through the unique signed branch, and runtime identity through the mandatory health verification. The health endpoint reports the original approved candidate, while workflow outputs record the artifact commit and branch. `migrate` is `true` only for an admitted expand-only forward release.
6. **Backup, then migration** (only when `migrate` is `true`). The release migrates itself at startup with the runtime's own `DB_*` credentials, because nothing else can reach the database. Under `GET_LOCK('typecheck:migrate')`, and only if a migration is still pending, it first writes a full backup from one consistent snapshot to `OBJECT_DIR/backups/<time>-pre-migration.sql`, then applies the migration and writes the version receipt last. PREVIEW and PUBLISH starting together therefore back up and migrate exactly once. If the backup fails, nothing is migrated, the release does not start, verification fails and the previous release is redeployed. PREVIEW starts the new code first while the previous release keeps serving on PUBLISH; expand-only schema is compatible with both. CI runs the same path on MySQL 8.0 before a commit is eligible (`scripts/test-backup-databases.mjs`): populate the previous schema, back up and migrate concurrently, restore the backup with the `mysql` client and compare every row byte-for-byte.
7. **Verify** (`scripts/verify-production.mjs`, read-only; up to 10 minutes for the release to appear, plus up to two 3-minute handoff retries):
   - HTTPS works.
   - `/api/health.release` equals the CI commit.
   - The storage marker is unchanged.
   - `/api/ready` is 200 (database plus controller).
   - API and unauthenticated responses are `no-store` and not edge-cached.
   - The page and its release-scoped assets load, and the Discord proxy serves the same release.
   - The published process must become `leader`. If it remains standby, PREVIEW is restarted at most twice. Every production/release process waits 30 seconds before its first election, giving the already-running PUBLISH process (retrying every five seconds) an opportunity to acquire the existing database lock. If PUBLISH still remains standby, verification fails and the guarded rollback path runs. Standby alone does not establish which other process owns the lock.
   - For every shipped release, including one whose publish or verification failed, the run retrieves validated `TYPECHECK_MIGRATION_RECEIPT_V1` messages from GoDaddy logs and reports backup metadata or already-current observations from both variants. Transient CLI errors are retried; missing, malformed, partial or unavailable evidence is explicitly unknown; readiness never substitutes for a backup receipt.
8. **Failure handling.** Platform logs are kept as an artifact after `scripts/diagnostic-logs.mjs` redacts credentials (key/value pairs in JSON, escaped JSON, quoted and unquoted forms, including the short keys `auth`, `pw`, `jwt`, `session` and `sid` as whole words, `Bearer`/`Basic` tokens, URL credentials including an empty user, every cookie in a `Cookie`/`Set-Cookie` header, space-separated `x-…-key`/`-token` headers, Discord tokens and JWTs). It fails closed: an object or array under a sensitive key, or a quoted value whose closing quote is missing because the line was cut, is hidden to the end of the line (to the end of the entry when the object or array opens at the end of a line). Anyone can put text into these logs (an unauthenticated request's path is logged), so every pattern runs in linear time, and the redactor is stopped after 60 seconds per variant; a timeout or any other failure leaves that variant's log empty rather than partly written. The diagnostics step is capped at 10 minutes, and a timeout there still lets the rollback run. Every GoDaddy CLI call has a timeout. If publishing had started, the previous release is redeployed the same way and verified. Rollback is automatic only because the guard admitted no incompatible schema change. The GitHub deployment is marked `failure`, and the run fails.

Concurrency group `production-deploy` serializes releases. A newer queued release replaces an older queued one. A running release, including its migration and cutover, is never cancelled.

## Controller ownership

PREVIEW and PUBLISH share the bot token and database. The existing database connection lock remains the only authority to start Gateway and worker controllers, including recovery of interrupted work. An upload restarts PREVIEW while the previous PUBLISH keeps serving. On publication either process can acquire the lock. Every production or release process now waits 30 seconds before its first election; HTTP starts immediately and remains standby-ready. This adds at most 30 seconds to a cold controller start. Shutdown cancels the delay, drains controllers and only then releases the lock.

The verifier first allows PUBLISH to finish its startup delay. If it is still standby, the workflow restarts PREVIEW at most twice; each restart creates a 30-second election window for the already-running PUBLISH process, which retries every five seconds. No lock is stolen or bypassed. Scheduling, provider restart failures or database outages can still prevent handoff: PUBLISH must actually report leader with ready controllers or verification fails, invoking the existing guarded rollback. A rollback to older code may still lack the delay and fail leadership verification; report that failure instead of claiming recovery. Readiness alone does not establish PUBLISH leadership, and PUBLISH standby alone does not identify the owner. To check manually:

```bash
curl -s https://mxa13say2y.c24.airoapp.ai/api/health   # {"status":"leader",...} expected
```

## Persistent storage

Reference images, the storage marker and pre-migration backups live in `OBJECT_DIR`. GoDaddy's File Manager states that the app directory (`/app`) is rebuilt from code on every deploy and that only `public/assets` and **Private Storage** (`/private`) are durable, so when `/private` exists and `OBJECT_DIR` is unset the app uses `/private/objects` (`defaultObjectDir` in `server/config.ts`). Releases before this change wrote to `./objects`, which deploys discard. Each process creates a random `.storage-id` marker in `OBJECT_DIR`, and `/api/health` reports it. The workflow fails a release whose marker differs from the pre-deployment marker, which means the storage was replaced. The first release on `/private` creates the marker, and later releases prove persistence. The File Manager shows the PREVIEW app's files; whether PUBLISH sees the same `/private` is confirmed by the marker matching across a release.

If a release reports a changed marker, the reference images from before that release are not on the new volume. Restore them from an object backup, or re-upload them through the Activity, before enabling enforcement.

## Cache behaviour

The GoDaddy edge forces `Cache-Control: public, max-age=2678400` on `.js` and `.css`, whatever the app sends. The page therefore references `/r/<commit[0:12]>/…` paths, so every release uses new module URLs. Clients cannot combine cached modules from different releases. The HTML page and all `/api` responses are `no-store` (`cf-cache-status: DYNAMIC`). No purge is needed or possible for the platform domain.

## Rollback

Reverting code does not revert schema. Every shipped migration so far is expand-only (`002_usage` only adds tables), and earlier releases ignore the added tables, so rolling back to any release since `001` is schema-compatible.

1. Find the last good commit: GitHub → Deployments → `production`, or a run summary.
2. Actions → *Deploy production* → *Run workflow*: `commit=<sha>`, `rollback=true`, `reason=<why>`.
3. The guard confirms that the target tolerates the live schema, then ships (never migrating), verifies and records.

Data written by the newer release stays in the database. For example, usage rows written to `usage_attempts` by a newer release are not shown by a release older than `002`, and they reappear when rolling forward. If a future migration is ever incompatible, the guard refuses both the automatic deploy and the rollback. That change then needs a maintenance window: pause enforcement, stop PREVIEW and PUBLISH, back up, migrate, deploy, verify, resume.

## Backups and restore

A migration release with pending migrations writes `OBJECT_DIR/backups/<time>-pre-migration.sql` (mode 600) on the volume of the process that migrated; the run summary names the file, its SHA-256 and the variant. It is plain MySQL SQL: one `CREATE TABLE` per table, then one `INSERT` per row, with every value hex-encoded so JSON, text and binary data survive exactly. It contains guild settings and encrypted guild credentials, so keep any copy private.

To check a backup, download it from the dashboard's **Files** page (**Private Storage** → `objects/backups/`), compare its SHA-256 with the run summary, and load it into a disposable MySQL:

```bash
sha256sum 2026-…-pre-migration.sql
docker run -d --name restore-check -e MYSQL_ROOT_PASSWORD=local-only -e MYSQL_DATABASE=typecheck mysql:8.4
docker exec -i restore-check mysql -uroot -plocal-only typecheck < 2026-…-pre-migration.sql
docker exec restore-check mysql -uroot -plocal-only typecheck -e "SELECT version FROM schema_migrations"
docker rm -f restore-check
```

To restore production, load the same file with **Import SQL** (Settings → Hosted Database). It drops and recreates each table it contains; tables added by later migrations are left in place and the next release re-applies their migrations.

Restoring into production overwrites newer data and can replay moderation state. Follow OPERATIONS.md (pause enforcement, no Gateway until the action ledger is reconciled) and do it only as a deliberate incident action. Reference-image files are not in the SQL dump. The dashboard's **Files** page is the only way to copy them out.

## Manual operations

```bash
export GDDY_PAT=…            # same scopes as the CI token; never commit it
gddy hosting app status  --app-id NODEJS-mxa13say2y
gddy hosting deployment list --app-id NODEJS-mxa13say2y
gddy hosting log list --app-id NODEJS-mxa13say2y --variant PUBLISH --limit 100
PRODUCTION_URL=https://mxa13say2y.c24.airoapp.ai DISCORD_CLIENT_ID=1560495911358955540 node scripts/verify-production.mjs
```

## Troubleshooting

| Symptom | Check |
|---|---|
| Deploy job skipped | Was `Validate` a successful **push** run on `main`? PR runs never deploy. |
| `no successful Validate push run on main` | Dispatch named an unvalidated or non-main commit |
| `candidate_older_than_live_release` | A newer release is live. Use `rollback: true` deliberately. |
| `migration_requires_maintenance_window` | The migration is not expand-only. Follow the incompatible-migration procedure above. |
| `release not serving` on a migration release | The release backs up before migrating. Check the PREVIEW log for `operational_error` during startup (for example a full or read-only volume); nothing was migrated. |
| `no database_migration log line found` (warning) | Platform logs lagged or rotated. The backup is still listed on the **Files** page → **Private Storage** → `objects/backups/`. |
| `AUTH_REQUIRED` from `gddy` | The PAT is missing one of the scopes above, or has expired |
| Source or receipt mismatch | Do not publish (or accept a published result). Inspect the operation ID, provider repository/branch, signed branch head and provider receipt; never substitute the current main head. |
| Import or publish `FAILED` | `deployment-diagnostics-<run>` artifact. GoDaddy build output is in the PREVIEW log. |
| `release not serving before timeout` | Startup failure on PUBLISH (for example `migration_002_required` or a missing secret). Check the PUBLISH log. |
| `object storage persisted` failed | The volume was replaced. See Persistent storage. |
| PUBLISH stays `standby` after handoff | Another process holds the lock. Check that only PREVIEW/PUBLISH use this bot and database. |

## Custom domain (not configured)

Production uses the platform hostname. Moving to a custom hostname on Cloudflare means:
- attaching the domain in GoDaddy (`gddy hosting domain attach`)
- adding the `_acme-challenge` CNAME and the A record GoDaddy returns, DNS-only first, then proxied with SSL mode Full (strict)
- cache rules that bypass `/api/*`
- updating `PUBLIC_ORIGIN`, the Discord Activity URL mapping and `PRODUCTION_URL`

That is a separate, user-approved change.

## Repository release artifacts

For a source-hash mismatch, the **Inspect hosting source** workflow performs only GET requests for an existing import ID. It reports source configuration and import provenance directly from the official API, without changing source or publishing. Its allowlisted output excludes secrets and application logs. The release job also records the completed import's provenance before comparing hashes.

The provider's documented import schema accepts `repositoryFullName` and `branch`, not a commit SHA. A unique branch prevents a later main push from changing the selected source. Release branches are never force-updated or automatically deleted; retain them and the workflow outputs for audit. A collision fails closed. Re-running a workflow uses a new run attempt and therefore a fresh branch. A rollback creates the same kind of artifact from the guarded previous candidate with `migrate: false`, and keeps the same source and receipt checks.

Release metadata remains separate from application changes, equivalent to the former archive overlay. GitHub's expected-head mutation and signed commit are verified before contacting the provider. Provider writes are not blindly retried; import/deployment polling uses their returned IDs. An ambiguous write failure requires reconciliation before another attempt.

References: [GoDaddy source import schema](https://developer.godaddy.com/en/docs/references/rest/hosting/create-source-import), [pinned CLI GitHub import command](https://github.com/godaddy/cli/blob/v0.2.29/rust/src/hosting/source/github.rs), [GitHub signed commit mutation](https://docs.github.com/en/graphql/reference/commits#createcommitonbranch).

### Nullable provider hashes

A direct read-only REST inspection on 2026-10-17 confirmed that completed GitHub import `github-9mfjl08x9jVUXoyaN1FYJ` reports `gitHash: null`, while `Application.sourceDetails` identifies the exact submitted release branch and repository ([inspection run](https://github.com/Jev-Engineering/TypeCheck/actions/runs/39035643347)). Null is not a matching hash. The release requires completed operation identity, GitHub import type, exact provider repository/branch, and the still-unchanged signed artifact branch head; the production verifier then requires the approved candidate in health. A provider hash is recorded separately from the GitHub source hash; it is not evidence that those hashes are equal. A hash that changes between the publish receipt and completed operation fails. Missing source configuration, wrong branches, wrong operation IDs, incomplete operations and concurrent ref changes fail. Provenance output records GitHub source identity, provider hash (or null), and whether a provider receipt hash was available and verified.

Live run [39036149146](https://github.com/Jev-Engineering/TypeCheck/actions/runs/39036149146) also established that deployment `gitHash` is a different identity from the GitHub artifact commit: the requested runtime commit was served, but the provider deployment hash differed. The conservative comparison triggered rollback, which restored the previous runtime commit with the same storage marker. Deployment hashes are now compared only within the provider operation (initial publish receipt versus completion), never to the unrelated GitHub hash. The exact GitHub branch and runtime candidate checks remain mandatory.

### Migration receipt transport

Startup emits a plain-text `TYPECHECK_MIGRATION_RECEIPT_V1 ` prefix followed by JSON with `event`, candidate `release`, `mode` (`migration` or `schema_check`), `applied` versions and `backup` (null when no changes were needed). This avoids relying on hosting processors preserving arbitrary structured JSON fields. The retriever accepts this envelope (including an `[INFO]` prefix) and legacy intact JSON, validates types, safe filenames, SHA-256, counts and timestamps, and outputs only allowlisted operational metadata. A non-migrating startup emits `mode: schema_check` only after the existing required-schema assertion succeeds; it reports no applied migrations and no backup. The workflow retrieves receipts even when the release has no schema changes, without enabling migration or creating a backup. Legacy receipts without a mode remain readable as migration attempts. Database contents and arbitrary log fields are never included. Actual backup creation, permissions, migration locking and failure behavior are unchanged.

Each of at most 12 polls fetches at most 500 STDOUT entries per variant, with a 30-second command timeout and a 1 MiB parser limit. Polls are 15 seconds apart, with no pause after the last one; after a failed publish or verification only two polls run before diagnostics and rollback. Truncated, missing or invalid evidence cannot confirm a backup. A valid backup receipt takes precedence over an already-current starter; already-current status requires observations from both variants and describes only those observed starts, not historical migrations. The receipt step remains optional and reports unknown on failure. No new backup or production migration is forced merely to test retrieval.

The manual **Inspect hosting source and runtime** workflow accepts an optional `log_since` UTC timestamp. It reads the official log API and reports field names and counts of framed, collapsed and JSON messages, without raw messages or customer data. This distinguishes provider transformations from CLI parsing. CI separately tests receipt parsing, bounded handoff, and real MySQL backup-before-migration plus byte-for-byte restoration; live deployment verifies the production controller and available receipts.

## Pack-enabled release compatibility

This version requires additive migration **004**, after 001–003, for saved prompt definitions and import receipts. Follow existing backup-before-migration, migration lock, readiness and release procedures. Existing installations retain their references/rules/settings and seeding behavior. Older application code can ignore the two new tables; do not drop them during application rollback. No production deployment, migration or paid evaluation is authorized by code publication. [Pack format/operations](MODERATION_PACKS.md).
