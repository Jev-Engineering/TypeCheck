# Reusable moderation packs (v1 and v2)

Pack administration is restricted to **server managers** (guild owner, live Discord Administrator, or live Discord Manage Server). Delegated roles cannot import or export packs. See [docs/PERMISSIONS.md](PERMISSIONS.md).

Open **Moderation packs** in the Activity to select a bundled starter or upload a `.typecheck.json` pack, run a dry-run validation preview, resolve any conflicts and channel/role mappings, preview again, and apply atomically. Importing never deploys software or enables automatic moderation.

## Format v1 and Format v2 compatibility

TypeCheck supports two versioned UTF-8 JSON container formats (`shared/packs.ts`) with **100% backward compatibility** for existing v1 packs:
- **`format: "typecheck-pack-v1"`:** Original portable container supporting `groups`, `images`, `definitions` (`image-content-v1`), `rules` (`individual`, `group`, `any_match`, `any_image`, `content`, `text`), and baseline policy settings/grants.
- **`format: "typecheck-pack-v2"`:** Extends the container to export, preview, and import full Jev 1.16 LTS capabilities:
  - **`score` rules** (`jev-score-v1` graduated 2–10 level rubrics) and **`choice` rules** (`jev-choice-v1` 2–255 category taxonomies).
  - **`choice_review` channel bindings:** Any non-null `choice.categories[].reviewChannelId` exports as a portable channel binding with `purpose: "choice_review:<portableRuleId>:<categoryKey>"`. During import, mapped bindings resolve to verified destination text/announcement channels, while **unmapped `choice_review` channel bindings are safely cleared to `null`** (falling back to `settings.logChannel`) rather than carrying stale cross-guild channel IDs.
  - **Diagnostic `box` localization (`localize: true`)** on `content` and `partial`-mode reference rules.
  - **Confidence gates (`confidenceGate`)** on rules and global policy settings.
  - **Curated guild exemplars (`exemplars[]`):** Exporting any rule with `exemplars` automatically closes its image/group dependencies, rewrites each exemplar's `imageId` to its portable ID, and declares explicit `image:<portableImageId>` entries in `component.dependencies[]`. On import, exemplar references are remapped to the destination guild's imported or adopted image UUIDs.
  - **v2 policy settings (`V2_POLICY_SETTING_KEYS`):** `scoreRulesEnabled`, `choiceRulesEnabled`, `boxLocalizationEnabled`, `confidenceGate`, `embedModerationEnabled`, `multimodalStateEnabled`, `longContextEnabled`, `replyContextEnabled`, `exemplarsEnabled`, `jevRegion`, `jevGateway`, and `jevZstd`.

**Export format selection (`POST /api/g/{guildId}/packs/export`):**
- Optional `format` accepts `"typecheck-pack-v1"` or `"typecheck-pack-v2"`.
- When `format` is omitted, TypeCheck automatically emits `typecheck-pack-v2` if any exported component or setting uses v2 features (`detectPackV2Features()`: `score`, `choice`, `box`, `confidence_gate`, `exemplars`, `embeds`, `multimodal`, `long_context`, `reply_context`, `jev_routing`), and `typecheck-pack-v1` otherwise.
- Explicitly requesting `format: "typecheck-pack-v1"` strips `V2_POLICY_SETTING_KEYS` from `policy.settings` when components are v1-compatible, and fails closed with `400 pack_v2_format_required` if any selected rule component requires v2 features.
- Preview responses include `pack.format` and `pack.v2Features[]` so managers see exactly which Jev 1.16 features a pack uses before applying.

## Export scope and exclusions

Select individual groups, reference images, standalone content definitions, rules, or **Complete configuration**. Export captures policy and asset bytes atomically under the guild transaction lock and automatically closes required dependencies (a group includes its images; an image includes its group; a rule includes its reference/group/all-library images plus all `image:<id>` exemplar dependencies).

**Excluded from every pack:** API keys/credentials, master keys, OAuth/sessions, moderation events, calibration trials, evaluations, jobs, historical scans, usage/cost ledgers, action receipts, audit logs, leadership/throttle state, raw database IDs, filesystem paths, and starter-installation markers. Review administrator-authored free-text fields (names, criteria, exemplar notes, reasons) before sharing.

## Conflict handling, destination safety, and mappings

- **Keep by default:** Matching pack/component identities keep existing destination records (including local edits). Replacing a rule requires explicit per-component choice (`"replace"`) and resets its approval and enabled state.
- **Exact normalized-digest adoption:** Uploaded assets matching an existing destination image's normalized SHA-256 are adopted rather than duplicated (flagged as a conflict in preview).
- **Deletion tombstones:** Previously imported and deleted components remain deleted unless **Restore components previously deleted** (`restoreDeleted: true`) is explicitly checked.
- **Mandatory destination safety:**
  - Source approvals are forbidden in pack files; imported rules always start with `enabled: false`, `automatic: false`, `approval: null`.
  - Applying global policy (`options.policy: true`) always forces `enforcement: false` and `highImpactEnabled: false`, validates model compatibility (`boxLocalizationEnabled` and `longContextEnabled` checked against target model), requires explicit mappings for policy channel/role bindings (checking both manager and bot channel access), and blocks on conflicting existing delegated grants rather than silently overwriting permissions.
  - Unmapped `choice_review` bindings on imported `choice` rules clear `reviewChannelId` to `null`.

## Container schema and security limits

The pack file is strictly plain UTF-8 JSON (no ZIP/tar archives, symlinks, remote asset URLs, or executable payloads). Portable IDs match `[a-z][a-z0-9-]{0,79}` (exemplar dependencies in v2 use `image:<portableId>`).

