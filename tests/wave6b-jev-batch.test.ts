import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { AppError, type Mode } from '../shared/domain.js';
import { MemoryDurable } from '../server/durable.js';
import { Throttle, Deferred } from '../server/throttle.js';
import {
    JEV_ENDPOINT,
    JEV_US_ENDPOINT,
    JEV_OPENROUTER_ENDPOINT,
    JEV_MAX_REQUEST_BYTES,
    JEV_MAX_RESPONSE_BYTES,
    JEV_MAX_BATCH_REFERENCES,
    JEV_BATCH_PAYLOAD_HEADROOM_BYTES,
    JevClient,
    chunkReferenceBatch,
    makeBatchedComparison,
    parseBatchedComparison,
    makeComparison,
    parseJev,
    formDataToParts,
    encodeMultipart,
    toOpenRouterPayload,
    jevThrottleScope,
    type BatchedReferenceItem,
    type BatchExecuteOptions,
    type CompareOptions,
} from '../server/jev.js';
import { API_KEY, PNG, decodeJevRequest } from './helpers.js';

function readHeader(headers: HeadersInit | undefined, key: string): string | undefined {
    if (!headers) return undefined;
    const lower = key.toLowerCase();
    if (headers instanceof Headers) return headers.get(key) ?? undefined;
    if (Array.isArray(headers)) {
        for (const [k, v] of headers) if (k.toLowerCase() === lower) return v;
        return undefined;
    }
    for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === lower) return String(v);
    return undefined;
}

function makeUniqueImage(tag: number, size = 128): Buffer {
    const buf = Buffer.alloc(size, (tag * 37 + 13) & 0xff);
    buf.writeUInt32BE(tag >>> 0, 0);
    return buf;
}

const baseBatchOptions = (overrides: Partial<BatchExecuteOptions> = {}): BatchExecuteOptions => ({
    key: API_KEY,
    model: 'jev-1.16.0',
    onAttempt: async () => { },
    ...overrides,
});

test('Wave 6b batch exports constants and keeps Wave 6a single-comparison APIs backward-compatible', () => {
    assert.equal(JEV_MAX_BATCH_REFERENCES, 16);
    assert.equal(JEV_BATCH_PAYLOAD_HEADROOM_BYTES, 256 * 1024);
    assert.ok(JEV_BATCH_PAYLOAD_HEADROOM_BYTES > 0 && JEV_BATCH_PAYLOAD_HEADROOM_BYTES < JEV_MAX_REQUEST_BYTES);

    const single = makeComparison(PNG, PNG, 'jev-1.16.0', 'exact');
    assert.equal(single.request.model, 'jev-1.16.0');
    assert.ok(single.body instanceof FormData);
    const parsed = parseJev({
        model: 'jev-1.16.0',
        answers: { match: { type: 'noul', noul: 0.92 } },
        usage: { input_tokens: 120, output_tokens: 0 },
    }, 'jev-1.16.0');
    assert.deepEqual(parsed, { probability: 0.92, model: 'jev-1.16.0', inputTokens: 120 });
});

test('chunkReferenceBatch splits 33 references into bounded chunks, supports both option and positional forms, and handles empty lists', () => {
    const submitted = makeUniqueImage(999, 256);
    assert.deepEqual(chunkReferenceBatch(submitted, []), []);

    const items: BatchedReferenceItem[] = Array.from({ length: 33 }, (_, i) => ({
        key: `ref-${i}:exact`,
        bytes: makeUniqueImage(i + 1, 256),
        mode: 'exact',
    }));

    const chunks = chunkReferenceBatch(submitted, items);
    assert.deepEqual(chunks.map(c => c.length), [16, 16, 1]);
    assert.deepEqual(chunks.flat().map(i => i.key), items.map(i => i.key));

    // Positional and options object overloads return identical chunks
    const byOptions = chunkReferenceBatch(submitted, items, { maxItems: 10, maxRequestBytes: 2 * 1024 * 1024, gateway: 'typesafe' });
    const byPositional = chunkReferenceBatch(submitted, items, 10, 2 * 1024 * 1024, 'typesafe');
    assert.deepEqual(byOptions.map(c => c.map(i => i.key)), byPositional.map(c => c.map(i => i.key)));
    assert.deepEqual(byOptions.map(c => c.length), [10, 10, 10, 3]);
});

