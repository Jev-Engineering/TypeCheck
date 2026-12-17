import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import sharp from 'sharp';
import { fixture, G, ADMIN, BOT, ROLE, CHANNEL, rule } from './helpers.js';
import { canonical } from '../server/canonical.js';
import { canonical as packCanonical, Packs, exportPack, validatePack } from '../server/packs.js';
import { canonical as onboardingCanonical } from '../server/onboarding.js';
import { fingerprint, PROMPT_VERSION } from '../server/policy.js';
import { CONTENT_VERSION } from '../shared/content.js';
import { starterPack } from '../server/pack-starters.js';
import { normalize, NORMALIZATION_HASH_VERSION } from '../server/images.js';
import { baseRecord, type RoleGrant, type Audit } from '../shared/domain.js';
import type { Pack } from '../shared/packs.js';

// The implementations this change replaced, kept to prove hashes stay byte-identical.
function legacyPack(value: any): string { return JSON.stringify(value === null || typeof value !== 'object' ? value : Array.isArray(value) ? value.map(v => JSON.parse(legacyPack(v))) : Object.fromEntries(Object.keys(value).sort().map(k => [k, JSON.parse(legacyPack(value[k]))]))); }
function legacyPolicy(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(legacyPolicy);
    if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, legacyPolicy(v)]));
    return value;
}

test('one canonical encoder skips undefined properties and matches the replaced encoders byte for byte', () => {
    assert.equal(packCanonical, canonical);
    assert.equal(onboardingCanonical, canonical);
    const sample = { b: [3, { z: 'é\u2028', a: null }, [true, -0, 1e21]], a: { '10': 1, '2': 2, B: 'x', a: 'y' }, ['__proto__']: { c: 1 }, n: 'text' };
    assert.equal(canonical(sample), legacyPack(sample));
    assert.equal(canonical(sample, (a, b) => a.localeCompare(b)), JSON.stringify(legacyPolicy(sample)));
    assert.equal(canonical({ policy: undefined, keep: 1, nested: { gone: undefined } }), '{"keep":1,"nested":{}}');
    assert.equal(canonical([1, undefined]), '[1,null]');
    assert.equal(canonical(undefined), 'null');
    assert.throws(() => legacyPack({ policy: undefined }), SyntaxError);
});
test('content rule fingerprints, and so existing approvals, are unchanged', async t => {
    const f = await fixture(t), template = await starterPack(process.cwd(), 'image-scam-analysis');
    const r = rule(f.ref, { type: 'content', referenceId: null, content: template.components.find(c => c.kind === 'definitions')!.value.content });
    const settings = (await f.store.getSettings(G)).value;
    const { approval, revision, createdAt, updatedAt, ...policy } = r;
    const payload = { contentVersion: CONTENT_VERSION, contextPolicy: settings.contentMessageContext === true, policy, hashScheme: NORMALIZATION_HASH_VERSION, model: settings.model, prompt: PROMPT_VERSION, thresholds: settings.thresholds, refs: [] };
    assert.equal(fingerprint(r, [], settings), createHash('sha256').update(JSON.stringify(legacyPolicy(payload))).digest('hex'));
});
test('preview and apply accept options with explicit undefined properties', async t => {
    const f = await fixture(t), p = await starterPack(process.cwd(), 'custom-template'), packs = new Packs(f.services);
    const options = { policy: undefined, restoreDeleted: undefined };
    const preview = await packs.preview(G, ADMIN, p, options);
    assert.equal((await packs.apply(G, ADMIN, p, options, preview.token)).added, p.components.length);
});

async function normalizedPack(bytes: Buffer): Promise<Pack> {
    const p = await starterPack(process.cwd(), 'custom-template');
    p.assets = [{ id: 'asset-one', sha256: createHash('sha256').update(bytes).digest('hex'), base64: bytes.toString('base64'), normalized: NORMALIZATION_HASH_VERSION }];
    return p;
}
const jpeg = (options: Record<string, unknown>, size = 768) => sharp({ create: { width: size, height: size, channels: 3, background: '#3366aa' } }).jpeg(options).toBuffer();
test('pre-normalized assets keep their exact bytes when this build normalized them', async () => {
    const files = (await readdir('data/scams/images')).slice(0, 6);
    for (const file of files) {
        const image = await normalize(await readFile('data/scams/images/' + file)), validated = await validatePack(await normalizedPack(image.bytes));
        const kept = validated.images.get('asset-one')!;
        assert.deepEqual(kept.bytes, image.bytes, file);
        assert.equal(kept.sha256, image.sha256);
        assert.equal(kept.hashVersion, NORMALIZATION_HASH_VERSION);
    }
});
test('pre-normalized assets that normalize() would not have written are rejected', async () => {
    const good = (await normalize(await readFile('data/scams/images/' + (await readdir('data/scams/images'))[0]))).bytes;
    const comment = Buffer.concat([good.subarray(0, 2), Buffer.from([0xff, 0xfe, 0x00, 0x07]), Buffer.from('hello'), good.subarray(2)]);
    const cases: Record<string, Buffer> = {
        progressive: await jpeg({ quality: 90, progressive: true }),
        quality: await jpeg({ quality: 80 }),
        dimensions: await jpeg({ quality: 90 }, 512),
        metadata: await sharp(good).withMetadata({ exif: { IFD0: { Copyright: 'x' } } }).jpeg({ quality: 90 }).toBuffer(),
        comment,
        trailing: Buffer.concat([good, Buffer.from('hidden payload')]),
        truncated: good.subarray(0, good.length - 200),
        png: await sharp(good).png().toBuffer()
    };
    for (const [name, bytes] of Object.entries(cases))
        await assert.rejects(validatePack(await normalizedPack(bytes)), /invalid_normalized_asset/, name);
    // Without the flag, the same bytes are normalized locally instead.
    const local = await normalizedPack(cases.trailing!);
    delete local.assets[0]!.normalized;
    assert.notDeepEqual((await validatePack(local)).images.get('asset-one')!.bytes, cases.trailing);
});

