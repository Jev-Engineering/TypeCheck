import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { deflateSync } from 'node:zlib';
import type { Attempt } from '../shared/analytics.js';
import { AppError, type Mode } from '../shared/domain.js';
import {
    DEFAULT_JEV_MODEL,
    JEV_US_COST_MULTIPLIER,
} from '../shared/jev-models.js';
import {
    JEV_ENDPOINT,
    JEV_MAX_BATCH_REFERENCES,
    JEV_OPENROUTER_ENDPOINT,
    JEV_US_ENDPOINT,
    JevClient,
} from '../server/jev.js';
import { normalize } from '../server/images.js';
import {
    parseEvaluateCliArgs,
    runEvaluateCli,
    summarizeBatching,
    type EvaluateManifestCase,
} from '../server/evaluate-cli.js';
import { API_KEY, PNG, decodeJevRequest } from './helpers.js';

const execFileAsync = promisify(execFile);
const EVALUATE_CLI = fileURLToPath(new URL('../server/evaluate-cli.js', import.meta.url));

const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        table[i] = c >>> 0;
    }
    return table;
})();

function crc32(buf: Buffer): number {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
        crc = CRC_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function makeSolidPng(r: number, g: number, b: number): Buffer {
    const width = 4;
    const height = 4;
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // RGB
    const rowSize = 1 + width * 3;
    const raw = Buffer.alloc(height * rowSize);
    for (let y = 0; y < height; y++) {
        const offset = y * rowSize;
        raw[offset] = 0;
        for (let x = 0; x < width; x++) {
            raw[offset + 1 + x * 3] = r & 0xff;
            raw[offset + 2 + x * 3] = g & 0xff;
            raw[offset + 3 + x * 3] = b & 0xff;
        }
    }
    const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    return Buffer.concat([
        sig,
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', deflateSync(raw)),
        pngChunk('IEND', Buffer.alloc(0)),
    ]);
}

function sha256(buf: Buffer): string {
    return createHash('sha256').update(buf).digest('hex');
}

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

function modeFromInstructions(instructions: string): Mode {
    if (instructions.includes('The same source image and composition')) return 'exact';
    if (instructions.includes('small crops, added borders')) return 'transformed';
    if (instructions.includes('recognizably present inside the submitted image')) return 'partial';
    if (instructions.includes('depicts the same visual concept')) return 'semantic';
    throw new Error(`unrecognized_mode_instructions: ${instructions}`);
}

interface WireCallRecord {
    url: string;
    model: string;
    encoding: string | undefined;
    contentType: string;
    batched: boolean;
    questionCount: number;
    uniqueRefParts: number;
    verification: boolean;
    submittedSha256: string;
}

function createByteAttributedMockFetch(
    scoreFn: (args: {
        model: string;
        sampleSha256: string;
        refSha256: string;
        mode: Mode;
        verification: boolean;
    }) => number,
    options: {
        tokensPerImage?: number;
        tokensPerQuestion?: number;
        responseModel?: (reqModel: string) => string;
    } = {},
) {
    const tokensPerImage = options.tokensPerImage ?? 1000;
    const tokensPerQuestion = options.tokensPerQuestion ?? 50;
    const calls: WireCallRecord[] = [];

    const readAssetBytes = (
        decoded: Awaited<ReturnType<typeof decodeJevRequest>>,
        assetId: string,
    ): Buffer => {
        const asset = decoded.request.assets[assetId] as { part?: string; url?: string } | undefined;
        assert.ok(asset, `missing asset ${assetId}`);
        if (asset.part) {
            const part = decoded.parts.get(asset.part);
            assert.ok(part, `missing multipart part ${asset.part}`);
            return part.data;
        }
        if (asset.url) {
            const prefix = 'data:image/jpeg;base64,';
            assert.ok(asset.url.startsWith(prefix), `expected base64 data URI for ${assetId}`);
            return Buffer.from(asset.url.slice(prefix.length), 'base64');
        }
        throw new Error(`unreadable_asset:${assetId}`);
    };

    const mockFetch = (async (url, init) => {
        const decoded = await decodeJevRequest(init);
        const req = decoded.request;
        const reqModel = String(req.model);
        const submittedBytes = readAssetBytes(decoded, req.state.submitted);
        const submittedSha256 = sha256(submittedBytes);
        const questionEntries = Object.entries(req.questions as Record<string, { type: string; instructions: string }>);
        const isBatched = !Object.hasOwn(req.questions, 'match');
        const responseModel = options.responseModel ? options.responseModel(reqModel) : reqModel;

        if (!isBatched) {
            const refBytes = readAssetBytes(decoded, req.state.reference);
            const refSha256 = sha256(refBytes);
            const instructions = req.questions.match.instructions as string;
            const verification = instructions.startsWith('Recheck conservatively');
            const mode = modeFromInstructions(instructions);
            const probability = scoreFn({ model: reqModel, sampleSha256: submittedSha256, refSha256, mode, verification });
            calls.push({
                url: String(url),
                model: reqModel,
                encoding: readHeader(init?.headers, 'Content-Encoding'),
                contentType: decoded.contentType,
                batched: false,
                questionCount: 1,
                uniqueRefParts: 1,
                verification,
                submittedSha256,
            });
            return Response.json({
                model: responseModel,
                answers: { match: { type: 'noul', noul: probability } },
                usage: { input_tokens: 2 * tokensPerImage + tokensPerQuestion, output_tokens: 0 },
            });
        }

        const refs = req.state.references as Record<string, string>;
        const uniqueRefCount = Object.keys(refs).length;
        // Emit answers in reversed key order to prove attribution does not depend on JSON key order.
        const answerEntries: Array<[string, { type: 'noul'; noul: number }]> = [];
        let verification = false;
        for (const [qId, qSpec] of [...questionEntries].reverse()) {
            const instructions = qSpec.instructions;
            verification = instructions.startsWith('Recheck conservatively');
            const aliasMatch = /`references\.(ref_\d+)`/.exec(instructions);
            assert.ok(aliasMatch, `missing reference alias in ${qId}`);
            const refUuid = refs[aliasMatch[1]!]!;
            const refBytes = readAssetBytes(decoded, refUuid);
            const refSha256 = sha256(refBytes);
            const mode = modeFromInstructions(instructions);
            const probability = scoreFn({ model: reqModel, sampleSha256: submittedSha256, refSha256, mode, verification });
            answerEntries.push([qId, { type: 'noul', noul: probability }]);
        }

        calls.push({
            url: String(url),
            model: reqModel,
            encoding: readHeader(init?.headers, 'Content-Encoding'),
            contentType: decoded.contentType,
            batched: true,
            questionCount: questionEntries.length,
            uniqueRefParts: uniqueRefCount,
            verification,
            submittedSha256,
        });

        // Submitted image billed ONCE + each unique ref billed ONCE + per-question overhead
        const inputTokens = (1 + uniqueRefCount) * tokensPerImage + questionEntries.length * tokensPerQuestion;
        return Response.json({
            model: responseModel,
            answers: Object.fromEntries(answerEntries),
            usage: { input_tokens: inputTokens, output_tokens: 0 },
        });
    }) as typeof fetch;

    return { mockFetch, calls };
}

// --- 1. CLI argument parsing for --batch and --batch-size ---

test('parseEvaluateCliArgs supports --batch and --batch-size with strict zero-dep fail-closed validation', () => {
    const defaults = parseEvaluateCliArgs(['fixtures/manifest.json'], {});
    assert.equal(defaults.batch, false);
    assert.equal(defaults.batchSize, 1);

    const batchDefault = parseEvaluateCliArgs(['fixtures/manifest.json', '--batch'], {});
    assert.equal(batchDefault.batch, true);
    assert.equal(batchDefault.batchSize, JEV_MAX_BATCH_REFERENCES);
    assert.equal(batchDefault.batchSize, 16);

    // --batch-size implies --batch
    const implied = parseEvaluateCliArgs(['--batch-size', '8', 'manifest.json'], {});
    assert.equal(implied.batch, true);
    assert.equal(implied.batchSize, 8);

    // --batch --batch-size=4 combined with Wave 6a flags
    const combined = parseEvaluateCliArgs(
        ['--batch', '--batch-size=4', '--model', 'jev-1.14.0', '--compare-model', 'jev-1.16.0', '--region', 'us', '--no-zstd', '--', '-manifest.json'],
        {},
    );
    assert.equal(combined.manifestPath, '-manifest.json');
    assert.equal(combined.batch, true);
    assert.equal(combined.batchSize, 4);
    assert.equal(combined.model, 'jev-1.14.0');
    assert.equal(combined.compareModel, 'jev-1.16.0');
    assert.equal(combined.region, 'us');
    assert.equal(combined.compression, 'none');

    // Boundary values 1 and JEV_MAX_BATCH_REFERENCES
    assert.equal(parseEvaluateCliArgs(['m.json', '--batch-size', '1'], {}).batchSize, 1);
    assert.equal(parseEvaluateCliArgs(['m.json', '--batch', '--batch-size', String(JEV_MAX_BATCH_REFERENCES)], {}).batchSize, JEV_MAX_BATCH_REFERENCES);

    // Invalid values fail closed
    assertThrowsCode(() => parseEvaluateCliArgs(['m.json', '--batch-size', '0'], {}), 'invalid_batch_size');
    assertThrowsCode(() => parseEvaluateCliArgs(['m.json', '--batch-size=-1'], {}), 'invalid_batch_size');
    assertThrowsCode(() => parseEvaluateCliArgs(['m.json', '--batch-size', String(JEV_MAX_BATCH_REFERENCES + 1)], {}), 'invalid_batch_size');
    assertThrowsCode(() => parseEvaluateCliArgs(['m.json', '--batch-size=1.5'], {}), 'invalid_batch_size');
    assertThrowsCode(() => parseEvaluateCliArgs(['m.json', '--batch-size=abc'], {}), 'invalid_batch_size');
    assertThrowsCode(() => parseEvaluateCliArgs(['m.json', '--batch-size=01'], {}), 'invalid_batch_size');
    assertThrowsCode(() => parseEvaluateCliArgs(['m.json', '--batch-size=999999999999999999999'], {}), 'invalid_batch_size');
    assertThrowsCode(() => parseEvaluateCliArgs(['m.json', '--batch-size'], {}), 'missing_cli_flag_value');
    assertThrowsCode(() => parseEvaluateCliArgs(['m.json', '--batch-size='], {}), 'missing_cli_flag_value');
    assertThrowsCode(() => parseEvaluateCliArgs(['m.json', '--batch-size', '-2'], {}), 'missing_cli_flag_value');
    assertThrowsCode(() => parseEvaluateCliArgs(['m.json', '--batch', '--batch'], {}), 'duplicate_cli_flag');
    assertThrowsCode(() => parseEvaluateCliArgs(['m.json', '--batch-size', '4', '--batch-size', '8'], {}), 'duplicate_cli_flag');
    assertThrowsCode(() => parseEvaluateCliArgs(['m.json', '--batch=true'], {}), 'unknown_cli_flag');
});

// --- 2. Pure batching summary math ---

test('summarizeBatching computes exact call savings, averages, and zero-division safety', () => {
    const mkAttempt = (batchSize: number, inputTokens: number | null): Attempt => ({
        id: 'att-' + batchSize,
        correlationId: 'corr-1',
        guildId: 'cli-only',
        model: DEFAULT_JEV_MODEL,
        purpose: 'rule_test',
        mode: 'exact',
        analysisKind: 'reference',
        batchSize,
        questionCount: batchSize,
        verification: false,
        retry: 0,
        startedAt: '2026-12-17T00:00:00.000Z',
        completedAt: '2026-12-17T00:00:01.000Z',
        outcome: 'success',
        error: null,
        inputTokens,
        rate: null,
        costMicros: null,
    });

    // Empty attempts
    assert.deepEqual(summarizeBatching(true, 16, [], 0), {
        enabled: true,
        batchSize: 16,
        httpCalls: 0,
        sequentialEquivalentCalls: 0,
        callsSaved: 0,
        batchedAttempts: 0,
        totalInputTokens: 0,
        averageBatchSize: 0,
    });

    // Sequential mode ignores configured batchSize and reports 0 saved calls
    assert.deepEqual(summarizeBatching(false, 16, [mkAttempt(1, 500), mkAttempt(1, 600)]), {
        enabled: false,
        batchSize: 1,
        httpCalls: 2,
        sequentialEquivalentCalls: 2,
        callsSaved: 0,
        batchedAttempts: 0,
        totalInputTokens: 1100,
        averageBatchSize: 1,
    });

    // Batched mode with chunks [16, 16, 1] + pass-2 [2]
    assert.deepEqual(
        summarizeBatching(true, 16, [mkAttempt(16, 18000), mkAttempt(16, 18000), mkAttempt(1, 2050), mkAttempt(2, 3100)], 35),
        {
            enabled: true,
            batchSize: 16,
            httpCalls: 4,
            sequentialEquivalentCalls: 35,
            callsSaved: 31,
            batchedAttempts: 3,
            totalInputTokens: 41150,
            averageBatchSize: 8.75,
        },
    );

    // Retried batch does not inflate callsSaved above actual logical cases minus actual httpCalls
    assert.deepEqual(
        summarizeBatching(true, 4, [mkAttempt(4, null), mkAttempt(4, 5200)], 4),
        {
            enabled: true,
            batchSize: 4,
            httpCalls: 2,
            sequentialEquivalentCalls: 4,
            callsSaved: 2,
            batchedAttempts: 2,
            totalInputTokens: 5200,
            averageBatchSize: 4,
        },
    );
});

// --- 3. Batched vs Sequential accuracy parity, token savings, and zero attribution bugs ---

test('runEvaluateCli --batch matches sequential accuracy across interleaved samples/modes with lower tokens and zero double-counting', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'wave6b-eval-parity-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    // Write distinct PNGs so every sample & reference normalizes to a unique SHA-256
    const files: Record<string, Buffer> = {
        'sample-a.png': makeSolidPng(20, 40, 60),
        'sample-b.png': makeSolidPng(220, 30, 50),
        'ref-1.png': makeSolidPng(10, 200, 30),
        'ref-2.png': makeSolidPng(30, 10, 220),
        'ref-3.png': makeSolidPng(240, 220, 10),
        'ref-4.png': makeSolidPng(120, 240, 200),
        'ref-5.png': makeSolidPng(180, 90, 240),
    };
    const digests: Record<string, string> = {};
    for (const [name, raw] of Object.entries(files)) {
        await writeFile(join(dir, name), raw);
        digests[name] = (await normalize(raw)).sha256;
    }

    // Interleave sample-a (5 refs) and sample-b (3 refs) in manifest order
    const manifest: EvaluateManifestCase[] = [
        { id: 'a-ref1-exact', sample: 'sample-a.png', reference: 'ref-1.png', mode: 'exact', expected: true, threshold: 0.7 },
        { id: 'b-ref1-exact', sample: 'sample-b.png', reference: 'ref-1.png', mode: 'exact', expected: false, threshold: 0.7 },
        { id: 'a-ref2-transformed', sample: 'sample-a.png', reference: 'ref-2.png', mode: 'transformed', expected: false, threshold: 0.7 },
        { id: 'b-ref2-partial', sample: 'sample-b.png', reference: 'ref-2.png', mode: 'partial', expected: true, threshold: 0.8 },
        { id: 'a-ref3-partial', sample: 'sample-a.png', reference: 'ref-3.png', mode: 'partial', expected: true, threshold: 0.75 },
        { id: 'a-ref4-semantic', sample: 'sample-a.png', reference: 'ref-4.png', mode: 'semantic', expected: false, threshold: 0.85 },
        { id: 'b-ref3-semantic', sample: 'sample-b.png', reference: 'ref-3.png', mode: 'semantic', expected: false, threshold: 0.7 },
        { id: 'a-ref5-exact', sample: 'sample-a.png', reference: 'ref-5.png', mode: 'exact', expected: true, threshold: 0.6 },
    ];
    const manifestPath = join(dir, 'manifest.json');
    await writeFile(manifestPath, JSON.stringify(manifest));

    // Deterministic byte-keyed probability map (unique score per (sample, ref, mode))
    const scoreTable = new Map<string, number>([
        [`${digests['sample-a.png']}:${digests['ref-1.png']}:exact`, 0.94],
        [`${digests['sample-b.png']}:${digests['ref-1.png']}:exact`, 0.12],
        [`${digests['sample-a.png']}:${digests['ref-2.png']}:transformed`, 0.31],
        [`${digests['sample-b.png']}:${digests['ref-2.png']}:partial`, 0.88],
        [`${digests['sample-a.png']}:${digests['ref-3.png']}:partial`, 0.82],
        [`${digests['sample-a.png']}:${digests['ref-4.png']}:semantic`, 0.44],
        [`${digests['sample-b.png']}:${digests['ref-3.png']}:semantic`, 0.27],
        [`${digests['sample-a.png']}:${digests['ref-5.png']}:exact`, 0.73],
    ]);
    const scoreFn = ({ sampleSha256, refSha256, mode }: { sampleSha256: string; refSha256: string; mode: Mode }) => {
        const val = scoreTable.get(`${sampleSha256}:${refSha256}:${mode}`);
        assert.notEqual(val, undefined, `unexpected pair ${sampleSha256}:${refSha256}:${mode}`);
        return val!;
    };

    const pricing = JSON.stringify({
        model: DEFAULT_JEV_MODEL,
        revision: 1,
        currency: 'USD',
        perMillion: '1.000000',
        effectiveAt: '2026-01-01T00:00:00.000Z',
        note: 'Synthetic benchmark rate',
    });

    // 1. Sequential run (no --batch)
    const seqMock = createByteAttributedMockFetch(scoreFn);
    const seqLogs: string[] = [];
    const seqOut = join(dir, 'seq-out.json');
    const seqReport = await runEvaluateCli({
        argv: [manifestPath],
        env: { TYPESAFE_EVAL_KEY: API_KEY, JEV_EVAL_PRICING: pricing },
        jev: new JevClient(seqMock.mockFetch, async () => { }),
        outputPath: seqOut,
        log: line => seqLogs.push(line),
    });

    // 2. Batched run (--batch)
    const batchMock = createByteAttributedMockFetch(scoreFn);
    const batchLogs: string[] = [];
    const batchOut = join(dir, 'batch-out.json');
    const batchReport = await runEvaluateCli({
        argv: [manifestPath, '--batch'],
        env: { TYPESAFE_EVAL_KEY: API_KEY, JEV_EVAL_PRICING: pricing },
        jev: new JevClient(batchMock.mockFetch, async () => { }),
        outputPath: batchOut,
        log: line => batchLogs.push(line),
    });

    assert.equal(seqReport.failure, null);
    assert.equal(batchReport.failure, null);

    // Exact accuracy, summary, and per-case manifest-order attribution parity!
    assert.deepEqual(batchReport.summary, seqReport.summary);
    assert.equal(batchReport.results.length, 8);
    assert.deepEqual(
        batchReport.results.map(({ inputTokens: _t, ...rest }) => rest),
        seqReport.results.map(({ inputTokens: _t, ...rest }) => rest),
    );

    // Sequential: 8 HTTP calls (2050 tokens each = 16400 tokens)
    assert.equal(seqMock.calls.length, 8);
    assert.deepEqual(seqReport.batching, {
        enabled: false,
        batchSize: 1,
        httpCalls: 8,
        sequentialEquivalentCalls: 8,
        callsSaved: 0,
        batchedAttempts: 0,
        totalInputTokens: 16400,
        averageBatchSize: 1,
    });
    // Sequential stdout preserves legacy summary shape when neither --batch nor --compare-model is set
    assert.deepEqual(JSON.parse(seqLogs[0]!), seqReport.summary);

    // Batched: 2 HTTP calls (sample-a with 5 refs = 6250 tokens; sample-b with 3 refs = 4150 tokens -> 10400 tokens!)
    assert.equal(batchMock.calls.length, 2);
    assert.deepEqual(batchMock.calls.map(c => [c.batched, c.questionCount, c.uniqueRefParts]), [
        [true, 5, 5],
        [true, 3, 3],
    ]);
    assert.deepEqual(batchReport.batching, {
        enabled: true,
        batchSize: JEV_MAX_BATCH_REFERENCES,
        httpCalls: 2,
        sequentialEquivalentCalls: 8,
        callsSaved: 6,
        batchedAttempts: 2,
        totalInputTokens: 10400,
        averageBatchSize: 4,
    });
    assert.ok(batchReport.batching.totalInputTokens < seqReport.batching.totalInputTokens);

    // Attempt metadata & non-double-counted token/cost accounting
    assert.equal(batchReport.attempts, 2);
    assert.equal(batchReport.usageAttempts.length, 2);
    assert.deepEqual(
        batchReport.usageAttempts.map(a => ({
            analysisKind: a.analysisKind,
            batchSize: a.batchSize,
            questionCount: a.questionCount,
            inputTokens: a.inputTokens,
            costMicros: a.costMicros,
        })),
        [
            { analysisKind: 'reference', batchSize: 5, questionCount: 5, inputTokens: 6250, costMicros: '6250' },
            { analysisKind: 'reference', batchSize: 3, questionCount: 3, inputTokens: 4150, costMicros: '4150' },
        ],
    );
    // Per-case inputTokens in shared batches are 0 so summing results NEVER double-counts HTTP tokens
    assert.ok(batchReport.results.every(r => r.inputTokens === 0));

    // Disk evaluation-results.json and stdout both include structured batching summary
    const diskBatch = JSON.parse(await readFile(batchOut, 'utf8'));
    assert.deepEqual(diskBatch.batching, batchReport.batching);
    const stdoutBatch = JSON.parse(batchLogs[0]!);
    assert.deepEqual(stdoutBatch.summary, batchReport.summary);
    assert.deepEqual(stdoutBatch.batching, batchReport.batching);

    // Zero raw image filenames/bytes leaked in evaluation-results.json
    const serialized = await readFile(batchOut, 'utf8');
    assert.equal(serialized.includes('sample-a.png'), false);
    assert.equal(serialized.includes('ref-1.png'), false);
    assert.equal(serialized.includes('data:image/'), false);
});

