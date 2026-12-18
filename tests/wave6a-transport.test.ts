import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { zstdDecompressSync } from 'node:zlib';
import { AppError } from '../shared/domain.js';
import { CONTENT_PRESETS } from '../shared/content.js';
import { TEXT_STARTERS } from '../shared/text-starters.js';
import { MemoryDurable } from '../server/durable.js';
import { Throttle, Deferred, scopeHash } from '../server/throttle.js';
import {
    JEV_ENDPOINT,
    JEV_US_ENDPOINT,
    JEV_OPENROUTER_ENDPOINT,
    ALLOWED_JEV_ENDPOINTS,
    JEV_MAX_REQUEST_BYTES,
    JEV_MAX_RESPONSE_BYTES,
    JEV_ZSTD_THRESHOLD_BYTES,
    JEV_ZSTD_MAX_WINDOW_LOG,
    JevClient,
    isAllowedJevEndpoint,
    resolveJevTransport,
    jevThrottleScope,
    toOpenRouterModelId,
    toOpenRouterPayload,
    normalizeGatewayResponse,
    encodeMultipart,
    formDataToParts,
    compressZstd,
    classifyJevHttpError,
    isJevCredentialError,
    assertFiniteJsonNumbers,
    makeComparison,
    parseJev,
    type CompareOptions,
} from '../server/jev.js';
import { API_KEY, PNG, decodeJevRequest } from './helpers.js';

const baseOptions = (overrides: Partial<CompareOptions> = {}): CompareOptions => ({
    key: API_KEY,
    model: 'jev-1.14.0',
    mode: 'exact',
    onAttempt: async () => { },
    ...overrides,
});

const okCompareResponse = (model = 'jev-1.14.0', probability = 0.85, inputTokens = 42) =>
    Response.json({
        model,
        answers: { match: { type: 'noul', noul: probability } },
        usage: { input_tokens: inputTokens, output_tokens: 0 },
    });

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

test('Wave 6a transport exports exact constants, bounds, and endpoint allowlist', () => {
    assert.equal(JEV_ENDPOINT, 'https://api.typesafe.ai/v1/systemone');
    assert.equal(JEV_US_ENDPOINT, 'https://api.us.typesafe.ai/v1/systemone');
    assert.equal(JEV_OPENROUTER_ENDPOINT, 'https://openrouter.ai/api/v1/decisions');
    assert.deepEqual([...ALLOWED_JEV_ENDPOINTS], [JEV_ENDPOINT, JEV_US_ENDPOINT, JEV_OPENROUTER_ENDPOINT]);
    assert.equal(JEV_MAX_REQUEST_BYTES, 32 * 1024 * 1024);
    assert.equal(JEV_MAX_RESPONSE_BYTES, 2 * 1024 * 1024);
    assert.equal(JEV_ZSTD_THRESHOLD_BYTES, 1024);
    assert.equal(JEV_ZSTD_MAX_WINDOW_LOG, 23);

    for (const ep of ALLOWED_JEV_ENDPOINTS) assert.equal(isAllowedJevEndpoint(ep), true);
    for (const bad of [
        '',
        'http://api.typesafe.ai/v1/systemone',
        'https://api.typesafe.ai/v1/systemone/',
        'https://api.typesafe.ai/v1/systemone?x=1',
        'https://api.typesafe.ai.evil.example/v1/systemone',
        'https://169.254.169.254/latest/meta-data',
        'http://127.0.0.1:8080/v1/systemone',
        'https://openrouter.ai/api/v1/chat/completions',
        null,
        undefined,
        123,
    ]) {
        assert.equal(isAllowedJevEndpoint(bad), false);
    }
});

test('resolveJevTransport enforces allowlist and gateway/endpoint consistency, failing closed before quota or network', async () => {
    assert.deepEqual(resolveJevTransport({}), { endpoint: JEV_ENDPOINT, gateway: 'typesafe' });
    assert.deepEqual(resolveJevTransport({ endpoint: JEV_US_ENDPOINT }), { endpoint: JEV_US_ENDPOINT, gateway: 'typesafe' });
    assert.deepEqual(resolveJevTransport({ endpoint: JEV_OPENROUTER_ENDPOINT }), { endpoint: JEV_OPENROUTER_ENDPOINT, gateway: 'openrouter' });
    assert.deepEqual(resolveJevTransport({ gateway: 'openrouter' }), { endpoint: JEV_OPENROUTER_ENDPOINT, gateway: 'openrouter' });
    assert.deepEqual(resolveJevTransport({ gateway: 'typesafe' }), { endpoint: JEV_ENDPOINT, gateway: 'typesafe' });

    for (const bad of [
        { endpoint: 'https://evil.example/v1/systemone' },
        { endpoint: 'http://169.254.169.254/latest/meta-data/' },
        { endpoint: JEV_OPENROUTER_ENDPOINT, gateway: 'typesafe' as const },
        { endpoint: JEV_ENDPOINT, gateway: 'openrouter' as const },
        { endpoint: JEV_US_ENDPOINT, gateway: 'openrouter' as const },
        { gateway: 'custom' as unknown as 'typesafe' },
    ]) {
        assert.throws(() => resolveJevTransport(bad), (e: unknown) => e instanceof AppError && e.code === 'jev_invalid_endpoint' && e.status === 400);
    }

    let attempts = 0, dispatches = 0, httpCalls = 0;
    const client = new JevClient((async () => { httpCalls++; return okCompareResponse(); }) as typeof fetch, async () => { });
    await assert.rejects(
        client.compare(PNG, PNG, baseOptions({
            endpoint: 'https://attacker.example/v1/systemone',
            onAttempt: async () => { attempts++; },
            onDispatch: async () => { dispatches++; },
        })),
        (e: unknown) => e instanceof AppError && e.code === 'jev_invalid_endpoint' && e.status === 400,
    );
    assert.equal(attempts, 0);
    assert.equal(dispatches, 0);
    assert.equal(httpCalls, 0);
});

