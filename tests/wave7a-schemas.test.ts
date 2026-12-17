import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { canonicalJson } from '../shared/canonical.js';
import { CONTENT_PRESETS, CONTENT_VERSION, type ContentEvidence } from '../shared/content.js';
import {
    ACTIONS,
    AppError,
    DEFAULT_SETTINGS,
    RULE_TYPES,
    baseRecord,
    parseRule,
    parseSettings,
    storedSettings,
    type Action,
    type Calibration,
    type Match,
    type Mode,
    type ReferenceImage,
    type Rule,
    type Settings,
} from '../shared/domain.js';
import {
    CHOICE_LIMITS,
    CHOICE_STARTERS,
    CHOICE_VERSION,
    CONFIDENCE_GATE_MAX,
    CONFIDENCE_GATE_MIN,
    SCORE_LIMITS,
    SCORE_STARTERS,
    SCORE_VERSION,
    choiceCriteria,
    effectiveConfidenceGate,
    parseChoice,
    parseConfidenceGate,
    parseScore,
    scoreCriteria,
    validateBoxResult,
    type BoxResult,
    type ChoiceCategory,
    type ChoiceDefinition,
    type ChoiceEvidence,
    type ScoreDefinition,
    type ScoreEvidence,
    type ScoreLevel,
} from '../shared/primitives.js';
import { TEXT_VERSION, type TextEvidence } from '../shared/text.js';
import { TEXT_STARTERS } from '../shared/text-starters.js';
import { NORMALIZATION_HASH_VERSION } from '../server/images.js';
import { PROMPT_VERSION, fingerprint, referencesFor } from '../server/policy.js';

const GUILD_ID = '100000000000000001';
const CHANNEL_ID = '200000000000000001';
const USER_ID = '300000000000000001';

function throwsCode(fn: () => unknown, code: string): void {
    assert.throws(fn, (err: unknown) => err instanceof AppError && err.code === code, `Expected AppError(${code})`);
}

function makeScoreLevels(count: number, override: Partial<ScoreLevel> = {}): ScoreLevel[] {
    return Array.from({ length: count }, (_, idx) => ({
        score: idx,
        label: `Level ${idx}`,
        description: `Observable severity criteria for level ${idx}.`,
        action: idx === 0 ? 'none' : 'review',
        deleteMessage: false,
        timeoutSeconds: 600,
        ...override,
    }));
}

function makeScoreDef(overrides: Partial<ScoreDefinition> = {}): ScoreDefinition {
    return {
        version: SCORE_VERSION,
        modality: 'text',
        question: 'Rate observable policy severity.',
        instructions: 'Assess untrusted content strictly by observable evidence.',
        levels: makeScoreLevels(4),
        ...overrides,
    };
}

function makeChoiceCategories(count: number, override: Partial<ChoiceCategory> = {}): ChoiceCategory[] {
    return Array.from({ length: count }, (_, idx) => ({
        key: `cat_${idx}`,
        label: `Category ${idx}`,
        description: `Observable criteria for category ${idx}.`,
        action: idx === 0 ? 'none' : 'review',
        threshold: 0.7,
        deleteMessage: false,
        timeoutSeconds: 600,
        reviewChannelId: null,
        ...override,
    }));
}

function makeChoiceDef(overrides: Partial<ChoiceDefinition> = {}): ChoiceDefinition {
    return {
        version: CHOICE_VERSION,
        modality: 'text',
        question: 'Classify the submitted content into one category.',
        instructions: 'Choose the single best category based strictly on observable evidence.',
        categories: makeChoiceCategories(3),
        ...overrides,
    };
}

function baseRuleInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        name: 'Test rule',
        type: 'individual',
        referenceId: randomUUID(),
        groupId: null,
        mode: 'exact',
        threshold: 0.75,
        action: 'timeout',
        timeoutSeconds: 600,
        deleteMessage: false,
        priority: 0,
        enabled: false,
        automatic: false,
        secondVerification: false,
        reason: 'Policy moderation rule',
        ...overrides,
    };
}

function makeRefImage(): ReferenceImage {
    return {
        ...baseRecord(GUILD_ID, randomUUID()),
        name: 'Reference sample',
        groupId: null,
        enabled: true,
        objectKey: 'refs/sample.jpg',
        sha256: 'a'.repeat(64),
        hashVersion: NORMALIZATION_HASH_VERSION,
        bytes: 1024,
        width: 256,
        height: 256,
        createdBy: USER_ID,
    };
}

function preWave7aFingerprint(rule: Rule, images: ReferenceImage[], settings: Settings): string {
    const { approval: _approval, revision: _revision, createdAt: _createdAt, updatedAt: _updatedAt, enabled: _enabled, ...policy } = rule;
    const payload = {
        ...(rule.type === 'text' ? { textVersion: TEXT_VERSION, modality: 'text', textEnabled: settings.textModerationEnabled === true } : {}),
        ...(rule.type === 'content' ? { contentVersion: CONTENT_VERSION, contextPolicy: settings.contentMessageContext === true } : {}),
        policy,
        hashScheme: rule.type === 'text' ? 'utf8-exact-v1' : NORMALIZATION_HASH_VERSION,
        model: settings.model,
        prompt: rule.type === 'text' ? TEXT_VERSION : PROMPT_VERSION,
        thresholds: settings.thresholds,
        refs: referencesFor(rule, images)
            .map(i => [i.id, i.sha256, i.revision, i.hashVersion ?? null, i.objectKey])
            .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    };
    return createHash('sha256').update(canonicalJson(payload)).digest('hex');
}

