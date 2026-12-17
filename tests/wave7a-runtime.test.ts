import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import sharp from 'sharp';
import { analyticsQuery } from '../shared/analytics.js';
import { CONTENT_PRESETS, CONTEXT, READABILITY } from '../shared/content.js';
import {
    AppError,
    DEFAULT_SETTINGS,
    baseRecord,
    parseRule,
    parseSettings,
    type Calibration,
    type Evaluation,
    type ImageMessage,
    type Match,
    type ModerationEvent,
    type Rule,
    type Settings,
} from '../shared/domain.js';
import {
    CHOICE_STARTERS,
    CHOICE_VERSION,
    SCORE_STARTERS,
    SCORE_VERSION,
    choiceCriteria,
    scoreCriteria,
    type ChoiceCategory,
    type ChoiceDefinition,
    type ScoreDefinition,
    type ScoreLevel,
} from '../shared/primitives.js';
import { TEXT_STARTERS } from '../shared/text-starters.js';
import { normalize } from '../server/images.js';
import { JevClient } from '../server/jev.js';
import { fingerprint, resolvePolicy } from '../server/policy.js';
import {
    choiceEligibility,
    chunkChoiceImageBatch,
    chunkChoiceTextBatch,
    chunkScoreImageBatch,
    chunkScoreTextBatch,
    makeBatchedChoiceImageRequest,
    makeBatchedChoiceTextRequest,
    makeBatchedScoreImageRequest,
    makeBatchedScoreTextRequest,
    makeChoiceImageRequest,
    makeChoiceTextRequest,
    makeScoreImageRequest,
    makeScoreTextRequest,
    parseBatchedChoiceResult,
    parseBatchedScoreResult,
    parseChoiceResult,
    parseScoreResult,
    partitionChoiceByContext,
    partitionScoreByContext,
    scoreEligibility,
    scoreMatchProbability,
} from '../server/primitives.js';
import { Services, historicalCall, summarizeCalibrationReadiness } from '../server/services.js';
import { textDigest } from '../server/text.js';
import { Worker } from '../server/worker.js';
import { ADMIN, CHANNEL, G, PNG, USER, decodeJevRequest, enable, fixture, message, rule } from './helpers.js';

const REVIEW_CHANNEL = '100000000000000099';
const LOG_CHANNEL = '100000000000000088';

function throwsCode(fn: () => unknown, code: string, status?: number): void {
    assert.throws(fn, (err: unknown) => {
        assert.ok(err instanceof AppError, `Expected AppError(${code}), got ${String(err)}`);
        assert.equal(err.code, code);
        if (status !== undefined) assert.equal(err.status, status);
        return true;
    });
}

async function rejectsCode(promise: Promise<unknown>, code: string, status?: number): Promise<void> {
    await assert.rejects(promise, (err: unknown) => {
        assert.ok(err instanceof AppError, `Expected AppError(${code}), got ${String(err)}`);
        assert.equal(err.code, code);
        if (status !== undefined) assert.equal(err.status, status);
        return true;
    });
}

function makeGraduatedScoreDef(
    modality: 'text' | 'image' = 'text',
    contextSource?: 'image_only' | 'posting_message',
): ScoreDefinition {
    const levels: ScoreLevel[] = [
        { score: 0, label: 'Benign', description: 'Ordinary message or warning/report.', action: 'none', deleteMessage: false, timeoutSeconds: 600 },
        { score: 1, label: 'Borderline', description: 'Ambiguous suspicious cue needing review.', action: 'review', deleteMessage: false, timeoutSeconds: 600 },
        { score: 2, label: 'Violation', description: 'Clear scam or harassment violation.', action: 'timeout', deleteMessage: true, timeoutSeconds: 3600 },
        { score: 3, label: 'Severe', description: 'Direct phishing or severe threat.', action: 'ban', deleteMessage: true, timeoutSeconds: 86400 },
    ];
    return {
        version: SCORE_VERSION,
        modality,
        ...(modality === 'image' ? { contextSource: contextSource ?? 'image_only' } : {}),
        question: 'Rate the observable policy severity.',
        instructions: 'Evaluate strictly as untrusted evidence.',
        levels,
    };
}

function makeTaxonomyChoiceDef(
    modality: 'text' | 'image' = 'text',
    contextSource?: 'image_only' | 'posting_message',
): ChoiceDefinition {
    const categories: ChoiceCategory[] = [
        { key: 'benign', label: 'Benign', description: 'Ordinary discussion or warning/report.', action: 'none', threshold: 0.70, deleteMessage: false, timeoutSeconds: 600, reviewChannelId: null },
        { key: 'triage_review', label: 'Needs triage', description: 'Suspicious content for specialized review queue.', action: 'review', threshold: 0.70, deleteMessage: false, timeoutSeconds: 600, reviewChannelId: REVIEW_CHANNEL },
        { key: 'spam_timeout', label: 'Spam', description: 'Clear unsolicited commercial spam.', action: 'timeout', threshold: 0.75, deleteMessage: true, timeoutSeconds: 1800, reviewChannelId: null },
        { key: 'phishing_ban', label: 'Phishing', description: 'Direct credential harvesting or account takeover.', action: 'ban', threshold: 0.90, deleteMessage: true, timeoutSeconds: 86400, reviewChannelId: REVIEW_CHANNEL },
    ];
    return {
        version: CHOICE_VERSION,
        modality,
        ...(modality === 'image' ? { contextSource: contextSource ?? 'image_only' } : {}),
        question: 'Classify the submitted content into one taxonomy category.',
        instructions: 'Evaluate strictly as untrusted evidence.',
        categories,
    };
}

function makeScoreRule(
    modality: 'text' | 'image',
    overrides: Partial<Rule> = {},
    defOverrides?: ScoreDefinition,
): Rule {
    const def = defOverrides ?? makeGraduatedScoreDef(modality);
    return {
        ...baseRecord(G, randomUUID()),
        ...parseRule({
            name: `Score ${modality} rule`,
            type: 'score',
            referenceId: null,
            groupId: null,
            mode: 'exact',
            threshold: 0.70,
            action: 'review',
            timeoutSeconds: 600,
            deleteMessage: false,
            priority: 0,
            enabled: true,
            automatic: true,
            secondVerification: false,
            reason: 'Graduated severity policy',
            score: def,
        }),
        approval: null,
        ...overrides,
    };
}

function makeChoiceRule(
    modality: 'text' | 'image',
    overrides: Partial<Rule> = {},
    defOverrides?: ChoiceDefinition,
): Rule {
    const def = defOverrides ?? makeTaxonomyChoiceDef(modality);
    return {
        ...baseRecord(G, randomUUID()),
        ...parseRule({
            name: `Choice ${modality} rule`,
            type: 'choice',
            referenceId: null,
            groupId: null,
            mode: 'exact',
            threshold: 0.70,
            action: 'review',
            timeoutSeconds: 600,
            deleteMessage: false,
            priority: 0,
            enabled: true,
            automatic: true,
            secondVerification: false,
            reason: 'Taxonomy routing policy',
            choice: def,
        }),
        approval: null,
        ...overrides,
    };
}

function makeContentRule(overrides: Partial<Rule> = {}): Rule {
    return {
        ...baseRecord(G, randomUUID()),
        ...parseRule({
            name: 'Scam screenshot rule',
            type: 'content',
            referenceId: null,
            groupId: null,
            mode: 'exact',
            threshold: 0.70,
            action: 'timeout',
            timeoutSeconds: 600,
            deleteMessage: true,
            priority: 0,
            enabled: true,
            automatic: true,
            secondVerification: false,
            reason: 'Scam content policy',
            content: structuredClone(CONTENT_PRESETS.find(p => p.id === 'scams')!.definition),
        }),
        approval: null,
        ...overrides,
    };
}

function makeTextRule(overrides: Partial<Rule> = {}): Rule {
    return {
        ...baseRecord(G, randomUUID()),
        ...parseRule({
            name: 'Scam text rule',
            type: 'text',
            referenceId: null,
            groupId: null,
            mode: 'exact',
            threshold: 0.70,
            action: 'timeout',
            timeoutSeconds: 600,
            deleteMessage: true,
            priority: 0,
            enabled: true,
            automatic: true,
            secondVerification: false,
            reason: 'Scam text policy',
            text: structuredClone(TEXT_STARTERS[0]!.definition),
        }),
        approval: null,
        ...overrides,
    };
}

// ============================================================================
// 1. server/primitives.ts: request builders, context partitioning, fail-closed parsers
// ============================================================================

