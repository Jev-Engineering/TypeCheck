// Pure helpers for benchmark-only experiments. Nothing here opens a file, a socket or an API key, and the
// application never imports this module. Production requests, hashes, approvals and gates are unchanged:
// every positive candidate still has to satisfy the production gate.

export const EXPERIMENT_VERSION = 'benchmark-evidence-v2';
export const POSITIVE_THRESHOLD = 0.9;
export const NEGATIVE_THRESHOLD = 0.1;

const UNREADABLE = ['partially_readable', 'insufficient_detail', 'unsupported'];
const READABILITY = ['no_visible_text', 'readable', ...UNREADABLE];

/** Rewords answerability so that a clear negative counts as answerable. Returns a copy of a single-item request. */
export function rewriteQuestions(request) {
    const copy = structuredClone(request);
    const questions = copy?.questions;
    if (!questions?.primary || !questions.context || Boolean(questions.sufficient) === Boolean(questions.readability)) {
        // Batched requests prefix every question key (r0__primary, ...). They are refused rather than sent on unchanged.
        throw Error('unsupported_request_shape');
    }
    if (questions.sufficient) {
        questions.sufficient.instructions.question = 'Is the message understandable and is its speaker attribution and required context sufficiently clear to decide EITHER that the policy applies OR that it does not apply? Clear benign messages count as sufficient. This is about answerability, not evidence of a violation. Do not require prohibited conduct to be present.';
        questions.sufficient.criteria = {
            true: 'Enough understandable message content and any necessary attribution/context to make a positive or negative policy decision, including a clearly benign message.',
            false: 'Unreadable, unintelligible, missing necessary context or genuinely ambiguous attribution prevents deciding either way.',
        };
        questions.context.instructions.question = 'Classify the author stance toward any policy-relevant conduct. Choose other for an understandable benign message containing no such conduct. Choose insufficient_context only when missing information genuinely prevents a policy decision; absence of a violation is not missing context.';
    } else {
        questions.readability.instructions.question = 'Can the visible evidence support either a positive or negative policy decision? Report readability of actual visible text, including clearly benign text. No prohibited conduct need be present. Do not guess unreadable words.';
        questions.context.instructions.question = 'Classify visible framing toward any depicted policy-relevant conduct. Choose none when there is clearly no such conduct or relevant framing. Reserve insufficient_context for missing information necessary to decide; a benign image is not automatically missing context.';
    }
    return copy;
}

const isProbability = value => typeof value === 'number' && value >= 0 && value <= 1;

/** Checks the typed fields that the current Jev client returns, so a missing score can never read as a clear answer. */
export function assertAnswer(answer, kind) {
    const valid = answer !== null && typeof answer === 'object'
        && isProbability(answer.probability)
        && isProbability(answer.promotionProbability)
        && typeof answer.context === 'string'
        && (kind === 'text'
            ? isProbability(answer.sufficientProbability)
            : kind === 'content' && isProbability(answer.depictedProbability) && READABILITY.includes(answer.readability));
    if (!valid) throw Error('invalid_typed_answer');
}

/** Three-way decision: clear negative, review band, or whatever the production gate says about a positive. */
export function evidenceDecision(answer, definition, kind, productionGate) {
    assertAnswer(answer, kind);
    const undecidable = answer.context === 'insufficient_context' || (kind === 'text'
        ? answer.sufficientProbability < POSITIVE_THRESHOLD
        : UNREADABLE.includes(answer.readability) || (definition.requireReadableText && answer.readability !== 'readable'));
    if (undecidable) {
        return { eligible: false, status: 'insufficient_evidence', blockedReasons: ['input_not_decidable'] };
    }
    if (answer.probability <= NEGATIVE_THRESHOLD) {
        return { eligible: false, status: 'not_detected', blockedReasons: [], negativeReason: 'clear_negative_with_decidable_input' };
    }
    if (answer.probability < POSITIVE_THRESHOLD) {
        return { eligible: false, status: 'insufficient_evidence', blockedReasons: ['primary_review_band'] };
    }
    return productionGate(answer, definition, POSITIVE_THRESHOLD);
}

export const predictedFrom = gate => gate.status === 'insufficient_evidence' ? null : gate.eligible;

/** Wilson score interval at 95% confidence. */
export function wilson(successes, total, z = 1.959963984540054) {
    if (!total) return null;
    const p = successes / total;
    const d = 1 + z * z / total;
    const center = (p + z * z / (2 * total)) / d;
    const half = z * Math.sqrt(p * (1 - p) / total + z * z / (4 * total * total)) / d;
    return { low: Math.max(0, center - half), high: Math.min(1, center + half), confidence: 0.95 };
}

/**
 * Says what each receipt counts as, so that none can drop out of a total. A failure stays an error, a documented
 * input boundary is an abstention, and a row that has neither an answer nor a reason is an error too.
 */
