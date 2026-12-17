# Validation record

This record separates **verified automated local and CI validation** from **unverified operator-authorized live acceptance**. Automated checks use mocked Discord/Jev transports, synthetic fixtures, disposable loopback databases, and offline browser harnesses; they never authorize production enforcement or establish measured provider accuracy. **`ACCEPTANCE_APPROVED` remains `0`.**

## Current validation status (Waves 0–8 · December 2026)

### Automated local and CI verification scope

The active GitHub Actions `Validate` workflow (`.github/workflows/ci.yml`) and local validation commands execute the following checks:

| Category | Commands / scripts | Verified scope |
|---|---|---|
| Hygiene & formatting | `node scripts/check-formatting.mjs`, `node --test scripts/check-formatting.test.mjs` | LF line endings across source, scripts, SQL, config, and workflows (exempting immutable `db/002_usage.sql` and `db/mysql/002_usage.sql`) and top-of-file TypeScript imports. Replaces the removed `scripts/format-source.mjs`. |
| Supply chain & dependencies | `npm ci`, `npm audit --audit-level=high`, `node scripts/review-dependencies.mjs`, `node --test scripts/ci-supply-chain.test.mjs` | Zero new npm runtime dependencies across Waves 0–8; 96 locked package entries with allowlisted licenses (`evidence/dependency-licenses.json`); `zod` override (`^4.6.6`); SHA-pinned GitHub Actions, `ubuntu-24.04` runners, job timeouts, dynamic `metafile: true` SDK notices (`scripts/bundle-sdk.mjs`), Docker runtime stripping, and checksum verification (`data/scams/SHA256SUMS`, `docs/assets/packs/SHA256SUMS`, generated `starters/SHA256SUMS`). |
| Typecheck & build | `npm run check`, `npm run build` | Strict TypeScript compilation across `server/`, `shared/`, `activity/`, `tests/`; esbuild browser bundle of `@discord/embedded-app-sdk` into `dist/activity/vendor/discord-sdk.js` with dynamically generated `THIRD_PARTY_NOTICES.txt`. |
| Unit, HTTP, Gateway, worker, primitives, multimodal & Packs v2 tests | `npm test` (`tests/*.test.ts`) | Offline suites covering core domain, `Vault` / HTTP hardening, OAuth PKCE S256 & `__Host-` cookies, `TRUST_PROXY_HOPS`, PostgreSQL/MySQL lock & parity contracts, Discord REST throttling & Gateway v10, worker resilience & zero-retention payload stripping, policy precedence, historical scans, modular `server/routes/*` & `activity/src/pages/*`, Jev 1.16 LTS transport (`zstd`, US/OpenRouter routing, `isJevCredentialError`, model comparison CLI), single-state batching, `score`/`choice`/`box`/`confidenceGate`, multimodal whole-message `state` (4 attachments + overflow fallback, embeds, same-guild `repliedTo`, 262K budget guardrail, guild exemplars), calibration histograms, and Moderation Packs v1/v2. |
| Release, script & benchmark checks | `node --test scripts/release-guard.test.mjs scripts/release-source.test.mjs scripts/migration-receipt.test.mjs scripts/hosting-handoff.test.mjs scripts/redact-logs.test.mjs scripts/verify-production.test.mjs scripts/preview.test.mjs scripts/kaggle-benchmark.test.mjs`, `python3 scripts/benchmark_costs_test.py`, `node scripts/validate-text-dataset.mjs` | Expand-only migration classification (`001`–`005`), signed release-branch metadata, migration receipt extraction, log secret redaction, production verifier handoff, offline preview routes, text dataset integrity, and offline benchmark/pricing arithmetic. |
| PostgreSQL 16 integration | `scripts/test-postgres.mjs`, `scripts/test-hash-databases.mjs`, `scripts/test-historical-persistence.mjs`, `scripts/test-onboarding-databases.mjs`, `scripts/test-pack-persistence.mjs`, `scripts/test-cost-databases.mjs` | Disposable `postgres:16` schema migrations (`001`–`005`), optimistic locking, guild isolation, exact-hash persistence, historical scan durability, onboarding receipts, pack persistence, cost-ledger upgrades, cursor pagination, and retention cleanup. |
| MySQL 8.0 integration & recovery | `scripts/test-mysql.mjs`, `scripts/test-mysql-startup.mjs`, `scripts/test-mysql-tls.mjs`, `scripts/test-hash-databases.mjs`, `scripts/test-historical-persistence.mjs`, `scripts/test-onboarding-databases.mjs`, `scripts/test-pack-persistence.mjs`, `scripts/test-cost-databases.mjs`, `scripts/test-backup-databases.mjs` | Disposable `mysql:8.0` migrations (`001`–`005`), named-lock leadership & migration recovery, startup refusal/opt-in migration, TLS verification, and streaming `backupMySql` dump + byte-for-byte `mysql` restore before pending migrations. |
| Isolated Compose & runtime image security | `scripts/test-compose.mjs`, pinned Trivy container & lockfile scans (`aquasec/trivy@sha256:2416d1f74045b57274df1a340eee6b510cacd73c66a6ccb8da092b117eb7d222`) | Digest-pinned `node:22-alpine3.24` build/runtime image (superseded the October 2026 Debian 43-CVE blocker), non-root execution, runtime stripping (`dist/tests`, `.js.map`, build tools, `@discord/embedded-app-sdk`), loopback Compose backup/restore drill, and zero unresolved HIGH/CRITICAL Trivy findings. |
| Offline UI preview & Playwright smoke | `scripts/preview.mjs`, `scripts/browser-smoke.py`, `scripts/channel-picker-browser.mjs`, `scripts/onboarding-browser.py`, `scripts/pack-browser.py` | Synthetic desktop and mobile (`390px`) light/dark layout checks, zero `innerHTML` rendering, accessibility landmarks/focus/modals, Cost & Usage calibration histograms, primitives/multimodal editors, and Packs v1/v2 workflows against fake transports. |

