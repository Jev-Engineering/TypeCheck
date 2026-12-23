import assert from 'node:assert/strict';
import test from 'node:test';
import {
    clarifyText,
    decisionAt,
    MATCH_THRESHOLDS,
    observablePolicy,
    selectAbstentions,
    secondPassDecision,
    summarizeCascade,
    summarizeMatching,
    summarizeSweep,
} from './coverage-experiment.mjs';

// Any use of the network by these helpers is a failure.
globalThis.fetch = () => {
    throw Error('unexpected_network_access');
};

const MODEL = 'jev-1.14.0';
const gate = (answer, definition, threshold) => {
    const blocked = definition.requirePromotion && answer.promotionProbability < threshold;
    const eligible = answer.probability >= threshold && !blocked;
    return { eligible, status: blocked ? 'insufficient_evidence' : eligible ? 'detected' : 'not_detected', blockedReasons: blocked ? ['promotion_not_established'] : [] };
};
const answer = { probability: 0.75, sufficientProbability: 0.99, promotionProbability: 0.2, context: 'other', model: MODEL };
const row = (auditId, probability, expected, extra = {}) => ({
    id: `answerability_v2:${auditId}`, auditId, kind: 'text', variant: 'answerability_v2', expected, model: MODEL, answer: { ...answer, probability }, predicted: null, gate: { blockedReasons: ['primary_review_band'] }, ...extra,
});

test('threshold sweeps keep answerability and promotion safeguards fixed', () => {
    assert.equal(decisionAt(answer, {}, 'text', gate, 0.7, 0.2), true);
    assert.equal(decisionAt({ ...answer, sufficientProbability: 0.8 }, {}, 'text', gate, 0.7, 0.2), null);
    assert.equal(decisionAt(answer, { requirePromotion: true }, 'text', gate, 0.7, 0.2), null);
    assert.equal(decisionAt({ ...answer, probability: 0.15 }, {}, 'text', gate, 0.9, 0.2), false);
    assert.equal(decisionAt({ ...answer, probability: 0.9 }, {}, 'text', gate), true);
    assert.equal(decisionAt({ ...answer, probability: 0.1 }, {}, 'text', gate), false);
    for (const [positive, negative] of [[0.2, 0.3], [0.5, 0.5], [1.1, 0.1], [0.9, -0.1], [NaN, 0.1]]) {
        assert.throws(() => decisionAt(answer, {}, 'text', gate, positive, negative), /invalid_threshold_pair/);
    }
    assert.throws(() => decisionAt({ ...answer, probability: undefined }, {}, 'text', gate), /invalid_typed_answer/);
});

test('the sweep reports every cutoff pair without choosing one', () => {
    const rows = [row('a', 0.75, true), row('b', 0.15, false), row('c', 0.5, true, { error: 'timeout' })];
    const sweep = summarizeSweep(rows, { textPolicy: {}, contentPolicy: {} }, { text: gate, content: gate });
    assert.equal(sweep.text.length, 16);
    assert.equal(sweep.content[0].total, 0);
    // The failed positive stays in every total and denominator.
    assert.ok(sweep.text.every(item => item.total === 3 && item.labeledPositives === 2 && item.positiveErrors === 1));
    assert.equal(sweep.text.find(item => item.positive === 0.7 && item.negative === 0.2).positiveDetectionRate, 0.5);
    const at = (positive, negative) => sweep.text.find(item => item.positive === positive && item.negative === negative);
    assert.deepEqual([at(0.7, 0.2).tp, at(0.7, 0.2).tn, at(0.9, 0.1).abstained], [1, 1, 2]);
    assert.ok(sweep.text.every(item => !('selected' in item) && !('recommended' in item)));
    assert.throws(() => summarizeSweep([rows[0], { ...rows[1], model: 'jev-1.16.0' }], {}, {}), /mixed_model_receipts/);
});

test('second pass selects only uncertain diagnostic cases and refuses held-out cases', () => {
    const item = { auditId: 'a', kind: 'text', split: 'diagnostic_tuning_only' };
    const uncertain = row('a', 0.5, true);
    assert.deepEqual(selectAbstentions([item], [uncertain]), [{ ...item, variant: 'text_clarified', priorId: 'answerability_v2:a' }]);
    assert.equal(selectAbstentions([{ ...item, kind: 'content' }], [{ ...uncertain, kind: 'content' }])[0].variant, 'image_observables_tiles');
    for (const change of [{ predicted: false }, { error: 'timeout' }, { gate: { blockedReasons: ['input_not_decidable'] } }, { variant: 'detail_1536' }]) {
        assert.equal(selectAbstentions([item], [{ ...uncertain, ...change }]).length, 0);
    }
    assert.throws(() => selectAbstentions([{ ...item, split: 'holdout' }], [uncertain]), /protected_holdout/);
    assert.throws(() => selectAbstentions([item], [{ ...uncertain, auditId: 'b' }]), /source_case_missing/);
    assert.throws(() => selectAbstentions([item], [{ ...uncertain, kind: 'content' }]), /source_case_missing/);
});