// --- 4. 33-reference chunking with default batchSize=16, custom --batch-size, and --batch-size 1 ---

test('runEvaluateCli --batch chunks 33 references via chunkReferenceBatch according to --batch-size', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'wave6b-eval-33refs-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const samplePng = makeSolidPng(255, 255, 255);
    await writeFile(join(dir, 'sample.png'), samplePng);
    const sampleSha = (await normalize(samplePng)).sha256;

    const refShas = new Map<string, number>();
    const manifest: EvaluateManifestCase[] = [];
    for (let i = 0; i < 33; i++) {
        const refPng = makeSolidPng((i * 7 + 1) % 256, (i * 19 + 50) % 256, (i * 37 + 100) % 256);
        const filename = `ref-${i}.png`;
        await writeFile(join(dir, filename), refPng);
        refShas.set((await normalize(refPng)).sha256, i);
        manifest.push({
            id: `scam-${i}`,
            sample: 'sample.png',
            reference: filename,
            mode: 'exact',
            expected: i === 19,
            threshold: 0.9,
        });
    }
    assert.equal(refShas.size, 33);

    const manifestPath = join(dir, 'manifest.json');
    await writeFile(manifestPath, JSON.stringify(manifest));

    const scoreFn = ({ sampleSha256, refSha256 }: { sampleSha256: string; refSha256: string }) => {
        assert.equal(sampleSha256, sampleSha);
        const idx = refShas.get(refSha256);
        assert.notEqual(idx, undefined);
        return idx === 19 ? 0.96 : 0.04;
    };

    // 1. Default --batch (batchSize=16) -> chunks [16, 16, 1] => 2 compareBatch + 1 single compare
    const defaultMock = createByteAttributedMockFetch(scoreFn);
    const defaultReport = await runEvaluateCli({
        argv: [manifestPath, '--batch'],
        env: { TYPESAFE_EVAL_KEY: API_KEY },
        jev: new JevClient(defaultMock.mockFetch, async () => { }),
        outputPath: null,
        log: () => { },
    });
    assert.equal(defaultReport.failure, null);
    assert.deepEqual(defaultMock.calls.map(c => [c.batched, c.questionCount]), [
        [true, 16],
        [true, 16],
        [false, 1],
    ]);
    assert.equal(defaultReport.summary.exact.tp, 1);
    assert.equal(defaultReport.summary.exact.tn, 32);
    assert.equal(defaultReport.results[19]?.id, 'scam-19');
    assert.equal(defaultReport.results[19]?.predicted, true);
    assert.equal(defaultReport.results[19]?.probability, 0.96);
    assert.equal(defaultReport.results[32]?.probability, 0.04);
    assert.equal(defaultReport.results[32]?.inputTokens, 2050); // single-item tail call belongs solely to scam-32
    assert.equal(defaultReport.results[0]?.inputTokens, 0);
    assert.deepEqual(defaultReport.batching, {
        enabled: true,
        batchSize: 16,
        httpCalls: 3,
        sequentialEquivalentCalls: 33,
        callsSaved: 30,
        batchedAttempts: 2,
        totalInputTokens: 17800 + 17800 + 2050,
        averageBatchSize: 11,
    });

    // 2. --batch-size 5 (implies --batch) -> chunks [5, 5, 5, 5, 5, 5, 3] => 7 compareBatch calls
    const customMock = createByteAttributedMockFetch(scoreFn);
    const customReport = await runEvaluateCli({
        argv: [manifestPath, '--batch-size', '5'],
        env: { TYPESAFE_EVAL_KEY: API_KEY },
        jev: new JevClient(customMock.mockFetch, async () => { }),
        outputPath: null,
        log: () => { },
    });
    assert.equal(customReport.failure, null);
    assert.deepEqual(customMock.calls.map(c => c.questionCount), [5, 5, 5, 5, 5, 5, 3]);
    assert.equal(customReport.batching.batchSize, 5);
    assert.equal(customReport.batching.httpCalls, 7);
    assert.equal(customReport.batching.sequentialEquivalentCalls, 33);
    assert.equal(customReport.batching.callsSaved, 26);
    assert.equal(customReport.batching.batchedAttempts, 7);
    assert.equal(customReport.batching.averageBatchSize, 4.71);

    // 3. --batch-size 1 -> 33 single compare() calls
    const sizeOneMock = createByteAttributedMockFetch(scoreFn);
    const sizeOneReport = await runEvaluateCli({
        argv: [manifestPath, '--batch-size=1'],
        env: { TYPESAFE_EVAL_KEY: API_KEY },
        jev: new JevClient(sizeOneMock.mockFetch, async () => { }),
        outputPath: null,
        log: () => { },
    });
    assert.equal(sizeOneReport.failure, null);
    assert.equal(sizeOneMock.calls.length, 33);
    assert.ok(sizeOneMock.calls.every(c => !c.batched));
    assert.equal(sizeOneReport.batching.callsSaved, 0);
    assert.equal(sizeOneReport.batching.batchedAttempts, 0);
    assert.equal(sizeOneReport.batching.averageBatchSize, 1);
});

