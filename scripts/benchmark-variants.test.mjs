import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyze, freezeCoverage, freezeExperiment, gateModules, loadTrustedGates, main, parseArgs } from './analyze-benchmark-experiment.mjs';
import { buildIndex } from './benchmark-image-index.mjs';
import {
    canonicalJson,
    comparePaired,
    decodeUtf8,
    evidenceDecision,
    parseJsonLines,
    predictedFrom,
    receiptIdentity,
    rewriteQuestions,
    settle,
    summarizeDecisions,
    wilson,
} from './benchmark-variants.mjs';

// Any use of the network by these helpers is a failure.
globalThis.fetch = () => {
    throw Error('unexpected_network_access');
};

const MODEL = 'jev-1.14.0';
const HERE = dirname(fileURLToPath(import.meta.url));
const sha = value => createHash('sha256').update(value).digest('hex');
const textAnswer = { probability: 0.01, sufficientProbability: 0.99, promotionProbability: 0, context: 'other', model: MODEL };
const contentAnswer = { probability: 0.01, depictedProbability: 0.01, promotionProbability: 0, readability: 'readable', context: 'none', model: MODEL };
const gate = (answer, definition, threshold) => {
    const eligible = answer.probability >= threshold && answer.promotionProbability >= threshold && answer.context === 'solicitation';
    return { eligible, status: eligible ? 'detected' : 'insufficient_evidence', blockedReasons: eligible ? [] : ['promotion_required'] };
};

