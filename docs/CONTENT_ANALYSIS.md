# Image content analysis, visual primitives, and multimodal context

Image content analysis (`type: "content"`, `image-content-v1`), image-modality `score` (`jev-score-v1`) and `choice` (`jev-choice-v1`) rules, diagnostic `box` localization, and opt-in multimodal whole-message context (`multimodal-state-v1`) evaluate visible imagery and explicitly enabled message context using Jev 1.16 LTS (`jev-1.16.0`) without requiring exact reference matches.

## Jev 1.16 LTS transport and model support

- **Supported pinned models (`shared/jev-models.ts`):**
  - `jev-1.16.0` (**default, LTS through `2028-12-16`**): `131,072`-token standard context (`262,144` opt-in long-context via `TypeSafe-Danger-Zone-Long-Context: true`), supports `noul`, `choice`, `score`, and `box`, plus OpenRouter (`typesafe/jev-1.16`).
  - `jev-1.14.0`: `32,768`-token context, supports `noul`, `choice`, `score`, and `box`.
  - `jev-1.13.0` (legacy): `32,768`-token context, supports `noul`, `choice`, and `score` (**no `box` localization**).
  Moving aliases are rejected. Saved guild models are never rewritten automatically.
- **Wire transport (`server/jev.ts`):** Multipart RFC 7578 requests (`TypeSafe-Danger-Zone-Images: true`) to `https://api.typesafe.ai/v1/systemone` (`global`), `https://api.us.typesafe.ai/v1/systemone` (`us`, `1.1x`), or JSON base64 `data:` URI payloads to `https://openrouter.ai/api/v1/decisions` (`openrouter`, `global` + `jev-1.16.0` only). Payloads `>= 1 KiB` use Node 22 built-in `node:zlib` `zstd` (`ZSTD_c_windowLog <= 23`, toggleable via `jevZstd` / `JEV_ZSTD=0` / `--no-zstd`), subject to `32 MiB` pre-flight request cap, `2 MiB` bounded streaming response cap, `redirect: 'error'`, and `20s` per-attempt timeout.
- **Image preparation:** Bounded `sharp` decoding (`8 MiB`, `24 MP`, still non-animated JPEG/PNG/WebP/GIF only) normalizes every submitted image to a metadata-stripped, auto-oriented `768×768` baseline JPEG (quality 90).

## Content definitions and single-state batching

An `image-content-v1` definition specifies `preset`, `presetVersion: 1`, `question`, `positive`, `negative`, `exceptions`, `contextRequirements`, `contextSource` (`"image_only"` | `"posting_message"`), `requirePromotion`, `requireReadableText`, and up to `8` diagnostic `supporting` Noul predicates. Thirteen editable presets (`CONTENT_PRESETS`) cover scams, phishing, impersonation, financial pressure, suspicious software instructions, harassment, threats, privacy, promotion, community conduct, sensitive-content triage, context, and custom questions.

- **Strict context partitioning (`partitionContentByContext`, `partitionScoreByContext`, `partitionChoiceByContext`):** Multiple active image rules are packed into a **single Jev `state` request** per partition so image tokens are paid once rather than per rule. Rules configured with `contextSource: "image_only"` are **strictly separated** from rules configured with `contextSource: "posting_message"`—an `image_only` rule never receives posting caption text in its `state`.
- **Selective Pass 2 verification:** Pass 1 evaluates all partitioned rules in one batched call (chunked within question and `32 MiB` byte limits). Only rules whose Pass 1 verdict is eligible **and** requires second verification (`rule.secondVerification` or severe `kick`/`ban` action) run a conservative Pass 2 verification batch. Non-matching rules never waste Pass 2 calls.
- **Decision gates:**
  - `effectiveThreshold = max(rule.threshold, settings.thresholds[rule.action])` (`meetsThreshold = primaryProbability >= effectiveThreshold`).
  - Readability (`READABILITY` Choice) and context (`CONTEXT` Choice) gates must pass; `partially_readable`, `insufficient_detail`, `unsupported`, or `insufficient_context` abstain to human review.
  - When `requirePromotion: true`, the promotion Noul must independently meet `effectiveThreshold` and context must be `solicitation` or `endorsement` (excluding `warning`, `reporting`, `education`, `satire`, `quotation`).
  - Diagnostic `supporting` predicates never override gates or trigger sanctions independently.