test('US regional endpoint routes to api.us.typesafe.ai and extraHeaders are validated safely', async () => {
    const seenUrls: string[] = [];
    const seenHeaders: Record<string, string | undefined>[] = [];
    const client = new JevClient((async (url, init) => {
        seenUrls.push(String(url));
        seenHeaders.push({
            referer: readHeader(init?.headers, 'HTTP-Referer'),
            title: readHeader(init?.headers, 'X-Title'),
            auth: readHeader(init?.headers, 'Authorization'),
            images: readHeader(init?.headers, 'TypeSafe-Danger-Zone-Images'),
        });
        return okCompareResponse('jev-1.16.0', 0.91, 77);
    }) as typeof fetch, async () => { });

    const res = await client.compare(PNG, PNG, baseOptions({
        model: 'jev-1.16.0',
        endpoint: JEV_US_ENDPOINT,
        extraHeaders: { 'HTTP-Referer': 'https://typecheck.example', 'X-Title': 'TypeCheck' },
    }));
    assert.equal(res.probability, 0.91);
    assert.equal(res.model, 'jev-1.16.0');
    assert.deepEqual(seenUrls, [JEV_US_ENDPOINT]);
    assert.equal(seenHeaders[0]?.referer, 'https://typecheck.example');
    assert.equal(seenHeaders[0]?.title, 'TypeCheck');
    assert.equal(seenHeaders[0]?.auth, `Bearer ${API_KEY}`);
    assert.equal(seenHeaders[0]?.images, 'true');

    // Reject header injection and overrides of protected headers
    for (const badHeaders of [
        { Authorization: 'Bearer spoofed' },
        { authorization: 'Bearer spoofed' },
        { 'Content-Encoding': 'gzip' },
        { 'Content-Type': 'text/plain' },
        { Host: 'evil.example' },
        { 'TypeSafe-Danger-Zone-Images': 'false' },
        { 'X-Bad': 'value\r\nInjected: 1' },
        { 'Bad Header Name': 'ok' },
    ] as Record<string, string>[]) {
        await assert.rejects(
            client.compare(PNG, PNG, baseOptions({ extraHeaders: badHeaders })),
            (e: unknown) => e instanceof AppError && e.code === 'jev_invalid_headers' && e.status === 400,
        );
    }
});

test('jevThrottleScope keeps default global scope backward-compatible and isolates US and OpenRouter throttles', async (t) => {
    const prevInterval = process.env.JEV_MIN_INTERVAL_MS;
    process.env.JEV_MIN_INTERVAL_MS = '0';
    t.after(() => {
        if (prevInterval === undefined) delete process.env.JEV_MIN_INTERVAL_MS;
        else process.env.JEV_MIN_INTERVAL_MS = prevInterval;
    });

    const defaultScope = jevThrottleScope(API_KEY);
    const globalScope = jevThrottleScope(API_KEY, JEV_ENDPOINT);
    const usScope = jevThrottleScope(API_KEY, JEV_US_ENDPOINT);
    const orScope = jevThrottleScope(API_KEY, JEV_OPENROUTER_ENDPOINT);

    assert.equal(defaultScope, 'jev:' + scopeHash(API_KEY));
    assert.equal(globalScope, defaultScope);
    assert.equal(usScope, 'jev:' + scopeHash(JEV_US_ENDPOINT + ':' + API_KEY));
    assert.equal(orScope, 'jev:' + scopeHash(JEV_OPENROUTER_ENDPOINT + ':' + API_KEY));
    assert.equal(new Set([globalScope, usScope, orScope]).size, 3);
    assert.throws(() => jevThrottleScope(API_KEY, 'https://evil.example/v1/systemone'), (e: unknown) => e instanceof AppError && e.code === 'jev_invalid_endpoint');

    const durable = new MemoryDurable();
    const throttle = new Throttle(durable);
    const client = new JevClient((async (url) => {
        const target = String(url);
        if (target === JEV_US_ENDPOINT) return new Response('{}', { status: 429, headers: { 'retry-after': '120' } });
        if (target === JEV_OPENROUTER_ENDPOINT) return okCompareResponse('typesafe/jev-1.16', 0.77, 19);
        return okCompareResponse('jev-1.16.0', 0.88, 21);
    }) as typeof fetch, async () => { }, throttle);

    // 429 on US endpoint defers US scope
    await assert.rejects(
        client.compare(PNG, PNG, baseOptions({ model: 'jev-1.16.0', endpoint: JEV_US_ENDPOINT })),
        (e: unknown) => e instanceof Deferred && e.code === 'jev_rate_limit_deferred',
    );
    await assert.rejects(
        client.compare(PNG, PNG, baseOptions({ model: 'jev-1.16.0', endpoint: JEV_US_ENDPOINT })),
        Deferred,
    );

    // Same key on Global and OpenRouter endpoints is completely unaffected!
    const globalRes = await client.compare(PNG, PNG, baseOptions({ model: 'jev-1.16.0', endpoint: JEV_ENDPOINT }));
    assert.equal(globalRes.probability, 0.88);
    const orRes = await client.compare(PNG, PNG, baseOptions({ model: 'jev-1.16.0', endpoint: JEV_OPENROUTER_ENDPOINT }));
    assert.equal(orRes.probability, 0.77);
    assert.equal(orRes.model, 'jev-1.16.0');
});

