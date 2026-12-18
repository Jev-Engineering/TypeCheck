import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canonicalValue, canonicalJson } from '../shared/canonical.js';
import { parseText, TEXT_VERSION, type TextDefinition } from '../shared/text.js';
import { TEXT_STARTERS } from '../shared/text-starters.js';
import { CONTENT_PRESETS } from '../shared/content.js';
import {
    DEFAULT_SETTINGS,
    parseSettings,
    type ImageMessage,
    type Match,
    type ModerationEvent,
    type Evaluation,
    type Calibration,
    type Rule,
} from '../shared/domain.js';
import { contentEligibility, makeContentRequest, type ContentResult } from '../server/content.js';
import { textDigest } from '../server/text.js';
import { fingerprint, resolvePolicy } from '../server/policy.js';
import { Worker } from '../server/worker.js';
import { Services } from '../server/services.js';
import { JevClient } from '../server/jev.js';
import { normalize } from '../server/images.js';
import { canonical as onboardingCanonical } from '../server/onboarding.js';
import { canonical as packsCanonical } from '../server/packs.js';
import { fixture, rule, enable, message, G, ADMIN, CHANNEL, PNG, decodeJevRequest } from './helpers.js';
import sharp from 'sharp';

const scamContentDef = () => structuredClone(CONTENT_PRESETS.find(p => p.id === 'scams')!.definition);
const scamTextDef = () => structuredClone(TEXT_STARTERS[0]!.definition);
const customTextDef = () => structuredClone(TEXT_STARTERS.find(s => s.id === 'text_custom')!.definition);

const contentResult = (overrides: Partial<ContentResult> = {}): ContentResult => ({
    probability: 0.9,
    model: DEFAULT_SETTINGS.model,
    inputTokens: 100,
    readability: 'readable',
    context: 'solicitation',
    promotionProbability: 0.9,
    depictedProbability: 0.9,
    signals: {},
    ...overrides,
});

function contentResponse(request: ReturnType<typeof makeContentRequest>['request'], r: ContentResult) {
    return {
        model: r.model,
        usage: { input_tokens: r.inputTokens, output_tokens: 0 },
        answers: Object.fromEntries(
            Object.entries(request.questions).map(([id, q]) => [
                id,
                q.type === 'noul'
                    ? {
                        type: 'noul',
                        noul: id === 'primary'
                            ? r.probability
                            : id === 'promotion'
                                ? r.promotionProbability
                                : id === 'depicted'
                                    ? r.depictedProbability
                                    : 0.1,
                    }
                    : {
                        type: 'choice',
                        choice: id === 'context' ? r.context : r.readability,
                        confidence: 1,
                        probabilities: Object.fromEntries(
                            Object.keys(q.criteria).map(k => [k, k === (id === 'context' ? r.context : r.readability) ? 1 : 0]),
                        ),
                    },
            ]),
        ),
    };
}

function reverseKeys(v: unknown): any {
    if (Array.isArray(v)) return v.map(reverseKeys);
    if (v !== null && typeof v === 'object') {
        return Object.fromEntries(
            Object.entries(v as Record<string, unknown>).reverse().map(([k, val]) => [k, reverseKeys(val)]),
        );
    }
    return v;
}

// ============================================================================
// 1. shared/canonical.ts (O(N) canonical helper per Frozen Contract #91)
// ============================================================================

test('canonicalValue and canonicalJson handle undefined, sparse arrays, UTF-16 key sort, and __proto__', () => {
    assert.equal(canonicalValue(undefined), null);
    assert.equal(canonicalJson(undefined), 'null');
    assert.equal(canonicalValue(null), null);
    assert.equal(canonicalJson(null), 'null');

    // Undefined object keys are omitted (matching JSON.stringify and fixing packs.ts crash);
    // undefined array items and sparse holes map to null.
    const sparse = [1, , 3];
    const sample = {
        b: 2,
        drop: undefined,
        a: [1, undefined, { z: undefined, y: true, x: 'ok' }],
        sparse,
    };
    assert.deepEqual(canonicalValue(sample), {
        a: [1, null, { x: 'ok', y: true }],
        b: 2,
        sparse: [1, null, 3],
    });
    assert.equal(canonicalJson(sample), '{"a":[1,null,{"x":"ok","y":true}],"b":2,"sparse":[1,null,3]}');

    // Deterministic UTF-16 code-unit sort: 'Z' (0x5A) sorts before 'a' (0x61), unlike localeCompare.
    assert.equal(canonicalJson({ a: 1, Z: 2, _k: 3 }), '{"Z":2,"_k":3,"a":1}');

    // Prototype-safe: __proto__ remains an own data property without polluting Object.prototype.
    const withProto = JSON.parse('{"b":1,"__proto__":{"polluted":true}}');
    const out = canonicalValue(withProto) as Record<string, unknown>;
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
    assert.equal(Object.hasOwn(out, '__proto__'), true);
    assert.equal(canonicalJson(withProto), '{"__proto__":{"polluted":true},"b":1}');
});

