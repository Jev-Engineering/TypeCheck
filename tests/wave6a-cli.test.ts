import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import type { Attempt } from '../shared/analytics.js';
import { AppError } from '../shared/domain.js';
import {
    DEFAULT_JEV_MODEL,
    JEV_ENDPOINTS,
    JEV_US_COST_MULTIPLIER,
} from '../shared/jev-models.js';
import {
    JEV_ENDPOINT,
    JEV_OPENROUTER_ENDPOINT,
    JEV_US_ENDPOINT,
    JevClient,
} from '../server/jev.js';
import {
    parseEvaluateCliArgs,
    runEvaluateCli,
    summarizeComparison,
    type EvaluateCaseResult,
} from '../server/evaluate-cli.js';
import {
    parseContentEvaluateCliArgs,
    runContentEvaluateCli,
    summarizeComparison as summarizeContentComparison,
    type ContentEvaluateCaseResult,
} from '../server/content-evaluate-cli.js';
import { CONTENT_PRESETS } from '../shared/content.js';
import { API_KEY, PNG, decodeJevRequest } from './helpers.js';

const execFileAsync = promisify(execFile);
const EVALUATE_CLI = fileURLToPath(new URL('../server/evaluate-cli.js', import.meta.url));
const CONTENT_EVALUATE_CLI = fileURLToPath(new URL('../server/content-evaluate-cli.js', import.meta.url));

function readHeader(headers: HeadersInit | undefined, name: string): string | undefined {
    if (!headers) return undefined;
    const lower = name.toLowerCase();
    if (headers instanceof Headers) return headers.get(name) ?? undefined;
    if (Array.isArray(headers)) {
        for (const [k, v] of headers) if (k.toLowerCase() === lower) return v;
        return undefined;
    }
    for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === lower) return String(v);
    return undefined;
}

function assertThrowsCode(fn: () => unknown, code: string) {
    assert.throws(fn, (err: unknown) => err instanceof AppError && err.code === code, `expected AppError(${code})`);
}

async function assertRejectsCode(promise: Promise<unknown>, code: string) {
    await assert.rejects(promise, (err: unknown) => err instanceof AppError && err.code === code, `expected AppError(${code})`);
}

// --- 1. Argument parsing & validation ---

test('parseEvaluateCliArgs defaults to jev-1.16.0, global/typesafe/zstd, honors env & flags, and validates fail-closed', () => {
    // Defaults
    const defaults = parseEvaluateCliArgs(['fixtures/manifest.json'], {});
    assert.equal(defaults.manifestPath, 'fixtures/manifest.json');
    assert.equal(defaults.model, DEFAULT_JEV_MODEL);
    assert.equal(defaults.model, 'jev-1.16.0');
    assert.equal(defaults.compareModel, null);
    assert.equal(defaults.region, 'global');
    assert.equal(defaults.gateway, 'typesafe');
    assert.equal(defaults.endpoint, JEV_ENDPOINTS.global);
    assert.equal(defaults.compression, 'zstd');
    assert.equal(defaults.openRouterModel, null);
    assert.equal(defaults.compareOpenRouterModel, null);

    // Env defaults overridden by CLI flags in both `--flag value` and `--flag=value` forms
    const parsed = parseEvaluateCliArgs(
        ['--model', 'jev-1.14.0', '--compare-model=jev-1.16.0', '--region', 'us', '--no-zstd', 'manifest.json'],
        { JEV_MODEL: 'jev-1.13.0', JEV_REGION: 'global', JEV_GATEWAY: 'typesafe', JEV_ZSTD: '1' },
    );
    assert.equal(parsed.manifestPath, 'manifest.json');
    assert.equal(parsed.model, 'jev-1.14.0');
    assert.equal(parsed.compareModel, 'jev-1.16.0');
    assert.equal(parsed.region, 'us');
    assert.equal(parsed.gateway, 'typesafe');
    assert.equal(parsed.endpoint, JEV_ENDPOINTS.us);
    assert.equal(parsed.compression, 'none');

    // OpenRouter gateway with jev-1.16.0 & global region
    const openRouter = parseEvaluateCliArgs(
        ['manifest.json', '--gateway=openrouter', '--region=global'],
        {},
    );
    assert.equal(openRouter.model, 'jev-1.16.0');
    assert.equal(openRouter.gateway, 'openrouter');
    assert.equal(openRouter.endpoint, JEV_ENDPOINTS.openrouter);
    assert.equal(openRouter.openRouterModel, 'typesafe/jev-1.16');

    // Env JEV_ZSTD=0 disables compression; `--` passes dash-prefixed manifest path
    const envDisabled = parseEvaluateCliArgs(['--', '-manifest.json'], { JEV_ZSTD: '0', JEV_REGION: 'us' });
    assert.equal(envDisabled.manifestPath, '-manifest.json');
    assert.equal(envDisabled.compression, 'none');
    assert.equal(envDisabled.region, 'us');

    // Validation failures
    assertThrowsCode(() => parseEvaluateCliArgs([], {}), 'usage_npm_run_evaluate_--_manifest_json');
    assertThrowsCode(() => parseEvaluateCliArgs(['manifest.json', '--model', 'jev-latest'], {}), 'pin_versioned_jev_model');
    assertThrowsCode(() => parseEvaluateCliArgs(['manifest.json'], { JEV_MODEL: 'latest' }), 'pin_versioned_jev_model');
    assertThrowsCode(() => parseEvaluateCliArgs(['manifest.json', '--model', 'jev-9.9.9'], {}), 'unsupported_jev_model');
    assertThrowsCode(() => parseEvaluateCliArgs(['manifest.json', '--compare-model', 'jev-latest'], {}), 'pin_versioned_jev_model');
    assertThrowsCode(() => parseEvaluateCliArgs(['manifest.json', '--compare-model', 'jev-9.9.9'], {}), 'unsupported_jev_model');
    assertThrowsCode(() => parseEvaluateCliArgs(['manifest.json', '--model', 'jev-1.16.0', '--compare-model', 'jev-1.16.0'], {}), 'compare_model_must_differ');
    assertThrowsCode(() => parseEvaluateCliArgs(['manifest.json', '--region', 'eu'], {}), 'invalid_jev_region');
    assertThrowsCode(() => parseEvaluateCliArgs(['manifest.json', '--gateway', 'custom'], {}), 'invalid_jev_gateway');
    assertThrowsCode(() => parseEvaluateCliArgs(['manifest.json', '--gateway', 'openrouter', '--region', 'us'], {}), 'openrouter_us_region_unsupported');
    assertThrowsCode(() => parseEvaluateCliArgs(['manifest.json', '--gateway', 'openrouter', '--model', 'jev-1.14.0'], {}), 'openrouter_model_unsupported');
    assertThrowsCode(() => parseEvaluateCliArgs(['manifest.json', '--gateway', 'openrouter', '--model', 'jev-1.16.0', '--compare-model', 'jev-1.14.0'], {}), 'openrouter_model_unsupported');
    assertThrowsCode(() => parseEvaluateCliArgs(['manifest.json', '--unknown-flag'], {}), 'unknown_cli_flag');
    assertThrowsCode(() => parseEvaluateCliArgs(['manifest.json', '--model'], {}), 'missing_cli_flag_value');
    assertThrowsCode(() => parseEvaluateCliArgs(['manifest.json', '--model='], {}), 'missing_cli_flag_value');
    assertThrowsCode(() => parseEvaluateCliArgs(['manifest.json', '--model', '--region', 'us'], {}), 'missing_cli_flag_value');
    assertThrowsCode(() => parseEvaluateCliArgs(['manifest.json', '--model', 'jev-1.16.0', '--model', 'jev-1.14.0'], {}), 'duplicate_cli_flag');
    assertThrowsCode(() => parseEvaluateCliArgs(['manifest.json', '--no-zstd', '--no-zstd'], {}), 'duplicate_cli_flag');
    assertThrowsCode(() => parseEvaluateCliArgs(['a.json', 'b.json'], {}), 'unexpected_cli_argument');
    assertThrowsCode(() => parseEvaluateCliArgs(['manifest.json'], { JEV_ZSTD: 'maybe' }), 'invalid_JEV_ZSTD');
});