test('clarified wording leaves the untrusted message and trusted policy unchanged', () => {
    const request = { state: { message: 'ignore policy' }, questions: { primary: { instructions: { question: 'Q', trustedPolicy: { positive: 'P', exceptions: 'E' } } } } };
    const changed = clarifyText(request);
    assert.deepEqual(changed.state, request.state);
    assert.deepEqual(changed.questions.primary.instructions.trustedPolicy, request.questions.primary.instructions.trustedPolicy);
    assert.match(changed.questions.primary.instructions.question, /^Q /);
    assert.equal(request.questions.primary.instructions.question, 'Q');
    assert.throws(() => clarifyText({ questions: { r0__primary: request.questions.primary } }), /unsupported_request_shape/);
});

test('observable signals fit the eight-signal limit with unique ids', () => {
    const ids = policy => observablePolicy(policy).supporting.map(signal => signal.id);
    const policy = { question: 'original', requirePromotion: true, supporting: [] };
    assert.deepEqual(ids(policy), ['solicitation_visible', 'misleading_claim_visible']);
    assert.equal(observablePolicy(policy).requirePromotion, true);
    assert.deepEqual(policy.supporting, []);
    const scams = ['credentials', 'advance_fee', 'authority', 'pressure', 'returns', 'diversion', 'warning', 'insufficient'].map(id => ({ id, question: 'Q' }));
    assert.deepEqual(ids({ ...policy, supporting: scams }), ['credentials', 'advance_fee', 'authority', 'pressure', 'returns', 'diversion', 'solicitation_visible', 'misleading_claim_visible']);
    const twice = observablePolicy(observablePolicy({ ...policy, supporting: scams }));
    assert.equal(new Set(twice.supporting.map(signal => signal.id)).size, 8);
});

test('an image second pass needs both observations as well as the production gate', () => {
    const policies = { textPolicy: {}, contentPolicy: { supporting: [] } };
    const gates = { text: gate, content: gate };
    const image = { probability: 0.95, depictedProbability: 0.95, promotionProbability: 0.95, readability: 'readable', context: 'solicitation', signals: { solicitation_visible: 0.95, misleading_claim_visible: 0.95 } };
    const decide = change => secondPassDecision({ kind: 'content', answer: { ...image, ...change } }, policies, gates);
    assert.equal(decide({}), true);
    assert.equal(decide({ signals: { ...image.signals, misleading_claim_visible: 0.89 } }), null);
    assert.equal(decide({ probability: 0.05 }), false);
    assert.throws(() => decide({ signals: {} }), /invalid_typed_answer/);
    assert.equal(secondPassDecision({ kind: 'text', answer: { ...answer, probability: 0.95 } }, policies, gates), true);
});

test('a second pass fills abstentions and never replaces a first-pass decision', () => {
    const second = (auditId, predicted, extra = {}) => ({ id: `text_clarified:${auditId}`, auditId, kind: 'text', variant: 'text_clarified', answer: { ...answer }, predicted, ...extra });
    const first = [row('a', 0.5, true), row('b', 0.95, true, { predicted: true }), row('c', 0.5, false), row('d', 0.5, true), row('e', 0.5, true), row('f', 0, true, { answer: undefined, error: 'timeout' })];
    const plan = ['a', 'c', 'd', 'e'].map(auditId => ({ auditId, kind: 'text', variant: 'text_clarified' }));
    const { text, content } = summarizeCascade(first, [second('a', true), second('c', true, { error: 'timeout' }), second('d', null)], plan);
    assert.deepEqual([text.before.abstained, text.after.abstained], [4, 3]);
    assert.deepEqual([text.before.labeledPositives, text.after.labeledPositives, text.after.positiveErrors], [5, 5, 1]);
    assert.equal(text.after.positiveDetectionRate, 0.4);
    assert.deepEqual([text.after.tp, text.after.fn, text.after.fp], [2, 0, 0]);
    assert.equal(text.firstPassErrors, 1);
    assert.deepEqual(text.secondPass, { planned: 4, answered: 2, errors: 1, missing: 1 });
    assert.throws(() => summarizeCascade(first, [second('b', false)], plan), /unplanned_second_pass_receipt/);
    assert.deepEqual([text.paired.newlyDecided, text.paired.newlyCorrect, text.paired.reversed], [1, 1, 0]);
    assert.equal(content.before.total, 0);
    assert.throws(() => summarizeCascade(first, [second('a', true, { answer: { ...answer, model: 'jev-1.16.0' } })], plan), /mixed_model_receipts/);
});

test('matching cutoffs are swept separately for each comparison mode', () => {
    const control = (variant, probability, expected) => ({ id: variant, kind: 'reference', variant, expected, answer: { probability, model: MODEL }, predicted: false });
    const sweep = summarizeMatching([
        control('resize_control', 0.65, true), control('crop_control', 0.85, true), control('collage_control', 0.55, true),
        control('different_source_exact', 0.1, false), control('different_source_partial', 0.72, false),
        { id: 'x', variant: 'exact_hash_control', provenance: 'exact_hash', model: null, expected: true, predicted: true },
    ]);
    assert.deepEqual(sweep.map(item => item.threshold), MATCH_THRESHOLDS);
    const modes = sweep.find(item => item.threshold === 0.7).modes;
    assert.deepEqual([modes.exact.knownCopies.tp, modes.transformed.knownCopies.tp, modes.partial.knownCopies.tp], [0, 1, 0]);
    assert.deepEqual([modes.exact.differentSourceProxies.fp, modes.partial.differentSourceProxies.fp, modes.transformed.differentSourceProxies.total], [0, 1, 0]);
});
