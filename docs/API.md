# Management API

Base path: `/api`. All endpoints accept and return UTF-8 JSON (except CSV and binary JPEG responses) with stable error codes in `{"error":"stable_code","requestId":"<uuid>"}` (and `nextAttempt` plus `Retry-After` on deferred throttling responses). Use TLS in production.

## Authority model

A **server manager** is the guild owner or a member with live Discord **Administrator** or **Manage Server** permission (`canManageServer(authority)` in `shared/domain.ts`, enforced server-side via `requireManager(authority)` in `server/routes/context.ts`). Management routes enforce server-manager authority consistently in both the embedded Discord Activity and the standalone `/setup` browser dashboard. `Authority.manageGuild` and `Authority.administrator` are derived live from Discord role permission bits; client claims never grant authority.

All `/api/g/{guildId}/...` routes require:
- `Authorization: Bearer <app-session-token>` bound to `{guildId}` (cross-guild sessions return `403 cross_guild_access_denied`).
- Live Discord membership and role/capability re-verification on every request.
- An exact allowed `Origin` header (`PUBLIC_ORIGIN` or `https://<DISCORD_CLIENT_ID>.discordsays.com`) on all non-`GET`/non-`HEAD` requests (`403 origin_required` / `origin_denied`).

## Rate limiting, proxy extraction, and request bounds

- **Client IP extraction (`TRUST_PROXY_HOPS`):** Integer `0..10` (default `0`). When `0`, `X-Forwarded-For` is ignored and `req.socket.remoteAddress` is used. When `N > 0`, `extractClientIp()` selects the `N`th hop from the **right** of `X-Forwarded-For` and validates it with `net.isIP()`, falling back to `remoteAddress` if fewer than `N` hops or invalid.
- **In-memory bounded rate limits (`server/routes/context.ts`):** `MAX_RATE_KEYS = 10,000` (60-second window):
  - Auth endpoints (`/api/auth/*`): `20` requests/min per client IP (`auth:<ip>`).
  - Unknown/failed bearer tokens: `60` failures/min per client IP (`bearer-fail:<ip>`), backed by a bounded `MAX_KNOWN_SESSIONS = 10,000` cache.
  - Authenticated session traffic: `180` requests/min per session token hash (`session:<hash>`).
- **JSON & payload limits:** `Content-Type: application/json` required on JSON bodies; `MAX_JSON_DEPTH = 64` (packs additionally cap structure depth at `32` and `100,000` nodes). Body byte caps: `16 KiB` (`AUTH_BODY`), `64 KiB` (`DEFAULT_BODY`), `128 KiB` (`ONBOARDING_BODY`), `12 MiB` (`IMAGE_BODY`), and `48 MiB + 256 KiB` (`PACK_BODY`).

## Public, health, static, and auth routes (`server/routes/auth.ts`, `server/routes/static.ts`)