test('OpenRouter adapter converts multipart images to base64 data URIs, maps model IDs, and normalizes responses strictly fail-closed', async () => {
    assert.equal(toOpenRouterModelId('jev-1.16.0'), 'typesafe/jev-1.16');
    assert.equal(toOpenRouterModelId('jev-1.14.0'), 'typesafe/jev-1.14');
    assert.equal(toOpenRouterModelId('jev-1.16.0', 'typesafe/jev-1.16.0'), 'typesafe/jev-1.16.0');
    assert.throws(() => toOpenRouterModelId('jev-1.16.0', 'invalid model id'), (e: unknown) => e instanceof AppError && e.code === 'jev_invalid_model');

    // Image comparison over OpenRouter
    const seen: { url: string; contentType?: string; dangerZone?: string; payload: any }[] = [];
    const client = new JevClient((async (url, init) => {
        const decoded = await decodeJevRequest(init);
        seen.push({
            url: String(url),
            contentType: readHeader(init?.headers, 'Content-Type'),
            dangerZone: readHeader(init?.headers, 'TypeSafe-Danger-Zone-Images'),
            payload: decoded.request,
        });
        return okCompareResponse('typesafe/jev-1.16', 0.93, 64);
    }) as typeof fetch, async () => { });

    const imgA = Buffer.from('fake-jpeg-submitted-bytes');
    const imgB = Buffer.from('fake-jpeg-reference-bytes');
    const res = await client.compare(imgA, imgB, baseOptions({ model: 'jev-1.16.0', gateway: 'openrouter' }));
    assert.equal(res.model, 'jev-1.16.0');
    assert.equal(res.probability, 0.93);
    assert.equal(res.inputTokens, 64);
    assert.equal(seen[0]?.url, JEV_OPENROUTER_ENDPOINT);
    assert.equal(seen[0]?.contentType, 'application/json');
    assert.equal(seen[0]?.dangerZone, undefined);
    assert.equal(seen[0]?.payload.model, 'typesafe/jev-1.16');

    const subId = seen[0]!.payload.state.submitted;
    const refId = seen[0]!.payload.state.reference;
    assert.equal(seen[0]!.payload.assets[subId].type, 'image');
    assert.equal(seen[0]!.payload.assets[subId].part, undefined);
    assert.equal(seen[0]!.payload.assets[subId].url, `data:image/jpeg;base64,${imgA.toString('base64')}`);
    assert.equal(seen[0]!.payload.assets[refId].url, `data:image/jpeg;base64,${imgB.toString('base64')}`);

    // OpenRouter response normalization: accepts exact mapped ID, exact pinned 'typesafe/jev-1.16.0', or 'jev-1.16.0'
    for (const validModel of ['typesafe/jev-1.16', 'typesafe/jev-1.16.0', 'jev-1.16.0']) {
        const norm = normalizeGatewayResponse({ model: validModel, answers: {} }, 'jev-1.16.0', 'openrouter') as { model: string };
        assert.equal(norm.model, 'jev-1.16.0');
    }
    // Rejects mismatched or drifted models fail-closed
    for (const badModel of ['typesafe/jev-1.14', 'typesafe/jev-1.16.1', 'typesafe/jev-latest', 'openai/gpt-4o']) {
        const badClient = new JevClient((async () => okCompareResponse(badModel, 0.9, 10)) as typeof fetch, async () => { });
        await assert.rejects(
            badClient.compare(PNG, PNG, baseOptions({ model: 'jev-1.16.0', gateway: 'openrouter' })),
            (e: unknown) => e instanceof AppError && e.code === 'jev_model_mismatch' && e.status === 502,
        );
    }
    // Direct TypeSafe endpoint NEVER accepts OpenRouter 'typesafe/jev-1.16' response model
    const directClient = new JevClient((async () => okCompareResponse('typesafe/jev-1.16', 0.9, 10)) as typeof fetch, async () => { });
    await assert.rejects(
        directClient.compare(PNG, PNG, baseOptions({ model: 'jev-1.16.0', endpoint: JEV_ENDPOINT })),
        (e: unknown) => e instanceof AppError && e.code === 'jev_model_mismatch' && e.status === 502,
    );

    // OpenRouter never relaxes answer schema validation
    const invalidSchemaClient = new JevClient((async () => Response.json({
        model: 'typesafe/jev-1.16',
        answers: { match: { type: 'noul', noul: 1.5 } },
        usage: { input_tokens: 10 },
    })) as typeof fetch, async () => { });
    await assert.rejects(
        invalidSchemaClient.compare(PNG, PNG, baseOptions({ model: 'jev-1.16.0', gateway: 'openrouter' })),
        (e: unknown) => e instanceof AppError && e.code === 'jev_response_schema_invalid' && e.status === 502,
    );

    // Content & Text analysis via OpenRouter
    const contentClient = new JevClient((async (_url, init) => {
        const { request } = await decodeJevRequest(init);
        assert.equal(request.model, 'typesafe/jev-1.14');
        const assetKeys = Object.keys(request.assets);
        assert.equal(assetKeys.length, 1);
        assert.ok(String(request.assets[assetKeys[0]!].url).startsWith('data:image/jpeg;base64,'));
        const answers = Object.fromEntries(Object.entries(request.questions as Record<string, any>).map(([k, q]) => [
            k,
            q.type === 'noul'
                ? { type: 'noul', noul: 0.8 }
                : { type: 'choice', choice: k === 'readability' ? 'readable' : 'solicitation', confidence: 1, probabilities: Object.fromEntries(Object.keys(q.criteria).map(c => [c, c === (k === 'readability' ? 'readable' : 'solicitation') ? 1 : 0])) },
        ]));
        return Response.json({ model: 'typesafe/jev-1.14', answers, usage: { input_tokens: 55, output_tokens: 0 } });
    }) as typeof fetch, async () => { });
    const contentRes = await contentClient.analyze(PNG, structuredClone(CONTENT_PRESETS[0]!.definition), undefined, baseOptions({
        model: 'jev-1.14.0',
        gateway: 'openrouter',
    }));
    assert.equal(contentRes.model, 'jev-1.14.0');
    assert.equal(contentRes.probability, 0.8);

    const textClient = new JevClient((async (_url, init) => {
        const { request } = await decodeJevRequest(init);
        assert.equal(request.model, 'typesafe/jev-1.14');
        assert.equal('assets' in request, false);
        const answers = Object.fromEntries(Object.entries(request.questions as Record<string, any>).map(([k, q]) => [
            k,
            q.type === 'noul'
                ? { type: 'noul', noul: 0.75 }
                : { type: 'choice', choice: 'solicitation', confidence: 1, probabilities: Object.fromEntries(Object.keys(q.criteria).map(c => [c, c === 'solicitation' ? 1 : 0])) },
        ]));
        return Response.json({ model: 'typesafe/jev-1.14', answers, usage: { input_tokens: 33, output_tokens: 0 } });
    }) as typeof fetch, async () => { });
    const textRes = await textClient.analyzeText('Test message body', structuredClone(TEXT_STARTERS[0]!.definition), baseOptions({
        model: 'jev-1.14.0',
        gateway: 'openrouter',
    }));
    assert.equal(textRes.model, 'jev-1.14.0');
    assert.equal(textRes.probability, 0.75);
});