test('canonicalJson is digest-compatible with existing packs/onboarding canonical outputs and runs in O(N)', () => {
    const complex = {
        z: [{ b: 2, a: 1 }, null, 'hello', true, 0],
        A: { nested: { c: 3, a: [1, 2, 3], b: 'x' } },
        m: 42,
    };
    assert.equal(canonicalJson(complex), packsCanonical(complex));
    assert.equal(canonicalJson(complex), onboardingCanonical(complex));
    assert.equal(canonicalJson({ a: 1, b: undefined, c: [undefined, 2] }), onboardingCanonical({ a: 1, b: undefined, c: [undefined, 2] }));

    // O(N) scaling check: deep nesting + multi-MB payload should serialize in milliseconds.
    let nested: Record<string, unknown> = { blob: 'A'.repeat(2_000_000), z: 1, a: 2 };
    for (let i = 0; i < 25; i++) nested = { z: i, a: nested, drop: undefined };
    const start = performance.now();
    const json = canonicalJson(nested);
    const elapsedMs = performance.now() - start;
    assert.ok(json.length > 2_000_000);
    assert.ok(!json.includes('drop'));
    assert.ok(elapsedMs < 2000, `expected O(N) canonicalJson to finish quickly, took ${elapsedMs.toFixed(1)}ms`);
});

// ============================================================================
// 2. server/content.ts (contentEligibility benign review-queue flood fix)
// ============================================================================

test('contentEligibility returns not_detected for benign low-probability no_visible_text and context none/other while keeping blockedReasons', () => {
    const d = scamContentDef();
    assert.equal(d.requireReadableText, true);
    assert.equal(d.requirePromotion, true);

    // Benign cat photo: no_visible_text, context none, low probability & low depictedProbability
    const cat = contentEligibility(
        contentResult({ readability: 'no_visible_text', context: 'none', probability: 0.01, depictedProbability: 0.01, promotionProbability: 0.01 }),
        d,
        0.7,
    );
    assert.equal(cat.eligible, false);
    assert.equal(cat.status, 'not_detected');
    assert.deepEqual(cat.blockedReasons, ['insufficient_readable_evidence', 'promotion_not_established']);

    // Benign readable screenshot: context 'none' or 'other', low probability & low depictedProbability
    for (const context of ['none', 'other'] as const) {
        const screenshot = contentEligibility(
            contentResult({ readability: 'readable', context, probability: 0.02, depictedProbability: 0.03, promotionProbability: 0.01 }),
            d,
            0.7,
        );
        assert.equal(screenshot.eligible, false);
        assert.equal(screenshot.status, 'not_detected');
        assert.deepEqual(screenshot.blockedReasons, ['promotion_not_established']);
    }

    // Custom reviewThreshold boundary is inclusive (>= reviewThreshold -> insufficient_evidence)
    const belowCustom = contentEligibility(
        contentResult({ readability: 'no_visible_text', context: 'none', probability: 0.59, depictedProbability: 0.59, promotionProbability: 0.01 }),
        d,
        0.7,
        0.6,
    );
    assert.equal(belowCustom.status, 'not_detected');
    const atCustom = contentEligibility(
        contentResult({ readability: 'no_visible_text', context: 'none', probability: 0.6, depictedProbability: 0.1, promotionProbability: 0.01 }),
        d,
        0.7,
        0.6,
    );
    assert.equal(atCustom.status, 'insufficient_evidence');
});

