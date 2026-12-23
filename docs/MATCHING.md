# Matching, primitives, calibration, and evaluation

## Provider boundary and Jev 1.16 LTS transport

TypeCheck calls Jev's documented System One HTTP protocol directly through its zero-dependency client (`server/jev.ts`; see the `@typesafe-ai/sdk` ADR in [docs/RESEARCH.md](RESEARCH.md)):
- **Pinned models (`shared/jev-models.ts`):**
  - `jev-1.16.0` (**default, LTS through `2028-12-16`**): `131,072`-token standard context (`262,144` opt-in long-context), supports all 4 primitives (`noul`, `choice`, `score`, `box`), and OpenRouter (`typesafe/jev-1.16`).
  - `jev-1.14.0`: `32,768`-token context, supports `noul`, `choice`, `score`, and `box`.
  - `jev-1.13.0` (legacy): `32,768`-token context, supports `noul`, `choice`, and `score` (no `box`).
  Moving aliases are intentionally rejected. Changing `settings.model` invalidates prior rule approvals until re-calibrated.
- **Endpoints & routing:** `https://api.typesafe.ai/v1/systemone` (`global`, `1.0x`), `https://api.us.typesafe.ai/v1/systemone` (`us`, `1.1x` input cost multiplier), and `https://openrouter.ai/api/v1/decisions` (`openrouter`, requires `global` region and `jev-1.16.0`, converts multipart image parts into base64 `data:` URIs). Closed SSRF allowlist (`ALLOWED_JEV_ENDPOINTS`) with `redirect: 'error'` and `20s` per-attempt timeout.
- **Compression & bounds:** Payloads `>= 1 KiB` compress with Node 22 built-in `node:zlib` `zstd` (`ZSTD_c_windowLog <= 23`, toggleable via `settings.jevZstd`, `JEV_ZSTD=0`, or CLI `--no-zstd`). Pre-flight `32 MiB` request cap (`JEV_MAX_REQUEST_BYTES`) and `2 MiB` bounded streaming response cap (`JEV_MAX_RESPONSE_BYTES`).
- **Private reference store:** Normalized reference images live in TypeCheck's private object store (`OBJECT_DIR`), never in a hosted provider library.

## Exact normalized-image hash precheck

Before every eligible reference comparison, TypeCheck compares the SHA-256 of the normalized JPEG output (auto-oriented, metadata-stripped, `768×768` contain/white canvas, baseline JPEG quality 90) when `hashVersion` matches `NORMALIZATION_HASH_VERSION`:
- **Hit (`provenance: "exact_hash"`):** Emits `probability: null`, `model: null`, `verified: false`, `referenceRevision`, `hashVersion`, and `policyFingerprint`. Completely bypasses Jev, credentials, daily request quotas, and usage ledgers (`hashComparisons` counts handled comparisons without inventing saved tokens or dollars).
- **Miss / legacy unversioned reference:** Inequality or missing `hashVersion` is not a nonmatch—it falls through to Jev comparison normally. Legacy unversioned references are never silently backfilled; re-upload from source to derive a current `hashVersion`.
- **Safeguards:** Hash equality is deterministic matching evidence, not automatic punishment authority. Unmet execution gates (such as missing approval or severe second verification) route exact matches to non-punitive human review (`exact_hash:<reason>`) without calling Jev. Hash-only calibration hits do not count toward Jev positive/negative minimums, though any deterministic false positive blocks approval.

## Single-state reference batching, deduplication, and selective Pass 2

For Jev reference comparisons, TypeCheck minimizes redundant image encoding and API calls without hiding any reference behind an approximate index:
- **Cross-rule `(referenceId, mode)` deduplication:** Within an attachment evaluation, if multiple rules reference the same `(referenceId, mode)` (and identical curated exemplar set), TypeCheck evaluates that pair once and fans the result out to every dependent rule (each retaining its own `policyFingerprint` and threshold check).
- **Single-state batching (`makeBatchedComparison`, `chunkReferenceBatch`):** Up to `JEV_MAX_BATCH_REFERENCES = 16` reference comparisons per chunk (also bounded by `32 MiB - 256 KiB` payload headroom and base64 overhead on OpenRouter) share one `state` containing the submitted image and deduplicated reference assets, paying submitted-image tokens once per batch instead of once per reference.
- **Selective Pass 2 verification:** Pass 1 evaluates all eligible batched references. Only comparisons that meet at least one dependent rule's threshold **and** require second verification (`rule.secondVerification` or severe `kick`/`ban`) run a conservative Pass 2 verification batch. Non-matching references never incur Pass 2 calls.

## Modes, full primitives, and deterministic precedence

