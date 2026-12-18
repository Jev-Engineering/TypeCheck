import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import sharp from 'sharp';
import { fail } from '../activity/src/api.js';
import { setButtonErrorHandler } from '../activity/src/dom.js';
import { defaultComparisonTargetModel, rulesPage } from '../activity/src/pages/rules.js';
import { resetAppState, state, type RuleView } from '../activity/src/state.js';
import { analyticsQuery, type Attempt } from '../shared/analytics.js';
import { CONTENT_PRESETS } from '../shared/content.js';
import {
    AppError,
    CAPABILITIES,
    DEFAULT_SETTINGS,
    baseRecord,
    type Audit,
    type Authority,
    type Calibration,
    type ReferenceImage,
    type Rule,
} from '../shared/domain.js';
import {
    DEFAULT_JEV_MODEL,
    JEV_ENDPOINTS,
} from '../shared/jev-models.js';
import { TEXT_STARTERS } from '../shared/text-starters.js';
import type { Config } from '../server/config.js';
import { createHttp, drainHttp } from '../server/http.js';
import { NORMALIZATION_HASH_VERSION, normalize } from '../server/images.js';
import {
    JEV_ENDPOINT,
    JEV_OPENROUTER_ENDPOINT,
    JEV_US_ENDPOINT,
    JevClient,
    jevThrottleScope,
} from '../server/jev.js';
import { fingerprint } from '../server/policy.js';
import { MAX_TEST_IMAGES } from '../server/routes/context.js';
import { Services } from '../server/services.js';
import { Deferred, Throttle, scopeHash } from '../server/throttle.js';
import {
    ADMIN,
    API_KEY,
    CHANNEL,
    G,
    G2,
    MOD,
    PNG,
    ROLE,
    decodeJevRequest,
    fixture,
    rule,
} from './helpers.js';

const ORIGIN = 'http://localhost:3000';

// Generate real distinct PNG fixtures via sharp so normalized SHA-256 hashes never collide with f.ref.
async function makePng(r: number, g: number, b: number): Promise<Buffer> {
    return sharp({
        create: { width: 16, height: 16, channels: 3, background: { r, g, b } },
    }).png().toBuffer();
}

const ALT_PNG = await makePng(220, 40, 40);
const NEG_PNG = await makePng(40, 180, 90);
const THIRD_PNG = await makePng(50, 90, 230);

function buildContentResponse(req: any, probability: number, tokens = 120) {
    const answers: Record<string, unknown> = {};
    for (const [id, q] of Object.entries<any>(req.questions)) {
        if (q.type === 'noul') {
            answers[id] = { type: 'noul', noul: probability };
        } else if (id === 'readability') {
            answers[id] = {
                type: 'choice',
                choice: 'readable',
                confidence: 1,
                probabilities: Object.fromEntries(Object.keys(q.criteria).map(k => [k, k === 'readable' ? 1 : 0])),
            };
        } else {
            answers[id] = {
                type: 'choice',
                choice: 'solicitation',
                confidence: 1,
                probabilities: Object.fromEntries(Object.keys(q.criteria).map(k => [k, k === 'solicitation' ? 1 : 0])),
            };
        }
    }
    return { model: req.model, answers, usage: { input_tokens: tokens, output_tokens: 0 } };
}

function buildTextResponse(req: any, probability: number, tokens = 90) {
    const context = probability >= 0.5 ? 'solicitation' : 'other';
    const answers: Record<string, unknown> = {};
    for (const [id, q] of Object.entries<any>(req.questions)) {
        if (q.type === 'noul') {
            answers[id] = { type: 'noul', noul: id === 'sufficient' ? 0.99 : id === 'promotion' ? probability : probability };
        } else {
            answers[id] = {
                type: 'choice',
                choice: context,
                confidence: 1,
                probabilities: Object.fromEntries(Object.keys(q.criteria).map(k => [k, k === context ? 1 : 0])),
            };
        }
    }
    return { model: req.model, answers, usage: { input_tokens: tokens, output_tokens: 0 } };
}