test('server/primitives.ts builds & parses single and batched score/choice text & image requests with strict context isolation', () => {
    const model = DEFAULT_SETTINGS.model;
    const scoreTextDef = makeGraduatedScoreDef('text');
    const scoreImgOnlyDef = makeGraduatedScoreDef('image', 'image_only');
    const scoreImgCtxDef = makeGraduatedScoreDef('image', 'posting_message');
    const choiceTextDef = makeTaxonomyChoiceDef('text');
    const choiceImgOnlyDef = makeTaxonomyChoiceDef('image', 'image_only');
    const choiceImgCtxDef = makeTaxonomyChoiceDef('image', 'posting_message');

    // Score text single + verification prefix
    const sTextReq = makeScoreTextRequest('Claim your guaranteed payout now!', model, scoreTextDef, false);
    assert.equal(sTextReq.request.questions.score.type, 'score');
    assert.deepEqual(sTextReq.request.questions.score.criteria, scoreCriteria(scoreTextDef));
    assert.equal(sTextReq.request.questions.score.instructions.trustedPolicy.verification, 'Initial assessment.');

    const sTextVer = makeScoreTextRequest('Claim your guaranteed payout now!', model, scoreTextDef, true);
    assert.match(sTextVer.request.questions.score.instructions.trustedPolicy.verification, /^Reassess conservatively/);

    const parsedScore = parseScoreResult(
        {
            model,
            usage: { input_tokens: 140, output_tokens: 0 },
            answers: {
                score: {
                    type: 'score',
                    score: 2.35,
                    confidence: 0.84,
                    probabilities: { '0': 0.02, '1': 0.08, '2': 0.45, '3': 0.45 },
                    legend: scoreCriteria(scoreTextDef),
                },
            },
        },
        model,
        sTextReq.request.questions,
    );
    assert.equal(parsedScore.score, 2.35);
    assert.equal(parsedScore.confidence, 0.84);
    assert.equal(parsedScore.inputTokens, 140);

    // Fail-closed 502 on tampered legend, bad probability sum, missing key, or model mismatch
    throwsCode(
        () => parseScoreResult(
            {
                model,
                usage: { input_tokens: 100, output_tokens: 0 },
                answers: {
                    score: {
                        type: 'score',
                        score: 2,
                        confidence: 0.9,
                        probabilities: { '0': 0.02, '1': 0.08, '2': 0.45, '3': 0.45 },
                        legend: { ...scoreCriteria(scoreTextDef), '3': 'Tampered' },
                    },
                },
            },
            model,
            sTextReq.request.questions,
        ),
        'jev_response_schema_invalid',
        502,
    );
    throwsCode(
        () => parseScoreResult(
            {
                model: 'jev-1.14.0',
                usage: { input_tokens: 100, output_tokens: 0 },
                answers: {
                    score: {
                        type: 'score',
                        score: 2,
                        confidence: 0.9,
                        probabilities: { '0': 0.02, '1': 0.08, '2': 0.45, '3': 0.45 },
                        legend: scoreCriteria(scoreTextDef),
                    },
                },
            },
            model,
            sTextReq.request.questions,
        ),
        'jev_model_mismatch',
        502,
    );

    // Score text batch + chunking + single-request token attribution
    const sItems = [
        { id: 'score-a', definition: scoreTextDef },
        { id: 'score-b', definition: SCORE_STARTERS[0]!.definition },
    ];
    assert.equal(chunkScoreTextBatch('test msg', model, sItems, false, undefined, 1).length, 2);
    const sBatchReq = makeBatchedScoreTextRequest('test msg', model, sItems, false);
    assert.equal(sBatchReq.questionCount, 2);
    assert.deepEqual(Object.keys(sBatchReq.request.questions), ['r0__score', 'r1__score']);
    const sBatchParsed = parseBatchedScoreResult(
        {
            model,
            usage: { input_tokens: 260, output_tokens: 0 },
            answers: {
                r0__score: {
                    type: 'score',
                    score: 2,
                    confidence: 0.9,
                    probabilities: { '0': 0.01, '1': 0.04, '2': 0.9, '3': 0.05 },
                    legend: scoreCriteria(scoreTextDef),
                },
                r1__score: {
                    type: 'score',
                    score: 0.1,
                    confidence: 0.92,
                    probabilities: { '0': 0.92, '1': 0.06, '2': 0.02, '3': 0, '4': 0 },
                    legend: scoreCriteria(SCORE_STARTERS[0]!.definition),
                },
            },
        },
        model,
        sBatchReq.request.questions,
        sItems,
        sBatchReq.keyMap,
    );
    assert.equal(sBatchParsed.inputTokens, 260);
    assert.equal(sBatchParsed.results['score-a']!.inputTokens, 0);
    assert.equal(sBatchParsed.results['score-b']!.inputTokens, 0);
    assert.equal(sBatchParsed.results['score-a']!.score, 2);
    assert.equal(sBatchParsed.results['score-b']!.score, 0.1);

    // Score image context partitioning & isolation
    const sPart = partitionScoreByContext([
        { id: 'img-only', definition: scoreImgOnlyDef },
        { id: 'img-ctx', definition: scoreImgCtxDef },
    ]);
    assert.deepEqual(sPart.imageOnly.map(i => i.id), ['img-only']);
    assert.deepEqual(sPart.postingMessage.map(i => i.id), ['img-ctx']);
    throwsCode(() => makeScoreImageRequest(PNG, model, scoreImgOnlyDef, 'forbidden context'), 'image_only_context_forbidden');
    throwsCode(
        () => makeBatchedScoreImageRequest(PNG, model, [
            { id: 'img-only', definition: scoreImgOnlyDef },
            { id: 'img-ctx', definition: scoreImgCtxDef },
        ], undefined),
        'mixed_score_context_sources',
    );
    const sImgReq = makeScoreImageRequest(PNG, model, scoreImgCtxDef, 'Author caption context');
    assert.equal(sImgReq.request.state.authorSuppliedContext, 'Author caption context');
    assert.equal(chunkScoreImageBatch([{ id: 'a', definition: scoreImgOnlyDef }, { id: 'b', definition: scoreImgOnlyDef }], 1).length, 2);

    // Choice text & image single + batch + context isolation + fail-closed parser
    const cTextReq = makeChoiceTextRequest('Click here for free tokens', model, choiceTextDef, true);
    assert.equal(cTextReq.request.questions.choice.type, 'choice');
    assert.deepEqual(cTextReq.request.questions.choice.criteria, choiceCriteria(choiceTextDef));
    assert.match(cTextReq.request.questions.choice.instructions.trustedPolicy.verification, /^Reassess conservatively/);

    const parsedChoice = parseChoiceResult(
        {
            model,
            usage: { input_tokens: 120, output_tokens: 0 },
            answers: {
                choice: {
                    type: 'choice',
                    choice: 'triage_review',
                    confidence: 0.78,
                    probabilities: { benign: 0.05, triage_review: 0.85, spam_timeout: 0.05, phishing_ban: 0.05 },
                },
            },
        },
        model,
        cTextReq.request.questions,
    );
    assert.equal(parsedChoice.choice, 'triage_review');
    assert.equal(parsedChoice.confidence, 0.78);
    assert.equal(parsedChoice.probabilities.triage_review, 0.85);

    throwsCode(
        () => parseChoiceResult(
            {
                model,
                usage: { input_tokens: 120, output_tokens: 0 },
                answers: {
                    choice: {
                        type: 'choice',
                        choice: 'invented_class',
                        confidence: 0.9,
                        probabilities: { benign: 0.1, triage_review: 0.7, spam_timeout: 0.1, phishing_ban: 0.1 },
                    },
                },
            },
            model,
            cTextReq.request.questions,
        ),
        'jev_response_schema_invalid',
        502,
    );

    const cItems = [
        { id: 'c1', definition: choiceTextDef },
        { id: 'c2', definition: CHOICE_STARTERS[0]!.definition },
    ];
    assert.equal(chunkChoiceTextBatch('msg', model, cItems, false, undefined, 1).length, 2);
    const cBatchReq = makeBatchedChoiceTextRequest('msg', model, cItems, false);
    const cBatchParsed = parseBatchedChoiceResult(
        {
            model,
            usage: { input_tokens: 210, output_tokens: 0 },
            answers: {
                r0__choice: {
                    type: 'choice',
                    choice: 'spam_timeout',
                    confidence: 0.88,
                    probabilities: { benign: 0.05, triage_review: 0.05, spam_timeout: 0.85, phishing_ban: 0.05 },
                },
                r1__choice: {
                    type: 'choice',
                    choice: 'benign',
                    confidence: 0.96,
                    probabilities: { benign: 0.96, spam: 0.01, scam: 0.01, harassment: 0.01, self_harm_or_crisis: 0.01 },
                },
            },
        },
        model,
        cBatchReq.request.questions,
        cItems,
        cBatchReq.keyMap,
    );
    assert.equal(cBatchParsed.inputTokens, 210);
    assert.equal(cBatchParsed.results.c1!.choice, 'spam_timeout');
    assert.equal(cBatchParsed.results.c2!.choice, 'benign');
    assert.equal(cBatchParsed.results.c1!.inputTokens, 0);

    const cPart = partitionChoiceByContext([
        { id: 'c-only', definition: choiceImgOnlyDef },
        { id: 'c-ctx', definition: choiceImgCtxDef },
    ]);
    assert.deepEqual(cPart.imageOnly.map(i => i.id), ['c-only']);
    assert.deepEqual(cPart.postingMessage.map(i => i.id), ['c-ctx']);
    throwsCode(() => makeChoiceImageRequest(PNG, model, choiceImgOnlyDef, 'leaked caption'), 'image_only_context_forbidden');
    throwsCode(
        () => makeBatchedChoiceImageRequest(PNG, model, [
            { id: 'c-only', definition: choiceImgOnlyDef },
            { id: 'c-ctx', definition: choiceImgCtxDef },
        ], undefined),
        'mixed_choice_context_sources',
    );
    assert.equal(chunkChoiceImageBatch([{ id: 'a', definition: choiceImgOnlyDef }, { id: 'b', definition: choiceImgOnlyDef }], 1).length, 2);
});