| Method / path | Behavior |
|---|---|
| `GET /api/config` | Returns nonsecret runtime config: `{ clientId, dashboardUrl, version, experimental }` (`dashboardUrl` is `<PUBLIC_ORIGIN>/setup`, `version` is `"0.1.0"`, `experimental` is `true`). |
| `GET /api/health` | Process liveness and controller state (`leader`, `standby`, `api_only`, or `running`), plus `release` (40-char commit SHA or `null`) and `storage` (object-volume `.storage-id` marker or `null`) when deployment metadata is present. Not a database or provider readiness probe. |
| `GET /api/ready` | Readiness probe (cached for 1 second, single-flight): verifies `SELECT 1` on PostgreSQL/MySQL and confirms `apiOnly`, `standby`, or (`leader` and `discord.online`). Returns `200 {"status":"ready","controller":"..."}` or `503 {"status":"not_ready","controller":"..."}`. |
| `POST /api/auth/start` | Issues a 5-minute, single-use, origin-bound nonce (`{ nonce }`); rate-limited `20/min` per IP. |
| `POST /api/auth/exchange` | `{ code, nonce, guildId }`: consumes nonce, exchanges OAuth code via Discord, checks live guild authority (at least one capability), creates a 15-minute (900s) hashed session, triggers background starter-reference seeding, and returns `{ sessionToken, accessToken, authority, expiresIn: 900 }`. |
| `POST /api/auth/renew` | `{ accessToken, nonce, guildId }`: validates short-lived Discord OAuth token via `/oauth2/@me` (app ID, `identify` scope, expiry), rechecks live authority, and issues a fresh 900s session (`accessToken` is neither stored nor returned). |
| `POST /api/auth/browser/start` | Standalone `/setup` browser OAuth start. Requires `Origin === PUBLIC_ORIGIN` and `{ guildId }`. Generates random `state` + PKCE `verifier`, stores one-use nonce bound to `publicOrigin:guildId:sha256(verifier)`, sets 5-minute HttpOnly `SameSite=Lax` cookie (`__Host-tc_oauth` with `Secure; Path=/` in production; `tc_oauth` with `Path=/api/auth/browser` in dev), and returns `{ authorizeUrl }` using `code_challenge_method=S256`. |
| `GET /api/auth/browser/callback` | Validates `state` and PKCE `verifier` from cookie + one-use nonce, exchanges code with `code_verifier`, enforces `requireManager(authority)`, creates a 15-minute session, writes a 60-second vault-encrypted one-time `browser_boot` row in `durable_work`, clears the OAuth cookie, sets the 60-second boot cookie (`__Host-tc_boot` / `tc_boot`), and responds `303` to `/setup`. |
| `POST /api/auth/browser/session` | Requires `Origin === PUBLIC_ORIGIN`. Atomically consumes the one-time `durable_work` `browser_boot` row via the boot cookie, decrypts the session token, rechecks `requireManager(authority)`, clears the boot cookie, and returns `{ sessionToken, guildId, authority, expiresIn }` for in-memory browser storage. |
| `POST /api/auth/logout` | Requires Bearer session; deletes the hashed session from SQL and in-memory session cache (`{ ok: true }`). |
| `GET /`, `/setup`, `/terms`, `/privacy`, `/r/<version>/*`, `/vendor/*` | Allowlisted static Activity HTML/CSS/JS, legal notices, self-hosted fonts, bundled Discord SDK (`/vendor/discord-sdk.js`), and `/vendor/THIRD_PARTY_NOTICES.txt`. `/` receives Activity `frame-ancestors` CSP; `/setup`, legal pages, and `/api/*` receive `frame-ancestors 'none'`. |

## Guild routes: `/api/g/{guildId}`

Organized across modular routers under `server/routes/{onboarding,packs,analytics,scans,settings,images,rules,logs}.ts`:

### Identity, catalog, settings, credentials, and grants (`server/routes/settings.ts`)

