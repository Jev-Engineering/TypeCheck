import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { estimate, parseRate, type Attempt, type Completion, type Rate } from '../shared/analytics.js';
import {
    assert,
    DEFAULT_RULE_THRESHOLD,
    DEFAULT_SETTINGS,
    isSevere,
    matchThreshold,
    MODES,
    object,
    type Action,
    type Mode,
} from '../shared/domain.js';
import {
    DEFAULT_JEV_MODEL,
    isJevGateway,
    isJevRegion,
    isKnownJevModel,
    jevCostMultiplier,
    openRouterModelId,
    resolveJevEndpoint,
    type JevGateway,
    type JevModelId,
    type JevRegion,
} from '../shared/jev-models.js';
import { normalize } from './images.js';
import { JevClient, type JevCompression } from './jev.js';
import { PROMPT_VERSION } from './policy.js';
import { digest, safeError } from './security.js';

export interface EvaluateCliArgs {
    manifestPath: string;
    model: JevModelId;
    compareModel: JevModelId | null;
    region: JevRegion;
    gateway: JevGateway;
    endpoint: string;
    compression: JevCompression;
    openRouterModel: string | null;
    compareOpenRouterModel: string | null;
}

export interface EvaluateManifestCase {
    id: string;
    reference: string;
    sample: string;
    expected: boolean;
    mode: Mode;
    threshold?: number;
    action?: Action;
    secondVerification?: boolean;
}

export interface EvaluateCaseResult {
    id: string;
    mode: Mode;
    expected: boolean;
    predicted: boolean;
    threshold: number;
    probability: number;
    ruleThreshold: number;
    actionFloor: number | null;
    effectiveThreshold: number;
    meetsThreshold: boolean;
    model: string;
    inputTokens: number;
    firstProbability: number;
    secondProbability: number | null;
    referenceSha256: string;
    sampleSha256: string;
}

export interface ModeSummaryBucket {
    total: number;
    tp: number;
    tn: number;
    fp: number;
    fn: number;
}

export interface FlippedCase {
    id: string;
    mode: Mode;
    expected: boolean;
    threshold: number;
    baselinePredicted: boolean;
    candidatePredicted: boolean;
    baselineProbability: number;
    candidateProbability: number;
    probabilityDelta: number;
    baselineInputTokens: number;
    candidateInputTokens: number;
    tokenDelta: number;
    direction: 'improved' | 'regressed' | 'changed';
}

export interface ModelAggregateMetrics {
    model: string;
    total: number;
    tp: number;
    tn: number;
    fp: number;
    fn: number;
    accuracy: number | null;
    precision: number | null;
    recall: number | null;
    byMode: Record<Mode, ModeSummaryBucket>;
    totalInputTokens: number;
    attempts: number;
    pricedAttempts: number;
    currency: string | null;
    estimatedCostMicros: string | null;
}

export interface ComparisonSummary {
    baselineModel: string;
    candidateModel: string;
    comparedCases: number;
    matchedDecisions: number;
    flippedCount: number;
    improvedCount: number;
    regressedCount: number;
    meanProbabilityDelta: number | null;
    meanAbsProbabilityDelta: number | null;
    maxAbsProbabilityDelta: number | null;
    tokenDelta: number;
    tokenDeltaPercent: number | null;
    currency: string | null;
    costDeltaMicros: string | null;
    costComplete: boolean;
    baseline: ModelAggregateMetrics;
    candidate: ModelAggregateMetrics;
    flippedCases: FlippedCase[];
}

export interface EvaluateCliReport {
    model: JevModelId;
    compareModel: JevModelId | null;
    region: JevRegion;
    gateway: JevGateway;
    endpoint: string;
    compression: JevCompression;
    costMultiplier: number;
    promptVersion: string;
    manifestSha256: string;
    at: string;
    live: true;
    productionAccuracyAccepted: false;
    approvalGranted: false;
    attempts: number;
    usageAttempts: Attempt[];
    failure: string | null;
    costLabel: string;
    summary: Record<Mode, ModeSummaryBucket>;
    results: EvaluateCaseResult[];
    compareSummary?: Record<Mode, ModeSummaryBucket>;
    compareResults?: EvaluateCaseResult[];
    comparison?: ComparisonSummary;
}