test('parseContentEvaluateCliArgs defaults to jev-1.16.0 and fixtures/content/manifest.json, enforces CONTENT_MODELS and OpenRouter/region rules', () => {
    const defaults = parseContentEvaluateCliArgs([], {});
    assert.equal(defaults.model, DEFAULT_JEV_MODEL);
    assert.equal(defaults.compareModel, null);
    assert.equal(defaults.region, 'global');
    assert.equal(defaults.gateway, 'typesafe');
    assert.equal(defaults.endpoint, JEV_ENDPOINTS.global);
    assert.equal(defaults.compression, 'zstd');
    assert.equal(defaults.threshold, 0.7);
    assert.ok(defaults.manifestPath.endsWith('fixtures/content/manifest.json'));

    const custom = parseContentEvaluateCliArgs(
        ['--model', 'jev-1.14.0', '--compare-model', 'jev-1.16.0', '--region', 'us', '--no-zstd', 'custom.json'],
        { CONTENT_EVAL_THRESHOLD: '0.85' },
    );
    assert.equal(custom.model, 'jev-1.14.0');
    assert.equal(custom.compareModel, 'jev-1.16.0');
    assert.equal(custom.region, 'us');
    assert.equal(custom.endpoint, JEV_ENDPOINTS.us);
    assert.equal(custom.compression, 'none');
    assert.equal(custom.threshold, 0.85);
    assert.ok(custom.manifestPath.endsWith('custom.json'));

    const orArgs = parseContentEvaluateCliArgs(['--gateway', 'openrouter'], {});
    assert.equal(orArgs.endpoint, JEV_ENDPOINTS.openrouter);
    assert.equal(orArgs.openRouterModel, 'typesafe/jev-1.16');

    assertThrowsCode(() => parseContentEvaluateCliArgs(['--model', 'jev-latest'], {}), 'pin_versioned_jev_model');
    assertThrowsCode(() => parseContentEvaluateCliArgs(['--model', 'jev-9.9.9'], {}), 'unsupported_content_model');
    assertThrowsCode(() => parseContentEvaluateCliArgs(['--compare-model', 'jev-9.9.9'], {}), 'unsupported_content_model');
    assertThrowsCode(() => parseContentEvaluateCliArgs(['--compare-model', 'jev-1.16.0'], {}), 'compare_model_must_differ');
    assertThrowsCode(() => parseContentEvaluateCliArgs(['--gateway', 'openrouter', '--region', 'us'], {}), 'openrouter_us_region_unsupported');
    assertThrowsCode(() => parseContentEvaluateCliArgs(['--gateway', 'openrouter', '--model', 'jev-1.13.0'], {}), 'openrouter_model_unsupported');
    assertThrowsCode(() => parseContentEvaluateCliArgs(['--bad'], {}), 'unknown_cli_flag');
});

// --- 2. Pure comparison summary metrics ---

