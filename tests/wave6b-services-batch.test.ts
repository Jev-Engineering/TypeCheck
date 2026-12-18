import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import {
    AppError,
    baseRecord,
    type Evaluation,
    type Group,
    type ImageMessage,
    type ModerationEvent,
    type ReferenceImage,
    type Rule,
} from '../shared/domain.js';
import { CONTENT_PRESETS, type ContentDefinition } from '../shared/content.js';
import { TEXT_STARTERS } from '../shared/text-starters.js';
import { analyticsQuery, type Attempt } from '../shared/analytics.js';
import { JevClient, JEV_OPENROUTER_ENDPOINT, JEV_US_ENDPOINT } from '../server/jev.js';
import { Services, EvaluationFailure } from '../server/services.js';
import { Historical } from '../server/historical.js';
import { NORMALIZATION_HASH_VERSION, normalize } from '../server/images.js';
import { fingerprint, resolvePolicy } from '../server/policy.js';
import { Worker } from '../server/worker.js';
import { Deferred } from '../server/throttle.js';
import {
    ADMIN,
    API_KEY,
    BOT,
    CHANNEL,
    G,
    G2,
    PNG,
    decodeJevRequest,
    fixture,
    message,
    rule,
    type DecodedJevRequest,
} from './helpers.js';

async function solidPng(r: number, g: number, b: number, width = 8, height = 8): Promise<Buffer> {
    return sharp({
        create: {
            width,
            height,
            channels: 3,
            background: { r, g, b },
        },
    }).png().toBuffer();
}

async function addRef(
    f: Awaited<ReturnType<typeof fixture>>,
    rgb: [number, number, number],
    opts: { groupId?: string | null; hashVersion?: string; guildId?: string; name?: string } = {},
): Promise<ReferenceImage> {
    const guildId = opts.guildId ?? G;
    const png = await solidPng(rgb[0], rgb[1], rgb[2]);
    const norm = await normalize(png);
    const ref: ReferenceImage = {
        ...baseRecord(guildId, randomUUID()),
        name: opts.name ?? `ref-${rgb.join('-')}`,
        groupId: opts.groupId ?? null,
        enabled: true,
        objectKey: await f.objects.put(guildId, norm),
        sha256: norm.sha256,
        ...(opts.hashVersion ? { hashVersion: opts.hashVersion } : {}),
        bytes: norm.bytes.length,
        width: norm.width,
        height: norm.height,
        createdBy: ADMIN,
    };
    await f.store.put('images', ref, 0);
    return ref;
}

function makeConfiguredTextDef(idx: number, overrides: Partial<NonNullable<Rule['text']>> = {}) {
    const base = structuredClone(TEXT_STARTERS[idx % TEXT_STARTERS.length]!.definition);
    return {
        ...base,
        configured: true,
        question: `Policy #${idx}: ${base.question.replace(/^\s*REPLACE\b[^.]*\.?\s*/i, '') || 'Does this violate policy?'}`,
        positive: `Policy #${idx} positive: ${base.positive.replace(/^\s*REPLACE\b[^.]*\.?\s*/i, '') || 'Explicit violation.'}`,
        negative: `Policy #${idx} negative: ${base.negative.replace(/^\s*REPLACE\b[^.]*\.?\s*/i, '') || 'Benign discussion.'}`,
        exceptions: `Policy #${idx} exceptions: ${base.exceptions.replace(/^\s*REPLACE\b[^.]*\.?\s*/i, '') || 'Warnings and reporting.'}`,
        contextRequirements: `Policy #${idx} context: ${base.contextRequirements.replace(/^\s*REPLACE\b[^.]*\.?\s*/i, '') || 'Clear speaker intent.'}`,
        ...overrides,
    };
}

function makeContentDef(idx: number, overrides: Partial<ContentDefinition> = {}): ContentDefinition {
    const base = structuredClone(CONTENT_PRESETS[idx % CONTENT_PRESETS.length]!.definition);
    return {
        ...base,
        question: `Content #${idx}: ${base.question}`,
        supporting: base.supporting.slice(0, 2),
        ...overrides,
    };
}

function answerChoice(criteria: Record<string, unknown>, choice: string) {
    const keys = Object.keys(criteria);
    const resolved = keys.includes(choice) ? choice : keys[0]!;
    return {
        type: 'choice',
        choice: resolved,
        confidence: 1,
        probabilities: Object.fromEntries(keys.map(k => [k, k === resolved ? 1 : 0])),
    };
}

function isVerificationRequest(req: any): boolean {
    return Object.values(req.questions ?? {}).some((q: any) =>
        typeof q?.instructions === 'string'
            ? q.instructions.includes('Recheck conservatively')
            : String(q?.instructions?.trustedPolicy?.verification ?? '').startsWith('Reassess'),
    );
}

async function tickScan(services: Services, store: Awaited<ReturnType<typeof fixture>>['store'], image: Awaited<ReturnType<typeof normalize>>) {
    for (const row of store.durable.rows.values()) {
        if (row.kind === 'scan' && ['running', 'throttled'].includes(row.data.status)) {
            row.due = 0;
            row.data.nextAttempt = 0;
        }
    }
    return new Historical(services, async () => image).step();
}

async function drainScan(services: Services, store: Awaited<ReturnType<typeof fixture>>['store'], image: Awaited<ReturnType<typeof normalize>>, max = 100) {
    let steps = 0;
    for (let i = 0; i < max; i++) {
        if (!await tickScan(services, store, image)) break;
        steps++;
    }
    return steps;
}