export interface RunEvaluateCliOptions {
    argv?: readonly string[];
    env?: NodeJS.ProcessEnv;
    jev?: JevClient;
    outputPath?: string | null;
    log?: (line: string) => void;
    maxAttempts?: number;
}

function round6(value: number): number {
    const rounded = Number(value.toFixed(6));
    return rounded === 0 ? 0 : rounded;
}

function parseVersionedKnownModel(value: string): JevModelId {
    assert(/^jev-\d+\.\d+\.\d+$/.test(value), 'pin_versioned_jev_model');
    assert(isKnownJevModel(value), 'unsupported_jev_model');
    return value;
}

export function parseEvaluateCliArgs(
    argv: readonly string[] = process.argv.slice(2),
    env: NodeJS.ProcessEnv = process.env,
): EvaluateCliArgs {
    let manifestPath: string | undefined;
    let flagModel: string | undefined;
    let flagCompareModel: string | undefined;
    let flagRegion: string | undefined;
    let flagGateway: string | undefined;
    let flagNoZstd = false;
    let endOfOptions = false;

    const readValue = (inline: string | undefined, idx: number): { value: string; nextIdx: number } => {
        if (inline !== undefined) {
            assert(inline.length > 0, 'missing_cli_flag_value');
            return { value: inline, nextIdx: idx };
        }
        const next = argv[idx + 1];
        assert(typeof next === 'string' && next.length > 0 && !next.startsWith('-'), 'missing_cli_flag_value');
        return { value: next, nextIdx: idx + 1 };
    };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]!;
        if (!endOfOptions && arg === '--') {
            endOfOptions = true;
            continue;
        }
        if (!endOfOptions && arg.startsWith('-')) {
            if (arg === '--no-zstd') {
                assert(!flagNoZstd, 'duplicate_cli_flag');
                flagNoZstd = true;
                continue;
            }
            const eqIdx = arg.indexOf('=');
            const flag = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
            const inline = eqIdx === -1 ? undefined : arg.slice(eqIdx + 1);
            if (flag === '--model') {
                assert(flagModel === undefined, 'duplicate_cli_flag');
                const parsed = readValue(inline, i);
                flagModel = parsed.value;
                i = parsed.nextIdx;
                continue;
            }
            if (flag === '--compare-model') {
                assert(flagCompareModel === undefined, 'duplicate_cli_flag');
                const parsed = readValue(inline, i);
                flagCompareModel = parsed.value;
                i = parsed.nextIdx;
                continue;
            }
            if (flag === '--region') {
                assert(flagRegion === undefined, 'duplicate_cli_flag');
                const parsed = readValue(inline, i);
                flagRegion = parsed.value;
                i = parsed.nextIdx;
                continue;
            }
            if (flag === '--gateway') {
                assert(flagGateway === undefined, 'duplicate_cli_flag');
                const parsed = readValue(inline, i);
                flagGateway = parsed.value;
                i = parsed.nextIdx;
                continue;
            }
            assert(false, 'unknown_cli_flag');
        }
        assert(manifestPath === undefined, 'unexpected_cli_argument');
        manifestPath = arg;
    }

    assert(manifestPath && manifestPath.length > 0, 'usage_npm_run_evaluate_--_manifest_json');

    const rawModel = flagModel ?? env.JEV_MODEL ?? DEFAULT_JEV_MODEL;
    const model = parseVersionedKnownModel(rawModel);

    let compareModel: JevModelId | null = null;
    if (flagCompareModel !== undefined) {
        compareModel = parseVersionedKnownModel(flagCompareModel);
        assert(compareModel !== model, 'compare_model_must_differ');
    }

    const rawRegion = flagRegion ?? (env.JEV_REGION !== undefined && env.JEV_REGION !== '' ? env.JEV_REGION : 'global');
    assert(isJevRegion(rawRegion), 'invalid_jev_region');

    const rawGateway = flagGateway ?? (env.JEV_GATEWAY !== undefined && env.JEV_GATEWAY !== '' ? env.JEV_GATEWAY : 'typesafe');
    assert(isJevGateway(rawGateway), 'invalid_jev_gateway');

    if (rawGateway === 'openrouter') {
        assert(rawRegion === 'global', 'openrouter_us_region_unsupported');
    }
    const endpoint = resolveJevEndpoint(rawRegion, rawGateway);

    const openRouterModel = rawGateway === 'openrouter' ? openRouterModelId(model) : null;
    if (rawGateway === 'openrouter') {
        assert(openRouterModel !== null, 'openrouter_model_unsupported');
    }
    const compareOpenRouterModel = rawGateway === 'openrouter' && compareModel ? openRouterModelId(compareModel) : null;
    if (rawGateway === 'openrouter' && compareModel) {
        assert(compareOpenRouterModel !== null, 'openrouter_model_unsupported');
    }

    let compression: JevCompression = 'zstd';
    if (flagNoZstd) {
        compression = 'none';
    } else if (env.JEV_ZSTD !== undefined && env.JEV_ZSTD !== '') {
        assert(['0', '1', 'true', 'false'].includes(env.JEV_ZSTD), 'invalid_JEV_ZSTD');
        compression = env.JEV_ZSTD === '0' || env.JEV_ZSTD === 'false' ? 'none' : 'zstd';
    }

    return {
        manifestPath,
        model,
        compareModel,
        region: rawRegion,
        gateway: rawGateway,
        endpoint,
        compression,
        openRouterModel,
        compareOpenRouterModel,
    };
}