test('contentEligibility preserves insufficient_evidence for high-relevance no_visible_text/none/other and always-abstain states', () => {
    const d = scamContentDef();

    // High primary or depicted probability with no_visible_text still abstains
    for (const scores of [
        { probability: 0.5, depictedProbability: 0.01 },
        { probability: 0.01, depictedProbability: 0.5 },
        { probability: 0.85, depictedProbability: 0.85 },
    ]) {
        const res = contentEligibility(
            contentResult({ readability: 'no_visible_text', context: 'none', promotionProbability: 0.1, ...scores }),
            d,
            0.7,
        );
        assert.equal(res.eligible, false);
        assert.equal(res.status, 'insufficient_evidence');
    }

    // High primary or depicted probability with context 'none' or 'other' still abstains
    for (const context of ['none', 'other'] as const) {
        for (const scores of [
            { probability: 0.5, depictedProbability: 0.01 },
            { probability: 0.01, depictedProbability: 0.5 },
        ]) {
            const res = contentEligibility(
                contentResult({ readability: 'readable', context, promotionProbability: 0.1, ...scores }),
                d,
                0.7,
            );
            assert.equal(res.eligible, false);
            assert.equal(res.status, 'insufficient_evidence');
        }
    }

    // Unreadable states ALWAYS abstain even at low probability
    for (const readability of ['partially_readable', 'insufficient_detail', 'unsupported'] as const) {
        const res = contentEligibility(
            contentResult({ readability, context: 'none', probability: 0.01, depictedProbability: 0.01, promotionProbability: 0.01 }),
            d,
            0.7,
        );
        assert.equal(res.eligible, false);
        assert.equal(res.status, 'insufficient_evidence');
        assert.ok(res.blockedReasons.includes('insufficient_readable_evidence'));
    }

    // insufficient_context ALWAYS abstains even at low probability
    const insufCtx = contentEligibility(
        contentResult({ readability: 'readable', context: 'insufficient_context', probability: 0.01, depictedProbability: 0.01, promotionProbability: 0.01 }),
        d,
        0.7,
    );
    assert.equal(insufCtx.eligible, false);
    assert.equal(insufCtx.status, 'insufficient_evidence');
    assert.ok(insufCtx.blockedReasons.includes('insufficient_context'));

    // solicitation/endorsement below promotion threshold still abstains
    for (const context of ['solicitation', 'endorsement'] as const) {
        const weakPromo = contentEligibility(
            contentResult({ readability: 'readable', context, probability: 0.9, depictedProbability: 0.9, promotionProbability: 0.5 }),
            d,
            0.7,
        );
        assert.equal(weakPromo.eligible, false);
        assert.equal(weakPromo.status, 'insufficient_evidence');
        assert.ok(weakPromo.blockedReasons.includes('promotion_not_established'));
    }
});

test('benign photos and screenshots do not flood review queue and qualify as negative calibration samples for approveRule()', async t => {
    const f = await fixture(t);
    const responses: ContentResult[] = [
        // 1. Live worker benign cat photo (no_visible_text) -> must NOT open review event
        contentResult({ readability: 'no_visible_text', context: 'none', probability: 0.01, depictedProbability: 0.01, promotionProbability: 0.01 }),
        // 2. Live worker benign screenshot (context: 'none') -> must NOT open review event
        contentResult({ readability: 'readable', context: 'none', probability: 0.02, depictedProbability: 0.02, promotionProbability: 0.01 }),
        // 3. Calibration positive sample
        contentResult({ readability: 'readable', context: 'solicitation', probability: 0.95, depictedProbability: 0.95, promotionProbability: 0.95 }),
        // 4. Calibration negative sample (benign cat photo with no_visible_text!)
        contentResult({ readability: 'no_visible_text', context: 'none', probability: 0.01, depictedProbability: 0.01, promotionProbability: 0.01 }),
    ];
    let idx = 0;
    const jev = new JevClient((async (_url, init) => {
        const { request: req } = await decodeJevRequest(init);
        const r = responses[Math.min(idx++, responses.length - 1)]!;
        return Response.json(contentResponse(req, r));
    }) as typeof fetch, async () => {});
    const services = new Services(f.store, f.objects, f.vault, jev, f.discord);
    const contentRule = rule(f.ref, {
        type: 'content',
        referenceId: null,
        content: scamContentDef(),
        threshold: 0.7,
        action: 'warn',
        enabled: true,
    });
    await enable(f, contentRule);

    // Live benign photos/screenshots produce zero review events
    const worker = new Worker(services, async () => f.image);
    for (const n of [1, 2]) {
        const m = message(n);
        f.discord.messages.set(m.messageId, m);
        await worker.process(m);
    }
    assert.deepEqual(await f.store.all<ModerationEvent>('events', G), []);
    assert.equal(f.discord.performed.length, 0);

    // Distinct image buffers so positive and negative have distinct sha256
    const negPng = await sharp({ create: { width: 4, height: 4, channels: 3, background: { r: 10, g: 120, b: 240 } } }).png().toBuffer();
    const negImage = await normalize(negPng);
    assert.notEqual(negImage.sha256, f.image.sha256);

    const posTest = await services.testRule(G, ADMIN, contentRule.id, f.image, true);
    assert.equal(posTest.predicted, true);
    const negTest = await services.testRule(G, ADMIN, contentRule.id, negImage, false);
    assert.equal(negTest.predicted, false);
    assert.equal(negTest.matches[0]!.content!.status, 'not_detected');

    // approveRule() accepts the benign no_visible_text negative sample!
    const approved = await services.approveRule(G, ADMIN, contentRule.id, 'Calibrated with benign non-text negative photo sample');
    assert.ok(approved.approval);
});