test('JevClient.analyzeTextBatch and analyzeBatch route cleanly across TypeSafe US and OpenRouter with fail-closed parsing', async () => {
    const seen: Array<{ url: string; headers: Record<string, string>; decoded: DecodedJevRequest }> = [];
    const http = (async (url: unknown, init?: RequestInit) => {
        const decoded = await decodeJevRequest(init);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        seen.push({ url: String(url), headers, decoded });
        const req = decoded.request;
        const answers: Record<string, unknown> = {};
        for (const [qKey, q] of Object.entries(req.questions) as [string, any][]) {
            const sep = qKey.indexOf('__');
            const slot = sep >= 0 ? qKey.slice(sep + 2) : qKey;
            const prefix = sep >= 0 ? qKey.slice(0, sep) : '';
            if (q.type === 'noul') {
                answers[qKey] = { type: 'noul', noul: prefix === 'r1' ? 0.25 : 0.92 };
            } else {
                answers[qKey] = answerChoice(q.criteria, slot === 'readability' ? 'readable' : 'solicitation');
            }
        }
        return Response.json({
            model: req.model,
            usage: { input_tokens: 180, output_tokens: 0 },
            answers,
        });
    }) as typeof fetch;

    const client = new JevClient(http, async () => { });

    // 1. analyzeTextBatch on TypeSafe US (JSON, no danger-zone header)
    const textItems = [
        { id: 'rule-t0', definition: makeConfiguredTextDef(0) },
        { id: 'rule-t1', definition: makeConfiguredTextDef(1) },
    ];
    const textRes = await client.analyzeTextBatch('Win free nitro at https://scam.example', textItems, {
        key: API_KEY,
        model: 'jev-1.16.0',
        endpoint: JEV_US_ENDPOINT,
        gateway: 'typesafe',
        onAttempt: async () => { },
    });
    assert.equal(textRes.model, 'jev-1.16.0');
    assert.equal(textRes.inputTokens, 180);
    assert.equal(textRes.questionCount, 8);
    assert.equal(textRes.results['rule-t0']!.probability, 0.92);
    assert.equal(textRes.results['rule-t1']!.probability, 0.25);
    assert.equal(textRes.results['rule-t0']!.inputTokens, 0);
    assert.equal(seen[0]!.url, JEV_US_ENDPOINT);
    assert.equal(seen[0]!.headers['TypeSafe-Danger-Zone-Images'], undefined);
    assert.equal(seen[0]!.decoded.request.state.message, 'Win free nitro at https://scam.example');

    // 2. analyzeTextBatch on OpenRouter (model mapping + response normalization)
    const orTextRes = await client.analyzeTextBatch('Test OpenRouter text batch', textItems, {
        key: API_KEY,
        model: 'jev-1.16.0',
        endpoint: JEV_OPENROUTER_ENDPOINT,
        gateway: 'openrouter',
        onAttempt: async () => { },
    });
    assert.equal(orTextRes.model, 'jev-1.16.0');
    assert.equal(seen[1]!.url, JEV_OPENROUTER_ENDPOINT);
    assert.equal(seen[1]!.decoded.request.model, 'typesafe/jev-1.16');

    // 3. analyzeBatch on TypeSafe US (multipart + danger-zone header + single submitted.jpg part)
    const img = await normalize(PNG);
    const contentItems = [
        { id: 'rule-c0', definition: makeContentDef(0, { contextSource: 'image_only' }) },
        { id: 'rule-c1', definition: makeContentDef(1, { contextSource: 'image_only' }) },
    ];
    const contentRes = await client.analyzeBatch(img.bytes, contentItems, undefined, {
        key: API_KEY,
        model: 'jev-1.16.0',
        endpoint: JEV_US_ENDPOINT,
        gateway: 'typesafe',
        onAttempt: async () => { },
    });
    assert.equal(contentRes.model, 'jev-1.16.0');
    assert.equal(contentRes.inputTokens, 180);
    assert.equal(contentRes.results['rule-c0']!.probability, 0.92);
    assert.equal(contentRes.results['rule-c1']!.probability, 0.25);
    assert.equal(seen[2]!.headers['TypeSafe-Danger-Zone-Images'], 'true');
    assert.equal(seen[2]!.decoded.parts.has('submitted'), true);
    assert.equal(Object.keys(seen[2]!.decoded.request.assets).length, 1);
    assert.equal(seen[2]!.decoded.request.state.authorSuppliedContext, null);

    // 4. analyzeBatch on OpenRouter (base64 JSON, no danger-zone header)
    const orContentRes = await client.analyzeBatch(img.bytes, contentItems, undefined, {
        key: API_KEY,
        model: 'jev-1.16.0',
        endpoint: JEV_OPENROUTER_ENDPOINT,
        gateway: 'openrouter',
        onAttempt: async () => { },
    });
    assert.equal(orContentRes.model, 'jev-1.16.0');
    assert.equal(seen[3]!.headers['TypeSafe-Danger-Zone-Images'], undefined);
    assert.equal(seen[3]!.decoded.request.model, 'typesafe/jev-1.16');
    const [asset] = Object.values(seen[3]!.decoded.request.assets) as any[];
    assert.ok(String(asset.url).startsWith('data:image/jpeg;base64,'));

    // 5. Fail-closed on invalid key and mixed contextSource
    await assert.rejects(
        client.analyzeTextBatch('hi', textItems, { key: 'short', model: 'jev-1.16.0', onAttempt: async () => { } }),
        /invalid_api_key/,
    );
    await assert.rejects(
        client.analyzeBatch(
            img.bytes,
            [
                { id: 'a', definition: makeContentDef(0, { contextSource: 'image_only' }) },
                { id: 'b', definition: makeContentDef(1, { contextSource: 'posting_message' }) },
            ],
            'caption',
            { key: API_KEY, model: 'jev-1.16.0', onAttempt: async () => { } },
        ),
        /mixed_content_context_sources/,
    );
});

test('#106 Services.evaluateText batches 8 active text rules into 1 Pass-1 call, selectively verifies only eligible subset, and records single-state analytics', async t => {
    const f = await fixture(t);
    const seen: DecodedJevRequest[] = [];
    const jev = new JevClient((async (_url, init) => {
        const decoded = await decodeJevRequest(init);
        seen.push(decoded);
        const req = decoded.request;
        const pass2 = isVerificationRequest(req);
        const answers: Record<string, unknown> = {};
        for (const [qKey, q] of Object.entries(req.questions) as [string, any][]) {
            const sep = qKey.indexOf('__');
            const slot = sep >= 0 ? qKey.slice(sep + 2) : qKey;
            const questionText = String(q.instructions?.trustedPolicy?.question ?? '');
            const policyMatch = /Policy #(\d+)/.exec(questionText);
            const idx = policyMatch ? Number(policyMatch[1]) : 0;
            if (q.type === 'noul') {
                if (slot === 'sufficient') {
                    answers[qKey] = { type: 'noul', noul: 0.99 };
                } else if (slot === 'promotion') {
                    // Rule 5 blocked by promotion gate
                    answers[qKey] = { type: 'noul', noul: idx === 5 ? 0.1 : 0.98 };
                } else {
                    // Pass 1: rules 0,1,2,3,5 high; rules 4,6,7 low
                    // Pass 2: rule 0 stays high (verified), rule 1 drops low (verification_conflict!)
                    const p = pass2
                        ? (idx === 1 ? 0.15 : 0.97)
                        : ([0, 1, 2, 3, 5].includes(idx) ? 0.96 : 0.12);
                    answers[qKey] = { type: 'noul', noul: p };
                }
            } else {
                answers[qKey] = answerChoice(q.criteria, 'solicitation');
            }
        }
        return Response.json({
            model: req.model,
            usage: { input_tokens: pass2 ? 90 : 210, output_tokens: 0 },
            answers,
        });
    }) as typeof fetch, async () => { });

    const services = new Services(f.store, f.objects, f.vault, jev, f.discord);
    const st = await f.store.getSettings(G);
    const settings = { ...st.value, textModerationEnabled: true, enforcement: true, highImpactEnabled: true, model: 'jev-1.16.0' };
    await f.store.putSettings(G, settings, st.revision);

    // 8 active text rules:
    // 0: eligible in Pass 1 + secondVerification=true -> verified in Pass 2
    // 1: eligible in Pass 1 + action='ban' (severe -> requires verification even with secondVerification=false!) -> verification_conflict in Pass 2
    // 2: eligible in Pass 1 + warn + secondVerification=false -> NO Pass 2
    // 3: eligible in Pass 1 + warn + secondVerification=false -> NO Pass 2
    // 4: NOT eligible in Pass 1 (low prob) + secondVerification=true -> NO Pass 2
    // 5: NOT eligible in Pass 1 (low promotion) + secondVerification=true -> NO Pass 2
    // 6: NOT eligible in Pass 1 + warn -> NO Pass 2
    // 7: NOT eligible in Pass 1 + ban -> NO Pass 2
    const textRules: Rule[] = Array.from({ length: 8 }, (_, i) => rule(f.ref, {
        name: `Text rule ${i}`,
        type: 'text',
        referenceId: null,
        threshold: 0.8,
        action: i === 1 || i === 7 ? 'ban' : 'warn',
        secondVerification: [0, 4, 5].includes(i),
        priority: 10 - i,
        text: makeConfiguredTextDef(i, { requirePromotion: true }),
    }));

    const secretText = 'Send 500 USDC now to claim guaranteed doubling promo-secret-999';
    const res = await services.evaluateText(G, secretText, textRules, [], settings);

    // Exactly 2 HTTP calls total: 1 batched Pass 1 (8 rules, 32 questions) + 1 selective batched Pass 2 (ONLY rules 0 & 1, 8 questions)!
    assert.equal(seen.length, 2);
    assert.equal(Object.keys(seen[0]!.request.questions).length, 32);
    assert.equal(seen[0]!.request.state.message, secretText);
    assert.equal(Object.keys(seen[1]!.request.questions).length, 8);
    assert.equal(isVerificationRequest(seen[1]!.request), true);

    // Single authoritative inputTokens per HTTP call (210 + 90 = 300, NEVER 8*210 + 2*90!)
    assert.equal(res.inputTokens, 300);
    assert.equal(res.matches.length, 8);

    // Zero raw user text retained in matches
    assert.ok(!JSON.stringify(res).includes(secretText));

    // Per-rule verification & eligibility accuracy
    assert.equal(res.matches[0]!.ruleId, textRules[0]!.id);
    assert.equal(res.matches[0]!.verified, true);
    assert.equal(res.matches[0]!.text!.eligible, true);
    assert.equal(res.matches[0]!.text!.verification!.probability, 0.97);

    assert.equal(res.matches[1]!.ruleId, textRules[1]!.id);
    assert.equal(res.matches[1]!.verified, false);
    assert.equal(res.matches[1]!.text!.eligible, false);
    assert.equal(res.matches[1]!.text!.status, 'insufficient_evidence');
    assert.deepEqual(res.matches[1]!.text!.blockedReasons, ['verification_conflict']);

    assert.equal(res.matches[2]!.text!.eligible, true);
    assert.equal(res.matches[2]!.text!.verification, undefined);
    assert.equal(res.matches[4]!.text!.eligible, false);
    assert.equal(res.matches[4]!.text!.verification, undefined);
    assert.equal(res.matches[5]!.text!.eligible, false);
    assert.deepEqual(res.matches[5]!.text!.blockedReasons, ['promotion_not_established']);
    assert.equal(res.matches[5]!.text!.verification, undefined);

    // Analytics ledger & batch efficiency verification
    const attemptsPage = await f.store.analytics.attempts(G, analyticsQuery(new URLSearchParams('limit=20')));
    assert.equal(attemptsPage.items.length, 2);
    const pass1Attempt = attemptsPage.items.find(a => !a.verification)!;
    const pass2Attempt = attemptsPage.items.find(a => a.verification)!;
    assert.equal(pass1Attempt.analysisKind, 'text');
    assert.equal(pass1Attempt.batchSize, 8);
    assert.equal(pass1Attempt.questionCount, 32);
    assert.equal(pass1Attempt.inputTokens, 210);
    assert.deepEqual(pass1Attempt.ruleIds, textRules.map(r => r.id));

    assert.equal(pass2Attempt.analysisKind, 'text');
    assert.equal(pass2Attempt.batchSize, 2);
    assert.equal(pass2Attempt.questionCount, 8);
    assert.equal(pass2Attempt.inputTokens, 90);
    assert.deepEqual(pass2Attempt.ruleIds, [textRules[0]!.id, textRules[1]!.id]);

    const report = await f.store.analytics.report(G, analyticsQuery(new URLSearchParams()));
    assert.equal(report.totals.attempts, 2);
    assert.equal(report.totals.batchedAttempts, 2);
    assert.equal(report.totals.totalBatchedItems, 10);
    assert.equal(report.totals.estimatedCallsSaved, 8);
    assert.equal(report.totals.averageBatchSize, 5);
    assert.equal(report.totals.inputTokens, '300');
});