- **Reference modes:**
  - `exact`: same source image and composition (allowing resize, recompression, format conversion).
  - `transformed`: same source image with small crops, borders, overlays/watermarks, or minor color changes.
  - `partial`: reference source image recognizably present inside a larger composition/collage. Supports optional diagnostic **`box` localization** (`rule.localize: true` + `settings.boxLocalizationEnabled: true` on `jev-1.16.0` or `jev-1.14.0`), returning normalized `{ top, bottom, left, right, confidence }` rendered as SVG overlays in Test preview and numeric coordinates in logs.
  - `semantic`: separately enabled (`settings.semanticEnabled`) and strictly **review-only** (`semantic_review_only`).
- **Additional rule types & primitives:**
  - `content` (`image-content-v1`): reference-free image policy with readability/context gates and optional diagnostic `box` localization ([docs/CONTENT_ANALYSIS.md](CONTENT_ANALYSIS.md)).
  - `text` (`message-text-v1`): opt-in native message text policy ([docs/TEXT_MODERATION.md](TEXT_MODERATION.md)).
  - `score` (`jev-score-v1`, opt-in `scoreRulesEnabled`): graduated `2..10`-level severity rubric (`0..N-1`) with per-level actions/timeouts.
  - `choice` (`jev-choice-v1`, opt-in `choiceRulesEnabled`): single-pass `2..255`-category taxonomy with per-category thresholds, actions, and optional `reviewChannelId` (falling back to `settings.logChannel`).
  - `any_image` (opt-in `anyImageEnabled`): presence rule that does not call Jev or use numeric thresholds.
  - **`confidenceGate`** (`0.05..1.0`, per-rule overriding `settings.confidenceGate`): routes assessments whose confidence falls below the gate to non-punitive human review (`reason: "low_confidence"`).
  - **Curated guild exemplars (`exemplarsEnabled`):** Up to 4 library images (`positive`/`negative` with optional note) attached to `content`, `score`, `choice`, `individual`, `group`, or `any_match` rules and bound into `fingerprint()`.
- **Deterministic precedence (`server/policy.ts`):** All eligible rules evaluate and resolve to **at most one user-level sanction per message**. Higher numeric `priority` wins; ties break by rule type order:
  1. `individual`
  2. `group`
  3. `any_match`
  4. `content`
  5. `text`
  6. `score`
  7. `choice`
  8. `any_image`
  followed by ascending rule ID. Within a rule, eligible non-low-confidence matches outrank review-only matches, exact-hash hits outrank Jev scores, higher scores/probabilities win, and on exact ties unverified matches sort ahead of verified matches so conflicting verification conservatively suppresses severe execution.

## Configurable match thresholds

Shared configuration in `shared/domain.ts` provides **Standard (`0.70`)** and **Strict (`0.90`)** presets plus Custom numeric values from `0.5` through `1.0` inclusive. **Thresholds are practical starting points, never accuracy guarantees or claims of 90% accuracy.**

- New rules default to `0.70`. New server action floors default to `0.70` for `none`, `review`, `warn`, and `delete`, and `0.90` for `timeout`, `kick`, and `ban` (with `timeout <= kick <= ban` enforced).
- Effective thresholds:
  - Standard/content/text/reference rules: `effectiveThreshold = max(rule.threshold, settings.thresholds[rule.action])`.
  - `score` rules: `effectiveThreshold = max(rule.threshold, settings.thresholds[selectedLevel.action])`.
  - `choice` rules: `effectiveThreshold = max(rule.threshold, selectedCategory.threshold, settings.thresholds[selectedCategory.action])`.
  - `any_image` and `exact_hash`: numeric thresholds do not apply (`thresholdApplies: false`, `effectiveThreshold: null`).
- **Fallback human review:** If no rule qualifies for its configured action and `settings.uncertain === "review"`, an eligible Jev candidate with `settings.thresholds.review <= probability < effectiveThreshold` opens a non-punitive human review event (`reason: "uncertain"`). Setting `settings.uncertain = "ignore"` disables fallback review without suppressing explicit `review` rules, `low_confidence` gates, or `insufficient_evidence` abstentions.
- Existing saved thresholds remain untouched across upgrades; rule saves clear approval, and floor edits invalidate stale fingerprints.

## Calibration, side-by-side model comparison, and approval gates