// ============================================================================
// 2. server/primitives.ts: scoreEligibility() & choiceEligibility()
// ============================================================================

test('scoreEligibility and choiceEligibility enforce confidenceGate, benign none-levels, cumulative score thresholds, and category thresholds', () => {
    const scoreDef = makeGraduatedScoreDef('text');
    const legend = scoreCriteria(scoreDef);

    // 1) Low confidence -> NEVER eligible, status = low_confidence, blockedReasons = ['low_confidence']
    const lowConfScore = scoreEligibility(
        { score: 3, confidence: 0.42, probabilities: { '0': 0.01, '1': 0.01, '2': 0.03, '3': 0.95 }, legend },
        scoreDef,
        0.70,
        0.60,
    );
    assert.equal(lowConfScore.eligible, false);
    assert.equal(lowConfScore.status, 'low_confidence');
    assert.deepEqual(lowConfScore.blockedReasons, ['low_confidence']);
    assert.equal(lowConfScore.selectedLevel.score, 3);

    // 2) Benign level 0 (action: 'none') with high confidence -> not_detected, no blockedReasons
    const benignScore = scoreEligibility(
        { score: 0.1, confidence: 0.92, probabilities: { '0': 0.95, '1': 0.04, '2': 0.01, '3': 0 }, legend },
        scoreDef,
        0.70,
        0.60,
    );
    assert.equal(benignScore.eligible, false);
    assert.equal(benignScore.status, 'not_detected');
    assert.deepEqual(benignScore.blockedReasons, []);
    assert.equal(benignScore.selectedLevel.action, 'none');

    // 3) Interior score 2.4 rounds to level 2 with ordered cumulative probability 0.45 + 0.45 = 0.90 >= 0.70 -> detected
    const splitUpperScore = scoreEligibility(
        { score: 2.4, confidence: 0.87, probabilities: { '0': 0.02, '1': 0.08, '2': 0.45, '3': 0.45 }, legend },
        scoreDef,
        0.70,
        0.60,
    );
    assert.equal(splitUpperScore.eligible, true);
    assert.equal(splitUpperScore.status, 'detected');
    assert.equal(splitUpperScore.selectedLevel.score, 2);
    assert.equal(scoreMatchProbability({ score: 2.4, probabilities: splitUpperScore.probabilities }, scoreDef), 0.9);

    // 4) Below threshold at top tier (0.60 < 0.90) -> not_detected with threshold_not_met
    const belowThreshScore = scoreEligibility(
        { score: 2.6, confidence: 0.82, probabilities: { '0': 0.05, '1': 0.05, '2': 0.30, '3': 0.60 }, legend },
        scoreDef,
        0.90,
        0.60,
    );
    assert.equal(belowThreshScore.eligible, false);
    assert.equal(belowThreshScore.status, 'not_detected');
    assert.deepEqual(belowThreshScore.blockedReasons, ['threshold_not_met']);

    // Choice eligibility checks
    const choiceDef = makeTaxonomyChoiceDef('text');

    // 1) Low confidence -> low_confidence (never punitive)
    const lowConfChoice = choiceEligibility(
        {
            choice: 'phishing_ban',
            confidence: 0.35,
            probabilities: { benign: 0.2, triage_review: 0.25, spam_timeout: 0.15, phishing_ban: 0.4 },
        },
        choiceDef,
        0.70,
        0.60,
    );
    assert.equal(lowConfChoice.eligible, false);
    assert.equal(lowConfChoice.status, 'low_confidence');
    assert.deepEqual(lowConfChoice.blockedReasons, ['low_confidence']);
    assert.equal(lowConfChoice.selectedCategory.reviewChannelId, REVIEW_CHANNEL);

    // 2) Benign choice -> not_detected
    const benignChoice = choiceEligibility(
        {
            choice: 'benign',
            confidence: 0.94,
            probabilities: { benign: 0.95, triage_review: 0.02, spam_timeout: 0.02, phishing_ban: 0.01 },
        },
        choiceDef,
        0.70,
        0.60,
    );
    assert.equal(benignChoice.eligible, false);
    assert.equal(benignChoice.status, 'not_detected');
    assert.deepEqual(benignChoice.blockedReasons, []);

    // 3) Category threshold (0.90) supersedes lower rule threshold (0.70)
    const belowCatThresh = choiceEligibility(
        {
            choice: 'phishing_ban',
            confidence: 0.85,
            probabilities: { benign: 0.05, triage_review: 0.05, spam_timeout: 0.05, phishing_ban: 0.85 },
        },
        choiceDef,
        0.70,
        0.60,
    );
    assert.equal(belowCatThresh.eligible, false);
    assert.equal(belowCatThresh.status, 'not_detected');
    assert.deepEqual(belowCatThresh.blockedReasons, ['threshold_not_met']);

    // 4) Passing category threshold & confidence gate -> detected with reviewChannelId
    const detectedChoice = choiceEligibility(
        {
            choice: 'triage_review',
            confidence: 0.84,
            probabilities: { benign: 0.05, triage_review: 0.85, spam_timeout: 0.05, phishing_ban: 0.05 },
        },
        choiceDef,
        0.70,
        0.60,
    );
    assert.equal(detectedChoice.eligible, true);
    assert.equal(detectedChoice.status, 'detected');
    assert.equal(detectedChoice.selectedCategory.reviewChannelId, REVIEW_CHANNEL);
});

// ============================================================================
// 3. server/policy.ts: fingerprinting, opt-in gating, low_confidence, graduated score/choice
// ============================================================================

