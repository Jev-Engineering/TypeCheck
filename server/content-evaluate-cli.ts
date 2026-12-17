import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { estimate, parseRate, type Attempt, type Completion, type Rate } from '../shared/analytics.js';
import { CONTENT_MODELS, CONTENT_PRESETS, CONTENT_VERSION, type ContentDefinition } from '../shared/content.js';
import { contentMetrics, type LabeledContentResult } from '../shared/content-metrics.js';
import { assert, matchThreshold, object, onlyKeys } from '../shared/domain.js';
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
import { contentEligibility, type ContentResult } from './content.js';
import { normalize } from './images.js';
import { JevClient, type JevCompression } from './jev.js';
import { digest, safeError } from './security.js';

export interface ContentEvaluateCliArgs {
    manifestPath: string;
    model: JevModelId;
    compareModel: JevModelId | null;
    region: JevRegion;
    gateway: JevGateway;
    endpoint: string;
    compression: JevCompression;
    openRouterModel: string | null;
    compareOpenRouterModel: string | null;
    threshold: number;
}

export interface ContentEvaluateCaseResult extends LabeledContentResult {
    id: string;
    model: string;
    answer: ContentResult;
    eligible: boolean;
    status: 'detected' | 'not_detected' | 'insufficient_evidence';
    blockedReasons: string[];
    threshold: number;
    definition: ContentDefinition;
    sampleSha256: string;
    contextSha256: string | null;
    correlationId: string;
}

export interface ContentFlippedCase {
    id: string;
    category: string;
    language: string;
    split: 'tuning' | 'held_out';
    expected: boolean | null;
    threshold: number;
    baselinePredicted: boolean | null;
    candidatePredicted: boolean | null;
    baselineStatus: ContentEvaluateCaseResult['status'];
    candidateStatus: ContentEvaluateCaseResult['status'];
    baselineProbability: number;
    candidateProbability: number;
    probabilityDelta: number;
    baselineReadability: ContentResult['readability'];
    candidateReadability: ContentResult['readability'];
    baselineContext: ContentResult['context'];
    candidateContext: ContentResult['context'];
    baselineInputTokens: number;
    candidateInputTokens: number;
    tokenDelta: number;
    direction: 'improved' | 'regressed' | 'changed';
}

export interface ContentModelAggregate {
    model: string;
    completed: number;
    metrics: ReturnType<typeof contentMetrics>;
    totalInputTokens: number;
    attempts: number;
    pricedAttempts: number;
    currency: string | null;
    estimatedCostMicros: string | null;
}

export interface ContentComparisonSummary {
    baselineModel: string;
    candidateModel: string;
    comparedCases: number;
    matchedDecisions: number;
    flippedCount: number;
    improvedCount: number;
    regressedCount: number;
    statusChangedCount: number;
    readabilityChangedCount: number;
    contextChangedCount: number;
    meanProbabilityDelta: number | null;
    meanAbsProbabilityDelta: number | null;
    maxAbsProbabilityDelta: number | null;
    tokenDelta: number;
    tokenDeltaPercent: number | null;
    currency: string | null;
    costDeltaMicros: string | null;
    costComplete: boolean;
    baseline: ContentModelAggregate;
    candidate: ContentModelAggregate;
    flippedCases: ContentFlippedCase[];
}

export interface ContentEvaluateCliReport {
    live: true;
    model: JevModelId;
    compareModel: JevModelId | null;
    region: JevRegion;
    gateway: JevGateway;
    endpoint: string;
    compression: JevCompression;
    costMultiplier: number;
    promptVersion: typeof CONTENT_VERSION;
    manifestSha256: string;
    productionAccuracyAccepted: false;
    approvalGranted: false;
    failure: string | null;
    incomplete: boolean;
    requested: number;
    completed: number;
    attempts: Attempt[];
    metrics: ReturnType<typeof contentMetrics>;
    results: ContentEvaluateCaseResult[];
    compareCompleted?: number;
    compareMetrics?: ReturnType<typeof contentMetrics>;
    compareResults?: ContentEvaluateCaseResult[];
    comparison?: ContentComparisonSummary;
}