- **Approval requirements:** Punitive rules require a current server-manager approval fingerprint (`POST /rules/{id}/approve`) bound to rule definition, model, prompt/primitive version, thresholds, `confidenceGate`, `localize`, references, and curated `exemplars`. Normal punitive rules need at least `1` unique positive and `1` unique negative calibration trial; severe (`kick`/`ban`) rules need at least `5` distinct positives, `20` distinct negatives, a true-positive observation, zero false positives, `highImpactEnabled: true`, and mandatory second verification.
- **Server-authoritative eligibility (`GET /rules/{id}/calibration`):** Every trial carries `eligibility: { current, counted, reason, model, activeModel }`, produced by the same `assessCalibration()` check in `server/policy.ts` that approval enforces. `current` means the trial matches the rule's present fingerprint and model; `counted` means it adds to the required totals; `reason` says why not (for example `different_configuration`, `different_model`, `exact_hash_match`, `insufficient_evidence`, or `duplicate_sample`). `?view=eligibility` returns the whole assessment with `fingerprint`, `readiness`, `blocker` (the error approval would return), `eligible`, `permitted`, and `approvable`. The Activity shows these values and never infers them from dates or the newest trial.
- **Approving what was reviewed:** `POST /rules/{id}/approve` accepts the optional `fingerprint` from that view and returns `409 rule_changed_since_review` when the rule, model, action floors, references, or pack content changed in between. Approval always rechecks permission, the rule, and all trials under the guild lock, with or without it.
- **Unusable saved rules:** A saved rule that the write parser (`parseRule()`) would refuse, such as one with a text value like `"false"` in a switch, an unknown mode, or an out-of-range priority, is left out of evaluation by itself, with no paid call, review, approval, or enforcement; every other rule runs normally. The rules list reports the cause in `configurationIssue`, and the audit log records `rule.skipped_invalid` once per saved revision and process. A saved threshold from `0` up to the `0.5` write minimum is the one exception: it stays usable because the action floor applies. Edit and save the rule to repair it.
- **Calibration sources (`POST /rules/{id}/test`):** Supports uploaded files (`base64` or up to 4 `images[]` with `multimodal: true`), same-guild Discord `messageUrl`, guild library `imageIds`, or `text`, plus optional transient `embeds`, `repliedTo`, and `postingContext`/`context`. Inspect probability and confidence distributions in **Cost & Usage** (`GET /analytics/calibrations`).
- **`503 evaluation_deadline_exceeded`:** The test or comparison reached its `110s` limit. Retry with fewer samples per request (for example one or two images instead of twenty). Trials that finished before the limit may already be saved, so reload the calibration history before repeating them.
- **Side-by-side model migration (`POST /rules/{id}/compare-model`):** Evaluates the active model and a candidate `targetModel` (e.g., `jev-1.14.0` vs. `jev-1.16.0`) on the same sample under `purpose: "model_migration_test"`, reporting probability deltas, decision flips, and token deltas without enforcing. Passing `expected` + `recordCalibration: true` pre-populates calibration trials bound to `targetModel` (inspectable via `GET /rules/{id}/calibrations?targetModel=jev-1.16.0`) before switching `settings.model`.
- **Statistical caution:** Approval minimums are operational gates, not validated error-rate proofs. Two calls to the same model share correlated errors; calibrate on representative held-out community examples before enabling automatic enforcement.

## Evaluation CLI (`npm run evaluate`)

After building, supply `TYPESAFE_EVAL_KEY` via your shell or secrets manager (never commit keys):

```bash
TYPESAFE_EVAL_KEY=... npm run evaluate -- \
  --model jev-1.16.0 \
  --compare-model jev-1.14.0 \
  --batch \
  --batch-size 8 \
  --region global \
  --gateway typesafe \
  fixtures/manifest.json
```

Supported flags (`server/evaluate-cli.ts`):
- `--model <jev-X.Y.Z>` (default `JEV_MODEL` or `jev-1.16.0`)
- `--compare-model <jev-X.Y.Z>` (side-by-side baseline vs. candidate metrics, flipped cases, probability deltas, and token/cost deltas)
- `--batch` and `--batch-size <1..16>` (enables single-state reference batching and reports `httpCalls`, `sequentialEquivalentCalls`, `callsSaved`, `batchedAttempts`, and `averageBatchSize`)
- `--region <global|us>`
- `--gateway <typesafe|openrouter>`
- `--no-zstd` (disables `zstd` request compression)

The CLI caps manifests at `500` cases and `1,000` attempts, never calls Discord, supports optional `JEV_EVAL_PRICING`, and writes `evaluation-results.json` with `productionAccuracyAccepted: false` and `approvalGranted: false`.

## Durable usage, packs, and related docs

- Usage accounting, Jev 1.16 pricing templates, batching savings, and 262K long-context budget guardrails: [docs/COSTS.md](COSTS.md).
- Image content analysis, `score`/`choice`/`box`, and multimodal context: [docs/CONTENT_ANALYSIS.md](CONTENT_ANALYSIS.md).
- Native text moderation: [docs/TEXT_MODERATION.md](TEXT_MODERATION.md).
- Portable reference/primitive packs (v1 and v2): [docs/MODERATION_PACKS.md](MODERATION_PACKS.md).