function parseEvalPricing(
    env: NodeJS.ProcessEnv,
    model: JevModelId,
    compareModel: JevModelId | null,
): { primaryRate: Rate | null; compareRate: Rate | null } {
    let primaryRate: Rate | null = null;
    let compareRate: Rate | null = null;

    if (env.JEV_EVAL_PRICING) {
        const raw = JSON.parse(env.JEV_EVAL_PRICING) as unknown;
        if (Array.isArray(raw)) {
            assert(raw.length > 0 && raw.length <= 2, 'pricing_model_mismatch');
            for (const entry of raw) {
                const rate = parseRate(entry);
                if (rate.model === model) {
                    assert(primaryRate === null, 'duplicate_pricing_model');
                    primaryRate = rate;
                } else if (compareModel && rate.model === compareModel) {
                    assert(compareRate === null, 'duplicate_pricing_model');
                    compareRate = rate;
                } else {
                    assert(false, 'pricing_model_mismatch');
                }
            }
        } else {
            const rate = parseRate(raw);
            assert(rate.model === model, 'pricing_model_mismatch');
            primaryRate = rate;
        }
    }

    if (env.JEV_COMPARE_EVAL_PRICING) {
        assert(compareModel !== null, 'compare_model_required_for_compare_pricing');
        const rate = parseRate(JSON.parse(env.JEV_COMPARE_EVAL_PRICING));
        assert(rate.model === compareModel, 'pricing_model_mismatch');
        assert(compareRate === null, 'duplicate_pricing_model');
        compareRate = rate;
    }

    return { primaryRate, compareRate };
}

export function buildModeSummary(results: readonly EvaluateCaseResult[]): Record<Mode, ModeSummaryBucket> {
    return Object.fromEntries(MODES.map(mode => {
        const r = results.filter(x => x.mode === mode);
        return [mode, {
            total: r.length,
            tp: r.filter(x => x.expected && x.predicted).length,
            tn: r.filter(x => !x.expected && !x.predicted).length,
            fp: r.filter(x => !x.expected && x.predicted).length,
            fn: r.filter(x => x.expected && !x.predicted).length,
        }];
    })) as Record<Mode, ModeSummaryBucket>;
}

function summarizeModelUsage(model: string, results: readonly EvaluateCaseResult[], usageAttempts: readonly Attempt[]) {
    const modelAttempts = usageAttempts.filter(a => a.model === model);
    const totalInputTokens = modelAttempts.length > 0
        ? modelAttempts.reduce((sum, a) => sum + (a.inputTokens ?? 0), 0)
        : results.reduce((sum, r) => sum + r.inputTokens, 0);
    const priced = modelAttempts.filter(a => a.costMicros !== null);
    const currencies = new Set(priced.map(a => a.rate?.currency).filter((c): c is string => typeof c === 'string'));
    let currency: string | null = null;
    let estimatedCostMicros: string | null = null;
    if (priced.length > 0 && currencies.size === 1) {
        currency = [...currencies][0]!;
        let sum = 0n;
        for (const a of priced) sum += BigInt(a.costMicros!);
        estimatedCostMicros = sum.toString();
    }
    return {
        totalInputTokens,
        attempts: modelAttempts.length,
        pricedAttempts: priced.length,
        currency,
        estimatedCostMicros,
    };
}