// ============================================================================
// 3. server/worker.ts (empty-caption image-only review flood fix)
// ============================================================================

test('worker skips evaluateText on empty-caption image-only messages without breaking unavailable-content or text-only abstention', async t => {
    const f = await fixture(t);
    const textRule = rule(f.ref, {
        type: 'text',
        referenceId: null,
        text: scamTextDef(),
        threshold: 0.9,
        action: 'warn',
    });
    const imageRule = rule(f.ref, {
        type: 'individual',
        threshold: 0.9,
        action: 'warn',
    });
    const sv = await f.store.getSettings(G);
    await f.store.putSettings(G, { ...sv.value, textModerationEnabled: true }, sv.revision);
    await enable(f, textRule);
    await enable(f, imageRule);

    // Benign image score so image rule doesn't trigger
    f.control.probability = 0.05;
    let evaluateTextCalls = 0;
    const origEvaluateText = f.services.evaluateText.bind(f.services);
    f.services.evaluateText = async (...args) => {
        evaluateTextCalls++;
        return origEvaluateText(...args);
    };

    const worker = new Worker(f.services, async () => f.image);

    // 1. Image-only posts with "" and "   " captions must NOT call evaluateText or open review events
    for (const [n, content] of [[1, ''], [2, '   \n\t ']] as const) {
        const m: ImageMessage = { ...message(n), content };
        f.discord.messages.set(m.messageId, m);
        await worker.ingest(m);
        const job = await f.store.claim();
        assert.ok(job);
        assert.equal(job.message.textDigest, undefined);
        await worker.process(job.message);
        await f.store.finish(job.id, null);
    }
    assert.equal(evaluateTextCalls, 0);
    assert.deepEqual(await f.store.all<ModerationEvent>('events', G), []);
    assert.equal(f.control.calls, 2); // image rule still evaluated both images

    // 2. Editing an empty-caption image post later to add a scam caption produces a distinct job and evaluates text
    f.control.probability = 0.99;
    const edited: ImageMessage = { ...message(1), content: 'Pay fee at https://scam.example/ to claim prize' };
    f.discord.messages.set(edited.messageId, edited);
    await worker.ingest(edited);
    const editedJob = await f.store.claim();
    assert.ok(editedJob, 'adding caption to previously empty-caption image post must enqueue new job');
    assert.equal(editedJob.message.textDigest, textDigest(edited.content));
    await worker.process(editedJob.message);
    await f.store.finish(editedJob.id, null);
    assert.equal(evaluateTextCalls, 1);

    // 3. When BOTH textModerationEnabled and a posting_message content rule are active:
    // ingest() keeps textDigest for caption-edit detection, while process() still skips evaluateText on empty-caption images.
    evaluateTextCalls = 0;
    let contentCalls = 0;
    const mixedJev = new JevClient((async (_url, init) => {
        const decoded = await decodeJevRequest(init);
        if (!decoded.contentType.toLowerCase().startsWith('multipart/')) {
            const req = decoded.request;
            return Response.json({
                model: req.model,
                usage: { input_tokens: 100, output_tokens: 0 },
                answers: Object.fromEntries(Object.entries(req.questions as Record<string, any>).map(([id, q]) => [
                    id,
                    q.type === 'noul'
                        ? { type: 'noul', noul: 0.96 }
                        : { type: 'choice', choice: 'solicitation', confidence: 1, probabilities: Object.fromEntries(Object.keys(q.criteria).map(k => [k, k === 'solicitation' ? 1 : 0])) },
                ])),
            });
        }
        const req = decoded.request;
        if ('primary' in req.questions) {
            contentCalls++;
            return Response.json(contentResponse(req, contentResult({ readability: 'no_visible_text', context: 'none', probability: 0.01, depictedProbability: 0.01, promotionProbability: 0.01 })));
        }
        return Response.json({ model: req.model, answers: { match: { type: 'noul', noul: 0.05 } }, usage: { input_tokens: 100, output_tokens: 0 } });
    }) as typeof fetch, async () => {});
    const mixedServices = new Services(f.store, f.objects, f.vault, mixedJev, f.discord);
    const origMixedEvalText = mixedServices.evaluateText.bind(mixedServices);
    mixedServices.evaluateText = async (...args) => {
        evaluateTextCalls++;
        return origMixedEvalText(...args);
    };
    const sv2 = await f.store.getSettings(G);
    await f.store.putSettings(G, { ...sv2.value, contentMessageContext: true }, sv2.revision);
    const postingContentRule = rule(f.ref, {
        type: 'content',
        referenceId: null,
        content: { ...scamContentDef(), contextSource: 'posting_message' },
        threshold: 0.7,
        action: 'warn',
    });
    await enable(f, postingContentRule);
    const mixedWorker = new Worker(mixedServices, async () => f.image);
    const m3: ImageMessage = { ...message(3), content: '' };
    f.discord.messages.set(m3.messageId, m3);
    await mixedWorker.ingest(m3);
    const job3 = await f.store.claim();
    assert.ok(job3);
    assert.equal(job3.message.textDigest, textDigest(''), 'posting_message rule keeps textDigest for edit detection');
    await mixedWorker.process(job3.message);
    await f.store.finish(job3.id, null);
    assert.equal(evaluateTextCalls, 0);
    assert.equal(contentCalls, 1);
    assert.equal((await f.store.all<ModerationEvent>('events', G)).filter(e => e.messageId === m3.messageId).length, 0);
    const evalsFor3 = (await f.store.all<Evaluation>('evaluations', G)).filter(e => e.messageId === m3.messageId);
    assert.ok(evalsFor3.every(e => e.attachmentId !== 'text'));

    // Later caption edit on m3 enqueues a distinct job and runs BOTH text and posting_message content evaluation
    const m3Edited: ImageMessage = { ...m3, content: 'Send recovery code now!' };
    f.discord.messages.set(m3Edited.messageId, m3Edited);
    await mixedWorker.ingest(m3Edited);
    const job3Edited = await f.store.claim();
    assert.ok(job3Edited);
    assert.notEqual(job3Edited.signature, job3.signature);
    await mixedWorker.process(job3Edited.message);
    await f.store.finish(job3Edited.id, null);
    assert.equal(evaluateTextCalls, 1);
    assert.equal(contentCalls, 2);

    // Disable posting_message content rule again for remaining sub-cases using f.services
    const storedPosting = (await f.store.get<Rule>('rules', G, postingContentRule.id))!;
    await f.store.put('rules', { ...storedPosting, enabled: false, revision: storedPosting.revision + 1 }, storedPosting.revision);

    // 4. Image message with content: undefined (unavailable / Message Content Intent missing) STILL calls evaluateText -> review
    evaluateTextCalls = 0;
    f.control.probability = 0.05;
    const mUnavailable: ImageMessage = { ...message(4) };
    delete mUnavailable.content;
    f.discord.messages.set(mUnavailable.messageId, mUnavailable);
    await worker.ingest(mUnavailable);
    const jobUnavail = await f.store.claim();
    assert.ok(jobUnavail);
    assert.equal(jobUnavail.message.textDigest, textDigest(undefined));
    await worker.process(jobUnavail.message);
    await f.store.finish(jobUnavail.id, null);
    assert.equal(evaluateTextCalls, 1);
    const unavailEvents = (await f.store.all<ModerationEvent>('events', G)).filter(e => e.messageId === mUnavailable.messageId);
    assert.equal(unavailEvents.length, 1);
    assert.equal(unavailEvents[0]!.intended, 'review');
    assert.equal(unavailEvents[0]!.reason, 'text_empty_or_unavailable');

    // 5. Text-only message with empty string STILL calls evaluateText -> insufficient_evidence review
    evaluateTextCalls = 0;
    const mTextOnlyEmpty: ImageMessage = { ...message(5), attachments: [], content: '' };
    f.discord.messages.set(mTextOnlyEmpty.messageId, mTextOnlyEmpty);
    await worker.ingest(mTextOnlyEmpty);
    const jobTextEmpty = await f.store.claim();
    assert.ok(jobTextEmpty);
    await worker.process(jobTextEmpty.message);
    await f.store.finish(jobTextEmpty.id, null);
    assert.equal(evaluateTextCalls, 1);
    const textEmptyEvents = (await f.store.all<ModerationEvent>('events', G)).filter(e => e.messageId === mTextOnlyEmpty.messageId);
    assert.equal(textEmptyEvents.length, 1);
    assert.equal(textEmptyEvents[0]!.intended, 'review');
    assert.equal(textEmptyEvents[0]!.reason, 'text_empty_or_unavailable');
});

