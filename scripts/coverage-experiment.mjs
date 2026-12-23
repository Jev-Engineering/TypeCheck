// Pure helpers for coverage diagnostics. No file, network or credential access, and never imported by the
// application. Sweeps and cascades describe one diagnostic sample; none of them selects a threshold.
import { assertAnswer, comparePaired, evidenceDecision, predictedFrom, receiptIdentity, settle, summarizeDecisions } from './benchmark-variants.mjs';

export const SWEEP_POSITIVE = [0.7, 0.8, 0.9, 0.95];
export const SWEEP_NEGATIVE = [0.05, 0.1, 0.2, 0.3];
export const MATCH_THRESHOLDS = [0.5, 0.6, 0.7, 0.8, 0.9, 0.95];
const FIRST_PASS = 'answerability_v2';
const SECOND_PASS = { text: 'text_clarified', content: 'image_observables_tiles' };
const POLICY = { text: 'textPolicy', content: 'contentPolicy' };
const COPY_CONTROL = { exact: 'resize_control', transformed: 'crop_control', partial: 'collage_control' };

/** Varies only the primary cutoffs. Answerability and promotion safeguards stay fixed at 0.9. */
export function decisionAt(answer, definition, kind, productionGate, positive = 0.9, negative = 0.1) {
    if (!(negative >= 0 && negative < positive && positive <= 1)) throw Error('invalid_threshold_pair');
    assertAnswer(answer, kind);
    const probability = answer.probability >= positive ? 1 : answer.probability <= negative ? 0 : 0.5;
    return predictedFrom(evidenceDecision({ ...answer, probability }, definition, kind, productionGate));
}

/** Second-pass wording for one text request. The message, policy and other questions are left as they were. */
export function clarifyText(request) {
    const copy = structuredClone(request);
    if (typeof copy?.questions?.primary?.instructions?.question !== 'string') throw Error('unsupported_request_shape');
    copy.questions.primary.instructions.question += ' Apply the trusted positive criteria and exceptions explicitly: identify language satisfying at least one positive criterion, preserve quoted-speaker attribution, then exclude neutral reporting or education. Civil disagreement alone is negative. Do not invent missing conversation. Assess only the supplied message.';
    return copy;
}

/**
 * Adds two required observations to an image policy. Readability and context already have their own
 * questions, so those optional signals make room, and at most six others stay, within the eight-signal limit.
 */
export function observablePolicy(policy) {
    const replaced = ['warning', 'insufficient', 'solicitation_visible', 'misleading_claim_visible'];
    return {
        ...policy,
        supporting: [
            ...policy.supporting.filter(signal => !replaced.includes(signal.id)).slice(0, 6),
            { id: 'solicitation_visible', question: 'Does the image visibly ask the recipient to provide money, credentials, account access, sensitive information or another benefit? A logo or ordinary advertisement alone is not such a request.' },
            { id: 'misleading_claim_visible', question: 'Does the image contain observable misleading claims or apparent impersonation connected to a solicitation? Urgency, a logo or unfamiliar language alone is insufficient. Do not claim verified fraud or infer private intent.' },
        ],
    };
}

/** Recomputes decisions from stored first-pass scores at each pair of cutoffs. Failed cases stay in every total. */
export function summarizeSweep(rows, policies, gates) {
    receiptIdentity(rows);
    return Object.fromEntries(['text', 'content'].map(kind => {
        const group = rows.filter(row => row.kind === kind && row.variant === FIRST_PASS);
        const definition = policies[POLICY[kind]];
        return [kind, SWEEP_POSITIVE.flatMap(positive => SWEEP_NEGATIVE.map(negative => ({
            positive,
            negative,
            ...summarizeDecisions(group.map(row => row.answer && !row.error
                ? { ...row, predicted: decisionAt(row.answer, definition, kind, gates[kind], positive, negative) }
                : settle(row))),
        })))];
    }));
}

/** Lists the uncertain diagnostic cases that a separately authorized second pass would cover. */
export function selectAbstentions(cases, rows) {
    if (cases.some(item => item.split !== 'diagnostic_tuning_only')) throw Error('protected_holdout');
    const byId = new Map(cases.map(item => [item.auditId, item]));
    return rows
        .filter(row => row.variant === FIRST_PASS && row.predicted == null && !row.error && row.gate?.blockedReasons?.includes('primary_review_band'))
        .map(row => {
            const item = byId.get(row.auditId);
            if (!item || item.kind !== row.kind) throw Error('source_case_missing');
            return { ...item, variant: SECOND_PASS[item.kind], priorId: row.id };
        });
}

/** Recomputes a second-pass decision. An image positive also needs both added observations at 0.9. */
export function secondPassDecision(row, policies, gates) {
    if (row.kind === 'text') return predictedFrom(evidenceDecision(row.answer, policies.textPolicy, 'text', gates.text));
    const { solicitation_visible: solicitation, misleading_claim_visible: misleading } = row.answer.signals ?? {};
    if (![solicitation, misleading].every(value => typeof value === 'number' && value >= 0 && value <= 1)) throw Error('invalid_typed_answer');
    const predicted = predictedFrom(evidenceDecision(row.answer, observablePolicy(policies.contentPolicy), 'content', gates.content));
    return predicted && (solicitation < 0.9 || misleading < 0.9) ? null : predicted;
}

/**
 * Applies stored second-pass receipts to first-pass abstentions. A first-pass decision is never replaced. A
 * failed or missing second pass leaves the case abstained, so it stays in the totals and is counted here.
 */
export function summarizeCascade(firstRows, secondRows, plan) {
    receiptIdentity([...firstRows, ...secondRows]);
    return Object.fromEntries(['text', 'content'].map(kind => {
        const second = new Map(secondRows.filter(row => row.variant === SECOND_PASS[kind]).map(row => [row.auditId, row]));
        const before = firstRows.filter(row => row.kind === kind && row.variant === FIRST_PASS);
        const planned = plan.filter(item => item.variant === SECOND_PASS[kind]);
        const eligible = new Set(planned.map(item => item.auditId));
        if ([...second.keys()].some(id => !eligible.has(id))) throw Error('unplanned_second_pass_receipt');
        const failed = planned.filter(item => second.has(item.auditId) && settle(second.get(item.auditId)).error);
        const after = before.map(row => {
            const next = second.get(row.auditId);
            return !next || row.predicted != null || row.error || settle(next).error ? row : { ...row, predicted: next.predicted ?? null };
        });
        return [kind, {
            before: summarizeDecisions(before),
            after: summarizeDecisions(after),
            paired: comparePaired(before.map((row, i) => [row, after[i]])),
            firstPassErrors: before.filter(row => row.error).length,
            secondPass: {
                planned: planned.length,
                answered: planned.filter(item => second.has(item.auditId)).length - failed.length,
                errors: failed.length,
                missing: planned.filter(item => !second.has(item.auditId)).length,
            },
        }];
    }));
}

/** Sweeps matching cutoffs over stored control receipts, separately for each comparison mode. */
export function summarizeMatching(rows) {
    receiptIdentity(rows);
    const at = (variant, threshold) => summarizeDecisions(rows
        .filter(row => row.variant === variant)
        .map(row => row.answer && !row.error ? { ...row, predicted: row.answer.probability >= threshold } : settle(row)));
    return MATCH_THRESHOLDS.map(threshold => ({
        threshold,
        modes: Object.fromEntries(Object.entries(COPY_CONTROL).map(([mode, control]) => [mode, {
            knownCopies: at(control, threshold),
            differentSourceProxies: at(`different_source_${mode}`, threshold),
        }])),
    }));
}