test('#106 Services.evaluateText keeps single-rule analyzeText for 1-item Pass 1/Pass 2 and preserves concurrency guards & deadline', async t => {
    const f = await fixture(t);
    const seen: DecodedJevRequest[] = [];
    const resolvers: Array<() => void> = [];
    let blockCalls = false;
    const jev = new JevClient((async (_url, init) => {
        const decoded = await decodeJevRequest(init);
        seen.push(decoded);
        if (blockCalls) {
            await new Promise<void>(r => { resolvers.push(r); });
        }
        const req = decoded.request;
        const answers: Record<string, unknown> = {};
        for (const [qKey, q] of Object.entries(req.questions) as [string, any][]) {
            answers[qKey] = q.type === 'noul' ? { type: 'noul', noul: 0.95 } : answerChoice(q.criteria, 'solicitation');
        }
        return Response.json({ model: req.model, usage: { input_tokens: 75, output_tokens: 0 }, answers });
    }) as typeof fetch, async () => { });

    const services = new Services(f.store, f.objects, f.vault, jev, f.discord);
    const st = await f.store.getSettings(G);
    const settings = { ...st.value, textModerationEnabled: true };
    await f.store.putSettings(G, settings, st.revision);

    const r0 = rule(f.ref, { type: 'text', referenceId: null, threshold: 0.8, action: 'warn', secondVerification: true, text: makeConfiguredTextDef(0) });
    const r1 = rule(f.ref, { type: 'text', referenceId: null, threshold: 0.8, action: 'warn', secondVerification: false, text: makeConfiguredTextDef(1) });

    // 2 rules in Pass 1 (batched), ONLY 1 rule eligible+verified for Pass 2 -> single-rule unprefixed `primary`!
    const res = await services.evaluateText(G, 'Single pass-2 test message', [r0, r1], [], settings);
    assert.equal(seen.length, 2);
    assert.ok('r0__primary' in seen[0]!.request.questions);
    assert.ok('primary' in seen[1]!.request.questions && !('r0__primary' in seen[1]!.request.questions));
    assert.equal(res.matches[0]!.verified, true);
    assert.equal(res.matches[1]!.verified, false);

    // Concurrency guard: 2 in-flight moderation evaluations -> 3rd defers with text_concurrency_limit
    blockCalls = true;
    const p1 = services.evaluateText(G, 'in flight 1', [r1], [], settings);
    const p2 = services.evaluateText(G, 'in flight 2', [r1], [], settings);
    await new Promise(r => setTimeout(r, 10));
    await assert.rejects(
        services.evaluateText(G, 'in flight 3', [r1], [], settings),
        (e: unknown) => e instanceof Deferred && e.code === 'text_concurrency_limit',
    );
    // AbortSignal / deadline failure cleanly releases in-flight counter
    const ac = new AbortController();
    ac.abort(new AppError('client_disconnected', 499));
    blockCalls = false;
    for (const r of resolvers.splice(0)) r();
    await Promise.allSettled([p1, p2]);
    await assert.rejects(
        services.evaluateText(G, 'aborted', [r1], [], settings, 'moderation', false, { signal: ac.signal }),
        (e: unknown) => e instanceof EvaluationFailure && e.cause instanceof AppError && e.cause.code === 'client_disconnected',
    );
    // Counter was decremented cleanly so next call succeeds
    const afterAbort = await services.evaluateText(G, 'recovered', [r1], [], settings);
    assert.equal(afterAbort.matches.length, 1);
});