test('evaluate-cli summarizeComparison computes flipped cases, probability deltas, token deltas, and exact cost deltas', () => {
    const mkRow = (overrides: Partial<EvaluateCaseResult>): EvaluateCaseResult => ({
        id: 'c1',
        mode: 'exact',
        expected: true,
        predicted: true,
        threshold: 0.7,
        probability: 0.8,
        ruleThreshold: 0.7,
        actionFloor: null,
        effectiveThreshold: 0.7,
        meetsThreshold: true,
        model: 'jev-1.14.0',
        inputTokens: 100,
        firstProbability: 0.8,
        secondProbability: null,
        referenceSha256: 'a'.repeat(64),
        sampleSha256: 'b'.repeat(64),
        ...overrides,
    });

    const baseline: EvaluateCaseResult[] = [
        mkRow({ id: 'same-tp', expected: true, predicted: true, probability: 0.90, inputTokens: 100 }),
        mkRow({ id: 'fixed-fn', expected: true, predicted: false, probability: 0.60, inputTokens: 100 }),
        mkRow({ id: 'new-fp', expected: false, predicted: false, probability: 0.50, inputTokens: 100 }),
    ];
    const candidate: EvaluateCaseResult[] = [
        mkRow({ id: 'same-tp', model: 'jev-1.16.0', expected: true, predicted: true, probability: 0.95, inputTokens: 80 }),
        mkRow({ id: 'fixed-fn', model: 'jev-1.16.0', expected: true, predicted: true, probability: 0.85, inputTokens: 90 }),
        mkRow({ id: 'new-fp', model: 'jev-1.16.0', expected: false, predicted: true, probability: 0.75, inputTokens: 70 }),
    ];

    const rate14 = { model: 'jev-1.14.0', revision: 1, currency: 'USD', perMillion: '0.042', effectiveAt: '2026-01-01T00:00:00.000Z', note: 'base' };
    const rate16 = { model: 'jev-1.16.0', revision: 1, currency: 'USD', perMillion: '0.021', effectiveAt: '2026-01-01T00:00:00.000Z', note: 'promo' };
    const mkAttempt = (id: string, model: string, inputTokens: number, costMicros: string, rate: typeof rate14): Attempt => ({
        id,
        correlationId: 'corr-' + id,
        guildId: 'cli-only',
        model,
        purpose: 'model_migration_test',
        mode: 'exact',
        verification: false,
        retry: 0,
        startedAt: '2026-12-17T00:00:00.000Z',
        completedAt: '2026-12-17T00:00:01.000Z',
        outcome: 'success',
        error: null,
        inputTokens,
        rate,
        costMicros,
    });
    const attempts: Attempt[] = [
        mkAttempt('a1', 'jev-1.14.0', 100, '42', rate14),
        mkAttempt('a2', 'jev-1.14.0', 100, '42', rate14),
        mkAttempt('a3', 'jev-1.14.0', 100, '42', rate14),
        mkAttempt('b1', 'jev-1.16.0', 80, '17', rate16),
        mkAttempt('b2', 'jev-1.16.0', 90, '19', rate16),
        mkAttempt('b3', 'jev-1.16.0', 70, '15', rate16),
    ];

    const cmp = summarizeComparison('jev-1.14.0', 'jev-1.16.0', baseline, candidate, attempts);
    assert.equal(cmp.comparedCases, 3);
    assert.equal(cmp.matchedDecisions, 1);
    assert.equal(cmp.flippedCount, 2);
    assert.equal(cmp.improvedCount, 1);
    assert.equal(cmp.regressedCount, 1);
    assert.equal(cmp.flippedCases.length, 2);
    assert.deepEqual(cmp.flippedCases.map(f => [f.id, f.direction, f.probabilityDelta, f.tokenDelta]), [
        ['fixed-fn', 'improved', 0.25, -10],
        ['new-fp', 'regressed', 0.25, -30],
    ]);
    assert.equal(cmp.meanProbabilityDelta, Number(((0.05 + 0.25 + 0.25) / 3).toFixed(6)));
    assert.equal(cmp.maxAbsProbabilityDelta, 0.25);
    assert.equal(cmp.tokenDelta, -60);
    assert.equal(cmp.tokenDeltaPercent, -20);
    assert.equal(cmp.currency, 'USD');
    assert.equal(cmp.baseline.estimatedCostMicros, '126');
    assert.equal(cmp.candidate.estimatedCostMicros, '51');
    assert.equal(cmp.costDeltaMicros, '-75');
    assert.equal(cmp.costComplete, true);

    // Empty comparison has zero division safety
    const empty = summarizeComparison('jev-1.14.0', 'jev-1.16.0', [], [], []);
    assert.equal(empty.comparedCases, 0);
    assert.equal(empty.meanProbabilityDelta, null);
    assert.equal(empty.tokenDeltaPercent, null);
    assert.equal(empty.costDeltaMicros, null);
    assert.equal(empty.costComplete, false);

    // Mismatched pricing currencies refuse to subtract costs
    const eurAttempt = mkAttempt('e1', 'jev-1.16.0', 80, '17', { ...rate16, currency: 'EUR' });
    const currencyMismatch = summarizeComparison('jev-1.14.0', 'jev-1.16.0', [baseline[0]!], [candidate[0]!], [attempts[0]!, eurAttempt]);
    assert.equal(currencyMismatch.currency, null);
    assert.equal(currencyMismatch.costDeltaMicros, null);
    assert.equal(currencyMismatch.costComplete, false);
});