test('chunkReferenceBatch deduplicates identical reference buffers by SHA-256 and contentHash and respects gateway overhead', async () => {
    const submitted10MiB = Buffer.alloc(10 * 1024 * 1024, 0x11);
    const ref15MiB = Buffer.alloc(15 * 1024 * 1024, 0x22);
    const ref15MiBCopy = Buffer.from(ref15MiB);
    const refHash = createHash('sha256').update(ref15MiB).digest('hex');

    // Same 15 MiB reference under exact + partial (distinct Buffer instances, no contentHash) fits in ONE 32 MiB chunk!
    const dedupShaChunks = chunkReferenceBatch(submitted10MiB, [
        { key: 'r1:exact', bytes: ref15MiB, mode: 'exact' },
        { key: 'r1:partial', bytes: ref15MiBCopy, mode: 'partial' },
    ]);
    assert.equal(dedupShaChunks.length, 1);
    assert.equal(dedupShaChunks[0]!.length, 2);

    // Deduplication also works with contentHash supplied on both or mixed with SHA-256 fallback
    const dedupHashChunks = chunkReferenceBatch(submitted10MiB, [
        { key: 'r1:exact', bytes: ref15MiB, mode: 'exact', contentHash: refHash },
        { key: 'r1:partial', bytes: ref15MiBCopy, mode: 'partial' },
        { key: 'r1:transformed', bytes: ref15MiB, mode: 'transformed', contentHash: refHash },
    ]);
    assert.equal(dedupHashChunks.length, 1);
    assert.equal(dedupHashChunks[0]!.length, 3);

    // Same 10 MiB submitted + 15 MiB reference exceeds OpenRouter's 32 MiB cap after ~33% base64 expansion (~33.3 MiB) -> fails closed 413
    assert.throws(
        () => chunkReferenceBatch(submitted10MiB, [
            { key: 'r1:exact', bytes: ref15MiB, mode: 'exact' },
        ], { gateway: 'openrouter' }),
        (e: unknown) => e instanceof AppError && e.code === 'jev_payload_too_large' && e.status === 413,
    );

    // 2 MiB submitted + five 6 MiB unique references:
    // - TypeSafe direct: 2 + 4*6 = 26 MiB <= 31.75 MiB, 5th pushes to 32 MiB+ -> [4, 1]
    // - OpenRouter base64: 2.67 + 3*8 = 26.67 MiB <= 31.75 MiB, 4th pushes to 34.67 MiB -> [3, 2]
    const submitted2MiB = Buffer.alloc(2 * 1024 * 1024, 0x05);
    const five6MiB: BatchedReferenceItem[] = Array.from({ length: 5 }, (_, i) => {
        const b = Buffer.alloc(6 * 1024 * 1024, (i + 1) * 17);
        b.writeUInt32BE(i + 100, 0);
        return { key: `big-${i}`, bytes: b, mode: 'exact' };
    });
    const tsChunks = chunkReferenceBatch(submitted2MiB, five6MiB, { gateway: 'typesafe' });
    const orChunks = chunkReferenceBatch(submitted2MiB, five6MiB, { gateway: 'openrouter' });
    assert.deepEqual(tsChunks.map(c => c.length), [4, 1]);
    assert.deepEqual(orChunks.map(c => c.length), [3, 2]);

    // Verify wire-size guarantee: for tight custom maxRequestBytes, every produced chunk's ACTUAL encoded size <= maxRequestBytes
    const smallSubmitted = makeUniqueImage(500, 512);
    const mixedItems: BatchedReferenceItem[] = [
        { key: 'a:exact', bytes: makeUniqueImage(1, 700), mode: 'exact' },
        { key: 'a:partial', bytes: makeUniqueImage(1, 700), mode: 'partial' },
        { key: 'b:transformed', bytes: makeUniqueImage(2, 700), mode: 'transformed' },
        { key: 'c:semantic', bytes: makeUniqueImage(3, 700), mode: 'semantic' },
        { key: 'd:exact', bytes: makeUniqueImage(4, 700), mode: 'exact' },
    ];
    for (const gw of ['typesafe', 'openrouter'] as const) {
        const tightBudget = 4500;
        const tightChunks = chunkReferenceBatch(smallSubmitted, mixedItems, { maxItems: 16, maxRequestBytes: tightBudget, gateway: gw });
        assert.ok(tightChunks.length >= 2, `expected chunking under tight ${gw} budget`);
        for (const chunk of tightChunks) {
            const built = makeBatchedComparison(smallSubmitted, chunk, 'jev-1.16.0', true);
            const parts = await formDataToParts(built.body);
            if (gw === 'typesafe') {
                const encoded = encodeMultipart(parts);
                assert.ok(encoded.body.byteLength <= tightBudget, `multipart ${encoded.body.byteLength} > ${tightBudget}`);
            } else {
                const orPayload = toOpenRouterPayload(built.request, parts, 'jev-1.16.0');
                const jsonLen = Buffer.byteLength(JSON.stringify(orPayload), 'utf8');
                assert.ok(jsonLen <= tightBudget, `openrouter JSON ${jsonLen} > ${tightBudget}`);
            }
        }
    }

    // When a duplicate reference is pushed into a fresh chunk by maxItems, its bytes are re-budgeted accurately in the new chunk
    const repeatedRef = makeUniqueImage(77, 1500);
    const maxItemsFlush = chunkReferenceBatch(smallSubmitted, [
        { key: 'r:1', bytes: repeatedRef, mode: 'exact' },
        { key: 'r:2', bytes: repeatedRef, mode: 'partial' },
        { key: 'r:3', bytes: repeatedRef, mode: 'transformed' },
    ], { maxItems: 2, maxRequestBytes: 6000, gateway: 'typesafe' });
    assert.deepEqual(maxItemsFlush.map(c => c.length), [2, 1]);
});

