import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseRate, type Rate } from '../shared/analytics.js';
import { contentMetrics, type LabeledContentResult } from '../shared/content-metrics.js';
import { CONTENT_PRESETS } from '../shared/content.js';
import {
    AppError,
    DEFAULT_SETTINGS,
    baseRecord,
    type Evaluation,
    type Group,
    type ModerationEvent,
    type ReferenceImage,
    type Rule,
} from '../shared/domain.js';
import {
    ONBOARDING_CUSTOMIZATION_LIMITS,
    type SetupPlan,
    type SetupReceipt,
} from '../shared/onboarding.js';
import type { Definition, PackOrigin } from '../shared/packs.js';
import type { Config } from '../server/config.js';
import { createHttp, drainHttp } from '../server/http.js';
import { NORMALIZATION_HASH_VERSION, normalize } from '../server/images.js';
import { Onboarding, selection } from '../server/onboarding.js';
import { ADMIN, CHANNEL, G, PNG, ROLE, fixture, rule } from './helpers.js';

const ORIGIN = 'http://localhost:3000';

const throwsCode = (fn: () => unknown, code: string) =>
    assert.throws(fn, (e: unknown) => e instanceof AppError && e.code === code);

async function setupStaticHttp(t: TestContext, root: string) {
    const f = await fixture(t);
    const config: Config = {
        port: 0,
        production: false,
        publicOrigin: ORIGIN,
        clientId: G,
        clientSecret: 'fake-secret',
        botToken: 'fake-token',
        databaseUrl: 'not-used',
        masterKey: randomBytes(32).toString('base64'),
        objectDir: f.objects.root,
        model: 'jev-1.14.0',
        apiOnly: true,
        trustProxyHops: 0,
    };
    const server = createHttp(f.services, config, root);
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    t.after(async () => {
        await drainHttp(server);
        await new Promise<void>(r => {
            server.closeAllConnections();
            server.close(() => r());
        });
    });
    return { base };
}

test('parseRate() is pure: never mutates caller input and always returns a fresh Rate', () => {
    const frozenInput = Object.freeze({
        model: 'jev-1.14.0',
        revision: 0,
        currency: 'USD',
        perMillion: '1.250000',
        effectiveAt: '2026-01-01T00:00:00.000Z',
    });

    const parsed: Rate = parseRate(frozenInput);
    assert.notEqual(parsed, frozenInput);
    assert.equal(parsed.note, '');
    assert.equal('note' in frozenInput, false);
    assert.deepEqual(parsed, {
        model: 'jev-1.14.0',
        revision: 0,
        currency: 'USD',
        perMillion: '1.250000',
        effectiveAt: '2026-01-01T00:00:00.000Z',
        note: '',
    });

    const mutableInput = {
        model: 'jev-1.14.0',
        revision: 2,
        currency: 'EUR',
        perMillion: '3.5',
        effectiveAt: '2026-02-01T12:00:00.000Z',
        note: 'Initial rate',
    };
    const parsedWithNote = parseRate(mutableInput);
    assert.notEqual(parsedWithNote, mutableInput);
    parsedWithNote.note = 'Mutated copy';
    assert.equal(mutableInput.note, 'Initial rate');

    throwsCode(
        () => parseRate({ ...mutableInput, note: 'x'.repeat(301) }),
        'invalid_pricing_note',
    );
});

