import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import sharp from 'sharp';
import { setButtonErrorHandler } from '../activity/src/dom.js';
import { packsPage } from '../activity/src/pages/packs.js';
import { resetAppState, state } from '../activity/src/state.js';
import { CONTENT_PRESETS } from '../shared/content.js';
import {
    AppError,
    CAPABILITIES,
    DEFAULT_SETTINGS,
    baseRecord,
    type Authority,
    type ReferenceImage,
    type Rule,
} from '../shared/domain.js';
import {
    PACK_FORMAT,
    PACK_FORMAT_V2,
    PACK_FORMATS,
    detectPackV2Features,
    isPackFormat,
    type Pack,
    type PackPreview,
} from '../shared/packs.js';
import { CHOICE_STARTERS, SCORE_STARTERS } from '../shared/primitives.js';
import { createHttp } from '../server/http.js';
import { normalize } from '../server/images.js';
import { STARTER_PACKS, starterPack } from '../server/pack-starters.js';
import { Packs, exportPack, packDigest, validatePack } from '../server/packs.js';
import { ADMIN, BOT, CHANNEL, G, G2, MOD, PNG, ROLE, fixture, rule } from './helpers.js';

const ORIGIN = 'http://localhost:3000';
const CHANNEL_2 = '100000000000000022';
const CHANNEL_VOICE = '100000000000000024';
const CHANNEL_FORUM = '100000000000000025';
const CHANNEL_FOREIGN = '200000000000000099';
const ROLE_2 = '100000000000000032';

async function assertRejectsAppError(promise: Promise<unknown>, code: string, status?: number) {
    await assert.rejects(promise, (err: unknown) => {
        assert.ok(err instanceof AppError, `Expected AppError(${code}), got ${String(err)}`);
        assert.equal(err.code, code);
        if (status !== undefined)
            assert.equal(err.status, status);
        return true;
    });
}

async function addTestImage(
    f: Awaited<ReturnType<typeof fixture>>,
    name: string,
    color: { r: number; g: number; b: number },
    groupId: string | null = null,
    guildId = G,
): Promise<ReferenceImage> {
    const raw = await sharp({ create: { width: 4, height: 4, channels: 3, background: color } }).png().toBuffer();
    const img = await normalize(raw);
    const ref: ReferenceImage = {
        ...baseRecord(guildId, randomUUID()),
        name,
        groupId,
        enabled: true,
        objectKey: await f.objects.put(guildId, img),
        sha256: img.sha256,
        hashVersion: img.hashVersion,
        bytes: img.bytes.length,
        width: img.width,
        height: img.height,
        createdBy: ADMIN,
    };
    await f.store.put('images', ref, 0);
    return ref;
}

function configureRichMetadata(f: Awaited<ReturnType<typeof fixture>>, guildId = G) {
    f.discord.members.set(BOT, { guildId, userId: BOT, owner: false, administrator: false, roles: [] });
    f.discord.metadata = async (targetGuild: string) => {
        if (targetGuild === G2) {
            return {
                name: 'Guild 2',
                roles: [
                    { id: G2, name: '@everyone', position: 0, permissions: '0' },
                    { id: ROLE_2, name: 'G2 Mod', position: 1, permissions: '0' },
                ],
                channels: [
                    { id: CHANNEL_FOREIGN, name: 'g2-review', type: 0, guild_id: G2 },
                ],
            };
        }
        return {
            name: 'Test server',
            roles: [
                { id: G, name: '@everyone', position: 0, permissions: '0' },
                { id: ROLE, name: 'Image moderator', position: 1, permissions: '0' },
                { id: ROLE_2, name: 'Backup moderator', position: 2, permissions: '0' },
            ],
            channels: [
                { id: CHANNEL, name: 'images', type: 0, guild_id: G },
                { id: CHANNEL_2, name: 'triage-alerts', type: 5, guild_id: G },
                { id: CHANNEL_VOICE, name: 'voice-room', type: 2, guild_id: G },
                { id: CHANNEL_FORUM, name: 'forum-room', type: 15, guild_id: G },
            ],
        };
    };
}