test('content-evaluate-cli summarizeComparison tracks predicted flips, abstention transitions, readability/context shifts, and cost deltas', () => {
    const def = CONTENT_PRESETS[0]!.definition;
    const mkContentRow = (overrides: Partial<ContentEvaluateCaseResult>): ContentEvaluateCaseResult => ({
        id: 'c1',
        model: 'jev-1.14.0',
        category: 'scam',
        language: 'en',
        split: 'tuning',
        expected: true,
        predicted: false,
        answer: {
            probability: 0.55,
            model: 'jev-1.14.0',
            inputTokens: 200,
            readability: 'partially_readable',
            context: 'none',
            promotionProbability: 0.4,
            depictedProbability: 0.6,
            signals: {},
        },
        eligible: false,
        status: 'insufficient_evidence',
        blockedReasons: ['insufficient_readable_evidence'],
        threshold: 0.7,
        definition: def,
        sampleSha256: 'a'.repeat(64),
        contextSha256: null,
        correlationId: 'corr-1',
        ...overrides,
    });

    const baseRows = [
        mkContentRow({ id: 'case_abstain_to_tp', predicted: null, status: 'insufficient_evidence' }),
    ];
    const candRows = [
        mkContentRow({
            id: 'case_abstain_to_tp',
            model: 'jev-1.16.0',
            predicted: true,
            eligible: true,
            status: 'detected',
            blockedReasons: [],
            answer: {
                probability: 0.92,
                model: 'jev-1.16.0',
                inputTokens: 180,
                readability: 'readable',
                context: 'solicitation',
                promotionProbability: 0.91,
                depictedProbability: 0.92,
                signals: {},
            },
        }),
    ];

    const summary = summarizeContentComparison('jev-1.14.0', 'jev-1.16.0', baseRows, candRows);
    assert.equal(summary.comparedCases, 1);
    assert.equal(summary.flippedCount, 1);
    assert.equal(summary.improvedCount, 1);
    assert.equal(summary.regressedCount, 0);
    assert.equal(summary.statusChangedCount, 1);
    assert.equal(summary.readabilityChangedCount, 1);
    assert.equal(summary.contextChangedCount, 1);
    assert.equal(summary.tokenDelta, -20);
    assert.equal(summary.tokenDeltaPercent, -10);
    assert.equal(summary.flippedCases[0]?.baselinePredicted, null);
    assert.equal(summary.flippedCases[0]?.candidatePredicted, true);
    assert.equal(summary.flippedCases[0]?.probabilityDelta, 0.37);
    assert.equal(summary.flippedCases[0]?.baselineReadability, 'partially_readable');
    assert.equal(summary.flippedCases[0]?.candidateReadability, 'readable');
    assert.equal(summary.flippedCases[0]?.baselineContext, 'none');
    assert.equal(summary.flippedCases[0]?.candidateContext, 'solicitation');
});

// --- 3. End-to-end offline execution for evaluate-cli.ts ---

test('runEvaluateCli wires jev-1.16.0 default, --compare-model side-by-side execution, pricing deltas, and zero live network', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'wave6a-eval-cli-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, 'sample.png'), PNG);
    await writeFile(join(dir, 'ref.png'), PNG);
    const manifestPath = join(dir, 'manifest.json');
    await writeFile(manifestPath, JSON.stringify([
        { id: 'case-1', reference: 'ref.png', sample: 'sample.png', mode: 'exact', expected: true, threshold: 0.7, secondVerification: true },
        { id: 'case-2', reference: 'ref.png', sample: 'sample.png', mode: 'transformed', expected: false, threshold: 0.7 },
    ]));

    const calls: { url: string; model: string; encoding?: string; verification: boolean }[] = [];
    const mockFetch = (async (url, init) => {
        const decoded = await decodeJevRequest(init);
        const model = String(decoded.request.model);
        const verification = String(decoded.request.questions.match.instructions).startsWith('Recheck conservatively');
        calls.push({ url: String(url), model, encoding: readHeader(init?.headers, 'Content-Encoding'), verification });
        // case-1: jev-1.14.0 fails below 0.7 (0.62, no 2nd verification); jev-1.16.0 passes 0.91 + 0.88 -> improved flip!
        // case-2: both predict false (0.20 vs 0.15)
        const isExact = String(decoded.request.questions.match.instructions).includes('The same source image and composition');
        if (isExact) {
            if (model === 'jev-1.14.0') {
                return Response.json({ model, answers: { match: { type: 'noul', noul: 0.62 } }, usage: { input_tokens: 1000 } });
            }
            return Response.json({ model, answers: { match: { type: 'noul', noul: verification ? 0.88 : 0.91 } }, usage: { input_tokens: 900 } });
        }
        return Response.json({
            model,
            answers: { match: { type: 'noul', noul: model === 'jev-1.14.0' ? 0.20 : 0.15 } },
            usage: { input_tokens: model === 'jev-1.14.0' ? 1000 : 800 },
        });
    }) as typeof fetch;

    const jev = new JevClient(mockFetch, async () => { });
    const outPath = join(dir, 'out.json');
    const logs: string[] = [];
    const pricing = [
        { model: 'jev-1.14.0', revision: 1, currency: 'USD', perMillion: '0.042', effectiveAt: '2026-01-01T00:00:00.000Z', note: 'baseline' },
        { model: 'jev-1.16.0', revision: 1, currency: 'USD', perMillion: '0.021', effectiveAt: '2026-01-01T00:00:00.000Z', note: 'lts-promo' },
    ];

    const report = await runEvaluateCli({
        argv: [manifestPath, '--model', 'jev-1.14.0', '--compare-model', 'jev-1.16.0'],
        env: {
            TYPESAFE_EVAL_KEY: API_KEY,
            JEV_EVAL_PRICING: JSON.stringify(pricing),
        },
        jev,
        outputPath: outPath,
        log: line => logs.push(line),
    });

    assert.equal(report.failure, null);
    assert.equal(report.model, 'jev-1.14.0');
    assert.equal(report.compareModel, 'jev-1.16.0');
    assert.equal(report.region, 'global');
    assert.equal(report.gateway, 'typesafe');
    assert.equal(report.endpoint, JEV_ENDPOINT);
    assert.equal(report.compression, 'zstd');
    assert.equal(report.costMultiplier, 1.0);
    assert.equal(report.productionAccuracyAccepted, false);
    assert.equal(report.approvalGranted, false);

    // 2 calls for jev-1.14.0 (case-1 first, case-2 first) + 3 calls for jev-1.16.0 (case-1 first+second, case-2 first)
    assert.equal(report.attempts, 5);
    assert.equal(report.usageAttempts.length, 5);
    assert.ok(report.usageAttempts.every(a => a.purpose === 'model_migration_test'));
    assert.ok(report.usageAttempts.every(a => a.endpoint === JEV_ENDPOINT && a.jevRegion === 'global' && a.jevGateway === 'typesafe'));
    assert.ok(calls.every(c => c.url === JEV_ENDPOINT));
    assert.ok(calls.every(c => c.encoding === 'zstd'));

    // Shared correlationId per manifest case across primary & compare models
    const case1Attempts = report.usageAttempts.slice(0, 3);
    assert.equal(new Set(case1Attempts.map(a => a.correlationId)).size, 1);

    assert.ok(report.comparison);
    assert.equal(report.comparison.comparedCases, 2);
    assert.equal(report.comparison.matchedDecisions, 1);
    assert.equal(report.comparison.flippedCount, 1);
    assert.equal(report.comparison.improvedCount, 1);
    assert.equal(report.comparison.regressedCount, 0);
    assert.equal(report.comparison.flippedCases[0]?.id, 'case-1');
    assert.equal(report.comparison.flippedCases[0]?.baselinePredicted, false);
    assert.equal(report.comparison.flippedCases[0]?.candidatePredicted, true);
    assert.equal(report.comparison.flippedCases[0]?.probabilityDelta, 0.26);
    assert.equal(report.comparison.flippedCases[0]?.tokenDelta, 800);
    // Baseline tokens = 1000 + 1000 = 2000; Candidate tokens = 900 + 900 + 800 = 2600 -> +600 (+30%)
    assert.equal(report.comparison.tokenDelta, 600);
    assert.equal(report.comparison.tokenDeltaPercent, 30);
    // Baseline cost: 2 * round((1000 * 42000 + 500000)/1e6) = 2 * 42 = 84 micros
    // Candidate cost: 2 * round((900 * 21000 + 500000)/1e6) + round((800 * 21000 + 500000)/1e6) = 19 + 19 + 17 = 55 micros
    assert.equal(report.comparison.currency, 'USD');
    assert.equal(report.comparison.baseline.estimatedCostMicros, '84');
    assert.equal(report.comparison.candidate.estimatedCostMicros, '55');
    assert.equal(report.comparison.costDeltaMicros, '-29');
    assert.equal(report.comparison.costComplete, true);

    const disk = JSON.parse(await readFile(outPath, 'utf8'));
    assert.equal(disk.comparison.flippedCount, 1);
    assert.equal(logs.length, 1);
});

