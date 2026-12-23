<!-- showcase:banner:start -->
<p align="center">
  <img src="docs/images/banner.png" alt="TypeCheck by Jev Engineering" width="100%">
</p>
<!-- showcase:banner:end -->

<!-- showcase:nav:start -->
**Jev Engineering** · [All repositories](https://github.com/Jev-Engineering) · [Docs](docs/) · [Contributing](https://github.com/Jev-Engineering/.github/blob/main/CONTRIBUTING.md) · [Security](https://github.com/Jev-Engineering/.github/blob/main/SECURITY.md)
<!-- showcase:nav:end -->

# TypeCheck

A Discord bot that moderates text, images, and multimodal messages with Jev 1.16 LTS (`jev-1.16.0`), plus a Discord Activity for managing it. *Formerly Jev Image Guard.*

> [!NOTE]
> **v0.1.0 · implementation candidate (Dec 17, 2026).** Automated unit and integration tests, PostgreSQL 16 and MySQL 8.0 harnesses, offline Compose drills, and Trivy scans pass. Live Discord/Activity soak testing, paid `jev-1.16.0` accuracy acceptance, and security sign-off remain open; keep `ACCEPTANCE_APPROVED=0` until [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md) passes. See [VALIDATION.md](VALIDATION.md).

## Features

- **Jev 1.16 LTS and primitives**: `jev-1.16.0` (LTS through Dec 16, 2028) supporting all four primitives (`noul`, `choice`, `score`, diagnostic `box`) plus `confidenceGate` review routing, single-state batching, global/US/OpenRouter routing, and `zstd` transport.
- **Text, image, and multimodal rules**: match images against references (exact normalized SHA-256 precheck first, then batched Jev), analyze image content, or enable native text and opt-in multimodal context (transient embeds, same-guild `repliedTo`, curated guild exemplars, and 262K long-context mode).
- **Actions and safe defaults**: log, review (with per-category routing), delete, warn, timeout, kick or ban, with at most one user sanction per message. New servers start with no monitored channels, enforcement off, and opt-in features disabled; an admin approves rules before enforcement, and kick/ban also require a high-impact switch and second verification.
- **Zero raw user content retention**: message text, embeds, and `repliedTo` context exist transiently in memory only (persisting non-reversible SHA-256 digests). Two optional data-use permissions (TypeSafe review, not training; CompleteTech LLC possible training) are separate, start off, need a server owner or Administrator, and only record a choice. [How they work](docs/DATA_USE.md).
- **Managed inside Discord and Packs v2**: rules and tests, calibration histograms, logs, permissions, cost tracking, and portable Moderation Packs v2 (`typecheck-pack-v2`, backward-compatible with `typecheck-pack-v1`).
- **Starters**: 33 owner-reviewed scam reference images, ten text rule starters, and the `jev-1.16-moderation-suite-v2` starter pack (generated packs built on demand via `scripts/build-starter-packs.mjs`). Nothing is enabled automatically.

**Stack:** Node.js 22 (`>=22.13.0`) · strict TypeScript (modular `server/routes/*` and `activity/src/pages/*`) · PostgreSQL 16 or MySQL 8.0.16+ parity (expand-only migrations `001`–`005`) · Discord Embedded App SDK. No Redis needed.

## Quick start

You need Node.js 22.13+, PostgreSQL 16 or MySQL 8.0.16+, a Discord application with a bot, a TypeSafe (or compatible OpenRouter) API key, and a public HTTPS origin that Discord's Activity proxy can reach.

```bash
cp .env.example .env
# Fill in Discord credentials, database URL (or DB_*),
# PUBLIC_ORIGIN, JEV_MODEL=jev-1.16.0, and a generated master key.
npm ci
npm run build
npm test
npm run migrate
npm start
```

- Don't give the bot the Administrator permission.
- Keep `ACCEPTANCE_APPROVED=0` until the [acceptance gates](docs/ACCEPTANCE.md) pass.
- Upgrading? Stop old processes and back up the database, then run `npm run migrate` (expand-only migrations `001`–`005`).

Full walkthrough, including Discord app registration: [docs/SETUP.md](docs/SETUP.md).

<details>
<summary><b>Run with Docker Compose</b></summary>

```bash
cp .env.example .env
# Fill .env. For POSTGRES_PASSWORD, use a
# generated URL-safe hex value.
docker compose up -d db
docker compose build app
docker compose run --rm app node dist/server/migrate.js
docker compose up -d app
```

Compose binds to loopback only. Put an HTTPS reverse proxy in front, set `PUBLIC_ORIGIN` and `TRUST_PROXY_HOPS` to match, and use `NODE_ENV=production` when hosted.

</details>

<details>
<summary><b>Preview the UI offline</b></summary>

```bash
npm run compile
npm run preview
# Then open http://127.0.0.1:4173
```

Uses synthetic data and a fake SDK. It can't sign in to Discord, call Jev or moderate anything.

</details>

## Docs

| Topic | Guides |
|---|---|
| Setup and hosting | [Setup](docs/SETUP.md) · [Permissions](docs/PERMISSIONS.md) · [Deployment](docs/DEPLOYMENT.md) · [Operations](docs/OPERATIONS.md) |
| Image and multimodal | [Matching and primitives](docs/MATCHING.md) · [Content analysis and multimodal](docs/CONTENT_ANALYSIS.md) · [Historical scans](docs/HISTORICAL_SCANS.md) |
| Text moderation | [Architecture and privacy](docs/TEXT_MODERATION.md) · [Starters](docs/TEXT_STARTERS.md) · [Text fixtures](fixtures/text/README.md) |
| Moderation packs | [Packs v1 & v2](docs/MODERATION_PACKS.md) · [Pack validation](docs/PACK_VALIDATION.md) · [Scam references](data/scams/README.md) · [Starter builds](starters/README.md) |
| Agent-assisted setup | [Agent onboarding](docs/AGENT_ONBOARDING.md) |
| Costs, API and design | [Costs](docs/COSTS.md) · [API](docs/API.md) · [Research & ADRs](docs/RESEARCH.md) |
| Security and testing | [Security](docs/SECURITY.md) · [Optional data use](docs/DATA_USE.md) · [Validation](VALIDATION.md) · [Acceptance](docs/ACCEPTANCE.md) · [Dependencies](docs/DEPENDENCIES.md) |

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
