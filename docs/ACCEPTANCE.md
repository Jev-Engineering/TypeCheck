# Acceptance matrix and remaining gates

Cost analytics update: accounting/HTTP/CLI tests, PostgreSQL/MySQL migration checks and synthetic desktop/mobile browser evidence are recorded in [VALIDATION.md](../VALIDATION.md). The feature reports estimated Jev input-token costs with coverage, not provider invoices; see [COSTS.md](COSTS.md). No real billing reconciliation, charged Jev call, live Discord action, hosted database connection, merge or deployment is part of this change. Live Activity/proxy validation, real-account rate provenance, operational accounting-failure/crash drills and independent review remain acceptance work. The existing Debian high-severity image blocker is unchanged and has not been rescanned or suppressed by this feature. `ACCEPTANCE_APPROVED` and enforcement/high-impact safeguards remain unchanged.

Current verdict: **NOT PRODUCTION READY**. Fresh local/container results are in ../VALIDATION.md; live provider, TLS and independent sign-off gates remain open.

MySQL port update (October 16, 2026): 155 local tests passed, the unchanged PostgreSQL harness passed, and MySQL 8.0.46 passed 104 assertions on a fresh loopback-only disposable database. Startup without `.env`, opt-in startup migration, a production-only install/build, and trusted/untrusted TLS behavior passed locally. Standby/loss/takeover tests use fake controllers and HTTP identities; real MySQL lock-loss testing terminates only a connection inside the disposable test container. See ../VALIDATION.md for commands and evidence.

The GoDaddy server version and private database guide remain unverified. No hosted migration/deployment, real Discord Activity/Gateway/moderation, shared/durable object storage, live provider accuracy, production fault/soak test, new runtime-image scan or independent security/operations sign-off is claimed. Enforcement and high-impact defaults remain disabled; `ACCEPTANCE_APPROVED=0` must stay in place. Earlier results below are historical.

The attached specification is preserved in USER_SPECIFICATION.md. “Implemented” means source code exists and is exercised locally where noted; it does not mean a live Discord/Jev deployment has passed acceptance.

| Specification area | Candidate implementation | Remaining acceptance |
|---|---|---|
| Text and image monitoring | Gateway/worker, channel settings, opt-in text rules, supported edits | Real intents, channel permissions, event/reconnect soak test |
| Jev image matching | Pinned official multipart/Noul adapter, four prompt modes | Real account compatibility and representative accuracy |
| Reference library and rule modes | Private uploads, groups, individual/library/any-image policies | Real provider matching and deployed storage |
| Moderation actions | Delete/warn/timeout/kick/ban/review/log-only, combinations | Real consenting test accounts, permission/hierarchy/rate tests |
| Activity UI | Administration screens including moderation packs, rule/test dialogs, credential/RBAC controls | SDK bundle passed; real OAuth, proxy and Activity launch remain open |
| Administrator/moderator permissions | Live role-derived capabilities and restricted delegation | Real role revoke/change tests and independent review |
| Credential management | Encrypted, write-only, validated replacement and removal | Real TypeSafe key lifecycle and recovery test |
| Tenant isolation | Guild queries/constraints, encrypted AAD, object prefixes | Isolated PostgreSQL constraints/read isolation passed; live adversarial integration remains open |
| Logs, testing and calibration | Event/evaluation/audit/ledger, CSV, labeled trials, approvals | Real corpus results, long-running retention and unknown-outcome drill |
| Reliability | Fail-closed policy, durable claims, pauses, second check | Live network/crash recovery and load tests |
| Packaging | Source, migrations, Compose/Docker/CI and docs | Clean npm ci, image build and offline Compose restore passed; live hosted deployment remains open |

## Deliberate restrictions/differences

Native TypeScript UI/API replace the suggested React/framework stack. Filesystem object storage replaces a cloud bucket. PostgreSQL provides the queue instead of Redis. Pairwise Noul replaces optional Choice/Box batching; partial matching supplies no coordinates. Semantic mode cannot auto-punish. There is no repeat-offender escalation, mandatory two-person approval, or source-image history thumbnails. The warning text is derived from the configured rule reason rather than a separate full notification-template system. Bulk image modifications run sequentially and are not atomic.