### Repository hygiene & deployment workflow status

- **Repository hygiene (Wave 0):** Committed binary/generated `starters/*.typecheck.json` packs (now built on demand via `node scripts/build-starter-packs.mjs` and uploaded as CI artifacts), internal scratch logs (`evidence/claude-*`), stale theme prompt drafts (`planning/typesafe_theme/PROMPT.md`), raw historical Trivy JSON/build logs, and the obsolete `scripts/format-source.mjs` script were removed from Git tracking (earlier commits remain in Git history).
- **CI-gated deployment:** Hosted CI (`Validate`) is active on pushes and pull requests. Production GoDaddy deployment (`.github/workflows/deploy.yml`) triggers automatically via `workflow_run` only after a successful `Validate` run on a push to `main` (never from pull requests or other branches), while `workflow_dispatch` remains available for explicit redeploys and guarded rollbacks. See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

### Unverified operator acceptance gates (still open)

Automated software and CI passes do **not** close the following operator-authorized gates from [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md):

1. **Live Discord & Activity soak acceptance:** Real Discord Activity iframe launch/OAuth/renewal, live role revocation, Gateway v10 ingestion/reconnect/resume under real channel traffic, Message Content intent behavior, consenting test-account moderation sanctions, rate-limit handling, and sustained live soak operation.
2. **Representative paid `jev-1.16.0` accuracy acceptance:** Paid evaluation against representative, human-adjudicated tuning and held-out datasets for reference matching, image content analysis, native text moderation, `score` rubrics, `choice` taxonomies, `box` localization, and multimodal whole-message context using operator-authorized keys (`npm run evaluate`, `npm run evaluate:content`, or Activity calibration). Synthetic fixtures (`fixtures/`) and the 33 owner-reviewed positive scam references (`data/scams/`) cannot establish production false-positive or false-negative bounds.
3. **Production hosting, TLS, and off-host DR sign-off:** Independent verification of target hosting configuration, TLS chain/proxy headers (`TRUST_PROXY_HOPS`), off-host encrypted backup/restore drills, retention/privacy notices (including separate consent track `#49`), and independent security/operations sign-off.
4. **Enforcement attestation:** `ACCEPTANCE_APPROVED` remains `0` in `.env.example` and by default in code; enabling production automatic enforcement requires explicit operator attestation after all applicable gates pass.

---

## Historical validation archive (October 2026)