test('encodeMultipart is deterministic, binary-safe, RFC 7578 compliant, and backward-compatible with makeComparison FormData', async () => {
    const binaryPayload = Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x0d, 0x0a, 0x2d, 0x2d, 0x7f, 0x80, 0xfe]);
    const parts = [
        { name: 'request', data: JSON.stringify({ model: 'jev-1.16.0', ok: true }), contentType: 'application/json' },
        { name: 'submitted', data: binaryPayload, contentType: 'image/jpeg', filename: 'submitted.jpg' },
    ];
    const a = encodeMultipart(parts);
    const b = encodeMultipart(parts);
    assert.equal(a.boundary, b.boundary);
    assert.equal(a.contentType, `multipart/form-data; boundary=${a.boundary}`);
    assert.ok(a.body.equals(b.body));
    assert.ok(a.boundary.length <= 70);

    const decoded = await decodeJevRequest({ headers: { 'Content-Type': a.contentType }, body: a.body as unknown as BodyInit });
    assert.deepEqual(decoded.request, { model: 'jev-1.16.0', ok: true });
    assert.ok(decoded.parts.get('submitted')!.data.equals(binaryPayload));
    assert.equal(decoded.parts.get('submitted')!.filename, 'submitted.jpg');
    assert.equal(decoded.parts.get('submitted')!.contentType, 'image/jpeg');

    // makeComparison stays backward-compatible returning FormData, convertible via formDataToParts
    const comp = makeComparison(binaryPayload, PNG, 'jev-1.16.0', 'exact');
    assert.ok(comp.body instanceof FormData);
    const extracted = await formDataToParts(comp.body);
    assert.deepEqual(extracted.map(p => p.name), ['request', 'submitted', 'reference']);
    assert.ok(Buffer.from(extracted[1]!.data as Uint8Array).equals(binaryPayload));

    // Rejects invalid multipart inputs / boundary collisions
    assert.throws(() => encodeMultipart([]), (e: unknown) => e instanceof AppError && e.code === 'jev_invalid_multipart');
    assert.throws(() => encodeMultipart([{ name: 'bad\r\nname', data: 'x' }]), (e: unknown) => e instanceof AppError && e.code === 'jev_invalid_multipart');
    assert.throws(() => encodeMultipart([{ name: 'a', data: 'contains-my-boundary' }], 'my-boundary'), (e: unknown) => e instanceof AppError && e.code === 'jev_invalid_multipart');
});