// --- 5. Selective secondVerification (batched when >= 2, single compare() when 1, skipped when 0) ---

test('runEvaluateCli --batch runs selective secondVerification: batched Pass 2 when >= 2 triggered, single compare() when 1 triggered', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'wave6b-eval-verify-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const images: Record<string, Buffer> = {
        's-multi.png': makeSolidPng(15, 25, 35),
        's-single.png': makeSolidPng(200, 150, 100),
        'r1.png': makeSolidPng(255, 0, 0),
        'r2.png': makeSolidPng(0, 255, 0),
        'r3.png': makeSolidPng(0, 0, 255),
        'r4.png': makeSolidPng(255, 255, 0),
        'r5.png': makeSolidPng(0, 255, 255),
    };
    const digests: Record<string, string> = {};
    for (const [name, buf] of Object.entries(images)) {
        await writeFile(join(dir, name), buf);
        digests[name] = (await normalize(buf)).sha256;
    }

    const manifest: EvaluateManifestCase[] = [
        // Sample 1 (s-multi): 5 cases; ONLY 2 trigger Pass 2 (r1 via action:'ban' >= 0.90, r2 via secondVerification:true >= 0.7)
        // r3 meets threshold 0.7 but secondVerification is false/unset -> NO Pass 2
        // r4 is below action:'timeout' floor (0.88 < 0.90) -> NO Pass 2
        // r5 is below threshold (0.20 < 0.7) with secondVerification:true -> NO Pass 2
        { id: 'multi-ban-disagrees', sample: 's-multi.png', reference: 'r1.png', mode: 'exact', expected: false, threshold: 0.5, action: 'ban' },
        { id: 'multi-sv-confirms', sample: 's-multi.png', reference: 'r2.png', mode: 'exact', expected: true, threshold: 0.7, secondVerification: true },
        { id: 'multi-no-sv', sample: 's-multi.png', reference: 'r3.png', mode: 'exact', expected: true, threshold: 0.7 },
        { id: 'multi-below-floor', sample: 's-multi.png', reference: 'r4.png', mode: 'exact', expected: false, threshold: 0.5, action: 'timeout', secondVerification: true },
        { id: 'multi-below-thresh', sample: 's-multi.png', reference: 'r5.png', mode: 'exact', expected: false, threshold: 0.7, secondVerification: true },
        // Sample 2 (s-single): 3 cases; ONLY 1 triggers Pass 2 -> MUST use single compare() for Pass 2!
        { id: 'single-sv-only', sample: 's-single.png', reference: 'r1.png', mode: 'exact', expected: true, threshold: 0.7, secondVerification: true },
        { id: 'single-low-1', sample: 's-single.png', reference: 'r2.png', mode: 'exact', expected: false, threshold: 0.7, secondVerification: true },
        { id: 'single-low-2', sample: 's-single.png', reference: 'r3.png', mode: 'exact', expected: false, threshold: 0.7 },
    ];
    const manifestPath = join(dir, 'manifest.json');
    await writeFile(manifestPath, JSON.stringify(manifest));

    const scoreFn = ({ sampleSha256, refSha256, verification }: { sampleSha256: string; refSha256: string; verification: boolean }) => {
        if (sampleSha256 === digests['s-multi.png']) {
            if (refSha256 === digests['r1.png']) return verification ? 0.12 : 0.995; // Pass 2 disagrees -> min(0.995, 0.12) = 0.12
            if (refSha256 === digests['r2.png']) return verification ? 0.91 : 0.95;  // Pass 2 confirms -> min(0.95, 0.91) = 0.91
            if (refSha256 === digests['r3.png']) return 0.92;
            if (refSha256 === digests['r4.png']) return 0.88; // below timeout floor 0.90
            if (refSha256 === digests['r5.png']) return 0.20;
        }
        if (sampleSha256 === digests['s-single.png']) {
            if (refSha256 === digests['r1.png']) return verification ? 0.86 : 0.93;
            if (refSha256 === digests['r2.png']) return 0.30;
            if (refSha256 === digests['r3.png']) return 0.10;
        }
        throw new Error('unexpected_pair');
    };

    const { mockFetch, calls } = createByteAttributedMockFetch(scoreFn);
    const report = await runEvaluateCli({
        argv: [manifestPath, '--batch'],
        env: { TYPESAFE_EVAL_KEY: API_KEY },
        jev: new JevClient(mockFetch, async () => { }),
        outputPath: null,
        log: () => { },
    });

    assert.equal(report.failure, null);
    // 4 HTTP calls total:
    // 1. s-multi Pass 1: batched (5)
    // 2. s-multi Pass 2: batched (2) — ONLY r1 & r2!
    // 3. s-single Pass 1: batched (3)
    // 4. s-single Pass 2: single compare() (1) — ONLY r1!
    assert.deepEqual(
        calls.map(c => ({ batched: c.batched, q: c.questionCount, verification: c.verification })),
        [
            { batched: true, q: 5, verification: false },
            { batched: true, q: 2, verification: true },
            { batched: true, q: 3, verification: false },
            { batched: false, q: 1, verification: true },
        ],
    );

    const byId = new Map(report.results.map(r => [r.id, r]));
    assert.equal(byId.get('multi-ban-disagrees')?.firstProbability, 0.995);
    assert.equal(byId.get('multi-ban-disagrees')?.secondProbability, 0.12);
    assert.equal(byId.get('multi-ban-disagrees')?.probability, 0.12);
    assert.equal(byId.get('multi-ban-disagrees')?.predicted, false);
    assert.equal(byId.get('multi-ban-disagrees')?.effectiveThreshold, 0.9);

    assert.equal(byId.get('multi-sv-confirms')?.firstProbability, 0.95);
    assert.equal(byId.get('multi-sv-confirms')?.secondProbability, 0.91);
    assert.equal(byId.get('multi-sv-confirms')?.probability, 0.91);
    assert.equal(byId.get('multi-sv-confirms')?.predicted, true);

    assert.equal(byId.get('multi-no-sv')?.secondProbability, null);
    assert.equal(byId.get('multi-no-sv')?.predicted, true);
    assert.equal(byId.get('multi-below-floor')?.secondProbability, null);
    assert.equal(byId.get('multi-below-floor')?.effectiveThreshold, 0.9);
    assert.equal(byId.get('multi-below-floor')?.predicted, false);
    assert.equal(byId.get('multi-below-thresh')?.secondProbability, null);

    assert.equal(byId.get('single-sv-only')?.firstProbability, 0.93);
    assert.equal(byId.get('single-sv-only')?.secondProbability, 0.86);
    assert.equal(byId.get('single-sv-only')?.probability, 0.86);
    assert.equal(byId.get('single-sv-only')?.predicted, true);
    // Dedicated single-case Pass 2 tokens attributed strictly to that case; shared Pass 1 tokens = 0
    assert.equal(byId.get('single-sv-only')?.inputTokens, 2050);

    // Sequential equivalent = 8 Pass 1 + 3 Pass 2 = 11 calls; actual = 4 HTTP calls -> 7 saved!
    assert.deepEqual(report.batching, {
        enabled: true,
        batchSize: 16,
        httpCalls: 4,
        sequentialEquivalentCalls: 11,
        callsSaved: 7,
        batchedAttempts: 3,
        totalInputTokens: 6250 + 3100 + 4150 + 2050,
        averageBatchSize: 2.75,
    });
    assert.equal(report.usageAttempts.filter(a => a.verification).length, 2);
});