> **Historical archive note:** The dated entries below are preserved verbatim as historical evidence from initial v0.1.0 feature development (October 15–17, 2026). Earlier notes mentioning the Debian Trixie 43-CVE image blocker, "Hosted CI has not been executed", "86 locked package entries", or "manual workflow dispatch required for deployment" were superseded by PR #8 (Alpine `node:22-alpine3.24` remediation), active CI execution, `mysql2` / lockfile updates (96 entries), `workflow_run` auto-deploy, and Waves 0–8 summarized above.

### Cost analytics integration readiness — October 16, 2026

PR #3 updated onto `main` at `72fb4ad`, preserving Standard/Strict/custom thresholds, configured review routing, exact normalized-hash evidence, and the pinned Alpine runtime. Local check/build and 227 automated tests passed, along with 22 offline browser checks (`evidence/cost-integration-*`) and disposable PostgreSQL/MySQL `test-cost-databases.mjs` runs (30 assertions per engine; `evidence/cost-*`).

### CI image remediation — October 16, 2026

PR #8 replaced the Debian build/runtime base (which had failed the Trivy HIGH/CRITICAL gate with 43 high Debian findings across 8 CVEs) with digest-pinned official `node:22-alpine3.24` (`sha256:0a7108bf6c7bf5de370ffb1a3ed6be93d405b43ff159f681a8d18c0e2bc2e402`) and `apk upgrade --no-cache`. Local validation passed build, 164 tests, non-root smoke checks, and the pinned Trivy scan with **0 high/critical OS or Node-package findings** (raw historical Debian/Alpine Trivy JSON dumps were pruned from Git in repo hygiene; retained in Git history).

### Configurable review threshold & match thresholds — October 16, 2026

Issues #6 and #9 validated Standard (0.70) / Strict (0.90) / Custom threshold defaults, configurable `thresholds.review` fallback routing, inclusive action floors, and SQL JSON key-order preservation (`evidence/review-threshold-*`, `evidence/match-threshold-*`; 164–211 passing tests across integration checkpoints, 18 offline desktop/mobile browser checks).

### MySQL port validation — October 16, 2026

Branch `feat/mysql-store` validated MySQL 8.0.46 parity alongside PostgreSQL 16 (`evidence/mysql-*`): 155 unit/HTTP tests, 104 `test-mysql.mjs` assertions, `test-mysql-startup.mjs`, `test-mysql-tls.mjs`, clean `npm ci --omit=dev && npm run build`, and 96 reviewed lockfile license declarations (`evidence/dependency-licenses.json`). Pre-merge Docker follow-up removed build tools from the Docker runtime (`evidence/mysql-runtime-review.json`).

### Exact normalized-image hash layer (issue #7) — October 16, 2026

Validated compatible normalized-JPEG SHA-256 precheck before Jev (`evidence/hash-*`), including `test-hash-databases.mjs` on PostgreSQL 16 and MySQL 8.0.46, isolated Alpine Compose drill (`evidence/hash-main-sync-*`), and zero high/critical Trivy findings after merging PR #8's Alpine base.

### Early v0.1.0 baseline & Compose drill — October 15–16, 2026

Earlier authoring and initial PostgreSQL/Compose drill outputs remain archived in `evidence/validation-authoring.txt`, `evidence/local-validation.json`, `evidence/current-tests.tap`, `evidence/postgres-validation.txt`, `evidence/container-drill.txt`, `evidence/container-validation.json`, `evidence/container-result.json`, and `evidence/security-summary.json` (which records the superseded pre-Alpine Debian scan).

### Native text repository validation — October 17, 2026

See [evidence/issue39-validation.md](evidence/issue39-validation.md) for 320 software tests, 32 offline browser checks, isolated PostgreSQL/MySQL and Compose recovery/restore results, dataset provenance, and remaining external acceptance.

### Agent onboarding (issue #44) — October 17, 2026

See [evidence/issue44-validation.md](evidence/issue44-validation.md) for check/build/tests, PostgreSQL/MySQL rollback/concurrency/receipts, desktop/mobile screenshots, unsupported-browser fallback, native Chrome WebMCP evidence, and remaining live gates.

### Reusable moderation packs — October 17, 2026

See [docs/PACK_VALIDATION.md](docs/PACK_VALIDATION.md) for local test commands, isolated PostgreSQL/MySQL persistence, offline UI workflow/screenshots, and limitations. Wave 7b extended Moderation Packs to v2 (`typecheck-pack-v2`) with full v1 backward compatibility under `tests/wave7b-packs-v2.test.ts`.