These differences are visible design decisions, not silently claimed features. Optional future work does not obscure the main remaining mandatory gates: real provider performance, SDK/Activity auth, database integration and actual deployment.

## Manual acceptance sequence

1. Install/freeze dependencies; build the official SDK; pass local tests and the real PostgreSQL helper.
2. Launch Docker or a supported host, restore a test backup, verify private object storage/TLS and restart behavior.
3. Register/launch the Activity in a private server; verify admin, delegated, revoked and cross-guild identities.
4. Validate a real Jev key and failed replacement/rotation; confirm secrets never appear in responses/logs.
5. Build representative labeled/held-out matching datasets; evaluate exact, transformed, partial and hard negatives by pinned model.
6. Start in monitor-only; verify rule precedence, all image types in scope, multi-image and edit behavior, duplicate delivery, errors and exemptions.
7. With consenting test accounts, approve and enable each action, beginning with deletion/timeouts. Exercise role changes, pauses and ambiguous responses. Verify no duplicate user sanction.
8. Obtain independent security/operations sign-off and retain actual execution evidence before enabling kick/ban in a community.

Until those gates pass, completion of the original end-to-end acceptance checklist must not be claimed.

## Evidence rules for this run

Local: 147 passing tests; compiled official SDK; fresh audit and license inventory. Container: isolated PostgreSQL, offline identity startup, health/outage, project restart and separate-volume/database restore passed. Live Discord and Jev: no passing receipt yet. Do not count interactive browser setup progress, synthetic image fixtures, or mocked responses as live acceptance. Historical offline browser screenshots are unchanged.

Keep `ACCEPTANCE_APPROVED=0`. A production process refuses enforcement without this operator attestation, even if an old database contains enabled settings. Only an authorized operator may change it after reviewing completed acceptance evidence; rule approvals, thresholds, second verification and high-impact settings still apply. Development test actions require explicit test-guild/account authorization.

Runtime-image security is also OPEN: the final scan has 43 high package findings across 8 unique CVEs. The clean application npm audit does not close this gate. See DEPENDENCIES.md for retained results and vendor references.


## Content-analysis acceptance

Mocked tests and offline desktop/mobile rendering validate software behavior only. Paid held-out model evaluation, dedicated Discord validation and operational acceptance remain separate. Report false positives/negatives, precision, recall and coverage by category/language, separating tuning from held-out samples. Merge does not certify accuracy or deployment acceptance. See [acceptance](CONTENT_ANALYSIS.md#testing-and-acceptance).


## Native text moderation (October 17, 2026)

See [issue39 validation](../evidence/issue39-validation.md). Separately authorize live native JSON provider tests and dedicated-guild checks for intent redaction, creates/edits/deletes/reconnects, link permissions, bot/webhook safeguards, stale suppression, calibration and severe verification. Adjudicate tuning/held-out cases including quotations/warnings/injection/lookalikes. Verify no raw text in jobs/logs/exports/notifications. Mocked scores establish software behavior only. Deployment acceptance stays disabled until required live gates and independent review pass. See [text boundaries](TEXT_MODERATION.md).

## Moderation packs acceptance

The local implementation and evidence boundaries are recorded in [PACK_VALIDATION.md](PACK_VALIDATION.md). The feature covers component/complete exports, dependency closure, bounded validation, previews/conflicts/mapping, atomic imports, deletion/repeat/upgrade behavior, source-approval invalidation and four editable starters. Imported claims remain untrusted historical evidence; software tests and owner-reviewed images do not establish model accuracy or live acceptance. Offline desktop/mobile screenshots exercise real UI/HTTP handlers with temporary state and faked Discord/model transports. Real Discord permission/proxy acceptance and representative model accuracy remain unperformed. No production deployment is included.

## Agent onboarding evidence

The standalone Chrome 155 browser flow passed real Discord OAuth and live administrator checks, native tool discovery, exact-plan acceptance/application in isolated local SQL, receipt recovery and logout. The actual Discord web Activity iframe denied the tools policy and rejected a constant-only registration probe; use the standalone dashboard. See [scope and remaining gates](../evidence/issue44-validation.md). No second-account live permission-revocation, real provider accuracy or production/deployment acceptance is asserted.
