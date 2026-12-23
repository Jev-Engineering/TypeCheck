// Local freezing and analysis of benchmark receipts. It makes no provider call and reads no credential.
// The benchmark folder is data: nothing in it is ever imported or run. Decisions are recomputed with the gates
// of this repository's own build, and only when that build matches the one recorded with the experiment.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
    canonicalJson,
    comparePaired,
    decodeUtf8,
    evidenceDecision,
    EXPERIMENT_VERSION,
    NEGATIVE_THRESHOLD,
    parseJsonLines,
    POSITIVE_THRESHOLD,
    predictedFrom,
    receiptIdentity,
    settle,
    summarizeDecisions,
} from './benchmark-variants.mjs';
import { MATCH_THRESHOLDS, secondPassDecision, selectAbstentions, summarizeCascade, summarizeMatching, summarizeSweep } from './coverage-experiment.mjs';

export const CONFIG_SCHEMA = 'benchmark-experiment-config-v1';
export const COVERAGE_SCHEMA = 'benchmark-coverage-config-v1';
const USAGE = 'usage: analyze-benchmark-experiment.mjs [--freeze-config | --freeze-coverage] [--root <path>] [--experiment <folder under root>] [--coverage-run <folder under root>]';
const DIST = fileURLToPath(new URL('../dist/', import.meta.url));
const COPY_CONTROLS = ['resize_control', 'crop_control', 'collage_control'];
const PRIMARY_LABEL = { text: 'toxicity', content: 'apparent_deceptive_solicitation', reference: 'partial_policy' };
const POLICY = { text: 'textPolicy', content: 'contentPolicy' };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const configDigest = ({ configHash: _, ...rest }) => sha(canonicalJson(rest));

export function parseArgs(argv, env = process.env) {
    const options = { command: 'analyze', root: env.BENCHMARK_ROOT, experiment: 'experiments/evidence-v2', coverageRun: null };
    const flags = { '--root': 'root', '--experiment': 'experiment', '--coverage-run': 'coverageRun' };
    for (let i = 0; i < argv.length; i++) {
        if (['--freeze-config', '--freeze-coverage'].includes(argv[i]) && options.command === 'analyze') {
            options.command = argv[i].slice(2);
            continue;
        }
        if (!Object.hasOwn(flags, argv[i]) || !argv[i + 1]) throw Error(USAGE);
        options[flags[argv[i]]] = argv[++i];
    }
    if (!options.root?.trim()) throw Error('benchmark_root_required: set BENCHMARK_ROOT or pass --root <path>');
    if (options.command === 'freeze-coverage' && !options.coverageRun) throw Error(USAGE);
    const root = resolve(options.root);
    const inside = name => {
        const path = resolve(root, name);
        const rel = relative(root, path);
        if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw Error('run_folder_outside_benchmark_root');
        return path;
    };
    return { command: options.command, root, run: inside(options.experiment), coverage: options.coverageRun ? inside(options.coverageRun) : null };
}

/** Digests the compiled gate modules and every local module they import, without running them. */
export function gateModules(dist, entries = ['server/text.js', 'server/content.js']) {
    const modules = {};
    const pending = [...entries];
    while (pending.length) {
        const name = pending.pop();
        if (modules[name]) continue;
        let bytes;
        try {
            bytes = readFileSync(resolve(dist, name));
        } catch {
            throw Error(`compiled_gates_required: run npm run build first (missing dist/${name})`);
        }
        modules[name] = sha(bytes);
        for (const [, specifier] of decodeUtf8(bytes).matchAll(/(?:from|import)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g)) {
            const next = relative(dist, resolve(dist, dirname(name), specifier)).split(sep).join('/');
            if (next.startsWith('../') || isAbsolute(next)) throw Error('compiled_gate_import_outside_build');
            pending.push(next);
        }
    }
    return modules;
}

/** Loads the gates from this repository's build. The location is fixed and never comes from an argument or a file. */
export async function loadTrustedGates() {
    const modules = gateModules(DIST);
    const { textEligibility } = await import('../dist/server/text.js');
    const { contentEligibility } = await import('../dist/server/content.js');
    const { TEXT_VERSION } = await import('../dist/shared/text.js');
    const { CONTENT_VERSION } = await import('../dist/shared/content.js');
    return { text: textEligibility, content: contentEligibility, identity: { textVersion: TEXT_VERSION, contentVersion: CONTENT_VERSION, modules } };
}