test('compressZstd uses Node 22 zstdCompress with <= 8 MiB window and round-trips accurately', async () => {
    const sample = Buffer.from(JSON.stringify({ repeated: 'policy-criteria-text '.repeat(250) }), 'utf8');
    const compressed = await compressZstd(sample);
    assert.ok(compressed instanceof Buffer);
    // Standard RFC 8878 Zstandard magic number: 0x28 0xB5 0x2F 0xFD
    assert.equal(compressed.subarray(0, 4).toString('hex'), '28b52ffd');
    assert.ok(compressed.byteLength < sample.byteLength);
    const decompressed = zstdDecompressSync(compressed);
    assert.ok(decompressed.equals(sample));

    // Verify RFC 8878 window size is strictly <= 8 MiB (2^23) when single-segment flag is clear
    const fhd = compressed[4]!;
    const singleSegment = (fhd & 0x20) !== 0;
    if (!singleSegment) {
        const wd = compressed[5]!;
        const exponent = wd >> 3;
        const mantissa = wd & 0x07;
        const windowBase = 1 << (10 + exponent);
        const windowSize = windowBase + (windowBase / 8) * mantissa;
        assert.ok(windowSize <= (1 << JEV_ZSTD_MAX_WINDOW_LOG), `windowSize ${windowSize} exceeds 8 MiB`);
    }
});

test('JevClient compresses >=1 KiB JSON and multipart payloads with zstd and honors opt-out, kill switch, and fallback rules', async (t) => {
    const prevZstd = process.env.JEV_ZSTD;
    const prevComp = process.env.JEV_COMPRESSION;
    t.after(() => {
        if (prevZstd === undefined) delete process.env.JEV_ZSTD; else process.env.JEV_ZSTD = prevZstd;
        if (prevComp === undefined) delete process.env.JEV_COMPRESSION; else process.env.JEV_COMPRESSION = prevComp;
    });
    delete process.env.JEV_ZSTD;
    delete process.env.JEV_COMPRESSION;

    // 1. Multipart >= 1 KiB is zstd-compressed and decompresses to valid multipart/form-data
    const compressibleImg = Buffer.alloc(4096, 0x41);
    let capturedWireLen = 0, capturedRawLen = 0, capturedEncoding: string | undefined, capturedCt: string | undefined;
    const client = new JevClient((async (_url, init) => {
        capturedEncoding = readHeader(init?.headers, 'Content-Encoding');
        capturedCt = readHeader(init?.headers, 'Content-Type');
        capturedWireLen = Buffer.from(init!.body as Uint8Array).byteLength;
        const decoded = await decodeJevRequest(init);
        capturedRawLen = decoded.rawBytes.byteLength;
        assert.ok(decoded.parts.get('submitted')!.data.equals(compressibleImg));
        return okCompareResponse('jev-1.14.0', 0.9, 10);
    }) as typeof fetch, async () => { });

    await client.compare(compressibleImg, compressibleImg, baseOptions());
    assert.equal(capturedEncoding, 'zstd');
    assert.ok(capturedCt?.startsWith('multipart/form-data; boundary='));
    assert.ok(capturedWireLen < capturedRawLen, `expected compressed (${capturedWireLen}) < raw (${capturedRawLen})`);

    // 2. JSON text >= 1 KiB is zstd-compressed with Content-Type: application/json
    let textEncoding: string | undefined, textWireLen = 0, textRawLen = 0;
    const textClient = new JevClient((async (_url, init) => {
        textEncoding = readHeader(init?.headers, 'Content-Encoding');
        textWireLen = Buffer.from(init!.body as Uint8Array).byteLength;
        const decoded = await decodeJevRequest(init);
        textRawLen = decoded.rawBytes.byteLength;
        const answers = Object.fromEntries(Object.entries(decoded.request.questions as Record<string, any>).map(([k, q]) => [
            k,
            q.type === 'noul'
                ? { type: 'noul', noul: 0.2 }
                : { type: 'choice', choice: 'other', confidence: 1, probabilities: Object.fromEntries(Object.keys(q.criteria).map(c => [c, c === 'other' ? 1 : 0])) },
        ]));
        return Response.json({ model: 'jev-1.14.0', answers, usage: { input_tokens: 20, output_tokens: 0 } });
    }) as typeof fetch, async () => { });
    await textClient.analyzeText('hello world', structuredClone(TEXT_STARTERS[0]!.definition), baseOptions());
    assert.equal(textEncoding, 'zstd');
    assert.ok(textWireLen < textRawLen);

    // 3. Payload < 1 KiB stays uncompressed (no Content-Encoding header)
    let smallEncoding: string | undefined = 'unset';
    let smallRawLen = 0;
    let smallCompressed = true;
    const smallClient = new JevClient((async (_url, init) => {
        smallEncoding = readHeader(init?.headers, 'Content-Encoding');
        const decoded = await decodeJevRequest(init);
        smallRawLen = decoded.rawBytes.byteLength;
        smallCompressed = decoded.compressed;
        return okCompareResponse('typesafe/jev-1.14');
    }) as typeof fetch, async () => { });
    await smallClient.compare(Buffer.from('a'), Buffer.from('b'), baseOptions({ mode: 'semantic', gateway: 'openrouter' }));
    assert.ok(smallRawLen < JEV_ZSTD_THRESHOLD_BYTES, `expected raw payload (${smallRawLen}) < ${JEV_ZSTD_THRESHOLD_BYTES}`);
    assert.equal(smallCompressed, false);
    assert.equal(smallEncoding, undefined);

    // 4. compression: 'none' opt-out disables zstd
    let optOutEncoding: string | undefined = 'unset';
    const optOutClient = new JevClient((async (_url, init) => {
        optOutEncoding = readHeader(init?.headers, 'Content-Encoding');
        const decoded = await decodeJevRequest(init);
        assert.equal(decoded.compressed, false);
        return okCompareResponse();
    }) as typeof fetch, async () => { });
    await optOutClient.compare(compressibleImg, compressibleImg, baseOptions({ compression: 'none' }));
    assert.equal(optOutEncoding, undefined);

    // 5. JEV_ZSTD=0 kill switch disables zstd even if compression: 'zstd' is passed
    process.env.JEV_ZSTD = '0';
    await optOutClient.compare(compressibleImg, compressibleImg, baseOptions({ compression: 'zstd' }));
    assert.equal(optOutEncoding, undefined);
    delete process.env.JEV_ZSTD;

    // 6. JEV_COMPRESSION=0 kill switch also disables zstd
    process.env.JEV_COMPRESSION = '0';
    await optOutClient.compare(compressibleImg, compressibleImg, baseOptions());
    assert.equal(optOutEncoding, undefined);
    delete process.env.JEV_COMPRESSION;

    // 7. Incompressible high-entropy payload or larger compressed output falls back cleanly without Content-Encoding
    const highEntropy = randomBytes(4096);
    let fallbackEncoding: string | undefined = 'unset';
    const fallbackClient = new JevClient(
        (async (_url, init) => {
            fallbackEncoding = readHeader(init?.headers, 'Content-Encoding');
            const decoded = await decodeJevRequest(init);
            assert.equal(decoded.compressed, false);
            return okCompareResponse();
        }) as typeof fetch,
        async () => { },
        undefined,
        async (data) => Buffer.alloc(data.byteLength + 32, 0),
    );
    await fallbackClient.compare(highEntropy, highEntropy, baseOptions());
    assert.equal(fallbackEncoding, undefined);

    // 8. Missing runtime zstdCompress (returns null) or compressor error falls back cleanly without Content-Encoding
    for (const stub of [async () => null, async () => { throw new Error('zstd unavailable'); }]) {
        let enc: string | undefined = 'unset';
        const c = new JevClient((async (_url, init) => {
            enc = readHeader(init?.headers, 'Content-Encoding');
            return okCompareResponse();
        }) as typeof fetch, async () => { }, undefined, stub);
        await c.compare(compressibleImg, compressibleImg, baseOptions());
        assert.equal(enc, undefined);
    }
});