test('chunkReferenceBatch fails closed on oversized single items, duplicate keys, conflicting contentHash, and invalid inputs', () => {
    const small = makeUniqueImage(1, 64);

    // Oversized submitted + single reference -> 413
    const big17MiB = Buffer.alloc(17 * 1024 * 1024, 0x33);
    assert.throws(
        () => chunkReferenceBatch(big17MiB, [{ key: 'big', bytes: big17MiB, mode: 'exact' }]),
        (e: unknown) => e instanceof AppError && e.code === 'jev_payload_too_large' && e.status === 413,
    );

    // Duplicate keys -> 400 jev_duplicate_batch_key
    assert.throws(
        () => chunkReferenceBatch(small, [
            { key: 'dup', bytes: makeUniqueImage(2, 64), mode: 'exact' },
            { key: 'dup', bytes: makeUniqueImage(3, 64), mode: 'partial' },
        ]),
        (e: unknown) => e instanceof AppError && e.code === 'jev_duplicate_batch_key' && e.status === 400,
    );

    // Conflicting contentHash for different bytes -> 400 jev_invalid_batch
    assert.throws(
        () => chunkReferenceBatch(small, [
            { key: 'k1', bytes: makeUniqueImage(2, 64), mode: 'exact', contentHash: 'same-hash' },
            { key: 'k2', bytes: makeUniqueImage(3, 64), mode: 'partial', contentHash: 'same-hash' },
        ]),
        (e: unknown) => e instanceof AppError && e.code === 'jev_invalid_batch' && e.status === 400,
    );

    // Empty buffers, invalid modes, prototype keys, invalid options
    assert.throws(
        () => chunkReferenceBatch(Buffer.alloc(0), []),
        (e: unknown) => e instanceof AppError && e.code === 'jev_invalid_batch' && e.status === 400,
    );
    assert.throws(
        () => chunkReferenceBatch(small, [{ key: 'k1', bytes: Buffer.alloc(0), mode: 'exact' }]),
        (e: unknown) => e instanceof AppError && e.code === 'jev_invalid_batch' && e.status === 400,
    );
    assert.throws(
        () => chunkReferenceBatch(small, [{ key: '__proto__', bytes: small, mode: 'exact' }]),
        (e: unknown) => e instanceof AppError && e.code === 'jev_invalid_batch' && e.status === 400,
    );
    assert.throws(
        () => chunkReferenceBatch(small, [{ key: 'k1', bytes: small, mode: 'bogus' as Mode }]),
        (e: unknown) => e instanceof AppError && e.code === 'jev_invalid_mode' && e.status === 400,
    );
    assert.throws(
        () => chunkReferenceBatch(small, [{ key: 'k1', bytes: small, mode: 'exact' }], { maxItems: 0 }),
        (e: unknown) => e instanceof AppError && e.code === 'jev_invalid_batch' && e.status === 400,
    );
    assert.throws(
        () => chunkReferenceBatch(small, [{ key: 'k1', bytes: small, mode: 'exact' }], { maxRequestBytes: JEV_MAX_REQUEST_BYTES + 1 }),
        (e: unknown) => e instanceof AppError && e.code === 'jev_invalid_batch' && e.status === 400,
    );
    assert.throws(
        () => chunkReferenceBatch(small, [{ key: 'k1', bytes: small, mode: 'exact' }], { gateway: 'invalid' as 'typesafe' }),
        (e: unknown) => e instanceof AppError && e.code === 'jev_invalid_endpoint' && e.status === 400,
    );
});