test('#107 Services.evaluate strictly isolates image_only vs posting_message content batches, runs selective Pass 2, and blocks unconfigured posting_message', async t => {
    const f = await fixture(t);
    const seen: DecodedJevRequest[] = [];
    let failPass2 = false;

    const jev = new JevClient((async (_url, init) => {
        const decoded = await decodeJevRequest(init);
        seen.push(decoded);
        const req = decoded.request;
        const pass2 = isVerificationRequest(req);
        if (pass2 && failPass2) {
            return new Response('{}', { status: 500 });
        }
        const answers: Record<string, unknown> = {};
        for (const [qKey, q] of Object.entries(req.questions) as [string, any][]) {
            const sep = qKey.indexOf('__');
            const slot = sep >= 0 ? qKey.slice(sep + 2) : qKey;
            const predicate = String(q.instructions?.trustedPolicy?.predicate ?? q.instructions?.question ?? '');
            const idxMatch = /Content #(\d+)/.exec(predicate);
            const idx = idxMatch ? Number(idxMatch[1]) : 0;
            if (q.type === 'noul') {
                if (slot === 'promotion') {
                    answers[qKey] = { type: 'noul', noul: 0.96 };
                } else if (slot === 'primary') {
                    // image_only rules: 0 (verified), 1 (verified, conflict on pass2), 2 (no pass2), 3 (low prob, no pass2)
                    // posting_message rules: 4 (verified single pass2), 5 (low prob)
                    const p = pass2
                        ? (idx === 1 ? 0.2 : 0.95)
                        : ([0, 1, 2, 4].includes(idx) ? 0.94 : 0.1);
                    answers[qKey] = { type: 'noul', noul: p };
                } else {
                    answers[qKey] = { type: 'noul', noul: 0.9 };
                }
            } else {
                answers[qKey] = answerChoice(q.criteria, slot === 'readability' ? 'readable' : 'solicitation');
            }
        }
        return Response.json({
            model: req.model,
            usage: { input_tokens: 150, output_tokens: 0 },
            answers,
        });
    }) as typeof fetch, async () => { });

    const services = new Services(f.store, f.objects, f.vault, jev, f.discord);
    const st = await f.store.getSettings(G);
    const settingsOff = { ...st.value, contentMessageContext: false, model: 'jev-1.16.0' };
    await f.store.putSettings(G, settingsOff, st.revision);

    // Interleaved image_only (0,1,2,3) and posting_message (4,5) rules to verify partitioning + order restoration
    const contentRules: Rule[] = [
        rule(f.ref, { name: 'Img 0', type: 'content', referenceId: null, threshold: 0.7, action: 'warn', secondVerification: true, content: makeContentDef(0, { contextSource: 'image_only' }) }),
        rule(f.ref, { name: 'Msg 4', type: 'content', referenceId: null, threshold: 0.7, action: 'warn', secondVerification: true, content: makeContentDef(4, { contextSource: 'posting_message' }) }),
        rule(f.ref, { name: 'Img 1', type: 'content', referenceId: null, threshold: 0.7, action: 'ban', secondVerification: false, content: makeContentDef(1, { contextSource: 'image_only' }) }),
        rule(f.ref, { name: 'Img 2', type: 'content', referenceId: null, threshold: 0.7, action: 'warn', secondVerification: false, content: makeContentDef(2, { contextSource: 'image_only' }) }),
        rule(f.ref, { name: 'Msg 5', type: 'content', referenceId: null, threshold: 0.7, action: 'warn', secondVerification: true, content: makeContentDef(5, { contextSource: 'posting_message' }) }),
        rule(f.ref, { name: 'Img 3', type: 'content', referenceId: null, threshold: 0.7, action: 'warn', secondVerification: true, content: makeContentDef(3, { contextSource: 'image_only' }) }),
    ];

    // Prerequisite check: contentMessageContext=false fails closed with ZERO HTTP calls!
    await assert.rejects(
        services.evaluate(G, 'att-1', f.image, contentRules, [], settingsOff, 'moderation', 'secret-caption-xyz'),
        (e: unknown) => e instanceof EvaluationFailure && e.cause instanceof AppError && e.cause.code === 'content_message_context_disabled',
    );
    assert.equal(seen.length, 0);

    // Enable contentMessageContext=true
    const settingsOn = { ...settingsOff, contentMessageContext: true };
    await f.store.putSettings(G, settingsOn, st.revision + 1);

    // Over-limit postingContext fails closed with ZERO HTTP calls!
    await assert.rejects(
        services.evaluate(G, 'att-1', f.image, contentRules, [], settingsOn, 'moderation', 'x'.repeat(2001)),
        (e: unknown) => e instanceof EvaluationFailure && e.cause instanceof AppError && e.cause.code === 'content_context_unavailable_or_over_limit',
    );
    assert.equal(seen.length, 0);

    const caption = 'Join our exclusive crypto group secret-caption-xyz';
    const res = await services.evaluate(G, 'att-1', f.image, contentRules, [], settingsOn, 'moderation', caption);

    // Expected 4 HTTP calls total (instead of 6 Pass 1 + 3 Pass 2 = 9!):
    // 1. image_only Pass 1 batch (4 rules: Img 0, Img 1, Img 2, Img 3) — authorSuppliedContext === null!
    // 2. image_only Pass 2 batch (2 rules: Img 0, Img 1) — authorSuppliedContext === null!
    // 3. posting_message Pass 1 batch (2 rules: Msg 4, Msg 5) — authorSuppliedContext === caption!
    // 4. posting_message Pass 2 single (1 rule: Msg 4) — unprefixed `primary`, authorSuppliedContext === caption!
    assert.equal(seen.length, 4);

    // Strict context isolation checks
    assert.equal(seen[0]!.request.state.authorSuppliedContext, null);
    assert.ok(!JSON.stringify(seen[0]!.request).includes(caption));
    assert.equal(Object.keys(seen[0]!.request.assets).length, 1);

    assert.equal(seen[1]!.request.state.authorSuppliedContext, null);
    assert.equal(isVerificationRequest(seen[1]!.request), true);
    assert.ok(!JSON.stringify(seen[1]!.request).includes(caption));
    assert.ok('r0__primary' in seen[1]!.request.questions && 'r1__primary' in seen[1]!.request.questions && !('r2__primary' in seen[1]!.request.questions));

    assert.equal(seen[2]!.request.state.authorSuppliedContext, caption);
    assert.equal(isVerificationRequest(seen[2]!.request), false);
    assert.ok('r0__primary' in seen[2]!.request.questions && 'r1__primary' in seen[2]!.request.questions);

    assert.equal(seen[3]!.request.state.authorSuppliedContext, caption);
    assert.equal(isVerificationRequest(seen[3]!.request), true);
    assert.ok('primary' in seen[3]!.request.questions && !('r0__primary' in seen[3]!.request.questions));

    // Deterministic output order matches input rules order
    assert.deepEqual(res.matches.map(m => m.ruleId), contentRules.map(r => r.id));
    assert.equal(res.inputTokens, 600);
    assert.ok(!JSON.stringify(res).includes(caption));

    // Check individual verification outcomes
    assert.equal(res.matches[0]!.verified, true); // Img 0
    assert.equal(res.matches[1]!.verified, true); // Msg 4
    assert.equal(res.matches[2]!.verified, false); // Img 1 conflict
    assert.ok(res.matches[2]!.content!.blockedReasons.includes('verification_conflict'));
    assert.equal(res.matches[3]!.content!.eligible, true); // Img 2 (no verification needed)
    assert.equal(res.matches[3]!.content!.verification, undefined);
    assert.equal(res.matches[4]!.content!.eligible, false); // Msg 5 (low prob)
    assert.equal(res.matches[5]!.content!.eligible, false); // Img 3 (low prob)

    // Analytics metadata per HTTP call
    const attempts = (await f.store.analytics.attempts(G, analyticsQuery(new URLSearchParams('limit=20')))).items;
    assert.equal(attempts.length, 4);
    assert.ok(attempts.every(a => a.analysisKind === 'content'));
    const sizes = attempts.map(a => a.batchSize).sort((a, b) => (a ?? 0) - (b ?? 0));
    assert.deepEqual(sizes, [1, 2, 2, 4]);

    // Pass 2 failure marks unverified rules with verification_failed in EvaluationFailure.matches
    failPass2 = true;
    await assert.rejects(
        services.evaluate(G, 'att-fail', f.image, [contentRules[0]!, contentRules[2]!], [], settingsOn),
        (e: unknown) => {
            assert.ok(e instanceof EvaluationFailure);
            assert.equal(e.matches.length, 2);
            assert.ok(e.matches.every(m => m.content!.blockedReasons.includes('verification_failed') && !m.content!.eligible));
            return true;
        },
    );
});