test('pre-flight 32 MiB request cap rejects oversized payloads with 413 before quota or network', async () => {
    let attempts = 0, httpCalls = 0;
    const client = new JevClient((async () => { httpCalls++; return okCompareResponse(); }) as typeof fetch, async () => { });

    // Direct compare > 32 MiB
    const over16MiB = Buffer.alloc(16 * 1024 * 1024 + 1024);
    await assert.rejects(
        client.compare(over16MiB, over16MiB, baseOptions({ onAttempt: async () => { attempts++; } })),
        (e: unknown) => e instanceof AppError && e.code === 'jev_payload_too_large' && e.status === 413,
    );
    assert.equal(attempts, 0);
    assert.equal(httpCalls, 0);

    // OpenRouter base64 expansion pushes a 25 MiB binary image over 32 MiB pre-flight
    const img25MiB = Buffer.alloc(25 * 1024 * 1024);
    await assert.rejects(
        client.compare(img25MiB, PNG, baseOptions({ gateway: 'openrouter', onAttempt: async () => { attempts++; } })),
        (e: unknown) => e instanceof AppError && e.code === 'jev_payload_too_large' && e.status === 413,
    );
    assert.equal(attempts, 0);
    assert.equal(httpCalls, 0);

    // encodeMultipart itself enforces 32 MiB cap
    assert.throws(
        () => encodeMultipart([{ name: 'a', data: over16MiB }, { name: 'b', data: over16MiB }]),
        (e: unknown) => e instanceof AppError && e.code === 'jev_payload_too_large' && e.status === 413,
    );

    // toOpenRouterPayload itself enforces 32 MiB cap
    assert.throws(
        () => toOpenRouterPayload(
            { model: 'jev-1.16.0', state: { submitted: 'id1' }, assets: { id1: { type: 'image', part: 'submitted' } }, questions: {} },
            [{ name: 'submitted', data: img25MiB, contentType: 'image/jpeg' }],
            'jev-1.16.0',
        ),
        (e: unknown) => e instanceof AppError && e.code === 'jev_payload_too_large' && e.status === 413,
    );
});

test('expanded 2 MiB response cap parses large (>128 KiB) responses and rejects responses >2 MiB', async () => {
    // 512 KiB valid response (> old 128 KiB cap, < 2 MiB cap) parses cleanly!
    const largeMeta = 'x'.repeat(512 * 1024);
    const largeClient = new JevClient((async () => Response.json({
        model: 'jev-1.16.0',
        answers: { match: { type: 'noul', noul: 0.67 } },
        usage: { input_tokens: 999, output_tokens: 0 },
        diagnostics: largeMeta,
    })) as typeof fetch, async () => { });
    const res = await largeClient.compare(PNG, PNG, baseOptions({ model: 'jev-1.16.0' }));
    assert.equal(res.probability, 0.67);
    assert.equal(res.inputTokens, 999);

    // > 2 MiB response is rejected cleanly and recorded as uncertain
    const oversized = Buffer.alloc(JEV_MAX_RESPONSE_BYTES + 1024, 0x20);
    const completions: { outcome: string; error: string | null }[] = [];
    const oversizedClient = new JevClient((async () => new Response(oversized, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
    })) as typeof fetch, async () => { });
    await assert.rejects(
        oversizedClient.compare(PNG, PNG, baseOptions({
            onComplete: async (_id, c) => { completions.push({ outcome: c.outcome, error: c.error }); },
        })),
        (e: unknown) => e instanceof AppError && e.code === 'jev_response_schema_invalid' && e.status === 502,
    );
    assert.equal(completions.length, 1);
    assert.equal(completions[0]?.outcome, 'uncertain');
});