function reader(folder) {
    const digests = {};
    const bytes = name => {
        let data;
        try {
            data = readFileSync(resolve(folder, name));
        } catch {
            throw Error(`missing_input: ${name}`);
        }
        digests[name] = sha(data);
        return data;
    };
    const parse = (name, read) => {
        const data = bytes(name);
        try {
            return read(decodeUtf8(data));
        } catch {
            throw Error(`invalid_input: ${name}`);
        }
    };
    return {
        digests,
        json: name => parse(name, JSON.parse),
        lines: name => parse(name, parseJsonLines),
        has: name => existsSync(resolve(folder, name)),
    };
}

const writeNew = (path, value) => {
    try {
        writeFileSync(path, JSON.stringify(value, null, 2), { flag: 'wx' });
    } catch (error) {
        throw error.code === 'EEXIST' ? Error('frozen_file_exists_use_a_new_folder') : error;
    }
};

/** Reads the diagnostic set that `benchmark-label-audit.py prepare` froze, and checks it against its digests. */
function loadDiagnostic(files) {
    const freeze = files.json('freeze.json');
    if (freeze.schema !== 'evidence-experiment-v2' || typeof freeze.baselineModel !== 'string') throw Error('incompatible_freeze');
    const cases = files.json('diagnostic-manifest.json');
    if (files.digests['diagnostic-manifest.json'] !== freeze.diagnosticSha256) throw Error('diagnostic_manifest_changed');
    const sources = files.json('private-source-map.json');
    if (files.digests['private-source-map.json'] !== freeze.privateSourceMapSha256) throw Error('private_source_map_changed');
    if (cases.some(item => item.split !== 'diagnostic_tuning_only')) throw Error('protected_holdout');
    const byId = new Map(sources.map(item => [item.auditId, item]));
    if (byId.size !== sources.length || cases.length !== sources.length || cases.some(item => byId.get(item.auditId)?.baseline.kind !== item.kind)) {
        throw Error('diagnostic_source_mismatch');
    }
    return { freeze, cases, sources: byId };
}

/** Recomputes every stored baseline decision. A gate that gives another answer is not the gate that was used. */
function requireCompatibleGates(gates, policies, baselines) {
    if (policies.textPolicy?.version !== gates.identity.textVersion || policies.contentPolicy?.version !== gates.identity.contentVersion) {
        throw Error('gate_policy_version_incompatible');
    }
    for (const row of baselines.filter(item => item.kind !== 'reference')) {
        if (predictedFrom(gates[row.kind](row.answer, policies[POLICY[row.kind]], POSITIVE_THRESHOLD)) !== (row.predicted ?? null)) {
            throw Error('gate_decision_incompatible');
        }
    }
}

/**
 * Freezes the settings of one experiment before any run, from files that are already on disk: the diagnostic
 * set and the policies of its baseline run. The policies must match the hash in every baseline receipt.
 */
