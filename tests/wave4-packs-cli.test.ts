import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { AppError, baseRecord, type Audit, type ReferenceImage, type RoleGrant } from '../shared/domain.js';
import { createHttp } from '../server/http.js';
import { normalize, NORMALIZATION_HASH_VERSION } from '../server/images.js';
import { canonical as onboardingCanonical } from '../server/onboarding.js';
import { starterPack } from '../server/pack-starters.js';
import { Packs, canonical as packsCanonical, exportPack, validatePack } from '../server/packs.js';
import { ADMIN, BOT, CHANNEL, G, G2, PNG, ROLE, fixture, rule } from './helpers.js';

const execFileAsync = promisify(execFile);
const ORIGIN = 'http://localhost:3000';
const sha256Hex = (buf: Buffer | string) => createHash('sha256').update(buf).digest('hex');

async function assertRejectsAppError(promise: Promise<unknown>, code: string, status?: number) {
    await assert.rejects(promise, (err: unknown) => {
        assert.ok(err instanceof AppError, `Expected AppError(${code}), got ${String(err)}`);
        assert.equal(err.code, code);
        if (status !== undefined)
            assert.equal(err.status, status);
        return true;
    });
}

async function httpSetup(t: TestContext) {
    const f = await fixture(t);
    const config = { port: 3000, production: false, publicOrigin: ORIGIN, clientId: G, clientSecret: 'fake-secret', botToken: 'fake-token', databaseUrl: 'not-used', masterKey: 'not-used', objectDir: 'not-used', model: 'jev-1.14.0', apiOnly: true };
    const server = createHttp(f.services, config, process.cwd());
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const address = server.address() as { port: number };
    const base = `http://127.0.0.1:${address.port}`;
    t.after(() => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }));
    const request = async (path: string, method = 'GET', body?: unknown, session?: string) => {
        const response = await fetch(base + path, {
            method,
            headers: { Origin: ORIGIN, ...(session ? { Authorization: `Bearer ${session}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const raw = await response.text();
        let data: any;
        try { data = JSON.parse(raw); } catch { data = raw; }
        return { status: response.status, data, raw };
    };
    const login = async (code = 'admin-code') => {
        const start = await request('/api/auth/start', 'POST', {});
        return request('/api/auth/exchange', 'POST', { code, nonce: start.data.nonce, guildId: G });
    };
    return { ...f, request, login };
}

// --- Issue #82: canonical() undefined handling & O(N) performance ---

test('#82 canonical() in packs.ts and onboarding.ts skips undefined properties, maps undefined array elements to null, and runs O(N) on deeply nested large payloads', async (t) => {
    for (const fn of [packsCanonical, onboardingCanonical]) {
        assert.equal(fn(undefined), 'null');
        assert.equal(fn({ b: 2, skip: undefined, a: 1 }), '{"a":1,"b":2}');
        assert.equal(fn([1, undefined, { z: 3, u: undefined, a: 4 }]), '[1,null,{"a":4,"z":3}]');
        assert.equal(fn({ B: 1, a: 2, A: 3 }), '{"A":3,"B":1,"a":2}'); // deterministic UTF-16 sort
    }

    // Preview + apply must not throw SyntaxError when ImportOptions has explicit undefined fields
    const f = await fixture(t);
    const p = await starterPack(process.cwd(), 'custom-template');
    const packs = new Packs(f.services);
    const opts = { policy: undefined, restoreDeleted: undefined, choices: undefined, mappings: undefined };
    const preview = await packs.preview(G, ADMIN, p, opts);
    assert.ok(preview.token.includes('.'));
    const applied = await packs.apply(G, ADMIN, p, opts, preview.token);
    assert.equal(applied.added, 2);

    // Performance check: 16-level deep payload containing ~8 MB of leaf strings.
    // Old recursive JSON.parse(canonical(...)) churned ~128+ MB synchronously; O(N) single stringify stays fast.
    let nested: Record<string, unknown> = { blob: 'A'.repeat(4 * 1024 * 1024), second: 'B'.repeat(4 * 1024 * 1024), omit: undefined };
    for (let depth = 0; depth < 16; depth++)
        nested = { z: depth, child: nested, a: undefined };
    const t0 = performance.now();
    const out = packsCanonical(nested);
    const elapsedMs = performance.now() - t0;
    assert.ok(out.length > 8 * 1024 * 1024);
    assert.ok(!out.includes('"omit"'));
    assert.ok(!out.includes('"a"'));
    assert.ok(elapsedMs < 1500, `canonical() took ${elapsedMs.toFixed(1)} ms on 8MB nested payload`);
});

// --- Issue #82: normalized JPEG integrity & exact_hash round-trip ---

test('#82 validatePack preserves exact_hash round-trip on genuine normalized photographic assets and rejects tampered normalized JPEGs', async (t) => {
    const f = await fixture(t);
    const rawPhoto = await readFile(join(process.cwd(), 'data/scams/images/scam_03_cbd96b7f.jpg'));
    const normalizedPhoto = await normalize(rawPhoto);
    const reencoded = await normalize(normalizedPhoto.bytes);
    // Confirm the photographic test asset genuinely changes hash if blindly re-encoded
    assert.notEqual(normalizedPhoto.sha256, reencoded.sha256);

    // Store normalized photo in source guild with hashVersion set, export, and import into destination guild
    const ref: ReferenceImage = {
        ...baseRecord(G, randomUUID()),
        name: 'Scam photo',
        groupId: null,
        enabled: true,
        objectKey: await f.objects.put(G, normalizedPhoto),
        sha256: normalizedPhoto.sha256,
        hashVersion: NORMALIZATION_HASH_VERSION,
        bytes: normalizedPhoto.bytes.length,
        width: 768,
        height: 768,
        createdBy: ADMIN,
    };
    await f.store.put('images', ref, 0);
    const exported = await exportPack(f.services, G, { components: [{ kind: 'images', id: ref.id }] }, ADMIN);
    assert.equal(exported.assets.length, 1);
    assert.equal(exported.assets[0]!.normalized, NORMALIZATION_HASH_VERSION);

    // Validate preserves exact normalized bytes and sha256 so exact_hash still matches on raw upload
    const validated = await validatePack(exported);
    const validatedImg = validated.images.get(exported.assets[0]!.id)!;
    assert.equal(validatedImg.sha256, normalizedPhoto.sha256);
    assert.deepEqual(validatedImg.bytes, normalizedPhoto.bytes);

    // Re-importing into source guild adopts existing reference without duplicating
    const packs = new Packs(f.services);
    const rePreview = await packs.preview(G, ADMIN, exported);
    const reApplied = await packs.apply(G, ADMIN, exported, {}, rePreview.token);
    assert.equal(reApplied.added, 0);

    // Importing into a clean destination guild preserves exact_hash matching against rawPhoto
    const dest = await fixture(t);
    const destPacks = new Packs(dest.services);
    const destPreview = await destPacks.preview(G, ADMIN, exported);
    const destApplied = await destPacks.apply(G, ADMIN, exported, {}, destPreview.token);
    assert.equal(destApplied.added, 1);
    const importedRef = (await dest.store.all<ReferenceImage>('images', G)).find(r => r.name === 'Scam photo')!;
    assert.equal(importedRef.sha256, normalizedPhoto.sha256);
    assert.equal(importedRef.hashVersion, NORMALIZATION_HASH_VERSION);

    // Build tampered normalized variants claiming normalized: NORMALIZATION_HASH_VERSION
    const base = normalizedPhoto.bytes;
    const tamperedVariants: [string, Buffer][] = [
        ['trailing bytes after EOI', Buffer.concat([base, Buffer.from('SMUGGLED_PAYLOAD')])],
        ['duplicate EOI with trailing payload', Buffer.concat([base, Buffer.from('HIDDEN'), Buffer.from([0xff, 0xd9])])],
        ['hidden bytes inside SOS before EOI', Buffer.concat([base.subarray(0, base.length - 2), Buffer.from('HIDDEN_IN_SCAN'), base.subarray(base.length - 2)])],
        ['JPEG COM marker', Buffer.concat([base.subarray(0, 2), Buffer.from([0xff, 0xfe, 0x00, 0x08, 0x73, 0x65, 0x63, 0x72, 0x65, 0x74]), base.subarray(2)])],
        ['JPEG APP1 EXIF marker', Buffer.concat([base.subarray(0, 2), Buffer.from([0xff, 0xe1, 0x00, 0x08, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00]), base.subarray(2)])],
        ['FF marker stuffing', Buffer.concat([base.subarray(0, 2), Buffer.from([0xff]), base.subarray(2)])],
        ['progressive JPEG', await sharp(rawPhoto).rotate().resize(768, 768, { fit: 'contain', background: '#ffffff' }).flatten({ background: '#ffffff' }).jpeg({ quality: 90, progressive: true }).toBuffer()],
        ['non-q90 quality 80', await sharp(rawPhoto).rotate().resize(768, 768, { fit: 'contain', background: '#ffffff' }).flatten({ background: '#ffffff' }).jpeg({ quality: 80, progressive: false }).toBuffer()],
        ['non-q90 quality 95', await sharp(rawPhoto).rotate().resize(768, 768, { fit: 'contain', background: '#ffffff' }).flatten({ background: '#ffffff' }).jpeg({ quality: 95, progressive: false }).toBuffer()],
        ['4:4:4 chroma subsampling', await sharp(rawPhoto).rotate().resize(768, 768, { fit: 'contain', background: '#ffffff' }).flatten({ background: '#ffffff' }).jpeg({ quality: 90, progressive: false, chromaSubsampling: '4:4:4' }).toBuffer()],
        ['wrong dimensions 512x512', await sharp(rawPhoto).resize(512, 512).jpeg({ quality: 90, progressive: false }).toBuffer()],
        ['PNG claiming normalized', await sharp(rawPhoto).resize(768, 768).png().toBuffer()],
    ];

    for (const [label, tampered] of tamperedVariants) {
        const badPack = structuredClone(exported);
        badPack.assets[0] = {
            id: badPack.assets[0]!.id,
            sha256: sha256Hex(tampered),
            base64: tampered.toString('base64'),
            normalized: NORMALIZATION_HASH_VERSION,
        };
        await assertRejectsAppError(validatePack(badPack), 'invalid_normalized_asset', 400);
        // Without the normalized claim, non-canonical JPEG input is cleanly re-normalized instead of persisting raw bytes
        if (label === 'trailing bytes after EOI') {
            const unnormalizedPack = structuredClone(exported);
            unnormalizedPack.assets[0] = {
                id: unnormalizedPack.assets[0]!.id,
                sha256: sha256Hex(tampered),
                base64: tampered.toString('base64'),
            };
            const clean = await validatePack(unnormalizedPack);
            const cleanImg = clean.images.get(unnormalizedPack.assets[0]!.id)!;
            assert.notEqual(cleanImg.sha256, sha256Hex(tampered));
            assert.ok(!cleanImg.bytes.includes(Buffer.from('SMUGGLED_PAYLOAD')));
        }
    }

    // Confirm server/packs.ts no longer imports sharp directly
    const packsSource = await readFile(join(process.cwd(), 'server/packs.ts'), 'utf8');
    assert.ok(!/from\s+['"]sharp['"]/.test(packsSource), 'server/packs.ts must not import sharp directly');
});

// --- Issue #82: duplicate role grants, order-insensitive capability sets, non-text channel rejection ---

test('#82 rejects duplicate pack/mapped role grants, compares capability sets order-insensitively, and restricts mapped channels to types 0 and 5', async (t) => {
    const f = await fixture(t);
    const ROLE2 = '100000000000000032';
    const ANNOUNCEMENT_CH = '100000000000000022';
    const CATEGORY_CH = '100000000000000023';
    const VOICE_CH = '100000000000000024';
    const FORUM_CH = '100000000000000025';
    f.discord.members.set(BOT, { guildId: G, userId: BOT, owner: false, administrator: false, roles: [] });
    f.discord.metadata = async () => ({
        name: 'Test server',
        roles: [
            { id: G, name: '@everyone', position: 0, permissions: '0' },
            { id: ROLE, name: 'Mod A', position: 1, permissions: '0' },
            { id: ROLE2, name: 'Mod B', position: 2, permissions: '0' },
        ],
        channels: [
            { id: CHANNEL, name: 'images', type: 0, guild_id: G },
            { id: ANNOUNCEMENT_CH, name: 'alerts', type: 5, guild_id: G },
            { id: CATEGORY_CH, name: 'Moderation Category', type: 4, guild_id: G },
            { id: VOICE_CH, name: 'Voice Room', type: 2, guild_id: G },
            { id: FORUM_CH, name: 'Forum Channel', type: 15, guild_id: G },
        ],
    });

    const basePack = await exportPack(f.services, G, { complete: true }, ADMIN);
    const packs = new Packs(f.services);

    // 1. Duplicate role ID inside policy.grants rejected at validatePack
    const dupInPack = structuredClone(basePack);
    dupInPack.policy!.bindings = [{ id: 'role-one', kind: 'role', purpose: 'delegated permissions' }];
    dupInPack.policy!.grants = [
        { role: 'role-one', capabilities: ['rules.view'] },
        { role: 'role-one', capabilities: ['images.view'] },
    ];
    await assertRejectsAppError(validatePack(dupInPack), 'duplicate_role_grant', 400);

    // 2. Two distinct pack roles mapped to the SAME destination Discord role rejected before apply
    const dupMappedPack = structuredClone(basePack);
    dupMappedPack.policy!.bindings = [
        { id: 'role-one', kind: 'role', purpose: 'delegated permissions' },
        { id: 'role-two', kind: 'role', purpose: 'delegated permissions' },
    ];
    dupMappedPack.policy!.grants = [
        { role: 'role-one', capabilities: ['rules.view'] },
        { role: 'role-two', capabilities: ['images.view'] },
    ];
    await assertRejectsAppError(
        packs.preview(G, ADMIN, dupMappedPack, { policy: true, mappings: { 'role-one': ROLE, 'role-two': ROLE } }),
        'duplicate_role_grant_mapping',
        400,
    );

    // Mapping to distinct destination roles succeeds and persists deduplicated sorted capabilities
    dupMappedPack.policy!.grants = [
        { role: 'role-one', capabilities: ['rules.view', 'images.view', 'rules.view'] },
        { role: 'role-two', capabilities: ['logs.view'] },
    ];
    const distinctOpts = { policy: true, mappings: { 'role-one': ROLE, 'role-two': ROLE2 } };
    const distinctPreview = await packs.preview(G, ADMIN, dupMappedPack, distinctOpts);
    assert.deepEqual(distinctPreview.grants[0]!.capabilities, ['images.view', 'rules.view']);
    await packs.apply(G, ADMIN, dupMappedPack, distinctOpts, distinctPreview.token);
    const savedGrants = await f.store.all<RoleGrant>('grants', G);
    assert.deepEqual(savedGrants.find(g => g.roleId === ROLE)!.capabilities, ['images.view', 'rules.view']);
    assert.deepEqual(savedGrants.find(g => g.roleId === ROLE2)!.capabilities, ['logs.view']);

    // 3. Order-insensitive & deduplicated capability comparison: reversed order + duplicate is NOT a conflict
    const reorderedPack = structuredClone(basePack);
    reorderedPack.policy!.bindings = [{ id: 'role-one', kind: 'role', purpose: 'delegated permissions' }];
    reorderedPack.policy!.grants = [{ role: 'role-one', capabilities: ['rules.view', 'images.view', 'images.view'] }];
    const reorderedOpts = { policy: true, mappings: { 'role-one': ROLE } };
    const reorderedPreview = await packs.preview(G, ADMIN, reorderedPack, reorderedOpts);
    assert.equal(reorderedPreview.grants[0]!.status, 'keep existing');
    await packs.apply(G, ADMIN, reorderedPack, reorderedOpts, reorderedPreview.token);

    // Genuine capability difference still reports conflict and blocks apply
    const conflictPack = structuredClone(reorderedPack);
    conflictPack.policy!.grants = [{ role: 'role-one', capabilities: ['rules.view'] }];
    const conflictPreview = await packs.preview(G, ADMIN, conflictPack, reorderedOpts);
    assert.match(conflictPreview.grants[0]!.status, /conflict/);
    await assertRejectsAppError(
        packs.apply(G, ADMIN, conflictPack, reorderedOpts, conflictPreview.token),
        'grant_conflict_keep_destination',
        400,
    );

    // 4. Channel mapping restricted to text (0) and announcement (5) channels
    const channelPack = structuredClone(basePack);
    channelPack.policy!.bindings = [{ id: 'channel-one', kind: 'channel', purpose: 'channels' }];
    channelPack.policy!.settings.channels = ['channel-one'];
    for (const invalidChannel of [CATEGORY_CH, VOICE_CH, FORUM_CH]) {
        await assertRejectsAppError(
            packs.preview(G, ADMIN, channelPack, { policy: true, mappings: { 'channel-one': invalidChannel } }),
            'destination_mapping_required',
            400,
        );
    }
    // Announcement channel (type 5) and text channel (type 0) are both accepted
    for (const validChannel of [CHANNEL, ANNOUNCEMENT_CH]) {
        const okPreview = await packs.preview(G, ADMIN, channelPack, { policy: true, mappings: { 'channel-one': validChannel } });
        assert.ok(okPreview.token);
    }
});

// --- Issue #82: exportPack actor audit (direct + HTTP) ---

test('#82 exportPack records exporting actor in pack.exported audit via API and defaults to system when omitted', async (t) => {
    const f = await httpSetup(t);
    const seen = new Set<string>();
    const nextExportAudit = async () => {
        const added = (await f.store.all<Audit>('audit', G)).filter(a => a.event === 'pack.exported' && !seen.has(a.id));
        assert.equal(added.length, 1);
        seen.add(added[0]!.id);
        return added[0]!;
    };
    await exportPack(f.services, G, { complete: true });
    assert.equal((await nextExportAudit()).actor, 'system');

    await exportPack(f.services, G, { complete: true }, ADMIN);
    assert.equal((await nextExportAudit()).actor, ADMIN);

    const login = await f.login('admin-code');
    assert.equal(login.status, 200);
    const res = await f.request(`/api/g/${G}/packs/export`, 'POST', { complete: true }, login.data.sessionToken);
    assert.equal(res.status, 200);
    assert.equal((await nextExportAudit()).actor, ADMIN);
});

// --- Issue #82: starterPack caching, mutation isolation, and dynamic sampleCount ---

test('#82 starterPack caches payloads per (root, id), isolates caller mutations, and derives sampleCount from pack.assets.length', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'typecheck-starter-cache-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, 'data/scams/images'), { recursive: true });
    const img1 = PNG;
    const img2 = await sharp({ create: { width: 2, height: 2, channels: 3, background: { r: 255, g: 0, b: 0 } } }).png().toBuffer();
    await writeFile(join(root, 'data/scams/images/scam_01_alpha.png'), img1);
    await writeFile(join(root, 'data/scams/images/scam_02_beta.png'), img2);
    await writeFile(join(root, 'data/scams/manifest.json'), JSON.stringify({
        images: [
            { file: 'images/scam_01_alpha.png', sha256: sha256Hex(img1), bytes: img1.length },
            { file: 'images/scam_02_beta.png', sha256: sha256Hex(img2), bytes: img2.length },
        ],
    }));

    const [first, concurrent] = await Promise.all([
        starterPack(root, 'reviewed-scam-references'),
        starterPack(root, 'reviewed-scam-references'),
    ]);
    assert.equal(first.assets.length, 2);
    assert.deepEqual(first, concurrent);
    assert.notEqual(first, concurrent);
    const humanEvidence = first.evidence.find(e => e.kind === 'human_review')!;
    assert.equal(humanEvidence.details.sampleCount, 2);

    // Mutate returned copy and remove backing disk files; cache must still serve an intact clone
    first.version = 'mutated-version';
    first.assets.pop();
    first.components.length = 0;
    await rm(join(root, 'data'), { recursive: true, force: true });

    const second = await starterPack(root, 'reviewed-scam-references');
    assert.equal(second.version, '1.0.0');
    assert.equal(second.assets.length, 2);
    assert.equal(second.components.length, 3); // 1 group + 2 images
    assert.equal(second.evidence.find(e => e.kind === 'human_review')!.details.sampleCount, 2);

    // Repository starter pack still matches actual asset count (33)
    const repoStarter = await starterPack(process.cwd(), 'reviewed-scam-references');
    assert.equal(repoStarter.assets.length, 33);
    assert.equal(repoStarter.evidence.find(e => e.kind === 'human_review')!.details.sampleCount, repoStarter.assets.length);
});

// --- Issue #94: evaluate-cli.ts hardening ---

const EVALUATE_CLI = fileURLToPath(new URL('../server/evaluate-cli.js', import.meta.url));
const CONTENT_EVALUATE_CLI = fileURLToPath(new URL('../server/content-evaluate-cli.js', import.meta.url));

test('#94 evaluate-cli validates JEV_MODEL, enforces path containment, allows ..sample.png, rejects null/non-string entries, hashes initial manifest bytes (no TOCTOU), and caps attempts cleanly at 1000', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'jev-eval-cli-hardening-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, 'outside.png'), PNG);
    const work = join(dir, 'work');
    await mkdir(work);
    await writeFile(join(work, '..sample.png'), PNG);
    await writeFile(join(work, 'sample.png'), PNG);

    const mockPath = join(work, 'mock.mjs');
    await writeFile(mockPath, `
        import { writeFileSync } from 'node:fs';
        import { zstdDecompressSync } from 'node:zlib';
        async function readReq(init) {
            if (init.body instanceof FormData) return JSON.parse(await init.body.get('request').text());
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
        let calls = 0;
        globalThis.fetch = async (url, init) => {
            calls++;
            if (process.env.MUTATE_MANIFEST_PATH && calls === 1) {
                writeFileSync(process.env.MUTATE_MANIFEST_PATH, '[{"mutated":true}]');
            }
            const q = await readReq(init);
            return Response.json({ model: q.model, answers: { match: { type: 'noul', noul: 0.95 } }, usage: { input_tokens: 1 } });
        };
    `);

    const runCli = (manifestFile: string, extraEnv: Record<string, string> = {}) =>
        execFileAsync(process.execPath, ['--import', pathToFileURL(mockPath).href, EVALUATE_CLI, manifestFile], {
            cwd: work,
            env: { ...process.env, TYPESAFE_EVAL_KEY: 'offline-eval-key', ...extraEnv },
        });

    // 1. Reject unpinned JEV_MODEL
    const validManifest = join(work, 'valid.json');
    const validManifestText = JSON.stringify([
        { id: 'dotdot-file', reference: '..sample.png', sample: '..sample.png', mode: 'exact', expected: true, threshold: 0.5 },
    ]);
    await writeFile(validManifest, validManifestText);
    await assert.rejects(runCli(validManifest, { JEV_MODEL: 'jev-latest' }), /pin_versioned_jev_model/);

    // 2. Legitimate ..sample.png succeeds AND manifestSha256 hashes initial bytes even if manifest changes mid-run (TOCTOU)
    await runCli(validManifest, { MUTATE_MANIFEST_PATH: validManifest });
    const okResult = JSON.parse(await readFile(join(work, 'evaluation-results.json'), 'utf8'));
    assert.equal(okResult.failure, null);
    assert.equal(okResult.results.length, 1);
    assert.equal(okResult.results[0].id, 'dotdot-file');
    assert.equal(okResult.manifestSha256, sha256Hex(validManifestText));
    assert.notEqual(okResult.manifestSha256, sha256Hex('[{"mutated":true}]'));

    // 3. Path traversal in reference / sample rejected cleanly
    for (const [label, entry] of [
        ['parent traversal', { id: 'p1', reference: '../outside.png', sample: 'sample.png', mode: 'exact', expected: true, threshold: 0.5 }],
        ['sample traversal', { id: 'p2', reference: 'sample.png', sample: '../outside.png', mode: 'exact', expected: true, threshold: 0.5 }],
        ['absolute path', { id: 'p3', reference: join(dir, 'outside.png'), sample: 'sample.png', mode: 'exact', expected: true, threshold: 0.5 }],
        ['dot-dot dir', { id: 'p4', reference: '..', sample: 'sample.png', mode: 'exact', expected: true, threshold: 0.5 }],
        ['root dir dot', { id: 'p5', reference: '.', sample: 'sample.png', mode: 'exact', expected: true, threshold: 0.5 }],
    ] as const) {
        const m = join(work, 'traversal.json');
        await writeFile(m, JSON.stringify([entry]));
        await assert.rejects(runCli(m));
        const res = JSON.parse(await readFile(join(work, 'evaluation-results.json'), 'utf8'));
        assert.equal(res.failure, 'case_path_escapes_manifest_root', label);
    }

    // 4. Non-string paths and null entries fail with AppError codes (never raw TypeError / internal_error)
    const nonStringManifest = join(work, 'non-string.json');
    await writeFile(nonStringManifest, JSON.stringify([{ id: 'ns', reference: 123, sample: 'sample.png', mode: 'exact', expected: true, threshold: 0.5 }]));
    await assert.rejects(runCli(nonStringManifest));
    assert.equal(JSON.parse(await readFile(join(work, 'evaluation-results.json'), 'utf8')).failure, 'invalid_case');

    const nullEntryManifest = join(work, 'null-entry.json');
    await writeFile(nullEntryManifest, JSON.stringify([null]));
    await assert.rejects(runCli(nullEntryManifest));
    assert.equal(JSON.parse(await readFile(join(work, 'evaluation-results.json'), 'utf8')).failure, 'object_required');

    // 5. Attempt bound checks attempts < 1000 BEFORE incrementing (never reports 1001)
    const retryMock = join(work, 'retry-mock.mjs');
    await writeFile(retryMock, `
        import { zstdDecompressSync } from 'node:zlib';
        async function readReq(init) {
            if (init.body instanceof FormData) return JSON.parse(await init.body.get('request').text());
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
        let calls = 0;
        globalThis.fetch = async (url, init) => {
            calls++;
            // Trigger 2 fast retries per compare() so 167 cases with secondVerification reach 1001 attempts quickly
            if (calls % 3 !== 0) return new Response('{}', { status: 503, headers: { 'Retry-After': '0' } });
            const q = await readReq(init);
            return Response.json({ model: q.model, answers: { match: { type: 'noul', noul: 0.99 } }, usage: { input_tokens: 1 } });
        };
    `);
    const limitManifest = join(work, 'limit.json');
    await writeFile(limitManifest, JSON.stringify(Array.from({ length: 167 }, (_, i) => ({
        id: 'case-' + i,
        reference: 'sample.png',
        sample: 'sample.png',
        mode: 'exact',
        expected: true,
        threshold: 0.5,
        secondVerification: true,
    }))));
    await assert.rejects(execFileAsync(process.execPath, ['--import', pathToFileURL(retryMock).href, EVALUATE_CLI, limitManifest], {
        cwd: work,
        env: { ...process.env, TYPESAFE_EVAL_KEY: 'offline-eval-key' },
    }));
    const limitResult = JSON.parse(await readFile(join(work, 'evaluation-results.json'), 'utf8'));
    assert.equal(limitResult.failure, 'evaluation_call_limit');
    assert.equal(limitResult.attempts, 1000);
    assert.equal(limitResult.usageAttempts.length, 1000);
});

// --- Issue #94: content-evaluate-cli.ts hardening ---

test('#94 content-evaluate-cli validates object(c) before c.id, accepts ..sample.png, blocks path traversal, and validates JEV_MODEL', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'jev-content-cli-hardening-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, 'outside.png'), PNG);
    const work = join(dir, 'work');
    await mkdir(work);
    await writeFile(join(work, '..sample.png'), PNG);

    const mockPath = join(work, 'content-mock.mjs');
    await writeFile(mockPath, `
        import { zstdDecompressSync } from 'node:zlib';
        async function readReq(init) {
            if (init.body instanceof FormData) return JSON.parse(await init.body.get('request').text());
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
        globalThis.fetch = async (url, init) => {
            const q = await readReq(init);
            const answers = Object.fromEntries(Object.entries(q.questions).map(([k, spec]) => {
                if (spec.type === 'noul') return [k, { type: 'noul', noul: 0.95 }];
                const choice = k === 'readability' ? 'readable' : 'solicitation';
                const probabilities = Object.fromEntries(Object.keys(spec.criteria).map(c => [c, c === choice ? 1 : 0]));
                return [k, { type: 'choice', choice, confidence: 1, probabilities }];
            }));
            return Response.json({ model: q.model, answers, usage: { input_tokens: 1, output_tokens: 0 } });
        };
    `);

    const runContentCli = (manifestFile: string, extraEnv: Record<string, string> = {}) =>
        execFileAsync(process.execPath, ['--import', pathToFileURL(mockPath).href, CONTENT_EVALUATE_CLI, manifestFile], {
            cwd: work,
            env: {
                ...process.env,
                ALLOW_PAID_CONTENT_EVALUATION: 'true',
                TYPESAFE_EVAL_KEY: 'offline-eval-key',
                ...extraEnv,
            },
        });

    const baseCase = {
        id: 'case_dotdot',
        file: '..sample.png',
        language: 'en',
        category: 'scam',
        preset: 'scams',
        expected: true,
        split: 'tuning',
    };

    // 1. Validate JEV_MODEL format and supported content model list
    const dotdotManifest = join(work, 'dotdot.json');
    await writeFile(dotdotManifest, JSON.stringify([baseCase]));
    await assert.rejects(runContentCli(dotdotManifest, { JEV_MODEL: 'jev-latest' }), /pin_versioned_jev_model/);
    await assert.rejects(runContentCli(dotdotManifest, { JEV_MODEL: 'jev-9.9.9' }), /unsupported_content_model/);

    // 2. Accept legitimate filename starting with '..'
    await runContentCli(dotdotManifest);
    const okResult = JSON.parse(await readFile(join(work, 'content-evaluation-results.json'), 'utf8'));
    assert.equal(okResult.failure, null);
    assert.equal(okResult.completed, 1);
    assert.equal(okResult.results[0].id, 'case_dotdot');

    // 3. Reject null / non-object manifest entry with AppError('object_required'), not raw TypeError
    const nullManifest = join(work, 'null.json');
    await writeFile(nullManifest, JSON.stringify([null]));
    await assert.rejects(runContentCli(nullManifest));
    assert.equal(JSON.parse(await readFile(join(work, 'content-evaluation-results.json'), 'utf8')).failure, 'object_required');

    // 4. Reject duplicate case IDs
    const dupManifest = join(work, 'dup.json');
    await writeFile(dupManifest, JSON.stringify([baseCase, { ...baseCase }]));
    await assert.rejects(runContentCli(dupManifest));
    assert.equal(JSON.parse(await readFile(join(work, 'content-evaluation-results.json'), 'utf8')).failure, 'duplicate_case_id');

    // 5. Reject path traversal (.., ../outside.png, ., absolute path)
    for (const badFile of ['..', '../outside.png', '.', join(dir, 'outside.png')]) {
        const badManifest = join(work, 'bad-path.json');
        await writeFile(badManifest, JSON.stringify([{ ...baseCase, file: badFile }]));
        await assert.rejects(runContentCli(badManifest));
        assert.equal(JSON.parse(await readFile(join(work, 'content-evaluation-results.json'), 'utf8')).failure, 'fixture_path_outside_manifest', badFile);
    }
});
