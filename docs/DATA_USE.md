# Optional data-use permissions

TypeCheck records two independent, voluntary permissions per server. Both start off for new servers and for settings saved before the fields existed. Moderation needs neither.

| Choice | Purpose | What saving it does |
|---|---|---|
| `typesafeReviewConsent` | TypeSafe (the Jev provider) reads and analyzes inputs/outputs to understand model issues and debug use cases, not training | Records local permission only; the provider's own setting stays unknown |
| `completeTechTrainingConsent` | Possible model training/improvement by CompleteTech LLC, the service host | Records local permission only; starts no collection, export or training |

Neither choice changes provider request bodies or headers, moderation gates, approvals, scan scope or retention, and neither stores raw content. The notice people read is [Optional data-use choices in the Privacy Policy](../activity/legal/privacy.html#optional-data-use).

## Provider boundary

The [TypeSafe announcement](https://typesafe.ai/blog/jev-1-14) describes an opt-in review of queries and says they are not used for training. Its settings picture shows "Help improve TypeSafe models" on the Organization page. On 2026-10-17 the [API reference](https://docs.typesafe.ai/api) and [OpenAPI schema](https://api.typesafe.ai/openapi.json) documented no way to read or change that setting. Check these sources again before publishing the notice.

TypeCheck therefore cannot enable, disable or verify provider review. The API-key owner manages it for their whole organization, and servers that share an organization can hold conflicting local choices that this feature cannot reconcile. Withdrawing locally does not override an organization opt-in, undo earlier processing or guarantee deletion.

## Who can change a choice, and how

Only the live guild owner or a member with Discord Administrator. Manage Server and role grants are not enough. A save must come from the **Optional data use** panel in Settings, or the matching [API call](API.md#optional-data-use-choices), and carries the settings revision and the notice version the client displayed. The notice version shows which text the client had. It cannot prove that someone read it, or that they have authority over every affected person's data.

**Withdraw:** open Settings, uncheck a choice and press **Save data-use choices**, or press **Withdraw all data-use permission**. The permission ends when the save succeeds.

## When the notice changes

Each permission is stored with the notice version it was given under. It is in force only while that version equals `DATA_USE_NOTICE_VERSION` in `shared/data-use.ts`.

- Changing the version turns every earlier permission off at once, without touching the database. The stored row keeps the old choice and its version until someone saves a new one.
- Settings shows such a choice unchecked and says it was given under an earlier notice. The owner or an Administrator can turn it on again under the current notice, or save it as off.
- Renewing one choice never renews the other. A page still showing the old notice cannot turn anything on, but it can withdraw.
- Nothing is renewed by continued use, terms acceptance, a general settings save, a pack or a setup plan.

Change the version, and the copies in `privacy.html` and `API.md`, whenever a purpose or what it covers changes. `tests/consent.test.ts` fails while they differ. Code that ever acts on a permission must ask `dataUseGranted()`, never the stored boolean.

## Every settings writer

| Writer | Data-use choices |
|---|---|
| Data-use save (`PUT /settings` with `noticeVersion`) | The only writer that can change them |
| General settings save | An unchanged echo is accepted; a change is refused with 409 |
| Channels, pause, starter installation and first sign-in seeding | Write back the stored value |
| Pack export / import | Omitted / refused, even when `false`; the destination's own choices are kept |
| Setup plan | Cannot be selected; apply writes back the server's own choices |
| New and legacy rows | Read as off |

Any settings save moves the settings revision. Like every other save, a data-use save therefore makes open setup plans and pack previews stale, and stops a historical scan that is still running (`scan_policy_changed`).

## Persistence, audit and retention

The fields live in the existing settings JSON, so there is no migration. A change and its `data_use.consent_updated` receipt commit in one guild transaction on PostgreSQL and MySQL. Receipts hold the actor, guild, time, declared notice version and the four stored fields before and after. They hold no content or secrets.

Receipts follow the server's log retention (1 to 365 days, default 30). Once one expires, the stored choice still shows which notice it was given under, but not who gave it or when. This is bounded history for recording a permission, not lasting consent evidence. A future data-use pipeline would need its own reviewed design for eligible data, affected people's authority, notice, evidence, retention and withdrawal.

Two operational points:

- **Restoring a database backup** restores the choices as they were then, which can bring back a permission withdrawn since. After a restore, compare them with what administrators last chose and withdraw where unsure.
- **Rolling back to a release without these fields:** older releases reject unknown settings keys, so they cannot read a server whose settings were created or saved by this release. Roll back only to a release that knows the fields.

## Verification

- `npm test` runs `tests/consent*.test.ts`: parsing, authority, notice and revision rules, rollback, other writers, packs, onboarding, the Settings panel and the notice copies.
- `node scripts/test-consent-databases.mjs` (Docker) starts and removes its own PostgreSQL and MySQL containers and runs the engine, onboarding, pack, sign-in and consent persistence scripts against each, in CI's order and with CI's pinned images. The consent script covers legacy rows, transitions, rollback after a real SQL write, competing writers, retention cleanup and reopened pools.
- To run `scripts/test-consent-persistence.mjs` alone, set `ALLOW_DATABASE_TESTS=true` and `TEST_DATABASE_URL` to a disposable loopback database, `guard_test` or `pack_test`, with an explicit user and port and no URL options. The shared database guard refuses anything else, and any database that is busy or holds a guild, before it is migrated or changed. Unrelated shared rows may be there and stay: retention cleanup runs in a transaction that is rolled back, and the check compares row counts before and after. It never reads `.env`.
- Browser: `npm run build`, then `python3 scripts/consent-browser.py` (needs the Python `playwright` package and Chromium; `CHROMIUM_EXECUTABLE` selects a browser). It starts its own loopback harness, checks keyboard use, save, reload, withdrawal, conflicts, an earlier notice, a Manage Server view and the legal pages at 1440 and 390 pixels, and writes `consent-*.png` and `consent-browser.json` to `BROWSER_EVIDENCE_DIR` or `evidence/consent49/`. This is the real UI and HTTP code with synthetic Discord and provider adapters, not live acceptance.