| Path | Methods | Required authority / behavior |
|---|---|---|
| `/me` | `GET` | Any authenticated guild session; returns current live `Authority` (`userId`, `guildId`, `owner`, `administrator`, `manageGuild`, `roles`, `capabilities`). |
| `/meta` | `GET` | At least one capability; returns guild roles and channel metadata (with `parent_id`, `position`, and types). |
| `/jev-models` | `GET` | At least one capability or server manager; returns the pinned `JevModelCatalog`: `defaultModel` (`"jev-1.16.0"`), `models` (`jev-1.16.0` LTS, `jev-1.14.0`, `jev-1.13.0` with capabilities/context windows/pricing metadata), `regions` (`global`, `us`), `gateways` (`typesafe`, `openrouter`), and `endpoints`. |
| `/dashboard` | `GET` | `dashboard.view`; returns `{ settings, botOnline, credential, usage, counts, recent }`. |
| `/match-thresholds` | `GET` | `rules.view`, `rules.create`, or `rules.edit`; returns current server action threshold floors (`settings.thresholds`). |
| `/settings` | `GET` | `dashboard.view`, `channels.configure`, or server manager; returns `{ value, revision }`. |
| `/settings` | `PUT` | **Server manager** (`requireManager`); body `{ value, revision, acknowledgement? }`. Transitioning `enforcement` from `false` to `true` requires `"acknowledgement": "ENABLE_AUTOMATIC_ENFORCEMENT"`, at least one monitored channel, and (in production) `ACCEPTANCE_APPROVED=1`. Validates guild channel/role ownership, model primitive support (`boxLocalizationEnabled` requires a `box`-capable model; `longContextEnabled` requires `jev-1.16.0`), OpenRouter constraints (`global` region + `jev-1.16.0`), threshold ordering (`timeout <= kick <= ban` in `0.5..1.0`), and read-only starter markers (`textStartersInstalled`, `onboardingStarters`). Data-use fields may be echoed back unchanged; changing one here returns `409 data_use_notice_conflict`. |
| `/settings` with `noticeVersion` | `PUT` | **Guild owner or Discord Administrator only** (Manage Server is not enough); body `{ value, revision, noticeVersion }`. The only write that can change an optional data-use choice. See [Optional data-use choices](#optional-data-use-choices). |
| `/channels` | `PUT` | `channels.configure`; body `{ channels, excludedChannels, revision }`. Updates monitored and excluded channel lists without exposing other settings. |
| `/pause` | `POST` | `enforcement.pause`; sets `settings.enforcement = false` and writes `enforcement.paused` audit. |
| `/credentials` | `GET`, `PUT`, `DELETE` | **Server manager** (`requireManager`). `GET` returns status metadata only (`configured`, `status`, `validatedAt`, `lastError`, `revision` — never plaintext or ciphertext). `PUT { apiKey }` validates against the guild's configured Jev model/routing before atomically storing AES-256-GCM ciphertext. `DELETE { revision }` removes the credential. |
| `/credentials/test` | `POST` | **Server manager** (`requireManager`); re-validates the stored decrypted credential against Jev with a real probe request. |
| `/grants` | `GET` | **Server manager** or `moderators.delegate`; lists per-role capability grants. |
| `/grants/{roleId}` | `PUT`, `DELETE` | **Server manager** or `moderators.delegate`. Body `{ capabilities, revision }` (`PUT`) or `{ revision }` (`DELETE`). Admin-only capabilities (`credentials.manage`, `security.manage`, `permissions.manage`) cannot be delegated. Non-manager delegators cannot edit their own roles, `@everyone` (`roleId === guildId`), `moderators.delegate`, or any capability they do not personally hold. |

**Settings keys (`shared/domain.ts`):** `monitoring` (default `true`), `enforcement` (`false`), `anyImageEnabled` (`false`), `semanticEnabled` (`false`), `textModerationEnabled` (`false`), `contentMessageContext` (`false`), `scoreRulesEnabled` (`false`), `choiceRulesEnabled` (`false`), `boxLocalizationEnabled` (`false`), `confidenceGate` (`null`, or `0.05..1.0`), `embedModerationEnabled` (`false`), `multimodalStateEnabled` (`false`), `longContextEnabled` (`false`), `replyContextEnabled` (`false`), `exemplarsEnabled` (`false`), `channels`, `excludedChannels`, `exemptRoles`, `processBots`, `processWebhooks`, `logChannel`, `dmNotify`, `thresholds` (`none`/`review`/`warn`/`delete`: `0.70`; `timeout`/`kick`/`ban`: `0.90`), `dailyCallLimit` (`500`, `1..100000`), `logRetentionDays` (`30`, `1..365`), `uncertain` (`"review"` | `"ignore"`), `highImpactEnabled` (`false`), `model` (default `"jev-1.16.0"`), `jevRegion` (`"global"` | `"us"`), `jevGateway` (`"typesafe"` | `"openrouter"`), `jevZstd` (`true`), plus read-only markers `textStartersInstalled` and `onboardingStarters`, and the data-use fields below.

#### Optional data-use choices

| Field in `value` | Default | Meaning |
|---|---|---|
| `typesafeReviewConsent` | `false` | Local permission for TypeSafe to read and analyze inputs/outputs to understand model issues and debug use cases, not training. |
| `completeTechTrainingConsent` | `false` | Local permission for possible model training/improvement by the service host, CompleteTech LLC. No collection, export or training pipeline exists. |
| `typesafeReviewNotice`, `completeTechTrainingNotice` | `null` | Set by the server: the notice version that permission was given under, `null` while it is off. |

`GET /settings` returns the stored fields. A permission is in force only while its boolean is `true` **and** its notice equals the current version, `2026-12-22.1` (`dataUseGranted()` in `shared/data-use.ts`). Do not read the boolean alone.

A data-use save is a `PUT /settings` that carries the notice version the client displayed:

```json
{"value":{"typesafeReviewConsent":true},"revision":7,"noticeVersion":"2026-12-22.1"}
```

- `value` holds one or both booleans and nothing else (`400 data_use_choices_save_separately`). An omitted choice keeps its value. A non-boolean returns `400 invalid_boolean`.
- Turning a choice on requires `noticeVersion` to be the current version, otherwise `409 data_use_notice_conflict`. Withdrawing accepts any well-formed version, so a page left open across a notice update can still withdraw.
- A stale `revision` returns `409 revision_conflict`. Every refusal leaves settings, revision and audit unchanged.
- A change commits together with one `data_use.consent_updated` audit entry: actor, guild and time, with `detail` holding the declared `noticeVersion` and the four stored fields as `previous` and `current`. A save that changes nothing writes nothing.

These fields never appear in an exported pack, and a pack that supplies any of them, even `false` or `null`, is refused with `400 consent_not_portable`. They change no provider request, approval, retention or moderation gate, and say nothing about TypeSafe's own organization setting. See [DATA_USE.md](DATA_USE.md).

### Reference groups and images (`server/routes/images.ts`)

| Path | Methods | Required authority / behavior |
|---|---|---|
| `/groups` | `GET`, `POST` | `images.view` / `images.edit`; max `100` groups per guild. |
| `/groups/{id}` | `PUT`, `DELETE` | `images.edit`; `409 group_in_use` if referenced by any image or rule. |
| `/images` | `GET`, `POST` | `images.view` / `images.add`; max `250` references per guild. `POST { name, groupId, enabled, base64 }` normalizes the image outside the guild lock and derives server-side `sha256` and `hashVersion`. |
| `/images/{id}` | `PUT`, `DELETE` | `images.edit` / `images.delete`. `base64` is optional on `PUT` (metadata-only edits preserve `hashVersion`). `DELETE` returns `409 image_used_by_rule` if bound to an individual rule. |
| `/images/{id}/content` | `GET` | `images.view`; streams authorized normalized `image/jpeg` bytes from the private object store. |

### Rules, starters, testing, model comparison, and calibration (`server/routes/rules.ts`)

| Path | Methods | Required authority / behavior |
|---|---|---|
| `/text-starters` | `GET` | `rules.view`; returns the 10 canonical native text starter templates (`TEXT_STARTERS`). |
| `/text-starters/install` | `POST` | **Server manager** (`requireManager`); body `{}`. Transactionally installs disabled review-only text starters once (`textStartersInstalled`). |
| `/content-presets` | `GET` | `rules.view`; returns editable `image-content-v1` presets (`CONTENT_PRESETS`). |
| `/score-starters` | `GET` | `rules.view`; returns curated `jev-score-v1` starter rubrics (`SCORE_STARTERS`: harassment/toxicity text 0–4, scam/phishing text 0–3, visual scam image 0–3). |
| `/choice-starters` | `GET` | `rules.view`; returns curated `jev-choice-v1` starter taxonomies (`CHOICE_STARTERS`: moderation triage text, image threat taxonomy, safety routing text). |
| `/rules` | `GET` | `rules.view`; lists all guild rules (max `250`), each annotated with live `approvalCurrent` boolean against the current `fingerprint()` and `configurationIssue` (a code, or `null` when the saved rule is usable). `approvalCurrent` is `false` while `configurationIssue` is set. |
| `/rules` | `POST` | `rules.create` + action-specific capabilities (`actions.change`, `timeouts.configure`, `kick.enable`, `ban.enable` checked across top-level action, every `score.levels[]`, and every `choice.categories[]`); **server manager** required for any text-modality rule (`type: "text"` or `score`/`choice` with `modality: "text"`). |
| `/rules/{id}` | `PUT`, `DELETE` | `rules.edit` / `rules.delete` + action-specific capabilities + **server manager** for text-modality rules. Saving a rule always clears `approval: null`. |
| `/rules/{id}/test` | `POST` | `matching.test` (+ **server manager** for text-modality rules; + `images.view` when passing `imageIds`). Never executes Discord moderation (`executed: false`). |
| `/rules/{id}/compare-model` | `POST` | `matching.test` (+ **server manager** for text-modality rules; + `images.view` for `imageIds`). Side-by-side non-enforcing evaluation of the guild's active model vs. `targetModel`. |
| `/rules/{id}/calibration` and `/rules/{id}/calibrations` | `GET` | `matching.test`. Returns recorded calibration trials for the rule, each with `eligibility { current, counted, reason, model, activeModel }`; an unknown rule returns `404 rule_not_found`. Accepts at most one optional model filter: `?model=jev-X.Y.Z` or `?targetModel=jev-X.Y.Z` (mutually exclusive). `?view=eligibility` returns one object instead, including `fingerprint`, `readiness`, `blocker`, `eligible`, `permitted`, `approvable`, and `trials`. |
| `/rules/{id}/approve` | `POST` | **Server manager** (`requireManager`); body `{ note, fingerprint? }` (`note` min 20, max 1,000 chars). Send the reviewed `fingerprint` to refuse approval if the rule has changed since: `409 rule_changed_since_review`, or `400 invalid_fingerprint` when malformed. Requires current non-stale calibration evidence meeting rule/severity minimums and binds `approval.fingerprint` to the current policy, model, references, exemplars, and thresholds. |

#### Rule schema extensions (`POST /rules`, `PUT /rules/{id}`)

Body: `{ "rule": { ... }, "revision"?: 1 }`. Supported `type` values: `individual`, `group`, `any_match`, `any_image`, `content`, `text`, `score`, `choice`.
- **`score`** (`jev-score-v1`): `modality: "image" | "text"`, optional `contextSource: "image_only" | "posting_message"` (image modality only), `question`, `instructions`, and `levels[]` (`2..10` contiguous `0..N-1` entries with `label`, `description`, `action`, `deleteMessage`, `timeoutSeconds`). Max `8` enabled `score` rules.
- **`choice`** (`jev-choice-v1`): `modality: "image" | "text"`, optional `contextSource`, `question`, `instructions`, and `categories[]` (`2..255` unique keys matching `[a-z][a-z0-9_]{0,47}` with `label`, `description`, `action`, `threshold`, `deleteMessage`, `timeoutSeconds`, `reviewChannelId`). Every non-null `reviewChannelId` must be a live text (`type: 0`) or announcement (`type: 5`) channel in the same guild. Max `8` enabled `choice` rules.
- **`localize`** (boolean): optional diagnostic `box` localization. Permitted only on `content` rules or `partial`-mode reference rules (`individual`/`group`/`any_match`) when the guild's active model supports `box` (`jev-1.14.0` or `jev-1.16.0`). Counts toward the 104-question active content cap (`+1` question per localized content rule).
- **`confidenceGate`** (`number | null`): optional per-rule confidence floor in `[0.05, 1.0]`, overriding `settings.confidenceGate`. Below-gate verdicts route to `review` with `reason: "low_confidence"`.
- **`exemplars`** (`RuleExemplar[]`): up to `4` curated library references (`{ imageId, label: "positive" | "negative", note? }`, note max `300` chars) on `content`, `score`, `choice`, `individual`, `group`, or `any_match` rules. Every `imageId` must exist in the guild library and is bound into the approval fingerprint.
- New or converted `content`, `text`, `score`, and `choice` rules force `automatic: false`. Severe actions (`kick`/`ban`) on top-level rules, any `score` level, or any `choice` category force `secondVerification: true`.

#### Rule testing (`POST /rules/{id}/test`)

Accepted body keys: `base64`, `images`, `messageUrl`, `imageIds`, `expected`, `context`, `postingContext`, `text`, `embeds`, `repliedTo`, `multimodal`.
- **Single-sample vs. multimodal mode:**
  - When `multimodal` is omitted or `false`: supply **exactly one** of `base64` (single image), `messageUrl` (same-guild Discord message link; checks requester `View Channel` + `Read Message History`), `imageIds` (`1..20` library UUIDs; requires `images.view`), or `text` (text-modality rules only). `images` requires `multimodal: true`.
  - When `multimodal: true` (image rules only; rejected for text-modality rules): evaluates all inputs in one whole-message multimodal `state`. Accepts at most one image source: `images` (`1..4` base64 images), `imageIds` (`1..4` library UUIDs), `base64` (1 image), or `messageUrl` (downloads up to 4 supported attachments and extracts transient caption/embeds/same-guild `repliedTo`), or zero image sources when `embeds` are supplied for a `content`/`score`/`choice` rule.
- **Transient context fields:**
  - `context` and `postingContext` are aliases (mutually exclusive; sending both returns `400 duplicate_context_field`). Lengths `> 2,000` characters are rejected unless `settings.longContextEnabled === true` (and fit within the 262K token budget).
  - `embeds`: array of up to `10` Discord embed objects (`title`, `description`, `url`, `authorName`/`author.name`, `footerText`/`footer.text`, up to `25` `fields[]`, HTTPS `imageUrl`/`thumbnailUrl`), sanitized via `sanitizeEmbeds()`.
  - `repliedTo`: `{ messageId?, authorId?, content }` — validated as same-guild context (`sameGuild: true`, max `2,000` chars) with strict speaker isolation (`authorRole: "replied_to_author"`).
- **Response diagnostics:** includes `probability` (nullable for `exact_hash`/`any_image`/abstentions), `ruleThreshold`, `actionFloor`, `effectiveThreshold`, `thresholdApplies`, `meetsThreshold`, `predicted`, `hashComparisons`, `calibrationNote`, typed evidence (`content`, `text`, `score`, `choice`, diagnostic `boxes[]`), `inputTokens`, and `executed: false`. Single uploads and multimodal calls return one result object; non-multimodal `messageUrl`/`imageIds` return `{ results: [...] }`. Raw uploaded bytes, text, embeds, and replied-to content are never persisted.

#### Side-by-side model comparison (`POST /rules/{id}/compare-model`)

Accepted body keys: `targetModel` (required pinned ID in `JEV_MODEL_IDS`, validated for rule modality and primitive/box support), exactly one sample source (`base64`, `messageUrl`, `imageIds`, or `text`), optional `context`/`postingContext` (max `2,000` chars), optional boolean `expected`, and optional boolean `recordCalibration` (requires boolean `expected`).

Runs both the guild's active model and `targetModel` against the same sample with `purpose: "model_migration_test"`, returns side-by-side predictions/probabilities/evidence, `flipped` / `flippedCount`, `totalInputTokens`, `targetFingerprint`, optional recorded `targetCalibration` (bound to `targetModel` so managers can pre-calibrate before switching `settings.model`), and `executed: false`. Supports request abort propagation on client disconnect (`499 client_disconnected`) and a `110`-second server evaluation deadline (`503 evaluation_deadline_exceeded`).

### Cost & Usage analytics and calibration histograms (`server/routes/analytics.ts`)

All paths require live `dashboard.view`, except `PUT /analytics/pricing` which requires **server manager** (`requireManager`), allowed `Origin`, optimistic revision, and writes a transactional `pricing.updated` audit entry.

| Method / path | Purpose & response |
|---|---|
| `GET /analytics/summary` | Currency-separated buckets (`group=summary`), aggregate `totals` (including batching efficiency), `partial` coverage flag, `trackingStart`, and separate `legacy` subtotal. |
| `GET /analytics/daily` | Daily UTC buckets (`group=day`), each separated by currency. |
| `GET /analytics/breakdown?group=...` | Grouped buckets for `group=model`, `purpose`, `verification`, `outcome`, `analysisKind`, `summary`, or `day`. |
| `GET /analytics/calibrations` | Probability and confidence histograms across guild calibration trials. Query params: optional `model`, optional `ruleId` (UUID), optional `bins` (`1..20`, default `10`). Returns `{ total, withProbability, withConfidence, probabilityBins, confidenceBins, byModel }` where each bin includes `{ start, end, label, total, expectedPositive, expectedNegative }`. |
| `GET /analytics/attempts` | Paginated detailed attempt ledger `{ items, next }` (`limit` default `50`, max `100`; `next` contains `{ before, beforeId }`). |
| `GET /analytics/export` | Bounded CSV page (`estimated-jev-usage-page.csv`, formula-safe cells) with `X-Next-Before` and `X-Next-Before-Id` pagination headers. |
| `GET /analytics/pricing` | Latest configured pricing revision per model (including future-effective entries). |
| `PUT /analytics/pricing` | **Server manager** (`requireManager`); writes an immutable revisioned operator pricing record (`{ model, revision, currency, perMillion, effectiveAt, note }`). |

**Analytics query parameters & filters (`shared/analytics.ts`):**
- Time window: `range=today` (default), `7d`, `30d`, `mtd`, or `custom` (`start=YYYY-MM-DD&end=YYYY-MM-DD`, UTC inclusive start / exclusive end, max 90-day span within the last 90 UTC calendar days).
- Filters: `correlationId` (UUID), `model`, `purpose` (`moderation` | `rule_test` | `credential_validation` | `model_migration_test`), `outcome` (`reserved` | `dispatching` | `success` | `failure` | `uncertain`), `verification` (`true` | `false`), and `analysisKind` (`content` | `text` | `reference` | `score` | `choice` | `multimodal` | `mixed`).
- **Batching metrics** on every bucket and `totals`: `batchedAttempts`, `totalBatchedItems`, `estimatedCallsSaved`, `averageBatchSize`.
- **CSV export columns (`ANALYTICS_CSV_FIELDS`, 22 columns):** `id`, `correlationId`, `model`, `purpose`, `mode`, `verification`, `retry`, `startedAt`, `completedAt`, `outcome`, `error`, `inputTokens`, `currency`, `estimatedCostMicros`, `pricingRevision`, `analysisKind`, `ruleIds`, `batchSize`, `questionCount`, `jevRegion`, `jevGateway`, `endpoint`.
- Monetary values are integer micro-units (`costMicros`, millionths of currency unit, string-encoded), never summed across currencies, and always labeled **Estimated** (or **Partial estimate** when coverage is incomplete). See [docs/COSTS.md](COSTS.md).

### Logs and review (`server/routes/logs.ts`)

| Path | Methods | Required authority / behavior |
|---|---|---|
| `/events`, `/evaluations`, `/audit`, `/actions` | `GET` | `logs.view`. Supports `q` (max 160 chars), `limit` (`1..100`, default `100`), and tuple cursor pagination (`before`, `beforeId`), returning `{ items, nextBefore, nextBeforeId, totalRetained }`. `/actions` is the durable forensic action ledger (including unknown outcomes), never an action-retry endpoint. |
| `/events/export` | `GET` | `logs.view` and `logs.export`. Returns every event as formula-safe CSV (`typecheck-events.csv`), or an error: `413 export_requires_segments` over 100,000 events, 32 MiB or 20 seconds, `409 events_changed_during_export_try_again`. `?cursor=start` and then `?cursor=<nextCursor>` return JSON segments `{ status, rows, totalRetained, nextCursor, csv }`. Records a `logs.exported` audit for each response. See [LOG_PAGING.md](LOG_PAGING.md). |
| `/events/{id}/review` | `POST` | `logs.view` and `rules.edit`; body `{ status: "confirmed" | "false_positive" | "dismissed", revision }`. Marking `false_positive` disables the linked rule and clears its approval atomically. |

### Historical image scans (`server/routes/scans.ts`)

All routes require **server manager** (`requireManager`). See [docs/HISTORICAL_SCANS.md](HISTORICAL_SCANS.md).
- `GET /scans`: up to 100 retained, guild-isolated scans.
- `POST /scans/preview`: validates `{ channels: "all" | string[], exclusions: string[], from?, to?, budgets: { messages, images, requests } }` without starting work.
- `POST /scans`: starts a durable review-only scan (no enforcement flag is accepted).
- `POST /scans/{id}/{pause|resume|cancel}`: lifecycle controls.

### Browser onboarding (`server/routes/onboarding.ts`)

All routes under `/api/g/{guildId}/onboarding/` require **server manager** (`requireManager`). See [docs/AGENT_ONBOARDING.md](AGENT_ONBOARDING.md).
- `GET onboarding/context`: user/guild, safe credential status, advisory readiness/blockers.
- `GET onboarding/inventory?offset=0`: paginated guild channels (with `parent_id` and `position`), roles, rules, groups, settings, and reference count.
- `GET onboarding/starters`: four onboarding compositions, canonical text starters, and cost/requirements notice.
- `POST onboarding/plans`: strict `{ presets, channels, excludedChannels, exemptRoles, logChannel, customizations }` returning a 10-minute digest-bound before/after plan.
- `POST onboarding/plan`, `POST onboarding/accept`, `POST onboarding/apply`: inspect, human-only accept (absent from WebMCP tools), and atomic apply of `{ planId, digest }`.

### Moderation packs (`server/routes/packs.ts`)

All routes under `/api/g/{guildId}/packs/` require **server manager** (`requireManager`). See [docs/MODERATION_PACKS.md](MODERATION_PACKS.md).

| Method / path | Request / response |
|---|---|
| `GET /packs/starters` | Returns the **5** selectable starter summaries (4 v1 starters + `jev-1.16-moderation-suite-v2` with `format: "typecheck-pack-v2"` and `v2Features`). |
| `GET /packs/starter/{id}` | Returns a self-contained pack (cached in memory per root/id). |
| `GET /packs/definitions` | Lists saved standalone image-analysis definitions. |
| `PUT /packs/definitions/{uuid}` | `{ revision, name, content }`: updates a saved definition with revision check and audit (does not silently alter rules). |
| `GET /packs/history` | Lists import receipts, versions, digests, historical evidence, and stale-destination status. |
| `POST /packs/export` | `{ complete?, components?: [{ kind, id }], name?, version?, format? }`. Optional `format` accepts `"typecheck-pack-v1"` or `"typecheck-pack-v2"`; when omitted, automatically emits `typecheck-pack-v2` if any exported rule or setting uses v2 features (`score`, `choice`, `box`, `confidenceGate`, `exemplars`, `embeds`, `multimodal`, `longContext`, `replyContext`, or non-default Jev routing), otherwise `typecheck-pack-v1`. Explicitly requesting `typecheck-pack-v1` when components use v2 features returns `400 pack_v2_format_required`. |
| `POST /packs/preview` | `{ pack, options? }` (`PACK_BODY` up to 48 MiB + 256 KiB): validates container, canonical JPEGs, dependencies, and returns 10-minute HKDF-HMAC preview `token`, `digest`, `pack.format`, `pack.v2Features`, component actions, bindings (including `choice_review:<rule>:<category>`), policy diffs, grants, warnings, and evidence status. |
| `POST /packs/apply` | `{ pack, options, token }`: revalidates live authority, preview MAC, destination snapshot, and commits atomically (`{ added, replaced, kept, digest, version }`). Imported rules are always disabled, non-automatic, and unapproved; unmapped `choice_review` channels are cleared to `null`. |

## Error status summary

| Status | Meaning |
|---|---|
| `400` | Invalid schema, JSON depth/syntax, unknown field, invalid threshold/model/primitive combination, or unsupported pack version. |
| `401` | Missing, invalid, or expired session token, nonce, or browser boot cookie. |
| `403` | Cross-guild session, missing/disallowed `Origin`, insufficient capability or server-manager authority, data-use save by anyone but the owner or an Administrator, or production enforcement blocked by `ACCEPTANCE_APPROVED=0`. |
| `404` | Missing guild-scoped record or unknown route. |
| `405` | Non-`GET`/`HEAD` request against a non-`/api/` path. |
| `409` | Optimistic `revision_conflict`, data-use change without the current notice (`data_use_notice_conflict`), in-use group/image deletion, stale preview/plan (`pack_preview_stale_retry`, `plan_stale`), a stored image file that vanished before its record was saved (`image_object_changed_retry`; send the upload again), a rule changed since its review (`rule_changed_since_review`), events reviewed during an export (`events_changed_during_export_try_again`), or bot not in server. |
| `413` | Request body exceeds route cap, Jev payload exceeds `32 MiB` (`jev_payload_too_large`), or a log export needs segments (`export_requires_segments`). |
| `415` | Missing `application/json` content type on JSON route. |
| `429` | Rate limit (`request_rate_limit`), guild/account daily quota, or durable throttle deferral (`Retry-After` + `nextAttempt`). |
| `499` | Client disconnected during long-running evaluation (`client_disconnected`). |
| `5xx` | Provider error (`502`/`503`), credential decryption error (`503`), evaluation deadline exceeded (`503`), an image save or pack import that met an unfinished file cleanup (`503 image_object_busy_retry`; try again shortly), or internal operational error (`500`). Never retry unknown Discord sanctions from a client. |