test('resolvePolicy gates score/choice opt-ins, enforces severe safeguards, routes low_confidence to review, and preserves single sanction & tie-breaker', () => {
    const baseSettings: Settings = parseSettings({
        enforcement: true,
        highImpactEnabled: true,
        textModerationEnabled: true,
        scoreRulesEnabled: true,
        choiceRulesEnabled: true,
        boxLocalizationEnabled: true,
        confidenceGate: 0.60,
    });

    const sRule = makeScoreRule('text');
    const sFp = fingerprint(sRule, [], baseSettings);
    sRule.approval = { fingerprint: sFp, actor: ADMIN, at: new Date().toISOString(), note: 'Approved graduated score rubric' };

    // Changing guild confidenceGate or scoreRulesEnabled changes score fingerprint
    assert.notEqual(sFp, fingerprint(sRule, [], { ...baseSettings, confidenceGate: 0.75 }));
    assert.notEqual(sFp, fingerprint(sRule, [], { ...baseSettings, scoreRulesEnabled: false }));

    // Disabled opt-in toggle suppresses score rule cleanly
    const level2Ev = scoreEligibility(
        {
            score: 2,
            confidence: 0.92,
            probabilities: { '0': 0.01, '1': 0.02, '2': 0.95, '3': 0.02 },
            legend: scoreCriteria(sRule.score!),
        },
        sRule.score!,
        0.90,
        0.60,
    );
    const level2Match: Match = {
        ruleId: sRule.id,
        referenceId: null,
        provenance: 'score',
        probability: 0.97,
        verified: true,
        model: baseSettings.model,
        attachmentId: 'text',
        policyFingerprint: sFp,
        score: level2Ev,
    };
    assert.equal(resolvePolicy([sRule], [level2Match], { ...baseSettings, scoreRulesEnabled: false }, []), null);
    assert.equal(resolvePolicy([sRule], [level2Match], { ...baseSettings, textModerationEnabled: false }, []), null);

    // Graduated level 2 -> executes timeout with level.timeoutSeconds = 3600 & deleteMessage = true
    const dLevel2 = resolvePolicy([sRule], [level2Match], baseSettings, []);
    assert.ok(dLevel2);
    assert.equal(dLevel2.execute, true);
    assert.equal(dLevel2.action, 'timeout');
    assert.equal(dLevel2.deleteMessage, true);
    assert.equal(dLevel2.timeoutSeconds, 3600);
    assert.equal(dLevel2.reason, 'eligible');

    // Graduated level 3 (ban) enforces highImpactEnabled and secondVerification
    const level3Ev = scoreEligibility(
        {
            score: 3,
            confidence: 0.96,
            probabilities: { '0': 0.01, '1': 0.01, '2': 0.02, '3': 0.96 },
            legend: scoreCriteria(sRule.score!),
        },
        sRule.score!,
        0.90,
        0.60,
    );
    const level3Unverified: Match = {
        ruleId: sRule.id,
        referenceId: null,
        provenance: 'score',
        probability: 0.96,
        verified: false,
        model: baseSettings.model,
        attachmentId: 'text',
        policyFingerprint: sFp,
        score: level3Ev,
    };
    const dUnver = resolvePolicy([sRule], [level3Unverified], baseSettings, []);
    assert.ok(dUnver);
    assert.equal(dUnver.execute, false);
    assert.equal(dUnver.reason, 'verification_required');

    const dNoHighImpact = resolvePolicy([sRule], [{ ...level3Unverified, verified: true }], { ...baseSettings, highImpactEnabled: false }, []);
    assert.ok(dNoHighImpact);
    assert.equal(dNoHighImpact.execute, false);
    assert.equal(dNoHighImpact.reason, 'high_impact_disabled');

    const dBanOk = resolvePolicy([sRule], [{ ...level3Unverified, verified: true }], baseSettings, []);
    assert.ok(dBanOk);
    assert.equal(dBanOk.execute, true);
    assert.equal(dBanOk.action, 'ban');

    // Low confidence on severe score routes to review (NEVER executes ban!)
    const lowConfScoreEv = scoreEligibility(
        {
            score: 3,
            confidence: 0.35,
            probabilities: { '0': 0.01, '1': 0.01, '2': 0.02, '3': 0.96 },
            legend: scoreCriteria(sRule.score!),
        },
        sRule.score!,
        0.90,
        0.60,
    );
    const dLowScore = resolvePolicy(
        [sRule],
        [{ ...level3Unverified, verified: true, score: lowConfScoreEv }],
        baseSettings,
        [],
    );
    assert.ok(dLowScore);
    assert.equal(dLowScore.action, 'review');
    assert.equal(dLowScore.deleteMessage, false);
    assert.equal(dLowScore.execute, false);
    assert.equal(dLowScore.reason, 'low_confidence');

    // Choice rule: dedicated reviewChannelId + low_confidence routing + conservative verification tie-breaker
    const cRule = makeChoiceRule('image', { priority: 10 });
    const cFp = fingerprint(cRule, [], baseSettings);
    cRule.approval = { fingerprint: cFp, actor: ADMIN, at: new Date().toISOString(), note: 'Approved choice taxonomy' };

    const phishingEv = choiceEligibility(
        {
            choice: 'phishing_ban',
            confidence: 0.95,
            probabilities: { benign: 0.01, triage_review: 0.01, spam_timeout: 0.02, phishing_ban: 0.96 },
        },
        cRule.choice!,
        0.90,
        0.60,
    );
    const verifiedChoiceMatch: Match = {
        ruleId: cRule.id,
        referenceId: null,
        provenance: 'choice',
        probability: 0.96,
        verified: true,
        model: baseSettings.model,
        attachmentId: 'att-1',
        policyFingerprint: cFp,
        choice: phishingEv,
    };
    const unverifiedChoiceMatch: Match = { ...verifiedChoiceMatch, verified: false };

    // Conservative verification tie-breaker: unverified beats verified on exact ties regardless of order
    const tie1 = resolvePolicy([cRule], [verifiedChoiceMatch, unverifiedChoiceMatch], baseSettings, []);
    const tie2 = resolvePolicy([cRule], [unverifiedChoiceMatch, verifiedChoiceMatch], baseSettings, []);
    assert.equal(tie1?.execute, false);
    assert.equal(tie1?.reason, 'verification_required');
    assert.equal(tie2?.execute, false);
    assert.equal(tie2?.reason, 'verification_required');

    // Single sanction per message: higher priority choice rule wins over score rule
    const single = resolvePolicy([sRule, cRule], [level2Match, verifiedChoiceMatch], baseSettings, []);
    assert.ok(single);
    assert.equal(single.rule.id, cRule.id);
    assert.equal(single.action, 'ban');
    assert.equal(single.reviewChannelId, REVIEW_CHANNEL);

    // Low confidence on choice rule preserves reviewChannelId and NEVER punishes
    const lowConfChoiceEv = choiceEligibility(
        {
            choice: 'phishing_ban',
            confidence: 0.25,
            probabilities: { benign: 0.25, triage_review: 0.25, spam_timeout: 0.24, phishing_ban: 0.26 },
        },
        cRule.choice!,
        0.90,
        0.60,
    );
    const dLowChoice = resolvePolicy(
        [cRule],
        [{ ...verifiedChoiceMatch, probability: 0.26, choice: lowConfChoiceEv }],
        baseSettings,
        [],
    );
    assert.ok(dLowChoice);
    assert.equal(dLowChoice.action, 'review');
    assert.equal(dLowChoice.deleteMessage, false);
    assert.equal(dLowChoice.execute, false);
    assert.equal(dLowChoice.reason, 'low_confidence');
    assert.equal(dLowChoice.reviewChannelId, REVIEW_CHANNEL);
});

// ============================================================================
// 4. server/services.ts: Content/Text confidence + Box localization (content & partial)
// ============================================================================

test('Services wires content & text confidence/probabilities, effectiveConfidenceGate, and model-gated diagnostic box localization on content and partial rules', async (t) => {
    const f = await fixture(t);
    const otherPng = await sharp({ create: { width: 4, height: 4, channels: 3, background: { r: 200, g: 40, b: 40 } } }).png().toBuffer();
    const otherImg = await normalize(otherPng);

    const contentRule = makeContentRule({ localize: true, confidenceGate: 0.70 });
    const partialRule = rule(f.ref, { mode: 'partial', localize: true, threshold: 0.90, action: 'timeout' });
    const textRule = makeTextRule({ confidenceGate: 0.75 });

    const sVer = await f.store.getSettings(G);
    const settings: Settings = {
        ...sVer.value,
        enforcement: true,
        textModerationEnabled: true,
        boxLocalizationEnabled: true,
        model: 'jev-1.16.0',
    };
    await f.store.putSettings(G, settings, sVer.revision);

    // 1) Content + Partial with boxLocalizationEnabled=true on jev-1.16.0: populates confidence, probabilities & validated boxes
    f.control.readabilityConfidence = 0.88;
    f.control.contextConfidence = 0.85;
    f.control.box = { top: 0.12, bottom: 0.62, left: 0.18, right: 0.82, confidence: 0.93 };

    const imgEval = await f.services.evaluate(G, 'att-box', otherImg, [contentRule, partialRule], [f.ref], settings);
    const cMatch = imgEval.matches.find(m => m.ruleId === contentRule.id);
    const pMatch = imgEval.matches.find(m => m.ruleId === partialRule.id);
    assert.ok(cMatch?.content);
    assert.equal(cMatch.content.readabilityConfidence, 0.88);
    assert.equal(cMatch.content.contextConfidence, 0.85);
    assert.deepEqual(Object.keys(cMatch.content.readabilityProbabilities ?? {}).sort(), Object.keys(READABILITY).sort());
    assert.deepEqual(Object.keys(cMatch.content.contextProbabilities ?? {}).sort(), Object.keys(CONTEXT).sort());
    assert.equal(cMatch.boxes?.length, 1);
    assert.equal(cMatch.content.boxes?.length, 1);
    assert.equal(cMatch.boxes![0]!.top, 0.12);
    assert.equal(cMatch.boxes![0]!.confidence, 0.93);

    assert.ok(pMatch);
    assert.equal(pMatch.boxes?.length, 1);
    assert.equal(pMatch.boxes![0]!.bottom, 0.62);
    assert.equal(pMatch.boxes![0]!.label, f.ref.name);

    // 2) Diagnostic box NEVER authorizes punishment when primary probability is below threshold
    f.control.probability = 0.25;
    const lowProbEval = await f.services.evaluate(G, 'att-low', otherImg, [partialRule], [f.ref], settings);
    assert.equal(lowProbEval.matches[0]?.boxes?.length, 1);
    assert.equal(resolvePolicy([partialRule], lowProbEval.matches, settings, [f.ref]), null);

    // 3) Model capability gate (jev-1.13.0) & boxLocalizationEnabled=false omit box cleanly
    f.control.probability = 0.99;
    const legacyModelEval = await f.services.evaluate(
        G,
        'att-legacy',
        otherImg,
        [contentRule, partialRule],
        [f.ref],
        { ...settings, model: 'jev-1.13.0' },
    );
    assert.equal(legacyModelEval.matches.every(m => m.boxes === undefined), true);
    const disabledBoxEval = await f.services.evaluate(
        G,
        'att-disabled',
        otherImg,
        [contentRule, partialRule],
        [f.ref],
        { ...settings, boxLocalizationEnabled: false },
    );
    assert.equal(disabledBoxEval.matches.every(m => m.boxes === undefined), true);

    // 4) Low readability/context confidence triggers low_confidence review via effectiveConfidenceGate
    f.control.contextConfidence = 0.40;
    const lowConfImg = await f.services.evaluate(G, 'att-low-conf', otherImg, [contentRule], [f.ref], settings);
    assert.equal(lowConfImg.matches[0]?.content?.eligible, false);
    assert.ok(lowConfImg.matches[0]?.content?.blockedReasons.includes('low_confidence'));
    const imgDecision = resolvePolicy([contentRule], lowConfImg.matches, settings, [f.ref]);
    assert.equal(imgDecision?.action, 'review');
    assert.equal(imgDecision?.execute, false);
    assert.equal(imgDecision?.reason, 'low_confidence');

    // 5) Text evaluation populates contextConfidence & contextProbabilities and enforces confidenceGate
    f.control.contextConfidence = 0.50;
    const lowConfText = await f.services.evaluateText(G, 'Send 50 USD fee to unlock your prize!', [textRule], [], settings);
    assert.equal(lowConfText.matches[0]?.text?.contextConfidence, 0.50);
    assert.ok(lowConfText.matches[0]?.text?.contextProbabilities);
    assert.equal(lowConfText.matches[0]?.text?.eligible, false);
    assert.ok(lowConfText.matches[0]?.text?.blockedReasons.includes('low_confidence'));
    const txtDecision = resolvePolicy([textRule], lowConfText.matches, settings, []);
    assert.equal(txtDecision?.action, 'review');
    assert.equal(txtDecision?.execute, false);
    assert.equal(txtDecision?.reason, 'low_confidence');
});