test('#108 Services.evaluate preserves exact_hash first, cross-rule deduplicates (ref, mode), chunks 33 refs into 3 calls, and runs selective verification', async t => {
    const f = await fixture(t);
    const group: Group = { ...baseRecord(G, randomUUID()), name: 'Scam Pack 33' };
    await f.store.put('groups', group, 0);

    // Submitted image distinct from references 1..33, exact-hash matching refExact
    const submittedNorm = await normalize(await solidPng(250, 10, 10));
    const refExact = await addRef(f, [250, 10, 10], { groupId: group.id, hashVersion: NORMALIZATION_HASH_VERSION, name: 'exact-match' });

    // Create 33 distinct non-matching references in the group
    const groupRefs: ReferenceImage[] = [];
    for (let i = 0; i < 33; i++) {
        groupRefs.push(await addRef(f, [10 + i * 5, 20 + i * 3, 200 - i * 4], { groupId: group.id, name: `scam-${i}` }));
    }
    const allImages = [refExact, ...groupRefs];

    // Map reference bytes sha256 -> deterministic Pass 1 / Pass 2 probabilities
    const ref0Bytes = await f.objects.get(G, groupRefs[0]!.objectKey);
    const ref1Bytes = await f.objects.get(G, groupRefs[1]!.objectKey);
    const ref2Bytes = await f.objects.get(G, groupRefs[2]!.objectKey);

    const seen: DecodedJevRequest[] = [];
    const jev = new JevClient((async (_url, init) => {
        const decoded = await decodeJevRequest(init);
        seen.push(decoded);
        const req = decoded.request;
        const pass2 = isVerificationRequest(req);
        const answers: Record<string, unknown> = {};

        for (const [qKey, q] of Object.entries(req.questions) as [string, any][]) {
            const instr = String(q.instructions ?? '');
            let refBuf: Buffer | undefined;
            if (qKey === 'match') {
                refBuf = decoded.parts.get('reference')?.data;
            } else {
                const refMatch = /`references\.(ref_\d+)`/.exec(instr);
                if (refMatch) refBuf = decoded.parts.get(refMatch[1]!)?.data;
            }
            let p = 0.08;
            if (refBuf?.equals(ref0Bytes)) p = pass2 ? 0.96 : 0.95; // stays high on pass 2
            else if (refBuf?.equals(ref1Bytes)) p = pass2 ? 0.55 : 0.94; // drops below 0.90 on pass 2
            else if (refBuf?.equals(ref2Bytes)) p = 0.93; // high on pass 1, only used by non-verified rule (no pass 2!)
            answers[qKey] = { type: 'noul', noul: p };
        }
        return Response.json({ model: req.model, usage: { input_tokens: 100, output_tokens: 0 }, answers });
    }) as typeof fetch, async () => { });

    const services = new Services(f.store, f.objects, f.vault, jev, f.discord);
    const settings = (await f.store.getSettings(G)).value;

    // 1. Cross-rule deduplication + exact_hash + mixed modes + selective verification
    const rExactHash = rule(refExact, { name: 'Exact hash rule', type: 'individual', referenceId: refExact.id, mode: 'exact', threshold: 0.9, action: 'warn', priority: 1 });
    const rVerifiedInd = rule(groupRefs[0]!, { name: 'Verified ind ref0', type: 'individual', referenceId: groupRefs[0]!.id, mode: 'transformed', threshold: 0.9, action: 'timeout', secondVerification: true, priority: 5 });
    const rUnverifiedOverlap = rule(groupRefs[1]!, { name: 'Unverified ind ref1', type: 'individual', referenceId: groupRefs[1]!.id, mode: 'transformed', threshold: 0.8, action: 'warn', secondVerification: false, priority: 4 });
    const rVerifiedOverlap = rule(groupRefs[1]!, { name: 'Verified ban ref1', type: 'individual', referenceId: groupRefs[1]!.id, mode: 'transformed', threshold: 0.9, action: 'ban', secondVerification: false, priority: 6 });
    const rSameRefPartial = rule(groupRefs[0]!, { name: 'Partial mode ref0', type: 'individual', referenceId: groupRefs[0]!.id, mode: 'partial', threshold: 0.9, action: 'warn', secondVerification: false, priority: 3 });
    const rUnverifiedRef2 = rule(groupRefs[2]!, { name: 'Unverified ref2', type: 'individual', referenceId: groupRefs[2]!.id, mode: 'transformed', threshold: 0.85, action: 'warn', secondVerification: false, priority: 2 });

    const overlapRes = await services.evaluate(
        G,
        'att-overlap',
        submittedNorm,
        [rExactHash, rVerifiedInd, rUnverifiedOverlap, rVerifiedOverlap, rSameRefPartial, rUnverifiedRef2],
        allImages,
        settings,
    );

    // Zero-cost exact_hash matched FIRST without Jev!
    assert.equal(overlapRes.hashComparisons, 1);
    assert.equal(overlapRes.matches[0]!.provenance, 'exact_hash');
    assert.equal(overlapRes.matches[0]!.ruleId, rExactHash.id);

    // Remaining unique (ref, mode) pairs: (ref0, transformed), (ref1, transformed) [shared by 2 rules!], (ref0, partial), (ref2, transformed) = 4 questions, ONLY 3 unique ref assets uploaded!
    // Pass 2 ONLY verifies (ref0, transformed) and (ref1, transformed) = 2 questions (NOT ref0:partial or ref2:transformed!).
    assert.equal(seen.length, 2);
    assert.equal(Object.keys(seen[0]!.request.questions).length, 4);
    assert.equal(Object.keys(seen[0]!.request.state.references).length, 3, 'identical ref0 bytes under exact+partial deduplicated in assets');
    assert.equal(Object.keys(seen[1]!.request.questions).length, 2);
    assert.equal(isVerificationRequest(seen[1]!.request), true);

    // Check non-verified rule sharing ref1 kept its Pass 1 probability (0.94), while verified rule took min(0.94, 0.55) = 0.55!
    const mUnverifiedRef1 = overlapRes.matches.find(m => m.ruleId === rUnverifiedOverlap.id)!;
    const mVerifiedRef1 = overlapRes.matches.find(m => m.ruleId === rVerifiedOverlap.id)!;
    const mVerifiedRef0 = overlapRes.matches.find(m => m.ruleId === rVerifiedInd.id)!;
    assert.equal(mUnverifiedRef1.probability, 0.94);
    assert.equal(mUnverifiedRef1.verified, false);
    assert.equal(mVerifiedRef1.probability, 0.55);
    assert.equal(mVerifiedRef1.verified, false);
    assert.equal(mVerifiedRef0.probability, 0.95);
    assert.equal(mVerifiedRef0.verified, true);

    // Deterministic order matches input rules order
    assert.deepEqual(overlapRes.matches.map(m => m.ruleId), [
        rExactHash.id,
        rVerifiedInd.id,
        rUnverifiedOverlap.id,
        rVerifiedOverlap.id,
        rSameRefPartial.id,
        rUnverifiedRef2.id,
    ]);

    // Check Attempt ruleIds attribution for Pass 1 (all 5 Jev rules) vs Pass 2 (only the 2 verified rules)
    const overlapAttempts = (await f.store.analytics.attempts(G, analyticsQuery(new URLSearchParams('limit=20')))).items;
    const p1Att = overlapAttempts.find(a => !a.verification)!;
    const p2Att = overlapAttempts.find(a => a.verification)!;
    assert.equal(p1Att.analysisKind, 'reference');
    assert.equal(p1Att.batchSize, 4);
    assert.equal(p1Att.questionCount, 4);
    assert.deepEqual(new Set(p1Att.ruleIds), new Set([rVerifiedInd.id, rUnverifiedOverlap.id, rVerifiedOverlap.id, rSameRefPartial.id, rUnverifiedRef2.id]));
    assert.equal(p2Att.batchSize, 2);
    assert.deepEqual(new Set(p2Att.ruleIds), new Set([rVerifiedInd.id, rVerifiedOverlap.id]));

    // 2. Full 33-reference group rule (+ 1 exact_hash ref in same group):
    //    1 exact_hash (0 HTTP calls) + 33 Jev refs chunked into 16 + 16 + 1 = ONLY 3 HTTP calls!
    seen.length = 0;
    const rGroup33 = rule(groupRefs[0]!, {
        name: '33-ref scam group',
        type: 'group',
        referenceId: null,
        groupId: group.id,
        mode: 'transformed',
        threshold: 0.9,
        action: 'warn',
        secondVerification: false,
    });
    const groupRes = await services.evaluate(G, 'att-33', submittedNorm, [rGroup33], allImages, settings);
    assert.equal(groupRes.hashComparisons, 1);
    assert.equal(groupRes.matches.length, 34);
    assert.equal(seen.length, 3, '33 Jev references must batch into 3 HTTP calls (16 + 16 + 1), not 33');
    assert.equal(Object.keys(seen[0]!.request.questions).length, 16);
    assert.equal(Object.keys(seen[1]!.request.questions).length, 16);
    assert.ok('match' in seen[2]!.request.questions, '1-item remainder chunk uses single compare()');
    assert.equal(groupRes.inputTokens, 300, '3 HTTP calls * 100 tokens = 300 (never 3300!)');

    // resolvePolicy picks exact_hash cleanly
    const decision = resolvePolicy([rGroup33], groupRes.matches, { ...settings, enforcement: false }, allImages);
    assert.equal(decision?.match.provenance, 'exact_hash');
    assert.equal(decision?.match.referenceId, refExact.id);
});