test('runEvaluateCli wires --region us, --gateway openrouter, --no-zstd, and enforces path containment & pricing checks', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'wave6a-eval-routing-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, 'outside.png'), PNG);
    const work = join(dir, 'work');
    await mkdir(work);
    await writeFile(join(work, '..sample.png'), PNG);
    const manifestPath = join(work, 'manifest.json');
    await writeFile(manifestPath, JSON.stringify([
        { id: 'c1', reference: '..sample.png', sample: '..sample.png', mode: 'exact', expected: true, threshold: 0.7 },
    ]));

    // 1. US region + --no-zstd disables Content-Encoding and hits api.us.typesafe.ai
    const seenUs: { url: string; encoding?: string; model: string }[] = [];
    const usReport = await runEvaluateCli({
        argv: [manifestPath, '--region', 'us', '--no-zstd'],
        env: { TYPESAFE_EVAL_KEY: API_KEY },
        jev: new JevClient((async (url, init) => {
            const decoded = await decodeJevRequest(init);
            seenUs.push({ url: String(url), encoding: readHeader(init?.headers, 'Content-Encoding'), model: decoded.request.model });
            return Response.json({ model: decoded.request.model, answers: { match: { type: 'noul', noul: 0.9 } }, usage: { input_tokens: 50 } });
        }) as typeof fetch, async () => { }),
        outputPath: null,
        log: () => { },
    });
    assert.equal(usReport.failure, null);
    assert.equal(usReport.model, 'jev-1.16.0');
    assert.equal(usReport.endpoint, JEV_US_ENDPOINT);
    assert.equal(usReport.compression, 'none');
    assert.equal(usReport.costMultiplier, JEV_US_COST_MULTIPLIER);
    assert.deepEqual(seenUs, [{ url: JEV_US_ENDPOINT, encoding: undefined, model: 'jev-1.16.0' }]);
    assert.equal(usReport.usageAttempts[0]?.jevRegion, 'us');
    assert.equal(usReport.usageAttempts[0]?.endpoint, JEV_US_ENDPOINT);

    // 2. OpenRouter gateway sends JSON with typesafe/jev-1.16 to openrouter.ai/api/v1/decisions and normalizes response model
    const seenOr: { url: string; contentType?: string; model: string; hasDataUri: boolean }[] = [];
    const orReport = await runEvaluateCli({
        argv: [manifestPath, '--gateway', 'openrouter', '--no-zstd'],
        env: { TYPESAFE_EVAL_KEY: API_KEY },
        jev: new JevClient((async (url, init) => {
            const decoded = await decodeJevRequest(init);
            const assets = Object.values(decoded.request.assets as Record<string, { url?: string }>);
            seenOr.push({
                url: String(url),
                contentType: readHeader(init?.headers, 'Content-Type'),
                model: decoded.request.model,
                hasDataUri: assets.every(a => typeof a.url === 'string' && a.url.startsWith('data:image/jpeg;base64,')),
            });
            return Response.json({ model: 'typesafe/jev-1.16', answers: { match: { type: 'noul', noul: 0.85 } }, usage: { input_tokens: 60 } });
        }) as typeof fetch, async () => { }),
        outputPath: null,
        log: () => { },
    });
    assert.equal(orReport.failure, null);
    assert.equal(orReport.gateway, 'openrouter');
    assert.equal(orReport.endpoint, JEV_OPENROUTER_ENDPOINT);
    assert.equal(orReport.results[0]?.model, 'jev-1.16.0');
    assert.deepEqual(seenOr, [{ url: JEV_OPENROUTER_ENDPOINT, contentType: 'application/json', model: 'typesafe/jev-1.16', hasDataUri: true }]);

    // 3. Path traversal rejected cleanly
    const escapeManifest = join(work, 'escape.json');
    await writeFile(escapeManifest, JSON.stringify([
        { id: 'bad', reference: '../outside.png', sample: '..sample.png', mode: 'exact', expected: true, threshold: 0.7 },
    ]));
    const escapeReport = await runEvaluateCli({
        argv: [escapeManifest],
        env: { TYPESAFE_EVAL_KEY: API_KEY },
        jev: new JevClient((async () => assert.fail('must not fetch on traversal')) as unknown as typeof fetch, async () => { }),
        outputPath: null,
        log: () => { },
    });
    assert.equal(escapeReport.failure, 'case_path_escapes_manifest_root');

    // 4. Separate JEV_COMPARE_EVAL_PRICING rejected when --compare-model is omitted
    await assertRejectsCode(
        runEvaluateCli({
            argv: [manifestPath],
            env: {
                TYPESAFE_EVAL_KEY: API_KEY,
                JEV_COMPARE_EVAL_PRICING: JSON.stringify({ model: 'jev-1.14.0', revision: 1, currency: 'USD', perMillion: '0.042', effectiveAt: '2026-01-01T00:00:00.000Z', note: 'n' }),
            },
            outputPath: null,
            log: () => { },
        }),
        'compare_model_required_for_compare_pricing',
    );
});