test('full HTTP error taxonomy classifies 400/401/403/413/415/422/429/529/5xx with exact retry and throttle semantics', async () => {
    // classifyJevHttpError parses safe structured provider codes without leaking arbitrary strings
    assert.deepEqual(classifyJevHttpError(400, { error: { code: 'max_tokens_exceeded' } }), {
        code: 'jev_bad_request', httpStatus: 502, retryable: false, providerCode: 'max_tokens_exceeded',
    });
    assert.deepEqual(classifyJevHttpError(400, { code: 'invalid_utf8' }), {
        code: 'jev_bad_request', httpStatus: 502, retryable: false, providerCode: 'invalid_utf8',
    });
    assert.deepEqual(classifyJevHttpError(400, { error: { code: 'raw_untrusted_secret_text' } }), {
        code: 'jev_bad_request', httpStatus: 502, retryable: false,
    });

    // Non-retryable 4xx statuses must execute exactly ONCE with exact AppError code & status
    const nonRetryable: Array<[number, string, number]> = [
        [400, 'jev_bad_request', 502],
        [401, 'jev_authentication_failed', 503],
        [403, 'jev_authentication_failed', 503],
        [413, 'jev_payload_too_large', 413],
        [415, 'jev_unsupported_media_type', 502],
        [422, 'jev_unprocessable_entity', 502],
    ];
    for (const [status, expectedCode, expectedHttpStatus] of nonRetryable) {
        let calls = 0;
        const c = new JevClient((async () => {
            calls++;
            return Response.json({ error: { code: 'max_tokens_exceeded' }, usage: { input_tokens: 5 } }, { status });
        }) as typeof fetch, async () => { assert.fail(`must not retry HTTP ${status}`); });
        await assert.rejects(
            c.compare(PNG, PNG, baseOptions()),
            (e: unknown) => e instanceof AppError && e.code === expectedCode && e.status === expectedHttpStatus,
            `HTTP ${status} -> ${expectedCode}`,
        );
        assert.equal(calls, 1, `HTTP ${status} must not retry`);
    }

    // 403 applies 60s throttle delay on endpoint-scoped key
    const durable403 = new MemoryDurable();
    const throttle403 = new Throttle(durable403);
    const before403 = Date.now();
    const client403 = new JevClient((async () => new Response('{}', { status: 403 })) as typeof fetch, async () => { }, throttle403);
    await assert.rejects(
        client403.compare(PNG, PNG, baseOptions({ endpoint: JEV_US_ENDPOINT })),
        (e: unknown) => e instanceof AppError && e.code === 'jev_authentication_failed',
    );
    const row403 = await durable403.get('rate:' + jevThrottleScope(API_KEY, JEV_US_ENDPOINT));
    assert.ok(row403 && row403.due >= before403 + 55_000 && row403.due <= before403 + 65_000);

    // 529 overloaded retries without throttle and succeeds on recovery, or throws jev_overloaded on exhaustion
    let calls529 = 0;
    const sleeps529: number[] = [];
    const recover529 = new JevClient((async () => {
        calls529++;
        if (calls529 === 1) return Response.json({ retry_after: 0 }, { status: 529 });
        return okCompareResponse('jev-1.14.0', 0.81, 30);
    }) as typeof fetch, async (ms) => { sleeps529.push(ms); });
    const recovered = await recover529.compare(PNG, PNG, baseOptions());
    assert.equal(recovered.probability, 0.81);
    assert.equal(calls529, 2);
    assert.deepEqual(sleeps529, [0]);

    let exhausted529Calls = 0;
    const exhaust529 = new JevClient((async () => {
        exhausted529Calls++;
        return new Response('{}', { status: 529, headers: { 'retry-after': '0' } });
    }) as typeof fetch, async () => { });
    await assert.rejects(
        exhaust529.compare(PNG, PNG, baseOptions()),
        (e: unknown) => e instanceof AppError && e.code === 'jev_overloaded' && e.status === 503,
    );
    assert.equal(exhausted529Calls, 3);

    // 529 with Throttle delays endpoint scope and throws Deferred('jev_overloaded')
    const durable529 = new MemoryDurable();
    const throttle529 = new Throttle(durable529);
    const throttled529 = new JevClient((async () => new Response('{}', { status: 529, headers: { 'retry-after': '15' } })) as typeof fetch, async () => { assert.fail('must not sleep'); }, throttle529);
    await assert.rejects(
        throttled529.compare(PNG, PNG, baseOptions()),
        (e: unknown) => e instanceof Deferred && e.code === 'jev_overloaded',
    );

    // 429 and 500/502/503/504 all retry up to 3 attempts when no throttle is attached
    for (const status of [429, 500, 502, 503, 504]) {
        let calls = 0;
        const c = new JevClient((async () => {
            calls++;
            return new Response('{}', { status, headers: { 'retry-after': '0' } });
        }) as typeof fetch, async () => { });
        await assert.rejects(
            c.compare(PNG, PNG, baseOptions()),
            (e: unknown) => e instanceof AppError && e.code === `jev_http_${status}` && e.status === 503,
        );
        assert.equal(calls, 3, `HTTP ${status} should attempt 3 times`);
    }

    // 429 with Retry-After > 30s defers immediately without sleeping
    let longRetryCalls = 0;
    const longRetryClient = new JevClient((async () => {
        longRetryCalls++;
        return new Response('{}', { status: 429, headers: { 'retry-after': '45' } });
    }) as typeof fetch, async () => { assert.fail('must not sleep >30s'); });
    await assert.rejects(
        longRetryClient.compare(PNG, PNG, baseOptions()),
        (e: unknown) => e instanceof AppError && !(e instanceof Deferred) && e.code === 'jev_rate_limit_deferred' && e.status === 503,
    );
    assert.equal(longRetryCalls, 1);
});