test('contentMetrics() computes exact buckets and scales in O(n) for 20,000 rows', () => {
    assert.deepEqual(contentMetrics([]), {});

    const sample: LabeledContentResult[] = [
        { category: 'scams', language: 'en', split: 'held_out', expected: true, predicted: true },
        { category: 'scams', language: 'en', split: 'held_out', expected: false, predicted: true },
        { category: 'scams', language: 'es', split: 'held_out', expected: true, predicted: false },
        { category: 'scams', language: 'es', split: 'held_out', expected: false, predicted: false },
        { category: 'phishing', language: 'en', split: 'held_out', expected: true, predicted: null },
        { category: 'phishing', language: 'en', split: 'held_out', expected: null, predicted: true },
        { category: 'scams', language: 'en', split: 'tuning', expected: null, predicted: null },
    ];
    const m = contentMetrics(sample);
    assert.equal(m['held_out/all']!.total, 6);
    assert.equal(m['held_out/all']!.tp, 1);
    assert.equal(m['held_out/all']!.fp, 1);
    assert.equal(m['held_out/all']!.fn, 1);
    assert.equal(m['held_out/all']!.tn, 1);
    assert.equal(m['held_out/all']!.precision, 0.5);
    assert.equal(m['held_out/all']!.recall, 0.5);
    assert.equal(m['held_out/all']!.abstentions, 1);
    assert.equal(m['held_out/all']!.ambiguousLabels, 1);
    assert.equal(m['held_out/all']!.coverage, 5 / 6);
    assert.equal(m['tuning/all']!.precision, null);
    assert.equal(m['tuning/all']!.recall, null);
    assert.equal(m['tuning/all']!.coverage, 0);

    // O(n) scale test: 20,000 rows should complete well under 1s.
    const large: LabeledContentResult[] = [];
    for (let i = 0; i < 20_000; i++) {
        const mod = i % 5;
        large.push({
            category: i % 2 === 0 ? 'scams' : 'phishing',
            language: i % 4 === 0 ? 'en' : 'es',
            split: 'held_out',
            expected: mod === 4 ? null : mod < 2,
            predicted: mod === 3 ? null : mod === 0 || mod === 2,
        });
    }
    const started = Date.now();
    const scaled = contentMetrics(large);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1000, `contentMetrics(20k) took ${elapsed}ms (expected O(n) < 1000ms)`);
    assert.equal(scaled['held_out/all']!.total, 20_000);
    assert.equal(scaled['held_out/all']!.tp, 4_000);
    assert.equal(scaled['held_out/all']!.fn, 4_000);
    assert.equal(scaled['held_out/all']!.fp, 4_000);
    assert.equal(scaled['held_out/all']!.tn, 0);
    assert.equal(scaled['held_out/all']!.abstentions, 4_000);
    assert.equal(scaled['held_out/all']!.ambiguousLabels, 4_000);
    assert.equal(scaled['held_out/category/scams']!.total, 10_000);
    assert.equal(scaled['held_out/language/en']!.total, 5_000);
});