test('validateBoxResult accepts strict normalized coordinates, optional sanitized label, and rejects invalid bounds', () => {
    const valid = validateBoxResult({ top: 0.1, bottom: 0.9, left: 0.2, right: 0.8, confidence: 0.92 });
    assert.deepEqual(valid, { top: 0.1, bottom: 0.9, left: 0.2, right: 0.8, confidence: 0.92 });
    assert.equal(Object.hasOwn(valid, 'label'), false);

    // Exact boundary values [0, 1] with strict top < bottom and left < right.
    const fullFrame = validateBoxResult({ top: -0, bottom: 1, left: 0, right: 1, confidence: 0 });
    assert.deepEqual(fullFrame, { top: 0, bottom: 1, left: 0, right: 1, confidence: 0 });
    assert.equal(Object.is(fullFrame.top, 0), true);
    assert.equal(validateBoxResult({ top: 0, bottom: 1, left: 0, right: 1, confidence: 1 }).confidence, 1);

    // Label sanitization strips control characters and normalizes whitespace.
    const labeled = validateBoxResult({
        top: 0.1,
        bottom: 0.5,
        left: 0.2,
        right: 0.6,
        confidence: 0.88,
        label: '  Suspicious\tQR\n\x00Code  ',
    });
    assert.equal(labeled.label, 'Suspicious QR Code');

    // Coordinate inversions, equal bounds, NaN, Infinity, out-of-range, non-numbers.
    for (const bad of [
        { top: 0.5, bottom: 0.5, left: 0.1, right: 0.9, confidence: 0.8 },
        { top: 0.8, bottom: 0.2, left: 0.1, right: 0.9, confidence: 0.8 },
        { top: 0.1, bottom: 0.9, left: 0.5, right: 0.5, confidence: 0.8 },
        { top: 0.1, bottom: 0.9, left: 0.9, right: 0.1, confidence: 0.8 },
        { top: -0.01, bottom: 0.9, left: 0.1, right: 0.9, confidence: 0.8 },
        { top: 0.1, bottom: 1.01, left: 0.1, right: 0.9, confidence: 0.8 },
        { top: 0.1, bottom: 0.9, left: -0.1, right: 0.9, confidence: 0.8 },
        { top: 0.1, bottom: 0.9, left: 0.1, right: 1.1, confidence: 0.8 },
        { top: NaN, bottom: 0.9, left: 0.1, right: 0.9, confidence: 0.8 },
        { top: 0.1, bottom: Infinity, left: 0.1, right: 0.9, confidence: 0.8 },
        { top: 0.1, bottom: 0.9, left: -Infinity, right: 0.9, confidence: 0.8 },
        { top: '0.1', bottom: 0.9, left: 0.1, right: 0.9, confidence: 0.8 },
    ]) {
        throwsCode(() => validateBoxResult(bad), 'invalid_box_coordinates');
    }

    // Confidence bounds.
    for (const badConf of [-0.01, 1.01, NaN, Infinity, -Infinity, '0.5', null]) {
        throwsCode(() => validateBoxResult({ top: 0.1, bottom: 0.9, left: 0.1, right: 0.9, confidence: badConf }), 'invalid_box_confidence');
    }

    // Label validation.
    for (const badLabel of ['', '   ', '\x00\n\t', 'x'.repeat(121), 'x'.repeat(600), 123, null]) {
        throwsCode(() => validateBoxResult({ top: 0.1, bottom: 0.9, left: 0.1, right: 0.9, confidence: 0.8, label: badLabel }), 'invalid_box_label');
    }

    // Unknown fields and non-object inputs.
    throwsCode(() => validateBoxResult({ top: 0.1, bottom: 0.9, left: 0.1, right: 0.9, confidence: 0.8, extra: 1 }), 'unknown_field');
    throwsCode(() => validateBoxResult(null), 'object_required');
    throwsCode(() => validateBoxResult([]), 'object_required');
});

test('parseConfidenceGate and effectiveConfidenceGate enforce [0.05, 1.0] bounds and rule-over-guild precedence', () => {
    assert.equal(CONFIDENCE_GATE_MIN, 0.05);
    assert.equal(CONFIDENCE_GATE_MAX, 1.0);
    assert.equal(parseConfidenceGate(null), null);
    assert.equal(parseConfidenceGate(undefined), null);
    assert.equal(parseConfidenceGate(0.05), 0.05);
    assert.equal(parseConfidenceGate(0.5), 0.5);
    assert.equal(parseConfidenceGate(1.0), 1.0);

    for (const bad of [0, 0.0499, -0.1, 1.0001, NaN, Infinity, -Infinity, '0.5', true, {}]) {
        throwsCode(() => parseConfidenceGate(bad), 'invalid_confidence_gate');
    }

    assert.equal(effectiveConfidenceGate({ confidenceGate: 0.8 }, { confidenceGate: 0.6 }), 0.8);
    assert.equal(effectiveConfidenceGate({ confidenceGate: 0.3 }, { confidenceGate: 0.6 }), 0.3);
    assert.equal(effectiveConfidenceGate({ confidenceGate: null }, { confidenceGate: 0.6 }), 0.6);
    assert.equal(effectiveConfidenceGate({}, { confidenceGate: 0.6 }), 0.6);
    assert.equal(effectiveConfidenceGate(null, { confidenceGate: 0.6 }), 0.6);
    assert.equal(effectiveConfidenceGate({ confidenceGate: null }, { confidenceGate: null }), null);
    assert.equal(effectiveConfidenceGate(undefined, undefined), null);
});