function aggregateModelMetrics(
    model: string,
    results: readonly EvaluateCaseResult[],
    usageAttempts: readonly Attempt[],
): ModelAggregateMetrics {
    const byMode = buildModeSummary(results);
    const tp = results.filter(x => x.expected && x.predicted).length;
    const tn = results.filter(x => !x.expected && !x.predicted).length;
    const fp = results.filter(x => !x.expected && x.predicted).length;
    const fn = results.filter(x => x.expected && !x.predicted).length;
    const total = results.length;
    const usage = summarizeModelUsage(model, results, usageAttempts);
    return {
        model,
        total,
        tp,
        tn,
        fp,
        fn,
        accuracy: total > 0 ? round6((tp + tn) / total) : null,
        precision: tp + fp > 0 ? round6(tp / (tp + fp)) : null,
        recall: tp + fn > 0 ? round6(tp / (tp + fn)) : null,
        byMode,
        ...usage,
    };
}

export function summarizeComparison(
    baselineModel: string,
    candidateModel: string,
    baselineResults: readonly EvaluateCaseResult[],
    candidateResults: readonly EvaluateCaseResult[],
    usageAttempts: readonly Attempt[] = [],
): ComparisonSummary {
    const candidateById = new Map<string, EvaluateCaseResult>();
    for (const r of candidateResults) candidateById.set(r.id, r);

    const flippedCases: FlippedCase[] = [];
    let comparedCases = 0;
    let matchedDecisions = 0;
    let improvedCount = 0;
    let regressedCount = 0;
    let deltaSum = 0;
    let absDeltaSum = 0;
    let maxAbsDelta = 0;

    for (const base of baselineResults) {
        const cand = candidateById.get(base.id);
        if (!cand) continue;
        comparedCases++;
        const probabilityDelta = round6(cand.probability - base.probability);
        const absDelta = Math.abs(probabilityDelta);
        deltaSum += probabilityDelta;
        absDeltaSum += absDelta;
        if (absDelta > maxAbsDelta) maxAbsDelta = absDelta;

        if (base.predicted === cand.predicted) {
            matchedDecisions++;
        } else {
            const baseCorrect = base.predicted === base.expected;
            const candCorrect = cand.predicted === base.expected;
            const direction: FlippedCase['direction'] = !baseCorrect && candCorrect
                ? 'improved'
                : baseCorrect && !candCorrect
                    ? 'regressed'
                    : 'changed';
            if (direction === 'improved') improvedCount++;
            else if (direction === 'regressed') regressedCount++;
            flippedCases.push({
                id: base.id,
                mode: base.mode,
                expected: base.expected,
                threshold: base.threshold,
                baselinePredicted: base.predicted,
                candidatePredicted: cand.predicted,
                baselineProbability: base.probability,
                candidateProbability: cand.probability,
                probabilityDelta,
                baselineInputTokens: base.inputTokens,
                candidateInputTokens: cand.inputTokens,
                tokenDelta: cand.inputTokens - base.inputTokens,
                direction,
            });
        }
    }

    const baseline = aggregateModelMetrics(baselineModel, baselineResults, usageAttempts);
    const candidate = aggregateModelMetrics(candidateModel, candidateResults, usageAttempts);
    const tokenDelta = candidate.totalInputTokens - baseline.totalInputTokens;
    const tokenDeltaPercent = baseline.totalInputTokens > 0
        ? Number(((tokenDelta / baseline.totalInputTokens) * 100).toFixed(2))
        : null;

    let currency: string | null = null;
    let costDeltaMicros: string | null = null;
    let costComplete = false;
    if (
        baseline.estimatedCostMicros !== null &&
        candidate.estimatedCostMicros !== null &&
        baseline.currency !== null &&
        baseline.currency === candidate.currency
    ) {
        currency = baseline.currency;
        costDeltaMicros = (BigInt(candidate.estimatedCostMicros) - BigInt(baseline.estimatedCostMicros)).toString();
        costComplete = baseline.attempts > 0 &&
            candidate.attempts > 0 &&
            baseline.pricedAttempts === baseline.attempts &&
            candidate.pricedAttempts === candidate.attempts;
    }

    return {
        baselineModel,
        candidateModel,
        comparedCases,
        matchedDecisions,
        flippedCount: flippedCases.length,
        improvedCount,
        regressedCount,
        meanProbabilityDelta: comparedCases > 0 ? round6(deltaSum / comparedCases) : null,
        meanAbsProbabilityDelta: comparedCases > 0 ? round6(absDeltaSum / comparedCases) : null,
        maxAbsProbabilityDelta: comparedCases > 0 ? round6(maxAbsDelta) : null,
        tokenDelta,
        tokenDeltaPercent,
        currency,
        costDeltaMicros,
        costComplete,
        baseline,
        candidate,
        flippedCases,
    };
}