test('makeBatchedComparison deduplicates identical reference bytes, links every asset UUID in state, and converts cleanly for multipart & OpenRouter', async () => {
    const submitted = makeUniqueImage(10, 200);
    const refA = makeUniqueImage(11, 220);
    const refACopy = Buffer.from(refA);
    const refB = makeUniqueImage(12, 240);

    const items: BatchedReferenceItem[] = [
        { key: 'secret-rule-1:exact', bytes: refA, mode: 'exact' },
        { key: 'secret-rule-2:partial', bytes: refACopy, mode: 'partial' },
        { key: 'secret-rule-3:transformed', bytes: refB, mode: 'transformed' },
    ];

    const built = makeBatchedComparison(submitted, items, 'jev-1.16.0', false);
    assert.equal(built.questionCount, 3);
    assert.equal(built.uniqueReferenceCount, 2);
    assert.deepEqual(built.keyMap, {
        'secret-rule-1:exact': 'q_0',
        'secret-rule-2:partial': 'q_1',
        'secret-rule-3:transformed': 'q_2',
    });

    // Verify state + assets consistency: submitted once + 2 unique references
    const { request, body } = built;
    assert.equal(request.model, 'jev-1.16.0');
    assert.deepEqual(Object.keys(request.state.references), ['ref_0', 'ref_1']);
    assert.equal(Object.keys(request.assets).length, 3);

    const subUuid = request.state.submitted;
    const ref0Uuid = request.state.references.ref_0!;
    const ref1Uuid = request.state.references.ref_1!;
    assert.equal(new Set([subUuid, ref0Uuid, ref1Uuid]).size, 3);
    assert.deepEqual(request.assets[subUuid], { type: 'image', part: 'submitted' });
    assert.deepEqual(request.assets[ref0Uuid], { type: 'image', part: 'ref_0' });
    assert.deepEqual(request.assets[ref1Uuid], { type: 'image', part: 'ref_1' });

    // Caller keys never leak into Jev request payload
    const serializedRequest = JSON.stringify(request);
    assert.equal(serializedRequest.includes('secret-rule-1'), false);
    assert.equal(serializedRequest.includes('secret-rule-2'), false);
    assert.equal(serializedRequest.includes('secret-rule-3'), false);

    // Parallel noul questions point to exact deduplicated references with mode definitions
    assert.equal(request.questions.q_0!.type, 'noul');
    assert.ok(request.questions.q_0!.instructions.includes('`references.ref_0`'));
    assert.ok(request.questions.q_0!.instructions.includes('same source image and composition'));
    assert.equal(request.questions.q_0!.instructions.includes('Recheck conservatively'), false);

    assert.ok(request.questions.q_1!.instructions.includes('`references.ref_0`'));
    assert.ok(request.questions.q_1!.instructions.includes('recognizably present inside the submitted image'));

    assert.ok(request.questions.q_2!.instructions.includes('`references.ref_1`'));
    assert.ok(request.questions.q_2!.instructions.includes('small crops, added borders'));

    // Multipart parts match assets 1-to-1 with exact binary payloads
    const parts = await formDataToParts(body);
    assert.deepEqual(parts.map(p => p.name), ['request', 'submitted', 'ref_0', 'ref_1']);
    assert.ok(Buffer.from(parts[1]!.data as Uint8Array).equals(submitted));
    assert.ok(Buffer.from(parts[2]!.data as Uint8Array).equals(refA));
    assert.ok(Buffer.from(parts[3]!.data as Uint8Array).equals(refB));

    // OpenRouter conversion embeds submitted + ALL ref_* parts as base64 data URIs
    const orPayload = toOpenRouterPayload(request, parts, 'jev-1.16.0') as {
        model: string;
        assets: Record<string, { type: string; url?: string; part?: string }>;
    };
    assert.equal(orPayload.model, 'typesafe/jev-1.16');
    assert.equal(orPayload.assets[subUuid]!.part, undefined);
    assert.equal(orPayload.assets[subUuid]!.url, `data:image/jpeg;base64,${submitted.toString('base64')}`);
    assert.equal(orPayload.assets[ref0Uuid]!.url, `data:image/jpeg;base64,${refA.toString('base64')}`);
    assert.equal(orPayload.assets[ref1Uuid]!.url, `data:image/jpeg;base64,${refB.toString('base64')}`);

    // Verification mode prepends conservative recheck prefix on every question
    const verified = makeBatchedComparison(submitted, items, 'jev-1.16.0', true);
    for (const q of Object.values(verified.request.questions)) {
        assert.ok(q.instructions.startsWith('Recheck conservatively for a possible false positive. '));
    }

    // Empty items or invalid model rejected fail-closed
    assert.throws(
        () => makeBatchedComparison(submitted, [], 'jev-1.16.0'),
        (e: unknown) => e instanceof AppError && e.code === 'jev_invalid_batch' && e.status === 400,
    );
    assert.throws(
        () => makeBatchedComparison(submitted, items, ''),
        (e: unknown) => e instanceof AppError && e.code === 'jev_invalid_model' && e.status === 400,
    );
});