// --- 6. Same reference under multiple modes + duplicate (sample, ref, mode) deduplication ---

test('runEvaluateCli --batch deduplicates identical reference bytes across modes and deduplicates identical (sample, ref, mode) cases cleanly', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'wave6b-eval-dedup-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const sampleBuf = makeSolidPng(11, 22, 33);
    const refBuf = makeSolidPng(211, 122, 44);
    await writeFile(join(dir, 'sample.png'), sampleBuf);
    await writeFile(join(dir, 'ref.png'), refBuf);

    // Three cases on same sample & same ref:
    // - exact-low-thresh (exact, threshold 0.5, secondVerification: true)
    // - exact-high-thresh (exact, threshold 0.9, secondVerification: true) -> SAME (ref, exact) as above!
    // - partial-mode (partial, threshold 0.6) -> SAME ref image bytes, DIFFERENT mode!
    const manifest: EvaluateManifestCase[] = [
        { id: 'exact-low-thresh', sample: 'sample.png', reference: 'ref.png', mode: 'exact', expected: true, threshold: 0.5, secondVerification: true },
        { id: 'exact-high-thresh', sample: 'sample.png', reference: 'ref.png', mode: 'exact', expected: false, threshold: 0.9, secondVerification: true },
        { id: 'partial-mode', sample: 'sample.png', reference: 'ref.png', mode: 'partial', expected: true, threshold: 0.6 },
    ];
    const manifestPath = join(dir, 'manifest.json');
    await writeFile(manifestPath, JSON.stringify(manifest));

    const { mockFetch, calls } = createByteAttributedMockFetch(({ mode, verification }) => {
        if (mode === 'exact') return verification ? 0.72 : 0.75; // >= 0.5 (Pass 2 for low-thresh ONLY), < 0.9 (NO Pass 2 for high-thresh!)
        return 0.85;
    });

    const report = await runEvaluateCli({
        argv: [manifestPath, '--batch'],
        env: { TYPESAFE_EVAL_KEY: API_KEY },
        jev: new JevClient(mockFetch, async () => { }),
        outputPath: null,
        log: () => { },
    });

    assert.equal(report.failure, null);
    // Pass 1: 1 batched call with 2 questions (exact + partial), ONLY 1 unique ref part uploaded!
    // Pass 2: 1 single compare() call for exact (covering ONLY exact-low-thresh!)
    assert.deepEqual(
        calls.map(c => ({ batched: c.batched, q: c.questionCount, uniqueRefParts: c.uniqueRefParts, verification: c.verification })),
        [
            { batched: true, q: 2, uniqueRefParts: 1, verification: false },
            { batched: false, q: 1, uniqueRefParts: 1, verification: true },
        ],
    );

    // exact-low-thresh got Pass 2 (0.72); exact-high-thresh did NOT meet 0.9 so secondProbability MUST be null!
    assert.equal(report.results[0]?.id, 'exact-low-thresh');
    assert.equal(report.results[0]?.firstProbability, 0.75);
    assert.equal(report.results[0]?.secondProbability, 0.72);
    assert.equal(report.results[0]?.probability, 0.72);
    assert.equal(report.results[0]?.predicted, true);

    assert.equal(report.results[1]?.id, 'exact-high-thresh');
    assert.equal(report.results[1]?.firstProbability, 0.75);
    assert.equal(report.results[1]?.secondProbability, null);
    assert.equal(report.results[1]?.probability, 0.75);
    assert.equal(report.results[1]?.predicted, false);

    assert.equal(report.results[2]?.id, 'partial-mode');
    assert.equal(report.results[2]?.probability, 0.85);
    assert.equal(report.results[2]?.predicted, true);

    // Sequential equivalent: 3 Pass 1 + 1 Pass 2 = 4 calls; actual = 2 HTTP calls -> 2 saved!
    assert.equal(report.batching.httpCalls, 2);
    assert.equal(report.batching.sequentialEquivalentCalls, 4);
    assert.equal(report.batching.callsSaved, 2);
    assert.equal(report.batching.batchedAttempts, 1);
    assert.equal(report.batching.averageBatchSize, 1.5);
});