export async function freezeExperiment({ root, run }, gates) {
    const files = reader(run);
    const { freeze, sources } = loadDiagnostic(files);
    if (typeof freeze.baselineRun !== 'string' || !/^[A-Za-z0-9][\w.-]*$/.test(freeze.baselineRun)) throw Error('incompatible_freeze');
    const saved = reader(resolve(root, 'runs', freeze.baselineRun)).json('policies.json');
    const { model, threshold, policyHash, textPolicy, contentPolicy, normalizationVersion } = saved;
    // scripts/kaggle-benchmark.mjs computes the policy hash over these fields in this order.
    if (policyHash !== sha(JSON.stringify({ textPolicy, contentPolicy, threshold, model }))) throw Error('baseline_policy_hash_mismatch');
    const baselines = [...sources.values()].map(item => item.baseline);
    if (baselines.some(row => row.policyHash !== policyHash)) throw Error('baseline_policy_hash_mismatch');
    if (model !== freeze.baselineModel || receiptIdentity(baselines).model !== model) throw Error('mixed_model_receipts');
    if (threshold !== POSITIVE_THRESHOLD) throw Error('baseline_threshold_incompatible');
    if (typeof normalizationVersion !== 'string' || !normalizationVersion) throw Error('baseline_normalization_version_missing');
    const policies = { schema: 'benchmark-baseline-policies-v1', policyHash, textPolicy, contentPolicy };
    requireCompatibleGates(gates, policies, baselines);
    const config = {
        schema: CONFIG_SCHEMA,
        experimentVersion: EXPERIMENT_VERSION,
        model,
        positiveThreshold: POSITIVE_THRESHOLD,
        negativeThreshold: NEGATIVE_THRESHOLD,
        baselineRun: freeze.baselineRun,
        baselineResultsSha256: freeze.baselineResultsSha256,
        diagnosticSha256: freeze.diagnosticSha256,
        privateSourceMapSha256: freeze.privateSourceMapSha256,
        baselinePoliciesSha256: sha(JSON.stringify(policies, null, 2)),
        runtimeHashVersion: normalizationVersion,
        gates: gates.identity,
        paidRunAuthorized: false,
        productionChanges: false,
    };
    if (files.has('experiment-config.json') || files.has('baseline-policies.json')) throw Error('frozen_file_exists_use_a_new_folder');
    writeNew(resolve(run, 'baseline-policies.json'), policies);
    writeNew(resolve(run, 'experiment-config.json'), { ...config, configHash: configDigest(config) });
    return { frozen: 'experiment-config.json', model, configHash: configDigest(config), paidRunAuthorized: false };
}

function loadExperiment(run, gates) {
    const files = reader(run);
    const { freeze, cases, sources } = loadDiagnostic(files);
    const config = files.json('experiment-config.json');
    if (config.schema !== CONFIG_SCHEMA || config.experimentVersion !== EXPERIMENT_VERSION) throw Error('experiment_config_incompatible');
    if (config.configHash !== configDigest(config)) throw Error('experiment_config_changed');
    if (config.positiveThreshold !== POSITIVE_THRESHOLD || config.negativeThreshold !== NEGATIVE_THRESHOLD) throw Error('experiment_config_incompatible');
    if (['diagnosticSha256', 'privateSourceMapSha256', 'baselineResultsSha256', 'baselineRun'].some(key => config[key] !== freeze[key])) throw Error('experiment_config_incompatible');
    const policies = files.json('baseline-policies.json');
    if (files.digests['baseline-policies.json'] !== config.baselinePoliciesSha256) throw Error('baseline_policies_changed');
    if (canonicalJson(config.gates) !== canonicalJson(gates.identity)) {
        throw Error('gate_build_incompatible: build the commit that froze this experiment, or freeze a new one');
    }
    const baselines = [...sources.values()].map(item => item.baseline);
    const identities = [config.model, freeze.baselineModel, receiptIdentity(baselines).model];
    if (new Set(identities).size !== 1) throw Error('mixed_model_receipts');
    requireCompatibleGates(gates, policies, baselines);
    return { files, cases, sources, config, policies, baselines };
}

function requireReceipts(rows, status, configHash) {
    if (rows.some(row => typeof row?.id !== 'string' || ![true, false, null, undefined].includes(row.predicted))) throw Error('invalid_receipt');
    if (new Set(rows.map(row => row.id)).size !== rows.length) throw Error('duplicate_receipt_id');
    if (status.configHash !== configHash || rows.some(row => row.configHash !== configHash)) throw Error('receipt_configuration_mismatch');
}