test('parseBatchedComparison attributes answers accurately regardless of key order and fails closed on any malformed/missing item', () => {
    const submitted = makeUniqueImage(1, 64);
    const items: BatchedReferenceItem[] = [
        { key: 'alpha:exact', bytes: makeUniqueImage(2, 64), mode: 'exact' },
        { key: 'beta:transformed', bytes: makeUniqueImage(3, 64), mode: 'transformed' },
        { key: 'gamma:partial', bytes: makeUniqueImage(4, 64), mode: 'partial' },
    ];
    const { request, keyMap } = makeBatchedComparison(submitted, items, 'jev-1.16.0');

    // Scrambled answer order still maps accurately to each item.key with zero double-counting of inputTokens
    const parsed = parseBatchedComparison({
        model: 'jev-1.16.0',
        answers: {
            q_2: { type: 'noul', noul: 0.91 },
            q_0: { type: 'noul', noul: 0.12 },
            q_1: { type: 'noul', noul: 0.55 },
        },
        usage: { input_tokens: 1850, output_tokens: 0 },
    }, 'jev-1.16.0', request.questions, items, keyMap);

    assert.equal(parsed.model, 'jev-1.16.0');
    assert.equal(parsed.inputTokens, 1850);
    assert.equal(parsed.questionCount, 3);
    assert.deepEqual(parsed.results, {
        'alpha:exact': { probability: 0.12, model: 'jev-1.16.0', inputTokens: 0 },
        'beta:transformed': { probability: 0.55, model: 'jev-1.16.0', inputTokens: 0 },
        'gamma:partial': { probability: 0.91, model: 'jev-1.16.0', inputTokens: 0 },
    });

    // Single-item batch preserves inputTokens on the single item result too
    const singleItem = [items[0]!];
    const singleBuilt = makeBatchedComparison(submitted, singleItem, 'jev-1.16.0');
    const singleParsed = parseBatchedComparison({
        model: 'jev-1.16.0',
        answers: { q_0: { type: 'noul', noul: 0.77 } },
        usage: { input_tokens: 410 },
    }, 'jev-1.16.0', singleBuilt.request.questions, singleItem, singleBuilt.keyMap);
    assert.equal(singleParsed.inputTokens, 410);
    assert.equal(singleParsed.results['alpha:exact']!.inputTokens, 410);

    // Model mismatch -> jev_model_mismatch (502)
    assert.throws(
        () => parseBatchedComparison({
            model: 'jev-1.14.0',
            answers: { q_0: { type: 'noul', noul: 0.1 }, q_1: { type: 'noul', noul: 0.2 }, q_2: { type: 'noul', noul: 0.3 } },
            usage: { input_tokens: 100 },
        }, 'jev-1.16.0', request.questions, items, keyMap),
        (e: unknown) => e instanceof AppError && e.code === 'jev_model_mismatch' && e.status === 502,
    );

    // Missing answer on ANY item, extra answer, wrong key, wrong type, out-of-range, non-finite -> jev_response_schema_invalid (502)
    const badSchemaPayloads: unknown[] = [
        null,
        [],
        { model: 'jev-1.16.0', answers: { q_0: { type: 'noul', noul: 0.1 }, q_1: { type: 'noul', noul: 0.2 } }, usage: { input_tokens: 10 } },
        { model: 'jev-1.16.0', answers: { q_0: { type: 'noul', noul: 0.1 }, q_1: { type: 'noul', noul: 0.2 }, q_2: { type: 'noul', noul: 0.3 }, q_3: { type: 'noul', noul: 0.4 } }, usage: { input_tokens: 10 } },
        { model: 'jev-1.16.0', answers: { q_0: { type: 'noul', noul: 0.1 }, q_1: { type: 'noul', noul: 0.2 }, match: { type: 'noul', noul: 0.3 } }, usage: { input_tokens: 10 } },
        { model: 'jev-1.16.0', answers: { q_0: { type: 'noul', noul: 0.1 }, q_1: { type: 'choice', choice: 'yes' }, q_2: { type: 'noul', noul: 0.3 } }, usage: { input_tokens: 10 } },
        { model: 'jev-1.16.0', answers: { q_0: { type: 'noul', noul: 0.1 }, q_1: { type: 'noul', noul: 1.01 }, q_2: { type: 'noul', noul: 0.3 } }, usage: { input_tokens: 10 } },
        { model: 'jev-1.16.0', answers: { q_0: { type: 'noul', noul: -0.01 }, q_1: { type: 'noul', noul: 0.2 }, q_2: { type: 'noul', noul: 0.3 } }, usage: { input_tokens: 10 } },
        { model: 'jev-1.16.0', answers: { q_0: { type: 'noul', noul: NaN }, q_1: { type: 'noul', noul: 0.2 }, q_2: { type: 'noul', noul: 0.3 } }, usage: { input_tokens: 10 } },
        { model: 'jev-1.16.0', answers: { q_0: { type: 'noul', noul: 0.1 }, q_1: { type: 'noul', noul: 0.2 }, q_2: { type: 'noul', noul: 0.3 } }, usage: { input_tokens: 10, output_tokens: Infinity } },
        { model: 'jev-1.16.0', answers: { q_0: { type: 'noul', noul: 0.1 }, q_1: { type: 'noul', noul: 0.2 }, q_2: { type: 'noul', noul: 0.3 } }, usage: { input_tokens: 10 }, extra: -Infinity },
    ];
    for (const bad of badSchemaPayloads) {
        assert.throws(
            () => parseBatchedComparison(bad, 'jev-1.16.0', request.questions, items, keyMap),
            (e: unknown) => e instanceof AppError && e.code === 'jev_response_schema_invalid' && e.status === 502,
        );
    }

    // Invalid usage schema -> jev_usage_schema_invalid (502)
    for (const badUsage of [
        undefined,
        { input_tokens: -1 },
        { input_tokens: 12.5 },
        { input_tokens: '10' },
        { input_tokens: 10, output_tokens: -1 },
    ]) {
        assert.throws(
            () => parseBatchedComparison({
                model: 'jev-1.16.0',
                answers: { q_0: { type: 'noul', noul: 0.1 }, q_1: { type: 'noul', noul: 0.2 }, q_2: { type: 'noul', noul: 0.3 } },
                usage: badUsage,
            }, 'jev-1.16.0', request.questions, items, keyMap),
            (e: unknown) => e instanceof AppError && e.code === 'jev_usage_schema_invalid' && e.status === 502,
        );
    }

    // Mismatched caller keyMap / questions fails closed (400)
    assert.throws(
        () => parseBatchedComparison({
            model: 'jev-1.16.0',
            answers: { q_0: { type: 'noul', noul: 0.1 }, q_1: { type: 'noul', noul: 0.2 }, q_2: { type: 'noul', noul: 0.3 } },
            usage: { input_tokens: 10 },
        }, 'jev-1.16.0', request.questions, items, { 'alpha:exact': 'q_0', 'beta:transformed': 'q_0', 'gamma:partial': 'q_2' }),
        (e: unknown) => e instanceof AppError && e.code === 'jev_invalid_batch' && e.status === 400,
    );
});