## Full primitives: `score`, `choice`, diagnostic `box`, and `confidenceGate`

- **Image `score` rules (`jev-score-v1`, opt-in via `settings.scoreRulesEnabled`):** Graduated `2..10` contiguous levels (`0..N-1`), each with its own `label`, `description`, `action`, `deleteMessage`, and `timeoutSeconds` (e.g., `scam_image_severity` 0–3 starter). Max `8` enabled `score` rules across image + text modalities. Supports `image_only` or `posting_message` context partitioning.
- **Image `choice` rules (`jev-choice-v1`, opt-in via `settings.choiceRulesEnabled`):** Single-pass `2..255` mutually exclusive categories (`[a-z][a-z0-9_]{0,47}`), each with its own `action`, `threshold`, `deleteMessage`, `timeoutSeconds`, and optional per-category `reviewChannelId` (e.g., `image_threat_taxonomy` starter). Max `8` enabled `choice` rules across image + text modalities. When a `choice` rule routes to review, TypeCheck delivers notifications to `category.reviewChannelId` first and falls back to `settings.logChannel` if the category channel is unset or unreachable.
- **Diagnostic model-gated `box` localization (`rule.localize` + `settings.boxLocalizationEnabled`):**
  - Supported on `content` rules and `partial`-mode reference rules when the active model supports `box` (`jev-1.16.0` or `jev-1.14.0`; rejected on `jev-1.13.0` with `box_localization_unsupported_by_model`).
  - Emits an additional diagnostic `box` question in the same request (`+1` toward the 104-question active content cap) returning validated unit-interval coordinates `{ top, bottom, left, right, confidence, label? }` (`validateBoxResult()`).
  - Rendered as zero-`innerHTML` SVG overlays (`createElementNS`) over the transient sample preview in the Activity Test dialog, and persisted strictly as numeric coordinate metadata (`boxes[]`) in evaluations/logs (never storing raw image pixels). **Boxes are strictly diagnostic evidence for moderator review and never authorize punitive actions on their own.**
- **Confidence gate (`rule.confidenceGate` / `settings.confidenceGate`, range `0.05..1.0`):** Per-rule setting overrides guild default (`effectiveConfidenceGate()`). If a content rule's `readabilityConfidence` or `contextConfidence`, or a `score`/`choice` rule's `confidence`, falls below the active gate, policy resolution forces non-punitive `review` with `reason: "low_confidence"`.

## Opt-in multimodal whole-message `state` (`multimodal-state-v1`)

When a server manager enables `settings.multimodalStateEnabled = true`, live worker processing (`server/worker.ts`) and multimodal tests (`POST /rules/{id}/test` with `multimodal: true`) evaluate the message holistically in one Jev `state` (`server/multimodal.ts`):
- **Up to 4 attachments + overflow fallback:** Combines up to `MULTIMODAL_LIMITS.maxAttachments = 4` normalized image attachments in `state.attachments[]` alongside `state.content` / `state.authorSuppliedContext`. If a message contains more than 4 supported attachments, attachments `1..4` run through the whole-message multimodal evaluation and attachments `5+` cleanly fall back to per-attachment evaluation so no image is silently dropped.
- **Transient Discord embeds (`settings.embedModerationEnabled` or `multimodalStateEnabled`):** Sanitizes up to `10` embeds (`25` fields/embed, `4,000` chars combined `embedText`, HTTPS-only `imageUrl`/`thumbnailUrl`) into transient `state.embeds` and `state.embedText`. Embed-only messages (no image attachments) can trigger `content`/`score`/`choice` evaluation under multimodal mode.
- **Strict same-guild speaker-isolated `repliedTo` (`settings.replyContextEnabled`):** Only replies proven to originate in the same guild with standard reply reference type (`message_reference.type === 0` or omitted; forwards and cross-guild snapshots rejected) are included as `state.repliedTo` (max `2,000` chars) with `authorRole: "replied_to_author"` and explicit speaker-isolation instructions prohibiting attribution of the replied-to author's words to the posting author.
- **Curated guild exemplars (`settings.exemplarsEnabled`):** Up to `4` guild reference-library images (`rule.exemplars[]`, each labeled `"positive"` or `"negative"` with an optional `300`-char note) can be attached to `content`, `score`, `choice`, `individual`, `group`, or `any_match` rules. Exemplars are deduplicated by SHA-256 within the request assets, explicitly labeled as curated guild guidance, and bound by image ID, SHA-256, revision, hash version, object key, label, and note into the rule's approval `fingerprint()`.
- **262K long-context opt-in (`settings.longContextEnabled`):** Available only on `jev-1.16.0`. Allows posting context exceeding `2,000` characters and larger multi-attachment/exemplar payloads up to `262,144` estimated tokens via `TypeSafe-Danger-Zone-Long-Context: true` (enforced by `server/jev-budget.ts`).