test('static asset server serves nested /activity/src/<subpath>.js and /shared/<name>.js while blocking traversal and invalid chars', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'tc-wave5a-static-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    await mkdir(join(dir, 'activity', 'legal'), { recursive: true });
    await mkdir(join(dir, 'dist', 'activity', 'src', 'pages', 'nested'), { recursive: true });
    await mkdir(join(dir, 'dist', 'shared'), { recursive: true });
    await writeFile(join(dir, 'activity', 'index.html'), '<link href="/style.css"><script src="/activity/src/main.js"></script>');
    await writeFile(join(dir, 'activity', 'style.css'), 'body{}');
    await writeFile(join(dir, 'activity', 'legal', 'terms.html'), '<link href="/legal.css"><h1>Terms</h1>');
    await writeFile(join(dir, 'activity', 'legal', 'privacy.html'), '<link href="/legal.css"><h1>Privacy</h1>');
    await writeFile(join(dir, 'activity', 'legal', 'legal.css'), 'main{}');
    await writeFile(join(dir, 'dist', 'activity', 'src', 'main.js'), 'export const entry = "main";\n');
    await writeFile(join(dir, 'dist', 'activity', 'src', 'pages', 'overview.js'), 'export const page = "overview";\n');
    await writeFile(join(dir, 'dist', 'activity', 'src', 'pages', 'nested', 'sub-2.js'), 'export const sub = 2;\n');
    await writeFile(join(dir, 'dist', 'shared', 'canonical.js'), 'export const canonical = true;\n');
    await writeFile(join(dir, 'dist', 'secret.js'), 'SECRET_CANARY_VALUE');
    await writeFile(join(dir, 'package.json'), '{"secret":"canary"}');

    const { base } = await setupStaticHttp(t, dir);
    const expectedActivityCsp = `frame-ancestors https://discord.com https://*.discord.com https://${G}.discordsays.com`;

    // Valid nested activity modules & shared modules (both direct and release-scoped)
    for (const [path, snippet] of [
        ['/activity/src/main.js', 'export const entry = "main";'],
        ['/activity/src/pages/overview.js', 'export const page = "overview";'],
        ['/activity/src/pages/nested/sub-2.js', 'export const sub = 2;'],
        ['/r/dev/activity/src/pages/overview.js', 'export const page = "overview";'],
        ['/shared/canonical.js', 'export const canonical = true;'],
        ['/r/dev/shared/canonical.js', 'export const canonical = true;'],
    ] as const) {
        const res = await fetch(base + path);
        assert.equal(res.status, 200, path);
        assert.equal(res.headers.get('content-type'), 'text/javascript; charset=utf-8', path);
        assert.ok((res.headers.get('content-security-policy') ?? '').includes(expectedActivityCsp), path);
        assert.ok((await res.text()).includes(snippet), path);
    }

    // CSP parity on HTML & API endpoints
    const rootRes = await fetch(base + '/');
    assert.equal(rootRes.status, 200);
    assert.ok((rootRes.headers.get('content-security-policy') ?? '').includes(expectedActivityCsp));
    for (const strictPath of ['/setup', '/terms', '/privacy', '/api/health']) {
        const res = await fetch(base + strictPath);
        assert.equal(res.status, 200, strictPath);
        assert.ok((res.headers.get('content-security-policy') ?? '').includes("frame-ancestors 'none'"), strictPath);
    }

    // Traversal, encoded slashes/dots, uppercase, underscores, bad extensions all blocked with 404
    const blockedPaths = [
        '/activity/src/../secret.js',
        '/activity/src/../../secret.js',
        '/activity/src/../../../package.json',
        '/activity/src/%2e%2e/secret.js',
        '/activity/src/%2e%2e%2f%2e%2e%2fsecret.js',
        '/activity/src/pages/%2e%2e/%2e%2e/secret.js',
        '/activity/src/pages%2foverview.js',
        '/activity/src/pages%5coverview.js',
        '/activity/src/Main.js',
        '/activity/src/pages/Overview.js',
        '/activity/src/foo_bar.js',
        '/activity/src/pages//overview.js',
        '/activity/src/pages/overview.ts',
        '/activity/src/pages/.overview.js',
        '/shared/../secret.js',
        '/shared/%2e%2e/secret.js',
        '/shared/nested/canonical.js',
        '/shared/Canonical.js',
        '/shared/foo_bar.js',
    ];
    for (const path of blockedPaths) {
        const res = await fetch(base + path);
        const body = await res.text();
        assert.equal(res.status, 404, `expected 404 for ${path}, got ${res.status}`);
        assert.ok(!body.includes('SECRET_CANARY_VALUE'), `canary leaked for ${path}`);
        assert.ok((res.headers.get('content-security-policy') ?? '').includes("frame-ancestors 'none'"), path);
    }

    // Valid module path pattern that does not exist returns 404 asset_not_built_run_npm_build
    const missing = await fetch(base + '/activity/src/pages/missing-view.js');
    assert.equal(missing.status, 404);
    assert.equal((await missing.json() as { error: string }).error, 'asset_not_built_run_npm_build');
});

test('onboarding customization max lengths align with shared/text.ts (160/1000/2000/2000/1000)', async (t) => {
    assert.deepEqual(ONBOARDING_CUSTOMIZATION_LIMITS, {
        name: 160,
        question: 1000,
        positive: 2000,
        negative: 2000,
        exceptions: 1000,
    });

    const baseInput = {
        presets: ['scam_phishing'],
        channels: [CHANNEL],
        excludedChannels: [],
        exemptRoles: [ROLE],
        logChannel: CHANNEL,
    };

    // Exact limits accepted
    const accepted = selection({
        ...baseInput,
        customizations: {
            text_scams: {
                name: 'n'.repeat(160),
                question: 'q'.repeat(1000),
                positive: 'p'.repeat(1500),
                negative: 'g'.repeat(2000),
                exceptions: 'e'.repeat(1000),
            },
        },
    });
    assert.equal(accepted.customizations.text_scams?.positive?.length, 1500);
    assert.equal(accepted.customizations.text_scams?.negative?.length, 2000);

    // 1001-char question and exceptions rejected; 161-char name rejected; 2001-char positive/negative rejected
    throwsCode(() => selection({ ...baseInput, customizations: { text_scams: { name: 'n'.repeat(161) } } }), 'invalid_text');
    throwsCode(() => selection({ ...baseInput, customizations: { text_scams: { question: 'q'.repeat(1001) } } }), 'invalid_text');
    throwsCode(() => selection({ ...baseInput, customizations: { text_scams: { exceptions: 'e'.repeat(1001) } } }), 'invalid_text');
    throwsCode(() => selection({ ...baseInput, customizations: { text_scams: { positive: 'p'.repeat(2001) } } }), 'invalid_text');
    throwsCode(() => selection({ ...baseInput, customizations: { text_scams: { negative: 'g'.repeat(2001) } } }), 'invalid_text');

    // End-to-end Onboarding.plan() accepts 1500-char positive and rejects 1001-char question
    const f = await fixture(t);
    const onboarding = new Onboarding(f.services);
    const planned = await onboarding.plan(G, ADMIN, 'session-bind', {
        ...baseInput,
        customizations: {
            text_scams: {
                positive: 'p'.repeat(1500),
                negative: 'g'.repeat(1500),
            },
        },
    });
    const scamsRule = planned.additions.find(r => r.text?.preset === 'text_scams');
    assert.ok(scamsRule);
    assert.equal(scamsRule.text?.positive.length, 1500);
    assert.equal(scamsRule.text?.negative.length, 1500);

    await assert.rejects(
        onboarding.plan(G, ADMIN, 'session-bind', {
            ...baseInput,
            customizations: { text_scams: { question: 'q'.repeat(1001) } },
        }),
        (e: unknown) => e instanceof AppError && e.code === 'invalid_text',
    );
});