test('JevClient.compareBatch executes batched multipart+zstd on TypeSafe global & US and base64 JSON on OpenRouter', async () => {
    const submitted = Buffer.alloc(2048, 0x41);
    const items: BatchedReferenceItem[] = Array.from({ length: 16 }, (_, i) => ({
        key: `ref-${i}:${i % 2 === 0 ? 'exact' : 'partial'}`,
        bytes: i === 15 ? Buffer.from(makeUniqueImage(1, 512)) : makeUniqueImage(i + 1, 512),
        mode: i % 2 === 0 ? 'exact' : 'partial',
    }));

    // 1. TypeSafe US endpoint with zstd compression
    const capturedUs: { url?: string; encoding?: string; dangerZone?: string; parts?: string[]; qCount?: number } = {};
    const completions: Array<{ outcome: string; inputTokens: number | null; error: string | null }> = [];
    let attemptCount = 0;
    let dispatchCount = 0;

    const usClient = new JevClient((async (url, init) => {
        capturedUs.url = String(url);
        capturedUs.encoding = readHeader(init?.headers, 'Content-Encoding');
        capturedUs.dangerZone = readHeader(init?.headers, 'TypeSafe-Danger-Zone-Images');
        const decoded = await decodeJevRequest(init);
        capturedUs.parts = [...decoded.parts.keys()];
        capturedUs.qCount = Object.keys(decoded.request.questions).length;
        assert.ok(decoded.parts.get('submitted')!.data.equals(submitted));

        const answers = Object.fromEntries(
            Object.keys(decoded.request.questions).map((qKey, idx) => [
                qKey,
                { type: 'noul', noul: Number(((idx + 1) / 20).toFixed(2)) },
            ]),
        );
        return Response.json({ model: 'jev-1.16.0', answers, usage: { input_tokens: 3200, output_tokens: 0 } });
    }) as typeof fetch, async () => { });

    const usRes = await usClient.compareBatch(submitted, items, baseBatchOptions({
        endpoint: JEV_US_ENDPOINT,
        onAttempt: async () => { attemptCount++; },
        onDispatch: async () => { dispatchCount++; },
        onComplete: async (_id, c) => { completions.push({ outcome: c.outcome, inputTokens: c.inputTokens, error: c.error }); },
    }));

    assert.equal(capturedUs.url, JEV_US_ENDPOINT);
    assert.equal(capturedUs.encoding, 'zstd');
    assert.equal(capturedUs.dangerZone, 'true');
    // 15 unique references (item 15 duplicates item 0!) + request + submitted = 17 multipart parts
    assert.equal(capturedUs.parts!.length, 17);
    assert.equal(capturedUs.qCount, 16);
    assert.equal(attemptCount, 1);
    assert.equal(dispatchCount, 1);
    assert.deepEqual(completions, [{ outcome: 'success', inputTokens: 3200, error: null }]);
    assert.equal(usRes.model, 'jev-1.16.0');
    assert.equal(usRes.inputTokens, 3200);
    assert.equal(usRes.questionCount, 16);
    for (let i = 0; i < 16; i++) {
        const expectedProb = Number(((i + 1) / 20).toFixed(2));
        assert.equal(usRes.results[items[i]!.key]!.probability, expectedProb);
        assert.equal(usRes.results[items[i]!.key]!.inputTokens, 0);
    }

    // 2. OpenRouter gateway converts submitted + all deduplicated ref_* parts to base64 data URIs
    let orUrl = '';
    let orContentType = '';
    let orDangerZone: string | undefined;
    let orAssetCount = 0;
    const orClient = new JevClient((async (url, init) => {
        orUrl = String(url);
        orContentType = readHeader(init?.headers, 'Content-Type') ?? '';
        orDangerZone = readHeader(init?.headers, 'TypeSafe-Danger-Zone-Images');
        const decoded = await decodeJevRequest(init);
        assert.equal(decoded.request.model, 'typesafe/jev-1.16');
        const assetEntries = Object.entries(decoded.request.assets as Record<string, { type: string; url?: string; part?: string }>);
        orAssetCount = assetEntries.length;
        for (const [, asset] of assetEntries) {
            assert.equal(asset.type, 'image');
            assert.equal(asset.part, undefined);
            assert.ok(asset.url?.startsWith('data:image/jpeg;base64,'));
        }
        const answers = Object.fromEntries(
            Object.keys(decoded.request.questions).map((qKey, idx) => [
                qKey,
                { type: 'noul', noul: idx === 0 ? 0.99 : 0.05 },
            ]),
        );
        return Response.json({ model: 'typesafe/jev-1.16', answers, usage: { input_tokens: 2800, output_tokens: 0 } });
    }) as typeof fetch, async () => { });

    const orRes = await orClient.compareBatch(submitted, items.slice(0, 4), baseBatchOptions({ gateway: 'openrouter' }));
    assert.equal(orUrl, JEV_OPENROUTER_ENDPOINT);
    assert.equal(orContentType, 'application/json');
    assert.equal(orDangerZone, undefined);
    assert.equal(orAssetCount, 5); // 1 submitted + 4 unique refs
    assert.equal(orRes.model, 'jev-1.16.0');
    assert.equal(orRes.inputTokens, 2800);
    assert.equal(orRes.results[items[0]!.key]!.probability, 0.99);
    assert.equal(orRes.results[items[1]!.key]!.probability, 0.05);
});

