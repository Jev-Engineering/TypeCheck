# Official-source research notes and architecture decisions

These notes record official documentation references consulted during design alongside TypeCheck's architecture decisions. Documentation observations are not live API receipts or measured provider accuracy.

## Documentation index (reconciled December 17, 2026)

For the current implementation across Waves 0–8 (Jev 1.16 LTS, single-state batching, full primitives, multimodal context, Packs v2, and security/deployment hardening), see:
- [Management API](API.md)
- [Security design & review](SECURITY.md)
- [Operations & troubleshooting](OPERATIONS.md)
- [Production deployment](DEPLOYMENT.md)
- [Dependencies & container review](DEPENDENCIES.md)
- [Estimated Jev input-token costs & calibration histograms](COSTS.md)
- [Image content analysis, visual primitives & multimodal context](CONTENT_ANALYSIS.md)
- [Native message text moderation](TEXT_MODERATION.md)
- [Matching, primitives, calibration & evaluation](MATCHING.md)
- [Reusable moderation packs (v1 & v2)](MODERATION_PACKS.md)
- [Validation record](../VALIDATION.md)

## Official API references (baseline October 2026 · reconciled December 2026)

| Source | Implementation status & relevance |
|---|---|
| https://docs.typesafe.ai/images | Image opt-in header (`TypeSafe-Danger-Zone-Images`), multipart assets, preparation limits, and multimodal state |
| https://docs.typesafe.ai/api | System One endpoint (`api.typesafe.ai`, `api.us.typesafe.ai`), OpenRouter `/api/v1/decisions` compatibility, `zstd` request compression, typed questions/answers, and usage/error shapes |
| https://docs.typesafe.ai/models | Explicit pinned versioned model IDs (`jev-1.16.0` LTS through Dec 16, 2028; `jev-1.14.0`; `jev-1.13.0`); moving aliases rejected |
| https://docs.typesafe.ai/primitives/noul | Structured match/policy probability in `[0, 1]`, used for reference matching, content analysis, and native text rules |
| https://docs.typesafe.ai/primitives/choice | Implemented for readability/context gates and opt-in multi-class `choice` rules (`2..255` categories with per-category `reviewChannelId` routing) |
| https://docs.typesafe.ai/primitives/score | Implemented for opt-in graduated `score` severity rubrics (`2..10` levels with per-level actions) |
| https://docs.typesafe.ai/primitives/box | Implemented as optional, model-gated (`jev-1.16.0`/`jev-1.14.0`) diagnostic localization on `content` and `partial`-mode reference rules (SVG test overlays & numeric log coordinates; never independently punitive) |
| https://docs.discord.com/developers/activities/building-an-activity | Embedded SDK initialization, authorization, and authentication flow |
| https://docs.discord.com/developers/activities/development-guides/networking | Activity URL mappings and proxy origin |
| https://docs.discord.com/developers/events/gateway | Gateway v10 lifecycle, intents, message creates/edits, embeds, and same-guild `referenced_message` |
| https://docs.discord.com/developers/topics/permissions | Live permission bits (`Administrator`, `Manage Server`, channel overwrites) and role hierarchy |
| https://docs.discord.com/developers/resources/guild | Member timeout, kick, and ban operations |

Baseline October 2026 observations: the initial v0.1.0 candidate implemented only `noul` and deferred `choice`/`score`/`box`; Waves 6a–7b upgraded TypeCheck to Jev 1.16 LTS (`jev-1.16.0`) and implemented all four primitives (`noul`, `choice`, `score`, `box`), single-state batching, `zstd` compression, regional/OpenRouter routing, and opt-in multimodal whole-message context while preserving strict pinned model IDs and treating live provider/Discord validation as an operator acceptance gate (`ACCEPTANCE_APPROVED=0`).

No TypeSafe persistent hosted reference library is assumed. No free API usage, unlimited throughput, exact accuracy, or unverified billing claim is invented. Integration code and offline tests remain independently inspectable.

## Native text moderation (October 17, 2026)