| Field | Meaning |
|---|---|
| `format` | `"typecheck-pack-v1"` or `"typecheck-pack-v2"`. |
| `id`, `version`, `description` | Stable pack identity, publisher version, and plain-language scope. |
| `compatibility` | App `0.1.0`, schema `004` (expand-only compatible through `005`), `image-content-v1` prompt protocol, pinned Jev model (`jev-1.16.0` / `jev-1.14.0` / `jev-1.13.0`), and normalization build version. |
| `provenance` | Declared source and redistribution notice (untrusted metadata; not legal rights). |
| `components[]` | `{ id, kind, name, dependencies[], value }` for `groups`, `images`, `definitions`, `rules`. |
| `assets[]` | `{ id, sha256, base64, normalized? }` embedding actual image bytes + raw-byte SHA-256. |
| `policy` | Optional `{ settings, bindings[], grants[] }` or `null`. |
| `evidence[]` | Untrusted historical declarations `{ kind, digest, source, details }` (`template`, `human_review`, `software`, `model_evaluation`, `live`). |

**Canonical JPEG MCU bitstream check (`server/packs.ts`):** Original assets normalize through `sharp` (`8 MiB`, `24 MP`, non-animated JPEG/PNG/WebP/GIF). When an asset carries `normalized === NORMALIZATION_HASH_VERSION`, TypeCheck validates its baseline `768×768` SOF0 headers (rejecting `COM`, `APP1..15` EXIF/ICC/XMP, progressive `SOF2`, and `DRI`), matches quantization/Huffman tables against a freshly normalized reference, and decodes **every Huffman MCU block through `EOI` (`FF D9`) with zero trailing bytes** (`verifyCanonicalJpegScan()`) before retaining the bytes verbatim. Assets from other normalization builds re-normalize locally with an explicit compatibility warning.

**Resource limits:** `48 MiB` JSON container (`PACK_BODY` adds `256 KiB` wrapper), `32 MiB` decoded assets, `250` assets, `1,000` components, `1,000` mappings, `50` evidence entries (`20,000` bytes each), `100,000` structural nodes, and `32` nesting levels. Zero Jev API calls occur during validation, preview, or import.

## Evidence digest binding

The configuration digest is SHA-256 of canonical JSON (recursively sorted keys, preserved array order, zero whitespace) over the pack with `evidence: []`. Any modification to assets, compatibility versions, model, prompts, primitives, exemplars, thresholds, or settings makes historical evidence visibly stale in preview. Imported evidence never grants destination approval.

## Bundled starters (5 starters)

| Starter ID | Format | Contents and actual status |
|---|---|---|
| `reviewed-scam-references` | `typecheck-pack-v1` | 33 owner-supplied scam images (reviewed 2026-10-17) in one group. Human positive labels only; no negative/held-out split or measured accuracy. |
| `image-scam-analysis` | `typecheck-pack-v1` | Editable scam content definition + disabled review-only `content` rule. Supplied template; not model-evaluated. |
| `combined-scam-setup` | `typecheck-pack-v1` | 33 scam references + separate disabled reference-match and image-content review rules. References do not condition the content prompt. |
| `custom-template` | `typecheck-pack-v1` | Editable observable-policy definition + disabled review-only `content` rule. Customize and test before approval. |
| `jev-1.16-moderation-suite-v2` | `typecheck-pack-v2` | **Packs v2 starter** targeting `jev-1.16.0` (`v2Features: ["score", "choice", "box", "confidence_gate"]`): includes a disabled review-only `score` severity rubric (`harassment_toxicity_text`, `confidenceGate: 0.7`), multi-class `choice` triage taxonomy (`moderation_triage_text`, `confidenceGate: 0.7`), and localized `content` scam rule (`localize: true`, `confidenceGate: 0.75`) plus standalone definition. Supplied templates only; **not model-evaluated or live-validated**. |

Standalone `.typecheck.json` files and `starters/SHA256SUMS` are not committed to Git (removed in Wave 0 hygiene); build them on demand after compiling via `node scripts/build-starter-packs.mjs` (also built and uploaded as the `starter-packs` artifact in CI). See [starters/README.md](../starters/README.md) and [data/scams/README.md](../data/scams/README.md).

## Atomicity, HKDF preview MACs, and persistence

- **HKDF preview MAC:** Preview returns a 10-minute HMAC-SHA256 token signed with `Vault`'s dedicated HKDF subkey (`typecheck:pack-preview-hmac:v1`) and verified with `timingSafeEqual`, binding guild, actor, full input, choices, mappings, and destination snapshot across replicas. Any concurrent edit, expiry, or master-key rotation yields `409 pack_preview_stale_retry`.
- **Atomic SQL + safe orphan collection:** Both PostgreSQL and MySQL commit groups, images, definitions, rules, settings, grants, receipts, and audit entries in one guild-locked transaction. Content-addressed object files written before a failed DB commit are collected safely by hourly leader maintenance once older than 24 hours.
- **Migrations:** Pack tables (`pack_definitions`, `moderation_packs`) were added by expand-only migration `004_packs.sql` and indexed by `005_indexes_and_precision.sql` (both PostgreSQL and MySQL).

## Workflow images

Offline integration screenshots from the synthetic UI harness (real HTTP handlers against in-memory storage; faked Discord/model transports—not live Discord acceptance):

![Starter selection, offline desktop Activity](assets/packs/starters-desktop.png)
![Validated import preview, offline desktop Activity](assets/packs/import-preview-desktop.png)
![Import preview on a 390px mobile viewport, offline Activity](assets/packs/import-preview-mobile.png)

See [docs/PACK_VALIDATION.md](PACK_VALIDATION.md) for local validation commands and limitations.