export interface RunContentEvaluateCliOptions {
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

function parseContentModel(value: string): JevModelId {
    assert(/^jev-\d+\.\d+\.\d+$/.test(value), 'pin_versioned_jev_model');
    assert(isKnownJevModel(value) && CONTENT_MODELS.includes(value), 'unsupported_content_model');
    return value;
}

export function parseContentEvaluateCliArgs(
    argv: readonly string[] = process.argv.slice(2),
    env: NodeJS.ProcessEnv = process.env,
): ContentEvaluateCliArgs {
    let manifestArg: string | undefined;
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
        assert(manifestArg === undefined, 'unexpected_cli_argument');
        manifestArg = arg;
    }

    const rawModel = flagModel ?? env.JEV_MODEL ?? DEFAULT_JEV_MODEL;
    const model = parseContentModel(rawModel);

    let compareModel: JevModelId | null = null;
    if (flagCompareModel !== undefined) {
        compareModel = parseContentModel(flagCompareModel);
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

    const threshold = matchThreshold(Number(env.CONTENT_EVAL_THRESHOLD ?? 0.7));
    const manifestPath = resolve(manifestArg ?? 'fixtures/content/manifest.json');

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
        threshold,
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

function summarizeModelUsage(model: string, results: readonly ContentEvaluateCaseResult[], attempts: readonly Attempt[]) {
    const modelAttempts = attempts.filter(a => a.model === model);
    const totalInputTokens = modelAttempts.length > 0
        ? modelAttempts.reduce((sum, a) => sum + (a.inputTokens ?? 0), 0)
        : results.reduce((sum, r) => sum + r.answer.inputTokens, 0);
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

export function summarizeComparison(
    baselineModel: string,
    candidateModel: string,
    baselineResults: readonly ContentEvaluateCaseResult[],
    candidateResults: readonly ContentEvaluateCaseResult[],
    attempts: readonly Attempt[] = [],
): ContentComparisonSummary {
    const candidateById = new Map<string, ContentEvaluateCaseResult>();
    for (const r of candidateResults) candidateById.set(r.id, r);

    const flippedCases: ContentFlippedCase[] = [];
    let comparedCases = 0;
    let matchedDecisions = 0;
    let improvedCount = 0;
    let regressedCount = 0;
    let statusChangedCount = 0;
    let readabilityChangedCount = 0;
    let contextChangedCount = 0;
    let deltaSum = 0;
    let absDeltaSum = 0;
    let maxAbsDelta = 0;

    for (const base of baselineResults) {
        const cand = candidateById.get(base.id);
        if (!cand) continue;
        comparedCases++;
        const probabilityDelta = round6(cand.answer.probability - base.answer.probability);
        const absDelta = Math.abs(probabilityDelta);
        deltaSum += probabilityDelta;
        absDeltaSum += absDelta;
        if (absDelta > maxAbsDelta) maxAbsDelta = absDelta;

        if (base.status !== cand.status) statusChangedCount++;
        if (base.answer.readability !== cand.answer.readability) readabilityChangedCount++;
        if (base.answer.context !== cand.answer.context) contextChangedCount++;

        if (base.predicted === cand.predicted) {
            matchedDecisions++;
        } else {
            let direction: ContentFlippedCase['direction'] = 'changed';
            if (base.expected !== null) {
                const baseCorrect = base.predicted === base.expected;
                const candCorrect = cand.predicted === base.expected;
                if (!baseCorrect && candCorrect) direction = 'improved';
                else if (baseCorrect && !candCorrect) direction = 'regressed';
            }
            if (direction === 'improved') improvedCount++;
            else if (direction === 'regressed') regressedCount++;
            flippedCases.push({
                id: base.id,
                category: base.category,
                language: base.language,
                split: base.split,
                expected: base.expected,
                threshold: base.threshold,
                baselinePredicted: base.predicted,
                candidatePredicted: cand.predicted,
                baselineStatus: base.status,
                candidateStatus: cand.status,
                baselineProbability: base.answer.probability,
                candidateProbability: cand.answer.probability,
                probabilityDelta,
                baselineReadability: base.answer.readability,
                candidateReadability: cand.answer.readability,
                baselineContext: base.answer.context,
                candidateContext: cand.answer.context,
                baselineInputTokens: base.answer.inputTokens,
                candidateInputTokens: cand.answer.inputTokens,
                tokenDelta: cand.answer.inputTokens - base.answer.inputTokens,
                direction,
            });
        }
    }

    const baseUsage = summarizeModelUsage(baselineModel, baselineResults, attempts);
    const candUsage = summarizeModelUsage(candidateModel, candidateResults, attempts);
    const baseline: ContentModelAggregate = {
        model: baselineModel,
        completed: baselineResults.length,
        metrics: contentMetrics([...baselineResults]),
        ...baseUsage,
    };
    const candidate: ContentModelAggregate = {
        model: candidateModel,
        completed: candidateResults.length,
        metrics: contentMetrics([...candidateResults]),
        ...candUsage,
    };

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
        statusChangedCount,
        readabilityChangedCount,
        contextChangedCount,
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

export async function runContentEvaluateCli(options: RunContentEvaluateCliOptions = {}): Promise<ContentEvaluateCliReport> {
    const argv = options.argv ?? process.argv.slice(2);
    const env = options.env ?? process.env;
    assert(env.ALLOW_PAID_CONTENT_EVALUATION === 'true', 'explicit_paid_content_evaluation_authorization_required');
    const key = env.TYPESAFE_EVAL_KEY;
    assert(key, 'TYPESAFE_EVAL_KEY_required');

    const args = parseContentEvaluateCliArgs(argv, env);
    const { primaryRate, compareRate } = parseEvalPricing(env, args.model, args.compareModel);
    const root = dirname(args.manifestPath);
    const bytes = await readFile(args.manifestPath);
    const cases = JSON.parse(bytes.toString('utf8')) as unknown[];
    assert(Array.isArray(cases) && cases.length <= 500, 'maximum_500_cases');

    const jev = options.jev ?? new JevClient();
    const maxAttempts = options.maxAttempts ?? (args.compareModel ? 2000 : 1000);
    const attempts: Attempt[] = [];
    const results: ContentEvaluateCaseResult[] = [];
    const compareResults: ContentEvaluateCaseResult[] = [];
    let failure: string | null = null;

    const runCaseForModel = async (
        runModel: JevModelId,
        runOpenRouterModel: string | null,
        runRate: Rate | null,
        c: Record<string, any>,
        image: Awaited<ReturnType<typeof normalize>>,
        definition: ContentDefinition,
        correlationId: string,
    ): Promise<ContentEvaluateCaseResult> => {
        const purpose = args.compareModel ? 'model_migration_test' as const : 'rule_test' as const;
        const answer = await jev.analyze(image.bytes, definition, c.postingContext, {
            key,
            model: runModel,
            mode: 'exact',
            endpoint: args.endpoint,
            gateway: args.gateway,
            ...(runOpenRouterModel ? { openRouterModel: runOpenRouterModel } : {}),
            compression: args.compression,
            onAttempt: async info => {
                assert(info && attempts.length < maxAttempts, 'evaluation_call_limit');
                attempts.push({
                    ...info,
                    guildId: 'cli-only',
                    correlationId,
                    model: runModel,
                    purpose,
                    mode: 'exact',
                    analysisKind: 'content',
                    endpoint: args.endpoint,
                    jevRegion: args.region,
                    jevGateway: args.gateway,
                    verification: false,
                    completedAt: null,
                    outcome: 'reserved',
                    error: null,
                    inputTokens: null,
                    rate: runRate && runRate.effectiveAt <= info.startedAt ? runRate : null,
                    costMicros: null,
                });
            },
            onDispatch: async id => {
                const attempt = attempts.find(a => a.id === id);
                if (attempt) attempt.outcome = 'dispatching';
            },
            onComplete: async (id: string, completion: Completion) => {
                const attempt = attempts.find(a => a.id === id)!;
                Object.assign(attempt, completion, { costMicros: estimate(completion.inputTokens, attempt.rate) });
            },
        });
        const gate = contentEligibility(answer, definition, args.threshold);
        return {
            id: c.id as string,
            model: runModel,
            category: c.category as string,
            language: c.language as string,
            split: c.split as 'tuning' | 'held_out',
            expected: c.expected as boolean | null,
            predicted: gate.status === 'insufficient_evidence' ? null : gate.eligible,
            answer,
            ...gate,
            threshold: args.threshold,
            definition,
            sampleSha256: image.sha256,
            contextSha256: c.postingContext === undefined ? null : digest(c.postingContext as string),
            correlationId,
        };
    };

    try {
        const seenIds = new Set<string>();
        for (const raw of cases) {
            const item = object(raw);
            assert(typeof item.id === 'string' && /^[a-z0-9_-]{1,80}$/.test(item.id), 'invalid_case');
            assert(!seenIds.has(item.id), 'duplicate_case_id');
            seenIds.add(item.id);
        }
        for (const raw of cases) {
            const c = object(raw) as Record<string, any>;
            onlyKeys(c, ['id', 'file', 'language', 'category', 'preset', 'expected', 'expectedContext', 'split', 'postingContext', 'synthetic']);
            assert(typeof c.id === 'string' && /^[a-z0-9_-]{1,80}$/.test(c.id) && typeof c.file === 'string' && !c.file.includes('\0'), 'invalid_case');
            assert(typeof c.language === 'string' && c.language.length <= 40 && typeof c.category === 'string' && c.category.length <= 64, 'invalid_case');
            assert(['tuning', 'held_out'].includes(c.split) && [true, false, null].includes(c.expected), 'invalid_case');
            assert(c.postingContext === undefined || (typeof c.postingContext === 'string' && c.postingContext.length <= 2000), 'invalid_case_context');
            const targetPath = resolve(root, c.file);
            const rel = relative(root, targetPath);
            assert(rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel) && !rel.includes(':'), 'fixture_path_outside_manifest');
            const preset = CONTENT_PRESETS.find(p => p.id === c.preset);
            assert(preset, 'unknown_preset');
            const definition: ContentDefinition = {
                ...preset.definition,
                contextSource: c.postingContext === undefined ? 'image_only' : 'posting_message',
            };
            const image = await normalize(await readFile(targetPath));
            const correlationId = randomUUID();

            const primaryResult = await runCaseForModel(
                args.model,
                args.openRouterModel,
                primaryRate,
                c,
                image,
                definition,
                correlationId,
            );
            results.push(primaryResult);

            if (args.compareModel) {
                const candidateResult = await runCaseForModel(
                    args.compareModel,
                    args.compareOpenRouterModel,
                    compareRate,
                    c,
                    image,
                    definition,
                    correlationId,
                );
                compareResults.push(candidateResult);
            }
        }
    } catch (error) {
        failure = safeError(error);
    }

    const metrics = contentMetrics(results);
    const report: ContentEvaluateCliReport = {
        live: true,
        model: args.model,
        compareModel: args.compareModel,
        region: args.region,
        gateway: args.gateway,
        endpoint: args.endpoint,
        compression: args.compression,
        costMultiplier: jevCostMultiplier(args.region, args.gateway),
        promptVersion: CONTENT_VERSION,
        manifestSha256: digest(bytes),
        productionAccuracyAccepted: false,
        approvalGranted: false,
        failure,
        incomplete: results.length !== cases.length || (args.compareModel !== null && compareResults.length !== cases.length),
        requested: cases.length,
        completed: results.length,
        attempts,
        metrics,
        results,
        ...(args.compareModel ? {
            compareCompleted: compareResults.length,
            compareMetrics: contentMetrics(compareResults),
            compareResults,
            comparison: summarizeComparison(args.model, args.compareModel, results, compareResults, attempts),
        } : {}),
    };

    const outputPath = options.outputPath === undefined ? 'content-evaluation-results.json' : options.outputPath;
    if (outputPath !== null) {
        await writeFile(outputPath, JSON.stringify(report, null, 2));
    }

    const log = options.log ?? console.log;
    log(JSON.stringify({
        completed: results.length,
        requested: cases.length,
        failure,
        metrics,
        ...(report.comparison ? { comparison: report.comparison } : {}),
    }, null, 2));
    return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    const report = await runContentEvaluateCli();
    if (report.failure !== null) {
        process.exitCode = 1;
    }
}