export async function runEvaluateCli(options: RunEvaluateCliOptions = {}): Promise<EvaluateCliReport> {
    const argv = options.argv ?? process.argv.slice(2);
    const env = options.env ?? process.env;
    const args = parseEvaluateCliArgs(argv, env);
    const key = env.TYPESAFE_EVAL_KEY;
    assert(key, 'TYPESAFE_EVAL_KEY_required');

    const { primaryRate, compareRate } = parseEvalPricing(env, args.model, args.compareModel);
    const resolvedManifest = resolve(args.manifestPath);
    const root = dirname(resolvedManifest);
    const manifestBytes = await readFile(resolvedManifest);
    const cases = JSON.parse(manifestBytes.toString('utf8')) as EvaluateManifestCase[];
    assert(Array.isArray(cases) && cases.length <= 500, 'maximum_500_cases');

    const results: EvaluateCaseResult[] = [];
    const compareResults: EvaluateCaseResult[] = [];
    const usageAttempts: Attempt[] = [];
    const jev = options.jev ?? new JevClient();
    const maxAttempts = options.maxAttempts ?? (args.compareModel ? 2000 : 1000);
    let attempts = 0;
    let failure: string | null = null;

    const containPath = (p: unknown): string => {
        assert(typeof p === 'string' && p.length > 0 && !p.includes('\0'), 'invalid_case');
        const target = resolve(root, p);
        const rel = relative(root, target);
        assert(rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel), 'case_path_escapes_manifest_root');
        return target;
    };

    const runCaseForModel = async (
        runModel: JevModelId,
        runOpenRouterModel: string | null,
        runRate: Rate | null,
        c: EvaluateManifestCase,
        ref: Awaited<ReturnType<typeof normalize>>,
        sample: Awaited<ReturnType<typeof normalize>>,
        ruleThreshold: number,
        threshold: number,
        correlationId: string,
    ): Promise<EvaluateCaseResult> => {
        const purpose = args.compareModel ? 'model_migration_test' as const : 'rule_test' as const;
        const callbacks = (verification: boolean) => ({
            onAttempt: async (info?: { id: string; retry: number; startedAt: string }) => {
                assert(info && attempts < maxAttempts, 'evaluation_call_limit');
                attempts++;
                usageAttempts.push({
                    ...info,
                    guildId: 'cli-only',
                    correlationId,
                    model: runModel,
                    purpose,
                    mode: c.mode,
                    endpoint: args.endpoint,
                    jevRegion: args.region,
                    jevGateway: args.gateway,
                    verification,
                    completedAt: null,
                    outcome: 'reserved',
                    error: null,
                    inputTokens: null,
                    rate: runRate && runRate.effectiveAt <= info.startedAt ? runRate : null,
                    costMicros: null,
                });
            },
            onDispatch: async (id: string) => {
                const a = usageAttempts.find(item => item.id === id);
                if (a) a.outcome = 'dispatching';
            },
            onComplete: async (id: string, completion: Completion) => {
                const a = usageAttempts.find(item => item.id === id)!;
                Object.assign(a, completion, { costMicros: estimate(completion.inputTokens, a.rate) });
            },
        });

        const baseCompareOpts = {
            key,
            model: runModel,
            mode: c.mode,
            endpoint: args.endpoint,
            gateway: args.gateway,
            ...(runOpenRouterModel ? { openRouterModel: runOpenRouterModel } : {}),
            compression: args.compression,
        };

        const result = await jev.compare(sample.bytes, ref.bytes, { ...baseCompareOpts, ...callbacks(false) });
        let secondProbability: number | null = null;
        let inputTokens = result.inputTokens;
        if (result.probability >= threshold && (c.secondVerification || (c.action && isSevere(c.action)))) {
            const second = await jev.compare(sample.bytes, ref.bytes, { ...baseCompareOpts, verification: true, ...callbacks(true) });
            secondProbability = second.probability;
            inputTokens += second.inputTokens;
        }
        const probability = Math.min(result.probability, secondProbability ?? 1);
        return {
            id: c.id,
            mode: c.mode,
            expected: c.expected,
            predicted: probability >= threshold,
            threshold,
            probability,
            ruleThreshold,
            actionFloor: c.action ? DEFAULT_SETTINGS.thresholds[c.action] : null,
            effectiveThreshold: threshold,
            meetsThreshold: probability >= threshold,
            model: runModel,
            inputTokens,
            firstProbability: result.probability,
            secondProbability,
            referenceSha256: ref.sha256,
            sampleSha256: sample.sha256,
        };
    };

    try {
        const seenIds = new Set<string>();
        for (const c of cases) {
            object(c);
            assert(typeof c.id === 'string' && c.id.length > 0 && MODES.includes(c.mode) && typeof c.expected === 'boolean', 'invalid_case');
            if (args.compareModel) {
                assert(!seenIds.has(c.id), 'duplicate_case_id');
                seenIds.add(c.id);
            }
            const ruleThreshold = matchThreshold(Object.hasOwn(c, 'threshold') ? c.threshold : DEFAULT_RULE_THRESHOLD);
            const ref = await normalize(await readFile(containPath(c.reference)));
            const sample = await normalize(await readFile(containPath(c.sample)));
            assert(c.action === undefined || Object.hasOwn(DEFAULT_SETTINGS.thresholds, c.action), 'invalid_action');
            assert(c.secondVerification === undefined || typeof c.secondVerification === 'boolean', 'invalid_second_verification');
            const threshold = Math.max(ruleThreshold, c.action ? DEFAULT_SETTINGS.thresholds[c.action] : 0);
            const correlationId = randomUUID();

            const primaryResult = await runCaseForModel(
                args.model,
                args.openRouterModel,
                primaryRate,
                c,
                ref,
                sample,
                ruleThreshold,
                threshold,
                correlationId,
            );
            results.push(primaryResult);

            if (args.compareModel) {
                const candidateResult = await runCaseForModel(
                    args.compareModel,
                    args.compareOpenRouterModel,
                    compareRate,
                    c,
                    ref,
                    sample,
                    ruleThreshold,
                    threshold,
                    correlationId,
                );
                compareResults.push(candidateResult);
            }
        }
    } catch (e) {
        failure = safeError(e);
    }

    const summary = buildModeSummary(results);
    const report: EvaluateCliReport = {
        model: args.model,
        compareModel: args.compareModel,
        region: args.region,
        gateway: args.gateway,
        endpoint: args.endpoint,
        compression: args.compression,
        costMultiplier: jevCostMultiplier(args.region, args.gateway),
        promptVersion: PROMPT_VERSION,
        manifestSha256: digest(manifestBytes),
        at: new Date().toISOString(),
        live: true,
        productionAccuracyAccepted: false,
        approvalGranted: false,
        attempts,
        usageAttempts,
        failure,
        costLabel: 'Estimated Jev input-token costs only; not a provider invoice. Unknown usage and missing rates are excluded; estimates may be partial. CLI runs are not imported into any guild.',
        summary,
        results,
        ...(args.compareModel ? {
            compareSummary: buildModeSummary(compareResults),
            compareResults,
            comparison: summarizeComparison(args.model, args.compareModel, results, compareResults, usageAttempts),
        } : {}),
    };

    const outputPath = options.outputPath === undefined ? 'evaluation-results.json' : options.outputPath;
    if (outputPath !== null) {
        await writeFile(outputPath, JSON.stringify(report, null, 2));
    }

    const log = options.log ?? console.log;
    log(JSON.stringify(args.compareModel ? { summary, comparison: report.comparison } : summary, null, 2));
    return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    const report = await runEvaluateCli();
    if (report.failure !== null) {
        process.exitCode = 1;
    }
}