test('isJevCredentialError cleanly separates non-auth client/payload/schema errors from credential and provider health failures', () => {
    const nonCredentialErrors: unknown[] = [
        new AppError('jev_bad_request', 502),
        new AppError('jev_payload_too_large', 413),
        new AppError('jev_unsupported_media_type', 502),
        new AppError('jev_unprocessable_entity', 502),
        new AppError('jev_invalid_endpoint', 400),
        new AppError('jev_response_schema_invalid', 502),
        new AppError('jev_model_mismatch', 502),
        new AppError('jev_usage_schema_invalid', 502),
        new AppError('jev_non_finite_number', 400),
        new AppError('jev_http_400', 502),
        new AppError('jev_http_404', 502),
        new Deferred(Date.now() + 5000, 'jev_rate_limit_deferred'),
        new Deferred(Date.now() + 5000, 'jev_overloaded'),
        new Deferred(Date.now() + 5000, 'jev_retry_deferred'),
        new AppError('usage_accounting_unavailable', 503),
        new Error('generic error'),
        null,
        undefined,
    ];
    for (const err of nonCredentialErrors) {
        assert.equal(isJevCredentialError(err), false, `expected false for ${String(err)}`);
    }

    const credentialHealthErrors: unknown[] = [
        new AppError('jev_authentication_failed', 503),
        new AppError('jev_network_error', 503),
        new AppError('jev_overloaded', 503),
        new AppError('jev_unavailable', 503),
        new AppError('jev_http_500', 503),
        new AppError('jev_http_502', 503),
        new AppError('jev_http_503', 503),
        new AppError('jev_http_504', 503),
        new AppError('jev_http_429', 503),
        new AppError('jev_rate_limit_deferred', 503),
    ];
    for (const err of credentialHealthErrors) {
        assert.equal(isJevCredentialError(err), true, `expected true for ${String(err)}`);
    }
});

test('assertFiniteJsonNumbers, parseJev, and JevClient reject non-finite numbers fail-closed', async () => {
    const shared = { a: 0, b: -0, c: 1.5, d: [1, 2, null, 'ok', true] };
    assert.doesNotThrow(() => assertFiniteJsonNumbers({ left: shared, right: shared }));

    for (const bad of [
        NaN,
        Infinity,
        -Infinity,
        { nested: { value: NaN } },
        [1, 2, { x: Infinity }],
        { boxed: new Number(NaN) },
        { boxedInf: new Number(-Infinity) },
    ]) {
        assert.throws(() => assertFiniteJsonNumbers(bad), (e: unknown) => e instanceof AppError && e.code === 'jev_non_finite_number');
    }

    // Cyclic reference rejected cleanly without stack overflow
    const cyclic: Record<string, unknown> = { ok: 1 };
    cyclic.self = cyclic;
    assert.throws(() => assertFiniteJsonNumbers(cyclic), (e: unknown) => e instanceof AppError && e.code === 'jev_non_finite_number');

    // parseJev rejects non-finite numbers in auxiliary numeric fields too
    assert.throws(
        () => parseJev({
            model: 'jev-1.16.0',
            answers: { match: { type: 'noul', noul: 0.5 } },
            usage: { input_tokens: 10, output_tokens: Infinity },
        }, 'jev-1.16.0'),
        (e: unknown) => e instanceof AppError && e.code === 'jev_response_schema_invalid' && e.status === 502,
    );

    // JSON overflow (1e309 -> Infinity under JSON.parse) rejected fail-closed in JevClient responses!
    const overflowJson = '{"model":"jev-1.16.0","answers":{"match":{"type":"noul","noul":0.5}},"usage":{"input_tokens":10},"extra":1e309}';
    const overflowClient = new JevClient((async () => new Response(overflowJson, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
    })) as typeof fetch, async () => { });
    await assert.rejects(
        overflowClient.compare(PNG, PNG, baseOptions({ model: 'jev-1.16.0' })),
        (e: unknown) => e instanceof AppError && e.code === 'jev_response_schema_invalid' && e.status === 502,
    );

    // toOpenRouterPayload rejects non-finite numeric fields in outgoing requests before JSON.stringify could coerce them to null
    assert.throws(
        () => toOpenRouterPayload({ model: 'jev-1.16.0', state: { bad: NaN }, questions: {} }, [], 'jev-1.16.0'),
        (e: unknown) => e instanceof AppError && e.code === 'jev_non_finite_number',
    );
});