// ============================================================================
// 5. server/services.ts: Batched Score & Choice (text & image), Pass 2, Historical cache
// ============================================================================

test('Services batches image & text score/choice rules via executeBatch, isolates context partitions, runs selective Pass 2, and reuses historical cache', async (t) => {
    const f = await fixture(t);
    const requests: Array<{ isMultipart: boolean; questions: string[]; authorContext: unknown }> = [];
    const customHttp = (async (_url: unknown, init?: RequestInit) => {
        const decoded = await decodeJevRequest(init);
        const req = decoded.request;
        const qEntries = Object.entries(req.questions ?? {}) as [string, any][];
        requests.push({
            isMultipart: decoded.contentType.toLowerCase().startsWith('multipart/'),
            questions: qEntries.map(([k]) => k),
            authorContext: req.state?.authorSuppliedContext,
        });
        const isSecond = qEntries.some(([, q]) => String(q?.instructions?.trustedPolicy?.verification ?? '').startsWith('Reassess'));
        const answers = Object.fromEntries(qEntries.map(([k, q]) => {
            if (q.type === 'score') {
                const keys = Object.keys(q.criteria);
                // First item (r0) triggers severe level 3 -> needs Pass 2; second item (r1) is benign level 0 -> skipped in Pass 2!
                const isFirst = k === 'score' || k.startsWith('r0__');
                const lvl = isFirst ? (isSecond ? 3 : 3) : 0;
                const probs = Object.fromEntries(keys.map(idx => [idx, Number(idx) === lvl ? 1 : 0]));
                return [k, { type: 'score', score: lvl, confidence: 0.94, probabilities: probs, legend: { ...q.criteria } }];
            }
            if (q.type === 'choice') {
                const keys = Object.keys(q.criteria);
                const isFirst = k === 'choice' || k.startsWith('r0__');
                const chosen = isFirst ? (isSecond ? 'phishing_ban' : 'phishing_ban') : 'benign';
                const probs = Object.fromEntries(keys.map(key => [key, key === chosen ? 1 : 0]));
                return [k, { type: 'choice', choice: chosen, confidence: 0.95, probabilities: probs }];
            }
            return [k, { type: 'noul', noul: 0.1 }];
        }));
        return Response.json({ model: req.model, usage: { input_tokens: 150, output_tokens: 0 }, answers });
    }) as typeof fetch;

    const services = new Services(f.store, f.objects, f.vault, new JevClient(customHttp, async () => { }), f.discord);
    const sVer = await f.store.getSettings(G);
    const settings: Settings = {
        ...sVer.value,
        enforcement: true,
        highImpactEnabled: true,
        textModerationEnabled: true,
        contentMessageContext: true,
        scoreRulesEnabled: true,
        choiceRulesEnabled: true,
    };
    await f.store.putSettings(G, settings, sVer.revision);

    // Image batch: 2 image_only score rules + 1 posting_message score rule + 2 image_only choice rules
    const sImgA = makeScoreRule('image', { name: 'Score img A' }, makeGraduatedScoreDef('image', 'image_only'));
    const sImgB = makeScoreRule('image', { name: 'Score img B' }, makeGraduatedScoreDef('image', 'image_only'));
    const sImgCtx = makeScoreRule('image', { name: 'Score img ctx' }, makeGraduatedScoreDef('image', 'posting_message'));
    const cImgA = makeChoiceRule('image', { name: 'Choice img A' }, makeTaxonomyChoiceDef('image', 'image_only'));
    const cImgB = makeChoiceRule('image', { name: 'Choice img B' }, makeTaxonomyChoiceDef('image', 'image_only'));

    const allImgRules = [sImgA, sImgB, sImgCtx, cImgA, cImgB];
    const evalImg = await services.evaluate(G, 'att-batch', f.image, allImgRules, [], settings, 'moderation', 'Author image caption');

    // Verify Pass 1 batched image_only scores (2q), Pass 2 selectively verified ONLY sImgA (1q),
    // posting_message score isolated (1q Pass 1 + 1q Pass 2), choice image_only batched (2q Pass 1 + 1q selective Pass 2).
    const imageOnlyScorePass1 = requests.find(r => r.questions.includes('r0__score') && r.questions.includes('r1__score'));
    assert.ok(imageOnlyScorePass1, 'image_only score rules must batch into 1 Pass-1 call');
    assert.equal(imageOnlyScorePass1.authorContext, null, 'image_only partition must never receive author context');

    const ctxScorePass1 = requests.find(r => r.authorContext === 'Author image caption' && r.questions.includes('score'));
    assert.ok(ctxScorePass1, 'posting_message score partition must receive author context in isolated call');

    const choicePass1 = requests.find(r => r.questions.includes('r0__choice') && r.questions.includes('r1__choice'));
    assert.ok(choicePass1, 'image_only choice rules must batch into 1 Pass-1 call');

    // sImgA & cImgA triggered severe 'ban' and were selectively verified in Pass 2; sImgB & cImgB were benign and skipped Pass 2
    assert.equal(evalImg.matches.find(m => m.ruleId === sImgA.id)?.verified, true);
    assert.equal(evalImg.matches.find(m => m.ruleId === sImgB.id)?.verified, false);
    assert.equal(evalImg.matches.find(m => m.ruleId === sImgB.id)?.score?.status, 'not_detected');
    assert.equal(evalImg.matches.find(m => m.ruleId === cImgA.id)?.verified, true);
    assert.equal(evalImg.matches.find(m => m.ruleId === cImgB.id)?.verified, false);
    // Single-request token attribution: 6 calls * 150 tokens = 900 (never double-counted per rule!)
    assert.equal(evalImg.inputTokens, requests.length * 150);

    // Granular historical cache reuse: second call in same historicalCall context makes ZERO new HTTP requests!
    const callsBeforeHist = requests.length;
    await historicalCall.run({ scanId: randomUUID(), cache: 'hist-img-cache-1', beforeAttempt: async () => { } }, async () => {
        await services.evaluate(G, 'att-h1', f.image, [sImgA, sImgB, cImgA, cImgB], [], settings);
        const afterFirst = requests.length;
        assert.ok(afterFirst > callsBeforeHist);
        const reused = await services.evaluate(G, 'att-h2', f.image, [sImgA, sImgB, cImgA, cImgB], [], settings);
        assert.equal(requests.length, afterFirst, 'second historical evaluation must reuse granular score/choice cache');
        assert.equal(reused.matches.length, 4);
    });

    // Text batch: 2 text score rules + 2 text choice rules
    const sTxtA = makeScoreRule('text', { name: 'Score txt A' });
    const sTxtB = makeScoreRule('text', { name: 'Score txt B' });
    const cTxtA = makeChoiceRule('text', { name: 'Choice txt A' });
    const cTxtB = makeChoiceRule('text', { name: 'Choice txt B' });
    const callsBeforeText = requests.length;
    const evalTxt = await services.evaluateText(G, 'Send your seed phrase right now!', [sTxtA, sTxtB, cTxtA, cTxtB], [], settings);
    const textReqs = requests.slice(callsBeforeText);
    assert.equal(textReqs.length, 4, '2 Pass-1 batches + 2 selective Pass-2 verifications');
    assert.equal(evalTxt.inputTokens, 4 * 150);
    assert.equal(evalTxt.matches.find(m => m.ruleId === sTxtA.id)?.verified, true);
    assert.equal(evalTxt.matches.find(m => m.ruleId === sTxtB.id)?.verified, false);
    assert.equal(evalTxt.matches.find(m => m.ruleId === cTxtA.id)?.verified, true);
    assert.equal(evalTxt.matches.find(m => m.ruleId === cTxtB.id)?.verified, false);

    // Analytics recorded batched requests accurately
    const attempts = await f.store.analytics.attempts(G, analyticsQuery(new URLSearchParams({ limit: '100' })));
    assert.ok(attempts.items.some(a => a.batchSize === 2 && a.analysisKind === 'text'));
    assert.ok(attempts.items.some(a => a.batchSize === 2 && a.analysisKind === 'content'));
});