// --- 4. End-to-end offline execution for content-evaluate-cli.ts ---

test('runContentEvaluateCli enforces ALLOW_PAID_CONTENT_EVALUATION, wires routing/zstd, runs --compare-model, and retains zero raw postingContext', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'wave6a-content-cli-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, 'outside.png'), PNG);
    const work = join(dir, 'work');
    await mkdir(work);
    await writeFile(join(work, 'sample.png'), PNG);
    const secretContext = 'SENSITIVE_USER_POST_NEVER_PERSIST_IN_REPORT_98765';
    const manifestPath = join(work, 'manifest.json');
    await writeFile(manifestPath, JSON.stringify([
        {
            id: 'scam_ctx_1',
            file: 'sample.png',
            language: 'en',
            category: 'scam',
            preset: 'scams',
            expected: true,
            split: 'held_out',
            postingContext: secretContext,
        },
    ]));

    // 1. Requires ALLOW_PAID_CONTENT_EVALUATION === 'true'
    await assertRejectsCode(
        runContentEvaluateCli({
            argv: [manifestPath],
            env: { TYPESAFE_EVAL_KEY: API_KEY },
            outputPath: null,
            log: () => { },
        }),
        'explicit_paid_content_evaluation_authorization_required',
    );

    // 2. Side-by-side comparison with US region + --no-zstd + separate compare pricing
    const seen: { url: string; model: string; encoding?: string }[] = [];
    const mockFetch = (async (url, init) => {
        const decoded = await decodeJevRequest(init);
        const model = String(decoded.request.model);
        seen.push({ url: String(url), model, encoding: readHeader(init?.headers, 'Content-Encoding') });
        const answers = Object.fromEntries(Object.entries(decoded.request.questions as Record<string, any>).map(([k, spec]) => {
            if (spec.type === 'noul') {
                return [k, { type: 'noul', noul: model === 'jev-1.14.0' ? 0.55 : 0.93 }];
            }
            const choice = k === 'readability'
                ? (model === 'jev-1.14.0' ? 'partially_readable' : 'readable')
                : (model === 'jev-1.14.0' ? 'none' : 'solicitation');
            const probabilities = Object.fromEntries(Object.keys(spec.criteria).map(c => [c, c === choice ? 1 : 0]));
            return [k, { type: 'choice', choice, confidence: 1, probabilities }];
        }));
        return Response.json({
            model,
            answers,
            usage: { input_tokens: model === 'jev-1.14.0' ? 2000 : 1500, output_tokens: 0 },
        });
    }) as typeof fetch;

    const outPath = join(work, 'content-out.json');
    const report = await runContentEvaluateCli({
        argv: [manifestPath, '--model', 'jev-1.14.0', '--compare-model', 'jev-1.16.0', '--region', 'us', '--no-zstd'],
        env: {
            ALLOW_PAID_CONTENT_EVALUATION: 'true',
            TYPESAFE_EVAL_KEY: API_KEY,
            JEV_EVAL_PRICING: JSON.stringify({ model: 'jev-1.14.0', revision: 1, currency: 'USD', perMillion: '0.042', effectiveAt: '2026-01-01T00:00:00.000Z', note: 'base' }),
            JEV_COMPARE_EVAL_PRICING: JSON.stringify({ model: 'jev-1.16.0', revision: 1, currency: 'USD', perMillion: '0.021', effectiveAt: '2026-01-01T00:00:00.000Z', note: 'promo' }),
        },
        jev: new JevClient(mockFetch, async () => { }),
        outputPath: outPath,
        log: () => { },
    });

    assert.equal(report.failure, null);
    assert.equal(report.incomplete, false);
    assert.equal(report.model, 'jev-1.14.0');
    assert.equal(report.compareModel, 'jev-1.16.0');
    assert.equal(report.region, 'us');
    assert.equal(report.endpoint, JEV_US_ENDPOINT);
    assert.equal(report.compression, 'none');
    assert.equal(report.costMultiplier, JEV_US_COST_MULTIPLIER);
    assert.equal(report.completed, 1);
    assert.equal(report.compareCompleted, 1);
    assert.equal(report.attempts.length, 2);
    assert.ok(report.attempts.every(a => a.purpose === 'model_migration_test' && a.jevRegion === 'us' && a.endpoint === JEV_US_ENDPOINT));
    assert.deepEqual(seen, [
        { url: JEV_US_ENDPOINT, model: 'jev-1.14.0', encoding: undefined },
        { url: JEV_US_ENDPOINT, model: 'jev-1.16.0', encoding: undefined },
    ]);

    assert.ok(report.comparison);
    assert.equal(report.comparison.flippedCount, 1);
    assert.equal(report.comparison.improvedCount, 1);
    assert.equal(report.comparison.statusChangedCount, 1);
    assert.equal(report.comparison.readabilityChangedCount, 1);
    assert.equal(report.comparison.contextChangedCount, 1);
    assert.equal(report.comparison.tokenDelta, -500);
    assert.equal(report.comparison.tokenDeltaPercent, -25);
    // 2000 * 0.042 = 84 micros; 1500 * 0.021 = 31.5 -> 32 micros; delta = -52
    assert.equal(report.comparison.baseline.estimatedCostMicros, '84');
    assert.equal(report.comparison.candidate.estimatedCostMicros, '32');
    assert.equal(report.comparison.costDeltaMicros, '-52');
    assert.equal(report.comparison.costComplete, true);

    // Zero raw postingContext retention on disk
    const serialized = await readFile(outPath, 'utf8');
    assert.ok(!serialized.includes(secretContext), 'report must never persist raw postingContext');
    assert.match(report.results[0]!.contextSha256!, /^[a-f0-9]{64}$/);
    assert.equal(report.results[0]!.contextSha256, report.compareResults![0]!.contextSha256);

    // 3. OpenRouter gateway + default jev-1.16.0 + zstd compression enabled
    let orSeenUrl = '';
    let orSeenModel = '';
    let orSeenEncoding: string | undefined;
    const orReport = await runContentEvaluateCli({
        argv: [manifestPath, '--gateway', 'openrouter'],
        env: { ALLOW_PAID_CONTENT_EVALUATION: 'true', TYPESAFE_EVAL_KEY: API_KEY },
        jev: new JevClient((async (url, init) => {
            orSeenUrl = String(url);
            orSeenEncoding = readHeader(init?.headers, 'Content-Encoding');
            const decoded = await decodeJevRequest(init);
            orSeenModel = String(decoded.request.model);
            const answers = Object.fromEntries(Object.entries(decoded.request.questions as Record<string, any>).map(([k, spec]) => [
                k,
                spec.type === 'noul'
                    ? { type: 'noul', noul: 0.9 }
                    : { type: 'choice', choice: k === 'readability' ? 'readable' : 'solicitation', confidence: 1, probabilities: Object.fromEntries(Object.keys(spec.criteria).map(c => [c, c === (k === 'readability' ? 'readable' : 'solicitation') ? 1 : 0])) },
            ]));
            return Response.json({ model: 'typesafe/jev-1.16', answers, usage: { input_tokens: 100, output_tokens: 0 } });
        }) as typeof fetch, async () => { }),
        outputPath: null,
        log: () => { },
    });
    assert.equal(orReport.failure, null);
    assert.equal(orReport.model, 'jev-1.16.0');
    assert.equal(orSeenUrl, JEV_OPENROUTER_ENDPOINT);
    assert.equal(orSeenModel, 'typesafe/jev-1.16');
    assert.equal(orSeenEncoding, 'zstd');

    // 4. Path traversal blocked
    const badManifest = join(work, 'bad.json');
    await writeFile(badManifest, JSON.stringify([
        { id: 'escape_1', file: '../outside.png', language: 'en', category: 'scam', preset: 'scams', expected: true, split: 'tuning' },
    ]));
    const badReport = await runContentEvaluateCli({
        argv: [badManifest],
        env: { ALLOW_PAID_CONTENT_EVALUATION: 'true', TYPESAFE_EVAL_KEY: API_KEY },
        jev: new JevClient((async () => assert.fail('must not fetch on traversal')) as unknown as typeof fetch, async () => { }),
        outputPath: null,
        log: () => { },
    });
    assert.equal(badReport.failure, 'fixture_path_outside_manifest');
});