test('chunkReferenceBatch + JevClient.compareBatch evaluates 33 references in 3 batched requests instead of 33', async () => {
    const submitted = makeUniqueImage(777, 1024);
    const items: BatchedReferenceItem[] = Array.from({ length: 33 }, (_, i) => ({
        key: `scam-ref-${i}`,
        bytes: makeUniqueImage(i + 1, 512),
        mode: 'exact',
    }));

    let httpCalls = 0;
    const client = new JevClient((async (_url, init) => {
        httpCalls++;
        const decoded = await decodeJevRequest(init);
        const answers = Object.fromEntries(
            Object.keys(decoded.request.questions).map((qKey, idx) => [
                qKey,
                { type: 'noul', noul: httpCalls === 2 && idx === 3 ? 0.97 : 0.02 },
            ]),
        );
        return Response.json({ model: 'jev-1.16.0', answers, usage: { input_tokens: 500, output_tokens: 0 } });
    }) as typeof fetch, async () => { });

    const chunks = chunkReferenceBatch(submitted, items);
    assert.deepEqual(chunks.map(c => c.length), [16, 16, 1]);

    const merged: Record<string, number> = {};
    let totalTokens = 0;
    for (const chunk of chunks) {
        const res = await client.compareBatch(submitted, chunk, baseBatchOptions());
        totalTokens += res.inputTokens;
        for (const [k, v] of Object.entries(res.results)) merged[k] = v.probability;
    }

    assert.equal(httpCalls, 3);
    assert.equal(totalTokens, 1500);
    assert.equal(Object.keys(merged).length, 33);
    assert.equal(merged['scam-ref-19'], 0.97);
    assert.equal(merged['scam-ref-0'], 0.02);
    assert.equal(merged['scam-ref-32'], 0.02);
});

