<!-- showcase:banner:start -->
<p align="center">
  <img src="docs/images/banner.png" alt="TypeCheck by Jev Engineering" width="100%">
</p>
<!-- showcase:banner:end -->

<!-- showcase:nav:start -->
**Jev Engineering** · [All repositories](https://github.com/Jev-Engineering) · [Docs](docs/) · [Contributing](https://github.com/Jev-Engineering/.github/blob/main/CONTRIBUTING.md) · [Security](https://github.com/Jev-Engineering/.github/blob/main/SECURITY.md)
<!-- showcase:nav:end -->

# TypeCheck

*Formerly Jev Image Guard.* Text, image, and multimodal moderation for Discord, powered by Jev 1.16 LTS (`jev-1.16.0`).

**Version 0.1.0 · implementation candidate · December 17, 2026**

A Discord moderation bot and embedded management Activity supporting:

- **Image reference matching** (`individual`, `group`, `any_match`, plus opt-in `any_image`): compatible normalized-image SHA-256 precheck before Jev comparison, single-state batched comparisons with cross-rule `(referenceId, mode)` deduplication, per-action threshold floors, and selective second verification.
- **Image-content analysis** (`content`, `image-content-v1`): reference-free administrator-defined policies with readability and context gates, strict `image_only` vs. `posting_message` batch partitioning, optional diagnostic `box` localization, and curated guild exemplars.
- **Opt-in native text moderation** (`text`, `message-text-v1`): analyzes the complete message directly over Jev's JSON API without image rendering or OCR. **Starts disabled** (`textModerationEnabled: false`), requires explicit server-manager configuration, separate text calibration approval, and existing enforcement gates.
- **Full Jev 1.16 LTS primitives** (`jev-1.16.0`, LTS through December 16, 2028; legacy `jev-1.14.0` and `jev-1.13.0` retained for pinned upgrades): `noul` probabilities, graduated `score` severity rubrics (2–10 levels), multi-class `choice` taxonomies (2–255 categories with per-category `reviewChannelId` routing and fallback), model-gated diagnostic `box` localization (SVG overlays in Test preview, numeric coordinates in logs), and `confidenceGate` routing uncertain assessments to `low_confidence` human review.
- **Opt-in multimodal whole-message context** (`multimodal-state-v1`): single-state evaluation combining up to 4 normalized attachments (with per-attachment overflow fallback beyond 4), posting text, transient sanitized Discord embeds (`embedModerationEnabled`), strict same-guild speaker-isolated `repliedTo` context (`replyContextEnabled`), curated guild exemplars (`exemplarsEnabled`, up to 4 positive/negative library references bound into approval fingerprints), and opt-in 262K long-context mode (`longContextEnabled`, `TypeSafe-Danger-Zone-Long-Context`).
- **Portable Moderation Packs v2** (`typecheck-pack-v2`) with 100% backward compatibility for `typecheck-pack-v1`, including `score`/`choice`/`box`/`confidenceGate`/`exemplars` export/import, `choice_review` channel bindings, and the curated `jev-1.16-moderation-suite-v2` starter pack.
- **Cost & Usage analytics & calibration dashboards**: guild-scoped attempts, reported input tokens, operator-entered revisioned pricing with Jev 1.16 reference templates (`$0.042/M` standard global, `$0.021/M` launch promo through Dec 31, 2026, US regional `1.1x` `$0.0462/M` / `$0.0231/M`, `$0` output — never a provider invoice), single-state batching savings (`batchedAttempts`, `estimatedCallsSaved`, `averageBatchSize`), `analysisKind` breakdown, and probability/confidence calibration histograms. See [cost accounting](docs/COSTS.md) and [API](docs/API.md).
- **Zero raw user content retention**: submitted message text, embeds, and replied-to content exist transiently in memory only; defense-in-depth stripping removes `content`, `embeds`, and `repliedTo` in both `Worker.ingest` and `SqlStore.enqueue`, persisting only non-reversible SHA-256 digests (`textDigest`, `embedDigest`, `replyDigest`).
- **Separate consent track (`#49`)**: independent voluntary choices for TypeSafe review/debugging and CompleteTech LLC model-training consent are tracked separately under issue `#49` and remain unimplemented/off here; moderation operates with both off.

**Live operator acceptance remains open (`ACCEPTANCE_APPROVED=0`).** Type checking, the official SDK bundle, automated unit/HTTP/Gateway/worker/primitives/multimodal/packs tests, isolated PostgreSQL 16 and MySQL 8.0 integration harnesses, offline Compose recovery/restore drills, Trivy Alpine/lockfile scans, and offline Playwright checks pass in automated validation and CI. Real Discord/Activity soak testing, representative paid `jev-1.16.0` accuracy acceptance, and independent operational/security sign-off remain open; keep `ACCEPTANCE_APPROVED=0` until all operator gates in [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md) pass. See [VALIDATION.md](VALIDATION.md) for current validation status and historical records.

## Included implementation

| Area | Implementation |
|---|---|
| Bot | Gateway v10 ingestion, message create/edit handling, partial refetch filter, transient embeds & same-guild `repliedTo`, reconnect/resume, durable SQL jobs, REST actions |
| Jev transport | Zero-dependency `server/jev.ts` (`JevClient`) with Jev 1.16 LTS (`jev-1.16.0`), `node:zlib` `zstd` (`ZSTD_c_windowLog <= 23`), global/US (`1.1x`)/OpenRouter routing, SSRF allowlist, 32 MiB/2 MiB caps, single-state batching, and 262K long-context budget guardrails |
| Matching & primitives | Versioned exact normalized-image SHA-256 precheck, `noul`, `score` (2–10 levels), `choice` (2–255 categories), diagnostic `box` localization, `confidenceGate`, per-action threshold floors, selective second verification, side-by-side model comparison |
| Rules | `individual`, `group`, `any_match`, `any_image`, `content`, `text`, `score`, `choice`; deterministic priority; at most one user sanction per message |
| Actions | Log only (`none`), `review` (with per-category `reviewChannelId` fallback), `delete`, `warn`, `timeout`, `kick`, `ban`; optional message deletion alongside a user sanction |
| Architecture | Modular HTTP routers (`server/routes/*`) and modular native-TypeScript Activity pages (`activity/src/pages/*`) with zero `innerHTML` sinks |
| Activity | Overview, Cost & Usage + calibration histograms, Moderation packs v1/v2, Reference library, Rules & tests (primitives, multimodal, box SVG overlay, model compare), Logs, Permissions, Settings, Agent setup (`/setup`) |
| Security | Live Discord authority (`owner`/`administrator`/`manageGuild` + delegated capabilities), guild isolation, AES-256-GCM + HKDF `Vault`, PKCE S256 browser OAuth + `__Host-` cookies, pinned CSP `frame-ancestors`, `TRUST_PROXY_HOPS` right-to-left XFF, zero raw user content retention |
| Persistence | PostgreSQL 16 and MySQL 8.0.16+ parity, expand-only migrations `001`–`005` (`005_indexes_and_precision.sql`), streaming `backupMySql`, private filesystem object storage, durable action ledger |
| Delivery | Pinned Alpine `Dockerfile`, Compose, SHA-pinned CI (`Validate`) + CI-gated GoDaddy auto-deploy (`Deploy production`), `release-guard.mjs`, synthetic fixtures, offline preview |

### Deliberate stack choices

Node.js 22 (`>=22.13.0`) and strict TypeScript; native HTTP, WebSocket, `node:zlib` `zstd`, and browser DOM APIs (zero `innerHTML`); PostgreSQL (`pg`) or MySQL (`mysql2`); native image normalization (`sharp`); and the official Discord Embedded App SDK bundled with `esbuild`. No separate Redis server is required because durable jobs, throttling, locks, and idempotency records live in the selected SQL database. The Activity is modular native TypeScript (`activity/src/pages/*`) rather than React. Jev uses its documented HTTP protocol directly via TypeCheck's zero-dependency `server/jev.ts` (see the `@typesafe-ai/sdk` ADR in [docs/RESEARCH.md](docs/RESEARCH.md)).

## Install and run

Server owners and members with live Discord **Administrator or Manage Server** can connect and complete TypeCheck setup immediately after installation. No separate TypeCheck role grant is needed. Other members need explicit delegated access. These permissions are checked live; losing Manage Server removes automatic management access. See [docs/PERMISSIONS.md](docs/PERMISSIONS.md).

Requirements: Node.js 22.13 or later, npm, a PostgreSQL 16 or MySQL 8.0.16+ database, a Discord application/bot, a TypeSafe (or compatible OpenRouter) API key, and an HTTPS origin reachable by Discord's Activity proxy. Do not request the bot's Administrator permission.

```bash
cp .env.example .env
# Fill Discord credentials, database URL (or DB_*), PUBLIC_ORIGIN, JEV_MODEL=jev-1.16.0, and a generated master key.
npm ci
npm run build
npm test
npm run migrate
npm start
```

The final two commands require configured environment variables (optionally loaded from `.env`) and a reachable database. Existing installations require expand-only migrations through **005** (`db/005_indexes_and_precision.sql` / `db/mysql/005_indexes_and_precision.sql`). Detailed application registration, Activity URL mapping, permissions, and onboarding are in [docs/SETUP.md](docs/SETUP.md).

**Dependency lock:** `package-lock.json` freezes all **96** resolved package entries (including `@discord/embedded-app-sdk` override `zod: "^4.6.6"` resolving `zod@4.6.7`, and `sharp@0.35.5`) with zero new runtime dependencies added across Waves 0–8. Controlled builds and CI use `npm ci`, `npm audit --audit-level=high`, `node scripts/review-dependencies.mjs`, and `node scripts/check-formatting.mjs`. Native-library notices and dynamic SDK notice generation are documented in [docs/DEPENDENCIES.md](docs/DEPENDENCIES.md).

### Docker Compose

```bash
cp .env.example .env
# Fill .env. Use a generated URL-safe hexadecimal POSTGRES_PASSWORD.
docker compose up -d db
docker compose build app
docker compose run --rm app node dist/server/migrate.js
docker compose up -d app
```

Compose publishes the app/database on loopback only. Put an HTTPS reverse proxy in front of the app, set `PUBLIC_ORIGIN` accordingly, and set `TRUST_PROXY_HOPS` to the exact number of trusted proxy hops (`0` ignores `X-Forwarded-For`). Use `NODE_ENV=production` for hosted operation, and keep `ACCEPTANCE_APPROVED=0` until all acceptance gates pass. Only one elected process runs Gateway/worker per database/bot; other instances serve HTTP/API in `standby`.

## First-server workflow

Open the Activity from a guild (or sign in at `/setup` as a server manager), connect, select monitored text/announcement channels, and add a Jev API key under Settings. Configure optional Jev 1.16 routing (`jev-1.16.0`, `global` vs. `us` `1.1x` vs. `openrouter`, `zstd` compression) and any opt-in features (`textModerationEnabled`, `scoreRulesEnabled`, `choiceRulesEnabled`, `boxLocalizationEnabled`, `embedModerationEnabled`, `multimodalStateEnabled`, `replyContextEnabled`, `exemplarsEnabled`, `longContextEnabled`, `confidenceGate`).

- **Text & structured primitives:** Preview/customize starters in **Rules & tests** (`text-starters`, `score-starters`, `choice-starters`, `content-presets`), test pasted samples, uploaded images, library selections, or authorized same-guild message links, and optionally compare models side-by-side (`POST /rules/{id}/compare-model`) before migrating models.
- **Moderation packs:** Open **Moderation packs** to import reviewed scam references, editable image-analysis starters, combined setups, custom templates, or the Packs v2 `jev-1.16-moderation-suite-v2` starter. Always preview, resolve conflicts and channel/role mappings, test labeled samples, and have a server manager approve the current fingerprint before enabling automatic enforcement.

New installations start with no monitored channels and enforcement off. Kick/ban additionally require `highImpactEnabled` and second verification. Closing the Activity does not stop the backend. An explicit `any_image` rule is a separate opt-in policy and does not call Jev. Semantic matching remains review-only. See [docs/MATCHING.md](docs/MATCHING.md).

## Local UI preview

```bash
npm run compile
npm run preview
# Open http://127.0.0.1:4173 in a local browser.
```

This separate, loopback-only preview uses synthetic data and a fake SDK. It cannot authenticate to Discord, call Jev, modify production data, or execute moderation, and is never imported into the production server.

## Validation commands

```bash
node scripts/check-formatting.mjs
npm run check
npm run build
npm test
# Dedicated migrated test database only; never a production database:
TEST_DATABASE_URL=postgresql://... ALLOW_DATABASE_TESTS=true npm run test:postgres
TEST_DATABASE_URL=mysql://... ALLOW_DATABASE_TESTS=true npm run test:mysql
# Actual provider calls, charged to your key; still require live acceptance:
TYPESAFE_EVAL_KEY=... npm run evaluate -- --model jev-1.16.0 --batch fixtures/manifest.json
```

The live evaluation CLIs load `.env` only when present; supply `TYPESAFE_EVAL_KEY` through your shell or secrets manager, never a committed file. Synthetic fixtures are starting benchmarks, not evidence of production accuracy. See [VALIDATION.md](VALIDATION.md), [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md), and [docs/MATCHING.md](docs/MATCHING.md).

## Project map

```text
activity/             Embedded Activity UI, legal pages (/terms, /privacy), fonts, styling
  activity/src/pages/ Modular Activity views (overview, library, rules, costs, packs, historical, logs, permissions, settings, setup)
server/               Gateway, REST, HTTP, worker, Jev client, primitives, multimodal, policy, packs, storage
  server/routes/      Modular API routers (auth, context, static, settings, images, rules, analytics, logs, scans, onboarding, packs)
shared/               Zero-Node domain types, parsers, Jev model catalog, primitives, multimodal, analytics, packs
db/                   PostgreSQL expand-only migrations 001–005 plus MySQL parity in db/mysql/
scripts/              SDK bundler, dependency/format guards, isolated preview, database/Compose/browser/deploy scripts
tests/                Unit, native-decoder, HTTP, Gateway, worker, primitives, multimodal, and Packs v2 suites
fixtures/             Original synthetic image, content, and text evaluation datasets
data/scams/           Default owner-reviewed scam references and original SHA256SUMS
starters/             Build instructions for generated .typecheck.json starter packs (built in CI, not committed)
assets/               Showcase icons, social preview, and asset prompts
evidence/             Archived local validation outputs and offline browser screenshots
.github/              SHA-pinned CI (Validate), CI-gated GoDaddy auto-deploy (Deploy production), and hosting inspection workflows
docs/                 API, security, operations, deployment, dependencies, costs, matching, primitives, packs, and research guides
```

No user credentials, `node_modules`, or private Discord data are committed. The source lives in [Jev-Engineering/TypeCheck](https://github.com/Jev-Engineering/TypeCheck); production releases are deployed only by the CI-gated workflow described in [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md). TypeCheck is released under the [MIT License](LICENSE).

New guilds receive the [33 starter scam references](data/scams/README.md) on first authorized sign-in (asynchronously after auth reply so sign-in never times out). Server managers can edit or delete them; no moderation rules are enabled automatically. See [docs/MODERATION_PACKS.md](docs/MODERATION_PACKS.md).

## MySQL and GoDaddy Node.js Hosting

`DATABASE_URL=mysql://...` selects MySQL; `postgres://...` and `postgresql://...` select PostgreSQL. Without `DATABASE_URL`, the server accepts GoDaddy's `DB_HOST` (hostnames, IPv4, or bare/bracketed IPv6 literals), `DB_PORT`, `DB_NAME`, `DB_USER`, and `DB_PASSWORD`. Remove any stale PostgreSQL URL when using `DB_*`. Credentials belong in the hosting secret manager.

Set `MIGRATE_ON_START=1` only for an explicitly authorized first boot without a release step, then turn it off; production GoDaddy deploys use CI-admitted `release.json` expand-only migrations with streaming pre-migration MySQL backups (`server/backup.ts`). MySQL must be `8.0.16+`; MariaDB is rejected. `DB_SSL=1` enables certificate and host verification; `DB_SSL_CA` optionally supplies a PEM CA. Non-leaders serve HTTP/API in `standby` while retrying election; only the winner runs Gateway/worker. See [docs/SETUP.md](docs/SETUP.md), [docs/OPERATIONS.md](docs/OPERATIONS.md), and [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Matching, content, text, multimodal, and packs guides

- **Reference matching & thresholds:** [docs/MATCHING.md](docs/MATCHING.md) — exact normalized-image SHA-256 precheck, single-state reference batching, Standard (0.70) / Strict (0.90) / Custom thresholds, `score`/`choice`/`box`/`confidenceGate`, and side-by-side model migration testing.
- **Image content analysis & multimodal context:** [docs/CONTENT_ANALYSIS.md](docs/CONTENT_ANALYSIS.md) — `image-content-v1`, strict `image_only` vs. `posting_message` partitioning, diagnostic `box` localization, multimodal whole-message `state`, transient embeds, same-guild `repliedTo`, and guild exemplars.
- **Native text moderation:** [docs/TEXT_MODERATION.md](docs/TEXT_MODERATION.md), [docs/TEXT_STARTERS.md](docs/TEXT_STARTERS.md), and [fixtures/text/README.md](fixtures/text/README.md).
- **Agent-assisted onboarding:** [docs/AGENT_ONBOARDING.md](docs/AGENT_ONBOARDING.md) — standalone `/setup` browser OAuth with PKCE S256 and WebMCP/manual onboarding plans.
- **Portable Moderation Packs v1 & v2:** [docs/MODERATION_PACKS.md](docs/MODERATION_PACKS.md) and [docs/PACK_VALIDATION.md](docs/PACK_VALIDATION.md).
- **Historical image scanning:** [docs/HISTORICAL_SCANS.md](docs/HISTORICAL_SCANS.md).

## License

<!-- showcase:license -->
<!-- showcase:license:sha256=1e1da3e1b8f3b1434745e8bb2b65c4b9646d9e9805dee9275d59268bfda85bc4 -->
<!-- showcase:license:body:start -->
Code and documentation are licensed under the MIT License; see `LICENSE`.
<!-- showcase:license:body:end -->

<!-- showcase:credit:start -->
<!-- generated-by: github-showcase-skill v=1.0.0 std=ct-std-v1 -->
<p align="center"><sub>README styled with <a href="https://github.com/CompleteTech-Skills/github-showcase-skill">github-showcase-skill</a> by CompleteTech LLC · <a href="https://github.com/CompleteTech-Skills/github-showcase-skill#quick-start">Get the skill</a></sub></p>
<!-- showcase:credit:end -->

<!-- showcase:footer:start -->
<p align="center">
  <a href="https://www.complete.tech">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/CompleteTech-Skills/github-showcase-skill/main/assets/brand/logo-dark.png">
      <img src="https://raw.githubusercontent.com/CompleteTech-Skills/github-showcase-skill/main/assets/brand/logo.png" alt="CompleteTech LLC" width="200">
    </picture>
  </a>
  <br>
  Built by <a href="https://www.complete.tech">CompleteTech LLC</a> · Innovation at Every Integration
</p>
<!-- showcase:footer:end -->