test('SetupPlan, SetupReceipt, Definition, PackOrigin, and historical/packOrigin domain contracts type-check and match runtime shapes', async (t) => {
    const f = await fixture(t);
    const onboarding = new Onboarding(f.services);
    const input = {
        presets: ['scam_phishing'],
        channels: [CHANNEL],
        excludedChannels: [],
        exemptRoles: [],
        logChannel: CHANNEL,
        customizations: {},
    };

    const proposed: SetupPlan = await onboarding.plan(G, ADMIN, 'bind-1', input) as SetupPlan;
    assert.equal(proposed.guildId, G);
    assert.equal(proposed.actor, ADMIN);
    assert.equal(proposed.status, 'proposed');
    assert.equal(proposed.receipt, null);
    assert.equal(typeof proposed.before.revision, 'number');
    assert.ok(Array.isArray(proposed.existingRules));
    assert.equal(proposed.after.enforcement, false);

    const ref = { planId: proposed.id, digest: proposed.digest };
    const accepted: SetupPlan = await onboarding.transition(G, ADMIN, 'bind-1', ref, 'accept') as SetupPlan;
    assert.equal(accepted.status, 'accepted');

    const applied: SetupPlan = await onboarding.transition(G, ADMIN, 'bind-1', ref, 'apply') as SetupPlan;
    assert.equal(applied.status, 'applied');
    const receipt: SetupReceipt | null = applied.receipt;
    assert.ok(receipt);
    assert.equal(receipt.planId, proposed.id);
    assert.equal(receipt.guildId, G);
    assert.equal(receipt.actor, ADMIN);
    assert.equal(receipt.enforcement, false);
    assert.equal(receipt.ruleIds.length, proposed.additions.length);

    // Compile-time cast-free SetupPlan & SetupReceipt check
    const typedReceipt: SetupReceipt = {
        planId: proposed.id,
        digest: proposed.digest,
        actor: ADMIN,
        guildId: G,
        at: new Date().toISOString(),
        ruleIds: proposed.additions.map(r => r.id),
        settingsRevision: proposed.before.revision + 1,
        enforcement: false,
        recovery: 'Atomic commit',
    };
    const typedPlan: SetupPlan = {
        id: proposed.id,
        guildId: proposed.guildId,
        actor: proposed.actor,
        expiresAt: proposed.expiresAt,
        before: proposed.before,
        existingRules: proposed.existingRules,
        after: proposed.after,
        additions: proposed.additions,
        skipped: proposed.skipped,
        warnings: proposed.warnings,
        digest: proposed.digest,
        status: 'applied',
        receipt: typedReceipt,
    };
    assert.equal(typedPlan.receipt?.planId, typedPlan.id);

    // Compile-time & runtime verification of PackOrigin + Definition extends RecordBase + optional historical/packOrigin
    const origin: PackOrigin = {
        pack: 'combined-scam-setup',
        component: 'scam-content',
        digest: 'a'.repeat(64),
        baseline: 'b'.repeat(64),
    };
    const def: Definition = {
        ...baseRecord(G, randomUUID()),
        name: 'Scam content definition',
        content: structuredClone(CONTENT_PRESETS[0]!.definition),
        packOrigin: origin,
    };
    assert.equal(def.guildId, G);
    assert.equal(def.revision, 1);
    assert.equal(def.packOrigin?.pack, 'combined-scam-setup');

    const groupWithOrigin: Group = { ...baseRecord(G, randomUUID()), name: 'Starter group', packOrigin: origin };
    const imageWithOrigin: ReferenceImage = { ...f.ref, packOrigin: origin };
    const ruleWithOrigin: Rule = { ...rule(f.ref), packOrigin: origin };
    assert.equal(groupWithOrigin.packOrigin?.component, 'scam-content');
    assert.equal(imageWithOrigin.packOrigin?.component, 'scam-content');
    assert.equal(ruleWithOrigin.packOrigin?.component, 'scam-content');

    const historical = { scanId: randomUUID(), policy: 'c'.repeat(64), cutoff: '2026-01-01T00:00:00.000Z' };
    const ev: Evaluation = {
        ...baseRecord(G, randomUUID()),
        historical,
        messageId: '100000000000000401',
        channelId: CHANNEL,
        userId: ADMIN,
        attachmentId: '100000000000000402',
        matches: [],
        outcome: 'historical_review',
        error: null,
        inputTokens: 0,
        model: DEFAULT_SETTINGS.model,
        test: false,
    };
    const modEvent: ModerationEvent = {
        ...baseRecord(G, randomUUID()),
        historical,
        messageId: '100000000000000401',
        channelId: CHANNEL,
        userId: ADMIN,
        ruleId: ruleWithOrigin.id,
        intended: 'review',
        actual: 'suppressed',
        reason: 'historical_review_only',
        matches: [],
        reviewStatus: 'open',
    };
    assert.equal(ev.historical?.scanId, historical.scanId);
    assert.equal(modEvent.historical?.cutoff, historical.cutoff);
});