test('JevClient.executeBatch supports JSON text batches and FormData batches with full transport, throttle, retry, and pre-flight protection', async (t) => {
    const prevInterval = process.env.JEV_MIN_INTERVAL_MS;
    process.env.JEV_MIN_INTERVAL_MS = '0';
    t.after(() => {
        if (prevInterval === undefined) delete process.env.JEV_MIN_INTERVAL_MS;
        else process.env.JEV_MIN_INTERVAL_MS = prevInterval;
    });

    // 1. JSON string batch (e.g. Beat 6b-2 batched text) with zstd compression and NO TypeSafe-Danger-Zone-Images header
    const textPayload = JSON.stringify({
        model: 'jev-1.16.0',
        state: { message: 'Repeated text body '.repeat(120) },
        questions: { r0__primary: { type: 'noul', instructions: 'Rule 0' }, r1__primary: { type: 'noul', instructions: 'Rule 1' } },
    });
    let textDangerZone: string | undefined = 'unset';
    let textEncoding: string | undefined;
    const textClient = new JevClient((async (_url, init) => {
        textDangerZone = readHeader(init?.headers, 'TypeSafe-Danger-Zone-Images');
        textEncoding = readHeader(init?.headers, 'Content-Encoding');
        const decoded = await decodeJevRequest(init);
        assert.equal(decoded.request.model, 'jev-1.16.0');
        return Response.json({
            model: 'jev-1.16.0',
            answers: { r0__primary: { type: 'noul', noul: 0.88 }, r1__primary: { type: 'noul', noul: 0.11 } },
            usage: { input_tokens: 240, output_tokens: 0 },
        });
    }) as typeof fetch, async () => { });

    const textOpts: CompareOptions = {
        key: API_KEY,
        model: 'jev-1.16.0',
        mode: 'exact',
        onAttempt: async () => { },
    };
    const textResult = await textClient.executeBatch(textPayload, textOpts, (raw) => {
        const obj = raw as { model: string; answers: Record<string, { noul: number }>; usage: { input_tokens: number } };
        return {
            model: obj.model,
            inputTokens: obj.usage.input_tokens,
            scores: { r0: obj.answers.r0__primary!.noul, r1: obj.answers.r1__primary!.noul },
        };
    });
    assert.equal(textDangerZone, undefined);
    assert.equal(textEncoding, 'zstd');
    assert.deepEqual(textResult, { model: 'jev-1.16.0', inputTokens: 240, scores: { r0: 0.88, r1: 0.11 } });

    // 2. JSON string batch via OpenRouter maps model ID and normalizes response model
    const orTextClient = new JevClient((async (url, init) => {
        assert.equal(String(url), JEV_OPENROUTER_ENDPOINT);
        const decoded = await decodeJevRequest(init);
        assert.equal(decoded.request.model, 'typesafe/jev-1.16');
        return Response.json({
            model: 'typesafe/jev-1.16',
            answers: { r0__primary: { type: 'noul', noul: 0.65 } },
            usage: { input_tokens: 150, output_tokens: 0 },
        });
    }) as typeof fetch, async () => { });
    const orTextRes = await orTextClient.executeBatch(textPayload, baseBatchOptions({ gateway: 'openrouter' }), (raw) => {
        const obj = raw as { model: string; usage: { input_tokens: number } };
        return { model: obj.model, inputTokens: obj.usage.input_tokens };
    });
    assert.equal(orTextRes.model, 'jev-1.16.0');
    assert.equal(orTextRes.inputTokens, 150);

    // 3. Pre-flight failures reject BEFORE onAttempt / throttle / network
    let attempts = 0;
    let httpCalls = 0;
    const guardClient = new JevClient((async () => { httpCalls++; return Response.json({}); }) as typeof fetch, async () => { });
    await assert.rejects(
        guardClient.executeBatch('{not-valid-json', baseBatchOptions({ onAttempt: async () => { attempts++; } }), () => ({ model: 'jev-1.16.0', inputTokens: 0 })),
        (e: unknown) => e instanceof AppError && e.code === 'jev_invalid_request' && e.status === 400,
    );
    await assert.rejects(
        guardClient.executeBatch(textPayload, baseBatchOptions({ endpoint: 'https://evil.example/v1/systemone', onAttempt: async () => { attempts++; } }), () => ({ model: 'jev-1.16.0', inputTokens: 0 })),
        (e: unknown) => e instanceof AppError && e.code === 'jev_invalid_endpoint' && e.status === 400,
    );
    await assert.rejects(
        guardClient.compareBatch(Buffer.alloc(25 * 1024 * 1024), [{ key: 'k1', bytes: PNG, mode: 'exact' }], baseBatchOptions({ gateway: 'openrouter', onAttempt: async () => { attempts++; } })),
        (e: unknown) => e instanceof AppError && e.code === 'jev_payload_too_large' && e.status === 413,
    );
    await assert.rejects(
        guardClient.compareBatch(PNG, [{ key: 'k1', bytes: PNG, mode: 'exact' }], baseBatchOptions({ key: 'short', onAttempt: async () => { attempts++; } })),
        (e: unknown) => e instanceof AppError && e.code === 'invalid_api_key' && e.status === 400,
    );
    assert.equal(attempts, 0);
    assert.equal(httpCalls, 0);

    // 4. Retry on 529 overloaded succeeds on recovery, and 529 with Throttle defers endpoint scope
    let calls529 = 0;
    const retryClient = new JevClient((async () => {
        calls529++;
        if (calls529 === 1) return Response.json({ retry_after: 0 }, { status: 529 });
        return Response.json({
            model: 'jev-1.16.0',
            answers: { q_0: { type: 'noul', noul: 0.72 } },
            usage: { input_tokens: 99, output_tokens: 0 },
        });
    }) as typeof fetch, async () => { });
    const recovered = await retryClient.compareBatch(PNG, [{ key: 'r0', bytes: PNG, mode: 'exact' }], baseBatchOptions());
    assert.equal(calls529, 2);
    assert.equal(recovered.results.r0!.probability, 0.72);

    const durable = new MemoryDurable();
    const throttle = new Throttle(durable);
    const throttledClient = new JevClient(
        (async () => new Response('{}', { status: 529, headers: { 'retry-after': '10' } })) as typeof fetch,
        async () => { assert.fail('must not sleep when throttle defers'); },
        throttle,
    );
    await assert.rejects(
        throttledClient.compareBatch(PNG, [{ key: 'r0', bytes: PNG, mode: 'exact' }], baseBatchOptions({ endpoint: JEV_US_ENDPOINT })),
        (e: unknown) => e instanceof Deferred && e.code === 'jev_overloaded',
    );
    const rateRow = await durable.get('rate:' + jevThrottleScope(API_KEY, JEV_US_ENDPOINT));
    assert.ok(rateRow && rateRow.due > Date.now());

    // 5. Partial malformed batch response fails entire batch AND records consumed inputTokens in onComplete
    const failedCompletions: Array<{ outcome: string; inputTokens: number | null; error: string | null }> = [];
    const partialBadClient = new JevClient((async () => Response.json({
        model: 'jev-1.16.0',
        answers: {
            q_0: { type: 'noul', noul: 0.9 },
            q_1: { type: 'noul', noul: 2.5 }, // out of [0, 1] range -> fails entire batch!
        },
        usage: { input_tokens: 777, output_tokens: 0 },
    })) as typeof fetch, async () => { });
    await assert.rejects(
        partialBadClient.compareBatch(
            PNG,
            [
                { key: 'good', bytes: makeUniqueImage(1, 64), mode: 'exact' },
                { key: 'bad', bytes: makeUniqueImage(2, 64), mode: 'exact' },
            ],
            baseBatchOptions({
                onComplete: async (_id, c) => { failedCompletions.push({ outcome: c.outcome, inputTokens: c.inputTokens, error: c.error }); },
            }),
        ),
        (e: unknown) => e instanceof AppError && e.code === 'jev_response_schema_invalid' && e.status === 502,
    );
    assert.deepEqual(failedCompletions, [{ outcome: 'failure', inputTokens: 777, error: 'jev_response_schema_invalid' }]);

    // 6. Response > 2 MiB and JSON numeric overflow (1e309) fail closed through executeBatch
    const oversizedClient = new JevClient((async () => new Response(Buffer.alloc(JEV_MAX_RESPONSE_BYTES + 512, 0x20), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
    })) as typeof fetch, async () => { });
    await assert.rejects(
        oversizedClient.compareBatch(PNG, [{ key: 'r0', bytes: PNG, mode: 'exact' }], baseBatchOptions()),
        (e: unknown) => e instanceof AppError && e.code === 'jev_response_schema_invalid' && e.status === 502,
    );

    const overflowClient = new JevClient((async () => new Response(
        '{"model":"jev-1.16.0","answers":{"q_0":{"type":"noul","noul":0.5}},"usage":{"input_tokens":10},"aux":1e309}',
        { status: 200, headers: { 'Content-Type': 'application/json' } },
    )) as typeof fetch, async () => { });
    await assert.rejects(
        overflowClient.compareBatch(PNG, [{ key: 'r0', bytes: PNG, mode: 'exact' }], baseBatchOptions()),
        (e: unknown) => e instanceof AppError && e.code === 'jev_response_schema_invalid' && e.status === 502,
    );
});