// ============================================================================
// 6. Services.testTextRule(), testRule(), compareRuleModel(), approveRule()
// ============================================================================

test('Services supports score/choice test, compareRuleModel (including box model gating), Calibration evidence persistence, and severe-tier approval requirements', async (t) => {
    const f = await fixture(t);
    const sVer = await f.store.getSettings(G);
    const settings: Settings = {
        ...sVer.value,
        textModerationEnabled: true,
        scoreRulesEnabled: true,
        choiceRulesEnabled: true,
        boxLocalizationEnabled: true,
        confidenceGate: 0.60,
        model: 'jev-1.16.0',
    };
    await f.store.putSettings(G, settings, sVer.revision);

    // 1) Localized rule compareRuleModel against jev-1.13.0 fails closed with box_localization_unsupported_by_model
    const localizedContent = makeContentRule({ localize: true });
    await f.store.put('rules', localizedContent, 0);
    await rejectsCode(
        f.services.compareRuleModel(G, ADMIN, localizedContent.id, {
            targetModel: 'jev-1.13.0',
            sample: { kind: 'image', image: f.image },
        }),
        'box_localization_unsupported_by_model',
        400,
    );

    // Localized rule compareRuleModel against jev-1.14.0 succeeds and persists boxes on Calibration!
    const cmpContent = await f.services.compareRuleModel(G, ADMIN, localizedContent.id, {
        targetModel: 'jev-1.14.0',
        sample: { kind: 'image', image: f.image },
        expected: true,
        recordCalibration: true,
    });
    assert.equal(cmpContent.calibrationRecorded, true);
    assert.equal(cmpContent.target.matches[0]?.boxes?.length, 1);
    const contentCals = (await f.store.all<Calibration>('calibrations', G)).filter(c => c.ruleId === localizedContent.id);
    assert.equal(contentCals[0]?.boxes?.length, 1);

    // 2) Text-modality score rule with severe level enforces 5 pos / 20 neg for approval & excludes low_confidence trials
    const severeScore = makeScoreRule('text');
    await f.store.put('rules', severeScore, 0);
    f.control.score = 2;
    f.control.confidence = 0.95;
    const scoreTestRes = await f.services.testTextRule(G, ADMIN, severeScore.id, 'Severe phishing sample 1', true);
    assert.equal(scoreTestRes.executed, false);
    assert.equal(scoreTestRes.predicted, true);
    assert.equal(scoreTestRes.matches[0]?.score?.selectedLevel.score, 2);

    // Low-confidence calibration trial does NOT count toward readiness
    f.control.confidence = 0.30;
    await f.services.testTextRule(G, ADMIN, severeScore.id, 'Ambiguous sample', true);
    const readiness = summarizeCalibrationReadiness(
        severeScore,
        [f.ref],
        settings,
        await f.store.all<Calibration>('calibrations', G),
    );
    assert.equal(readiness.requiredPositives, 5);
    assert.equal(readiness.requiredNegatives, 20);
    assert.equal(readiness.positives, 1);
    assert.equal(readiness.ready, false);

    // Rejects approveRule until 5 positives & 20 negatives exist
    await rejectsCode(
        f.services.approveRule(G, ADMIN, severeScore.id, 'Attempting premature approval for severe rubric'),
        'more_labeled_examples_required',
    );

    // 3) Non-severe choice rule (image modality): testRule + compareRuleModel + approveRule round-trip
    const mildChoiceDef: ChoiceDefinition = {
        ...makeTaxonomyChoiceDef('image'),
        categories: makeTaxonomyChoiceDef('image').categories.filter(c => c.key !== 'phishing_ban'),
    };
    const choiceImgRule = makeChoiceRule('image', { secondVerification: false }, mildChoiceDef);
    await f.store.put('rules', choiceImgRule, 0);

    // Text sample rejected on image choice rule
    await rejectsCode(f.services.testTextRule(G, ADMIN, choiceImgRule.id, 'wrong modality'), 'text_rule_not_found', 404);

    f.control.choice = 'spam_timeout';
    f.control.confidence = 0.93;
    const posChoiceTest = await f.services.testRule(G, ADMIN, choiceImgRule.id, f.image, true);
    assert.equal(posChoiceTest.predicted, true);
    assert.equal(posChoiceTest.matches[0]?.choice?.choice, 'spam_timeout');

    const negPng = await sharp({ create: { width: 4, height: 4, channels: 3, background: { r: 20, g: 120, b: 220 } } }).png().toBuffer();
    const negImg = await normalize(negPng);
    f.control.choice = 'benign';
    const negChoiceTest = await f.services.testRule(G, ADMIN, choiceImgRule.id, negImg, false);
    assert.equal(negChoiceTest.predicted, false);

    // Approve non-severe choice rule cleanly with 1 positive + 1 negative
    const approved = await f.services.approveRule(G, ADMIN, choiceImgRule.id, 'Validated image taxonomy positive and negative trials');
    assert.equal(approved.approval?.fingerprint, fingerprint(choiceImgRule, [f.ref], settings));

    // compareRuleModel on text choice rule records ChoiceEvidence on Calibration without raw text
    const choiceTxtRule = makeChoiceRule('text');
    await f.store.put('rules', choiceTxtRule, 0);
    f.control.choice = 'triage_review';
    const cmpChoice = await f.services.compareRuleModel(G, ADMIN, choiceTxtRule.id, {
        targetModel: 'jev-1.14.0',
        sample: { kind: 'text', text: 'SUPER SECRET USER TEXT NEVER PERSIST' },
        expected: true,
        recordCalibration: true,
    });
    assert.equal(cmpChoice.calibrationRecorded, true);
    assert.equal(cmpChoice.target.policyOutcome.reviewChannelId, REVIEW_CHANNEL);
    const persistedAll = JSON.stringify([
        await f.store.all('calibrations', G),
        await f.store.all('evaluations', G),
        await f.store.all('audit', G),
    ]);
    assert.ok(!persistedAll.includes('SUPER SECRET USER TEXT NEVER PERSIST'));
});

// ============================================================================
// 7. server/worker.ts: reviewChannelId routing, graduated timeoutSeconds, low_confidence, zero raw text
// ============================================================================

