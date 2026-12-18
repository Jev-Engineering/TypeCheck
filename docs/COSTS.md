# Estimated Jev input-token costs

Cost & Usage is guild-scoped operational accounting, **not a provider invoice**. It estimates only reported Jev input tokens (Jev output tokens are `$0/M`). Hosting, storage, network, taxes, credits, discounts, and other charges are excluded. Failed, timed-out, and malformed requests may still incur provider charges. There is no billing-account integration or currency-denominated hard cap; cost accounting never alters moderation decisions or permissions.

## Jev 1.16 LTS pricing templates (operator-confirmed only)

There are **no automatic or silently applied default rates**. A server manager (`owner`, Discord `Administrator`, or Discord `Manage Server`) must explicitly enter or confirm a model rate via **Cost & Usage** (`PUT /api/g/{guildId}/analytics/pricing`).

To simplify setup, the Activity pricing editor offers one-click Jev 1.16 LTS reference templates (`JEV_PRICING_TEMPLATES` in `shared/analytics.ts`) that prefill the form for explicit operator review and confirmation:

| Template ID | Model | Region | Input rate (USD / 1M tokens) | Output rate | Promotional window |
|---|---|---|---|---|---|
| `jev-1.16.0-global-standard` | `jev-1.16.0` | `global` (`1.0x`) | `$0.042` | `$0` | Standard |
| `jev-1.16.0-global-promo` | `jev-1.16.0` | `global` (`1.0x`) | `$0.021` | `$0` | Launch promo through `2026-12-31` |
| `jev-1.16.0-us-standard` | `jev-1.16.0` | `us` (`1.1x`) | `$0.0462` | `$0` | Standard (`api.us.typesafe.ai`) |
| `jev-1.16.0-us-promo` | `jev-1.16.0` | `us` (`1.1x`) | `$0.0231` | `$0` | Launch promo through `2026-12-31` |

**Important:** Selecting a template only populates the operator form; no rate takes effect until the server manager submits `PUT /analytics/pricing`. Rates remain operator assumptions and do not query or verify account-specific billing (including OpenRouter or custom contract pricing).

## Attempt lifecycle and single-state batching attribution

Every actual outbound HTTP request to Jev receives a unique attempt UUID, while all attempts belonging to one evaluation share a random correlation UUID. Reused in-evaluation comparisons and deterministic exact-hash hits create **no** provider attempt and incur zero tokens.

- **Purposes (`PURPOSES`):** `moderation`, `rule_test`, `credential_validation`, and `model_migration_test` (side-by-side comparisons from `POST /rules/{id}/compare-model`).
- **Analysis kinds (`ANALYSIS_KINDS`):** `reference`, `content`, `text`, `score`, `choice`, `multimodal`, and `mixed` (available via `GET /analytics/breakdown?group=analysisKind` and filter `?analysisKind=...`).
- **Single-state multi-question batching efficiency:** When TypeCheck packs multiple reference comparisons, content rules, text rules, primitive questions, or multimodal rules into a single Jev `state` request, `input_tokens` is recorded **once for that single HTTP request** (never multiplied per question or per rule). Each attempt stores `batchSize` (number of logical items/rules batched into the call), `questionCount`, `ruleIds`, `jevRegion`, `jevGateway`, and `endpoint`.
- **Reported batching metrics (`BatchEfficiencyMetrics`):** Every bucket and report `totals` object computes:
  - `batchedAttempts`: count of attempts with `batchSize > 1`.
  - `totalBatchedItems`: sum of normalized `batchSize` across attempts.
  - `estimatedCallsSaved`: `max(totalBatchedItems - attempts, 0)` (calls avoided relative to sequential 1-item-per-request dispatch).
  - `averageBatchSize`: `totalBatchedItems / attempts` rounded to two decimal places.

### Durable attempt steps

1. **Reserve:** In a guild transaction, reserve daily request quota (`usage_daily`) and insert a `reserved` attempt row with model, mode, purpose, analysis metadata, UTC start day, and applicable pricing snapshot.
2. **Dispatch:** Persist `dispatching` before sending the HTTP request. This records intent to dispatch, not proof of provider receipt or billing.
3. **Parse usage:** Read bounded response JSON (max `2 MiB`) and extract valid nonnegative safe-integer `usage.input_tokens` independently of answer validation. Valid token counts on HTTP error responses are preserved; missing/unreadable usage stays `null` (never fabricated as `0`).
4. **Finalize:** Transition the original UUID to `success`, `failure` (complete response with HTTP or schema error), or `uncertain` (network or truncated response), crediting `inputTokens` to the original start day in one transaction. First terminal state wins.

Persistence callbacks sit outside provider retry catches (retrying at most 3 times on the same attempt UUID; failing with `usage_accounting_unavailable`). Accounting errors never trigger extra Jev calls or degrade stored guild credentials.

## Calibration histograms (`GET /analytics/calibrations`)