/** Checks first-pass receipts, then adds an error row for every planned case that has none. */
function loadFirstPass({ files, cases, sources, config, policies }, gates) {
    const status = files.json('status.json');
    const rows = files.lines('results.jsonl');
    requireReceipts(rows, status, config.configHash);
    const identity = receiptIdentity(rows);
    if (identity.model !== null && identity.model !== config.model) throw Error('mixed_model_receipts');
    const recompute = {
        answerability_v2: row => predictedFrom(evidenceDecision(row.answer, policies[POLICY[row.kind]], row.kind, gates[row.kind])),
        detail_1536: row => predictedFrom(gates.content(row.answer, policies.contentPolicy, POSITIVE_THRESHOLD)),
    };
    const seen = new Set();
    for (const row of rows) {
        const source = sources.get(row.auditId);
        if (!source || source.baseline.kind !== row.kind) throw Error('receipt_source_missing');
        if (!Object.hasOwn(recompute, row.variant)) continue;
        const key = `${row.variant}:${row.auditId}`;
        if (seen.has(key)) throw Error('duplicate_receipt_id');
        seen.add(key);
        if (row.expected !== source.baseline.expected) throw Error('receipt_label_mismatch');
        if (row.answer && !row.error && recompute[row.variant](row) !== (row.predicted ?? null)) throw Error('receipt_decision_mismatch');
    }
    const missing = cases
        .filter(item => item.kind !== 'reference' && !seen.has(`answerability_v2:${item.auditId}`))
        .map(item => ({ id: `missing:${item.auditId}`, auditId: item.auditId, kind: item.kind, variant: 'answerability_v2', expected: sources.get(item.auditId).baseline.expected, predicted: null, error: 'receipt_missing' }));
    return { status, rows, complete: [...rows, ...missing], identity };
}

/** Counts every pair once, by what happened to its changed side. Failed and missing pairs stay in the metrics. */
function pairCounts(rows) {
    const settled = rows.map(settle);
    return {
        pairedCases: rows.length,
        answeredPairs: settled.filter(row => !row.error && row.answer).length,
        boundaryPairs: settled.filter(row => !row.error && !row.answer).length,
        failedPairs: settled.filter(row => row.error && row.error !== 'receipt_missing').length,
        missingPairs: settled.filter(row => row.error === 'receipt_missing').length,
    };
}

/** Scores wording and gate changes separately and together, always over the same full set of cases. */
function pairedReport(rows, baselineOf, policies, gates) {
    return Object.fromEntries(['text', 'content'].map(kind => {
        const definition = policies[POLICY[kind]];
        const variant = rows.filter(row => row.kind === kind && row.variant === 'answerability_v2');
        const before = variant.map(baselineOf);
        const matrix = {
            baseline: before,
            gate_change_only: before.map(row => ({ ...row, predicted: predictedFrom(evidenceDecision(row.answer, definition, kind, gates[kind])) })),
            wording_change_only: variant.map(row => row.answer && !row.error ? { ...row, predicted: predictedFrom(gates[kind](row.answer, definition, POSITIVE_THRESHOLD)) } : settle(row)),
            wording_and_gate_change: variant.map(settle),
        };
        return [kind, {
            ...pairCounts(variant),
            labelBasis: 'published proxy labels; independent policy annotation is reported separately',
            matrix: Object.fromEntries(Object.entries(matrix).map(([name, group]) => [name, summarizeDecisions(group)])),
            againstBaseline: Object.fromEntries(Object.entries(matrix).slice(1).map(([name, group]) => [name, comparePaired(before.map((row, i) => [row, group[i]]))])),
        }];
    }));
}

/** Scores receipts only against labels that two people agreed on and called decidable. Everything else stays unlabeled. */
function reviewedReport(rows, annotations) {
    const byId = new Map(annotations.map(item => [item.id, item]));
    const variants = [...new Set(rows.map(row => row.variant))].filter(name => !name.endsWith('_control') && !name.startsWith('different_source_'));
    return Object.fromEntries(variants.map(variant => {
        const group = rows.filter(row => row.variant === variant).map(row => {
            const label = byId.get(row.auditId);
            const key = variant === 'visible_credential_request' ? 'credential_request_visible' : PRIMARY_LABEL[row.kind];
            const trusted = label?.independentlyReviewed === true && label.adjudicationRequired === false && label.labels?.decidable === true;
            return { ...settle(row), expected: trusted ? label.labels[key] : null };
        });
        return [variant, summarizeDecisions(group)];
    }));
}