async function httpSetup(t: TestContext) {
    const f = await fixture(t);
    configureRichMetadata(f);
    const config = {
        port: 3000,
        production: false,
        publicOrigin: ORIGIN,
        clientId: G,
        clientSecret: 'fake-secret',
        botToken: 'fake-token',
        databaseUrl: 'not-used',
        masterKey: 'not-used',
        objectDir: 'not-used',
        model: 'jev-1.16.0',
        apiOnly: true,
    };
    const server = createHttp(f.services, config, process.cwd());
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const address = server.address() as { port: number };
    const base = `http://127.0.0.1:${address.port}`;
    t.after(() => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }));
    const request = async (path: string, method = 'GET', body?: unknown, session?: string) => {
        const response = await fetch(base + path, {
            method,
            headers: {
                Origin: ORIGIN,
                ...(session ? { Authorization: `Bearer ${session}` } : {}),
                ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
            },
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

// ---------------------------------------------------------------------------
// 1. v1 Backward Compatibility & Auto/Explicit Format Selection
// ---------------------------------------------------------------------------

test('v1 packs remain 100% backward compatible; export defaults to v1 and supports explicit v2', async (t) => {
    assert.deepEqual(PACK_FORMATS, ['typecheck-pack-v1', 'typecheck-pack-v2']);
    assert.equal(isPackFormat(PACK_FORMAT), true);
    assert.equal(isPackFormat(PACK_FORMAT_V2), true);
    assert.equal(isPackFormat('typecheck-pack-v3'), false);

    const f = await fixture(t);
    await f.store.put('rules', rule(f.ref, { name: 'Legacy individual rule', enabled: true, automatic: true }), 0);

    // Default export without v2 features -> typecheck-pack-v1
    const v1Pack = await exportPack(f.services, G, { complete: true }, ADMIN);
    assert.equal(v1Pack.format, PACK_FORMAT);
    assert.deepEqual(detectPackV2Features(v1Pack), []);
    assert.equal(v1Pack.policy!.settings.scoreRulesEnabled, undefined);
    assert.equal(v1Pack.policy!.settings.multimodalStateEnabled, undefined);

    const dest = await fixture(t);
    await dest.store.remove('images', G, dest.ref.id, 1);
    const destPacks = new Packs(dest.services);
    const v1Preview = await destPacks.preview(G, ADMIN, v1Pack);
    assert.equal(v1Preview.pack.format, PACK_FORMAT);
    assert.deepEqual(v1Preview.pack.v2Features, []);
    const v1Applied = await destPacks.apply(G, ADMIN, v1Pack, {}, v1Preview.token);
    assert.equal(v1Applied.added, 2);

    // Explicit v2 export on v1-only guild -> typecheck-pack-v2 with v2 policy keys present
    const explicitV2 = await exportPack(f.services, G, { complete: true, format: PACK_FORMAT_V2 }, ADMIN);
    assert.equal(explicitV2.format, PACK_FORMAT_V2);
    assert.equal(explicitV2.policy!.settings.scoreRulesEnabled, false);
    assert.equal(explicitV2.policy!.settings.multimodalStateEnabled, false);
    await validatePack(explicitV2);

    // Legacy v1 pack carrying inactive/default v2 setting keys still validates cleanly
    const legacyWithDefaults = structuredClone(v1Pack);
    legacyWithDefaults.policy!.settings.scoreRulesEnabled = false;
    legacyWithDefaults.policy!.settings.multimodalStateEnabled = false;
    legacyWithDefaults.policy!.settings.jevRegion = 'global';
    legacyWithDefaults.policy!.settings.jevGateway = 'typesafe';
    legacyWithDefaults.policy!.settings.jevZstd = true;
    await validatePack(legacyWithDefaults);

    // All 4 existing v1 starter packs stay v1 and validate cleanly
    for (const id of ['reviewed-scam-references', 'image-scam-analysis', 'combined-scam-setup', 'custom-template']) {
        const starter = await starterPack(process.cwd(), id);
        assert.equal(starter.format, PACK_FORMAT);
        assert.deepEqual(detectPackV2Features(starter), []);
        await validatePack(starter);
    }
});

// ---------------------------------------------------------------------------
// 2. Full Packs v2 Export/Import Round-Trip (score, choice + reviewChannelId,
//    localize, confidenceGate, exemplars with image:<id> dependencies)
// ---------------------------------------------------------------------------

test('Packs v2 exports and imports score, choice (with reviewChannelId remapping & unmapped clearing), localize, confidenceGate, and exemplars', async (t) => {
    const src = await fixture(t);
    configureRichMetadata(src);

    const exGroup = { ...baseRecord(G, randomUUID()), name: 'Exemplar Container' };
    await src.store.put('groups', exGroup, 0);
    const posExemplar = await addTestImage(src, 'Positive Scam Example', { r: 220, g: 30, b: 30 }, exGroup.id);
    const negExemplar = await addTestImage(src, 'Negative Benign Example', { r: 30, g: 180, b: 60 }, null);
    // Unrelated sibling in exGroup MUST NOT be pulled in when only posExemplar is referenced as an exemplar!
    await addTestImage(src, 'Unrelated Sibling', { r: 10, g: 10, b: 220 }, exGroup.id);

    const scoreRule: Rule = rule(src.ref, {
        name: 'Severity Rubric Rule',
        type: 'score',
        referenceId: null,
        groupId: null,
        mode: 'exact',
        threshold: 0.75,
        confidenceGate: 0.72,
        action: 'review',
        score: structuredClone(SCORE_STARTERS[0]!.definition),
        enabled: true,
        automatic: true,
        reason: 'Graduated harassment rubric',
    });

    const choiceDef = structuredClone(CHOICE_STARTERS[0]!.definition);
    choiceDef.categories.find(c => c.key === 'scam')!.reviewChannelId = CHANNEL;
    choiceDef.categories.find(c => c.key === 'harassment')!.reviewChannelId = CHANNEL_2;
    const choiceRule: Rule = rule(src.ref, {
        name: 'Triage Choice Rule',
        type: 'choice',
        referenceId: null,
        groupId: null,
        mode: 'exact',
        threshold: 0.8,
        confidenceGate: 0.68,
        action: 'review',
        choice: choiceDef,
        enabled: true,
        automatic: true,
        reason: 'Multi-class triage',
    });

    const localizedExemplarRule: Rule = rule(src.ref, {
        name: 'Localized Scam Content With Exemplars',
        type: 'content',
        referenceId: null,
        groupId: null,
        mode: 'exact',
        threshold: 0.85,
        localize: true,
        confidenceGate: 0.75,
        content: structuredClone(CONTENT_PRESETS.find(p => p.id === 'scams')!.definition),
        exemplars: [
            { imageId: posExemplar.id, label: 'positive', note: 'Advance-fee QR template' },
            { imageId: negExemplar.id, label: 'negative', note: 'Legitimate warning screenshot' },
        ],
        action: 'review',
        enabled: true,
        automatic: true,
        reason: 'Localized scam detection with exemplars',
    });

    await src.store.put('rules', scoreRule, 0);
    await src.store.put('rules', choiceRule, 0);
    await src.store.put('rules', localizedExemplarRule, 0);

    // Export only the 3 rules (auto format -> upgrades to v2, auto-bundles exemplar images + exGroup without sibling)
    const pack = await exportPack(
        src.services,
        G,
        {
            components: [
                { kind: 'rules', id: scoreRule.id },
                { kind: 'rules', id: choiceRule.id },
                { kind: 'rules', id: localizedExemplarRule.id },
            ],
            name: 'v2-full-suite',
            version: '2.1.0',
        },
        ADMIN,
    );

    assert.equal(pack.format, PACK_FORMAT_V2);
    assert.deepEqual(detectPackV2Features(pack), ['score', 'choice', 'box', 'confidence_gate', 'exemplars']);
    // 3 rules + 2 exemplar images + 1 exemplar group = 6 components (no unrelated sibling!)
    assert.equal(pack.components.length, 6);
    assert.ok(!pack.components.some(c => c.name === 'Unrelated Sibling'));
    assert.equal(pack.assets.length, 2);

    // Zero raw source channel IDs or image/rule UUIDs leaked into exported JSON
    const serialized = JSON.stringify(pack);
    for (const leaked of [CHANNEL, CHANNEL_2, posExemplar.id, negExemplar.id, scoreRule.id, choiceRule.id, localizedExemplarRule.id, G]) {
        assert.ok(!serialized.includes(leaked), `Exported pack must not leak ${leaked}`);
    }

    // Verify choice_review:<ruleId>:<categoryKey> bindings were emitted
    const choiceComp = pack.components.find(c => c.name === 'Triage Choice Rule')!;
    const scamBinding = pack.policy!.bindings.find(b => b.purpose === `choice_review:${choiceComp.id}:scam`);
    const harassmentBinding = pack.policy!.bindings.find(b => b.purpose === `choice_review:${choiceComp.id}:harassment`);
    assert.ok(scamBinding && scamBinding.kind === 'channel');
    assert.ok(harassmentBinding && harassmentBinding.kind === 'channel');
    assert.equal(
        choiceComp.value.choice.categories.find((c: any) => c.key === 'scam').reviewChannelId,
        scamBinding.id,
    );
    assert.equal(
        choiceComp.value.choice.categories.find((c: any) => c.key === 'harassment').reviewChannelId,
        harassmentBinding.id,
    );

    // Verify exemplar image:<id> dependencies were declared
    const contentComp = pack.components.find(c => c.name === 'Localized Scam Content With Exemplars')!;
    const posImgComp = pack.components.find(c => c.name === 'Positive Scam Example')!;
    const negImgComp = pack.components.find(c => c.name === 'Negative Benign Example')!;
    assert.deepEqual(contentComp.dependencies, [`image:${negImgComp.id}`, `image:${posImgComp.id}`].sort());
    assert.equal(contentComp.value.exemplars[0].imageId, posImgComp.id);
    assert.equal(contentComp.value.exemplars[1].imageId, negImgComp.id);

    // Explicitly requesting v1 format for these v2 rules MUST fail closed
    await assertRejectsAppError(
        exportPack(
            src.services,
            G,
            { components: [{ kind: 'rules', id: scoreRule.id }], format: PACK_FORMAT },
            ADMIN,
        ),
        'pack_v2_format_required',
        400,
    );

    // Import into clean destination guild: map ONLY scamBinding (by id), leave harassmentBinding unmapped!
    const dest = await fixture(t);
    configureRichMetadata(dest);
    await dest.store.remove('images', G, dest.ref.id, 1);
    const destPacks = new Packs(dest.services);

    // Non-text (voice/forum) and foreign-guild channel mappings for choice_review must reject
    for (const badChannel of [CHANNEL_VOICE, CHANNEL_FORUM, CHANNEL_FOREIGN]) {
        await assertRejectsAppError(
            destPacks.preview(G, ADMIN, pack, { mappings: { [scamBinding.id]: badChannel } }),
            'destination_mapping_required',
            400,
        );
    }

    const partialMappings = { [scamBinding.id]: CHANNEL_2 };
    const preview = await destPacks.preview(G, ADMIN, pack, { mappings: partialMappings });
    assert.equal(preview.pack.format, PACK_FORMAT_V2);
    assert.deepEqual(preview.pack.v2Features, ['score', 'choice', 'box', 'confidence_gate', 'exemplars']);
    assert.ok(preview.warnings.some(w => /Unmapped choice category review channels/i.test(w)));

    const applied = await destPacks.apply(G, ADMIN, pack, { mappings: partialMappings }, preview.token);
    assert.equal(applied.added, 6);

    const destRules = await dest.store.all<Rule>('rules', G);
    const destImages = await dest.store.all<ReferenceImage>('images', G);
    assert.equal(destRules.length, 3);
    assert.equal(destImages.length, 2);

    // Verify score rule imported safely disabled & unapproved
    const importedScore = destRules.find(r => r.type === 'score')!;
    assert.equal(importedScore.enabled, false);
    assert.equal(importedScore.automatic, false);
    assert.equal(importedScore.approval, null);
    assert.equal(importedScore.confidenceGate, 0.72);
    assert.equal(importedScore.score!.levels.length, scoreRule.score!.levels.length);

    // Verify choice rule remapped scamBinding -> CHANNEL_2 and cleared unmapped harassmentBinding -> null!
    const importedChoice = destRules.find(r => r.type === 'choice')!;
    assert.equal(importedChoice.enabled, false);
    assert.equal(importedChoice.automatic, false);
    assert.equal(importedChoice.approval, null);
    assert.equal(importedChoice.confidenceGate, 0.68);
    assert.equal(importedChoice.choice!.categories.find(c => c.key === 'scam')!.reviewChannelId, CHANNEL_2);
    assert.equal(importedChoice.choice!.categories.find(c => c.key === 'harassment')!.reviewChannelId, null);
    assert.equal(importedChoice.choice!.categories.find(c => c.key === 'benign')!.reviewChannelId, null);

    // Verify mapping by binding purpose (choice_review:<ruleId>:<categoryKey>) also works on replace!
    const replaceOpts = {
        choices: { [choiceComp.id]: 'replace' as const },
        mappings: { [harassmentBinding.purpose]: CHANNEL },
    };
    const previewByPurpose = await destPacks.preview(G, ADMIN, pack, replaceOpts);
    await destPacks.apply(G, ADMIN, pack, replaceOpts, previewByPurpose.token);
    const replacedChoice = (await dest.store.all<Rule>('rules', G)).find(r => r.type === 'choice')!;
    assert.equal(replacedChoice.choice!.categories.find(c => c.key === 'harassment')!.reviewChannelId, CHANNEL);
    assert.equal(replacedChoice.choice!.categories.find(c => c.key === 'scam')!.reviewChannelId, null);

    // Verify localized content rule + exemplars remapped cleanly to destination guild image UUIDs
    const importedContent = destRules.find(r => r.type === 'content')!;
    assert.equal(importedContent.localize, true);
    assert.equal(importedContent.confidenceGate, 0.75);
    assert.equal(importedContent.exemplars!.length, 2);
    const destPosImg = destImages.find(i => i.name === 'Positive Scam Example')!;
    const destNegImg = destImages.find(i => i.name === 'Negative Benign Example')!;
    assert.notEqual(destPosImg.id, posExemplar.id);
    assert.notEqual(destNegImg.id, negExemplar.id);
    assert.equal(importedContent.exemplars![0]!.imageId, destPosImg.id);
    assert.equal(importedContent.exemplars![0]!.label, 'positive');
    assert.equal(importedContent.exemplars![0]!.note, 'Advance-fee QR template');
    assert.equal(importedContent.exemplars![1]!.imageId, destNegImg.id);
    assert.equal(importedContent.exemplars![1]!.label, 'negative');
    assert.equal(importedContent.exemplars![1]!.note, 'Legitimate warning screenshot');

    // Deleting an exemplar image and trying to replace the rule without restoreDeleted blocks cleanly on the missing image:<id> dependency
    await dest.store.remove('images', G, destPosImg.id, destPosImg.revision);
    const blockedPreview = await destPacks.preview(G, ADMIN, pack, { choices: { [contentComp.id]: 'replace' } });
    const blockedRule = blockedPreview.components.find(c => c.id === contentComp.id)!;
    assert.equal(blockedRule.choice, 'keep');
    assert.match(blockedRule.status, /previously deleted dependency/);

    // Deleting the rule too and passing restoreDeleted restores both the exemplar image and the rule cleanly
    await dest.store.remove('rules', G, importedContent.id, importedContent.revision);
    const restoredPreview = await destPacks.preview(G, ADMIN, pack, { restoreDeleted: true });
    await destPacks.apply(G, ADMIN, pack, { restoreDeleted: true }, restoredPreview.token);
    const restoredContent = (await dest.store.all<Rule>('rules', G)).find(r => r.type === 'content')!;
    assert.equal(restoredContent.exemplars!.length, 2);
    assert.ok(await dest.store.get('images', G, restoredContent.exemplars![0]!.imageId));
});

// ---------------------------------------------------------------------------
// 3. Fail-Closed Rejection of v2 Features Inside typecheck-pack-v1
// ---------------------------------------------------------------------------

test('validatePack rejects v2-only components and settings inside typecheck-pack-v1 fail-closed with pack_v2_format_required', async (t) => {
    const f = await fixture(t);
    const baseV1 = await starterPack(process.cwd(), 'image-scam-analysis');
    assert.equal(baseV1.format, PACK_FORMAT);

    // 1. score rule inside v1 pack
    const v1Score = structuredClone(baseV1);
    v1Score.components.push({
        id: 'bad-score',
        kind: 'rules',
        name: 'Bad v1 score',
        dependencies: [],
        value: {
            type: 'score',
            score: structuredClone(SCORE_STARTERS[0]!.definition),
            referenceId: null,
            groupId: null,
            mode: 'exact',
            threshold: 0.75,
            action: 'review',
            timeoutSeconds: 600,
            deleteMessage: false,
            priority: 0,
            enabled: false,
            automatic: false,
            secondVerification: true,
            reason: 'score in v1',
        },
    });
    await assertRejectsAppError(validatePack(v1Score), 'pack_v2_format_required', 400);
    // Switching format to v2 makes it valid!
    v1Score.format = PACK_FORMAT_V2;
    await validatePack(v1Score);

    // 2. choice rule inside v1 pack
    const v1Choice = structuredClone(baseV1);
    v1Choice.components.push({
        id: 'bad-choice',
        kind: 'rules',
        name: 'Bad v1 choice',
        dependencies: [],
        value: {
            type: 'choice',
            choice: structuredClone(CHOICE_STARTERS[0]!.definition),
            referenceId: null,
            groupId: null,
            mode: 'exact',
            threshold: 0.75,
            action: 'review',
            timeoutSeconds: 600,
            deleteMessage: false,
            priority: 0,
            enabled: false,
            automatic: false,
            secondVerification: true,
            reason: 'choice in v1',
        },
    });
    await assertRejectsAppError(validatePack(v1Choice), 'pack_v2_format_required', 400);
    v1Choice.format = PACK_FORMAT_V2;
    await validatePack(v1Choice);

    // 3. localize: true inside v1 pack
    const v1Localize = structuredClone(baseV1);
    v1Localize.components.find(c => c.kind === 'rules')!.value.localize = true;
    await assertRejectsAppError(validatePack(v1Localize), 'pack_v2_format_required', 400);
    v1Localize.format = PACK_FORMAT_V2;
    await validatePack(v1Localize);

    // 4. confidenceGate inside v1 pack
    const v1Gate = structuredClone(baseV1);
    v1Gate.components.find(c => c.kind === 'rules')!.value.confidenceGate = 0.8;
    await assertRejectsAppError(validatePack(v1Gate), 'pack_v2_format_required', 400);
    v1Gate.format = PACK_FORMAT_V2;
    await validatePack(v1Gate);

    // 5. exemplars + image:<id> dependency inside v1 pack
    const imgPack = await exportPack(f.services, G, { components: [{ kind: 'images', id: f.ref.id }] }, ADMIN);
    const imgComp = imgPack.components.find(c => c.kind === 'images')!;
    const v1Exemplars = structuredClone(imgPack);
    v1Exemplars.components.push({
        id: 'bad-exemplar-rule',
        kind: 'rules',
        name: 'Rule with exemplar',
        dependencies: [`image:${imgComp.id}`],
        value: {
            type: 'content',
            content: structuredClone(CONTENT_PRESETS[0]!.definition),
            referenceId: null,
            groupId: null,
            mode: 'exact',
            threshold: 0.8,
            exemplars: [{ imageId: imgComp.id, label: 'positive', note: 'example' }],
            action: 'review',
            timeoutSeconds: 600,
            deleteMessage: false,
            priority: 0,
            enabled: false,
            automatic: false,
            secondVerification: true,
            reason: 'exemplars in v1',
        },
    });
    await assertRejectsAppError(validatePack(v1Exemplars), 'pack_v2_format_required', 400);
    v1Exemplars.format = PACK_FORMAT_V2;
    await validatePack(v1Exemplars);

    // 6. Active v2 opt-in settings inside v1 pack policy
    const v1PolicyV2Setting = structuredClone(imgPack);
    v1PolicyV2Setting.policy!.settings.multimodalStateEnabled = true;
    await assertRejectsAppError(validatePack(v1PolicyV2Setting), 'pack_v2_format_required', 400);
    v1PolicyV2Setting.format = PACK_FORMAT_V2;
    await validatePack(v1PolicyV2Setting);

    // 7. Raw foreign snowflake in choice reviewChannelId rejected even in v2!
    const rawForeignChoice = structuredClone(v1Choice);
    rawForeignChoice.components.find(c => c.id === 'bad-choice')!.value.choice.categories[0].reviewChannelId = CHANNEL_FOREIGN;
    await assertRejectsAppError(validatePack(rawForeignChoice), 'invalid_policy_binding', 400);

    // 8. Missing exemplar dependency & duplicate exemplar image rejected in v2!
    const missingDepExemplars = structuredClone(v1Exemplars);
    missingDepExemplars.components.find(c => c.id === 'bad-exemplar-rule')!.dependencies = [];
    await assertRejectsAppError(validatePack(missingDepExemplars), 'missing_required_dependency', 400);

    const dupExemplars = structuredClone(v1Exemplars);
    dupExemplars.components.find(c => c.id === 'bad-exemplar-rule')!.value.exemplars.push({
        imageId: imgComp.id,
        label: 'negative',
    });
    await assertRejectsAppError(validatePack(dupExemplars), 'duplicate_exemplar_image', 400);
});

// ---------------------------------------------------------------------------
// 4. Curated Jev 1.16 Packs v2 Starter Pack
// ---------------------------------------------------------------------------

test('curated Jev 1.16 Packs v2 starter pack validates, previews, caches cleanly, and applies disabled review-only rules', async (t) => {
    const summary = STARTER_PACKS.find(s => s.id === 'jev-1.16-moderation-suite-v2');
    assert.ok(summary);
    assert.equal(summary.format, PACK_FORMAT_V2);
    assert.deepEqual(summary.v2Features, ['score', 'choice', 'box', 'confidence_gate']);

    const pack = await starterPack(process.cwd(), 'jev-1.16-moderation-suite-v2');
    assert.equal(pack.format, PACK_FORMAT_V2);
    assert.equal(pack.id, 'jev-1.16-moderation-suite-v2');
    assert.equal(pack.compatibility.model, 'jev-1.16.0');
    assert.equal(pack.policy, null);
    assert.equal(pack.evidence.length, 1);
    assert.equal(pack.evidence[0]!.kind, 'template');
    assert.equal(pack.evidence[0]!.digest, packDigest(pack));

    // Every starter rule is strictly disabled & review-only
    const starterRules = pack.components.filter(c => c.kind === 'rules');
    assert.equal(starterRules.length, 3);
    assert.ok(starterRules.some(r => r.value.type === 'score' && r.value.confidenceGate === 0.7));
    assert.ok(starterRules.some(r => r.value.type === 'choice' && r.value.confidenceGate === 0.7));
    assert.ok(starterRules.some(r => r.value.type === 'content' && r.value.localize === true && r.value.confidenceGate === 0.75));
    for (const r of starterRules) {
        assert.equal(r.value.enabled, false);
        assert.equal(r.value.automatic, false);
        assert.equal(r.value.action, 'review');
        assert.equal(r.value.deleteMessage, false);
    }

    // Mutating returned starter clone does not corrupt cache
    const mutated = await starterPack(process.cwd(), 'jev-1.16-moderation-suite-v2');
    mutated.description = 'mutated';
    const fresh = await starterPack(process.cwd(), 'jev-1.16-moderation-suite-v2');
    assert.notEqual(fresh.description, 'mutated');

    // Preview & apply into destination guild
    const f = await fixture(t);
    const packs = new Packs(f.services);
    const preview = await packs.preview(G, ADMIN, pack);
    assert.equal(preview.pack.format, PACK_FORMAT_V2);
    assert.deepEqual(preview.pack.v2Features, ['score', 'choice', 'box', 'confidence_gate']);
    assert.match(preview.evidence[0]!.status, /digest bound/);

    const applied = await packs.apply(G, ADMIN, pack, {}, preview.token);
    assert.equal(applied.added, 4); // 1 definition + 3 rules
    const rules = await f.store.all<Rule>('rules', G);
    assert.equal(rules.length, 3);
    assert.ok(rules.every(r => !r.enabled && !r.automatic && r.approval === null));

    // Tampering with pack format or rule fields stales evidence digest
    const tampered = structuredClone(pack);
    tampered.components.find(c => c.id === 'localized-content-rule')!.value.confidenceGate = 0.5;
    const tamperedPreview = await packs.preview(G, ADMIN, tampered);
    assert.match(tamperedPreview.evidence[0]!.status, /stale/);
});

// ---------------------------------------------------------------------------
// 5. v2 Policy Opt-In Safety, Invalid Model Combinations & HTTP Export Route
// ---------------------------------------------------------------------------

test('v2 policy opt-in settings apply only with options.policy=true, never enable enforcement, and reject unsupported model combos', async (t) => {
    const src = await fixture(t);
    configureRichMetadata(src);
    const srcSettings = await src.store.getSettings(G);
    await src.store.putSettings(
        G,
        {
            ...srcSettings.value,
            model: 'jev-1.16.0',
            enforcement: true,
            highImpactEnabled: true,
            channels: [CHANNEL],
            excludedChannels: [],
            exemptRoles: [ROLE],
            logChannel: CHANNEL_2,
            scoreRulesEnabled: true,
            choiceRulesEnabled: true,
            boxLocalizationEnabled: true,
            confidenceGate: 0.75,
            embedModerationEnabled: true,
            multimodalStateEnabled: true,
            longContextEnabled: true,
            replyContextEnabled: true,
            exemplarsEnabled: true,
            jevRegion: 'us',
            jevGateway: 'typesafe',
            jevZstd: false,
        },
        srcSettings.revision,
    );

    // Even with no v2 rules, active v2 opt-in settings auto-upgrade export to typecheck-pack-v2
    const pack = await exportPack(src.services, G, { complete: true }, ADMIN);
    assert.equal(pack.format, PACK_FORMAT_V2);
    assert.equal(pack.policy!.settings.scoreRulesEnabled, true);
    assert.equal(pack.policy!.settings.multimodalStateEnabled, true);
    assert.equal(pack.policy!.settings.longContextEnabled, true);
    assert.equal(pack.policy!.settings.jevRegion, 'us');
    assert.equal(pack.policy!.settings.jevZstd, false);

    // Import into clean destination guild with options.policy = false (default) -> settings UNCHANGED
    const dest = await fixture(t);
    configureRichMetadata(dest);
    const destPacks = new Packs(dest.services);
    const noPolicyPreview = await destPacks.preview(G, ADMIN, pack, {});
    await destPacks.apply(G, ADMIN, pack, {}, noPolicyPreview.token);
    const afterNoPolicy = (await dest.store.getSettings(G)).value;
    assert.equal(afterNoPolicy.scoreRulesEnabled, false);
    assert.equal(afterNoPolicy.multimodalStateEnabled, false);
    assert.equal(afterNoPolicy.longContextEnabled, false);
    assert.equal(afterNoPolicy.jevRegion, 'global');
    assert.equal(afterNoPolicy.jevZstd, true);

    // Import with options.policy = true -> applies v2 settings, forces enforcement=false & highImpactEnabled=false!
    const mappings = Object.fromEntries(
        pack.policy!.bindings.map(b => [b.id, b.kind === 'role' ? ROLE : b.purpose === 'logChannel' ? CHANNEL_2 : CHANNEL]),
    );
    const policyPreview = await destPacks.preview(G, ADMIN, pack, { policy: true, mappings });
    await destPacks.apply(G, ADMIN, pack, { policy: true, mappings }, policyPreview.token);
    const afterPolicy = (await dest.store.getSettings(G)).value;
    assert.equal(afterPolicy.enforcement, false);
    assert.equal(afterPolicy.highImpactEnabled, false);
    assert.equal(afterPolicy.scoreRulesEnabled, true);
    assert.equal(afterPolicy.choiceRulesEnabled, true);
    assert.equal(afterPolicy.boxLocalizationEnabled, true);
    assert.equal(afterPolicy.confidenceGate, 0.75);
    assert.equal(afterPolicy.embedModerationEnabled, true);
    assert.equal(afterPolicy.multimodalStateEnabled, true);
    assert.equal(afterPolicy.longContextEnabled, true);
    assert.equal(afterPolicy.replyContextEnabled, true);
    assert.equal(afterPolicy.exemplarsEnabled, true);
    assert.equal(afterPolicy.jevRegion, 'us');
    assert.equal(afterPolicy.jevZstd, false);

    // Reject invalid model combinations at validatePack:
    // 1) boxLocalizationEnabled on jev-1.13.0
    const badBoxModel = structuredClone(pack);
    badBoxModel.policy!.settings.model = 'jev-1.13.0';
    badBoxModel.policy!.settings.longContextEnabled = false;
    await assertRejectsAppError(validatePack(badBoxModel), 'box_localization_unsupported_by_model', 400);

    // 2) longContextEnabled on jev-1.14.0
    const badLongCtxModel = structuredClone(pack);
    badLongCtxModel.policy!.settings.model = 'jev-1.14.0';
    await assertRejectsAppError(validatePack(badLongCtxModel), 'jev_long_context_unsupported', 400);

    // 3) Pack omits model, destination guild is on jev-1.14.0, options.policy=true -> rejected at preview!
    const omitModelPack = structuredClone(pack);
    delete omitModelPack.policy!.settings.model;
    const legacyDest = await fixture(t);
    configureRichMetadata(legacyDest);
    const legacyCur = await legacyDest.store.getSettings(G);
    await legacyDest.store.putSettings(G, { ...legacyCur.value, model: 'jev-1.14.0' }, legacyCur.revision);
    const legacyPacks = new Packs(legacyDest.services);
    // Without policy: preview warns cleanly and leaves destination untouched
    const warnPreview = await legacyPacks.preview(G, ADMIN, omitModelPack, {});
    assert.ok(warnPreview.warnings.some(w => /262K long-context/i.test(w)));
    // With policy=true: fails closed!
    await assertRejectsAppError(
        legacyPacks.preview(G, ADMIN, omitModelPack, { policy: true, mappings }),
        'jev_long_context_unsupported',
        400,
    );
});

test('HTTP POST /packs/export validates optional format and preserves #49 cross-guild & manager isolation', async (t) => {
    const f = await httpSetup(t);
    const login = await f.login('admin-code');
    assert.equal(login.status, 200);
    const adminToken = login.data.sessionToken as string;

    // Seed guild 2 image so we can verify cross-guild isolation on export/import
    const g2Img = await addTestImage(f, 'Guild 2 Secret Image', { r: 200, g: 200, b: 0 }, null, G2);

    // 1. Default export via HTTP (no format) -> v1
    const autoV1 = await f.request(`/api/g/${G}/packs/export`, 'POST', { complete: true }, adminToken);
    assert.equal(autoV1.status, 200);
    assert.equal(autoV1.data.format, PACK_FORMAT);
    assert.ok(!autoV1.raw.includes(g2Img.id));
    assert.ok(!autoV1.raw.includes(G2));

    // 2. Explicit v2 export via HTTP -> v2
    const explicitV2 = await f.request(
        `/api/g/${G}/packs/export`,
        'POST',
        { complete: true, format: PACK_FORMAT_V2 },
        adminToken,
    );
    assert.equal(explicitV2.status, 200);
    assert.equal(explicitV2.data.format, PACK_FORMAT_V2);

    // 3. Invalid format rejected 400 unsupported_pack_version
    const badFormat = await f.request(
        `/api/g/${G}/packs/export`,
        'POST',
        { complete: true, format: 'typecheck-pack-v99' },
        adminToken,
    );
    assert.equal(badFormat.status, 400);
    assert.equal(badFormat.data.error, 'unsupported_pack_version');

    // 4. GET /packs/starters includes jev-1.16-moderation-suite-v2 and GET /packs/starter/jev-1.16-moderation-suite-v2 returns it
    const startersRes = await f.request(`/api/g/${G}/packs/starters`, 'GET', undefined, adminToken);
    assert.equal(startersRes.status, 200);
    assert.ok(startersRes.data.some((s: any) => s.id === 'jev-1.16-moderation-suite-v2' && s.format === PACK_FORMAT_V2));

    const v2StarterRes = await f.request(
        `/api/g/${G}/packs/starter/jev-1.16-moderation-suite-v2`,
        'GET',
        undefined,
        adminToken,
    );
    assert.equal(v2StarterRes.status, 200);
    assert.equal(v2StarterRes.data.format, PACK_FORMAT_V2);

    // 5. #49 Cross-guild isolation: admin in G cannot preview/apply/export against G2, and non-manager MOD is rejected 403
    const crossGuild = await f.request(`/api/g/${G2}/packs/export`, 'POST', { complete: true }, adminToken);
    assert.equal(crossGuild.status, 403);
    const packs = new Packs(f.services);
    await assertRejectsAppError(packs.preview(G, MOD, explicitV2.data), 'server_management_required', 403);
    await assertRejectsAppError(packs.preview(G2, ADMIN, explicitV2.data), 'not_a_guild_member', 403);
});

// ---------------------------------------------------------------------------
// 6. Activity Packs UI DOM Rendering (PACK V1/V2 Badges, Choice Channel
//    Mappings, Format Export Selector) & Zero innerHTML Sink Guard
// ---------------------------------------------------------------------------

class MockTextNode {
    parentNode: MockElement | null = null;
    constructor(public textContent: string) {}
    get isConnected(): boolean {
        return this.parentNode?.isConnected ?? false;
    }
    remove(): void {
        this.parentNode?.removeChild(this);
    }
}

type MockChild = MockElement | MockTextNode;

class MockEvent {
    defaultPrevented = false;
    constructor(public type: string, init?: { cancelable?: boolean }) {
        void init;
    }
    preventDefault(): void {
        this.defaultPrevented = true;
    }
}

class MockElement {
    tagName: string;
    childNodes: MockChild[] = [];
    parentNode: MockElement | null = null;
    attributes = new Map<string, string>();
    dataset: Record<string, string> = {};
    listeners = new Map<string, Set<(event: any) => void>>();
    className = '';
    id = '';
    disabled = false;
    checked = false;
    multiple = false;
    selected = false;
    type = '';
    name = '';
    placeholder = '';
    accept = '';
    label = '';
    files: File[] | null = null;
    private _value = '';

    classList = {
        add: (...names: string[]) => {
            const set = new Set(this.className.split(/\s+/).filter(Boolean));
            for (const n of names) set.add(n);
            this.className = [...set].join(' ');
        },
        remove: (...names: string[]) => {
            const set = new Set(this.className.split(/\s+/).filter(Boolean));
            for (const n of names) set.delete(n);
            this.className = [...set].join(' ');
        },
        contains: (name: string) => this.className.split(/\s+/).includes(name),
    };

    constructor(tag: string, private readonly doc: MockDocument) {
        this.tagName = tag.toUpperCase();
    }

    get value(): string {
        if (this.tagName === 'SELECT') {
            const opts = this.options;
            if (this._value && opts.some(o => o.value === this._value))
                return this._value;
            const sel = opts.find(o => o.selected);
            return sel?.value ?? opts[0]?.value ?? this._value;
        }
        return this._value;
    }

    set value(v: string) {
        this._value = String(v);
        if (this.tagName === 'SELECT') {
            for (const o of this.options)
                o.selected = o.value === this._value;
        }
    }

    get options(): MockElement[] {
        return this.querySelectorAll('option');
    }

    get isConnected(): boolean {
        let cur: MockElement | null = this;
        while (cur) {
            if (cur === this.doc.body) return true;
            cur = cur.parentNode;
        }
        return false;
    }

    get textContent(): string {
        return this.childNodes.map(c => c.textContent).join('');
    }

    set textContent(v: string) {
        for (const c of this.childNodes) c.parentNode = null;
        this.childNodes = v ? [new MockTextNode(String(v))] : [];
    }

    setAttribute(key: string, value: string): void {
        if (key === 'id') this.id = value;
        if (key === 'class') this.className = value;
        if (key === 'type') this.type = value;
        this.attributes.set(key, String(value));
    }

    getAttribute(key: string): string | null {
        if (key === 'id' && this.id) return this.id;
        if (key === 'class' && this.className) return this.className;
        if (key === 'type' && this.type) return this.type;
        return this.attributes.get(key) ?? null;
    }

    removeAttribute(key: string): void {
        if (key === 'id') this.id = '';
        if (key === 'class') this.className = '';
        if (key === 'type') this.type = '';
        this.attributes.delete(key);
    }

    append(...nodes: (MockChild | string)[]): void {
        for (const raw of nodes) {
            const node = typeof raw === 'string' ? new MockTextNode(raw) : raw;
            if (node.parentNode) node.parentNode.removeChild(node);
            node.parentNode = this;
            this.childNodes.push(node);
        }
    }

    prepend(...nodes: (MockChild | string)[]): void {
        const list = nodes.map(raw => (typeof raw === 'string' ? new MockTextNode(raw) : raw));
        for (const node of list) {
            if (node.parentNode) node.parentNode.removeChild(node);
            node.parentNode = this;
        }
        this.childNodes.unshift(...list);
    }

    removeChild(node: MockChild): void {
        const idx = this.childNodes.indexOf(node);
        if (idx >= 0) {
            this.childNodes.splice(idx, 1);
            node.parentNode = null;
        }
    }

    replaceChildren(...nodes: (MockChild | string)[]): void {
        for (const c of this.childNodes) c.parentNode = null;
        this.childNodes = [];
        this.append(...nodes);
    }

    contains(node: MockChild | null): boolean {
        let cur: MockChild | null = node;
        while (cur) {
            if (cur === this) return true;
            cur = cur.parentNode;
        }
        return false;
    }

    addEventListener(type: string, fn: (event: any) => void): void {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type)!.add(fn);
    }

    dispatchEvent(event: MockEvent): boolean {
        for (const fn of [...(this.listeners.get(event.type) ?? [])])
            fn(event);
        return !event.defaultPrevented;
    }

    click(): void {
        if (this.disabled) return;
        this.dispatchEvent(new MockEvent('click'));
    }

    querySelectorAll(selector: string): MockElement[] {
        const out: MockElement[] = [];
        const walk = (el: MockElement) => {
            for (const c of el.childNodes) {
                if (c instanceof MockElement) {
                    if (
                        (selector.startsWith('.') && c.classList.contains(selector.slice(1)))
                        || (!selector.startsWith('.') && c.tagName === selector.toUpperCase())
                    ) {
                        out.push(c);
                    }
                    walk(c);
                }
            }
        };
        walk(this);
        return out;
    }
}

class MockDocument {
    body: MockElement;
    constructor() {
        this.body = new MockElement('body', this);
    }
    createElement(tag: string): MockElement {
        return new MockElement(tag, this);
    }
    createTextNode(text: string): MockTextNode {
        return new MockTextNode(text);
    }
}

async function flushMicrotasks(turns = 12): Promise<void> {
    for (let i = 0; i < turns; i++)
        await new Promise<void>(r => setTimeout(r, 0));
}

test('packsPage renders PACK V1/V2 & capability badges, choice review channelSelect bindings, and Pack format selector with zero innerHTML', async (t) => {
    const packsUiSource = await readFile(resolve(process.cwd(), 'activity/src/pages/packs.ts'), 'utf8');
    assert.ok(!/\binnerHTML\b|\bouterHTML\b|\binsertAdjacentHTML\b/.test(packsUiSource), 'activity/src/pages/packs.ts must have zero innerHTML sinks');
    const packsServerSource = await readFile(resolve(process.cwd(), 'server/packs.ts'), 'utf8');
    assert.ok(!/from\s+['"]sharp['"]/.test(packsServerSource), 'server/packs.ts must not import sharp directly');

    const doc = new MockDocument();
    const prevDoc = (globalThis as any).document;
    const prevNode = (globalThis as any).Node;
    const prevFetch = globalThis.fetch;
    (globalThis as any).document = doc;
    (globalThis as any).Node = MockElement;

    const buttonErrors: unknown[] = [];
    setButtonErrorHandler(err => buttonErrors.push(err));

    const v2ChoicePack: Pack = {
        format: PACK_FORMAT_V2,
        id: 'ui-v2-choice-pack',
        version: '2.0.0',
        description: 'V2 pack with choice review channel and exemplars',
        compatibility: { app: '0.1.0', schema: '004', prompt: 'image-content-v1', normalization: '1', model: 'jev-1.16.0' },
        provenance: { source: 'test', redistribution: 'mit' },
        components: [
            {
                id: 'img-ex',
                kind: 'images',
                name: 'Exemplar Ref',
                dependencies: [],
                value: { asset: 'asset-a', enabled: true, groupId: null },
            },
            {
                id: 'rule-choice',
                kind: 'rules',
                name: 'Scam Triage',
                dependencies: ['image:img-ex'],
                value: {
                    type: 'choice',
                    choice: structuredClone(CHOICE_STARTERS[0]!.definition),
                    exemplars: [{ imageId: 'img-ex', label: 'positive' }],
                    referenceId: null,
                    groupId: null,
                    mode: 'exact',
                    threshold: 0.75,
                    action: 'review',
                    timeoutSeconds: 600,
                    deleteMessage: false,
                    priority: 1,
                    enabled: false,
                    automatic: false,
                    secondVerification: true,
                    reason: 'triage',
                },
            },
        ],
        assets: [{ id: 'asset-a', sha256: createHash('sha256').update(PNG).digest('hex'), base64: PNG.toString('base64') }],
        policy: {
            settings: { scoreRulesEnabled: true },
            bindings: [
                { id: 'channel-choice-scam', kind: 'channel', purpose: 'choice_review:rule-choice:scam' },
            ],
            grants: [],
        },
        evidence: [],
    };
    v2ChoicePack.components[1]!.value.choice.categories[2].reviewChannelId = 'channel-choice-scam';

    const requests: { url: string; method: string; body: any }[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        requests.push({ url, method, body });
        if (url.endsWith('/packs/starters'))
            return Response.json(STARTER_PACKS);
        if (url.endsWith('/packs/starter/jev-1.16-moderation-suite-v2'))
            return Response.json(await starterPack(process.cwd(), 'jev-1.16-moderation-suite-v2'));
        if (url.endsWith('/images') || url.endsWith('/groups') || url.endsWith('/rules') || url.endsWith('/packs/definitions') || url.endsWith('/packs/history'))
            return Response.json([]);
        if (url.endsWith('/meta')) {
            return Response.json({
                name: 'Test Guild',
                channels: [
                    { id: CHANNEL, name: 'general', type: 0 },
                    { id: CHANNEL_2, name: 'scam-triage', type: 5 },
                    { id: CHANNEL_VOICE, name: 'voice', type: 2 },
                    { id: CHANNEL_FORUM, name: 'forum', type: 15 },
                ],
                roles: [{ id: ROLE, name: 'Mods', position: 1 }],
            });
        }
        if (url.endsWith('/packs/preview')) {
            const p = body.pack as Pack;
            const preview: PackPreview = {
                token: 'tok-v2',
                digest: 'a'.repeat(64),
                pack: {
                    id: p.id,
                    version: p.version,
                    description: p.description,
                    format: p.format,
                    v2Features: detectPackV2Features(p),
                },
                components: p.components.map(c => ({
                    id: c.id,
                    kind: c.kind,
                    name: c.name,
                    status: 'addition',
                    choice: 'add',
                    dependencies: c.dependencies,
                })),
                bindings: p.policy?.bindings ?? [],
                warnings: [],
                evidence: [],
                intendedRules: p.components
                    .filter(c => c.kind === 'rules')
                    .map(c => ({ name: c.name, policy: { ...c.value, name: c.name } as any })),
                intendedSettings: p.policy?.settings ?? null,
                policyChanges: [],
                grants: [],
            };
            return Response.json(preview);
        }
        if (url.endsWith('/packs/export')) {
            return Response.json({
                ...v2ChoicePack,
                format: body.format ?? PACK_FORMAT_V2,
            });
        }
        return Response.json({ ok: true });
    }) as typeof fetch;

    t.after(() => {
        resetAppState();
        (globalThis as any).document = prevDoc;
        (globalThis as any).Node = prevNode;
        globalThis.fetch = prevFetch;
    });

    resetAppState();
    state.session = 'tok';
    state.guild = G;
    state.settings = { value: structuredClone(DEFAULT_SETTINGS), revision: 1 };
    state.authority = {
        userId: ADMIN,
        guildId: G,
        owner: false,
        administrator: true,
        roles: [],
        capabilities: [...CAPABILITIES],
    } as Authority;
    state.status = doc.createElement('div') as unknown as HTMLDivElement;

    const root = doc.createElement('main');
    doc.body.append(root);
    await packsPage(root as unknown as HTMLElement, async () => {});

    // 1. Starter cards render PACK V1 and PACK V2 badges + detected v2 capability badges
    const starterCards = root.querySelectorAll('.pack-starter');
    assert.equal(starterCards.length, STARTER_PACKS.length);
    const v2Card = starterCards.find(c => c.textContent.includes('Jev 1.16 moderation suite'))!;
    assert.ok(v2Card.textContent.includes('PACK V2'));
    assert.ok(v2Card.textContent.includes('score'));
    assert.ok(v2Card.textContent.includes('choice'));
    assert.ok(v2Card.textContent.includes('box'));
    const v1Card = starterCards.find(c => c.textContent.includes('Scam references'))!;
    assert.ok(v1Card.textContent.includes('PACK V1'));

    // 2. Loading a v2 pack with choice_review binding renders channelSelect (text/announcement only) & PACK V2 preview
    const fileInput = root.querySelectorAll('input').find(i => i.type === 'file')!;
    fileInput.files = [new File([JSON.stringify(v2ChoicePack)], 'v2.json', { type: 'application/json' })];
    fileInput.dispatchEvent(new MockEvent('change'));
    await flushMicrotasks(15);

    const choiceSelect = root
        .querySelectorAll('select')
        .find(s => s.options.some(o => o.textContent.includes('Clear review channel')))!;
    assert.ok(choiceSelect, 'Choice review binding must render channelSelect');
    const channelValues = choiceSelect.options.map(o => o.value).filter(Boolean);
    assert.deepEqual(channelValues, [CHANNEL, CHANNEL_2], 'Choice review channelSelect must filter out voice/forum channels');
    choiceSelect.value = CHANNEL_2;
    choiceSelect.dispatchEvent(new MockEvent('change'));

    const previewBtn = root.querySelectorAll('button').find(b => b.textContent === 'Validate and preview import')!;
    previewBtn.click();
    await flushMicrotasks(15);

    const previewReq = requests.find(r => r.url.endsWith('/packs/preview'))!;
    assert.equal(previewReq.body.options.mappings['channel-choice-scam'], CHANNEL_2);
    assert.ok(root.textContent.includes('PACK V2'));
    assert.ok(root.textContent.includes('exemplars'));
    assert.ok(root.textContent.includes('choice'));

    // 3. Export form exposes Pack format selector (Auto / v2 / v1)
    const formatSelect = root
        .querySelectorAll('select')
        .find(s => s.options.some(o => o.textContent === 'Auto (v2 when needed)'))!;
    assert.ok(formatSelect, 'Export form must render Pack format selector');
    assert.equal(formatSelect.value, 'auto');

    const exportBtn = root.querySelectorAll('button').find(b => b.textContent === 'Preview export')!;
    // Auto omits format
    exportBtn.click();
    await flushMicrotasks(15);
    const autoExportReq = requests.filter(r => r.url.endsWith('/packs/export')).at(-1)!;
    assert.equal(autoExportReq.body.format, undefined);

    // Explicit v2 sends format: 'typecheck-pack-v2'
    formatSelect.value = PACK_FORMAT_V2;
    exportBtn.click();
    await flushMicrotasks(15);
    const v2ExportReq = requests.filter(r => r.url.endsWith('/packs/export')).at(-1)!;
    assert.equal(v2ExportReq.body.format, PACK_FORMAT_V2);

    // Explicit v1 sends format: 'typecheck-pack-v1'
    formatSelect.value = PACK_FORMAT;
    exportBtn.click();
    await flushMicrotasks(15);
    const v1ExportReq = requests.filter(r => r.url.endsWith('/packs/export')).at(-1)!;
    assert.equal(v1ExportReq.body.format, PACK_FORMAT);

    assert.equal(buttonErrors.length, 0, `Unexpected UI button errors: ${String(buttonErrors)}`);
});