// ============================================================================
// 4. server/policy.ts (uncertain band, fingerprints, verified tie-breaker)
// ============================================================================

test('resolvePolicy excludes blocked content and text candidates from uncertain review band while keeping unblocked uncertain matches', async t => {
    const f = await fixture(t);
    const settings = parseSettings({
        textModerationEnabled: true,
        uncertain: 'review',
        thresholds: { review: 0.7, timeout: 0.9, kick: 0.9, ban: 0.9 },
    });

    // Text rule with floor 0.90 and review threshold 0.70
    const tr = rule(f.ref, { type: 'text', referenceId: null, text: scamTextDef(), threshold: 0.9, action: 'timeout' });
    const textFp = fingerprint(tr, [], settings);
    for (const context of ['warning', 'reporting', 'education', 'quotation'] as const) {
        const excludedTextMatch: Match = {
            ruleId: tr.id,
            referenceId: null,
            provenance: 'text',
            probability: 0.80, // in [0.70, 0.90) uncertain band!
            verified: false,
            model: settings.model,
            attachmentId: 'text',
            policyFingerprint: textFp,
            text: {
                modality: 'text',
                promptVersion: TEXT_VERSION,
                definition: tr.text!,
                sampleSha256: 'a'.repeat(64),
                correlationId: 'c1',
                normalizationVersion: 'utf8-exact-v1',
                decision: { ruleRevision: 1, ruleThreshold: 0.9, actionFloor: 0.9, effectiveThreshold: 0.9, approvalFingerprint: null },
                eligible: false,
                status: 'not_detected',
                blockedReasons: ['promotion_not_established'],
                context,
                promotionProbability: 0.1,
                sufficientProbability: 0.99,
            },
        };
        assert.equal(resolvePolicy([tr], [excludedTextMatch], settings, []), null, `excluded text context ${context} must not leak into uncertain review`);
    }

    // Unblocked uncertain text match (blockedReasons: []) STILL routes to uncertain review
    const uncertainTextMatch: Match = {
        ruleId: tr.id,
        referenceId: null,
        provenance: 'text',
        probability: 0.80,
        verified: false,
        model: settings.model,
        attachmentId: 'text',
        policyFingerprint: textFp,
        text: {
            modality: 'text',
            promptVersion: TEXT_VERSION,
            definition: tr.text!,
            sampleSha256: 'b'.repeat(64),
            correlationId: 'c2',
            normalizationVersion: 'utf8-exact-v1',
            decision: { ruleRevision: 1, ruleThreshold: 0.9, actionFloor: 0.9, effectiveThreshold: 0.9, approvalFingerprint: null },
            eligible: false,
            status: 'not_detected',
            blockedReasons: [],
            context: 'solicitation',
            promotionProbability: 0.95,
            sufficientProbability: 0.99,
        },
    };
    const textUncertainDecision = resolvePolicy([tr], [uncertainTextMatch], settings, []);
    assert.equal(textUncertainDecision?.action, 'review');
    assert.equal(textUncertainDecision?.reason, 'uncertain');
    assert.equal(textUncertainDecision?.execute, false);

    // Content rule with floor 0.90 and review threshold 0.70
    const cr = rule(f.ref, { type: 'content', referenceId: null, content: scamContentDef(), threshold: 0.9, action: 'timeout' });
    const contentFp = fingerprint(cr, [], settings);
    const makeContentMatch = (attachmentId: string, probability: number, context: ContentResult['context'], blockedReasons: string[]): Match => ({
        ruleId: cr.id,
        referenceId: null,
        provenance: 'content',
        probability,
        verified: false,
        model: settings.model,
        attachmentId,
        policyFingerprint: contentFp,
        content: {
            decision: {
                ruleRevision: 1, ruleThreshold: 0.9, actionFloor: 0.9, effectiveThreshold: 0.9,
                action: 'timeout', priority: 0, automatic: true, secondVerification: false,
                deleteMessage: false, timeoutSeconds: 600, approvalFingerprint: null,
                globalEnforcement: false, highImpactEnabled: false, contextEnabled: false, uncertain: 'review',
            },
            definition: cr.content!,
            promptVersion: cr.content!.version,
            correlationId: 'c3',
            contextSource: 'image_only',
            contextSha256: null,
            sampleSha256: 'c'.repeat(64),
            normalizationVersion: 'jpeg-768-v1',
            readability: 'readable',
            context,
            depictedProbability: probability,
            promotionProbability: blockedReasons.length ? 0.1 : 0.95,
            signals: {},
            eligible: false,
            status: 'not_detected',
            blockedReasons,
        },
    });

    for (const context of ['warning', 'reporting', 'education', 'quotation', 'satire'] as const) {
        const excluded = makeContentMatch('att1', 0.80, context, ['promotion_not_established']);
        assert.equal(resolvePolicy([cr], [excluded], settings, []), null, `excluded content context ${context} must not leak into uncertain review`);
    }

    // Unblocked uncertain content match STILL goes to uncertain review, and a higher-probability blocked reporting attachment cannot hide it
    const blockedHigher = makeContentMatch('att-report', 0.88, 'reporting', ['promotion_not_established']);
    const unblockedLower = makeContentMatch('att-uncertain', 0.78, 'solicitation', []);
    const mixedDecision = resolvePolicy([cr], [blockedHigher, unblockedLower], settings, []);
    assert.equal(mixedDecision?.action, 'review');
    assert.equal(mixedDecision?.reason, 'uncertain');
    assert.equal(mixedDecision?.match.attachmentId, 'att-uncertain');
});