## Context, privacy, approvals, and resource caps

- **Zero raw user content retention:** Raw posting captions, embeds, and replied-to text exist transiently in memory only; both `Worker.ingest` and `SqlStore.enqueue` strip `content`, `embeds`, and `repliedTo` before writing SQL jobs, storing only SHA-256 digests (`textDigest`, `embedDigest`, `replyDigest`) so edits invalidate stale jobs cleanly.
- **Approvals & fingerprints:** New or converted `content`, `score`, and `choice` rules start with `automatic: false`. Saving clears approval. `fingerprint()` binds definition, actions, thresholds, `confidenceGate`, `localize`, `exemplars`, model, context settings, prompt version, and normalization version. Abstaining or low-confidence calibration samples cannot count toward approval.
- **Unusable saved rules:** A malformed `content`, `score`, or `choice` definition, or a malformed exemplar entry, removes only that rule from single-image, whole-message, and historical evaluation. It makes no paid call and is reported through `configurationIssue` on the rules list. An exemplar whose library image was deleted is different: evaluation still fails closed with `exemplar_image_not_found` until the rule is edited.
- **Test time limit:** On `503 evaluation_deadline_exceeded`, retry with fewer images per request. See [docs/MATCHING.md](MATCHING.md) for how the server reports which calibration samples count.
- **Resource caps:** `8` active `content` rules (`104` total active questions including `5` base questions + up to `8` supporting predicates + `1` optional `box` per rule), `8` active `score` rules, `8` active `choice` rules, `4` attachments per multimodal call, `4` exemplars per rule, `10` embeds, `2,000`-char standard caption (extended only with `longContextEnabled`), and `110s` HTTP test / `120s` worker evaluation deadlines.

## Evaluation CLI (`npm run evaluate:content`)

Synthetic challenge fixtures live in `fixtures/content/manifest.json` (regenerated via `node scripts/generate-content-fixtures.mjs`). After explicit operator authorization for paid calls, supply `TYPESAFE_EVAL_KEY` securely with `ALLOW_PAID_CONTENT_EVALUATION=true`:

```bash
ALLOW_PAID_CONTENT_EVALUATION=true TYPESAFE_EVAL_KEY=... \
  npm run evaluate:content -- \
  --model jev-1.16.0 \
  --compare-model jev-1.14.0 \
  --region global \
  --gateway typesafe \
  fixtures/content/manifest.json
```

Supported flags (`server/content-evaluate-cli.ts`):
- `--model <jev-X.Y.Z>` (default `JEV_MODEL` or `jev-1.16.0`)
- `--compare-model <jev-X.Y.Z>` (runs side-by-side baseline vs. candidate comparison with flip counts, readability/context shift counts, probability deltas, and token/cost deltas)
- `--region <global|us>`
- `--gateway <typesafe|openrouter>`
- `--no-zstd` (disables `zstd` request compression)

Optional `CONTENT_EVAL_THRESHOLD` and `JEV_EVAL_PRICING` configure thresholds and operator pricing estimates. Reports preserve partial results on error and always mark `productionAccuracyAccepted: false` and `approvalGranted: false`.

## Portable packs

Moderation Packs v2 (`typecheck-pack-v2`) export and import `content`, `score`, and `choice` rules, `localize` flags, `confidenceGate`, `choice_review` channel bindings, and `image:<id>` exemplar dependencies with 100% v1 backward compatibility. See [docs/MODERATION_PACKS.md](MODERATION_PACKS.md).