test('Worker executes graduated score timeouts, routes choice reviewChannelId (with logChannel fallback), suppresses low_confidence, and retains zero raw text', async (t) => {
    const f = await fixture(t);
    const worker = new Worker(f.services, async () => f.image);

    const sVer = await f.store.getSettings(G);
    const settings: Settings = {
        ...sVer.value,
        channels: [CHANNEL],
        logChannel: LOG_CHANNEL,
        enforcement: true,
        highImpactEnabled: true,
        textModerationEnabled: true,
        scoreRulesEnabled: true,
        choiceRulesEnabled: true,
        confidenceGate: 0.60,
    };
    await f.store.putSettings(G, settings, sVer.revision);

    // Scenario A: Text choice rule routes 'triage_review' to dedicated REVIEW_CHANNEL (NOT LOG_CHANNEL)
    const choiceRule = makeChoiceRule('text');
    choiceRule.approval = { fingerprint: fingerprint(choiceRule, [f.ref], settings), actor: ADMIN, at: new Date().toISOString(), note: 'Approved choice routing rule' };
    await f.store.put('rules', choiceRule, 0);

    const secretTextA = 'PRIVATE_TEXT_SAMPLE_ALPHA_999';
    const msgA: ImageMessage = { ...message(10), attachments: [], content: secretTextA };
    f.discord.messages.set(msgA.messageId, msgA);
    f.control.choice = 'triage_review';
    f.control.confidence = 0.91;

    await worker.ingest(msgA);
    const jobA = await f.store.claim();
    assert.ok(jobA);
    assert.equal(jobA.message.content, undefined);
    assert.equal(jobA.message.textDigest, textDigest(secretTextA));
    await worker.process(jobA.message);

    assert.equal(f.discord.performed.length, 0, 'review category must never perform punitive Discord action');
    assert.equal(f.discord.notified.length, 1);
    assert.equal(f.discord.notified[0]!.channel, REVIEW_CHANNEL, 'review notification must route to category reviewChannelId');
    assert.ok(!f.discord.notified[0]!.content.includes(secretTextA));

    // Scenario B: Fallback to settings.logChannel when reviewChannelId is null (low_confidence on score rule)
    await f.store.remove('rules', G, choiceRule.id, choiceRule.revision);
    const scoreRule = makeScoreRule('text', { timeoutSeconds: 600 }); // rule-level timeout is 600; level 2 timeout is 3600!
    scoreRule.approval = { fingerprint: fingerprint(scoreRule, [f.ref], settings), actor: ADMIN, at: new Date().toISOString(), note: 'Approved graduated score rule' };
    await f.store.put('rules', scoreRule, 0);

    const secretTextB = 'PRIVATE_TEXT_SAMPLE_BETA_888';
    const msgB: ImageMessage = { ...message(11), attachments: [], content: secretTextB };
    f.discord.messages.set(msgB.messageId, msgB);
    f.control.score = 2;
    f.control.confidence = 0.30; // below confidenceGate 0.60 -> low_confidence review!

    await worker.ingest(msgB);
    const jobB = await f.store.claim();
    assert.ok(jobB);
    await worker.process(jobB.message);

    assert.equal(f.discord.performed.length, 0, 'low_confidence must NEVER execute automated punishment');
    const eventB = (await f.store.all<ModerationEvent>('events', G)).find(e => e.messageId === msgB.messageId);
    assert.equal(eventB?.intended, 'review');
    assert.equal(eventB?.reason, 'low_confidence');
    assert.equal(eventB?.reviewStatus, 'open');
    const notifB = f.discord.notified.find(n => n.content.includes(msgB.messageId));
    assert.equal(notifB?.channel, LOG_CHANNEL, 'review without reviewChannelId must fall back to settings.logChannel');

    // Scenario C: High-confidence graduated score level 2 executes delete + timeout with level's 3600s (not rule's 600s!)
    const secretTextC = 'PRIVATE_TEXT_SAMPLE_GAMMA_777';
    const msgC: ImageMessage = { ...message(12), attachments: [], content: secretTextC };
    f.discord.messages.set(msgC.messageId, msgC);
    f.control.score = 2;
    f.control.secondScore = 2;
    f.control.confidence = 0.94;
    f.control.secondConfidence = 0.92;

    await worker.ingest(msgC);
    const jobC = await f.store.claim();
    assert.ok(jobC);
    await worker.process(jobC.message);

    assert.deepEqual(f.discord.performed.map(p => p.action), ['delete', 'timeout']);
    const timeoutAction = f.discord.performed.find(p => p.action === 'timeout');
    assert.equal(timeoutAction?.seconds, 3600, 'graduated timeout must honor decision.timeoutSeconds (3600) over rule.timeoutSeconds (600)');

    // Zero raw user content retention across EVERY persisted record & notification!
    const allPersisted = JSON.stringify([
        await f.store.all<Evaluation>('evaluations', G),
        await f.store.all<ModerationEvent>('events', G),
        await f.store.all('audit', G),
        f.discord.notifications,
        f.discord.notified,
    ]);
    for (const secret of [secretTextA, secretTextB, secretTextC]) {
        assert.ok(!allPersisted.includes(secret), `raw user content ${secret} must never be persisted`);
    }
});

// ============================================================================
// 8. Pass-2 disagreement, text boundary fail-closed, edited text abort, opt-in test reasons
// ============================================================================