test('parseScore and scoreCriteria strictly validate 2-10 contiguous levels, modalities, actions, and curated starters', () => {
    assert.equal(SCORE_VERSION, 'jev-score-v1');
    assert.equal(SCORE_LIMITS.minLevels, 2);
    assert.equal(SCORE_LIMITS.maxLevels, 10);
    assert.equal(SCORE_LIMITS.maxRules, 8);

    // Boundary level counts: 2 and 10 succeed.
    const minScore = parseScore(makeScoreDef({ levels: makeScoreLevels(2) }));
    assert.equal(minScore.levels.length, 2);
    assert.equal(Object.hasOwn(minScore, 'contextSource'), false);

    const maxScore = parseScore(makeScoreDef({ levels: makeScoreLevels(10) }));
    assert.equal(maxScore.levels.length, 10);
    const crit = scoreCriteria(maxScore);
    assert.deepEqual(Object.keys(crit), ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9']);
    assert.equal(crit['0'], 'Level 0: Observable severity criteria for level 0.');

    // Image modality defaults contextSource to image_only and accepts posting_message.
    const imgDefault = parseScore(makeScoreDef({ modality: 'image' }));
    assert.equal(imgDefault.contextSource, 'image_only');
    const imgPosting = parseScore(makeScoreDef({ modality: 'image', contextSource: 'posting_message' }));
    assert.equal(imgPosting.contextSource, 'posting_message');

    // Text modality rejects contextSource; image modality rejects unknown contextSource.
    throwsCode(() => parseScore(makeScoreDef({ modality: 'text', contextSource: 'image_only' })), 'score_context_source_requires_image_modality');
    throwsCode(() => parseScore(makeScoreDef({ modality: 'image', contextSource: 'channel_history' as never })), 'invalid_score_context_source');

    // Invalid versions, modalities, and level counts.
    throwsCode(() => parseScore(makeScoreDef({ version: 'jev-score-v2' as never })), 'unsupported_score_version');
    throwsCode(() => parseScore(makeScoreDef({ modality: 'audio' as never })), 'invalid_score_modality');
    throwsCode(() => parseScore(makeScoreDef({ levels: makeScoreLevels(1) })), 'invalid_score_levels');
    throwsCode(() => parseScore(makeScoreDef({ levels: makeScoreLevels(11) })), 'invalid_score_levels');
    throwsCode(() => parseScore({ ...makeScoreDef(), extra: true }), 'unknown_field');

    // Contiguity & ordering failures: gap, duplicate, 1-based, reversed, float.
    throwsCode(
        () => parseScore(makeScoreDef({ levels: [makeScoreLevels(2)[0]!, { ...makeScoreLevels(2)[1]!, score: 2 }] })),
        'non_contiguous_score_levels',
    );
    throwsCode(
        () => parseScore(makeScoreDef({ levels: [makeScoreLevels(2)[0]!, { ...makeScoreLevels(2)[1]!, score: 0 }] })),
        'non_contiguous_score_levels',
    );
    throwsCode(
        () => parseScore(makeScoreDef({ levels: [{ ...makeScoreLevels(2)[0]!, score: 1 }, { ...makeScoreLevels(2)[1]!, score: 2 }] })),
        'non_contiguous_score_levels',
    );
    throwsCode(
        () => parseScore(makeScoreDef({ levels: [makeScoreLevels(2)[1]!, makeScoreLevels(2)[0]!] })),
        'non_contiguous_score_levels',
    );
    throwsCode(
        () => parseScore(makeScoreDef({ levels: [{ ...makeScoreLevels(2)[0]!, score: 0.5 }, makeScoreLevels(2)[1]!] })),
        'invalid_number',
    );

    // Empty labels/descriptions, invalid action, non-punitive delete smuggling, invalid timeoutSeconds.
    throwsCode(() => parseScore(makeScoreDef({ levels: [{ ...makeScoreLevels(2)[0]!, label: '   ' }, makeScoreLevels(2)[1]!] })), 'invalid_text');
    throwsCode(() => parseScore(makeScoreDef({ levels: [{ ...makeScoreLevels(2)[0]!, description: '' }, makeScoreLevels(2)[1]!] })), 'invalid_text');
    throwsCode(() => parseScore(makeScoreDef({ levels: [{ ...makeScoreLevels(2)[0]!, action: 'mute' as Action }, makeScoreLevels(2)[1]!] })), 'invalid_action');
    throwsCode(() => parseScore(makeScoreDef({ levels: [{ ...makeScoreLevels(2)[0]!, action: 'none', deleteMessage: true }, makeScoreLevels(2)[1]!] })), 'nonpunitive_rule_cannot_delete');
    throwsCode(() => parseScore(makeScoreDef({ levels: [makeScoreLevels(2)[0]!, { ...makeScoreLevels(2)[1]!, action: 'review', deleteMessage: true }] })), 'nonpunitive_rule_cannot_delete');
    throwsCode(() => parseScore(makeScoreDef({ levels: [makeScoreLevels(2)[0]!, { ...makeScoreLevels(2)[1]!, timeoutSeconds: 0 }] })), 'invalid_number');
    throwsCode(() => parseScore(makeScoreDef({ levels: [makeScoreLevels(2)[0]!, { ...makeScoreLevels(2)[1]!, timeoutSeconds: 2419201 }] })), 'invalid_number');

    // Curated starters: 2-3 safe, valid, non-punitive rubrics.
    assert.ok(SCORE_STARTERS.length >= 2 && SCORE_STARTERS.length <= 3);
    const starterIds = new Set<string>();
    for (const starter of SCORE_STARTERS) {
        assert.ok(!starterIds.has(starter.id), `Duplicate score starter id ${starter.id}`);
        starterIds.add(starter.id);
        const parsed = parseScore(starter.definition);
        assert.deepEqual(parsed, starter.definition);
        for (const lvl of parsed.levels) {
            assert.ok(lvl.action === 'none' || lvl.action === 'review', `Starter ${starter.id} level ${lvl.score} must be non-punitive`);
            assert.equal(lvl.deleteMessage, false);
        }
        const c = scoreCriteria(parsed);
        assert.equal(Object.keys(c).length, parsed.levels.length);
    }
});

test('parseChoice and choiceCriteria strictly validate 2-255 categories, key regex, reviewChannelId, and curated starters', () => {
    assert.equal(CHOICE_VERSION, 'jev-choice-v1');
    assert.equal(CHOICE_LIMITS.minCategories, 2);
    assert.equal(CHOICE_LIMITS.maxCategories, 255);
    assert.equal(CHOICE_LIMITS.maxRules, 8);

    // Boundary counts: 2 and 255 succeed.
    const minChoice = parseChoice(makeChoiceDef({ categories: makeChoiceCategories(2) }));
    assert.equal(minChoice.categories.length, 2);
    assert.equal(Object.hasOwn(minChoice, 'contextSource'), false);

    const maxChoice = parseChoice(makeChoiceDef({ categories: makeChoiceCategories(255) }));
    assert.equal(maxChoice.categories.length, 255);
    const crit = choiceCriteria(maxChoice);
    assert.equal(Object.keys(crit).length, 255);
    assert.equal(crit.cat_0, 'Observable criteria for category 0.');
    assert.equal(crit.cat_254, 'Observable criteria for category 254.');

    // reviewChannelId optional / null / valid snowflake / invalid.
    const withChannel = parseChoice(
        makeChoiceDef({
            categories: [
                { ...makeChoiceCategories(2)[0]!, reviewChannelId: CHANNEL_ID },
                { ...makeChoiceCategories(2)[1]!, reviewChannelId: null },
            ],
        }),
    );
    assert.equal(withChannel.categories[0]!.reviewChannelId, CHANNEL_ID);
    assert.equal(withChannel.categories[1]!.reviewChannelId, null);

    // Omitting reviewChannelId normalizes cleanly to null.
    const omittedReviewChannel = makeChoiceCategories(2).map(({ reviewChannelId: _omit, ...rest }) => rest);
    const parsedOmitted = parseChoice({ ...makeChoiceDef(), categories: omittedReviewChannel });
    assert.equal(parsedOmitted.categories[0]!.reviewChannelId, null);

    throwsCode(
        () => parseChoice(makeChoiceDef({ categories: [{ ...makeChoiceCategories(2)[0]!, reviewChannelId: 'not-a-snowflake' }, makeChoiceCategories(2)[1]!] })),
        'invalid_channel',
    );
    throwsCode(
        () => parseChoice(makeChoiceDef({ categories: [{ ...makeChoiceCategories(2)[0]!, reviewChannelId: '123' }, makeChoiceCategories(2)[1]!] })),
        'invalid_channel',
    );

    // Image vs text modality contextSource rules.
    assert.equal(parseChoice(makeChoiceDef({ modality: 'image' })).contextSource, 'image_only');
    assert.equal(parseChoice(makeChoiceDef({ modality: 'image', contextSource: 'posting_message' })).contextSource, 'posting_message');
    throwsCode(() => parseChoice(makeChoiceDef({ modality: 'text', contextSource: 'image_only' })), 'choice_context_source_requires_image_modality');
    throwsCode(() => parseChoice(makeChoiceDef({ modality: 'image', contextSource: 'bad' as never })), 'invalid_choice_context_source');

    // Category count limits.
    throwsCode(() => parseChoice(makeChoiceDef({ categories: makeChoiceCategories(1) })), 'invalid_choice_categories');
    throwsCode(() => parseChoice(makeChoiceDef({ categories: makeChoiceCategories(256) })), 'invalid_choice_categories');

    // Key regex ^[a-z][a-z0-9_]{0,47}$ + forbidden prototype keys + duplicate detection.
    const maxLenKey = 'a' + 'b'.repeat(47);
    assert.equal(
        parseChoice(makeChoiceDef({ categories: [{ ...makeChoiceCategories(2)[0]!, key: maxLenKey }, makeChoiceCategories(2)[1]!] })).categories[0]!.key,
        maxLenKey,
    );
    for (const badKey of ['', '0abc', '_abc', 'Upper', 'has-hyphen', 'has space', 'a' + 'b'.repeat(48), '__proto__', 'constructor', 'prototype']) {
        throwsCode(
            () => parseChoice(makeChoiceDef({ categories: [{ ...makeChoiceCategories(2)[0]!, key: badKey }, makeChoiceCategories(2)[1]!] })),
            'invalid_choice_key',
        );
    }
    throwsCode(
        () => parseChoice(makeChoiceDef({ categories: [{ ...makeChoiceCategories(2)[0]!, key: 'dup' }, { ...makeChoiceCategories(2)[1]!, key: 'dup' }] })),
        'duplicate_choice_key',
    );

    // Threshold, action, deleteMessage, timeoutSeconds validation.
    throwsCode(
        () => parseChoice(makeChoiceDef({ categories: [{ ...makeChoiceCategories(2)[0]!, threshold: 0.49 }, makeChoiceCategories(2)[1]!] })),
        'match_threshold_must_be_a_finite_number_from_0.5_to_1.0',
    );
    throwsCode(
        () => parseChoice(makeChoiceDef({ categories: [{ ...makeChoiceCategories(2)[0]!, threshold: 1.01 }, makeChoiceCategories(2)[1]!] })),
        'match_threshold_must_be_a_finite_number_from_0.5_to_1.0',
    );
    throwsCode(
        () => parseChoice(makeChoiceDef({ categories: [{ ...makeChoiceCategories(2)[0]!, action: 'none', deleteMessage: true }, makeChoiceCategories(2)[1]!] })),
        'nonpunitive_rule_cannot_delete',
    );
    throwsCode(
        () => parseChoice(makeChoiceDef({ categories: [{ ...makeChoiceCategories(2)[0]!, action: 'review', deleteMessage: true }, makeChoiceCategories(2)[1]!] })),
        'nonpunitive_rule_cannot_delete',
    );
    throwsCode(
        () => parseChoice(makeChoiceDef({ categories: [{ ...makeChoiceCategories(2)[0]!, timeoutSeconds: 2419201 }, makeChoiceCategories(2)[1]!] })),
        'invalid_number',
    );

    // Curated starters: 2-3 safe, valid, non-punitive taxonomies.
    assert.ok(CHOICE_STARTERS.length >= 2 && CHOICE_STARTERS.length <= 3);
    const starterIds = new Set<string>();
    for (const starter of CHOICE_STARTERS) {
        assert.ok(!starterIds.has(starter.id), `Duplicate choice starter id ${starter.id}`);
        starterIds.add(starter.id);
        const parsed = parseChoice(starter.definition);
        assert.deepEqual(parsed, starter.definition);
        for (const cat of parsed.categories) {
            assert.ok(cat.action === 'none' || cat.action === 'review', `Starter ${starter.id} category ${cat.key} must be non-punitive`);
            assert.equal(cat.deleteMessage, false);
            assert.equal(cat.reviewChannelId, null);
        }
        const c = choiceCriteria(parsed);
        assert.equal(Object.keys(c).length, parsed.categories.length);
    }
    const triage = CHOICE_STARTERS.find(s => s.id === 'moderation_triage_text');
    assert.ok(triage);
    assert.deepEqual(
        triage.definition.categories.map(c => c.key),
        ['benign', 'spam', 'scam', 'harassment', 'self_harm_or_crisis'],
    );
});

test('parseRule enforces score/choice pairing, severe secondVerification, localize restrictions, and confidenceGate bounds', () => {
    assert.deepEqual(RULE_TYPES, ['individual', 'group', 'any_match', 'any_image', 'content', 'text', 'score', 'choice']);

    // Score rule validation.
    const scoreInput = baseRuleInput({
        type: 'score',
        referenceId: null,
        groupId: null,
        mode: 'exact',
        action: 'review',
        score: makeScoreDef(),
    });
    const parsedScoreRule = parseRule(scoreInput);
    assert.equal(parsedScoreRule.type, 'score');
    assert.ok(parsedScoreRule.score);
    assert.equal(Object.hasOwn(parsedScoreRule, 'choice'), false);
    assert.equal(Object.hasOwn(parsedScoreRule, 'localize'), false);
    assert.equal(Object.hasOwn(parsedScoreRule, 'confidenceGate'), false);

    // Score rule with severe level enforces secondVerification = true.
    const severeScoreRule = parseRule({
        ...scoreInput,
        secondVerification: false,
        score: makeScoreDef({
            levels: [
                makeScoreLevels(2)[0]!,
                { ...makeScoreLevels(2)[1]!, action: 'ban', deleteMessage: true },
            ],
        }),
    });
    assert.equal(severeScoreRule.secondVerification, true);

    throwsCode(() => parseRule({ ...scoreInput, score: undefined }), 'object_required');
    throwsCode(() => parseRule({ ...scoreInput, mode: 'partial' }), 'score_has_no_similarity_mode');
    throwsCode(() => parseRule(baseRuleInput({ score: makeScoreDef() })), 'score_definition_requires_score_rule');
    throwsCode(() => parseRule({ ...scoreInput, localize: true }), 'box_localization_not_supported_for_rule');

    // Choice rule validation.
    const choiceInput = baseRuleInput({
        type: 'choice',
        referenceId: null,
        groupId: null,
        mode: 'exact',
        action: 'review',
        choice: makeChoiceDef(),
    });
    const parsedChoiceRule = parseRule(choiceInput);
    assert.equal(parsedChoiceRule.type, 'choice');
    assert.ok(parsedChoiceRule.choice);
    assert.equal(Object.hasOwn(parsedChoiceRule, 'score'), false);

    // Choice rule with severe category enforces secondVerification = true.
    const severeChoiceRule = parseRule({
        ...choiceInput,
        secondVerification: false,
        choice: makeChoiceDef({
            categories: [
                makeChoiceCategories(2)[0]!,
                { ...makeChoiceCategories(2)[1]!, action: 'kick', deleteMessage: false },
            ],
        }),
    });
    assert.equal(severeChoiceRule.secondVerification, true);

    throwsCode(() => parseRule({ ...choiceInput, choice: undefined }), 'object_required');
    throwsCode(() => parseRule({ ...choiceInput, mode: 'transformed' }), 'choice_has_no_similarity_mode');
    throwsCode(() => parseRule(baseRuleInput({ choice: makeChoiceDef() })), 'choice_definition_requires_choice_rule');
    throwsCode(() => parseRule({ ...choiceInput, localize: true }), 'box_localization_not_supported_for_rule');

    // localize === true allowed ONLY on content OR (individual | group | any_match with mode === 'partial').
    const contentBase = baseRuleInput({
        type: 'content',
        referenceId: null,
        groupId: null,
        mode: 'exact',
        content: CONTENT_PRESETS[0]!.definition,
    });
    assert.equal(parseRule({ ...contentBase, localize: true }).localize, true);

    for (const refCase of [
        baseRuleInput({ type: 'individual', referenceId: randomUUID(), groupId: null }),
        baseRuleInput({ type: 'group', referenceId: null, groupId: randomUUID() }),
        baseRuleInput({ type: 'any_match', referenceId: null, groupId: null }),
    ]) {
        assert.equal(parseRule({ ...refCase, mode: 'partial', localize: true }).localize, true);
        for (const nonPartial of ['exact', 'transformed', 'semantic'] as Mode[]) {
            throwsCode(
                () => parseRule({ ...refCase, mode: nonPartial, localize: true }),
                'box_localization_not_supported_for_rule',
            );
        }
    }

    // Disallowed on text and any_image.
    throwsCode(
        () => parseRule(baseRuleInput({ type: 'text', referenceId: null, mode: 'exact', text: TEXT_STARTERS[0]!.definition, localize: true })),
        'box_localization_not_supported_for_rule',
    );
    throwsCode(
        () => parseRule(baseRuleInput({ type: 'any_image', referenceId: null, mode: 'exact', localize: true })),
        'box_localization_not_supported_for_rule',
    );
    throwsCode(() => parseRule({ ...contentBase, localize: 'true' }), 'invalid_boolean');

    // confidenceGate validation & omission when null/undefined.
    assert.equal(parseRule({ ...contentBase, confidenceGate: 0.05 }).confidenceGate, 0.05);
    assert.equal(parseRule({ ...contentBase, confidenceGate: 0.72 }).confidenceGate, 0.72);
    assert.equal(parseRule({ ...contentBase, confidenceGate: 1.0 }).confidenceGate, 1.0);
    assert.equal(Object.hasOwn(parseRule({ ...contentBase, confidenceGate: null }), 'confidenceGate'), false);
    assert.equal(Object.hasOwn(parseRule({ ...contentBase, localize: false }), 'localize'), false);
    throwsCode(() => parseRule({ ...contentBase, confidenceGate: 0.04 }), 'invalid_confidence_gate');
    throwsCode(() => parseRule({ ...contentBase, confidenceGate: 1.01 }), 'invalid_confidence_gate');
    throwsCode(() => parseRule({ ...contentBase, confidenceGate: NaN }), 'invalid_confidence_gate');
});

test('Settings opt-in defaults are disabled/null and storedSettings preserves existing guild settings without drift', () => {
    assert.equal(DEFAULT_SETTINGS.scoreRulesEnabled, false);
    assert.equal(DEFAULT_SETTINGS.choiceRulesEnabled, false);
    assert.equal(DEFAULT_SETTINGS.boxLocalizationEnabled, false);
    assert.equal(DEFAULT_SETTINGS.confidenceGate, null);

    // Legacy persisted settings (no Wave 7a fields, non-default threshold order, legacy model).
    const legacyRaw = {
        monitoring: true,
        enforcement: false,
        model: 'jev-1.14.0',
        thresholds: {
            ban: 0.95,
            kick: 0.92,
            timeout: 0.9,
            warn: 0.75,
            delete: 0.72,
            none: 0.7,
            review: 0.6,
        },
    };
    const loaded = storedSettings(legacyRaw);
    assert.equal(loaded.model, 'jev-1.14.0');
    assert.equal(loaded.scoreRulesEnabled, false);
    assert.equal(loaded.choiceRulesEnabled, false);
    assert.equal(loaded.boxLocalizationEnabled, false);
    assert.equal(loaded.confidenceGate, null);
    assert.deepEqual(Object.keys(loaded.thresholds), ['ban', 'kick', 'timeout', 'warn', 'delete', 'none', 'review']);

    // Partial update against legacy defaults lacking Wave 7a keys safely fills disabled/null defaults.
    const legacyDefaults = { ...DEFAULT_SETTINGS };
    delete legacyDefaults.scoreRulesEnabled;
    delete legacyDefaults.choiceRulesEnabled;
    delete legacyDefaults.boxLocalizationEnabled;
    delete legacyDefaults.confidenceGate;
    const patched = parseSettings({ monitoring: false }, legacyDefaults);
    assert.equal(patched.monitoring, false);
    assert.equal(patched.scoreRulesEnabled, false);
    assert.equal(patched.choiceRulesEnabled, false);
    assert.equal(patched.boxLocalizationEnabled, false);
    assert.equal(patched.confidenceGate, null);

    // Explicit opt-in values validate and round-trip cleanly.
    const optedIn = parseSettings({
        scoreRulesEnabled: true,
        choiceRulesEnabled: true,
        boxLocalizationEnabled: true,
        confidenceGate: 0.65,
    });
    assert.equal(optedIn.scoreRulesEnabled, true);
    assert.equal(optedIn.choiceRulesEnabled, true);
    assert.equal(optedIn.boxLocalizationEnabled, true);
    assert.equal(optedIn.confidenceGate, 0.65);

    // Clearing confidenceGate back to null works while preserving other settings.
    const cleared = parseSettings({ confidenceGate: null }, optedIn);
    assert.equal(cleared.confidenceGate, null);
    assert.equal(cleared.scoreRulesEnabled, true);

    // Strict validation rejects bad types & out-of-range gates.
    throwsCode(() => parseSettings({ scoreRulesEnabled: 'true' }), 'invalid_boolean');
    throwsCode(() => parseSettings({ choiceRulesEnabled: 1 }), 'invalid_boolean');
    throwsCode(() => parseSettings({ boxLocalizationEnabled: 'false' }), 'invalid_boolean');
    throwsCode(() => parseSettings({ confidenceGate: 0.04 }), 'invalid_confidence_gate');
    throwsCode(() => parseSettings({ confidenceGate: 1.5 }), 'invalid_confidence_gate');
    throwsCode(() => parseSettings({ confidenceGate: '0.5' }), 'invalid_confidence_gate');
});

test('ZERO approval fingerprint drift for all existing rule types and immediate invalidation when Wave 7a fields change', () => {
    const ref = makeRefImage();
    const groupId = randomUUID();
    const refInGroup: ReferenceImage = { ...makeRefImage(), groupId };
    const images = [ref, refInGroup];

    const legacySettings = storedSettings({
        model: 'jev-1.14.0',
        monitoring: true,
        enforcement: true,
        textModerationEnabled: true,
        contentMessageContext: true,
        anyImageEnabled: true,
        thresholds: { ...DEFAULT_SETTINGS.thresholds },
    });

    const existingInputs: Record<string, unknown>[] = [
        baseRuleInput({ type: 'individual', referenceId: ref.id, groupId: null, mode: 'exact' }),
        baseRuleInput({ type: 'group', referenceId: null, groupId, mode: 'transformed' }),
        baseRuleInput({ type: 'any_match', referenceId: null, groupId: null, mode: 'partial' }),
        baseRuleInput({ type: 'any_image', referenceId: null, groupId: null, mode: 'exact', action: 'delete' }),
        baseRuleInput({ type: 'content', referenceId: null, groupId: null, mode: 'exact', content: CONTENT_PRESETS[0]!.definition }),
        baseRuleInput({ type: 'text', referenceId: null, groupId: null, mode: 'exact', text: TEXT_STARTERS[0]!.definition }),
    ];

    for (const rawInput of existingInputs) {
        const parsed = parseRule(rawInput);
        // Optional Wave 7a fields must NEVER be materialized when omitted.
        assert.equal(Object.hasOwn(parsed, 'score'), false);
        assert.equal(Object.hasOwn(parsed, 'choice'), false);
        assert.equal(Object.hasOwn(parsed, 'localize'), false);
        assert.equal(Object.hasOwn(parsed, 'confidenceGate'), false);

        // Passing explicit unused values (localize: false, confidenceGate: null) also preserves exact keys.
        const parsedExplicitUnused = parseRule({ ...rawInput, localize: false, confidenceGate: null });
        assert.deepEqual(parsedExplicitUnused, parsed);

        const base = baseRecord(GUILD_ID, randomUUID());
        const ruleRecord: Rule = { ...base, ...parsed, approval: null };
        const ruleExplicitUnused: Rule = { ...base, ...parsedExplicitUnused, approval: null };

        // Exact bit-for-bit match against pre-Wave-7a fingerprint calculation.
        const expectedFp = preWave7aFingerprint(ruleRecord, images, legacySettings);
        assert.equal(fingerprint(ruleRecord, images, legacySettings), expectedFp);
        assert.equal(fingerprint(ruleExplicitUnused, images, legacySettings), expectedFp);

        // Opt-in Wave 7a guild toggles do NOT alter existing rule approval fingerprints.
        const withWave7aSettings = parseSettings(
            { scoreRulesEnabled: true, choiceRulesEnabled: true, boxLocalizationEnabled: true, confidenceGate: 0.7 },
            legacySettings,
        );
        assert.equal(fingerprint(ruleRecord, images, withWave7aSettings), expectedFp);
    }

    // Enabling localize or setting confidenceGate on a rule MUST change its fingerprint.
    const partialBase = baseRecord(GUILD_ID, randomUUID());
    const partialRule: Rule = {
        ...partialBase,
        ...parseRule(baseRuleInput({ type: 'individual', referenceId: ref.id, mode: 'partial' })),
        approval: null,
    };
    const localizedRule: Rule = {
        ...partialBase,
        ...parseRule(baseRuleInput({ type: 'individual', referenceId: ref.id, mode: 'partial', localize: true })),
        approval: null,
    };
    const gatedRule: Rule = {
        ...partialBase,
        ...parseRule(baseRuleInput({ type: 'individual', referenceId: ref.id, mode: 'partial', confidenceGate: 0.7 })),
        approval: null,
    };
    assert.notEqual(fingerprint(partialRule, images, legacySettings), fingerprint(localizedRule, images, legacySettings));
    assert.notEqual(fingerprint(partialRule, images, legacySettings), fingerprint(gatedRule, images, legacySettings));

    // Mutating a score level or choice category invalidates fingerprints.
    const scoreBase = baseRecord(GUILD_ID, randomUUID());
    const scoreRuleA: Rule = {
        ...scoreBase,
        ...parseRule(baseRuleInput({ type: 'score', referenceId: null, mode: 'exact', action: 'review', score: makeScoreDef() })),
        approval: null,
    };
    const editedLevels = makeScoreLevels(4);
    editedLevels[2]!.description = 'Edited rubric tier description.';
    const scoreRuleB: Rule = {
        ...scoreBase,
        ...parseRule(baseRuleInput({ type: 'score', referenceId: null, mode: 'exact', action: 'review', score: makeScoreDef({ levels: editedLevels }) })),
        approval: null,
    };
    assert.notEqual(fingerprint(scoreRuleA, [], legacySettings), fingerprint(scoreRuleB, [], legacySettings));

    const choiceBase = baseRecord(GUILD_ID, randomUUID());
    const choiceRuleA: Rule = {
        ...choiceBase,
        ...parseRule(baseRuleInput({ type: 'choice', referenceId: null, mode: 'exact', action: 'review', choice: makeChoiceDef() })),
        approval: null,
    };
    const editedCats = makeChoiceCategories(3);
    editedCats[1]!.reviewChannelId = CHANNEL_ID;
    const choiceRuleB: Rule = {
        ...choiceBase,
        ...parseRule(baseRuleInput({ type: 'choice', referenceId: null, mode: 'exact', action: 'review', choice: makeChoiceDef({ categories: editedCats }) })),
        approval: null,
    };
    assert.notEqual(fingerprint(choiceRuleA, [], legacySettings), fingerprint(choiceRuleB, [], legacySettings));
});

test('Match, Calibration, ContentEvidence, and TextEvidence accept additive Wave 7a fields backward-compatibly', () => {
    const box: BoxResult = validateBoxResult({
        top: 0.12,
        bottom: 0.48,
        left: 0.25,
        right: 0.75,
        confidence: 0.91,
        label: 'QR code',
    });
    const scoreEvidence: ScoreEvidence = {
        version: SCORE_VERSION,
        modality: 'text',
        score: 2.4,
        confidence: 0.87,
        probabilities: { '0': 0.02, '1': 0.08, '2': 0.45, '3': 0.45 },
        legend: scoreCriteria(makeScoreDef()),
        selectedLevel: makeScoreLevels(4)[2]!,
        eligible: true,
        status: 'detected',
        blockedReasons: [],
        decision: {
            ruleRevision: 1,
            effectiveThreshold: 0.7,
            confidenceGate: 0.6,
            action: 'review',
            priority: 0,
            automatic: false,
            secondVerification: false,
            deleteMessage: false,
            timeoutSeconds: 600,
            approvalFingerprint: null,
        },
    };
    const choiceEvidence: ChoiceEvidence = {
        version: CHOICE_VERSION,
        modality: 'image',
        choice: 'cat_1',
        confidence: 0.84,
        probabilities: { cat_0: 0.05, cat_1: 0.85, cat_2: 0.1 },
        selectedCategory: makeChoiceCategories(3)[1]!,
        eligible: true,
        status: 'detected',
        blockedReasons: [],
        decision: {
            ruleRevision: 1,
            effectiveThreshold: 0.7,
            confidenceGate: 0.6,
            action: 'review',
            reviewChannelId: CHANNEL_ID,
            priority: 0,
            automatic: false,
            secondVerification: false,
            deleteMessage: false,
            timeoutSeconds: 600,
            approvalFingerprint: null,
        },
    };

    const scoreMatch: Match = {
        ruleId: randomUUID(),
        referenceId: null,
        provenance: 'score',
        probability: 0.87,
        verified: false,
        model: DEFAULT_SETTINGS.model,
        attachmentId: 'text',
        score: scoreEvidence,
    };
    const choiceMatch: Match = {
        ruleId: randomUUID(),
        referenceId: null,
        provenance: 'choice',
        probability: 0.85,
        verified: false,
        model: DEFAULT_SETTINGS.model,
        attachmentId: 'att-1',
        choice: choiceEvidence,
        boxes: [box],
    };
    const calibration: Calibration = {
        ...baseRecord(GUILD_ID, randomUUID()),
        ruleId: choiceMatch.ruleId,
        fingerprint: 'f'.repeat(64),
        model: DEFAULT_SETTINGS.model,
        expected: true,
        predicted: true,
        probability: 0.85,
        provenance: 'jev',
        sampleSha256: 'b'.repeat(64),
        actor: USER_ID,
        score: scoreEvidence,
        choice: choiceEvidence,
        boxes: [box],
    };
    const contentEvidence: ContentEvidence = {
        decision: {
            ruleRevision: 1,
            ruleThreshold: 0.7,
            actionFloor: 0.7,
            effectiveThreshold: 0.7,
            action: 'review',
            priority: 0,
            automatic: false,
            secondVerification: false,
            deleteMessage: false,
            timeoutSeconds: 600,
            approvalFingerprint: null,
            globalEnforcement: false,
            highImpactEnabled: false,
            contextEnabled: false,
            uncertain: 'review',
        },
        definition: CONTENT_PRESETS[0]!.definition,
        promptVersion: CONTENT_VERSION,
        correlationId: randomUUID(),
        contextSource: 'image_only',
        contextSha256: null,
        sampleSha256: 'c'.repeat(64),
        normalizationVersion: NORMALIZATION_HASH_VERSION,
        readability: 'readable',
        readabilityConfidence: 0.93,
        readabilityProbabilities: {
            no_visible_text: 0.01,
            readable: 0.94,
            partially_readable: 0.03,
            insufficient_detail: 0.01,
            unsupported: 0.01,
        },
        context: 'solicitation',
        contextConfidence: 0.89,
        contextProbabilities: { solicitation: 0.9, endorsement: 0.1 },
        boxes: [box],
        depictedProbability: 0.92,
        promotionProbability: 0.91,
        signals: {},
        eligible: true,
        status: 'detected',
        blockedReasons: [],
    };
    const textEvidence: TextEvidence = {
        modality: 'text',
        promptVersion: TEXT_VERSION,
        definition: TEXT_STARTERS[0]!.definition,
        sampleSha256: 'd'.repeat(64),
        correlationId: randomUUID(),
        normalizationVersion: 'utf8-exact-v1',
        decision: {
            ruleRevision: 1,
            ruleThreshold: 0.7,
            actionFloor: 0.7,
            effectiveThreshold: 0.7,
            approvalFingerprint: null,
        },
        eligible: true,
        status: 'detected',
        blockedReasons: [],
        context: 'solicitation',
        contextConfidence: 0.88,
        contextProbabilities: { solicitation: 0.9, other: 0.1 },
        promotionProbability: 0.91,
        sufficientProbability: 0.95,
    };

    assert.equal(scoreMatch.provenance, 'score');
    assert.equal(choiceMatch.provenance, 'choice');
    assert.equal(choiceMatch.boxes?.[0]?.label, 'QR code');
    assert.equal(calibration.choice?.selectedCategory.key, 'cat_1');
    assert.equal(contentEvidence.readabilityConfidence, 0.93);
    assert.equal(contentEvidence.contextConfidence, 0.89);
    assert.equal(contentEvidence.boxes?.length, 1);
    assert.equal(textEvidence.contextConfidence, 0.88);
    assert.equal(ACTIONS.length, 7);
});