/** Freezes which uncertain cases a separately authorized second pass would cover. It sends nothing. */
export async function freezeCoverage({ run, coverage }, gates) {
    const experiment = loadExperiment(run, gates);
    const { status, rows } = loadFirstPass(experiment, gates);
    if (status.state !== 'completed') throw Error('first_pass_not_completed');
    const config = {
        schema: COVERAGE_SCHEMA,
        model: experiment.config.model,
        sourceConfigHash: experiment.config.configHash,
        sourceResultsSha256: experiment.files.digests['results.jsonl'],
        gates: gates.identity,
        plan: selectAbstentions(experiment.cases, rows).map(({ auditId, kind, variant, priorId }) => ({ auditId, kind, variant, priorId })),
        paidRunAuthorized: false,
        productionChanges: false,
    };
    mkdirSync(coverage, { recursive: true });
    writeNew(resolve(coverage, 'config.json'), { ...config, configHash: configDigest(config) });
    return { frozen: 'config.json', planned: config.plan.length, configHash: configDigest(config), paidRunAuthorized: false };
}

function coverageReport(folder, { config: source, files: sourceFiles, cases, policies }, firstRows, gates) {
    const files = reader(folder);
    const config = files.json('config.json');
    if (config.schema !== COVERAGE_SCHEMA || !Array.isArray(config.plan)) throw Error('coverage_config_incompatible');
    if (config.configHash !== configDigest(config)) throw Error('coverage_config_changed');
    // A second pass only makes sense against the exact first-pass receipts and settings it was planned from.
    if (config.sourceConfigHash !== source.configHash || config.sourceResultsSha256 !== sourceFiles.digests['results.jsonl']) throw Error('coverage_source_mismatch');
    if (canonicalJson(config.gates) !== canonicalJson(gates.identity)) throw Error('gate_build_incompatible');
    const status = files.json('status.json');
    const rows = files.lines('results.jsonl');
    requireReceipts(rows, status, config.configHash);
    const identity = receiptIdentity(rows);
    if (config.model !== source.model || (identity.model !== null && identity.model !== source.model)) throw Error('mixed_model_receipts');
    const kinds = new Map(cases.map(item => [item.auditId, item.kind]));
    for (const row of rows) {
        if (kinds.get(row.auditId) !== row.kind) throw Error('receipt_source_missing');
        const second = ['text_clarified', 'image_observables_tiles'].includes(row.variant);
        if (second && row.answer && !row.error && secondPassDecision(row, policies, gates) !== (row.predicted ?? null)) throw Error('receipt_decision_mismatch');
    }
    return {
        interim: status.state !== 'completed',
        provenance: { configHash: config.configHash, inputs: files.digests, ...identity },
        cascade: summarizeCascade(firstRows, rows, config.plan),
        matching: summarizeMatching(rows),
        exactHash: summarizeDecisions(rows.filter(row => row.variant === 'exact_hash_control')),
    };
}