Official sources checked October 17, 2026: [TypeSafe quickstart](https://docs.typesafe.ai/introduction/quickstart), [models](https://docs.typesafe.ai/models), [primitives](https://docs.typesafe.ai/primitives), [Discord message-content restrictions](https://docs.discord.com/developers/events/gateway#message-content-intent). Native JSON text has no rendering/OCR workaround. Published contract verification is not paid evaluation or classifier accuracy evidence. See [design](TEXT_MODERATION.md).

## ADR: Retaining TypeCheck's custom `JevClient` vs. adopting `@typesafe-ai/sdk` (December 17, 2026)

- **Status:** Accepted (Wave 6a · Issue `#118`)
- **Scope:** Production moderation runtime (`server/jev.ts`, `server/services.ts`) and offline evaluation CLIs (`server/evaluate-cli.ts`, `server/content-evaluate-cli.ts`).
- **Evidence basis:** Local inspection of TypeCheck's transport/accounting architecture, dependency review policy (`scripts/review-dependencies.mjs`, `docs/DEPENDENCIES.md`), and published `@typesafe-ai/sdk` (`v0.7.x`, `typesafe-ai/typesafe-sdk-js`) package documentation. Documentation observations are not live provider soak or accuracy receipts.

### Context

TypeCheck's `v0.1.0` prototype intentionally called Jev's HTTP API directly rather than introducing an SDK (`README.md`). Since then, TypeSafe AI released `@typesafe-ai/sdk` (`v0.7.x`, MIT-licensed, zero transitive runtime dependencies, Node.js 22+) featuring automatic `zstd` request compression (`>= 1 KiB` on Node 22.15+), built-in `timeout` and in-process `retry` policies, configurable `baseURL`, typed `noul`/`choice`/`score`/`box` question helpers, and image asset helpers.

In parallel, Wave 6a upgraded TypeCheck's zero-dependency `server/jev.ts` (`JevClient`) and `shared/jev-models.ts` for Jev 1.16 LTS (`jev-1.16.0`, LTS through `2028-12-16`), regional US-only routing, OpenRouter `/api/v1/decisions` compatibility, `zstd` compression, strict request/response byte limits, and a full HTTP error taxonomy. This ADR evaluates whether to migrate to `@typesafe-ai/sdk` or retain TypeCheck's native `JevClient`.

### Technical & Security Evaluation

| Dimension | TypeCheck custom `JevClient` (`server/jev.ts`) | `@typesafe-ai/sdk` (`v0.7.x`) |
|---|---|---|
| **Transport & framing** | Node 22 built-in `node:zlib` `zstdCompress` pinned to `ZSTD_c_windowLog <= 23` (`<= 8 MiB` RFC 8878 decoder window) for both JSON and multipart payloads `>= 1 KiB` (`JEV_ZSTD_THRESHOLD_BYTES = 1024`), automatic uncompressed fallback when compressed `>=` raw or unavailable, per-call `compression: 'none'` opt-out, and `JEV_ZSTD=0` / `JEV_COMPRESSION=0` kill switches. Deterministic RFC 7578 multipart serialization (`encodeMultipart()`, `formDataToParts()`) with SHA-256 derived boundary and protected `TypeSafe-Danger-Zone-Images: true` header. First-class OpenRouter `/api/v1/decisions` adapter (`toOpenRouterPayload()`, `normalizeGatewayResponse()`) converting multipart image parts into base64 `data:` URIs. Pre-flight `32 MiB` request cap (`JEV_MAX_REQUEST_BYTES`, `413` before throttle/quota/network, including base64 expansion) and `2 MiB` bounded streaming response cap (`JEV_MAX_RESPONSE_BYTES` via `readBounded()`) with `redirect: 'error'` and `AbortSignal.timeout(20000)`. | Automatic `zstd` compression `>= 1 KiB` on Node 22.15+ (`compression: false` opt-out), typed primitive helpers, and configurable `baseURL` (appending `/v1/systemone`) with per-request `timeout`/`signal`/`headers`. Does not enforce TypeCheck's pre-flight `32 MiB` request cap, `2 MiB` bounded streaming response reader, `redirect: 'error'` SSRF guard, deterministic multipart framing, or OpenRouter `/api/v1/decisions` base64-URI conversion and strict response-model normalization. |
| **Multi-tenant reliability & billing safety** | Integrated directly with TypeCheck's durable SQL `Throttle` (`server/throttle.ts`, PostgreSQL & MySQL parity): shared account pacing (`jev-account:<hash>`), endpoint-scoped per-credential locks (`jevThrottleScope(key, endpoint)` isolating `global`, `us` `1.1x`, and `openrouter`), durable daily deployment quota (`quota:<account>:<day>`) reserved before `onAttempt` with rollback on reservation failure, and non-blocking `Deferred` worker rescheduling across leader failover. Explicit `onAttempt` → `onDispatch` → `onComplete` lifecycle records `usage.input_tokens` even on HTTP/schema errors and marks truncated/network failures `uncertain`. Full HTTP error taxonomy (`classifyJevHttpError()` for `400`/`401`/`403`/`413`/`415`/`422`/`429`/`529`/`5xx`, 60s cooldown on `401`/`403`, retry/deferral on `429`/`529`, allowlisted `SAFE_PROVIDER_CODES`) paired with `isJevCredentialError()` so non-auth 4xx (`400`/`413`/`415`/`422`), schema errors, or `Deferred` backoffs never poison a guild's stored credential. | Built-in in-memory `RetryPolicy` (`maxRetries`, exponential backoff + jitter, `Retry-After` sleep) cannot coordinate across SQL leader failover or yield back to durable worker queues. Adopting the SDK would require disabling its retries (`maxRetries: 0`) and wrapping every call anyway to preserve pre-dispatch `usage_attempts` reservation, quota rollback, partial-failure token accounting, endpoint-scoped SQL throttling, and `isJevCredentialError()` credential isolation. |
| **Security & supply-chain surface** | **Zero** added npm runtime dependencies: `package.json`, `package-lock.json`, `scripts/review-dependencies.mjs` license allowlist, Docker `node:22-alpine3.24` Trivy scan footprint, and GoDaddy production-install graph remain minimal. Strict fail-closed validation: `assertFiniteJsonNumbers()` rejects `NaN`/`Infinity` and JSON overflow (`1e309`) in requests and responses; exact pinned version check (`v.model === model`, rejecting aliases and cross-model drift); finite `[0, 1]` probability and choice-simplex checks (`<= 0.02`); closed SSRF endpoint allowlist (`ALLOWED_JEV_ENDPOINTS` / `resolveJevTransport()`); `PROTECTED_HEADERS` + CRLF header-injection rejection (`sanitizeExtraHeaders()`). | MIT-licensed with zero transitive runtime dependencies, which keeps its standalone footprint small, but still adds a pre-1.0 (`0.7.x`) third-party package directly on the moderation hot path—increasing lockfile churn, semver-breakage risk, GoDaddy production-install surface, and CVE monitoring scope while still requiring TypeCheck to enforce endpoint allowlisting and fail-closed schema/number validation externally. |
| **Maintenance cost** | `server/jev.ts` (~780 LOC) is self-contained strict TypeScript with full offline unit coverage (`tests/wave6a-transport.test.ts`), and `server/content.ts` already validates `noul`, `choice`, `score`, and `box` answer schemas. Every wire byte remains directly auditable. | Typed builder ergonomics are helpful for ad-hoc scripts, but wrapping the SDK with retries disabled would duplicate transport/error-classification logic rather than removing complexity. |

### Decision

**Retain TypeCheck's custom zero-dependency `JevClient` (`server/jev.ts`)** for the production runtime and offline evaluation CLIs, maintaining full Jev 1.16 LTS protocol parity without adding `@typesafe-ai/sdk` to `package.json`.

- Track `@typesafe-ai/sdk` releases solely as an external protocol reference when verifying new Jev wire features or endpoint conventions.
- Keep all transport guarantees (`zstd` `ZSTD_c_windowLog <= 23`, 32 MiB/2 MiB bounds, endpoint SSRF allowlist, OpenRouter `/api/v1/decisions` adapter, durable SQL throttling, pre-dispatch billing reservation/rollback, and `isJevCredentialError()` isolation) enforced and unit-tested inside TypeCheck's own tree.

### Explicit Revisit Triggers

Re-evaluate adopting `@typesafe-ai/sdk` if **any** of the following occur:

1. **Stateful or binary streaming protocols:** TypeSafe introduces stateful session APIs, bidirectional/binary streaming protocols (e.g., WebSocket, gRPC, or SSE decision streams), or custom cryptographic request signing/attestation where maintaining custom framing in `server/jev.ts` becomes more error-prone than tracking the official SDK.
2. **Stable `v1.0.0+` SDK with native durability and accounting hooks:** `@typesafe-ai/sdk` reaches `v1.0.0+` stability and natively exposes pluggable per-attempt lifecycle hooks (pre-dispatch reservation/rollback, external durable retry/deferral delegation, bounded response streaming, `redirect: 'error'`, and first-class OpenRouter `/api/v1/decisions` + US regional routing) without forcing TypeCheck to disable SDK retries and wrap the transport twice.
3. **Complex client-side protocol orchestration:** Future Jev primitives require chunked multi-file upload protocols, client-side binary media encoding, or multi-round negotiation that would substantially expand `server/jev.ts` beyond a thin HTTP client.
