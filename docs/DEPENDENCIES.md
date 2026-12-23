# Dependency, tooling, and container review

## Zero-dependency runtime discipline (Waves 0–8)

Across Waves 0–8 (database parity, HTTP/auth hardening, Gateway/worker resilience, policy/packs v1 & v2, modular server/Activity architecture, Jev 1.16 LTS transport, single-state batching, full primitives, and multimodal context), **zero new npm runtime dependencies** were added to `package.json` or `package-lock.json`:

- **Jev 1.16 LTS transport & compression:** TypeCheck retains its custom zero-dependency `server/jev.ts` (`JevClient`) rather than adding `@typesafe-ai/sdk` (see the full ADR in [docs/RESEARCH.md](RESEARCH.md)), and uses **Node.js 22 built-in `node:zlib` `zstdCompress`** (`ZSTD_c_windowLog <= 23`) with zero third-party compression packages.
- **Formatting & hygiene:** `.gitattributes`, `.editorconfig`, and the zero-dependency `scripts/check-formatting.mjs` validator replaced the removed `scripts/format-source.mjs` script. `scripts/check-formatting.mjs` verifies LF line endings across source, scripts, SQL, config, and workflow files (exempting only the immutable legacy migrations `db/002_usage.sql` and `db/mysql/002_usage.sql` required verbatim by `scripts/release-guard.mjs`) and verifies top-of-file TypeScript `import` declarations.
- **Lockfile integrity:** `package-lock.json` is generated from real registry resolution and freezes all **95** resolved package entries. Controlled local builds, CI, and Docker use `npm ci --no-audit --no-fund`; no `npm audit fix --force` is used.

## Direct dependencies and overrides (`package.json`)

| Package | Spec / Pin | Resolved | Role & runtime handling |
|---|---|---|---|
| `pg` | `^8.16.3` | `8.23.1` | PostgreSQL 16 client (`server/postgres.ts`). Retained in runtime. |
| `mysql2` | `3.27.0` (exact) | `3.27.0` | MySQL 8.0.16+ promise driver (`server/mysql-pool.ts`, `FOUND_ROWS` disabled, strict TLS hostname verification). Retained in runtime. |
| `sharp` | `^0.35.5` | `0.35.5` | Bounded native image decoding and 768×768 JPEG normalization (`server/images.ts`). Upgraded from vulnerable 0.34.x; corrupt-IDAT regression locked in tests. Retained in runtime. |
| `@discord/embedded-app-sdk` | `^2.0.0` | `2.5.0` | Official Discord Embedded App SDK, bundled into `dist/activity/vendor/discord-sdk.js` at build time and uninstalled from the Docker runtime image. |
| `typescript` | `5.9.3` (exact) | `5.9.3` | Type checker/compiler (`npm run check`, `npm run build`). Declared in `dependencies` so GoDaddy installs it before building; stripped from the Docker runtime image. |
| `esbuild` | `0.25.12` (exact) | `0.25.12` | Bundles the browser Discord SDK (`scripts/bundle-sdk.mjs`). Declared in `dependencies` for GoDaddy builds; stripped from the Docker runtime image. |
| `@types/node` | `22.20.5` (exact) | `22.20.5` | Node 22 TypeScript declarations. Declared in `dependencies` for GoDaddy builds; stripped from the Docker runtime image. |
| `overrides` → `@discord/embedded-app-sdk.zod` | `^4.6.6` | `4.6.7` | Security override pinning transitive `zod` to `>=4.6.6` (remediating older `zod` advisory inside the SDK dependency graph). |

`semver` is transitive only: `sharp` requires `^7.8.5`, and the lockfile resolves it to `7.8.6` without an override.

A local `npm audit` of this lockfile (December 2026) reported zero findings. That result covers npm packages only; it is not a container image scan.

## License inventory (`scripts/review-dependencies.mjs`)

`node scripts/review-dependencies.mjs` audits all **95** package entries in `package-lock.json` (including optional native platform packages), writes `evidence/dependency-licenses.json`, and fails closed if any new or unreviewed SPDX license appears:

- **MIT:** 60
- **Apache-2.0:** 16
- **LGPL-3.0-or-later:** 10
- **Apache-2.0 AND LGPL-3.0-or-later:** 3
- **ISC:** 3
- **Apache-2.0 AND LGPL-3.0-or-later AND MIT:** 1
- **Unlicense:** 1
- **0BSD:** 1

