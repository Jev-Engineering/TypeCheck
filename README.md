<!-- showcase:banner:start -->
<p align="center">
  <img src="docs/images/banner.png" alt="TypeCheck by Jev Engineering" width="100%">
</p>
<!-- showcase:banner:end -->

<!-- showcase:nav:start -->
**Jev Engineering** · [All repositories](https://github.com/Jev-Engineering) · [Docs](docs/) · [Contributing](https://github.com/Jev-Engineering/.github/blob/main/CONTRIBUTING.md) · [Security](https://github.com/Jev-Engineering/.github/blob/main/SECURITY.md)
<!-- showcase:nav:end -->

# TypeCheck

A Discord bot that moderates text and images with Jev, plus a Discord Activity for managing it. *Formerly Jev Image Guard.*

> [!NOTE]
> **v0.1.0 · implementation candidate (Oct 17, 2026).** Automated tests and offline deployment drills pass. Live Discord testing, real-world Jev accuracy and security sign-off are still open. See [VALIDATION.md](VALIDATION.md).

## Features

- **Text and image rules**: analyze whole messages, analyze image content, or match images against references (exact hash check first, then Jev).
- **Actions**: log, review, delete, warn, timeout, kick or ban, with at most one user sanction per message.
- **Safe defaults**: new servers start with no monitored channels, enforcement off and text moderation disabled. An admin approves the setup before anything is enforced; kick and ban also need a high-impact switch and a second verification.
- **Managed inside Discord**: rules and tests, logs, permissions, cost tracking, and import/export of moderation packs.
- **Starters**: 33 reviewed scam reference images and ten text rule starters. Nothing is enabled automatically.

**Stack:** Node.js 22 · TypeScript · PostgreSQL or MySQL · Discord Embedded App SDK. No Redis needed.

## Quick start

You need Node.js 22.13+, PostgreSQL 16 or MySQL 8.0.16+, a Discord application with a bot, a TypeSafe account, and a public HTTPS origin that Discord's Activity proxy can reach.

```bash
cp .env.example .env
# Fill in Discord credentials, database URL,
# public origin and a generated master key.
npm ci
npm run build
npm test
npm run migrate
npm start
```

- Don't give the bot the Administrator permission.
- Keep `ACCEPTANCE_APPROVED=0` until the [acceptance gates](docs/ACCEPTANCE.md) pass.
- Upgrading? Stop old processes and back up the database, then run `npm run migrate` (this version needs migrations 001–004).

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

Compose binds to loopback only. Put an HTTPS reverse proxy in front, set `PUBLIC_ORIGIN` to match, and use `NODE_ENV=production` when hosted.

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
| Image moderation | [Matching and thresholds](docs/MATCHING.md) · [Content analysis](docs/CONTENT_ANALYSIS.md) |
| Text moderation | [Architecture and privacy](docs/TEXT_MODERATION.md) · [Starters](docs/TEXT_STARTERS.md) |
| Moderation packs | [Packs](docs/MODERATION_PACKS.md) · [Pack validation](docs/PACK_VALIDATION.md) · [Scam references](data/scams/README.md) |
| Agent-assisted setup | [Agent onboarding](docs/AGENT_ONBOARDING.md) |
| Costs and API | [Costs](docs/COSTS.md) · [API](docs/API.md) |
| Security and testing | [Security](docs/SECURITY.md) · [Validation](VALIDATION.md) · [Acceptance](docs/ACCEPTANCE.md) · [Dependencies](docs/DEPENDENCIES.md) |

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