async function setupHttp(
    t: TestContext,
    customHttp?: typeof fetch,
    throttle?: Throttle,
) {
    const f = await fixture(t);
    const services = customHttp
        ? new Services(f.store, f.objects, f.vault, new JevClient(customHttp, async () => {}, throttle), f.discord)
        : f.services;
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
        model: DEFAULT_JEV_MODEL,
        apiOnly: true,
    };
    const server = createHttp(services, config);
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
    const request = async (path: string, method = 'GET', body?: unknown, session?: string) => {
        const res = await fetch(base + path, {
            method,
            headers: {
                Origin: ORIGIN,
                ...(session ? { Authorization: `Bearer ${session}` } : {}),
                ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const raw = await res.text();
        let data: any = raw;
        try {
            data = JSON.parse(raw);
        } catch {
            // preserve text
        }
        return { status: res.status, data, raw };
    };
    const login = async (code = 'admin-code') => {
        const start = await request('/api/auth/start', 'POST', {});
        const ex = await request('/api/auth/exchange', 'POST', { code, nonce: start.data.nonce, guildId: G });
        return ex.data.sessionToken as string;
    };
    return { ...f, services, request, login };
}

test('#104 Services.call() and setCredential() route global, US-only (with zstd toggle), and OpenRouter with endpoint-scoped throttle clearing and attempt metadata', async t => {
    const prevInterval = process.env.JEV_MIN_INTERVAL_MS;
    process.env.JEV_MIN_INTERVAL_MS = '0';
    t.after(() => {
        if (prevInterval === undefined) delete process.env.JEV_MIN_INTERVAL_MS;
        else process.env.JEV_MIN_INTERVAL_MS = prevInterval;
    });

    const f = await fixture(t);
    const calls: { url: string; compressed: boolean; contentType: string; request: any }[] = [];
    const clearedKeys: string[] = [];
    const throttle = Object.assign(new Throttle(f.store.durable), {
        async clear(key: string) {
            clearedKeys.push(key);
            await Throttle.prototype.clear.call(this, key);
        },
    });
    const jev = new JevClient((async (urlInput: unknown, init?: RequestInit) => {
        const url = String(urlInput);
        const decoded = await decodeJevRequest(init);
        calls.push({
            url,
            compressed: decoded.compressed,
            contentType: decoded.contentType,
            request: decoded.request,
        });
        return Response.json({
            model: decoded.request.model,
            answers: { match: { type: 'noul', noul: 0.91 } },
            usage: { input_tokens: 77, output_tokens: 0 },
        });
    }) as typeof fetch, async () => {}, throttle);
    const services = new Services(f.store, f.objects, f.vault, jev, f.discord);
    const largePayload = Buffer.alloc(4096, 0x41);

    // 1. Default global TypeSafe Direct with zstd enabled
    let s = await f.store.getSettings(G);
    await services.call(G, largePayload, largePayload, 'exact', 'jev-1.16.0');
    assert.equal(calls[0]!.url, JEV_ENDPOINT);
    assert.equal(calls[0]!.compressed, true);
    assert.equal(calls[0]!.request.model, 'jev-1.16.0');

    // 2. US-only regional endpoint with zstd disabled (compression: 'none')
    await f.store.putSettings(G, { ...s.value, model: 'jev-1.16.0', jevRegion: 'us', jevGateway: 'typesafe', jevZstd: false }, s.revision);
    s = await f.store.getSettings(G);
    await services.call(G, largePayload, largePayload, 'exact', 'jev-1.16.0');
    assert.equal(calls[1]!.url, JEV_US_ENDPOINT);
    assert.equal(calls[1]!.compressed, false);

    // Pre-delay US scope and confirm setCredential clears the exact US endpoint-scoped throttle
    const usScope = jevThrottleScope(API_KEY, JEV_US_ENDPOINT);
    assert.notEqual(usScope, 'jev:' + scopeHash(API_KEY));
    await throttle.delay(usScope, Date.now() + 60_000);
    const credStatusUs = await services.setCredential(G, ADMIN, API_KEY);
    assert.equal(credStatusUs.status, 'valid');
    assert.ok(clearedKeys.includes(usScope));
    assert.equal(calls[2]!.url, JEV_US_ENDPOINT);

    // 3. OpenRouter /api/v1/decisions gateway
    await f.store.putSettings(G, { ...s.value, model: 'jev-1.16.0', jevRegion: 'global', jevGateway: 'openrouter', jevZstd: true }, s.revision);
    const orScope = jevThrottleScope(API_KEY, JEV_OPENROUTER_ENDPOINT);
    await throttle.delay(orScope, Date.now() + 60_000);
    const credStatusOr = await services.setCredential(G, ADMIN, API_KEY);
    assert.equal(credStatusOr.status, 'valid');
    assert.ok(clearedKeys.includes(orScope));
    assert.equal(calls[3]!.url, JEV_OPENROUTER_ENDPOINT);
    assert.equal(calls[3]!.contentType, 'application/json');
    assert.equal(calls[3]!.request.model, 'typesafe/jev-1.16');

    // Non-OpenRouter model (jev-1.14.0) rejected fail-closed before hitting network
    const countBefore = calls.length;
    await assert.rejects(
        services.call(G, PNG, PNG, 'exact', 'jev-1.14.0'),
        (e: unknown) => e instanceof AppError && e.code === 'openrouter_model_unsupported' && e.status === 400,
    );
    assert.equal(calls.length, countBefore);

    // Verify endpoint, jevRegion, jevGateway metadata recorded on all Attempts
    const page = await f.store.analytics.attempts(G, analyticsQuery(new URLSearchParams('range=today&limit=50'), new Date()));
    const endpoints = page.items.map(a => a.endpoint);
    assert.ok(endpoints.includes(JEV_ENDPOINTS.global));
    assert.ok(endpoints.includes(JEV_ENDPOINTS.us));
    assert.ok(endpoints.includes(JEV_ENDPOINTS.openrouter));
    const orAttempt = page.items.find(a => a.endpoint === JEV_ENDPOINTS.openrouter)!;
    assert.equal(orAttempt.jevGateway, 'openrouter');
    assert.equal(orAttempt.jevRegion, 'global');
    const usAttempt = page.items.find(a => a.endpoint === JEV_ENDPOINTS.us)!;
    assert.equal(usAttempt.jevGateway, 'typesafe');
    assert.equal(usAttempt.jevRegion, 'us');
});

test('#117 Services.call() isolates non-auth 4xx, schema errors, and Deferred from credential-unhealthy lockouts while still marking auth/5xx failures unhealthy', async t => {
    const f = await fixture(t);
    const s = await f.store.getSettings(G);
    await f.store.putSettings(G, { ...s.value, logChannel: CHANNEL }, s.revision);

    let nextResponder: () => Promise<Response> = async () => new Response('{}', { status: 400 });
    const throttle = new Throttle(f.store.durable);
    const jev = new JevClient((async () => nextResponder()) as typeof fetch, async () => {}, throttle);
    const services = new Services(f.store, f.objects, f.vault, jev, f.discord);

    // Non-auth 4xx (400, 413, 415, 422), schema error, model mismatch, and 429 Deferred MUST NEVER poison credentials
    const nonCredentialCases: Array<{ label: string; respond: () => Promise<Response>; expectedCode: string }> = [
        { label: 'HTTP 400', respond: async () => new Response(JSON.stringify({ error: { code: 'max_tokens_exceeded' } }), { status: 400 }), expectedCode: 'jev_bad_request' },
        { label: 'HTTP 413', respond: async () => new Response('{}', { status: 413 }), expectedCode: 'jev_payload_too_large' },
        { label: 'HTTP 415', respond: async () => new Response('{}', { status: 415 }), expectedCode: 'jev_unsupported_media_type' },
        { label: 'HTTP 422', respond: async () => new Response('{}', { status: 422 }), expectedCode: 'jev_unprocessable_entity' },
        { label: 'schema invalid', respond: async () => Response.json({ model: DEFAULT_JEV_MODEL, answers: { match: { type: 'noul', noul: 'bad' } }, usage: { input_tokens: 10 } }), expectedCode: 'jev_response_schema_invalid' },
        { label: 'model mismatch', respond: async () => Response.json({ model: 'jev-1.13.0', answers: { match: { type: 'noul', noul: 0.5 } }, usage: { input_tokens: 10 } }), expectedCode: 'jev_model_mismatch' },
        { label: '429 Deferred', respond: async () => new Response('{}', { status: 429, headers: { 'retry-after': '5' } }), expectedCode: 'jev_rate_limit_deferred' },
    ];

    const prevInterval = process.env.JEV_MIN_INTERVAL_MS;
    process.env.JEV_MIN_INTERVAL_MS = '0';
    t.after(() => {
        if (prevInterval === undefined) delete process.env.JEV_MIN_INTERVAL_MS;
        else process.env.JEV_MIN_INTERVAL_MS = prevInterval;
    });

    for (const c of nonCredentialCases) {
        await throttle.clear(jevThrottleScope(API_KEY, JEV_ENDPOINT));
        nextResponder = c.respond;
        await assert.rejects(
            services.call(G, PNG, PNG, 'exact', DEFAULT_JEV_MODEL),
            (e: unknown) => e instanceof AppError && e.code === c.expectedCode,
            `Expected ${c.expectedCode} for ${c.label}`,
        );
        const status = await services.credentialStatus(G);
        assert.equal(status.status, 'valid', `${c.label} must NOT mark credential unhealthy`);
        assert.equal(status.lastError, null);
    }
    assert.equal((await f.store.all<Audit>('audit', G)).filter(a => a.event === 'jev.unhealthy').length, 0);
    assert.equal(f.discord.notifications.length, 0);

    // Now simulate a genuine 401 credential failure -> MUST mark credential unhealthy, audit, and notify logChannel
    await throttle.clear(jevThrottleScope(API_KEY, JEV_ENDPOINT));
    nextResponder = async () => new Response('{}', { status: 401 });
    await assert.rejects(
        services.call(G, PNG, PNG, 'exact', DEFAULT_JEV_MODEL),
        (e: unknown) => e instanceof AppError && e.code === 'jev_authentication_failed',
    );
    const unhealthy = await services.credentialStatus(G);
    assert.equal(unhealthy.status, 'error');
    assert.equal(unhealthy.lastError, 'jev_authentication_failed');
    const audits = (await f.store.all<Audit>('audit', G)).filter(a => a.event === 'jev.unhealthy');
    assert.equal(audits.length, 1);
    assert.equal(audits[0]!.detail.code, 'jev_authentication_failed');
    assert.equal(audits[0]!.detail.endpoint, JEV_ENDPOINT);
    assert.equal(f.discord.notifications.length, 1);
});

test('#105 POST /rules/:id/compare-model supports image rules, tracks model_migration_test usage, and enables zero-downtime pre-calibration before switching Settings', async t => {
    const scoresByModel = new Map<string, number>([
        ['jev-1.14.0', 0.95],
        ['jev-1.16.0', 0.42],
    ]);
    const requestedModels: string[] = [];
    const customHttp = (async (_url: unknown, init?: RequestInit) => {
        const decoded = await decodeJevRequest(init);
        const model = String(decoded.request.model);
        requestedModels.push(model);
        const p = scoresByModel.get(model) ?? 0.5;
        return Response.json({
            model,
            answers: { match: { type: 'noul', noul: p } },
            usage: { input_tokens: model === 'jev-1.16.0' ? 140 : 110, output_tokens: 0 },
        });
    }) as typeof fetch;

    const f = await setupHttp(t, customHttp);
    const adminToken = await f.login('admin-code');

    // Pin guild to jev-1.14.0 with enforcement enabled and an approved rule
    let s = await f.store.getSettings(G);
    const s14 = { ...s.value, model: 'jev-1.14.0', channels: [CHANNEL], enforcement: true };
    await f.store.putSettings(G, s14, s.revision);
    s = await f.store.getSettings(G);

    const imgRule = rule(f.ref, { threshold: 0.7, action: 'warn', automatic: true });
    imgRule.approval = {
        fingerprint: fingerprint(imgRule, [f.ref], s.value),
        actor: ADMIN,
        at: new Date().toISOString(),
        note: 'Approved on jev-1.14.0 baseline before migration',
    };
    await f.store.put('rules', imgRule, 0);

    // 1. Run comparison WITHOUT recording calibration where decision flips (0.95 -> 0.42)
    const cmpFlipped = await f.request(
        `/api/g/${G}/rules/${imgRule.id}/compare-model`,
        'POST',
        {
            targetModel: 'jev-1.16.0',
            base64: ALT_PNG.toString('base64'),
        },
        adminToken,
    );
    assert.equal(cmpFlipped.status, 200);
    assert.equal(cmpFlipped.data.ruleId, imgRule.id);
    assert.equal(cmpFlipped.data.currentModel, 'jev-1.14.0');
    assert.equal(cmpFlipped.data.targetModel, 'jev-1.16.0');
    assert.equal(cmpFlipped.data.current.probability, 0.95);
    assert.equal(cmpFlipped.data.current.predicted, true);
    assert.equal(cmpFlipped.data.target.probability, 0.42);
    assert.equal(cmpFlipped.data.target.predicted, false);
    assert.equal(cmpFlipped.data.flipped, true);
    assert.equal(cmpFlipped.data.probabilityDelta, -0.53);
    assert.equal(cmpFlipped.data.totalInputTokens, 250);
    assert.equal(cmpFlipped.data.calibrationRecorded, false);
    assert.equal(cmpFlipped.data.executed, false);
    assert.equal(cmpFlipped.data.targetFingerprint, fingerprint(imgRule, [f.ref], { ...s.value, model: 'jev-1.16.0' }));
    assert.notEqual(cmpFlipped.data.targetFingerprint, fingerprint(imgRule, [f.ref], s.value));
    assert.equal(f.discord.performed.length, 0);

    // Verify usage attempts are tagged with purpose: 'model_migration_test'
    const attempts = await f.store.analytics.attempts(
        G,
        analyticsQuery(new URLSearchParams('range=today&purpose=model_migration_test&limit=50'), new Date()),
    );
    assert.equal(attempts.items.length, 2);
    assert.deepEqual(attempts.items.map(a => a.model).sort(), ['jev-1.14.0', 'jev-1.16.0']);
    assert.ok(attempts.items.every(a => a.purpose === 'model_migration_test'));

    // 2. Pre-calibrate jev-1.16.0 with 1 positive and 1 negative sample BEFORE switching settings.model!
    scoresByModel.set('jev-1.16.0', 0.96);
    const posRes = await f.request(
        `/api/g/${G}/rules/${imgRule.id}/compare-model`,
        'POST',
        {
            targetModel: 'jev-1.16.0',
            base64: ALT_PNG.toString('base64'),
            expected: true,
            recordCalibration: true,
        },
        adminToken,
    );
    assert.equal(posRes.status, 200);
    assert.equal(posRes.data.flipped, false, 'Both models detect: must not report false flip due to unapproved target');
    assert.equal(posRes.data.calibrationRecorded, true);
    assert.equal(posRes.data.targetCalibration.positives, 1);
    assert.equal(posRes.data.targetCalibration.negatives, 0);
    assert.equal(posRes.data.targetCalibration.ready, false);

    // Distinct negative sample (different bytes/hash than ALT_PNG and f.ref)
    scoresByModel.set('jev-1.14.0', 0.12);
    scoresByModel.set('jev-1.16.0', 0.08);
    const negRes = await f.request(
        `/api/g/${G}/rules/${imgRule.id}/compare-model`,
        'POST',
        {
            targetModel: 'jev-1.16.0',
            base64: NEG_PNG.toString('base64'),
            expected: false,
            recordCalibration: true,
        },
        adminToken,
    );
    assert.equal(negRes.status, 200);
    assert.equal(negRes.data.calibrationRecorded, true);
    assert.equal(negRes.data.targetCalibration.positives, 1);
    assert.equal(negRes.data.targetCalibration.negatives, 1);
    assert.equal(negRes.data.targetCalibration.ready, true);

    // Inspect target-model calibrations via GET /rules/:id/calibrations?targetModel=jev-1.16.0
    const targetCals = await f.request(`/api/g/${G}/rules/${imgRule.id}/calibrations?targetModel=jev-1.16.0`, 'GET', undefined, adminToken);
    assert.equal(targetCals.status, 200);
    assert.equal(targetCals.data.length, 2);
    assert.ok(targetCals.data.every((c: Calibration) => c.model === 'jev-1.16.0' && c.fingerprint === posRes.data.targetFingerprint));
    const currentCals = await f.request(`/api/g/${G}/rules/${imgRule.id}/calibration?targetModel=jev-1.14.0`, 'GET', undefined, adminToken);
    assert.equal(currentCals.status, 200);
    assert.equal(currentCals.data.length, 0, 'Zero cross-model contamination into jev-1.14.0');

    // Still on jev-1.14.0: jev-1.16.0 pre-calibration trials MUST NOT satisfy approveRule() for jev-1.14.0!
    const approveWhile14 = await f.request(
        `/api/g/${G}/rules/${imgRule.id}/approve`,
        'POST',
        { note: 'Should fail on 1.14 because trials belong to 1.16 only' },
        adminToken,
    );
    assert.equal(approveWhile14.status, 400);
    assert.equal(approveWhile14.data.error, 'more_labeled_examples_required');

    // Switch guild model to jev-1.16.0 -> prior 1.14 approval becomes stale immediately (never auto-approved!)
    const switched = await f.request(
        `/api/g/${G}/settings`,
        'PUT',
        { value: { model: 'jev-1.16.0' }, revision: s.revision },
        adminToken,
    );
    assert.equal(switched.status, 200);
    const rulesAfterSwitch = await f.request(`/api/g/${G}/rules`, 'GET', undefined, adminToken);
    assert.equal(rulesAfterSwitch.data[0].approvalCurrent, false);

    // Approve immediately using pre-calibrated jev-1.16.0 evidence -> succeeds on first try!
    const approved16 = await f.request(
        `/api/g/${G}/rules/${imgRule.id}/approve`,
        'POST',
        { note: 'Reviewed jev-1.16.0 pre-calibration comparison results cleanly' },
        adminToken,
    );
    assert.equal(approved16.status, 200);
    assert.equal(approved16.data.approval.fingerprint, posRes.data.targetFingerprint);
    assert.equal(f.discord.performed.length, 0);
});

test('#105 POST /rules/:id/compare-model supports content rules (with postingContext), text rules (manager-only), zero raw content retention, and #49 isolation', async t => {
    const customHttp = (async (_url: unknown, init?: RequestInit) => {
        const decoded = await decodeJevRequest(init);
        const req = decoded.request;
        const p = req.model === 'jev-1.16.0' ? 0.94 : 0.41;
        if (!decoded.contentType.toLowerCase().startsWith('multipart/')) {
            return Response.json(buildTextResponse(req, p, 95));
        }
        return Response.json(buildContentResponse(req, p, 130));
    }) as typeof fetch;

    const f = await setupHttp(t, customHttp);
    const adminToken = await f.login('admin-code');
    await f.store.put(
        'grants',
        { ...baseRecord(G, randomUUID()), roleId: ROLE, capabilities: ['matching.test', 'rules.view'] },
        0,
    );
    const modToken = await f.login('moderator-code');

    let s = await f.store.getSettings(G);
    await f.store.putSettings(
        G,
        { ...s.value, model: 'jev-1.14.0', contentMessageContext: true, textModerationEnabled: false },
        s.revision,
    );
    s = await f.store.getSettings(G);

    // 1. Content rule with posting_message context
    const contentRule = rule(f.ref, {
        type: 'content',
        referenceId: null,
        threshold: 0.7,
        action: 'review',
        automatic: false,
        content: { ...CONTENT_PRESETS[0]!.definition, contextSource: 'posting_message' },
    });
    await f.store.put('rules', contentRule, 0);

    const secretPostingText = 'SECRET-POSTING-CAPTION-MUST-NEVER-BE-STORED-98765';
    // Delegated moderator with matching.test CAN compare image/content rules
    const contentCmp = await f.request(
        `/api/g/${G}/rules/${contentRule.id}/compare-model`,
        'POST',
        {
            targetModel: 'jev-1.16.0',
            base64: ALT_PNG.toString('base64'),
            postingContext: secretPostingText,
            expected: true,
            recordCalibration: true,
        },
        modToken,
    );
    assert.equal(contentCmp.status, 200);
    assert.equal(contentCmp.data.flipped, true);
    assert.equal(contentCmp.data.current.predicted, false);
    assert.equal(contentCmp.data.target.predicted, true);
    assert.equal(contentCmp.data.calibrationRecorded, true);

    // Cross-guild isolation (#49): G session cannot access G2
    const crossGuild = await f.request(
        `/api/g/${G2}/rules/${contentRule.id}/compare-model`,
        'POST',
        { targetModel: 'jev-1.16.0', base64: ALT_PNG.toString('base64') },
        adminToken,
    );
    assert.equal(crossGuild.status, 403);

    // 2. Native text rule: requires server manager (moderator with matching.test gets 403!)
    const textRule = rule(f.ref, {
        type: 'text',
        referenceId: null,
        threshold: 0.7,
        action: 'review',
        automatic: false,
        text: { ...TEXT_STARTERS[0]!.definition, configured: true },
    });
    await f.store.put('rules', textRule, 0);

    const modTextDenied = await f.request(
        `/api/g/${G}/rules/${textRule.id}/compare-model`,
        'POST',
        { targetModel: 'jev-1.16.0', text: 'sample text' },
        modToken,
    );
    assert.equal(modTextDenied.status, 403);
    assert.equal(modTextDenied.data.error, 'server_management_required');

    const secretUserText = 'SECRET-MESSAGE-BODY-MUST-NEVER-BE-PERSISTED-12345';
    const textCmp = await f.request(
        `/api/g/${G}/rules/${textRule.id}/compare-model`,
        'POST',
        {
            targetModel: 'jev-1.16.0',
            text: secretUserText,
            expected: true,
            recordCalibration: true,
        },
        adminToken,
    );
    assert.equal(textCmp.status, 200);
    assert.equal(textCmp.data.currentModel, 'jev-1.14.0');
    assert.equal(textCmp.data.targetModel, 'jev-1.16.0');
    assert.equal(textCmp.data.current.predicted, false);
    assert.equal(textCmp.data.target.predicted, true);
    assert.equal(textCmp.data.flipped, true);
    assert.equal(textCmp.data.calibrationRecorded, true);
    assert.equal(textCmp.data.totalInputTokens, 190);
    assert.equal(textCmp.data.executed, false);

    // Verify ZERO raw user text or postingContext is retained in calibrations, audits, or usage attempts!
    const persistedBlob = JSON.stringify({
        calibrations: await f.store.all('calibrations', G),
        audit: await f.store.all('audit', G),
        attempts: [...f.store.analytics.records.values()],
    });
    assert.ok(!persistedBlob.includes(secretPostingText), 'Raw postingContext must never be persisted');
    assert.ok(!persistedBlob.includes(secretUserText), 'Raw submitted text must never be persisted');

    // End-to-end text pre-calibration -> switch model -> approveRule() succeeds with zero cross-model contamination
    const negTextHttp = (async (_url: unknown, init?: RequestInit) => {
        const decoded = await decodeJevRequest(init);
        return Response.json(buildTextResponse(decoded.request, 0.05, 80));
    }) as typeof fetch;
    const negTextServices = new Services(f.store, f.objects, f.vault, new JevClient(negTextHttp, async () => {}), f.discord);
    const negTextCmp = await negTextServices.compareRuleModel(G, ADMIN, textRule.id, {
        targetModel: 'jev-1.16.0',
        sample: { kind: 'text', text: 'Completely benign discussion about baking bread' },
        expected: false,
        recordCalibration: true,
    });
    assert.equal(negTextCmp.calibrationRecorded, true);
    assert.equal(negTextCmp.targetCalibration.ready, true);

    // Still on jev-1.14.0 -> cannot approve using jev-1.16.0 trials
    await assert.rejects(
        f.services.approveRule(G, ADMIN, textRule.id, 'Should fail while still pinned to 1.14'),
        (e: unknown) => e instanceof AppError && e.code === 'more_labeled_examples_required',
    );
    // Switch guild to jev-1.16.0 -> approve immediately using pre-calibrated text trials!
    const sNow = await f.store.getSettings(G);
    await f.store.putSettings(G, { ...sNow.value, model: 'jev-1.16.0' }, sNow.revision);
    const approvedText = await f.services.approveRule(G, ADMIN, textRule.id, 'Approved text rule after jev-1.16.0 pre-calibration');
    assert.equal(approvedText.approval?.fingerprint, textCmp.data.targetFingerprint);
});

test('#105 compare-model supports imageIds batch, messageUrl (text), group/any_match rules, and throttle pacing retry', async t => {
    const prevInterval = process.env.JEV_MIN_INTERVAL_MS;
    process.env.JEV_MIN_INTERVAL_MS = '30';
    t.after(() => {
        if (prevInterval === undefined) delete process.env.JEV_MIN_INTERVAL_MS;
        else process.env.JEV_MIN_INTERVAL_MS = prevInterval;
    });

    const f = await setupHttp(
        t,
        (async (_url: unknown, init?: RequestInit) => {
            const decoded = await decodeJevRequest(init);
            const req = decoded.request;
            if (!decoded.contentType.toLowerCase().startsWith('multipart/')) {
                return Response.json(buildTextResponse(req, req.model === 'jev-1.16.0' ? 0.92 : 0.35, 80));
            }
            return Response.json({
                model: req.model,
                answers: { match: { type: 'noul', noul: req.model === 'jev-1.16.0' ? 0.88 : 0.84 } },
                usage: { input_tokens: 60, output_tokens: 0 },
            });
        }) as typeof fetch,
    );
    const throttle = new Throttle(f.store.durable);
    const throttledJev = new JevClient(
        (async (_url: unknown, init?: RequestInit) => {
            const decoded = await decodeJevRequest(init);
            return Response.json({
                model: decoded.request.model,
                answers: { match: { type: 'noul', noul: decoded.request.model === 'jev-1.16.0' ? 0.91 : 0.89 } },
                usage: { input_tokens: 55, output_tokens: 0 },
            });
        }) as typeof fetch,
        async () => {},
        throttle,
    );
    const throttledServices = new Services(f.store, f.objects, f.vault, throttledJev, f.discord);

    const adminToken = await f.login('admin-code');
    const s = await f.store.getSettings(G);
    await f.store.putSettings(G, { ...s.value, model: 'jev-1.14.0' }, s.revision);

    // Group + any_match rules
    const groupId = randomUUID();
    await f.store.put('groups', { ...baseRecord(G, groupId), name: 'Test Group' }, 0);
    const refInGroup = { ...f.ref, groupId, revision: f.ref.revision + 1 };
    await f.store.put('images', refInGroup, f.ref.revision);
    const groupRule = rule(refInGroup, { type: 'group', referenceId: null, groupId, threshold: 0.7, action: 'warn' });
    const anyMatchRule = rule(refInGroup, { type: 'any_match', referenceId: null, groupId: null, threshold: 0.7, action: 'warn' });
    await f.store.put('rules', groupRule, 0);
    await f.store.put('rules', anyMatchRule, 0);

    // Two distinct library images for batch imageIds comparison
    const normA = await normalize(ALT_PNG);
    const normB = await normalize(THIRD_PNG);
    const libA: ReferenceImage = {
        ...baseRecord(G, randomUUID()),
        name: 'sample-a.png',
        groupId: null,
        enabled: false,
        objectKey: await f.objects.put(G, normA),
        sha256: normA.sha256,
        hashVersion: NORMALIZATION_HASH_VERSION,
        bytes: normA.bytes.length,
        width: normA.width,
        height: normA.height,
        createdBy: ADMIN,
    };
    const libB: ReferenceImage = {
        ...baseRecord(G, randomUUID()),
        name: 'sample-b.png',
        groupId: null,
        enabled: false,
        objectKey: await f.objects.put(G, normB),
        sha256: normB.sha256,
        hashVersion: NORMALIZATION_HASH_VERSION,
        bytes: normB.bytes.length,
        width: normB.width,
        height: normB.height,
        createdBy: ADMIN,
    };
    await f.store.put('images', libA, 0);
    await f.store.put('images', libB, 0);

    const batchRes = await f.request(
        `/api/g/${G}/rules/${groupRule.id}/compare-model`,
        'POST',
        { targetModel: 'jev-1.16.0', imageIds: [libA.id, libB.id] },
        adminToken,
    );
    assert.equal(batchRes.status, 200);
    assert.equal(batchRes.data.results.length, 2);
    assert.equal(batchRes.data.totalInputTokens, 240);
    assert.equal(batchRes.data.flipped, false);
    assert.equal(batchRes.data.executed, false);

    // any_match rule with active Throttle + 30ms spacing succeeds cleanly via pacing wait
    const throttledCmp = await throttledServices.compareRuleModel(G, ADMIN, anyMatchRule.id, {
        targetModel: 'jev-1.16.0',
        sample: { kind: 'image', image: normA },
    });
    assert.equal(throttledCmp.currentModel, 'jev-1.14.0');
    assert.equal(throttledCmp.targetModel, 'jev-1.16.0');
    assert.equal(throttledCmp.totalInputTokens, 110);
    assert.equal(throttledCmp.flipped, false);

    // Text rule via authorized Discord messageUrl (and reject cross-guild messageUrl!)
    const textRule = rule(refInGroup, {
        type: 'text',
        referenceId: null,
        threshold: 0.7,
        action: 'review',
        text: { ...TEXT_STARTERS[0]!.definition, configured: true },
    });
    await f.store.put('rules', textRule, 0);
    const msgId = '100000000000000999';
    f.discord.messages.set(msgId, {
        guildId: G,
        channelId: CHANNEL,
        messageId: msgId,
        userId: ADMIN,
        bot: false,
        webhook: false,
        content: 'Authorized Discord message text for A/B comparison',
        attachments: [],
    });
    const linkCmp = await f.request(
        `/api/g/${G}/rules/${textRule.id}/compare-model`,
        'POST',
        { targetModel: 'jev-1.16.0', messageUrl: `https://discord.com/channels/${G}/${CHANNEL}/${msgId}` },
        adminToken,
    );
    assert.equal(linkCmp.status, 200);
    assert.equal(linkCmp.data.flipped, true);
    assert.equal(linkCmp.data.totalInputTokens, 160);

    const wrongGuildLink = await f.request(
        `/api/g/${G}/rules/${textRule.id}/compare-model`,
        'POST',
        { targetModel: 'jev-1.16.0', messageUrl: `https://discord.com/channels/${G2}/${CHANNEL}/${msgId}` },
        adminToken,
    );
    assert.equal(wrongGuildLink.status, 403);
    assert.equal(wrongGuildLink.data.error, 'message_wrong_guild');
});

test('#105 compare-model enforces validation, MAX_TEST_IMAGES, AbortSignal disconnect, and deadline caps', async t => {
    let fetchCalls = 0;
    const abortController = new AbortController();
    const customHttp = (async (_url: unknown, init?: RequestInit) => {
        fetchCalls++;
        const decoded = await decodeJevRequest(init);
        // Abort after first model completes to verify target model is NOT invoked!
        if (fetchCalls === 1) {
            abortController.abort(new AppError('client_disconnected', 499));
        }
        return Response.json({
            model: decoded.request.model,
            answers: { match: { type: 'noul', noul: 0.8 } },
            usage: { input_tokens: 50, output_tokens: 0 },
        });
    }) as typeof fetch;

    const f = await setupHttp(t, customHttp);
    const adminToken = await f.login('admin-code');
    const imgRule = rule(f.ref, { threshold: 0.7, action: 'warn' });
    await f.store.put('rules', imgRule, 0);

    // Validation failures
    assert.equal(
        (await f.request(`/api/g/${G}/rules/${imgRule.id}/compare-model`, 'POST', { targetModel: 'jev-latest', base64: ALT_PNG.toString('base64') }, adminToken)).data.error,
        'pin_versioned_jev_model',
    );
    assert.equal(
        (await f.request(`/api/g/${G}/rules/${imgRule.id}/compare-model`, 'POST', { targetModel: 'jev-1.99.0', base64: ALT_PNG.toString('base64') }, adminToken)).data.error,
        'unsupported_jev_model',
    );
    assert.equal(
        (await f.request(`/api/g/${G}/rules/${imgRule.id}/compare-model`, 'POST', { targetModel: 'jev-1.16.0', base64: ALT_PNG.toString('base64'), recordCalibration: true }, adminToken)).data.error,
        'expected_label_required_for_calibration',
    );
    assert.equal(
        (await f.request(`/api/g/${G}/rules/${imgRule.id}/compare-model`, 'POST', { targetModel: 'jev-1.16.0', imageIds: Array.from({ length: MAX_TEST_IMAGES + 1 }, () => randomUUID()) }, adminToken)).data.error,
        'invalid_image_ids',
    );
    assert.equal(
        (await f.request(`/api/g/${G}/rules/${imgRule.id}/calibrations?targetModel=jev-latest`, 'GET', undefined, adminToken)).status,
        400,
    );
    assert.equal(
        (await f.request(`/api/g/${G}/rules/${imgRule.id}/calibrations?badParam=1`, 'GET', undefined, adminToken)).status,
        400,
    );

    // Library image batch comparison (requires images.view and normalized hashVersion)
    const altNormalized = await normalize(ALT_PNG);
    const libImg: ReferenceImage = {
        ...baseRecord(G, randomUUID()),
        name: 'alt.png',
        groupId: null,
        enabled: false,
        objectKey: await f.objects.put(G, altNormalized),
        sha256: altNormalized.sha256,
        hashVersion: NORMALIZATION_HASH_VERSION,
        bytes: altNormalized.bytes.length,
        width: altNormalized.width,
        height: altNormalized.height,
        createdBy: ADMIN,
    };
    await f.store.put('images', libImg, 0);

    // AbortSignal stops between currentModel and targetModel
    fetchCalls = 0;
    await assert.rejects(
        f.services.compareRuleModel(G, ADMIN, imgRule.id, {
            targetModel: 'jev-1.14.0',
            sample: { kind: 'image', image: altNormalized },
            signal: abortController.signal,
        }),
        (e: unknown) => e instanceof AppError && e.code === 'client_disconnected' && e.status === 499,
    );
    assert.equal(fetchCalls, 1, 'AbortSignal must stop before invoking target model');

    // Expired deadline stops before any provider call
    const beforeExpired = fetchCalls;
    await assert.rejects(
        f.services.compareRuleModel(G, ADMIN, imgRule.id, {
            targetModel: 'jev-1.14.0',
            sample: { kind: 'image', image: altNormalized },
            deadline: Date.now() - 10,
        }),
        (e: unknown) => e instanceof AppError && e.code === 'evaluation_deadline_exceeded' && e.status === 503,
    );
    assert.equal(fetchCalls, beforeExpired);
});

// Minimal self-contained DOM harness for Activity Compare model modal tests.
class MockNode {
    parentNode: MockElement | null = null;
    childNodes: MockNode[] = [];
    get isConnected(): boolean {
        let cur: MockNode | null = this;
        while (cur) {
            if (cur === activeMockDoc?.body) return true;
            cur = cur.parentNode;
        }
        return false;
    }
    remove(): void {
        if (!this.parentNode) return;
        const idx = this.parentNode.childNodes.indexOf(this);
        if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
        this.parentNode = null;
    }
    get textContent(): string {
        return '';
    }
}

class MockText extends MockNode {
    constructor(public data: string) {
        super();
    }
    override get textContent(): string {
        return this.data;
    }
}

class MockEvent {
    defaultPrevented = false;
    constructor(public type: string) {}
    preventDefault(): void {
        this.defaultPrevented = true;
    }
}

class MockElement extends MockNode {
    readonly tagName: string;
    id = '';
    className = '';
    private _value = '';
    checked = false;
    disabled = false;
    multiple = false;
    selected = false;
    type = '';
    name = '';
    placeholder = '';
    min = '';
    max = '';
    step = '';
    accept = '';
    autocomplete = '';
    required = false;
    hidden = false;
    open = false;
    files: File[] | null = null;
    dataset: Record<string, string> = {};
    onchange: ((e: MockEvent) => void) | null = null;
    oninput: ((e: MockEvent) => void) | null = null;
    private attrs = new Map<string, string>();
    private listeners = new Map<string, ((e: MockEvent) => void)[]>();

    constructor(tag: string) {
        super();
        this.tagName = tag.toUpperCase();
    }
    get value(): string {
        if (this.tagName === 'SELECT') {
            const opts = this.querySelectorAll('option');
            if (this._value && opts.some(o => o.value === this._value)) return this._value;
            return opts.find(o => o.selected)?.value ?? opts[0]?.value ?? this._value;
        }
        return this._value;
    }
    set value(v: string) {
        this._value = String(v);
        if (this.tagName === 'SELECT') {
            for (const o of this.querySelectorAll('option')) o.selected = o.value === this._value;
        }
    }
    get options(): MockElement[] {
        return this.querySelectorAll('option');
    }
    get selectedOptions(): MockElement[] {
        return this.options.filter(o => o.selected);
    }
    override get textContent(): string {
        return this.childNodes.map(c => c.textContent).join('');
    }
    set textContent(v: string) {
        this.replaceChildren(new MockText(v));
    }
    contains(target: MockNode | null): boolean {
        let cur = target;
        while (cur) {
            if (cur === this) return true;
            cur = cur.parentNode;
        }
        return false;
    }
    setAttribute(k: string, v: string): void {
        if (k === 'class') this.className = v;
        else if (k === 'id') this.id = v;
        else this.attrs.set(k, v);
    }
    getAttribute(k: string): string | null {
        if (k === 'class') return this.className || null;
        if (k === 'id') return this.id || null;
        return this.attrs.get(k) ?? null;
    }
    removeAttribute(k: string): void {
        this.attrs.delete(k);
    }
    append(...nodes: (MockNode | string)[]): void {
        for (const item of nodes) {
            const node = typeof item === 'string' ? new MockText(item) : item;
            node.remove();
            node.parentNode = this;
            this.childNodes.push(node);
        }
    }
    prepend(...nodes: (MockNode | string)[]): void {
        const list = nodes.map(item => (typeof item === 'string' ? new MockText(item) : item));
        for (const node of list) {
            node.remove();
            node.parentNode = this;
        }
        this.childNodes.unshift(...list);
    }
    replaceChildren(...nodes: (MockNode | string)[]): void {
        for (const c of [...this.childNodes]) c.parentNode = null;
        this.childNodes.length = 0;
        this.append(...nodes);
    }
    addEventListener(type: string, fn: (e: MockEvent) => void): void {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
    }
    dispatchEvent(e: MockEvent): boolean {
        if (e.type === 'change' && this.onchange) this.onchange(e);
        if (e.type === 'input' && this.oninput) this.oninput(e);
        for (const fn of [...(this.listeners.get(e.type) ?? [])]) fn(e);
        return !e.defaultPrevented;
    }
    click(): void {
        this.dispatchEvent(new MockEvent('click'));
    }
    showModal(): void {
        this.open = true;
        this.attrs.set('open', '');
    }
    close(): void {
        if (!this.open) return;
        this.open = false;
        this.attrs.delete('open');
        this.dispatchEvent(new MockEvent('close'));
    }
    matchesSelector(sel: string): boolean {
        if (sel === 'dialog[open]') return this.tagName === 'DIALOG' && this.open;
        if (sel.startsWith('.')) return this.className.split(/\s+/).includes(sel.slice(1));
        return this.tagName === sel.toUpperCase();
    }
    querySelector(sel: string): MockElement | null {
        return this.querySelectorAll(sel)[0] ?? null;
    }
    querySelectorAll(sel: string): MockElement[] {
        const out: MockElement[] = [];
        const walk = (el: MockElement) => {
            for (const c of el.childNodes) {
                if (c instanceof MockElement) {
                    if (c.matchesSelector(sel)) out.push(c);
                    walk(c);
                }
            }
        };
        walk(this);
        return out;
    }
}

let activeMockDoc: { body: MockElement } | null = null;

async function flushMicrotasks(rounds = 15): Promise<void> {
    for (let i = 0; i < rounds; i++) {
        await new Promise(r => setImmediate(r));
    }
}

test('Activity rules.ts Compare model workflow defaults to jev-1.16.0, submits via <form>, records pre-calibration, enforces aria-busy safety, and has zero innerHTML sinks', async t => {
    const src = await readFile(resolve(process.cwd(), 'activity/src/pages/rules.ts'), 'utf8');
    assert.doesNotMatch(src, /\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/);

    assert.equal(defaultComparisonTargetModel('jev-1.14.0'), 'jev-1.16.0');
    assert.equal(defaultComparisonTargetModel('jev-1.13.0'), 'jev-1.16.0');
    assert.equal(defaultComparisonTargetModel('jev-1.16.0'), 'jev-1.14.0');
    assert.equal(defaultComparisonTargetModel(null), 'jev-1.16.0');

    const prevDocument = globalThis.document;
    const prevNode = globalThis.Node;
    const prevFetch = globalThis.fetch;
    const prevFileReader = globalThis.FileReader;

    const body = new MockElement('body');
    const doc = {
        body,
        activeElement: null,
        createElement: (tag: string) => new MockElement(tag),
        createTextNode: (text: string) => new MockText(text),
        querySelector: (sel: string) => body.querySelector(sel),
        querySelectorAll: (sel: string) => body.querySelectorAll(sel),
    };
    activeMockDoc = doc;
    (globalThis as any).document = doc;
    (globalThis as any).Node = MockNode;
    (globalThis as any).FileReader = class {
        result: string | null = null;
        onload: (() => void) | null = null;
        onerror: ((e: unknown) => void) | null = null;
        readAsDataURL(file: Blob) {
            file.arrayBuffer().then(buf => {
                this.result = `data:${file.type || 'image/png'};base64,${Buffer.from(buf).toString('base64')}`;
                this.onload?.();
            }).catch(e => this.onerror?.(e));
        }
    };

    const buttonErrors: unknown[] = [];
    setButtonErrorHandler(e => buttonErrors.push(e));

    const ruleId = '00000000-0000-4000-8000-000000000051';
    const textRuleId = '00000000-0000-4000-8000-000000000052';
    const imageRule: RuleView = {
        id: ruleId,
        guildId: G,
        revision: 1,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        name: 'Scam Banner Match',
        type: 'individual',
        referenceId: '00000000-0000-4000-8000-000000000099',
        groupId: null,
        mode: 'exact',
        threshold: 0.7,
        action: 'warn',
        timeoutSeconds: 600,
        deleteMessage: false,
        priority: 0,
        enabled: true,
        automatic: false,
        secondVerification: false,
        reason: 'Policy',
        approval: null,
        approvalCurrent: false,
    };
    const textRule: RuleView = {
        ...imageRule,
        id: textRuleId,
        name: 'Crypto Scam Text',
        type: 'text',
        referenceId: null,
        text: { ...TEXT_STARTERS[0]!.definition, configured: true },
    };

    const requests: { url: string; method: string; body?: any }[] = [];
    const targetTrials: Calibration[] = [];
    (globalThis as any).fetch = async (urlInput: string | URL, init?: RequestInit) => {
        const url = String(urlInput);
        const method = init?.method ?? 'GET';
        const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined;
        requests.push({ url, method, body: parsedBody });
        if (url.endsWith('/rules')) {
            return Response.json([imageRule, textRule]);
        }
        if (url.endsWith('/images')) {
            return Response.json([]);
        }
        if (url.includes(`/rules/${ruleId}/calibrations`)) {
            return Response.json(targetTrials);
        }
        if (url.includes(`/rules/${textRuleId}/calibrations`)) {
            return Response.json([]);
        }
        if (url.endsWith(`/rules/${ruleId}/compare-model`) && method === 'POST') {
            if (parsedBody.recordCalibration) {
                targetTrials.push({
                    id: randomUUID(),
                    guildId: G,
                    revision: 1,
                    createdAt: '2026-12-16T12:00:00.000Z',
                    updatedAt: '2026-12-16T12:00:00.000Z',
                    ruleId,
                    fingerprint: 'fp-target-116',
                    model: parsedBody.targetModel,
                    expected: parsedBody.expected,
                    predicted: true,
                    probability: 0.93,
                    provenance: 'jev',
                    sampleSha256: 'abcdef1234567890',
                    actor: ADMIN,
                });
            }
            return Response.json({
                ruleId,
                ruleType: 'individual',
                currentModel: 'jev-1.14.0',
                targetModel: parsedBody.targetModel,
                current: {
                    model: 'jev-1.14.0',
                    probability: 0.48,
                    predicted: false,
                    inputTokens: 110,
                    policyOutcome: { action: 'none', reason: 'not_detected', wouldExecute: false },
                },
                target: {
                    model: parsedBody.targetModel,
                    probability: 0.93,
                    predicted: true,
                    inputTokens: 140,
                    policyOutcome: { action: 'warn', reason: 'calibration_approval_required', wouldExecute: false },
                },
                flipped: true,
                probabilityDelta: 0.45,
                totalInputTokens: 250,
                targetFingerprint: 'fp-target-116',
                calibrationRecorded: Boolean(parsedBody.recordCalibration),
                targetCalibration: {
                    positives: 1,
                    negatives: 0,
                    requiredPositives: 1,
                    requiredNegatives: 1,
                    truePositives: 1,
                    falsePositives: 0,
                    conflictingLabels: false,
                    exactHashFalsePositive: false,
                    ready: false,
                },
                sampleSha256: 'abcdef1234567890',
                executed: false,
            });
        }
        if (url.endsWith(`/rules/${textRuleId}/compare-model`) && method === 'POST') {
            return Response.json({
                ruleId: textRuleId,
                ruleType: 'text',
                currentModel: 'jev-1.14.0',
                targetModel: parsedBody.targetModel,
                current: {
                    model: 'jev-1.14.0',
                    probability: 0.91,
                    predicted: true,
                    inputTokens: 85,
                    policyOutcome: { action: 'review', reason: 'detected', wouldExecute: false },
                },
                target: {
                    model: parsedBody.targetModel,
                    probability: 0.94,
                    predicted: true,
                    inputTokens: 95,
                    policyOutcome: { action: 'review', reason: 'detected', wouldExecute: false },
                },
                flipped: false,
                probabilityDelta: 0.03,
                totalInputTokens: 180,
                targetFingerprint: 'fp-text-116',
                calibrationRecorded: false,
                sampleSha256: '1122334455667788',
                executed: false,
            });
        }
        return Response.json({});
    };

    t.after(() => {
        activeMockDoc = null;
        (globalThis as any).document = prevDocument;
        (globalThis as any).Node = prevNode;
        (globalThis as any).fetch = prevFetch;
        (globalThis as any).FileReader = prevFileReader;
        setButtonErrorHandler(fail);
        resetAppState(state);
    });

    resetAppState(state);
    state.guild = G;
    state.session = 'test-session';
    state.status = new MockElement('div') as any;
    body.append(state.status as any);
    state.settings = { value: { ...DEFAULT_SETTINGS, model: 'jev-1.14.0' }, revision: 1 };
    state.authority = {
        guildId: G,
        userId: ADMIN,
        owner: true,
        administrator: true,
        roles: [],
        capabilities: [...CAPABILITIES],
    } as Authority;

    const root = new MockElement('div');
    body.append(root);
    await rulesPage(root as any, async () => {});

    const compareButtons = root.querySelectorAll('button').filter(b => b.textContent === 'Compare model');
    assert.equal(compareButtons.length, 2, 'Admin sees Compare model on both image and text rules');

    // Open Compare model modal for image rule
    compareButtons[0]!.click();
    await flushMicrotasks();

    const dialog = doc.querySelector('dialog[open]')!;
    assert.ok(dialog);
    const targetSel = dialog.querySelectorAll('select').find(s => s.name === 'targetModel')!;
    assert.equal(targetSel.value, 'jev-1.16.0');
    assert.ok(requests.some(r => r.url.includes(`/rules/${ruleId}/calibrations?targetModel=jev-1.16.0`)));

    const fileInput = dialog.querySelectorAll('input').find(i => i.type === 'file')!;
    fileInput.files = [new File([new Uint8Array(ALT_PNG)], 'sample.png', { type: 'image/png' })];
    const expectedSel = dialog.querySelectorAll('select').find(s => s.name === 'expected')!;
    expectedSel.value = 'positive';
    expectedSel.dispatchEvent(new MockEvent('change'));
    const recordCheckbox = dialog.querySelectorAll('input').find(i => i.name === 'recordCalibration')!;
    assert.equal(recordCheckbox.disabled, false);
    recordCheckbox.checked = true;

    const form = dialog.querySelector('form')!;
    // Re-entrancy guard test: submitting while submit button is aria-busy does nothing
    const submitBtn = dialog.querySelectorAll('button').find(b => b.textContent === 'Compare models')!;
    submitBtn.setAttribute('aria-busy', 'true');
    form.dispatchEvent(new MockEvent('submit'));
    await flushMicrotasks(5);
    assert.equal(requests.filter(r => r.url.endsWith('/compare-model')).length, 0);
    submitBtn.removeAttribute('aria-busy');

    // Real <form> submission
    form.dispatchEvent(new MockEvent('submit'));
    await flushMicrotasks();

    assert.equal(buttonErrors.length, 0);
    const cmpPost = requests.find(r => r.url.endsWith(`/rules/${ruleId}/compare-model`) && r.method === 'POST')!;
    assert.ok(cmpPost);
    assert.equal(cmpPost.body.targetModel, 'jev-1.16.0');
    assert.equal(cmpPost.body.expected, true);
    assert.equal(cmpPost.body.recordCalibration, true);
    assert.match(dialog.textContent, /DECISION CHANGED/);
    assert.match(dialog.textContent, /PRE-CALIBRATION RECORDED/);
    assert.match(dialog.textContent, /\+0\.4500/);
    assert.match(dialog.textContent, /Total input tokens: 250/);
    assert.match(dialog.textContent, /CURRENT/);
    dialog.close();

    // Open Compare model modal for text rule -> submit -> MATCHES CURRENT & textarea cleared
    compareButtons[1]!.click();
    await flushMicrotasks();
    const textDialog = doc.querySelector('dialog[open]')!;
    const textarea = textDialog.querySelector('textarea')!;
    textarea.value = 'Claim free prize send seed phrase';
    textDialog.querySelector('form')!.dispatchEvent(new MockEvent('submit'));
    await flushMicrotasks();
    assert.equal(buttonErrors.length, 0);
    assert.equal(textarea.value, '', 'Transient submitted text must be cleared from DOM');
    assert.match(textDialog.textContent, /MATCHES CURRENT/);
    assert.match(textDialog.textContent, /Total input tokens: 180/);
    textDialog.close();

    // Non-manager moderator with matching.test sees Compare model ONLY on image rule, NOT text rule
    state.authority = {
        guildId: G,
        userId: MOD,
        owner: false,
        administrator: false,
        roles: [ROLE],
        capabilities: ['rules.view', 'matching.test'],
    } as Authority;
    const modRoot = new MockElement('div');
    body.append(modRoot);
    await rulesPage(modRoot as any, async () => {});
    const modCompareButtons = modRoot.querySelectorAll('button').filter(b => b.textContent === 'Compare model');
    assert.equal(modCompareButtons.length, 1, 'Non-manager moderator must not see Compare model on text rules');
});