test('fingerprint excludes enabled, canonicalizes all rule types across key reorderings, and preserves disabled-rule calibration on enable', async t => {
    const f = await fixture(t);
    const settings = parseSettings({ textModerationEnabled: true, anyImageEnabled: true });

    const rules: Rule[] = [
        rule(f.ref, { type: 'individual', enabled: false }),
        rule(f.ref, { type: 'group', referenceId: null, groupId: '11111111-1111-4111-8111-111111111111', enabled: false }),
        rule(f.ref, { type: 'any_match', referenceId: null, enabled: false }),
        rule(f.ref, { type: 'any_image', referenceId: null, enabled: false }),
        rule(f.ref, { type: 'content', referenceId: null, content: scamContentDef(), enabled: false }),
        rule(f.ref, { type: 'text', referenceId: null, text: scamTextDef(), enabled: false }),
    ];

    for (const r of rules) {
        const fpDisabled = fingerprint(r, [f.ref], settings);
        const fpEnabled = fingerprint({ ...r, enabled: true }, [f.ref], settings);
        assert.equal(fpDisabled, fpEnabled, `enabled must not invalidate fingerprint for rule type ${r.type}`);

        // Survives deep JSON key reordering (e.g., MySQL JSON columns) for ALL rule types
        const fpReordered = fingerprint(reverseKeys(r), [reverseKeys(f.ref)], reverseKeys(settings));
        assert.equal(fpDisabled, fpReordered, `reordered JSON keys must preserve fingerprint for rule type ${r.type}`);

        // Material changes (such as automatic) still invalidate fingerprint
        assert.notEqual(fingerprint({ ...r, automatic: !r.automatic }, [f.ref], settings), fpDisabled, `automatic must stay in fingerprint for ${r.type}`);
    }

    // End-to-end onboarding workflow: calibrate a DISABLED image rule, then enable it and approve it
    const sv = await f.store.getSettings(G);
    await f.store.putSettings(G, { ...sv.value, channels: [CHANNEL], textModerationEnabled: true }, sv.revision);

    const disabledImageRule = rule(f.ref, { enabled: false, action: 'warn', threshold: 0.7 });
    await f.store.put('rules', disabledImageRule, 0);

    const negPng = await sharp({ create: { width: 4, height: 4, channels: 3, background: { r: 50, g: 200, b: 80 } } }).png().toBuffer();
    const negImg = await normalize(negPng);

    f.control.probability = 0.95;
    const imgPos = await f.services.testRule(G, ADMIN, disabledImageRule.id, f.image, true);
    assert.equal(imgPos.matches[0]!.policyFingerprint, imgPos.fingerprint);
    f.control.probability = 0.05;
    const imgNeg = await f.services.testRule(G, ADMIN, disabledImageRule.id, negImg, false);
    assert.equal(imgNeg.matches[0]!.policyFingerprint, imgNeg.fingerprint);

    // Enable the rule before calling approveRule() -> disabled-rule calibration trials remain valid!
    const enabledImageRule: Rule = { ...disabledImageRule, enabled: true, revision: 2 };
    await f.store.put('rules', enabledImageRule, 1);
    const approvedImage = await f.services.approveRule(G, ADMIN, enabledImageRule.id, 'Approved after disabled-rule calibration workflow');
    assert.equal(approvedImage.approval?.fingerprint, fingerprint(enabledImageRule, [f.ref], (await f.store.getSettings(G)).value));

    // Same disabled-rule calibration workflow for text rules
    const disabledTextRule = rule(f.ref, { type: 'text', referenceId: null, text: scamTextDef(), enabled: false, action: 'warn', threshold: 0.7 });
    await f.store.put('rules', disabledTextRule, 0);
    f.control.probability = 0.95;
    const txtPos = await f.services.testTextRule(G, ADMIN, disabledTextRule.id, 'Pay fee to claim guaranteed prize', true);
    const trialsBefore = (await f.store.all<Calibration>('calibrations', G)).filter(c => c.ruleId === disabledTextRule.id);
    assert.equal(txtPos.matches[0]!.policyFingerprint, trialsBefore[0]!.fingerprint);
    f.control.probability = 0.05;
    await f.services.testTextRule(G, ADMIN, disabledTextRule.id, 'Normal community greeting', false);

    const enabledTextRule: Rule = { ...disabledTextRule, enabled: true, revision: 2 };
    await f.store.put('rules', enabledTextRule, 1);
    const approvedText = await f.services.approveRule(G, ADMIN, enabledTextRule.id, 'Approved text rule after disabled-rule calibration');
    assert.equal(approvedText.approval?.fingerprint, fingerprint(enabledTextRule, [f.ref], (await f.store.getSettings(G)).value));
});