Cost & Usage includes calibration distribution histograms (`buildCalibrationHistogram()` in `shared/analytics.ts`, served at `GET /api/g/{guildId}/analytics/calibrations` with optional `model`, `ruleId`, and `bins` `1..20`, default `10`) so server managers can choose evidence-backed thresholds and `confidenceGate` cutoffs:
- **`probabilityBins`:** Equal-width bins over `[0, 1]` counting total, `expectedPositive`, and `expectedNegative` calibration samples with finite `probability`.
- **`confidenceBins`:** Equal-width bins over `[0, 1]` aggregating primitive confidence (`score.confidence`, `choice.confidence`, `min(content.readabilityConfidence, content.contextConfidence)`, or `text.contextConfidence`).
- **`byModel`:** Sample counts grouped by pinned model ID (separating `exact_hash` and `unattributed` entries).

## 262K long-context cost guardrails (`server/jev-budget.ts`)

Large multimodal states (multiple attachments, long captions, embeds, replies, and exemplars) can consume substantial input tokens. Before dispatching any Jev request, `checkContextBudget()` estimates shared state tokens (`~3.5` UTF-8 bytes/token plus `1,024` base tokens per normalized image plus `256` tokens per extra `512 KiB` chunk) and per-question tokens:
- **Standard window:** `131,072` tokens on `jev-1.16.0` (`32,768` on `jev-1.14.0` and `jev-1.13.0`). Requests fitting within the standard window never emit `TypeSafe-Danger-Zone-Long-Context`.
- **Opt-in 262K long-context window (`262,144` tokens on `jev-1.16.0`):** Payloads exceeding `131,072` tokens fail closed **before quota/network dispatch** with `jev_long_context_disabled` unless the guild explicitly enabled `settings.longContextEnabled = true` on `jev-1.16.0`. Payloads exceeding `262,144` tokens (or exceeding `32,768` on `jev-1.13.0`/`jev-1.14.0`) fail closed with `jev_context_limit_exceeded` or `jev_long_context_unsupported`.

## Exact pricing arithmetic and coverage warnings

- **Immutable rate revisions:** `PUT /analytics/pricing` checks optimistic `revision` (`0` for first entry; `409` on conflict) and inserts an immutable rate row (max `100` models per guild). Each attempt snapshots the greatest `effectiveAt <= startedAt` (ties broken by highest `revision`). Historical attempts are never repriced.
- **Exact BigInt arithmetic:** Prices accept up to 9 integer digits and 6 decimal digits (`perMillion`), converted to integer micro-units (`priceMicrosPerMillion`). Each attempt computes `floor((tokens * priceMicrosPerMillion + 500000) / 1000000)` using `BigInt` (half-up rounding to 6 decimal places). SQL sums `DECIMAL(38,0)` micro-units; JSON returns integer strings; currencies are never summed together.
- **Explicit coverage labels:** Missing rate → `Rate not configured`. Missing tokens → `Usage unknown`. Any range starting before `trackingStart`, containing legacy aggregates, or having unpriced/unknown-usage attempts sets `partial: true` (**Partial estimate**). Known totals never extrapolate missing observations.

## Crash windows, retention, and migration

- **Crash windows:** No exactly-once provider billing guarantee exists. A crash between reservation/dispatch and completion leaves a pending row with unknown usage; startup never sweeps pending rows into synthetic failures (which could race another process) and never replays them.
- **Retention:** Reporting spans up to 90 UTC calendar days (inclusive `start`, exclusive `end`). Detailed `usage_attempts` expire after `100` days; `usage_daily` and `usage_legacy` aggregates expire after `400` days. Pricing provenance and `trackingStart` persist until guild deletion.
- **Migration & CSV export:** Migration `002_usage.sql` added `usage_attempts`, `usage_rates`, `usage_legacy`, and tracking metadata without altering `001` (shipped schema is now `001`–`005`). Legacy daily totals stay strictly separate and are never folded into detailed buckets. `GET /analytics/export` streams formula-safe bounded pages (up to 100 attempts) with 22 columns (`id`, `correlationId`, `model`, `purpose`, `mode`, `verification`, `retry`, `startedAt`, `completedAt`, `outcome`, `error`, `inputTokens`, `currency`, `estimatedCostMicros`, `pricingRevision`, `analysisKind`, `ruleIds`, `batchSize`, `questionCount`, `jevRegion`, `jevGateway`, `endpoint`) and `X-Next-Before` / `X-Next-Before-Id` cursor headers.

## Evaluation CLIs and local non-email benchmark estimates

- **Offline/live evaluation CLIs (`server/evaluate-cli.ts`, `server/content-evaluate-cli.ts`):** Run without a database, record `usageAttempts` (and batching savings with `--batch`), support `--compare-model` token/cost deltas, and accept optional `JEV_EVAL_PRICING` in the same JSON rate format using identical `BigInt` rounding. CLI results are never imported into guild analytics.
- **Local Kaggle/DISC21 benchmark helpers (`scripts/prepare-kaggle-benchmark.py`, `scripts/kaggle-benchmark.mjs`, `scripts/summarize-kaggle-benchmark.py`):** Store datasets and receipts outside the repository under `BENCHMARK_ROOT` / `runs/<BENCHMARK_RUN_ID>`, require explicit `ALLOW_PAID_KAGGLE_EVALUATION=true` + `TYPESAFE_EVAL_KEY`, enforce a single-writer lock, `STOP` file checkpoints, 15,000-attempt and 100M-token ceilings, and optional run-local `pricing.json`. Offline arithmetic/resume tests (`scripts/kaggle-benchmark.test.mjs`, `scripts/benchmark_costs_test.py`) run in CI without network calls or dataset downloads.