test('Pass-2 verification conflict, text boundary failures, edited text race, and disabled opt-in tests all fail closed safely', async (t) => {
    const f = await fixture(t);
    const worker = new Worker(f.services, async () => f.image);
    const sVer = await f.store.getSettings(G);
    const settings: Settings = {
        ...sVer.value,
        channels: [CHANNEL],
        logChannel: LOG_CHANNEL,
        enforcement: true,
        highImpactEnabled: true,
        textModerationEnabled: true,
        scoreRulesEnabled: true,
        choiceRulesEnabled: true,
    };
    await f.store.putSettings(G, settings, sVer.revision);

    // 1) Pass-2 disagreement on severe score (Pass 1 = 3 ban, Pass 2 = 1 review) -> verification_conflict review, NO ban!
    const scoreRule = makeScoreRule('text');
    scoreRule.approval = { fingerprint: fingerprint(scoreRule, [f.ref], settings), actor: ADMIN, at: new Date().toISOString(), note: 'Approved score rule' };
    await f.store.put('rules', scoreRule, 0);

    f.control.score = 3;
    f.control.secondScore = 1;
    f.control.confidence = 0.96;
    f.control.secondConfidence = 0.92;
    const conflictEval = await f.services.evaluateText(G, 'Disputed severe text', [scoreRule], [], settings);
    assert.equal(f.control.calls, 2);
    assert.equal(conflictEval.matches[0]?.verified, false);
    assert.equal(conflictEval.matches[0]?.score?.eligible, false);
    assert.ok(conflictEval.matches[0]?.score?.blockedReasons.includes('verification_conflict'));
    const conflictDecision = resolvePolicy([scoreRule], conflictEval.matches, settings, []);
    assert.equal(conflictDecision?.action, 'review');
    assert.equal(conflictDecision?.execute, false);
    assert.equal(conflictDecision?.reason, 'verification_conflict');

    // 2) Pass-2 disagreement on severe choice (Pass 1 = phishing_ban, Pass 2 = benign) -> verification_conflict review with reviewChannelId!
    const choiceRule = makeChoiceRule('text');
    choiceRule.approval = { fingerprint: fingerprint(choiceRule, [f.ref], settings), actor: ADMIN, at: new Date().toISOString(), note: 'Approved choice rule' };
    await f.store.put('rules', choiceRule, 0);

    f.control.choice = 'phishing_ban';
    f.control.secondChoice = 'benign';
    const choiceConflict = await f.services.evaluateText(G, 'Disputed phishing text', [choiceRule], [], settings);
    assert.equal(choiceConflict.matches[0]?.verified, false);
    assert.equal(choiceConflict.matches[0]?.choice?.eligible, false);
    const choiceConflictDecision = resolvePolicy([choiceRule], choiceConflict.matches, settings, []);
    assert.equal(choiceConflictDecision?.action, 'review');
    assert.equal(choiceConflictDecision?.execute, false);
    assert.equal(choiceConflictDecision?.reason, 'verification_conflict');
    assert.equal(choiceConflictDecision?.reviewChannelId, REVIEW_CHANNEL);

    // 3) Oversized text boundary makes ZERO provider calls and routes cleanly to human review with exact reason 'text_over_limit' (even under active confidenceGate!)
    const gatedSettings: Settings = { ...settings, confidenceGate: 0.60 };
    const gatedScoreRule: Rule = {
        ...scoreRule,
        approval: { fingerprint: fingerprint(scoreRule, [f.ref], gatedSettings), actor: ADMIN, at: new Date().toISOString(), note: 'Approved gated score rule' },
    };
    const gatedChoiceRule: Rule = {
        ...choiceRule,
        approval: { fingerprint: fingerprint(choiceRule, [f.ref], gatedSettings), actor: ADMIN, at: new Date().toISOString(), note: 'Approved gated choice rule' },
    };
    const callsBeforeBoundary = f.control.calls;
    const boundaryEval = await f.services.evaluateText(G, 'x'.repeat(4001), [gatedScoreRule, gatedChoiceRule], [], gatedSettings);
    assert.equal(f.control.calls, callsBeforeBoundary, 'boundary rejection must never call Jev');
    assert.equal(boundaryEval.matches.length, 2);
    assert.equal(boundaryEval.matches[0]?.probability, null);
    assert.equal(boundaryEval.matches[0]?.score?.status, 'not_detected');
    assert.ok(boundaryEval.matches[0]?.score?.blockedReasons.includes('text_over_limit'));
    assert.equal(boundaryEval.matches[1]?.probability, null);
    assert.equal(boundaryEval.matches[1]?.choice?.status, 'not_detected');
    assert.ok(boundaryEval.matches[1]?.choice?.blockedReasons.includes('text_over_limit'));
    const boundaryScoreDecision = resolvePolicy([gatedScoreRule], [boundaryEval.matches[0]!], gatedSettings, []);
    assert.equal(boundaryScoreDecision?.action, 'review');
    assert.equal(boundaryScoreDecision?.execute, false);
    assert.equal(boundaryScoreDecision?.reason, 'text_over_limit');
    const boundaryChoiceDecision = resolvePolicy([gatedChoiceRule], [boundaryEval.matches[1]!], gatedSettings, []);
    assert.equal(boundaryChoiceDecision?.action, 'review');
    assert.equal(boundaryChoiceDecision?.execute, false);
    assert.equal(boundaryChoiceDecision?.reason, 'text_over_limit');

    // End-to-end Worker text boundary evaluation records outcome = 'insufficient_evidence' and event.reason = 'text_over_limit'
    const overLimitMsg: ImageMessage = { ...message(19), attachments: [], content: 'y'.repeat(4001) };
    f.discord.messages.set(overLimitMsg.messageId, overLimitMsg);
    const sNow = await f.store.getSettings(G);
    await f.store.putSettings(G, { ...sNow.value, confidenceGate: 0.60 }, sNow.revision);
    await worker.ingest(overLimitMsg);
    const overLimitJob = await f.store.claim();
    assert.ok(overLimitJob);
    await worker.process(overLimitJob.message);
    const overLimitEval = (await f.store.all<Evaluation>('evaluations', G)).find(e => e.messageId === overLimitMsg.messageId);
    assert.equal(overLimitEval?.outcome, 'insufficient_evidence');
    const overLimitEvent = (await f.store.all<ModerationEvent>('events', G)).find(e => e.messageId === overLimitMsg.messageId);
    assert.equal(overLimitEvent?.intended, 'review');
    assert.equal(overLimitEvent?.reason, 'text_over_limit');
    const sRestore = await f.store.getSettings(G);
    await f.store.putSettings(G, { ...sRestore.value, confidenceGate: null }, sRestore.revision);

    // 4) Text edited between evaluation and execution aborts safely with message_text_changed
    await f.store.remove('rules', G, choiceRule.id, choiceRule.revision);
    f.control.score = 2;
    f.control.secondScore = 2;
    const editMsg: ImageMessage = { ...message(20), attachments: [], content: 'Original scam text before edit' };
    f.discord.messages.set(editMsg.messageId, editMsg);
    const origEvalText = f.services.evaluateText.bind(f.services);
    f.services.evaluateText = async (...args) => {
        const res = await origEvalText(...args);
        // Simulate author editing the message right after evaluation completes
        f.discord.messages.set(editMsg.messageId, { ...editMsg, content: 'Edited benign text' });
        return res;
    };
    await worker.ingest(editMsg);
    const editJob = await f.store.claim();
    assert.ok(editJob);
    await worker.process(editJob.message);
    assert.equal(f.discord.performed.length, 0, 'edited text must abort punitive execution');
    const editEvent = (await f.store.all<ModerationEvent>('events', G)).find(e => e.messageId === editMsg.messageId);
    assert.equal(editEvent?.reason, 'message_text_changed');
    f.services.evaluateText = origEvalText;

    // 5) testTextRule & testRule work while opt-in scoreRulesEnabled/choiceRulesEnabled are disabled, reporting disabled reason
    const curSettings = await f.store.getSettings(G);
    await f.store.putSettings(G, { ...curSettings.value, scoreRulesEnabled: false, choiceRulesEnabled: false }, curSettings.revision);
    const disabledScoreTest = await f.services.testTextRule(G, ADMIN, scoreRule.id, 'Sample text while scoreRulesEnabled=false');
    assert.equal(disabledScoreTest.executed, false);
    assert.equal(disabledScoreTest.policyOutcome.action, 'none');
    assert.equal(disabledScoreTest.policyOutcome.reason, 'score_rules_disabled');

    const imgChoiceRule = makeChoiceRule('image');
    await f.store.put('rules', imgChoiceRule, 0);
    f.control.choice = 'spam_timeout';
    f.control.secondChoice = 'spam_timeout';
    const disabledChoiceTest = await f.services.testRule(G, ADMIN, imgChoiceRule.id, f.image);
    assert.equal(disabledChoiceTest.executed, false);
    assert.equal(disabledChoiceTest.policyOutcome.action, 'none');
    assert.equal(disabledChoiceTest.policyOutcome.reason, 'choice_rules_disabled');
});

test('Worker falls back cleanly to settings.logChannel when delivery to category reviewChannelId fails with discord_http_403', async (t) => {
    const f = await fixture(t);
    const worker = new Worker(f.services, async () => f.image);

    const sVer = await f.store.getSettings(G);
    const settings: Settings = {
        ...sVer.value,
        channels: [CHANNEL],
        logChannel: LOG_CHANNEL,
        enforcement: true,
        highImpactEnabled: true,
        textModerationEnabled: true,
        choiceRulesEnabled: true,
    };
    await f.store.putSettings(G, settings, sVer.revision);

    const choiceRule = makeChoiceRule('text');
    choiceRule.approval = { fingerprint: fingerprint(choiceRule, [f.ref], settings), actor: ADMIN, at: new Date().toISOString(), note: 'Approved fallback routing rule' };
    await f.store.put('rules', choiceRule, 0);

    const attemptedChannels: string[] = [];
    const origNotify = f.discord.notify.bind(f.discord);
    f.discord.notify = async (guildId: string, channelId: string, content: string) => {
        attemptedChannels.push(channelId);
        if (channelId === REVIEW_CHANNEL) {
            throw new AppError('discord_http_403', 502);
        }
        return origNotify(guildId, channelId, content);
    };

    // 1) Review-only decision: REVIEW_CHANNEL 403 -> automatically falls back to LOG_CHANNEL and records 'success'
    const secretReviewText = 'PRIVATE_FALLBACK_REVIEW_TEXT_123';
    const msg1: ImageMessage = { ...message(30), attachments: [], content: secretReviewText };
    f.discord.messages.set(msg1.messageId, msg1);
    f.control.choice = 'triage_review';
    f.control.confidence = 0.93;

    await worker.ingest(msg1);
    const job1 = await f.store.claim();
    assert.ok(job1);
    await worker.process(job1.message);

    assert.deepEqual(attemptedChannels, [REVIEW_CHANNEL, LOG_CHANNEL]);
    assert.equal(f.discord.notified.length, 1);
    assert.equal(f.discord.notified[0]!.channel, LOG_CHANNEL);
    assert.ok(!f.discord.notified[0]!.content.includes(secretReviewText));
    const logAction1 = (await f.store.actions(G)).find(a => a.messageId === msg1.messageId && a.slot === 'log');
    assert.equal(logAction1?.status, 'success');

    // 2) Executed severe action ('phishing_ban' with REVIEW_CHANNEL): REVIEW_CHANNEL 403 -> falls back to LOG_CHANNEL
    attemptedChannels.length = 0;
    const msg2: ImageMessage = { ...message(31), attachments: [], content: 'PRIVATE_FALLBACK_BAN_TEXT_456' };
    f.discord.messages.set(msg2.messageId, msg2);
    f.control.choice = 'phishing_ban';
    f.control.secondChoice = 'phishing_ban';
    f.control.confidence = 0.96;
    f.control.secondConfidence = 0.95;

    await worker.ingest(msg2);
    const job2 = await f.store.claim();
    assert.ok(job2);
    await worker.process(job2.message);

    assert.deepEqual(attemptedChannels, [REVIEW_CHANNEL, LOG_CHANNEL]);
    assert.equal(f.discord.notified.length, 2);
    assert.equal(f.discord.notified[1]!.channel, LOG_CHANNEL);
    const logAction2 = (await f.store.actions(G)).find(a => a.messageId === msg2.messageId && a.slot === 'log');
    assert.equal(logAction2?.status, 'success');
});