test('server/images.ts normalize() works with static sharp import and preserves hash version', async () => {
    const out = await normalize(PNG);
    assert.equal(out.width, 768);
    assert.equal(out.height, 768);
    assert.equal(out.hashVersion, NORMALIZATION_HASH_VERSION);
    assert.match(out.sha256, /^[0-9a-f]{64}$/);
    assert.ok(out.bytes.length > 0);
});

test('scripts/check-formatting.mjs detects CRLF and mid-file imports while exempting legacy 002 migrations', async () => {
    const modUrl = pathToFileURL(join(process.cwd(), 'scripts', 'check-formatting.mjs')).href;
    const { checkContent } = await import(modUrl) as {
        checkContent: (relPath: string, content: string) => Promise<string[]>;
    };

    // Clean LF + top-of-file imports pass (including dynamic import() and import.meta)
    const cleanTs = [
        "import { foo } from './foo.js';",
        "import type { Bar } from './bar.js';",
        'export const url = import.meta.url;',
        "export async function load() { return import('./baz.js'); }",
        "export const text = 'not a\\nimport x from \"y\"';",
        '',
    ].join('\n');
    assert.deepEqual(await checkContent('server/example.ts', cleanTs), []);

    // CRLF fails on normal source/SQL files
    const crlfErrors = await checkContent('server/example.ts', 'export const a = 1;\r\n');
    assert.equal(crlfErrors.length, 1);
    assert.match(crlfErrors[0]!, /CRLF/);

    // Immutable legacy 002 migrations are exempted from CRLF check
    assert.deepEqual(await checkContent('db/002_usage.sql', 'CREATE TABLE t (id INT);\r\n'), []);
    assert.deepEqual(await checkContent('db/mysql/002_usage.sql', 'CREATE TABLE t (id INT);\r\n'), []);

    // Non-exempt SQL migrations must use LF
    const sqlCrlf = await checkContent('db/005_indexes_and_precision.sql', 'SELECT 1;\r\n');
    assert.equal(sqlCrlf.length, 1);

    // Mid-file import declaration in TS fails with line number
    const midImport = [
        "import { a } from './a.js';",
        'export const x = 1;',
        "import { b } from './b.js';",
        '',
    ].join('\n');
    const midErrors = await checkContent('server/bad.ts', midImport);
    assert.equal(midErrors.length, 1);
    assert.match(midErrors[0]!, /server\/bad\.ts:3: mid-file import/);
});