test('#108 Services.evaluate reference batching works over OpenRouter gateway and preserves partial matches on EvaluationFailure', async t => {
    const f = await fixture(t);
    const refA = await addRef(f, [40, 80, 120], { name: 'or-a' });
    const refB = await addRef(f, [120, 80, 40], { name: 'or-b' });
    const submitted = await normalize(await solidPng(200, 200, 200));
    const refExact = await addRef(f, [200, 200, 200], { hashVersion: NORMALIZATION_HASH_VERSION, name: 'or-exact' });

    const seenUrls: string[] = [];
    let failNext = false;
    const jev = new JevClient((async (url, init) => {
        seenUrls.push(String(url));
        if (failNext) return new Response('{}', { status: 500 });
        const decoded = await decodeJevRequest(init);
        const req = decoded.request;
        assert.equal(req.model, 'typesafe/jev-1.16');
        const answers = Object.fromEntries(
            Object.keys(req.questions).map(k => [k, { type: 'noul', noul: 0.77 }]),
        );
        return Response.json({ model: req.model, usage: { input_tokens: 140, output_tokens: 0 }, answers });
    }) as typeof fetch, async () => { });

    const services = new Services(f.store, f.objects, f.vault, jev, f.discord);
    const st = await f.store.getSettings(G);
    const settings = { ...st.value, model: 'jev-1.16.0', jevGateway: 'openrouter' as const, jevRegion: 'global' as const };
    await f.store.putSettings(G, settings, st.revision);

    const rExact = rule(refExact, { name: 'OR exact', threshold: 0.9, action: 'warn' });
    const rA = rule(refA, { name: 'OR A', threshold: 0.9, action: 'warn' });
    const rB = rule(refB, { name: 'OR B', threshold: 0.9, action: 'warn' });

    const ok = await services.evaluate(G, 'or-1', submitted, [rExact, rA, rB], [refExact, refA, refB], settings);
    assert.equal(seenUrls.length, 1);
    assert.equal(seenUrls[0], JEV_OPENROUTER_ENDPOINT);
    assert.equal(ok.hashComparisons, 1);
    assert.equal(ok.inputTokens, 140);
    assert.equal(ok.matches.length, 3);

    // On Jev failure, EvaluationFailure preserves zero-cost exact_hash partial match!
    failNext = true;
    await assert.rejects(
        services.evaluate(G, 'or-2', submitted, [rExact, rA, rB], [refExact, refA, refB], settings),
        (e: unknown) => {
            assert.ok(e instanceof EvaluationFailure);
            assert.equal(e.hashComparisons, 1);
            assert.equal(e.matches.length, 1);
            assert.equal(e.matches[0]!.provenance, 'exact_hash');
            return true;
        },
    );
});