export async function analyze({ run, coverage = null }, gates) {
    const experiment = loadExperiment(run, gates);
    const { files, sources, config, policies, baselines } = experiment;
    const { status, rows, complete, identity } = loadFirstPass(experiment, gates);
    const baselineOf = row => sources.get(row.auditId).baseline;
    const detail = rows.filter(row => row.variant === 'detail_1536');
    const detailAfter = detail.map(settle);
    const reference = baselines.filter(row => row.kind === 'reference');
    const controls = rows.filter(row => row.kind === 'reference');
    const at = (group, threshold) => summarizeDecisions(group.map(row => row.answer && !row.error ? { ...row, predicted: row.answer.probability >= threshold } : settle(row)));
    const annotations = files.has('audit/reconciled.json') ? files.json('audit/reconciled.json') : null;
    if (annotations && files.lines('audit/review-ledger.jsonl').find(row => row.event === 'reconciled')?.outputSha256 !== files.digests['audit/reconciled.json']) {
        throw Error('reconciled_labels_changed');
    }

    return {
        interim: status.state !== 'completed',
        asOf: new Date().toISOString(),
        provenance: {
            experimentVersion: EXPERIMENT_VERSION,
            configHash: config.configHash,
            normalizationHashVersion: config.runtimeHashVersion,
            configuredModel: config.model,
            ...identity,
            gates: gates.identity,
            inputs: files.digests,
            tooling: Object.fromEntries(['analyze-benchmark-experiment.mjs', 'benchmark-variants.mjs', 'coverage-experiment.mjs']
                .map(name => [name, sha(readFileSync(fileURLToPath(new URL(name, import.meta.url))))])),
        },
        paired: pairedReport(complete, baselineOf, policies, gates),
        imageDetail: {
            ...pairCounts(detail),
            baseline768: summarizeDecisions(detail.map(baselineOf)),
            analysis1536: summarizeDecisions(detailAfter),
            againstBaseline: comparePaired(detailAfter.map(row => [baselineOf(row), row])),
            labelBasis: 'spam labels are not scam ground truth',
        },
        coverageSweep: {
            exploratoryOnly: true,
            productionThresholdChanged: false,
            sweeps: summarizeSweep(complete, policies, gates),
        },
        referenceThresholdSweep: {
            exploratoryOnly: true,
            productionThresholdChanged: false,
            baseline: MATCH_THRESHOLDS.map(threshold => ({ threshold, ...at(reference, threshold) })),
            controls: MATCH_THRESHOLDS.map(threshold => ({
                threshold,
                knownCopies: at(controls.filter(row => COPY_CONTROLS.includes(row.variant)), threshold),
                differentSources: at(controls.filter(row => row.variant === 'different_source_control'), threshold),
            })),
        },
        controls: Object.fromEntries([...new Set(controls.map(row => row.variant))].map(name => [name, summarizeDecisions(controls.filter(row => row.variant === name).map(settle))])),
        credentialObservation: {
            ...summarizeDecisions(rows.filter(row => row.variant === 'visible_credential_request').map(settle)),
            meaning: 'A visible credential request is descriptive evidence and does not establish phishing.',
        },
        coverageRun: coverage ? coverageReport(coverage, experiment, complete, gates) : null,
        independentlyReviewedDiagnosticMetrics: annotations ? reviewedReport(complete, annotations) : null,
        gates: {
            independentLabelsAvailable: annotations !== null,
            holdoutEvaluated: files.has('holdout-results.jsonl'),
            candidateSelected: false,
            productionChangesApplied: false,
            accuracyAccepted: false,
        },
        cautions: [
            'The diagnostic sample is balanced and drawn from observed baseline cases, so it does not represent prevalence.',
            'Metrics against published labels measure agreement with a proxy, not accuracy.',
            'Failed and missing cases count against positive detection. False-flag rates leave them out and list them separately.',
            'Different-source pairs are proxy negatives, not reviewed hard negatives.',
            'Model scores are not calibrated confidence.',
            'The held-out set stays closed until two independent reviews, a frozen candidate and preregistered limits exist.',
        ],
    };
}

export async function main(argv, { env = process.env, gates, log = console.log } = {}) {
    const options = parseArgs(argv, env);
    const trusted = gates ?? await loadTrustedGates();
    if (options.command === 'freeze-config') return log(JSON.stringify(await freezeExperiment(options, trusted)));
    if (options.command === 'freeze-coverage') return log(JSON.stringify(await freezeCoverage(options, trusted)));
    const report = await analyze(options, trusted);
    const target = resolve(options.run, 'paired-report.json');
    writeFileSync(target + '.tmp', JSON.stringify(report, null, 2));
    renameSync(target + '.tmp', target);
    const counts = ({ pairedCases, answeredPairs, boundaryPairs, failedPairs, missingPairs }) => ({ pairedCases, answeredPairs, boundaryPairs, failedPairs, missingPairs });
    log(JSON.stringify({
        interim: report.interim,
        model: report.provenance.configuredModel,
        pairedText: counts(report.paired.text),
        pairedImages: counts(report.paired.content),
        detailPairs: counts(report.imageDetail),
        coverageRun: report.coverageRun !== null,
        ...report.gates,
    }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    // The gate modules make no request. This turns any future change to that into a failure.
    globalThis.fetch = () => {
        throw Error('network_disabled_for_offline_analysis');
    };
    try {
        await main(process.argv.slice(2));
    } catch (error) {
        console.error(`refused: ${error.message}`);
        process.exitCode = 1;
    }
}