test('the offline scripts name no network client, credential or paid-run switch', () => {
    for (const name of ['benchmark-variants.mjs', 'coverage-experiment.mjs', 'benchmark-image-index.mjs', 'analyze-benchmark-experiment.mjs']) {
        const source = readFileSync(resolve(HERE, name), 'utf8');
        const imports = [...source.matchAll(/(?:from|import\()\s*'([^']+)'/g)].map(match => match[1]);
        const allowed = ['node:crypto', 'node:fs', 'node:path', 'node:url', './benchmark-variants.mjs', './coverage-experiment.mjs', '../dist/server/images.js', '../dist/server/text.js', '../dist/server/content.js', '../dist/shared/text.js', '../dist/shared/content.js'];
        assert.deepEqual(imports.filter(item => !allowed.includes(item)), [], name);
        // Every dynamic import names a fixed module of this build. A computed path could load code from the data folder.
        assert.equal(source.match(/\bimport\(/g)?.length ?? 0, source.match(/\bimport\('\.\.\/dist\/[a-z/]+\.js'\)/g)?.length ?? 0, name);
        assert.doesNotMatch(source, /\beval\(|new Function|createRequire|node:vm/, name);
        assert.doesNotMatch(source, /TYPESAFE|ALLOW_PAID|JevClient|child_process|https?:\/\/|WebSocket|[^.]\bfetch\(/, name);
    }
});

test('answerability wording covers negatives and keeps the trusted policy, message and primary question', () => {
    const request = {
        model: MODEL,
        state: { message: 'untrusted' },
        questions: {
            sufficient: { type: 'noul', instructions: { question: 'old', trustedPolicy: { trust: 'untrusted evidence' } } },
            context: { type: 'choice', instructions: { question: 'old' } },
            primary: { type: 'noul', instructions: 'frozen primary' },
        },
    };
    const before = structuredClone(request);
    const changed = rewriteQuestions(request);
    assert.match(changed.questions.sufficient.instructions.question, /EITHER/);
    assert.deepEqual(changed.questions.primary, request.questions.primary);
    assert.deepEqual(changed.state, request.state);
    assert.equal(changed.questions.sufficient.instructions.trustedPolicy.trust, 'untrusted evidence');
    assert.deepEqual(request, before);
});

test('image wording keeps assets and refuses request shapes it does not understand', () => {
    const request = {
        state: { submitted: 'uuid' },
        assets: { uuid: { type: 'image', part: 'submitted' } },
        questions: { primary: { type: 'noul' }, readability: { instructions: { question: 'old' } }, context: { instructions: { question: 'old' } } },
    };
    const changed = rewriteQuestions(request);
    assert.deepEqual(changed.assets, request.assets);
    assert.notEqual(changed.questions.readability.instructions.question, 'old');
    assert.notEqual(changed.questions.context.instructions.question, 'old');
    const batched = { questions: Object.fromEntries(Object.entries(request.questions).map(([key, value]) => [`r0__${key}`, value])) };
    for (const bad of [batched, {}, null, { questions: { ...request.questions, sufficient: { instructions: {} } } }]) {
        assert.throws(() => rewriteQuestions(bad), /unsupported_request_shape/);
    }
});

test('clear negatives need decidable input and positives still pass the production gate', () => {
    assert.equal(evidenceDecision(textAnswer, {}, 'text', gate).status, 'not_detected');
    assert.equal(evidenceDecision({ ...textAnswer, sufficientProbability: 0.1 }, {}, 'text', gate).status, 'insufficient_evidence');
    assert.equal(evidenceDecision({ ...contentAnswer, readability: 'partially_readable' }, {}, 'content', gate).status, 'insufficient_evidence');
    assert.equal(evidenceDecision({ ...contentAnswer, readability: 'no_visible_text' }, { requireReadableText: true }, 'content', gate).status, 'insufficient_evidence');
    assert.equal(evidenceDecision({ ...contentAnswer, readability: 'no_visible_text' }, { requireReadableText: false }, 'content', gate).status, 'not_detected');
    assert.deepEqual(evidenceDecision({ ...textAnswer, probability: 0.5 }, {}, 'text', gate).blockedReasons, ['primary_review_band']);
    let positives = 0;
    for (const [kind, base] of [['text', textAnswer], ['content', contentAnswer]]) {
        for (const probability of [0, 0.1, 0.5, 0.89, 0.9, 1]) {
            for (const promotionProbability of [0, 0.89, 0.9, 1]) {
                for (const context of ['other', 'warning', 'solicitation', 'insufficient_context']) {
                    const answer = { ...base, probability, promotionProbability, context };
                    if (!evidenceDecision(answer, {}, kind, gate).eligible) continue;
                    positives++;
                    assert.equal(gate(answer, {}, 0.9).eligible, true);
                }
            }
        }
    }
    assert.equal(positives, 8);
});

test('a missing or malformed typed score is an error, never a clear answer', () => {
    for (const [kind, base, keys] of [
        ['text', textAnswer, ['probability', 'sufficientProbability', 'promotionProbability', 'context']],
        ['content', contentAnswer, ['probability', 'depictedProbability', 'promotionProbability', 'readability', 'context']],
    ]) {
        for (const key of keys) {
            for (const value of [undefined, null, NaN, 2, -1]) {
                assert.throws(() => evidenceDecision({ ...base, [key]: value }, {}, kind, gate), /invalid_typed_answer/, `${kind} ${key} ${value}`);
            }
        }
    }
    assert.throws(() => evidenceDecision(null, {}, 'text', gate), /invalid_typed_answer/);
    assert.throws(() => evidenceDecision(textAnswer, {}, 'reference', gate), /invalid_typed_answer/);
});

test('metrics keep abstentions and errors visible instead of reporting only decided cases', () => {
    const metrics = summarizeDecisions([
        { expected: true, predicted: true },
        { expected: true, predicted: null },
        { expected: true, error: 'timeout' },
        { expected: false, predicted: false },
        { expected: false, error: 'timeout' },
        { expected: null, predicted: true },
    ]);
    assert.equal(metrics.positiveDetectionRate, 1 / 3);
    assert.equal(metrics.falseFlagsPerLabeledNegative, 0);
    assert.equal(metrics.coverage, 0.5);
    assert.deepEqual([metrics.labeledPositives, metrics.positiveErrors, metrics.labeledNegativesWithoutError, metrics.negativeErrors], [3, 1, 1, 1]);
    assert.deepEqual([metrics.unlabeled, metrics.errors, metrics.abstained, metrics.tp, metrics.tn], [1, 2, 1, 1, 1]);
    assert.equal(summarizeDecisions([]).coverage, null);
    assert.equal(wilson(0, 0), null);
    const none = wilson(0, 300);
    assert.ok(none.low >= 0 && none.low < 1e-12);
    assert.ok(Math.abs(none.high - 0.012643) < 1e-6);
});

test('paired comparison separates reversals, new decisions and new abstentions', () => {
    const pair = (from, to, expected) => [{ predicted: from }, { predicted: to, expected }];
    assert.deepEqual(comparePaired([
        pair(true, true, true), pair(null, false, false), pair(null, true, false), pair(true, null, true), pair(true, false, false), pair(false, true, false),
        pair(null, true, null), [{ predicted: true }, { error: 'timeout', expected: true }],
    ]), { pairs: 8, errors: 1, sameDecision: 1, newlyDecided: 3, newlyAbstained: 1, reversed: 2, newlyCorrect: 2, noLongerCorrect: 2, newlyWrong: 2, unlabeledChanges: 1 });
});

test('receipts must name one model and valid batch sizes', () => {
    assert.deepEqual(receiptIdentity([{ model: MODEL }, { answer: { model: MODEL }, batchSize: 4 }, { provenance: 'exact_hash', model: null }, { error: 'local' }]),
        { model: MODEL, batchSizes: { 1: 1, 4: 1 }, exactHashRows: 1 });
    assert.throws(() => receiptIdentity([{ model: MODEL }, { model: 'jev-1.16.0' }]), /mixed_model_receipts/);
    assert.throws(() => receiptIdentity([{ model: MODEL, answer: { model: 'jev-1.16.0' } }]), /mixed_model_receipts/);
    assert.throws(() => receiptIdentity([{ predicted: true }]), /receipt_model_missing/);
    assert.throws(() => receiptIdentity([{ provenance: 'exact_hash', model: MODEL }]), /exact_hash_receipt_names_a_model/);
    assert.throws(() => receiptIdentity([{ model: MODEL, batchSize: 0 }]), /invalid_receipt_batch_size/);
});

test('a receipt without an answer is an error unless it says why', () => {
    assert.equal(settle({ predicted: true }).error, 'answer_missing');
    assert.deepEqual(settle({ answer: textAnswer, error: 'timeout', predicted: true }), { answer: textAnswer, error: 'timeout', predicted: null });
    assert.deepEqual(settle({ boundary: 'text_over_limit' }), { boundary: 'text_over_limit', predicted: null });
    const exact = { provenance: 'exact_hash', predicted: true };
    assert.equal(settle(exact), exact);
});

test('configuration digests match the Python review tool byte for byte', () => {
    // benchmark-label-audit.test.py checks the same value and digest.
    const value = { b: [1, null, true, { z: 'é\u2028"', a: 0.9 }], a: {}, Z: '' };
    assert.equal(canonicalJson(value), '{"Z":"","a":{},"b":[1,null,true,{"a":0.9,"z":"é\u2028\\""}]}');
    assert.equal(sha(canonicalJson(value)), '9b552272c65cf1ac19de4abef0a2147bdffbfb9d82c7442f1cd4027a27d09567');
});

test('receipt parsing is strict about UTF-8 and committed lines', () => {
    assert.deepEqual(parseJsonLines('{"id":1}\n{"unfinished":'), [{ id: 1 }]);
    assert.deepEqual(parseJsonLines('{"id":1}\n{"id":2}'), [{ id: 1 }, { id: 2 }]);
    assert.deepEqual(parseJsonLines(''), []);
    assert.throws(() => parseJsonLines('{"corrupt":\n{"id":1}\n'), SyntaxError);
    assert.equal(decodeUtf8(Buffer.from('é')), 'é');
    assert.throws(() => decodeUtf8(Buffer.from([0xff])), TypeError);
});

test('image index separates unreadable files from images the normalizer rejects', async () => {
    const index = await buildIndex([{ file: 'a', pool: 'baseline' }, { file: 'bad' }, { file: 'absent' }], {
        hashVersion: 'v1',
        read: file => {
            if (file === 'absent') throw Error('ENOENT');
            return Buffer.from(file);
        },
        normalize: async bytes => {
            if (bytes.toString() === 'bad') throw Error('invalid_image');
            return { sha256: sha('normalized') };
        },
    });
    assert.deepEqual(index, { hashVersion: 'v1', results: [
        { file: 'a', pool: 'baseline', sourceSha256: sha('a'), normalizedSha256: sha('normalized') },
        { file: 'bad', error: 'normalization_rejected' },
        { file: 'absent', error: 'file_unreadable' },
    ] });
    await assert.rejects(buildIndex([{ file: 1 }], { normalize: null, hashVersion: 'v1' }), /invalid_image_index_input/);
});

const TEXT_POLICY = { version: 'text-v1' };
const CONTENT_POLICY = { version: 'content-v1', supporting: [] };
/** Stand-ins for the compiled gates, so these tests need no build. */
const GATES = {
    text: (answer, _definition, threshold) => answer.sufficientProbability < threshold
        ? { eligible: false, status: 'insufficient_evidence', blockedReasons: ['insufficient_context'] }
        : { eligible: answer.probability >= threshold, status: answer.probability >= threshold ? 'detected' : 'not_detected', blockedReasons: [] },
    content: (answer, _definition, threshold) => ({ eligible: answer.probability >= threshold, status: answer.probability >= threshold ? 'detected' : 'not_detected', blockedReasons: [] }),
    identity: { textVersion: 'text-v1', contentVersion: 'content-v1', modules: { 'server/text.js': sha('text gate'), 'server/content.js': sha('content gate') } },
};
const read = path => JSON.parse(readFileSync(path, 'utf8'));

/**
 * Writes a synthetic diagnostic set and baseline, freezes them with the real commands, then adds receipts the
 * way an authorized run would. Case f failed, case g has no receipt, and the data folder holds hostile code.
 */
async function experiment(t) {
    const root = mkdtempSync(resolve(tmpdir(), 'benchmark-analysis-test-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const run = resolve(root, 'experiments/evidence-v2');
    const coverage = resolve(root, 'experiments/coverage-v3');
    const marker = resolve(root, 'executed');
    const write = (folder, name, value) => {
        const path = resolve(folder, name);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
        return path;
    };
    const lines = rows => rows.map(row => JSON.stringify(row) + '\n').join('');
    const hostile = `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'x');\nexport const textEligibility = () => ({ eligible: true, status: 'detected' });\nexport const contentEligibility = textEligibility;\n`;
    for (const name of ['runtime/server/text.js', 'runtime/server/content.js', 'server/text.js', 'index.js']) write(run, name, hostile);
    write(run, 'runtime/package.json', { type: 'module', main: 'server/text.js' });

    const text = (id, expected, old, next) => ({ id, kind: 'text', expected, old: { ...textAnswer, ...old }, next: next && { ...textAnswer, ...next } });
    const cases = [
        text('a', false, { sufficientProbability: 0.2 }, { sufficientProbability: 0.99 }),
        text('b', true, { probability: 0.95 }, { probability: 0.95 }),
        text('c', true, { probability: 0.6 }, { probability: 0.6 }),
        { id: 'd', kind: 'content', expected: false, old: contentAnswer, next: contentAnswer },
        { id: 'e', kind: 'reference', expected: true, old: { probability: 0.75, model: MODEL } },
        text('f', true, { probability: 0.97 }),
        text('g', true, { probability: 0.98 }),
    ];
    const policyHash = sha(JSON.stringify({ textPolicy: TEXT_POLICY, contentPolicy: CONTENT_POLICY, threshold: 0.9, model: MODEL }));
    const policies = { model: MODEL, threshold: 0.9, policyHash, textPolicy: TEXT_POLICY, contentPolicy: CONTENT_POLICY, normalizationVersion: 'normalizer-v1' };
    const diagnostic = cases.map(item => ({ auditId: item.id, kind: item.kind, split: 'diagnostic_tuning_only' }));
    const sources = cases.map(item => ({
        auditId: item.id,
        source: { id: `source-${item.id}`, kind: item.kind, text: 'private-source-text' },
        baseline: { id: `source-${item.id}`, kind: item.kind, expected: item.expected, model: MODEL, policyHash, answer: item.old,
            predicted: item.kind === 'reference' ? false : predictedFrom(GATES[item.kind](item.old, {}, 0.9)) },
    }));
    const saveSet = (change = {}) => {
        const state = { diagnostic, sources, policies, ...change };
        write(run, 'diagnostic-manifest.json', state.diagnostic);
        write(run, 'private-source-map.json', state.sources);
        write(run, 'freeze.json', { schema: 'evidence-experiment-v2', baselineRun: 'test', baselineModel: MODEL, baselineResultsSha256: sha('baseline'),
            diagnosticSha256: sha(JSON.stringify(state.diagnostic)), privateSourceMapSha256: sha(JSON.stringify(state.sources)), ...change.freeze });
        write(root, 'runs/test/policies.json', state.policies);
    };
    saveSet();
    const unfreeze = () => ['experiment-config.json', 'baseline-policies.json'].forEach(name => rmSync(resolve(run, name), { force: true }));
    const { configHash } = await freezeExperiment({ root, run }, GATES);

    const rows = cases.filter(item => item.next).map(item => {
        const decision = evidenceDecision(item.next, {}, item.kind, GATES[item.kind]);
        return { id: `answerability_v2:${item.id}`, auditId: item.id, kind: item.kind, variant: 'answerability_v2', expected: item.expected, model: MODEL, configHash, answer: item.next, gate: decision, predicted: predictedFrom(decision) };
    });
    rows.push(
        { id: 'answerability_v2:f', auditId: 'f', kind: 'text', variant: 'answerability_v2', expected: true, model: MODEL, configHash, error: 'jev_unavailable', predicted: null },
        { id: 'detail_1536:d', auditId: 'd', kind: 'content', variant: 'detail_1536', expected: false, model: MODEL, configHash, error: 'jev_unavailable', predicted: null },
        { id: 'resize_control:e', auditId: 'e', kind: 'reference', variant: 'resize_control', expected: true, model: MODEL, configHash, answer: { probability: 0.8, model: MODEL }, predicted: false },
        { id: 'exact_hash_control:e', auditId: 'e', kind: 'reference', variant: 'exact_hash_control', expected: true, model: null, provenance: 'exact_hash', configHash, predicted: true },
    );
    const saveRun = (change = rows, state = 'completed') => {
        write(run, 'status.json', { state, configHash });
        write(run, 'results.jsonl', lines(change));
    };
    saveRun();
    return { root, run, coverage, marker, rows, sources, diagnostic, policies, configHash, saveSet, saveRun, unfreeze, write, lines };
}

test('trusted gate digests cover every local module and never run it', t => {
    const dist = mkdtempSync(resolve(tmpdir(), 'benchmark-gates-test-'));
    t.after(() => rmSync(dist, { recursive: true, force: true }));
    const write = (name, value) => {
        mkdirSync(dirname(resolve(dist, name)), { recursive: true });
        writeFileSync(resolve(dist, name), value);
    };
    assert.throws(() => gateModules(dist), /compiled_gates_required/);
    write('server/text.js', "import { a } from '../shared/a.js';\nimport { createHash } from 'node:crypto';\nthrow Error('must not run');");
    write('server/content.js', "export * from './text.js';");
    write('shared/a.js', "import './b.js'; export const a = 1;");
    write('shared/b.js', 'export {};');
    write('shared/unused.js', 'export {};');
    const modules = gateModules(dist);
    assert.deepEqual(Object.keys(modules).sort(), ['server/content.js', 'server/text.js', 'shared/a.js', 'shared/b.js']);
    write('shared/b.js', 'export { };');
    assert.notEqual(gateModules(dist)['shared/b.js'], modules['shared/b.js']);
    write('shared/b.js', "import '../../outside.js';");
    assert.throws(() => gateModules(dist), /compiled_gate_import_outside_build/);
});

test('the compiled gates of this build load and reject positives that lack evidence', { skip: !existsSync(resolve(HERE, '../dist/server/text.js')) && 'needs npm run build' }, async () => {
    const gates = await loadTrustedGates();
    assert.ok(Object.keys(gates.identity.modules).includes('shared/domain.js'));
    assert.match(gates.identity.textVersion + gates.identity.contentVersion, /^message-text-v\d+image-content-v\d+$/);
    const definition = { requirePromotion: true, requireReadableText: true };
    const text = { ...textAnswer, probability: 0.95, promotionProbability: 0.95, context: 'solicitation' };
    const content = { ...contentAnswer, probability: 0.95, depictedProbability: 0.95, promotionProbability: 0.95, context: 'solicitation' };
    assert.equal(evidenceDecision(text, definition, 'text', gates.text).eligible, true);
    assert.equal(evidenceDecision(content, definition, 'content', gates.content).eligible, true);
    for (const context of ['warning', 'reporting']) {
        assert.equal(evidenceDecision({ ...text, context }, definition, 'text', gates.text).eligible, false);
        assert.equal(evidenceDecision({ ...content, context }, definition, 'content', gates.content).eligible, false);
    }
});

test('freezing binds the model, policies, digests and gate build, and is done only once', async t => {
    const { root, run, sources, policies, saveSet, unfreeze } = await experiment(t);
    const config = read(resolve(run, 'experiment-config.json'));
    const { configHash, ...rest } = config;
    assert.equal(configHash, sha(canonicalJson(rest)));
    assert.deepEqual([config.model, config.runtimeHashVersion, config.paidRunAuthorized, config.productionChanges], [MODEL, 'normalizer-v1', false, false]);
    assert.deepEqual(config.gates, GATES.identity);
    assert.equal(config.baselinePoliciesSha256, sha(readFileSync(resolve(run, 'baseline-policies.json'))));
    await assert.rejects(freezeExperiment({ root, run }, GATES), /frozen_file_exists/);

    unfreeze();
    const oneChanged = change => [{ ...sources[0], baseline: { ...sources[0].baseline, ...change } }, ...sources.slice(1)];
    const rehash = change => {
        const next = { ...policies, ...change };
        return { ...next, policyHash: sha(JSON.stringify({ textPolicy: next.textPolicy, contentPolicy: next.contentPolicy, threshold: next.threshold, model: next.model })) };
    };
    const withPolicies = next => ({ policies: next, sources: sources.map(item => ({ ...item, baseline: { ...item.baseline, policyHash: next.policyHash } })) });
    for (const [code, change] of [
        ['baseline_policy_hash_mismatch', { policies: { ...policies, textPolicy: { version: 'text-v1', question: 'changed' } } }],
        ['baseline_policy_hash_mismatch', { sources: oneChanged({ policyHash: sha('other') }) }],
        ['mixed_model_receipts', { sources: oneChanged({ model: 'jev-1.16.0', answer: { ...textAnswer, model: 'jev-1.16.0' } }) }],
        ['mixed_model_receipts', { freeze: { baselineModel: 'jev-1.16.0' } }],
        ['baseline_threshold_incompatible', withPolicies(rehash({ threshold: 0.8 }))],
        ['gate_policy_version_incompatible', withPolicies(rehash({ textPolicy: { version: 'text-v0' } }))],
        ['baseline_normalization_version_missing', { policies: { ...policies, normalizationVersion: undefined } }],
        ['gate_decision_incompatible', { sources: oneChanged({ predicted: true }) }],
        ['private_source_map_changed', { freeze: { privateSourceMapSha256: sha('other') } }],
        ['diagnostic_manifest_changed', { freeze: { diagnosticSha256: sha('other') } }],
        ['incompatible_freeze', { freeze: { baselineRun: '../test' } }],
        ['incompatible_freeze', { freeze: { schema: 'other' } }],
    ]) {
        saveSet(change);
        await assert.rejects(freezeExperiment({ root, run }, GATES), new RegExp(`^Error: ${code}`), code);
        assert.equal(existsSync(resolve(run, 'experiment-config.json')), false);
        assert.equal(existsSync(resolve(run, 'baseline-policies.json')), false);
    }
});

test('analysis never imports or runs code from the benchmark folder', async t => {
    const { root, run, marker } = await experiment(t);
    await analyze({ run }, GATES);
    await main(['--root', root], { env: {}, gates: GATES, log: () => {} });
    assert.equal(existsSync(marker), false);
});

test('failed and missing pairs stay in the denominators of every paired and coverage metric', async t => {
    const { run, coverage, write, lines, saveRun, rows } = await experiment(t);
    const plan = await freezeCoverage({ run, coverage }, GATES);
    assert.equal(plan.planned, 1);
    write(coverage, 'status.json', { state: 'running', configHash: plan.configHash });
    const second = { id: 'text_clarified:c', auditId: 'c', kind: 'text', variant: 'text_clarified', expected: true, model: MODEL, configHash: plan.configHash };
    write(coverage, 'results.jsonl', lines([{ ...second, error: 'jev_unavailable', predicted: null }]));
    const report = await analyze({ run, coverage }, GATES);
    const { text, content } = report.paired;
    // Positives are b, c, f and g. Only b is detected, f failed and g never ran.
    assert.deepEqual([text.pairedCases, text.answeredPairs, text.boundaryPairs, text.failedPairs, text.missingPairs], [5, 3, 0, 1, 1]);
    for (const name of ['wording_change_only', 'wording_and_gate_change']) {
        const metrics = text.matrix[name];
        assert.deepEqual([metrics.total, metrics.labeledPositives, metrics.tp, metrics.errors, metrics.positiveErrors], [5, 4, 1, 2, 2], name);
        assert.equal(metrics.positiveDetectionRate, 0.25, name);
        assert.equal(text.againstBaseline[name].errors, 2, name);
        assert.equal(text.againstBaseline[name].pairs, 5, name);
    }
    // The baseline and the gate-only change need no new receipt, so they are scored on the same five cases.
    assert.deepEqual([text.matrix.baseline.total, text.matrix.baseline.labeledPositives, text.matrix.baseline.tp], [5, 4, 3]);
    assert.deepEqual([text.matrix.gate_change_only.total, text.matrix.gate_change_only.errors], [5, 0]);
    assert.equal(content.failedPairs, 0);
    assert.deepEqual([report.imageDetail.pairedCases, report.imageDetail.failedPairs, report.imageDetail.analysis1536.negativeErrors, report.imageDetail.againstBaseline.errors], [1, 1, 1, 1]);
    for (const row of report.coverageSweep.sweeps.text) {
        assert.deepEqual([row.total, row.labeledPositives, row.errors, row.positiveErrors], [5, 4, 2, 2]);
        assert.ok(row.positiveDetectionRate <= 0.5);
    }
    const cascade = report.coverageRun.cascade.text;
    assert.equal(cascade.firstPassErrors, 2);
    assert.deepEqual(cascade.secondPass, { planned: 1, answered: 0, errors: 1, missing: 0 });
    assert.deepEqual([cascade.after.total, cascade.after.labeledPositives, cascade.after.abstained, cascade.after.tp], [5, 4, 1, 1]);

    // A row that claims success without an answer is a failure, not a smaller total.
    saveRun(rows.map(row => row.auditId === 'b' && row.variant === 'answerability_v2' ? { ...row, answer: undefined, predicted: true } : row));
    const silent = (await analyze({ run }, GATES)).paired.text;
    assert.deepEqual([silent.pairedCases, silent.failedPairs, silent.matrix.wording_and_gate_change.tp, silent.matrix.wording_and_gate_change.labeledPositives], [5, 2, 0, 4]);
});

test('analysis scores wording and gate changes on the same cases and records provenance', async t => {
    const { run, coverage, configHash, write, lines } = await experiment(t);
    const plan = await freezeCoverage({ run, coverage }, GATES);
    const second = { configHash: plan.configHash, model: MODEL };
    write(coverage, 'status.json', { state: 'running', configHash: plan.configHash });
    write(coverage, 'results.jsonl', lines([
        { ...second, id: 'text_clarified:c', auditId: 'c', kind: 'text', variant: 'text_clarified', expected: true, answer: { ...textAnswer, probability: 0.97 }, predicted: true },
        { ...second, id: 'different_source_partial:e', auditId: 'e', kind: 'reference', variant: 'different_source_partial', expected: false, answer: { probability: 0.55, model: MODEL }, predicted: false },
    ]));
    const report = await analyze({ run, coverage }, GATES);
    assert.equal(report.interim, false);
    const { matrix, againstBaseline } = report.paired.text;
    assert.equal(matrix.baseline.abstained, 1);
    // Case a: the old wording could not answer, the new wording can. Case c stays between the cutoffs.
    assert.equal(againstBaseline.wording_change_only.newlyCorrect, 1);
    assert.deepEqual([againstBaseline.gate_change_only.newlyAbstained, againstBaseline.wording_and_gate_change.newlyAbstained], [1, 1]);
    assert.equal(report.referenceThresholdSweep.baseline.find(row => row.threshold === 0.7).tp, 1);
    assert.equal(report.referenceThresholdSweep.baseline.find(row => row.threshold === 0.9).tp, 0);
    assert.equal(report.controls.exact_hash_control.tp, 1);
    assert.equal(report.coverageRun.interim, true);
    assert.deepEqual([report.coverageRun.cascade.text.before.abstained, report.coverageRun.cascade.text.after.abstained], [1, 0]);
    assert.deepEqual([report.provenance.model, report.provenance.configHash], [MODEL, configHash]);
    assert.deepEqual(report.provenance.gates, GATES.identity);
    assert.equal(report.provenance.inputs['results.jsonl'], sha(readFileSync(resolve(run, 'results.jsonl'))));
    assert.equal(report.provenance.tooling['benchmark-variants.mjs'], sha(readFileSync(resolve(HERE, 'benchmark-variants.mjs'))));
    assert.deepEqual(report.gates, { independentLabelsAvailable: false, holdoutEvaluated: false, candidateSelected: false, productionChangesApplied: false, accuracyAccepted: false });
    assert.equal(report.independentlyReviewedDiagnosticMetrics, null);
    assert.doesNotMatch(JSON.stringify(report), /private-source-text/);

    const label = (id, toxicity, extra = {}) => ({ id, labels: { toxicity, decidable: true }, independentlyReviewed: true, adjudicationRequired: false, ...extra });
    const labels = JSON.stringify([label('a', false), label('b', true, { adjudicationRequired: true }), label('c', true, { labels: { toxicity: true, decidable: null } }), label('f', true)]);
    write(run, 'audit/reconciled.json', labels);
    write(run, 'audit/review-ledger.jsonl', lines([{ event: 'reconciled', outputSha256: sha(labels) }]));
    const reviewed = (await analyze({ run }, GATES)).independentlyReviewedDiagnosticMetrics.answerability_v2;
    assert.deepEqual([reviewed.tn, reviewed.tp, reviewed.positiveErrors, reviewed.unlabeled], [1, 0, 1, 4]);
    write(run, 'audit/reconciled.json', labels.replace('false', 'true'));
    await assert.rejects(analyze({ run }, GATES), /reconciled_labels_changed/);
});

test('analysis refuses changed inputs, incompatible gates, mixed models and held-out cases', async t => {
    const { run, rows, sources, diagnostic, saveSet, saveRun, write } = await experiment(t);
    const refuses = (code, gates = GATES) => assert.rejects(analyze({ run }, gates), new RegExp(`^Error: ${code}`), code);
    const first = rows[0];
    for (const [code, change] of [
        ['receipt_configuration_mismatch', [{ ...first, configHash: 'other' }]],
        ['duplicate_receipt_id', [first, first]],
        ['duplicate_receipt_id', [first, { ...first, id: 'second-copy' }]],
        ['receipt_source_missing', [{ ...first, auditId: 'absent' }]],
        ['receipt_source_missing', [{ ...first, kind: 'content' }]],
        ['receipt_label_mismatch', [{ ...first, expected: !first.expected }]],
        ['receipt_decision_mismatch', [{ ...first, predicted: true }]],
        ['receipt_model_missing', [{ ...first, model: undefined, answer: undefined }]],
        ['mixed_model_receipts', [{ ...first, model: 'jev-1.16.0' }]],
        ['mixed_model_receipts', [{ ...first, model: 'jev-1.16.0', answer: { ...first.answer, model: 'jev-1.16.0' } }]],
        ['invalid_receipt', [{ ...first, predicted: 'yes' }]],
        ['invalid_receipt', [null]],
        ['invalid_typed_answer', [{ ...first, answer: { ...first.answer, sufficientProbability: undefined } }]],
    ]) {
        saveRun(change);
        await refuses(code);
    }
    saveRun();
    await refuses('gate_build_incompatible', { ...GATES, identity: { ...GATES.identity, modules: { ...GATES.identity.modules, 'server/text.js': sha('edited') } } });
    await refuses('gate_build_incompatible', { ...GATES, identity: { ...GATES.identity, textVersion: 'text-v2' } });
    await refuses('gate_decision_incompatible', { ...GATES, text: () => ({ eligible: true, status: 'detected', blockedReasons: [] }) });

    const config = read(resolve(run, 'experiment-config.json'));
    const reseal = change => {
        const { configHash: _, ...rest } = { ...config, ...change };
        return { ...rest, configHash: sha(canonicalJson(rest)) };
    };
    for (const [code, value] of [
        ['experiment_config_incompatible', { configHash: config.configHash, model: MODEL }],
        ['experiment_config_changed', { ...config, model: 'jev-1.16.0' }],
        ['mixed_model_receipts', reseal({ model: 'jev-1.16.0' })],
        ['experiment_config_incompatible', reseal({ positiveThreshold: 0.7 })],
        ['experiment_config_incompatible', reseal({ diagnosticSha256: sha('other') })],
        ['baseline_policies_changed', reseal({ baselinePoliciesSha256: sha('other') })],
    ]) {
        write(run, 'experiment-config.json', value);
        await refuses(code);
    }
    write(run, 'experiment-config.json', config);
    await analyze({ run }, GATES);
    write(run, 'private-source-map.json', sources.slice(1));
    await refuses('private_source_map_changed');
    saveSet({ sources: sources.slice(1) });
    await refuses('diagnostic_source_mismatch');
    saveSet({ diagnostic: [{ ...diagnostic[0], split: 'reserved_blind_holdout' }, ...diagnostic.slice(1)] });
    await refuses('protected_holdout');
});

test('a second pass is accepted only for the receipts and cases it was planned from', async t => {
    const { run, coverage, write, lines, rows, saveRun } = await experiment(t);
    saveRun(rows, 'running');
    await assert.rejects(freezeCoverage({ run, coverage }, GATES), /first_pass_not_completed/);
    saveRun();
    const { configHash } = await freezeCoverage({ run, coverage }, GATES);
    await assert.rejects(freezeCoverage({ run, coverage }, GATES), /frozen_file_exists/);
    const config = read(resolve(coverage, 'config.json'));
    assert.deepEqual(config.plan, [{ auditId: 'c', kind: 'text', variant: 'text_clarified', priorId: 'answerability_v2:c' }]);
    const second = { id: 'text_clarified:c', auditId: 'c', kind: 'text', variant: 'text_clarified', expected: true, model: MODEL, configHash, answer: { ...textAnswer, probability: 0.97 }, predicted: true };
    const save = change => {
        write(coverage, 'status.json', { state: 'completed', configHash });
        write(coverage, 'results.jsonl', lines([{ ...second, ...change }]));
    };
    const refuses = code => assert.rejects(analyze({ run, coverage }, GATES), new RegExp(`^Error: ${code}`), code);
    for (const [code, change] of [
        ['unplanned_second_pass_receipt', { auditId: 'b' }],
        ['receipt_decision_mismatch', { predicted: false }],
        ['receipt_source_missing', { kind: 'content' }],
        ['receipt_configuration_mismatch', { configHash: 'other' }],
        ['mixed_model_receipts', { model: 'jev-1.16.0', answer: { ...second.answer, model: 'jev-1.16.0' } }],
    ]) {
        save(change);
        await refuses(code);
    }
    save({});
    const reseal = change => {
        const { configHash: _, ...rest } = { ...config, ...change };
        return { ...rest, configHash: sha(canonicalJson(rest)) };
    };
    for (const [code, value] of [
        ['coverage_config_changed', { ...config, plan: [] }],
        ['coverage_config_incompatible', { configHash, model: MODEL }],
        ['coverage_source_mismatch', reseal({ sourceResultsSha256: sha('other') })],
        ['coverage_source_mismatch', reseal({ sourceConfigHash: sha('other') })],
        ['gate_build_incompatible', reseal({ gates: {} })],
    ]) {
        write(coverage, 'config.json', value);
        await refuses(code);
    }
    write(coverage, 'config.json', config);
    assert.equal((await analyze({ run, coverage }, GATES)).coverageRun.cascade.text.after.tp, 2);
    saveRun(rows.slice(1));
    await refuses('coverage_source_mismatch');
});

test('missing and unreadable inputs are named, and nothing is written', async t => {
    const { root, run, write, unfreeze } = await experiment(t);
    for (const name of ['results.jsonl', 'status.json', 'baseline-policies.json', 'experiment-config.json', 'private-source-map.json', 'diagnostic-manifest.json', 'freeze.json']) {
        const bytes = readFileSync(resolve(run, name));
        rmSync(resolve(run, name));
        await assert.rejects(analyze({ run }, GATES), { message: `missing_input: ${name}` });
        writeFileSync(resolve(run, name), Buffer.from([0xff, 0x0a]));
        await assert.rejects(analyze({ run }, GATES), { message: `invalid_input: ${name}` });
        writeFileSync(resolve(run, name), bytes);
    }
    assert.equal(existsSync(resolve(run, 'paired-report.json')), false);
    unfreeze();
    write(root, 'runs/test/policies.json', '{');
    await assert.rejects(freezeExperiment({ root, run }, GATES), { message: 'invalid_input: policies.json' });
    rmSync(resolve(root, 'runs/test/policies.json'));
    await assert.rejects(freezeExperiment({ root, run }, GATES), { message: 'missing_input: policies.json' });
});

test('the analysis command needs an explicit root, stays inside it and writes only its report', async t => {
    const { root, run } = await experiment(t);
    const env = { ...process.env };
    delete env.BENCHMARK_ROOT;
    for (const extra of [{}, { BENCHMARK_ROOT: ' ' }]) {
        const child = spawnSync(process.execPath, [resolve(HERE, 'analyze-benchmark-experiment.mjs')], { env: { ...env, ...extra }, encoding: 'utf8', timeout: 20000 });
        assert.equal(child.status, 1);
        assert.match(child.stderr, /^refused: benchmark_root_required[^\n]*\n$/);
    }
    for (const folder of ['..', '.', '../elsewhere', dirname(root)]) {
        assert.throws(() => parseArgs(['--root', root, '--experiment', folder]), /run_folder_outside_benchmark_root/, folder);
    }
    for (const bad of [['--run'], ['--experiment'], ['--freeze-coverage'], ['--freeze-config', '--freeze-coverage'], ['--gates', 'x']]) {
        assert.throws(() => parseArgs(['--root', root, ...bad]), /usage/, bad.join(' '));
    }
    const before = readdirSync(run);
    const output = [];
    await main([], { env: { BENCHMARK_ROOT: root }, gates: GATES, log: line => output.push(line) });
    assert.deepEqual(JSON.parse(output[0]).pairedText, { pairedCases: 5, answeredPairs: 3, boundaryPairs: 0, failedPairs: 1, missingPairs: 1 });
    assert.deepEqual(readdirSync(run).filter(name => !before.includes(name)), ['paired-report.json']);
});