test('#109 Historical scans count batched HTTP calls against budgets.requests, resume via granular cache across chunks/failures/added rules, and preserve #49 guild isolation', async t => {
    const f = await fixture(t);
    f.discord.members.set(BOT, { guildId: G, userId: BOT, owner: false, administrator: false, roles: [] });
    f.discord.members.set(ADMIN, { guildId: G, userId: ADMIN, owner: false, administrator: true, roles: [] });
    // Remove default fixture ref so our group owns exact known refs
    await f.store.remove('images', G, f.ref.id, f.ref.revision);

    const group: Group = { ...baseRecord(G, randomUUID()), name: 'Historical Batch Group' };
    await f.store.put('groups', group, 0);
    const refs: ReferenceImage[] = [];
    for (let i = 0; i < 20; i++) {
        refs.push(await addRef(f, [20 + i * 9, 40 + i * 5, 220 - i * 8], { groupId: group.id, name: `hist-ref-${i}` }));
    }
    const groupRule = rule(refs[0]!, {
        name: 'Hist 20-ref rule',
        type: 'group',
        referenceId: null,
        groupId: group.id,
        mode: 'transformed',
        threshold: 0.9,
        action: 'review',
    });
    await f.store.put('rules', groupRule, 0);

    const submittedNorm = await normalize(await solidPng(255, 255, 0));
    const seen: DecodedJevRequest[] = [];
    let failOnCall = -1;
    let totalHttp = 0;

    const jev = new JevClient((async (_url, init) => {
        totalHttp++;
        if (totalHttp === failOnCall) {
            return new Response('{}', { status: 503 });
        }
        const decoded = await decodeJevRequest(init);
        seen.push(decoded);
        const req = decoded.request;
        const answers: Record<string, unknown> = {};
        for (const [qKey, q] of Object.entries(req.questions) as [string, any][]) {
            const sep = qKey.indexOf('__');
            const slot = sep >= 0 ? qKey.slice(sep + 2) : qKey;
            answers[qKey] = q.type === 'noul'
                ? { type: 'noul', noul: 0.42 }
                : answerChoice(q.criteria, slot === 'readability' ? 'readable' : 'solicitation');
        }
        return Response.json({ model: req.model, usage: { input_tokens: 100, output_tokens: 0 }, answers });
    }) as typeof fetch, async () => { });

    const services = new Services(f.store, f.objects, f.vault, jev, f.discord);
    Object.assign(f.discord, {
        history: async (_g: string, _c: string, before: string) =>
            [...f.discord.messages.values()]
                .filter(m => BigInt(m.messageId) < BigInt(before))
                .sort((a, b) => (BigInt(a.messageId) > BigInt(b.messageId) ? -1 : 1)),
    });
    const m: ImageMessage = { ...message(1), content: 'secret-historical-caption-do-not-store' };
    f.discord.messages.set(m.messageId, m);
    const historical = new Historical(services, async () => submittedNorm);

    // 1. 20 references with budgets.requests = 2 AND transient 503 failure on Chunk 2 (call #2):
    //    - Call #1: Chunk 1 (16 refs) succeeds, caches all 16 individually, then hits scan_quantum -> throttled
    //    - Pause & resume scan!
    //    - Call #2: All 16 cached items reused (0 repeat calls!), Chunk 2 (4 misses) fails 503 -> throttled
    //    - Wait: without throttle on JevClient, JevClient retries 503 inline -> beforeAttempt hits scan_quantum on retry!
    //    - Turn 3: Chunk 2 (4 misses) succeeds!
    //    Let's first verify clean completion of 20 refs within budgets.requests = 2 (no failure):
    const scan1 = await historical.start(G, ADMIN, {
        channels: 'all',
        exclusions: [],
        budgets: { messages: 100, images: 100, requests: 2 },
    });
    await drainScan(services, f.store, submittedNorm);
    const done1 = await historical.get(G, scan1.id);
    assert.equal(done1.status, 'completed_with_gaps');
    assert.equal(done1.counters.images, 1);
    assert.equal(done1.counters.requests, 2, '20 refs batched as 16+4 must consume ONLY 2 request budget units');
    assert.equal(seen.length, 2);
    assert.equal(Object.keys(seen[0]!.request.questions).length, 16);
    assert.equal(Object.keys(seen[1]!.request.questions).length, 4);

    // 2. Add a 21st reference AND 2 content rules (1 image_only + 1 posting_message) -> policy changes!
    //    Start Scan 2: the 20 previously cached references MUST hit durable cache (0 repeat calls!)
    //    and ONLY the 1 new reference + 2 new content rules are dispatched!
    const st = await f.store.getSettings(G);
    await f.store.putSettings(G, { ...st.value, contentMessageContext: true }, st.revision);
    const ref21 = await addRef(f, [5, 195, 75], { groupId: group.id, name: 'hist-ref-20-new' });
    const contentImgRule = rule(ref21, {
        name: 'Hist Content Image Only',
        type: 'content',
        referenceId: null,
        threshold: 0.8,
        action: 'review',
        content: makeContentDef(0, { contextSource: 'image_only' }),
    });
    const contentMsgRule = rule(ref21, {
        name: 'Hist Content Posting Msg',
        type: 'content',
        referenceId: null,
        threshold: 0.8,
        action: 'review',
        content: makeContentDef(1, { contextSource: 'posting_message' }),
    });
    await f.store.put('rules', contentImgRule, 0);
    await f.store.put('rules', contentMsgRule, 0);

    seen.length = 0;
    const scan2 = await historical.start(G, ADMIN, {
        channels: 'all',
        exclusions: [],
        budgets: { messages: 100, images: 100, requests: 3 },
    });
    await drainScan(services, f.store, submittedNorm);
    const done2 = await historical.get(G, scan2.id);
    assert.equal(done2.status, 'completed_with_gaps');
    assert.equal(done2.counters.requests, 3, '1 image_only content + 1 posting_message content + 1 new ref21 = 3 calls (all 20 old refs hit cache!)');
    assert.equal(seen.length, 3);
    // Verify the single ref call used unprefixed `match` (only 1 miss out of 21 refs!)
    const refCall = seen.find(s => 'match' in s.request.questions);
    assert.ok(refCall, 'expected exactly 1 single-ref compare() call for newly added ref21');
    // Verify raw posting caption never entered durable storage
    const allDurableJson = JSON.stringify([...f.store.durable.rows.values()]);
    assert.ok(!allDurableJson.includes('secret-historical-caption-do-not-store'), 'durable cache must never store raw posting text');

    // 3. Add a 2nd image_only content rule -> Scan 3 reuses contentImgRule, contentMsgRule, AND all 21 refs from cache!
    //    ONLY the newly added image_only content rule hits Jev (1 request total)!
    const contentImgRule2 = rule(ref21, {
        name: 'Hist Content Image Only #2',
        type: 'content',
        referenceId: null,
        threshold: 0.8,
        action: 'review',
        content: makeContentDef(2, { contextSource: 'image_only' }),
    });
    await f.store.put('rules', contentImgRule2, 0);
    seen.length = 0;
    const scan3 = await historical.start(G, ADMIN, {
        channels: 'all',
        exclusions: [],
        budgets: { messages: 100, images: 100, requests: 1 },
    });
    await drainScan(services, f.store, submittedNorm);
    const done3 = await historical.get(G, scan3.id);
    assert.equal(done3.status, 'completed_with_gaps');
    assert.equal(done3.counters.requests, 1, 'all 21 refs + 2 prior content rules hit cache; only 1 new content rule dispatched');
    assert.equal(seen.length, 1);

    // 4. Pause/resume & partial failure recovery mid-chunks on a fresh message (message 2):
    //    Chunk 1 (16 refs) succeeds, Chunk 2 hits transient 503 on call #1 -> throttled -> pause -> resume -> finishes without repeating Chunk 1!
    const m2: ImageMessage = { ...message(2), content: 'second-message-for-partial-failure' };
    f.discord.messages.set(m2.messageId, m2);
    // Disable content rules so only the 21-ref group runs on m2 (chunks: 16 + 5)
    await f.store.put('rules', { ...contentImgRule, enabled: false, revision: 2 }, 1);
    await f.store.put('rules', { ...contentMsgRule, enabled: false, revision: 2 }, 1);
    await f.store.put('rules', { ...contentImgRule2, enabled: false, revision: 2 }, 1);

    seen.length = 0;
    totalHttp = 0;
    failOnCall = 2; // Fail on the 2nd HTTP call (Chunk 2 of m2; m1 already has all 21 refs cached!)
    const scan4 = await historical.start(G, ADMIN, {
        channels: 'all',
        exclusions: [],
        budgets: { messages: 100, images: 100, requests: 10 },
    });
    await tickScan(services, f.store, submittedNorm); // fetch page (m2, m1)
    await tickScan(services, f.store, submittedNorm); // m2 Chunk 1 (16 refs) succeeds -> scan_quantum on Chunk 2
    assert.equal(seen.length, 1);
    assert.equal(Object.keys(seen[0]!.request.questions).length, 16);

    await historical.control(G, ADMIN, scan4.id, 'pause');
    await historical.control(G, ADMIN, scan4.id, 'resume');
    await tickScan(services, f.store, submittedNorm); // m2 Chunk 2 hits 503 -> retries hit scan_quantum -> throttled
    assert.equal((await historical.get(G, scan4.id)).status, 'throttled');
    failOnCall = -1; // Provider recovers
    await drainScan(services, f.store, submittedNorm);
    const done4 = await historical.get(G, scan4.id);
    assert.equal(done4.status, 'completed_with_gaps');
    assert.equal(done4.counters.images, 2);
    // Chunk 1 (16 refs) was NEVER repeated; Chunk 2 (5 refs) succeeded on recovery; m1 hit all 21 cached refs (0 calls)!
    assert.equal(seen.length, 2);
    assert.equal(Object.keys(seen[1]!.request.questions).length, 5);

    // 5. #49 Guild isolation: Guild G2 scanning identical image bytes & messageId MUST NOT read G's durable cache!
    await f.store.getSettings(G2);
    const c2 = { ...baseRecord(G2, randomUUID()), encrypted: f.vault.encrypt(G2, API_KEY), status: 'valid' as const, validatedAt: new Date().toISOString(), lastError: null };
    await f.store.put('credentials', c2, 0);
    const refG2 = await addRef(f, [20, 40, 220], { guildId: G2, name: 'g2-ref-same-bytes' });
    const ruleG2: Rule = {
        ...baseRecord(G2, randomUUID()),
        name: 'G2 rule',
        type: 'individual',
        referenceId: refG2.id,
        groupId: null,
        mode: 'transformed',
        threshold: 0.9,
        action: 'review',
        timeoutSeconds: 600,
        deleteMessage: false,
        priority: 0,
        enabled: true,
        automatic: false,
        secondVerification: false,
        reason: 'G2 isolation check',
        approval: null,
    };
    await f.store.put('rules', ruleG2, 0);
    const g2Admin = '200000000000000011';
    const g2Bot = BOT;
    f.discord.members.set(g2Admin, { guildId: G2, userId: g2Admin, owner: false, administrator: true, roles: [] });
    // Support multi-guild member lookup for bot in FakeDiscord
    const origMember = f.discord.memberInfo.bind(f.discord);
    f.discord.memberInfo = async (guild: string, user: string) => {
        if (guild === G2 && user === g2Bot) return { guildId: G2, userId: g2Bot, owner: false, administrator: false, roles: [] };
        return origMember(guild, user);
    };
    const mG2: ImageMessage = { ...m, guildId: G2 };
    f.discord.messages.set(mG2.messageId, mG2);
    Object.assign(f.discord, {
        history: async (guild: string, _c: string, before: string) =>
            [...f.discord.messages.values()]
                .filter(msg => msg.guildId === guild && BigInt(msg.messageId) < BigInt(before))
                .sort((a, b) => (BigInt(a.messageId) > BigInt(b.messageId) ? -1 : 1)),
    });
    seen.length = 0;
    const scanG2 = await historical.start(G2, g2Admin, {
        channels: 'all',
        exclusions: [],
        budgets: { messages: 100, images: 100, requests: 5 },
    });
    await drainScan(services, f.store, submittedNorm);
    const doneG2 = await historical.get(G2, scanG2.id);
    assert.equal(doneG2.status, 'completed_with_gaps');
    assert.equal(doneG2.counters.requests, 1, 'G2 must NOT reuse G1 granular durable cache');
    assert.equal(seen.length, 1);

    // Ensure evaluations & events are cleanly persisted without leaking across guilds
    const g1Evals = await f.store.all<Evaluation>('evaluations', G);
    const g2Evals = await f.store.all<Evaluation>('evaluations', G2);
    assert.ok(g1Evals.length >= 1);
    assert.equal(g2Evals.length, 1);
    const g2Events = await f.store.all<ModerationEvent>('events', G2);
    assert.equal(g2Events.length, 0);
});