// --- 7. Integration with --compare-model, --region us, --gateway openrouter, and --no-zstd ---

test('runEvaluateCli --batch integrates seamlessly with --compare-model, --region us, --gateway openrouter, and --no-zstd', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'wave6b-eval-routing-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const samplePng = makeSolidPng(50, 60, 70);
    const r1 = makeSolidPng(250, 10, 10);
    const r2 = makeSolidPng(10, 250, 10);
    const r3 = makeSolidPng(10, 10, 250);
    await writeFile(join(dir, 'sample.png'), samplePng);
    await writeFile(join(dir, 'r1.png'), r1);
    await writeFile(join(dir, 'r2.png'), r2);
    await writeFile(join(dir, 'r3.png'), r3);
    const r1Sha = (await normalize(r1)).sha256;
    const r2Sha = (await normalize(r2)).sha256;

    const manifestPath = join(dir, 'manifest.json');
    await writeFile(manifestPath, JSON.stringify([
        { id: 'c1', sample: 'sample.png', reference: 'r1.png', mode: 'exact', expected: true, threshold: 0.7, secondVerification: true },
        { id: 'c2', sample: 'sample.png', reference: 'r2.png', mode: 'transformed', expected: true, threshold: 0.7, secondVerification: true },
        { id: 'c3', sample: 'sample.png', reference: 'r3.png', mode: 'partial', expected: false, threshold: 0.7 },
    ]));

    // 1. --batch --model jev-1.14.0 --compare-model jev-1.16.0 --region us (with zstd + dual pricing)
    const usMock = createByteAttributedMockFetch(({ model, refSha256, verification }) => {
        if (model === 'jev-1.14.0') {
            // Baseline misses c1 (0.55) and c2 (0.60) -> 0 Pass 2 calls (1 HTTP call total)
            if (refSha256 === r1Sha) return 0.55;
            if (refSha256 === r2Sha) return 0.60;
            return 0.10;
        }
        // Candidate (jev-1.16.0) hits both c1 & c2 -> triggers batched Pass 2 of size 2! (2 HTTP calls total)
        if (refSha256 === r1Sha) return verification ? 0.90 : 0.92;
        if (refSha256 === r2Sha) return verification ? 0.84 : 0.88;
        return 0.08;
    });

    const pricing = [
        { model: 'jev-1.14.0', revision: 1, currency: 'USD', perMillion: '2.000000', effectiveAt: '2026-01-01T00:00:00.000Z', note: 'base' },
        { model: 'jev-1.16.0', revision: 1, currency: 'USD', perMillion: '1.000000', effectiveAt: '2026-01-01T00:00:00.000Z', note: 'lts' },
    ];
    const usLogs: string[] = [];
    const usReport = await runEvaluateCli({
        argv: [manifestPath, '--batch', '--model', 'jev-1.14.0', '--compare-model', 'jev-1.16.0', '--region', 'us'],
        env: { TYPESAFE_EVAL_KEY: API_KEY, JEV_EVAL_PRICING: JSON.stringify(pricing) },
        jev: new JevClient(usMock.mockFetch, async () => { }),
        outputPath: null,
        log: line => usLogs.push(line),
    });

    assert.equal(usReport.failure, null);
    assert.equal(usReport.region, 'us');
    assert.equal(usReport.endpoint, JEV_US_ENDPOINT);
    assert.equal(usReport.compression, 'zstd');
    assert.equal(usReport.costMultiplier, JEV_US_COST_MULTIPLIER);
    assert.equal(usMock.calls.length, 3);
    assert.ok(usMock.calls.every(c => c.url === JEV_US_ENDPOINT && c.encoding === 'zstd'));
    assert.deepEqual(usMock.calls.map(c => [c.model, c.questionCount, c.verification]), [
        ['jev-1.14.0', 3, false],
        ['jev-1.16.0', 3, false],
        ['jev-1.16.0', 2, true],
    ]);

    // Shared correlationId across baseline & candidate for the same sample group
    assert.equal(new Set(usReport.usageAttempts.map(a => a.correlationId)).size, 1);
    assert.ok(usReport.usageAttempts.every(a => a.purpose === 'model_migration_test' && a.analysisKind === 'reference' && a.jevRegion === 'us'));

    // Exact comparison & non-double-counted token/cost math:
    // Baseline: 1 call (3 refs) = 4150 tokens -> 4150 * 2 = 8300 micros
    // Candidate: 1 call (3 refs) = 4150 + 1 call (2 refs) = 3100 -> 7250 tokens -> 7250 * 1 = 7250 micros
    assert.ok(usReport.comparison);
    assert.equal(usReport.comparison.comparedCases, 3);
    assert.equal(usReport.comparison.flippedCount, 2);
    assert.equal(usReport.comparison.improvedCount, 2);
    assert.equal(usReport.comparison.regressedCount, 0);
    assert.equal(usReport.comparison.baseline.totalInputTokens, 4150);
    assert.equal(usReport.comparison.candidate.totalInputTokens, 7250);
    assert.equal(usReport.comparison.tokenDelta, 3100);
    assert.equal(usReport.comparison.baseline.estimatedCostMicros, '8300');
    assert.equal(usReport.comparison.candidate.estimatedCostMicros, '7250');
    assert.equal(usReport.comparison.costDeltaMicros, '-1050');
    assert.equal(usReport.comparison.costComplete, true);

    // Combined batching summary across both models: 3 HTTP calls vs (3 + 3 + 2 = 8) sequential-equivalent -> 5 calls saved!
    assert.deepEqual(usReport.batching, {
        enabled: true,
        batchSize: 16,
        httpCalls: 3,
        sequentialEquivalentCalls: 8,
        callsSaved: 5,
        batchedAttempts: 3,
        totalInputTokens: 11400,
        averageBatchSize: 2.67,
    });
    const parsedUsLog = JSON.parse(usLogs[0]!);
    assert.ok(parsedUsLog.summary);
    assert.ok(parsedUsLog.comparison);
    assert.deepEqual(parsedUsLog.batching, usReport.batching);

    // 2. --batch --gateway openrouter --no-zstd
    const orMock = createByteAttributedMockFetch(
        ({ refSha256 }) => (refSha256 === r1Sha ? 0.91 : 0.15),
        { responseModel: () => 'typesafe/jev-1.16' },
    );
    const orReport = await runEvaluateCli({
        argv: [manifestPath, '--batch', '--gateway', 'openrouter', '--no-zstd'],
        env: { TYPESAFE_EVAL_KEY: API_KEY },
        jev: new JevClient(orMock.mockFetch, async () => { }),
        outputPath: null,
        log: () => { },
    });
    assert.equal(orReport.failure, null);
    assert.equal(orReport.gateway, 'openrouter');
    assert.equal(orReport.endpoint, JEV_OPENROUTER_ENDPOINT);
    assert.equal(orReport.compression, 'none');
    assert.equal(orMock.calls.length, 2); // Pass 1 (3 refs batched) + Pass 2 (1 ref single compare)
    assert.ok(orMock.calls.every(c => c.url === JEV_OPENROUTER_ENDPOINT && c.encoding === undefined && c.contentType === 'application/json' && c.model === 'typesafe/jev-1.16'));
    assert.ok(orReport.results.every(r => r.model === 'jev-1.16.0'));
    assert.equal(orReport.batching.callsSaved, 2); // 4 seq equiv - 2 http calls
});