### Native `sharp` / `libvips` LGPL notices

Prebuilt `sharp` native distributions include LGPL-3.0-or-later libraries (including `libvips`); they are not wholly permissive merely because the JS wrapper declares `Apache-2.0`. Installed native package `LICENSE`/`README` files are preserved inside `node_modules` in the Docker runtime image. Review relinking/notice obligations before redistributing container images or binaries. This script is an automated inventory check, not legal sign-off.

### Dynamic browser SDK notices (`scripts/bundle-sdk.mjs`)

`scripts/bundle-sdk.mjs` bundles `@discord/embedded-app-sdk` with `esbuild` (`metafile: true`, `legalComments: 'eof'`) into `dist/activity/vendor/discord-sdk.js` and **dynamically derives** the complete bundled package set from `result.metafile.inputs` (extracting every unique `node_modules/<pkg>` or `node_modules/@scope/<pkg>` actually bundled, sorted deterministically) rather than maintaining a hardcoded list. The build fails closed if any bundled package lacks a license file, writing all notices into `dist/activity/vendor/THIRD_PARTY_NOTICES.txt` (served at `/vendor/THIRD_PARTY_NOTICES.txt`). TypeCheck itself is MIT-licensed ([LICENSE](../LICENSE)).

## Current Docker runtime image & CI scanning

- **Pinned Alpine base (`Dockerfile`):** Both build and runtime stages use official `node:22-alpine3.24` pinned by index digest `sha256:0a7108bf6c7bf5de370ffb1a3ed6be93d405b43ff159f681a8d18c0e2bc2e402`, applying `apk upgrade --no-cache` in runtime and matching musl native binaries for `sharp`.
- **Runtime stripping:** After `npm run build && npm test && npm prune --omit=dev`, Docker removes `dist/tests`, all `dist/**/*.js.map` source maps, build tools (`typescript`, `esbuild`, `@types/node`), and `@discord/embedded-app-sdk` (plus its browser-only transitive deps) before copying into the non-root `USER node` runtime image, and strips `/usr/local/lib/node_modules`, `npm`, `npx`, `corepack`, and `yarn`.
- **Active CI vulnerability gates (`.github/workflows/ci.yml`):** Hosted GitHub Actions (`Validate`, running on `ubuntu-24.04` with SHA-pinned actions) executes:
  - `npm audit --audit-level=high`
  - `node scripts/review-dependencies.mjs`
  - `node --test scripts/ci-supply-chain.test.mjs`
  - Pinned Trivy (`aquasec/trivy@sha256:2416d1f74045b57274df1a340eee6b510cacd73c66a6ccb8da092b117eb7d222`) scanning **both** the exported runtime container image **and** the repository lockfile (`package-lock.json`, matching the GoDaddy dependency graph) with `--scanners vuln --severity HIGH,CRITICAL --exit-code 1`.
- Distro updates and vulnerability databases change over time; zero findings at scan time is not a permanent guarantee, and non-`linux/amd64` architectures require their own validation.

---

## Historical superseded Debian scans (October 2026)

> **Historical archive note:** The Debian Bookworm and Debian Trixie scan findings below describe the **superseded** pre-PR #8 base images and are preserved only as historical context for `evidence/security-summary.json` and `evidence/mysql-runtime-review.json`. They are **not** the current Alpine runtime posture.

- **Original Bookworm runtime (October 15, 2026):** Reported 4 critical and 60 high OS findings plus 11 high findings from `/usr/local/lib/node_modules/npm`.
- **Intermediate Debian 13 Trixie slim runtime (October 15–16, 2026):** Reduced findings to 0 critical / 43 high OS findings across 8 unique CVEs (e.g., `CVE-2026-76642`, `CVE-2026-78408`, `CVE-2026-54369` in stable `util-linux`/ACL), and 0 Node-package findings once build tools were stripped (`evidence/security-summary.json`, `evidence/mysql-runtime-review.json`; raw historical Trivy JSON dumps were pruned in repo hygiene and remain in Git history).
- **Remediation (PR #8, October 16, 2026):** Replaced Debian with digest-pinned `node:22-alpine3.24`, eliminating all 43 high Debian findings without suppressing scanner checks or mixing unstable distro packages.