test('#109 Historical scan selective Pass 2 verification caches Pass 1 batch individually across scan_quantum and verifies only eligible subset', async t => {
    const f = await fixture(t);
    f.discord.members.set(BOT, { guildId: G, userId: BOT, owner: false, administrator: false, roles: [] });
    await f.store.remove('images', G, f.ref.id, f.ref.revision);

    // 3 image_only content rules:
    // - c0: eligible in Pass 1 + secondVerification=true -> verified in Pass 2
    // - c1: eligible in Pass 1 + action='ban' (severe) -> verified in Pass 2
    // - c2: NOT eligible in Pass 1 + secondVerification=true -> skipped in Pass 2
    const cRules: Rule[] = [
        rule(f.ref, { name: 'Hist C0', type: 'content', referenceId: null, threshold: 0.7, action: 'warn', secondVerification: true, content: makeContentDef(0, { contextSource: 'image_only' }) }),
        rule(f.ref, { name: 'Hist C1', type: 'content', referenceId: null, threshold: 0.7, action: 'ban', secondVerification: false, content: makeContentDef(1, { contextSource: 'image_only' }) }),
        rule(f.ref, { name: 'Hist C2', type: 'content', referenceId: null, threshold: 0.7, action: 'warn', secondVerification: true, content: makeContentDef(2, { contextSource: 'image_only' }) }),
    ];
    for (const r of cRules) await f.store.put('rules', r, 0);

    const seen: DecodedJevRequest[] = [];
    const jev = new JevClient((async (_url, init) => {
        const decoded = await decodeJevRequest(init);
        seen.push(decoded);
        const req = decoded.request;
        const pass2 = isVerificationRequest(req);
        const answers: Record<string, unknown> = {};
        for (const [qKey, q] of Object.entries(req.questions) as [string, any][]) {
            const sep = qKey.indexOf('__');
            const slot = sep >= 0 ? qKey.slice(sep + 2) : qKey;
            const predicate = String(q.instructions?.trustedPolicy?.predicate ?? q.instructions?.question ?? '');
            const idxMatch = /Content #(\d+)/.exec(predicate);
            const idx = idxMatch ? Number(idxMatch[1]) : 0;
            if (q.type === 'noul') {
                answers[qKey] = {
                    type: 'noul',
                    noul: slot === 'primary' ? (pass2 ? 0.96 : idx === 2 ? 0.15 : 0.94) : 0.95,
                };
            } else {
                answers[qKey] = answerChoice(q.criteria, slot === 'readability' ? 'readable' : 'solicitation');
            }
        }
        return Response.json({ model: req.model, usage: { input_tokens: pass2 ? 85 : 135, output_tokens: 0 }, answers });
    }) as typeof fetch, async () => { });

    const services = new Services(f.store, f.objects, f.vault, jev, f.discord);
    Object.assign(f.discord, {
        history: async (_g: string, _c: string, before: string) =>
            [...f.discord.messages.values()]
                .filter(msg => BigInt(msg.messageId) < BigInt(before))
                .sort((a, b) => (BigInt(a.messageId) > BigInt(b.messageId) ? -1 : 1)),
    });
    const m = message(1);
    f.discord.messages.set(m.messageId, m);
    const historical = new Historical(services, async () => f.image);

    const scan = await historical.start(G, ADMIN, {
        channels: 'all',
        exclusions: [],
        budgets: { messages: 100, images: 100, requests: 2 },
    });

    // Turn 1: fetch history page
    await tickScan(services, f.store, f.image);
    // Turn 2: Pass 1 batches all 3 content rules in 1 HTTP call, caches all 3 individually, then hits scan_quantum on Pass 2!
    await tickScan(services, f.store, f.image);
    assert.equal(seen.length, 1);
    assert.equal((await historical.get(G, scan.id)).status, 'throttled');
    assert.equal((await historical.get(G, scan.id)).counters.requests, 1);

    // Turn 3+: Pass 1 hits cache for ALL 3 rules (0 calls!), Pass 2 batches ONLY the 2 eligible rules (c0 & c1)!
    await drainScan(services, f.store, f.image);
    const done = await historical.get(G, scan.id);
    assert.equal(done.status, 'completed_with_gaps');
    assert.equal(done.counters.images, 1);
    assert.equal(done.counters.requests, 2);
    assert.equal(done.counters.matches, 1);
    assert.equal(seen.length, 2);
    // Pass 1 had 3 rules (r0, r1, r2), Pass 2 had ONLY 2 rules (r0, r1)!
    assert.ok('r2__primary' in seen[0]!.request.questions);
    assert.ok('r1__primary' in seen[1]!.request.questions && !('r2__primary' in seen[1]!.request.questions));
    assert.equal(isVerificationRequest(seen[1]!.request), true);

    // Analytics ledger records 135 + 85 = 220 tokens (no double-counting!) and accurate batch sizes (3 and 2)
    const attempts: Attempt[] = (await f.store.analytics.attempts(G, analyticsQuery(new URLSearchParams(`correlationId=${scan.id}&limit=20`)))).items;
    assert.equal(attempts.length, 2);
    const p1 = attempts.find(a => !a.verification)!;
    const p2 = attempts.find(a => a.verification)!;
    assert.equal(p1.batchSize, 3);
    assert.equal(p1.inputTokens, 135);
    assert.equal(p2.batchSize, 2);
    assert.equal(p2.inputTokens, 85);
    assert.deepEqual(new Set(p2.ruleIds), new Set([cRules[0]!.id, cRules[1]!.id]));
    assert.equal((await f.store.usage(G)).inputTokens, 220);
});

test('fixture() mock HTTP handler seamlessly answers batched text, batched content, and batched reference calls end-to-end via Worker', async t => {
    const f = await fixture(t);
    // Remove default ref so we control exact_hash vs Jev refs cleanly
    await f.store.remove('images', G, f.ref.id, f.ref.revision);
    const submitted = await normalize(await solidPng(20, 180, 90));
    const refA = await addRef(f, [180, 20, 90], { name: 'worker-ref-a' });
    const refB = await addRef(f, [90, 20, 180], { name: 'worker-ref-b' });

    const s = await f.store.getSettings(G);
    const activeSettings = { ...s.value, textModerationEnabled: true, channels: [CHANNEL], enforcement: true, highImpactEnabled: true };
    await f.store.putSettings(G, activeSettings, s.revision);
    const allRefs = [refA, refB];

    const textRules = [0, 1, 2].map(i => rule(refA, {
        name: `Worker text ${i}`,
        type: 'text',
        referenceId: null,
        threshold: 0.9,
        action: 'warn',
        priority: 1,
        text: makeConfiguredTextDef(i),
    }));
    const contentRules = [0, 1].map(i => rule(refA, {
        name: `Worker content ${i}`,
        type: 'content',
        referenceId: null,
        threshold: 0.9,
        action: 'warn',
        priority: 2,
        content: makeContentDef(i, { contextSource: 'image_only' }),
    }));
    const refRules = [
        rule(refA, { name: 'Worker ref A', threshold: 0.9, action: 'timeout', priority: 10 }),
        rule(refB, { name: 'Worker ref B', threshold: 0.9, action: 'warn', priority: 5 }),
    ];
    for (const r of [...textRules, ...contentRules, ...refRules]) {
        r.approval = {
            fingerprint: fingerprint(r, allRefs, activeSettings),
            actor: ADMIN,
            at: new Date().toISOString(),
            note: 'Unit-test approval fixture; not production evidence',
        };
        await f.store.put('rules', r, 0);
    }

    const m: ImageMessage = { ...message(1), content: 'Check out this guaranteed giveaway link!' };
    f.discord.messages.set(m.messageId, m);

    const worker = new Worker(f.services, async () => submitted);
    await worker.ingest(m);
    const job = (await f.store.claim())!;
    await worker.process(job.message);

    // 3 batched calls total (1 text batch of 3 + 1 content batch of 2 + 1 reference batch of 2) instead of 7!
    assert.equal(f.control.calls, 3);
    assert.equal(f.discord.performed.length, 1);
    assert.equal(f.discord.performed[0]!.action, 'timeout');

    const report = await f.store.analytics.report(G, analyticsQuery(new URLSearchParams()));
    assert.equal(report.totals.attempts, 3);
    assert.equal(report.totals.batchedAttempts, 3);
    assert.equal(report.totals.totalBatchedItems, 7);
    assert.equal(report.totals.estimatedCallsSaved, 4);
    assert.equal(report.totals.inputTokens, '300');
});
