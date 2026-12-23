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
- **Preflight before the first paid call (`server/manifest-path.ts`):** Both CLIs read the manifest once as strict UTF-8 JSON (at most `500` cases and `8 MiB`), then validate every case and read and decode every fixture before they dispatch anything. One bad entry, even the last, ends the run with zero attempts. Fixture paths are relative to the manifest's folder, use `/`, and follow the same rules on every platform: no parent escapes, absolute, drive, UNC or backslash paths, alternate data streams, Windows device names or names ending in a dot or space. Fixtures must be regular files of at most `8 MiB`, with no symbolic link or junction below the manifest's folder. The manifest file itself must not be a link. The decoded bytes are what the run evaluates, so a fixture changed during the run has no effect.
- **Local Kaggle/DISC21 benchmark helpers (`scripts/prepare-kaggle-benchmark.py`, `scripts/kaggle-benchmark.mjs`, `scripts/summarize-kaggle-benchmark.py`):** Store datasets and receipts outside the repository under `BENCHMARK_ROOT` / `runs/<BENCHMARK_RUN_ID>`, require explicit `ALLOW_PAID_KAGGLE_EVALUATION=true` + `TYPESAFE_EVAL_KEY`, enforce a single-writer lock, `STOP` file checkpoints, 15,000-attempt and 100M-token ceilings, and optional run-local `pricing.json`. Offline arithmetic/resume tests (`scripts/kaggle-benchmark.test.mjs`, `scripts/benchmark_costs_test.py`) run in CI without network calls or dataset downloads.

## Offline benchmark review and analysis (`scripts/`)

These helpers prepare blind reviews and analyze receipts that already exist. They make no provider call, read no API key and download nothing. Commands that work on the benchmark folder need an explicit `BENCHMARK_ROOT` or `--root`; there is no default. Production prompts, normalization, thresholds, approvals and the default model (`jev-1.16.0`) are unchanged, and the pinned baseline receipts are read, never rewritten.

| Script | Purpose |
|---|---|
| `benchmark-label-audit.py` | Blind packets, reviewer assignment, review, reconciliation, held-out reservation |
| `benchmark-image-index.mjs` | Groups local images with the production normalizer (needs `npm run build`) |
| `benchmark-variants.mjs` | Pure wording, three-way decision, metric and receipt-identity helpers |
| `coverage-experiment.mjs` | Pure cutoff sweeps, second-pass selection and cascade summaries |
| `analyze-benchmark-experiment.mjs` | Freezes experiment settings and writes the paired report over stored receipts (needs `npm run build`) |

**No result is claimed here.** No receipts of these experiments come with the scripts, and no figure from an earlier draft is carried over. The draft runners that would send these experiments to a provider were left out, so nothing here can start a paid diagnostic or held-out run. Such a run needs its own authorization.

### Diagnostic review

```bash
export BENCHMARK_ROOT=/path/outside/the/repository
python3 scripts/benchmark-label-audit.py prepare            # baseline run: BENCHMARK_RUN_ID or --baseline-run
python3 scripts/benchmark-label-audit.py assign audit "First Reviewer" "Second Reviewer"
python3 scripts/benchmark-label-audit.py review "$BENCHMARK_ROOT/experiments/evidence-v2/audit/reviewer-1.json" --reviewer "First Reviewer"
python3 scripts/benchmark-label-audit.py reconcile <reviewed-1.json> <reviewed-2.json>
```

- `prepare` needs `manifest.json`, `jigsaw-corpus.json` and `runs/<baseline run>/results.jsonl` under the root. It writes `freeze.json`, `diagnostic-manifest.json`, `private-source-map.json`, `protected-holdout-manifest.json` and the `audit` packets. It does not write `experiment-config.json`; the next section does.
- `prepare` freezes up to 50 cases for each published label and kind (300 at most) from one baseline run of one model. They were chosen from observed baseline cases, so they are for diagnosis only and do not represent prevalence. It also reserves unseen cases, leaving out text that repeats a baseline message or differs from one only in numbers, links or punctuation.
- Give reviewers only the `audit` folder. Packets carry opaque ids in an order unrelated to the labels, with no dataset label, score, source name or source path. Images are copied unchanged, so anything visible in them or in their metadata stays.
- `review` prints image paths for the reviewer to open, saves after each case and resumes. It checks each image against its digest first.
- `review-ledger.jsonl` records the issued packets, the two assigned reviewers and each reconciliation. Every row holds the digest of the row before it, which exposes edited or missing rows but not rows removed from the end.
- `reconcile` needs both assigned people, both slots, unchanged inputs and complete labels, and writes `audit/reconciled.json` once. It also checks the digest of `private-source-map.json`, which links each review to its case. A disagreement becomes unknown and is marked for adjudication, never a negative. Reviewer identity and independence are self-attested, not verified.

### Freezing the experiment settings

```bash
npm run build
node scripts/analyze-benchmark-experiment.mjs --freeze-config
node scripts/analyze-benchmark-experiment.mjs --freeze-coverage --coverage-run experiments/coverage-v3   # only before a second pass
```

Both commands work offline, write each file once and refuse to replace it. A frozen configuration records `paidRunAuthorized: false`; it is a record of settings, not permission to run anything.