export function settle(row) {
    if (row.error) return { ...row, predicted: null };
    if (row.answer || row.provenance === 'exact_hash') return row;
    return row.boundary ? { ...row, predicted: null } : { ...row, predicted: null, error: 'answer_missing' };
}

/**
 * Counts decisions without flattering them. Abstentions and errors stay in the positive denominator, as in
 * scripts/summarize-kaggle-benchmark.py. Errors leave the negative denominator, where they would lower the
 * false-flag rate, and are listed as negativeErrors. Rows without a boolean label are never scored.
 */
export function summarizeDecisions(rows) {
    const counts = { total: rows.length, tp: 0, tn: 0, fp: 0, fn: 0, abstained: 0, unlabeled: 0, errors: 0, positiveErrors: 0, negativeErrors: 0 };
    let positives = 0;
    let negatives = 0;
    let decided = 0;
    for (const row of rows) {
        const labeled = typeof row.expected === 'boolean';
        if (!labeled) counts.unlabeled++;
        if (labeled && row.expected) positives++;
        if (row.error) {
            counts.errors++;
            if (labeled) counts[row.expected ? 'positiveErrors' : 'negativeErrors']++;
            continue;
        }
        if (labeled && !row.expected) negatives++;
        if (row.predicted == null) {
            counts.abstained++;
            continue;
        }
        decided++;
        if (labeled) counts[row.expected ? (row.predicted ? 'tp' : 'fn') : row.predicted ? 'fp' : 'tn']++;
    }
    const flagged = counts.tp + counts.fp;
    return {
        ...counts,
        labeledPositives: positives,
        labeledNegativesWithoutError: negatives,
        coverage: rows.length ? decided / rows.length : null,
        precision: flagged ? counts.tp / flagged : null,
        positiveDetectionRate: positives ? counts.tp / positives : null,
        falseFlagsPerLabeledNegative: negatives ? counts.fp / negatives : null,
        precisionCI: wilson(counts.tp, flagged),
        positiveDetectionCI: wilson(counts.tp, positives),
        falseFlagCI: wilson(counts.fp, negatives),
    };
}

/** Compares two decisions on the same cases. A pair with an error on either side counts as an error, not as a change. */
export function comparePaired(pairs) {
    const out = { pairs: pairs.length, errors: 0, sameDecision: 0, newlyDecided: 0, newlyAbstained: 0, reversed: 0, newlyCorrect: 0, noLongerCorrect: 0, newlyWrong: 0, unlabeledChanges: 0 };
    for (const [before, after] of pairs) {
        if (before.error || after.error) {
            out.errors++;
            continue;
        }
        const from = before.predicted ?? null;
        const to = after.predicted ?? null;
        if (from === to) {
            out.sameDecision++;
            continue;
        }
        if (from === null) out.newlyDecided++;
        else if (to === null) out.newlyAbstained++;
        else out.reversed++;
        const expected = after.expected;
        if (typeof expected !== 'boolean') {
            out.unlabeledChanges++;
            continue;
        }
        if (to === expected) out.newlyCorrect++;
        if (from === expected) out.noLongerCorrect++;
        if (to !== null && to !== expected) out.newlyWrong++;
    }
    return out;
}

/** Names the one model behind a set of receipts. Exact-hash rows made no provider call and carry no model. */
export function receiptIdentity(rows) {
    const models = new Set();
    const batchSizes = {};
    let exactHashRows = 0;
    for (const row of rows) {
        const stated = [row.model, row.answer?.model].filter(model => model != null);
        if (row.provenance === 'exact_hash') {
            if (stated.length) throw Error('exact_hash_receipt_names_a_model');
            exactHashRows++;
            continue;
        }
        if (!stated.length && row.error) continue;
        if (!stated.length) throw Error('receipt_model_missing');
        for (const model of stated) models.add(model);
        const size = row.batchSize ?? 1;
        if (!Number.isSafeInteger(size) || size < 1) throw Error('invalid_receipt_batch_size');
        batchSizes[size] = (batchSizes[size] ?? 0) + 1;
    }
    if (models.size > 1) throw Error('mixed_model_receipts');
    return { model: [...models][0] ?? null, batchSizes, exactHashRows };
}

/** Serializes JSON data with sorted keys, exactly as canonical() in benchmark-label-audit.py does, for digests. */
export function canonicalJson(value) {
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
    if (value !== null && typeof value === 'object') {
        return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
    }
    return JSON.stringify(value);
}

/** Decodes strict UTF-8. Invalid bytes fail instead of becoming replacement characters. */
export function decodeUtf8(bytes) {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

/** Parses JSON Lines receipts. Only an unterminated last line, left by a live writer, is ignored. */
export function parseJsonLines(text) {
    const lines = text.split('\n');
    const tail = lines.pop();
    const rows = lines.filter(line => line.trim()).map(line => JSON.parse(line));
    if (tail.trim()) {
        try {
            rows.push(JSON.parse(tail));
        } catch {
            // The writer had not finished this line.
        }
    }
    return rows;
}