// --- 8. Security bounds, fail-closed batch errors, retry accounting, and guarded subprocess CLI ---

test('runEvaluateCli --batch enforces path containment, maximum_500_cases, fail-closed batch errors, retry accounting, and guarded subprocess execution', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'wave6b-eval-hardening-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, 'outside.png'), PNG);
    const work = join(dir, 'work');
    await mkdir(work);
    const s1 = makeSolidPng(10, 20, 30);
    const s2 = makeSolidPng(40, 50, 60);
    const r1 = makeSolidPng(200, 10, 10);
    const r2 = makeSolidPng(10, 200, 10);
    await writeFile(join(work, 's1.png'), s1);
    await writeFile(join(work, 's2.png'), s2);
    await writeFile(join(work, 'r1.png'), r1);
    await writeFile(join(work, 'r2.png'), r2);

    // 1. Path traversal rejected before ANY network calls in --batch mode
    const escapeManifest = join(work, 'escape.json');
    await writeFile(escapeManifest, JSON.stringify([
        { id: 'ok', sample: 's1.png', reference: 'r1.png', mode: 'exact', expected: true, threshold: 0.7 },
        { id: 'escape', sample: 's1.png', reference: '../outside.png', mode: 'exact', expected: true, threshold: 0.7 },
    ]));
    const escapeReport = await runEvaluateCli({
        argv: [escapeManifest, '--batch'],
        env: { TYPESAFE_EVAL_KEY: API_KEY },
        jev: new JevClient((async () => assert.fail('must not fetch on traversal')) as unknown as typeof fetch, async () => { }),
        outputPath: null,
        log: () => { },
    });
    assert.equal(escapeReport.failure, 'case_path_escapes_manifest_root');
    assert.equal(escapeReport.attempts, 0);
    assert.equal(escapeReport.batching.httpCalls, 0);

    // 2. maximum_500_cases enforced in --batch mode
    const bigManifest = join(work, 'too-many.json');
    await writeFile(bigManifest, JSON.stringify(Array.from({ length: 501 }, (_, i) => ({
        id: `c-${i}`,
        sample: 's1.png',
        reference: 'r1.png',
        mode: 'exact',
        expected: true,
    }))));
    await assertRejectsCode(
        runEvaluateCli({
            argv: [bigManifest, '--batch'],
            env: { TYPESAFE_EVAL_KEY: API_KEY },
            outputPath: null,
            log: () => { },
        }),
        'maximum_500_cases',
    );

    // 3. Partial batch response failure (group 1 succeeds, group 2 returns malformed answer) preserves group 1 & records failed tokens without inflating callsSaved
    const twoGroupManifest = join(work, 'two-groups.json');
    await writeFile(twoGroupManifest, JSON.stringify([
        { id: 'g1-1', sample: 's1.png', reference: 'r1.png', mode: 'exact', expected: true, threshold: 0.7 },
        { id: 'g1-2', sample: 's1.png', reference: 'r2.png', mode: 'exact', expected: false, threshold: 0.7 },
        { id: 'g2-1', sample: 's2.png', reference: 'r1.png', mode: 'exact', expected: true, threshold: 0.7 },
        { id: 'g2-2', sample: 's2.png', reference: 'r2.png', mode: 'exact', expected: false, threshold: 0.7 },
    ]));
    let callIdx = 0;
    const partialFailReport = await runEvaluateCli({
        argv: [twoGroupManifest, '--batch'],
        env: { TYPESAFE_EVAL_KEY: API_KEY },
        jev: new JevClient((async (_url, init) => {
            callIdx++;
            const decoded = await decodeJevRequest(init);
            if (callIdx === 1) {
                return Response.json({
                    model: decoded.request.model,
                    answers: { q_0: { type: 'noul', noul: 0.9 }, q_1: { type: 'noul', noul: 0.1 } },
                    usage: { input_tokens: 3000, output_tokens: 0 },
                });
            }
            // Group 2 missing q_1 -> fail closed!
            return Response.json({
                model: decoded.request.model,
                answers: { q_0: { type: 'noul', noul: 0.9 } },
                usage: { input_tokens: 2500, output_tokens: 0 },
            });
        }) as typeof fetch, async () => { }),
        outputPath: null,
        log: () => { },
    });
    assert.equal(partialFailReport.failure, 'jev_response_schema_invalid');
    assert.deepEqual(partialFailReport.results.map(r => r.id), ['g1-1', 'g1-2']);
    assert.equal(partialFailReport.usageAttempts.length, 2);
    assert.deepEqual(partialFailReport.usageAttempts.map(a => [a.outcome, a.inputTokens, a.batchSize]), [
        ['success', 3000, 2],
        ['failure', 2500, 2],
    ]);
    // Group 1 saved 1 call (2 seq equiv vs 1 http); failed Group 2 adds 1 seq equiv vs 1 http (0 saved) -> callsSaved = 1
    assert.equal(partialFailReport.batching.httpCalls, 2);
    assert.equal(partialFailReport.batching.sequentialEquivalentCalls, 3);
    assert.equal(partialFailReport.batching.callsSaved, 1);
    assert.equal(partialFailReport.batching.totalInputTokens, 5500);

    // 4. Retry recovery (529 -> 200) records both attempts accurately without inflating callsSaved
    const singleGroupManifest = join(work, 'retry-group.json');
    await writeFile(singleGroupManifest, JSON.stringify([
        { id: 'rt-1', sample: 's1.png', reference: 'r1.png', mode: 'exact', expected: true, threshold: 0.7 },
        { id: 'rt-2', sample: 's1.png', reference: 'r2.png', mode: 'exact', expected: false, threshold: 0.7 },
        { id: 'rt-3', sample: 's1.png', reference: 'r1.png', mode: 'partial', expected: true, threshold: 0.7 },
    ]));
    let retryCalls = 0;
    const retryReport = await runEvaluateCli({
        argv: [singleGroupManifest, '--batch'],
        env: { TYPESAFE_EVAL_KEY: API_KEY },
        jev: new JevClient((async (_url, init) => {
            retryCalls++;
            if (retryCalls === 1) return Response.json({ retry_after: 0 }, { status: 529 });
            const decoded = await decodeJevRequest(init);
            return Response.json({
                model: decoded.request.model,
                answers: {
                    q_0: { type: 'noul', noul: 0.9 },
                    q_1: { type: 'noul', noul: 0.1 },
                    q_2: { type: 'noul', noul: 0.85 },
                },
                usage: { input_tokens: 3150, output_tokens: 0 },
            });
        }) as typeof fetch, async () => { }),
        outputPath: null,
        log: () => { },
    });
    assert.equal(retryReport.failure, null);
    assert.equal(retryReport.attempts, 2);
    assert.equal(retryReport.batching.httpCalls, 2);
    assert.equal(retryReport.batching.sequentialEquivalentCalls, 3);
    assert.equal(retryReport.batching.callsSaved, 1); // 3 logical cases - 2 actual HTTP calls = 1
    assert.equal(retryReport.batching.totalInputTokens, 3150);

    // 5. Subprocess entrypoint guard executes --batch --batch-size 2 --no-zstd end-to-end
    const subMockPath = join(work, 'sub-mock.mjs');
    await writeFile(subMockPath, `
        globalThis.fetch = async (url, init) => {
            if (String(url) !== ${JSON.stringify(JEV_ENDPOINT)}) throw new Error('unexpected_url');
            const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
            if (headers['content-encoding']) throw new Error('unexpected_compression');
            const raw = Buffer.from(init.body);
            const m = /boundary=([^;\\s"]+)/i.exec(headers['content-type'] ?? '');
            const delim = Buffer.from('--' + m[1], 'ascii');
            let p = raw.indexOf(delim);
            let req = null;
            while (p !== -1) {
                p += delim.length + 2;
                const he = raw.indexOf('\\r\\n\\r\\n', p);
                if (he === -1) break;
                const next = raw.indexOf(delim, he + 4);
                if (/name="request"/.test(raw.subarray(p, he).toString('utf8'))) {
                    req = JSON.parse(raw.subarray(he + 4, next - 2).toString('utf8'));
                    break;
                }
                p = next;
            }
            const answers = Object.fromEntries(
                Object.keys(req.questions).map((k, idx) => [k, { type: 'noul', noul: idx === 0 ? 0.91 : 0.12 }]),
            );
            return Response.json({ model: req.model, answers, usage: { input_tokens: 1000 } });
        };
    `);
    const { stdout } = await execFileAsync(
        process.execPath,
        ['--import', pathToFileURL(subMockPath).href, EVALUATE_CLI, singleGroupManifest, '--batch', '--batch-size', '2', '--no-zstd'],
        { cwd: work, env: { ...process.env, TYPESAFE_EVAL_KEY: API_KEY } },
    );
    const subStdout = JSON.parse(stdout);
    const subDisk = JSON.parse(await readFile(join(work, 'evaluation-results.json'), 'utf8'));
    assert.equal(subDisk.failure, null);
    assert.equal(subDisk.batching.enabled, true);
    assert.equal(subDisk.batching.batchSize, 2);
    assert.equal(subDisk.batching.httpCalls, 2); // chunk [2] + chunk [1]
    assert.equal(subDisk.batching.sequentialEquivalentCalls, 3);
    assert.equal(subDisk.batching.callsSaved, 1);
    assert.equal(subDisk.batching.batchedAttempts, 1);
    assert.deepEqual(subStdout.batching, subDisk.batching);
    // 6. Single-case-per-sample manifest under --batch (like fixtures/manifest.json) uses single compare() with 0 callsSaved and exact parity
    const uniqueSamplesManifest = join(work, 'unique-samples.json');
    await writeFile(uniqueSamplesManifest, JSON.stringify([
        { id: 'u1', sample: 's1.png', reference: 'r1.png', mode: 'exact', expected: true, threshold: 0.7 },
        { id: 'u2', sample: 's2.png', reference: 'r1.png', mode: 'transformed', expected: false, threshold: 0.7 },
    ]));
    const uniqueMock = createByteAttributedMockFetch(({ mode }) => (mode === 'exact' ? 0.92 : 0.14));
    const uniqueReport = await runEvaluateCli({
        argv: [uniqueSamplesManifest, '--batch'],
        env: { TYPESAFE_EVAL_KEY: API_KEY },
        jev: new JevClient(uniqueMock.mockFetch, async () => { }),
        outputPath: null,
        log: () => { },
    });
    assert.equal(uniqueReport.failure, null);
    assert.equal(uniqueMock.calls.length, 2);
    assert.ok(uniqueMock.calls.every(c => !c.batched));
    assert.deepEqual(uniqueReport.batching, {
        enabled: true,
        batchSize: JEV_MAX_BATCH_REFERENCES,
        httpCalls: 2,
        sequentialEquivalentCalls: 2,
        callsSaved: 0,
        batchedAttempts: 0,
        totalInputTokens: 4100,
        averageBatchSize: 1,
    });
});