- `--freeze-config` runs after `prepare`. It reads that step's `freeze.json`, `diagnostic-manifest.json` and `private-source-map.json`, plus `runs/<baseline run>/policies.json`, which `scripts/kaggle-benchmark.mjs` writes with every baseline run. It writes `baseline-policies.json` and `experiment-config.json`.
- It refuses unless the policy hash matches every baseline receipt, there is one model, the threshold is `0.9`, and this build's gates have the recorded policy versions and reproduce every stored baseline decision.
- `experiment-config.json` holds the model, thresholds, normalizer version, input digests, the text and content policy versions, and a digest of each compiled gate module with every local module it imports. `configHash` covers all of it.
- `--freeze-coverage` runs after a first pass has completed. It records which uncertain cases a second pass would cover, tied to the digest of the first-pass receipts, in `config.json` of the coverage folder.

### Paired analysis

```bash
node scripts/analyze-benchmark-experiment.mjs [--experiment experiments/evidence-v2] [--coverage-run experiments/coverage-v3]
```

The analysis writes `paired-report.json`. It compares wording alone, gate logic alone and both together on the same cases, and adds cutoff sweeps, matching controls and, with `--coverage-run`, a before/after view of a second pass. No runner is included, so the receipts must already exist:

| File in the experiment folder | Comes from | Must hold |
|---|---|---|
| `freeze.json`, `diagnostic-manifest.json`, `private-source-map.json` | `prepare` | The digests recorded in `freeze.json` |
| `experiment-config.json`, `baseline-policies.json` | `--freeze-config` | The digests recorded in the configuration |
| `status.json` | A separately authorized run | `state` (`completed`, or the report is marked interim) and `configHash` |
| `results.jsonl` | The same run | One row for each `id` with `auditId`, `kind`, `variant`, `expected`, `model`, `configHash`, `predicted` and one of `answer`, `error` or `boundary` |
| `audit/reconciled.json`, `audit/review-ledger.jsonl` | `reconcile` (optional) | The digest recorded in the ledger |

A coverage folder needs `config.json` from `--freeze-coverage`, and `status.json` and `results.jsonl` in the same form with that file's `configHash`.

- **The benchmark folder is only data.** Nothing in it is imported or run, including a `runtime/` folder left by an earlier draft. Gates come only from this repository's `dist/`.
- **Versions are checked first.** The analysis stops with `gate_build_incompatible` unless the build has the recorded policy versions and module digests. It then recomputes every stored baseline and variant decision and stops if one differs. After a change to the gates, build the commit that froze the experiment, or freeze a new one.
- **Missing or altered inputs are refused by name**, for example `refused: missing_input: experiment-config.json`, with exit code 1 and no report. Mixed models, receipts from another configuration, a second pass planned from other receipts and held-out cases are refused too. Configurations and receipts made before this format have no compatible record and cannot be analyzed; they are not upgraded.
- **Failed and missing pairs stay in the results.** Each comparison lists `pairedCases`, `answeredPairs`, `boundaryPairs`, `failedPairs` and `missingPairs`, and in the wording and gate comparison every planned case counts, even with no receipt. The image-detail comparison covers the cases it has a receipt for, failed ones included. A failure on a labeled positive counts as not detected, and `positiveErrors` and `negativeErrors` show how many there were. The second-pass view lists planned, answered, failed and missing cases in the same way.
- Abstentions and errors stay in the positive and coverage denominators. A failed negative is left out of the false-flag denominator, so failures cannot make that rate look lower. Precision, detection and false-flag rates carry 95% Wilson intervals.
- Metrics against published labels measure agreement with a proxy. Metrics from reconciled labels are listed separately, and disputed or undecidable cases stay unlabeled.
- Sweeps vary only the primary cutoffs. Answerability and promotion safeguards stay at `0.9`, every positive still passes the production gate, and no cutoff is selected or applied.

### Held-out gates

`reserve-external <cases.json>` accepts image cases that are already on local disk (`id`, `kind`, `file`, `dataset`, `sourceGroup`, and `reference` for pairs) and refuses any that share a source group or file with the baseline. `deduplicate-external-holdout` then drops images that normalize to a baseline image, using the normalizer version recorded in `experiment-config.json`, and requires 200 independent images. It needs `experiment-config.json`, so run `--freeze-config` first. `export-holdout-reviews` creates blind packets under `holdout-review`, which are assigned and reviewed as above.

The export also writes `holdout-source-map.json`, which links each review to its case, and `holdout-review-freeze.json`. The digest of the map is recorded there and in the review ledger. `reserve-external` records a digest for each image. Deduplication, export and assembly check those again and stop with `source_file_changed` if a file differs.

`assemble-holdout <reviewed-1.json> <reviewed-2.json> --candidate <candidate.json> --output <new-file.json>` freezes the labels only when both reviews are complete and match the manifest, the map still has its recorded digest, each review shows the same text or image bytes as its case, the candidate names the configured model and configuration, the positive threshold is still `0.9`, and the false-flag, detection and coverage limits were filled in. It refuses once held-out results exist. It runs no evaluation and grants no approval.

These digests expose mistakes and partial edits. They are not signatures, so someone who can rewrite the whole folder can also rewrite the records. Swapping two cases is still refused then, unless their content is identical.

Known limits: visually similar templates are not excluded automatically, public data may have been in a model's training set, and the reserved baseline cases are provisional because a later baseline run may reach them.

The offline tests need no package, key or network. One test loads the real gates and is skipped when there is no build:

```bash
node --test scripts/benchmark-variants.test.mjs scripts/coverage-experiment.test.mjs
python3 scripts/benchmark-label-audit.test.py
```