test('resolvePolicy preserves conservative verification tie-breaker on exact match ties regardless of input order', async t => {
    const f = await fixture(t);
    const r = rule(f.ref, { action: 'ban', secondVerification: true, threshold: 0.9 });
    const s = await enable(f, r);
    const unverified: Match = { ruleId: r.id, referenceId: f.ref.id, probability: 0.99, verified: false, model: s.model, attachmentId: 'att-1' };
    const verified: Match = { ...unverified, verified: true };

    const d1 = resolvePolicy([r], [unverified, verified], s, [f.ref]);
    const d2 = resolvePolicy([r], [verified, unverified], s, [f.ref]);
    assert.equal(d1?.match.verified, false);
    assert.equal(d1?.execute, false);
    assert.equal(d1?.reason, 'verification_required');
    assert.deepEqual(d2?.match, unverified);
    assert.equal(d2?.execute, false);
    assert.equal(d2?.reason, 'verification_required');
});

// ============================================================================
// 5. shared/text.ts (parseText placeholder validation)
// ============================================================================

test('parseText rejects REPLACE placeholders across all policy text fields without false-blocking mid-sentence REPLACE', () => {
    // Unconfigured starters with configured: false remain valid
    for (const starter of TEXT_STARTERS) {
        assert.deepEqual(parseText(starter.definition), starter.definition);
    }

    // text_custom with positive customized but negative still at starter placeholder MUST fail when configured: true
    const customOnlyPositive = {
        ...customTextDef(),
        positive: 'Solicitation of unauthorized account trades.',
        configured: true,
    };
    assert.throws(() => parseText(customOnlyPositive), /text_policy_configuration_required/);

    // Every policy text field rejects leading REPLACE / REPLACE_ placeholders (with or without leading spaces)
    const baseConfigured: TextDefinition = {
        ...customTextDef(),
        question: 'Does this message offer unauthorized account trades?',
        positive: 'Explicit offers to trade or sell accounts.',
        negative: 'Discussion of account security or official support.',
        exceptions: 'Exclude warnings, reports, and quotations.',
        contextRequirements: 'Use only this message.',
        configured: true,
    };
    assert.deepEqual(parseText(baseConfigured), baseConfigured);

    for (const field of ['question', 'positive', 'negative', 'exceptions', 'contextRequirements'] as const) {
        for (const bad of ['REPLACE with concrete criteria', '  REPLACE: fill me in', 'REPLACE_ME with criteria', 'REPLACE']) {
            assert.throws(
                () => parseText({ ...baseConfigured, [field]: bad }),
                /text_policy_configuration_required/,
                `field=${field} value=${bad}`,
            );
        }
    }

    // Legitimate policies using the word "REPLACE" mid-sentence or "REPLACEMENT" / lowercase "Replace" MUST pass!
    for (const good of [
        'Messages instructing users to REPLACE their 2FA recovery email with an attacker address.',
        'REPLACEMENT credential offers sent via unsolicited links.',
        'Replace-account scams soliciting login details.',
    ]) {
        const parsed = parseText({ ...baseConfigured, positive: good, negative: `Legitimate discussion: ${good}` });
        assert.equal(parsed.positive, good);
    }
});