async function grantPack(t: Parameters<typeof fixture>[0], capabilities: RoleGrant['capabilities']) {
    const f = await fixture(t);
    await f.store.put('grants', { ...baseRecord(G, randomUUID()), roleId: ROLE, capabilities }, 0);
    const p = await exportPack(f.services, G, { complete: true });
    const binding = p.policy!.grants[0]!.role, mappings: Record<string, string> = {};
    for (const b of p.policy!.bindings) mappings[b.id] = b.kind === 'role' ? ROLE : CHANNEL;
    return { f, p, binding, mappings, packs: new Packs(f.services) };
}
test('grant capabilities compare as sets, and imported grants store each capability once', async t => {
    const { f, p, mappings, packs } = await grantPack(t, ['images.view', 'rules.view']);
    p.policy!.grants[0]!.capabilities = ['rules.view', 'images.view', 'rules.view'];
    const options = { policy: true, mappings }, preview = await packs.preview(G, ADMIN, p, options);
    assert.equal(preview.grants[0]!.status, 'keep existing');
    await packs.apply(G, ADMIN, p, options, preview.token);
    assert.equal((await f.store.all('grants', G)).length, 1);
    await f.store.remove('grants', G, (await f.store.all<RoleGrant>('grants', G))[0]!.id, 1);
    const fresh = await packs.preview(G, ADMIN, p, options);
    await packs.apply(G, ADMIN, p, options, fresh.token);
    assert.deepEqual((await f.store.all<RoleGrant>('grants', G))[0]!.capabilities, ['rules.view', 'images.view']);
});
test('duplicate grants for one destination role are rejected before writing', async t => {
    const { f, p, binding, mappings, packs } = await grantPack(t, ['images.view']);
    const duplicated = structuredClone(p);
    duplicated.policy!.grants.push({ role: binding, capabilities: ['rules.view'] });
    await assert.rejects(validatePack(duplicated), /duplicate_grant/);
    p.policy!.bindings.push({ id: 'role-second', kind: 'role', purpose: 'delegated permissions' });
    p.policy!.grants.push({ role: 'role-second', capabilities: ['rules.view'] });
    await assert.rejects(packs.preview(G, ADMIN, p, { policy: true, mappings: { ...mappings, 'role-second': ROLE } }), /duplicate_grant_mapping/);
    assert.equal((await f.store.all('grants', G)).length, 1);
});
test('policy channel bindings map only to text or announcement channels', async t => {
    const f = await fixture(t), p = await exportPack(f.services, G, { complete: true }), packs = new Packs(f.services);
    p.policy!.bindings = [{ id: 'channel-one', kind: 'channel', purpose: 'channels' }];
    p.policy!.settings.channels = ['channel-one'];
    f.discord.members.set(BOT, { guildId: G, userId: BOT, owner: false, administrator: false, roles: [] });
    const metadata = f.discord.metadata.bind(f.discord), others = { category: 4, voice: 2, forum: 15, announcement: 5 };
    f.discord.metadata = async (guild: string) => { const m = await metadata(guild); return { ...m, channels: [...m.channels, ...Object.values(others).map((type, i) => ({ id: String(300000000000000000n + BigInt(i)), name: 'c' + type, type, guild_id: G }))] }; };
    for (const [name, type] of Object.entries(others)) {
        const id = String(300000000000000000n + BigInt(Object.values(others).indexOf(type)));
        const attempt = packs.preview(G, ADMIN, p, { policy: true, mappings: { 'channel-one': id } });
        if (type === 5) await attempt;
        else await assert.rejects(attempt, /destination_mapping_required/, name);
    }
    await packs.preview(G, ADMIN, p, { policy: true, mappings: { 'channel-one': CHANNEL } });
});
test('pack export audits the exporting manager', async t => {
    const f = await fixture(t), p = await exportPack(f.services, G, { complete: true }, ADMIN);
    const audit = (await f.store.all<Audit>('audit', G)).find(a => a.event === 'pack.exported' && a.target === p.id)!;
    assert.equal(audit.actor, ADMIN);
});
test('starter packs reuse verified reference bytes but return independent copies', async () => {
    const first = await starterPack(process.cwd(), 'reviewed-scam-references');
    const review = first.evidence.find(e => e.kind === 'human_review')!;
    assert.equal(review.details.sampleCount, first.assets.length);
    first.assets[0]!.base64 = 'changed';
    first.components[1]!.value.enabled = false;
    const second = await starterPack(process.cwd(), 'reviewed-scam-references');
    assert.notEqual(second.assets[0]!.base64, 'changed');
    assert.equal(second.components[1]!.value.enabled, true);
    assert.equal(second.evidence[0]!.digest, review.digest);
});