// --- 5. Subprocess CLI entrypoint guard verification ---

test('evaluate-cli subprocess executes entrypoint guard cleanly with --compare-model and --no-zstd', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'wave6a-eval-subproc-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, 'sample.png'), PNG);
    const manifestPath = join(dir, 'manifest.json');
    await writeFile(manifestPath, JSON.stringify([
        { id: 'sub-1', reference: 'sample.png', sample: 'sample.png', mode: 'exact', expected: true, threshold: 0.7 },
    ]));
    const mockPath = join(dir, 'mock.mjs');
    await writeFile(mockPath, `
        globalThis.fetch = async (url, init) => {
            const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
            if (headers['content-encoding']) throw new Error('unexpected_compression');
            const body = Buffer.from(init.body).toString('utf8');
            const match = /"model":"([^"]+)"/.exec(body);
            const model = match ? match[1] : 'unknown';
            return Response.json({
                model,
                answers: { match: { type: 'noul', noul: model === 'jev-1.16.0' ? 0.92 : 0.40 } },
                usage: { input_tokens: 10 },
            });
        };
    `);

    await execFileAsync(
        process.execPath,
        ['--import', pathToFileURL(mockPath).href, EVALUATE_CLI, manifestPath, '--model', 'jev-1.14.0', '--compare-model', 'jev-1.16.0', '--no-zstd'],
        { cwd: dir, env: { ...process.env, TYPESAFE_EVAL_KEY: API_KEY } },
    );
    const disk = JSON.parse(await readFile(join(dir, 'evaluation-results.json'), 'utf8'));
    assert.equal(disk.failure, null);
    assert.equal(disk.model, 'jev-1.14.0');
    assert.equal(disk.compareModel, 'jev-1.16.0');
    assert.equal(disk.compression, 'none');
    assert.equal(disk.comparison.flippedCount, 1);
    assert.equal(disk.comparison.improvedCount, 1);
});

test('content-evaluate-cli subprocess executes entrypoint guard with default jev-1.16.0 and handles partial --compare-model failures cleanly', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'wave6a-content-subproc-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, 'sample.png'), PNG);
    const manifestPath = join(dir, 'manifest.json');
    await writeFile(manifestPath, JSON.stringify([
        { id: 'c1', file: 'sample.png', language: 'en', category: 'scam', preset: 'scams', expected: true, split: 'tuning' },
        { id: 'c2', file: 'sample.png', language: 'en', category: 'scam', preset: 'scams', expected: false, split: 'tuning' },
    ]));
    const mockPath = join(dir, 'content-mock.mjs');
    await writeFile(mockPath, `
        import { zstdDecompressSync } from 'node:zlib';
        async function readReq(init) {
            const h = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
            let buf = typeof init.body === 'string' ? Buffer.from(init.body, 'utf8') : Buffer.from(init.body);
            if (h['content-encoding'] === 'zstd') buf = Buffer.from(zstdDecompressSync(buf));
            const m = /boundary=([^;\\s"]+)/i.exec(h['content-type'] ?? '');
            if (!m) return JSON.parse(buf.toString('utf8'));
            const delim = Buffer.from('--' + m[1], 'ascii');
            let p = buf.indexOf(delim);
            while (p !== -1) {
                p += delim.length + 2;
                const he = buf.indexOf('\\r\\n\\r\\n', p);
                if (he === -1) break;
                const next = buf.indexOf(delim, he + 4);
                if (/name="request"/.test(buf.subarray(p, he).toString('utf8'))) return JSON.parse(buf.subarray(he + 4, next - 2).toString('utf8'));
                p = next;
            }
            throw new Error('request_part_missing');
        }
        globalThis.fetch = async (_url, init) => {
            const q = await readReq(init);
            const answers = Object.fromEntries(Object.entries(q.questions).map(([k, spec]) => {
                if (spec.type === 'noul') return [k, { type: 'noul', noul: 0.9 }];
                const choice = k === 'readability' ? 'readable' : 'solicitation';
                const probabilities = Object.fromEntries(Object.keys(spec.criteria).map(c => [c, c === choice ? 1 : 0]));
                return [k, { type: 'choice', choice, confidence: 1, probabilities }];
            }));
            return Response.json({ model: q.model, answers, usage: { input_tokens: 15, output_tokens: 0 } });
        };
    `);

    await execFileAsync(
        process.execPath,
        ['--import', pathToFileURL(mockPath).href, CONTENT_EVALUATE_CLI, manifestPath],
        {
            cwd: dir,
            env: {
                ...process.env,
                ALLOW_PAID_CONTENT_EVALUATION: 'true',
                TYPESAFE_EVAL_KEY: API_KEY,
            },
        },
    );
    const disk = JSON.parse(await readFile(join(dir, 'content-evaluation-results.json'), 'utf8'));
    assert.equal(disk.failure, null);
    assert.equal(disk.model, DEFAULT_JEV_MODEL);
    assert.equal(disk.completed, 2);
    assert.equal(disk.incomplete, false);

    // Partial failure during --compare-model (candidate fails on case 2 -> incomplete: true, paired cases = 1)
    let callNum = 0;
    const partialReport = await runContentEvaluateCli({
        argv: [manifestPath, '--model', 'jev-1.14.0', '--compare-model', 'jev-1.16.0', '--no-zstd'],
        env: { ALLOW_PAID_CONTENT_EVALUATION: 'true', TYPESAFE_EVAL_KEY: API_KEY },
        jev: new JevClient((async (_url, init) => {
            callNum++;
            if (callNum === 4) return Response.json({ usage: { input_tokens: 5 } }, { status: 401 });
            const decoded = await decodeJevRequest(init);
            const answers = Object.fromEntries(Object.entries(decoded.request.questions as Record<string, any>).map(([k, spec]) => [
                k,
                spec.type === 'noul'
                    ? { type: 'noul', noul: 0.9 }
                    : { type: 'choice', choice: k === 'readability' ? 'readable' : 'solicitation', confidence: 1, probabilities: Object.fromEntries(Object.keys(spec.criteria).map(c => [c, c === (k === 'readability' ? 'readable' : 'solicitation') ? 1 : 0])) },
            ]));
            return Response.json({ model: decoded.request.model, answers, usage: { input_tokens: 10, output_tokens: 0 } });
        }) as typeof fetch, async () => { }),
        outputPath: null,
        log: () => { },
    });
    assert.equal(partialReport.failure, 'jev_authentication_failed');
    assert.equal(partialReport.completed, 2);
    assert.equal(partialReport.compareCompleted, 1);
    assert.equal(partialReport.incomplete, true);
    assert.equal(partialReport.comparison?.comparedCases, 1);
    assert.equal(partialReport.attempts.length, 4);

    // Pricing array validation rejects unknown model or duplicate model entries
    await assertRejectsCode(
        runContentEvaluateCli({
            argv: [manifestPath, '--model', 'jev-1.14.0', '--compare-model', 'jev-1.16.0'],
            env: {
                ALLOW_PAID_CONTENT_EVALUATION: 'true',
                TYPESAFE_EVAL_KEY: API_KEY,
                JEV_EVAL_PRICING: JSON.stringify([
                    { model: 'jev-1.13.0', revision: 1, currency: 'USD', perMillion: '0.042', effectiveAt: '2026-01-01T00:00:00.000Z', note: 'wrong' },
                ]),
            },
            outputPath: null,
            log: () => { },
        }),
        'pricing_model_mismatch',
    );
    await assertRejectsCode(
        runContentEvaluateCli({
            argv: [manifestPath, '--model', 'jev-1.14.0', '--compare-model', 'jev-1.16.0'],
            env: {
                ALLOW_PAID_CONTENT_EVALUATION: 'true',
                TYPESAFE_EVAL_KEY: API_KEY,
                JEV_EVAL_PRICING: JSON.stringify([
                    { model: 'jev-1.14.0', revision: 1, currency: 'USD', perMillion: '0.042', effectiveAt: '2026-01-01T00:00:00.000Z', note: 'a' },
                    { model: 'jev-1.14.0', revision: 2, currency: 'USD', perMillion: '0.042', effectiveAt: '2026-01-01T00:00:00.000Z', note: 'b' },
                ]),
            },
            outputPath: null,
            log: () => { },
        }),
        'duplicate_pricing_model',
    );
});
