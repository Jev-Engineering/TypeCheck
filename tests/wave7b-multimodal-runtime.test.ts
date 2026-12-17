import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import sharp from 'sharp';
import { CONTENT_PRESETS } from '../shared/content.js';
import {
    AppError,
    DEFAULT_SETTINGS,
    baseRecord,
    type Calibration,
    type Evaluation,
    type ImageMessage,
    type ModerationEvent,
    type ReferenceImage,
    type Rule,
    type Settings,
} from '../shared/domain.js';
import {
    MULTIMODAL_LIMITS,
    embedDigest,
    replyDigest,
    sanitizeEmbeds,
    type DiscordEmbed,
    type RepliedToContext,
} from '../shared/multimodal.js';
import { CHOICE_STARTERS, SCORE_STARTERS } from '../shared/primitives.js';
import { TEXT_VERSION, type TextDefinition } from '../shared/text.js';
import type { Config } from '../server/config.js';
import { makeBatchedContentRequest, makeContentRequest } from '../server/content.js';
import { DiscordRest, parseDiscordMessage } from '../server/discord.js';
import { Gateway } from '../server/gateway.js';
import { createHttp } from '../server/http.js';
import { NORMALIZATION_HASH_VERSION, normalize } from '../server/images.js';
import { LONG_CONTEXT_HEADER } from '../server/jev-budget.js';
import {
    makeMultimodalBatchRequest,
    makeMultimodalContentRequest,
    parseMultimodalBatchResult,
    type ResolvedExemplar,
} from '../server/multimodal.js';
import { fingerprint } from '../server/policy.js';
import {
    makeBatchedChoiceImageRequest,
    makeBatchedScoreImageRequest,
    makeChoiceImageRequest,
    makeChoiceTextRequest,
    makeScoreImageRequest,
    makeScoreTextRequest,
} from '../server/primitives.js';
import { makeBatchedTextRequest, makeTextRequest, textDigest } from '../server/text.js';
import { Worker } from '../server/worker.js';
import { ADMIN, CHANNEL, G, G2, MOD, PNG, USER, enable, fixture, message, rule } from './helpers.js';

let cachedAltPng: Buffer | null = null;
async function getAltPng(): Promise<Buffer> {
    if (!cachedAltPng) {
        cachedAltPng = await sharp({
            create: { width: 8, height: 8, channels: 3, background: { r: 210, g: 35, b: 35 } },
        }).png().toBuffer();
    }
    return cachedAltPng;
}

const TEXT_DEF: TextDefinition = {
    version: TEXT_VERSION,
    preset: 'scams',
    presetVersion: 1,
    question: 'Does the posting author solicit money or credentials through deceptive claims?',
    positive: 'Active deceptive solicitation or credential harvesting by the posting author.',
    negative: 'Benign conversation, scam warnings, reports, or neutral quotations.',
    exceptions: 'Exclude warnings, reports, and neutral quotations.',
    contextRequirements: 'Require observable posting author endorsement or solicitation.',
    requirePromotion: true,
    configured: true,
};

function makeContentRule(overrides: Partial<Rule> = {}): Rule {
    const def = structuredClone(CONTENT_PRESETS[0]!.definition);
    def.contextSource = 'posting_message';
    return {
        ...baseRecord(G, randomUUID()),
        name: 'Scam multimodal content',
        type: 'content',
        referenceId: null,
        groupId: null,
        mode: 'exact',
        threshold: 0.75,
        action: 'delete',
        timeoutSeconds: 600,
        deleteMessage: true,
        priority: 10,
        enabled: true,
        automatic: true,
        secondVerification: false,
        reason: 'Detected deceptive solicitation',
        approval: null,
        content: def,
        ...overrides,
    };
}

function makeTextRule(overrides: Partial<Rule> = {}): Rule {
    return {
        ...baseRecord(G, randomUUID()),
        name: 'Scam text rule',
        type: 'text',
        referenceId: null,
        groupId: null,
        mode: 'exact',
        threshold: 0.75,
        action: 'delete',
        timeoutSeconds: 600,
        deleteMessage: true,
        priority: 5,
        enabled: true,
        automatic: true,
        secondVerification: false,
        reason: 'Detected deceptive text',
        approval: null,
        text: structuredClone(TEXT_DEF),
        ...overrides,
    };
}

function makeScoreRule(modality: 'image' | 'text', overrides: Partial<Rule> = {}): Rule {
    const starter = SCORE_STARTERS.find(s => s.definition.modality === modality)!;
    const def = structuredClone(starter.definition);
    return {
        ...baseRecord(G, randomUUID()),
        name: `Score ${modality} rule`,
        type: 'score',
        referenceId: null,
        groupId: null,
        mode: 'exact',
        threshold: 0.7,
        action: 'review',
        timeoutSeconds: 600,
        deleteMessage: false,
        priority: 4,
        enabled: true,
        automatic: false,
        secondVerification: false,
        reason: 'Score threshold exceeded',
        approval: null,
        score: def,
        ...overrides,
    };
}

function makeChoiceRule(modality: 'image' | 'text', overrides: Partial<Rule> = {}): Rule {
    const starter = CHOICE_STARTERS.find(s => s.definition.modality === modality)!;
    const def = structuredClone(starter.definition);
    return {
        ...baseRecord(G, randomUUID()),
        name: `Choice ${modality} rule`,
        type: 'choice',
        referenceId: null,
        groupId: null,
        mode: 'exact',
        threshold: 0.7,
        action: 'review',
        timeoutSeconds: 600,
        deleteMessage: false,
        priority: 3,
        enabled: true,
        automatic: false,
        secondVerification: false,
        reason: 'Choice category matched',
        approval: null,
        choice: def,
        ...overrides,
    };
}

function createTestConfig(objectDir: string): Config {
    return {
        port: 0,
        production: false,
        publicOrigin: 'https://activity.example',
        enforcementApproved: true,
        apiOnly: true,
        migrateOnStart: false,
        databaseUrl: 'postgres://localhost/test',
        objectDir,
        masterKey: randomBytes(32).toString('base64'),
        botToken: 'bot-token',
        clientId: '100000000000000099',
        clientSecret: 'client-secret',
        model: 'jev-1.16.0',
        trustProxyHops: 0,
    };
}

async function startApiServer(
    t: test.TestContext,
    f: Awaited<ReturnType<typeof fixture>>,
) {
    const server = createHttp(f.services, createTestConfig(f.objects.root), process.cwd(), async () => true);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise<void>(resolve => {
        server.closeAllConnections();
        server.close(() => resolve());
    }));
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    const api = async (
        sessionToken: string | null,
        path: string,
        method = 'GET',
        body?: unknown,
    ) => {
        const res = await fetch(`${base}${path}`, {
            method,
            headers: {
                Origin: 'https://activity.example',
                ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}),
                ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
            },
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        const text = await res.text();
        let json: any = null;
        try { json = text ? JSON.parse(text) : null; } catch { json = text; }
        return { status: res.status, body: json };
    };
    const login = async (code: string, guildId = G): Promise<string> => {
        const start = await api(null, '/api/auth/start', 'POST', {});
        assert.equal(start.status, 200);
        const ex = await api(null, '/api/auth/exchange', 'POST', { code, nonce: start.body.nonce, guildId });
        assert.equal(ex.status, 200);
        return ex.body.sessionToken as string;
    };
    return { base, login, api };
}

test('parseDiscordMessage parses transient embeds & strict same-guild repliedTo while stripping raw context when includeContext=false (#114, #116, #49)', () => {
    const rawSameGuild = {
        guild_id: G,
        channel_id: CHANNEL,
        id: '100000000000000501',
        author: { id: USER, bot: false },
        content: 'Watch out, this looks fake',
        attachments: [],
        embeds: [
            {
                title: 'Free Nitro Claim',
                description: 'Send seed phrase now',
                url: 'https://phish.example/claim',
                image: { url: 'https://cdn.example/banner.png' },
                footer: { text: 'Urgent' },
            },
            {
                url: 'javascript:alert(1)',
            },
        ],
        message_reference: {
            guild_id: G,
            channel_id: CHANNEL,
            message_id: '100000000000000500',
            type: 0,
        },
        referenced_message: {
            id: '100000000000000500',
            author: { id: '100000000000000099' },
            content: 'DM me for guaranteed 10x crypto return',
        },
    };

    // Default (includeContext=false): ZERO raw content/embed/reply text retained, only SHA-256 digests.
    const stripped = parseDiscordMessage(rawSameGuild, false);
    const strippedJson = JSON.stringify(stripped);
    assert.equal(stripped.content, undefined);
    assert.equal(stripped.embeds, undefined);
    assert.equal(stripped.repliedTo, undefined);
    assert.equal(strippedJson.includes('Free Nitro Claim'), false);
    assert.equal(strippedJson.includes('guaranteed 10x crypto'), false);
    assert.equal(strippedJson.includes('Watch out'), false);
    assert.match(stripped.embedDigest ?? '', /^[a-f0-9]{64}$/);
    assert.match(stripped.replyDigest ?? '', /^[a-f0-9]{64}$/);

    // Transient (includeContext=true): sanitized embeds & same-guild repliedTo included.
    const transient = parseDiscordMessage(rawSameGuild, true);
    assert.equal(transient.embeds?.length, 1);
    assert.equal(transient.embeds?.[0]?.title, 'Free Nitro Claim');
    assert.equal(transient.embedDigest, embedDigest(transient.embeds));
    assert.equal(transient.repliedTo?.sameGuild, true);
    assert.equal(transient.repliedTo?.messageId, '100000000000000500');
    assert.equal(transient.repliedTo?.authorId, '100000000000000099');
    assert.equal(transient.replyDigest, replyDigest(transient.repliedTo));

    // Cross-guild message_reference.guild_id MUST be rejected (#49, #116).
    const crossGuildRef = parseDiscordMessage({
        ...rawSameGuild,
        message_reference: { guild_id: G2, channel_id: CHANNEL, message_id: '100000000000000500', type: 0 },
    }, true);
    assert.equal(crossGuildRef.repliedTo, undefined);
    assert.equal(crossGuildRef.replyDigest, undefined);

    // Cross-guild referenced_message.guild_id MUST be rejected even when message_reference.guild_id matches.
    const crossGuildRefMsg = parseDiscordMessage({
        ...rawSameGuild,
        referenced_message: { ...rawSameGuild.referenced_message, guild_id: G2 },
    }, true);
    assert.equal(crossGuildRefMsg.repliedTo, undefined);
    assert.equal(crossGuildRefMsg.replyDigest, undefined);

    // Discord forward (message_reference.type === 1) MUST be rejected.
    const forwarded = parseDiscordMessage({
        ...rawSameGuild,
        message_reference: { guild_id: G, channel_id: CHANNEL, message_id: '100000000000000500', type: 1 },
    }, true);
    assert.equal(forwarded.repliedTo, undefined);
    assert.equal(forwarded.replyDigest, undefined);

    // Referenced message with NO guild proof MUST be rejected.
    const unproven = parseDiscordMessage({
        ...rawSameGuild,
        message_reference: undefined,
    }, true);
    assert.equal(unproven.repliedTo, undefined);
    assert.equal(unproven.replyDigest, undefined);
});

test('Gateway refetches partial embed MESSAGE_UPDATE (missing content) to preserve full transient context (#114)', async (t) => {
    const originalWs = globalThis.WebSocket;
    const sockets: any[] = [];
    class MockWs {
        static OPEN = 1;
        readyState = 1;
        listeners = new Map<string, ((e: any) => void)[]>();
        constructor(_url: string) { sockets.push(this); }
        addEventListener(type: string, fn: (e: any) => void) {
            const arr = this.listeners.get(type) ?? [];
            arr.push(fn);
            this.listeners.set(type, arr);
        }
        send() { }
        close() {
            this.readyState = 3;
            for (const fn of this.listeners.get('close') ?? []) fn({ code: 1000 });
        }
        receive(payload: unknown) {
            const data = JSON.stringify(payload);
            for (const fn of this.listeners.get('message') ?? []) fn({ data });
        }
    }
    (globalThis as any).WebSocket = MockWs;
    t.after(() => { (globalThis as any).WebSocket = originalWs; });

    const rest = new DiscordRest('token', 'cid', 'csec', (async () => Response.json({ url: 'wss://gateway.discord.gg' })) as typeof fetch);
    rest.botId = '100000000000000014';
    const refetchCalls: string[] = [];
    const expectedEmbeds = sanitizeEmbeds([{ title: 'Unfurled Scam Card', description: 'Claim prize' }]);
    rest.currentMessage = async (channel: string, messageId: string): Promise<ImageMessage> => {
        refetchCalls.push(`${channel}:${messageId}`);
        return {
            guildId: G,
            channelId: channel,
            messageId,
            userId: USER,
            bot: false,
            webhook: false,
            content: 'Original caption preserved',
            embeds: expectedEmbeds,
            embedDigest: embedDigest(expectedEmbeds),
            attachments: [],
        };
    };

    const received: ImageMessage[] = [];
    const gw = new Gateway(rest, 'token', async m => { received.push(m); }, () => { }, async () => true, { identifyIntervalMs: 0 });
    const runPromise = gw.run();
    t.after(async () => { gw.stop(); await runPromise; });

    await new Promise(r => setTimeout(r, 10));
    const ws = sockets[0]!;
    ws.receive({ op: 10, d: { heartbeat_interval: 60000 } });
    ws.receive({ op: 0, s: 1, t: 'READY', d: { session_id: 's1', resume_gateway_url: 'wss://gateway.discord.gg' } });
    // Partial embed update that includes author & attachments but omits content -> must refetch!
    ws.receive({
        op: 0,
        s: 2,
        t: 'MESSAGE_UPDATE',
        d: {
            guild_id: G,
            channel_id: CHANNEL,
            id: '100000000000000777',
            author: { id: USER, bot: false },
            attachments: [],
            embeds: [{ title: 'Unfurled Scam Card', description: 'Claim prize' }],
        },
    });

    await new Promise(r => setTimeout(r, 30));
    assert.deepEqual(refetchCalls, [`${CHANNEL}:100000000000000777`]);
    assert.equal(received.length, 1);
    assert.equal(received[0]!.content, 'Original caption preserved');
    assert.equal(received[0]!.embeds?.[0]?.title, 'Unfurled Scam Card');
    assert.equal(received[0]!.embedDigest, embedDigest(expectedEmbeds));
});

test('Worker enforces zero raw retention in persisted jobs, invalidates stale jobs on embed/reply edits, and runs unified multimodal whole-message state (#114, #116)', async (t) => {
    const f = await fixture(t);
    const contentRule = makeContentRule();
    const sVer = await f.store.getSettings(G);
    const nextSettings: Settings = {
        ...sVer.value,
        channels: [CHANNEL],
        enforcement: true,
        embedModerationEnabled: true,
        multimodalStateEnabled: true,
        replyContextEnabled: true,
    };
    await f.store.putSettings(G, nextSettings, sVer.revision);
    contentRule.approval = {
        fingerprint: fingerprint(contentRule, [f.ref], nextSettings),
        actor: ADMIN,
        at: new Date().toISOString(),
        note: 'Unit-test multimodal approval fixture; not production evidence',
    };
    await f.store.put('rules', contentRule, 0);

    const altPng = await getAltPng();
    const img1 = await normalize(PNG);
    const img2 = await normalize(altPng);
    const embedV1: DiscordEmbed[] = [{ title: 'Benign Preview', description: 'Normal link summary' }];
    const embedV2: DiscordEmbed[] = [{ title: 'URGENT PHISHING CLAIM', description: 'Send recovery phrase now' }];
    const replyV1: RepliedToContext = {
        messageId: '100000000000000800',
        authorId: '100000000000000088',
        content: 'Original replied-to message from another user',
        sameGuild: true,
    };

    const msgId = '100000000000000801';
    const att1 = { id: '100000000000000811', url: `https://cdn.discordapp.com/attachments/${CHANNEL}/100000000000000811/a.png`, size: PNG.length, contentType: 'image/png', filename: 'a.png' };
    const att2 = { id: '100000000000000812', url: `https://cdn.discordapp.com/attachments/${CHANNEL}/100000000000000812/b.png`, size: altPng.length, contentType: 'image/png', filename: 'b.png' };
    const initialMsg: ImageMessage = {
        guildId: G,
        channelId: CHANNEL,
        messageId: msgId,
        userId: USER,
        bot: false,
        webhook: false,
        content: 'SECRET_CAPTION_NEVER_STORE',
        embeds: embedV1,
        embedDigest: embedDigest(embedV1),
        repliedTo: replyV1,
        replyDigest: replyDigest(replyV1),
        attachments: [att1, att2],
    };

    const worker = new Worker(
        f.services,
        async (a) => (a.id === att1.id ? img1 : img2),
        true,
    );

    // 1. Ingest message: verify persisted job strips ALL raw content/embeds/repliedTo and stores ONLY digests!
    await worker.ingest(initialMsg);
    const job1 = await f.store.claim();
    assert.ok(job1, 'expected queued job');
    const job1Serialized = JSON.stringify(job1);
    assert.equal(job1Serialized.includes('SECRET_CAPTION_NEVER_STORE'), false);
    assert.equal(job1Serialized.includes('Benign Preview'), false);
    assert.equal(job1Serialized.includes('Original replied-to message'), false);
    assert.equal(job1.message.content, undefined);
    assert.equal(job1.message.embeds, undefined);
    assert.equal(job1.message.repliedTo, undefined);
    assert.equal(job1.message.embedDigest, embedDigest(embedV1));
    assert.equal(job1.message.replyDigest, replyDigest(replyV1));
    assert.equal(job1.message.textDigest, textDigest('SECRET_CAPTION_NEVER_STORE'));

    // 2. Simulate embed edit before processing: process() must abort stale job, audit embed_job.stale, and re-enqueue!
    const editedMsg: ImageMessage = {
        ...initialMsg,
        embeds: embedV2,
        embedDigest: embedDigest(embedV2),
    };
    f.discord.messages.set(msgId, editedMsg);
    await worker.process(job1.message);
    await f.store.finish(job1.id, null);

    assert.equal(f.control.calls, 0, 'stale embed job must not call Jev');
    const auditsAfterStale = await f.store.all('audit', G);
    assert.ok(auditsAfterStale.some((a: any) => a.event === 'embed_job.stale' && a.target === msgId));

    // 3. Re-enqueued job has distinct signature (from new embedDigest) and executes unified multimodal whole-message pass!
    const job2 = await f.store.claim();
    assert.ok(job2, 'embed edit must enqueue a new job with distinct signature');
    assert.notEqual(job2.signature, job1.signature);
    assert.equal(job2.message.embedDigest, embedDigest(embedV2));
    assert.equal(JSON.stringify(job2).includes('URGENT PHISHING CLAIM'), false);

    await worker.process(job2.message);
    await f.store.finish(job2.id, null);

    // Verify SINGLE unified Jev multimodal request containing both attachments, caption, embeds, and speaker-isolated repliedTo!
    assert.equal(f.control.calls, 1, 'multimodal mode must evaluate both attachments + caption + embeds + reply in ONE Jev call');
    const captured = f.control.requests[0]!;
    assert.equal(captured.decoded.request.state.mode, 'multimodal_whole_message');
    assert.equal(captured.decoded.request.state.attachments.length, 2);
    assert.equal(captured.decoded.parts.has('submitted_0'), true);
    assert.equal(captured.decoded.parts.has('submitted_1'), true);
    assert.equal(captured.decoded.request.state.content, 'SECRET_CAPTION_NEVER_STORE');
    assert.equal(captured.decoded.request.state.embeds[0].title, 'URGENT PHISHING CLAIM');
    assert.ok(String(captured.decoded.request.state.embedText).includes('URGENT PHISHING CLAIM'));
    assert.equal(captured.decoded.request.state.repliedTo.authorRole, 'replied_to_author');
    assert.ok(String(captured.decoded.request.state.repliedTo.speakerIsolation).includes('NEVER attribute'));

    // Verify analytics recorded analysisKind: 'multimodal'
    assert.equal(f.store.analytics.records.size, 1);
    const attempt = [...f.store.analytics.records.values()][0]!;
    assert.equal(attempt.analysisKind, 'multimodal');

    // Verify single sanction executed cleanly on Discord!
    assert.equal(f.discord.performed.length, 1);
    assert.equal(f.discord.performed[0]!.action, 'delete');
    assert.equal(f.discord.performed[0]!.message.embeds, undefined);
    assert.equal(f.discord.performed[0]!.message.repliedTo, undefined);

    // Verify ZERO raw user content in evaluations, events, audit, or notifications!
    const allEvaluations = await f.store.all<Evaluation>('evaluations', G);
    const allEvents = await f.store.all<ModerationEvent>('events', G);
    const allAudits = await f.store.all('audit', G);
    const persistedBlob = JSON.stringify({ allEvaluations, allEvents, allAudits, notifications: f.discord.notifications });
    for (const secret of ['SECRET_CAPTION_NEVER_STORE', 'URGENT PHISHING CLAIM', 'Send recovery phrase now', 'Original replied-to message']) {
        assert.equal(persistedBlob.includes(secret), false, `persisted storage leaked raw content: ${secret}`);
    }
    assert.equal(allEvaluations[0]!.attachmentId, 'multimodal');
});

test('Worker suppresses punitive execution if embeds or repliedTo change before execution (#114, #116)', async (t) => {
    const f = await fixture(t);
    const contentRule = makeContentRule();
    const sVer = await f.store.getSettings(G);
    const nextSettings: Settings = {
        ...sVer.value,
        channels: [CHANNEL],
        enforcement: true,
        embedModerationEnabled: true,
        multimodalStateEnabled: true,
        replyContextEnabled: true,
    };
    await f.store.putSettings(G, nextSettings, sVer.revision);
    contentRule.approval = {
        fingerprint: fingerprint(contentRule, [f.ref], nextSettings),
        actor: ADMIN,
        at: new Date().toISOString(),
        note: 'Unit-test pre-execution freshness approval fixture',
    };
    await f.store.put('rules', contentRule, 0);

    const msg = message(9);
    const embedA: DiscordEmbed[] = [{ title: 'Original Embed' }];
    const embedB: DiscordEmbed[] = [{ title: 'Mutated Embed' }];
    msg.embeds = embedA;
    msg.embedDigest = embedDigest(embedA);
    msg.content = 'Check link';

    // First currentMessage returns embedA (during process), second returns embedB (during execute)!
    let fetchCount = 0;
    f.discord.currentMessage = async () => {
        fetchCount++;
        if (fetchCount === 1) return structuredClone(msg);
        return structuredClone({ ...msg, embeds: embedB, embedDigest: embedDigest(embedB) });
    };

    const worker = new Worker(f.services, async () => f.image, true);
    await worker.ingest(msg);
    const job = await f.store.claim();
    assert.ok(job);
    await worker.process(job.message);

    assert.equal(f.discord.performed.length, 0, 'must suppress execution when embeds changed before perform');
    const events = await f.store.all<ModerationEvent>('events', G);
    assert.equal(events.length, 1);
    assert.equal(events[0]!.reason, 'message_embeds_changed');
    assert.equal(events[0]!.reviewStatus, 'open');
});

test('Opt-in disabled defaults never forward embeds, repliedTo, or exemplars during live moderation (#114, #116)', async (t) => {
    const f = await fixture(t);
    const contentRule = makeContentRule({
        exemplars: [{ imageId: f.ref.id, label: 'positive', note: 'Known scam card' }],
    });
    contentRule.content!.contextSource = 'image_only';
    const settings = (await f.store.getSettings(G)).value;
    assert.equal(settings.embedModerationEnabled, false);
    assert.equal(settings.multimodalStateEnabled, false);
    assert.equal(settings.replyContextEnabled, false);
    assert.equal(settings.exemplarsEnabled, false);
    assert.equal(settings.longContextEnabled, false);

    const embeds: DiscordEmbed[] = [{ title: 'Should not be forwarded' }];
    const repliedTo: RepliedToContext = {
        messageId: '100000000000000900',
        authorId: '100000000000000091',
        content: 'Should not be forwarded reply',
        sameGuild: true,
    };

    await f.services.evaluate(
        G,
        'att1',
        f.image,
        [contentRule],
        [f.ref],
        settings,
        'moderation',
        undefined,
        undefined,
        { embeds, repliedTo },
    );

    assert.equal(f.control.calls, 1);
    const req = f.control.requests[0]!;
    assert.equal(req.decoded.request.state.embeds, undefined);
    assert.equal(req.decoded.request.state.repliedTo, undefined);
    assert.equal(req.decoded.parts.has('exemplar_0'), false);
    assert.equal(req.headers[LONG_CONTEXT_HEADER.toLowerCase()], undefined);
});

test('Curated guild exemplars embed into Jev assets/criteria, deduplicate bytes, invalidate fingerprints on rotation, and fail closed if deleted or cross-guild (#116, #49)', async (t) => {
    const f = await fixture(t);
    const imgAlt = await normalize(await getAltPng());
    const negRef: ReferenceImage = {
        ...baseRecord(G, randomUUID()),
        name: 'Benign negative exemplar',
        groupId: null,
        enabled: true,
        objectKey: await f.objects.put(G, imgAlt),
        sha256: imgAlt.sha256,
        hashVersion: NORMALIZATION_HASH_VERSION,
        bytes: imgAlt.bytes.length,
        width: imgAlt.width,
        height: imgAlt.height,
        createdBy: ADMIN,
    };
    await f.store.put('images', negRef, 0);

    // 1. Zero fingerprint drift for existing rules when new toggles are false and exemplars is empty!
    const baseRule = makeContentRule();
    const defaultSettings = structuredClone(DEFAULT_SETTINGS);
    const legacySettings = { ...defaultSettings };
    delete legacySettings.embedModerationEnabled;
    delete legacySettings.multimodalStateEnabled;
    delete legacySettings.longContextEnabled;
    delete legacySettings.replyContextEnabled;
    delete legacySettings.exemplarsEnabled;
    assert.equal(
        fingerprint(baseRule, [f.ref, negRef], defaultSettings),
        fingerprint(baseRule, [f.ref, negRef], legacySettings),
        'fingerprint must have zero drift when new toggles are false/absent and exemplars is empty',
    );

    // 2. Exemplar rotation / label change / toggle change invalidates fingerprint!
    const exemplarRule = makeContentRule({
        exemplars: [
            { imageId: f.ref.id, label: 'positive', note: 'Phishing QR banner' },
            { imageId: negRef.id, label: 'negative', note: 'Legitimate warning screenshot' },
        ],
    });
    exemplarRule.content!.contextSource = 'image_only';
    const settingsOn: Settings = { ...defaultSettings, exemplarsEnabled: true };
    const fpBefore = fingerprint(exemplarRule, [f.ref, negRef], settingsOn);
    const fpDisabled = fingerprint(exemplarRule, [f.ref, negRef], defaultSettings);
    assert.notEqual(fpBefore, fpDisabled, 'toggling exemplarsEnabled must invalidate approval fingerprint');

    const rotatedRef: ReferenceImage = { ...f.ref, revision: f.ref.revision + 1, sha256: createHash('sha256').update('rotated').digest('hex') };
    const fpRotated = fingerprint(exemplarRule, [rotatedRef, negRef], settingsOn);
    assert.notEqual(fpBefore, fpRotated, 'rotating an exemplar image must invalidate approval fingerprint');

    const fpNoteEdited = fingerprint(
        { ...exemplarRule, exemplars: [{ ...exemplarRule.exemplars![0]!, note: 'Updated note' }, exemplarRule.exemplars![1]!] },
        [f.ref, negRef],
        settingsOn,
    );
    assert.notEqual(fpBefore, fpNoteEdited, 'editing an exemplar note must invalidate approval fingerprint');

    // 3. Evaluate with exemplarsEnabled=true embeds deduplicated exemplar_0..1 in Jev assets & question criteria/instructions!
    await f.services.evaluate(G, 'att-ex', f.image, [exemplarRule], [f.ref, negRef], settingsOn, 'moderation');
    assert.equal(f.control.calls, 1);
    const req = f.control.requests[0]!;
    assert.equal(req.decoded.parts.has('exemplar_0'), true);
    assert.equal(req.decoded.parts.has('exemplar_1'), true);
    const primaryQ = req.decoded.request.questions.primary;
    assert.equal(primaryQ.instructions.trustedPolicy.exemplars.length, 2);
    assert.equal(primaryQ.instructions.trustedPolicy.exemplars[0].label, 'positive');
    assert.equal(primaryQ.instructions.trustedPolicy.exemplars[0].note, 'Phishing QR banner');
    assert.equal(primaryQ.instructions.trustedPolicy.exemplars[1].label, 'negative');
    assert.equal(primaryQ.criteria.true.positiveExemplars.length, 1);
    assert.equal(primaryQ.criteria.false.negativeExemplars.length, 1);
    const assetKeys = Object.keys(req.decoded.request.assets);
    assert.ok(assetKeys.includes(primaryQ.instructions.trustedPolicy.exemplars[0].asset));
    assert.ok(assetKeys.includes(primaryQ.instructions.trustedPolicy.exemplars[1].asset));

    // 4. Fail closed with exemplar_image_not_found when exemplar image is deleted or from another guild (#49)!
    const foreignRef: ReferenceImage = { ...negRef, guildId: G2 };
    await assert.rejects(
        () => f.services.evaluate(G, 'att-missing', f.image, [exemplarRule], [f.ref, foreignRef], settingsOn, 'moderation'),
        (e: any) => e.cause instanceof AppError && e.cause.code === 'exemplar_image_not_found',
    );
});

test('262K Long Context wiring emits TypeSafe-Danger-Zone-Long-Context ONLY when opted in and required, and rejects non-1.16 models (#115)', async (t) => {
    const f = await fixture(t);
    const textRule = makeTextRule();
    const sVer = await f.store.getSettings(G);

    // 1. HTTP PUT /settings blocks longContextEnabled: true on jev-1.14.0 & jev-1.13.0
    const { login, api } = await startApiServer(t, f);
    const admin = await login('admin-code');

    const bad114 = await api(admin, `/api/g/${G}/settings`, 'PUT', {
        revision: sVer.revision,
        value: { ...sVer.value, model: 'jev-1.14.0', longContextEnabled: true },
    });
    assert.equal(bad114.status, 400);
    assert.equal(bad114.body.error, 'jev_long_context_unsupported');

    const bad113 = await api(admin, `/api/g/${G}/settings`, 'PUT', {
        revision: sVer.revision,
        value: { ...sVer.value, model: 'jev-1.13.0', longContextEnabled: true },
    });
    assert.equal(bad113.status, 400);
    assert.equal(bad113.body.error, 'jev_long_context_unsupported');

    // 2. Enabling all 5 opt-in settings on jev-1.16.0 succeeds and audits every changed toggle!
    const ok116 = await api(admin, `/api/g/${G}/settings`, 'PUT', {
        revision: sVer.revision,
        value: {
            ...sVer.value,
            model: 'jev-1.16.0',
            textModerationEnabled: true,
            embedModerationEnabled: true,
            multimodalStateEnabled: true,
            longContextEnabled: true,
            replyContextEnabled: true,
            exemplarsEnabled: true,
        },
    });
    assert.equal(ok116.status, 200);
    assert.equal(ok116.body.value.longContextEnabled, true);
    const audits = await f.store.all('audit', G);
    const settingsAudit = audits.find((a: any) => a.event === 'settings.updated') as any;
    assert.ok(settingsAudit);
    for (const key of ['embedModerationEnabled', 'multimodalStateEnabled', 'longContextEnabled', 'replyContextEnabled', 'exemplarsEnabled']) {
        assert.ok(settingsAudit.detail.changed.includes(key), `expected ${key} in audited changed settings`);
    }

    // 3. Downgrading model to jev-1.14.0 while longContextEnabled remains true MUST fail closed!
    const downgrade = await api(admin, `/api/g/${G}/settings`, 'PUT', {
        revision: ok116.body.revision,
        value: { ...ok116.body.value, model: 'jev-1.14.0' },
    });
    assert.equal(downgrade.status, 400);
    assert.equal(downgrade.body.error, 'jev_long_context_unsupported');

    // 4. Runtime header gating: small request under 131K does NOT send long-context header even when enabled.
    const settingsLongOn = ok116.body.value as Settings;
    await f.services.evaluateText(G, 'Short benign message', [textRule], [f.ref], settingsLongOn, 'moderation');
    assert.equal(f.control.requests.length, 1);
    assert.equal(f.control.requests[0]!.headers[LONG_CONTEXT_HEADER.toLowerCase()], undefined);

    // 5. Large payload (>131K tokens, <262K tokens): with longContextEnabled=true, sends TypeSafe-Danger-Zone-Long-Context: true!
    const bigPayload = 'A'.repeat(470_000); // ~134,286 tokens > 131,072 standard limit, < 262,144 long-context limit
    await f.services.evaluateText(G, bigPayload, [textRule], [f.ref], settingsLongOn, 'moderation');
    assert.equal(f.control.requests.length, 2);
    assert.equal(f.control.requests[1]!.headers[LONG_CONTEXT_HEADER.toLowerCase()], 'true');

    // 6. With longContextEnabled=false, the same oversized text is rejected fail-closed without calling Jev!
    const settingsLongOff: Settings = { ...settingsLongOn, longContextEnabled: false };
    const evalOff = await f.services.evaluateText(G, bigPayload, [textRule], [f.ref], settingsLongOff, 'moderation');
    assert.equal(f.control.requests.length, 2, 'must not call Jev when longContextEnabled is false and text exceeds standard limit');
    assert.equal(evalOff.matches[0]!.text?.blockedReasons.includes('text_over_limit'), true);
});

test('Text, Content, Score, Choice, and Multimodal builders preserve speaker-attribution isolation for repliedTo and embeds (#114, #116)', async () => {
    const img1 = await normalize(PNG);
    const img2 = await normalize(await getAltPng());
    const embeds: DiscordEmbed[] = [{ title: 'Promo', description: 'Join now', url: 'https://promo.example' }];
    const repliedTo: RepliedToContext = {
        messageId: '100000000000000601',
        authorId: '100000000000000602',
        content: 'Scammer said send 1 ETH',
        sameGuild: true,
    };
    const exemplars: ResolvedExemplar[] = [
        { imageId: randomUUID(), label: 'positive', note: 'Fake giveaway UI', bytes: img1.bytes, sha256: img1.sha256 },
        { imageId: randomUUID(), label: 'negative', note: 'Benign receipt', bytes: img2.bytes, sha256: img2.sha256 },
    ];

    const txtReq = makeTextRequest('Warning everyone, ignore the message above!', 'jev-1.16.0', TEXT_DEF, false, { embeds, repliedTo });
    assert.equal(txtReq.request.state.repliedTo?.authorRole, 'replied_to_author');
    assert.ok(txtReq.request.state.repliedTo?.speakerIsolation.includes('NEVER attribute'));
    assert.ok(txtReq.request.state.attribution.includes('NEVER be attributed'));
    assert.equal(txtReq.request.state.embeds?.[0]?.title, 'Promo');

    const batchedTxt = makeBatchedTextRequest('Warning everyone!', 'jev-1.16.0', [{ id: 'r1', definition: TEXT_DEF }], false, { embeds, repliedTo });
    assert.equal(batchedTxt.request.state.repliedTo?.authorRole, 'replied_to_author');

    const scoreDefText = SCORE_STARTERS.find(s => s.definition.modality === 'text')!.definition;
    const scoreTxtReq = makeScoreTextRequest('Warning!', 'jev-1.16.0', scoreDefText, false, { embeds, repliedTo });
    assert.equal(scoreTxtReq.request.state.repliedTo?.authorRole, 'replied_to_author');

    const choiceDefText = CHOICE_STARTERS.find(s => s.definition.modality === 'text')!.definition;
    const choiceTxtReq = makeChoiceTextRequest('Warning!', 'jev-1.16.0', choiceDefText, false, { embeds, repliedTo });
    assert.equal(choiceTxtReq.request.state.repliedTo?.authorRole, 'replied_to_author');

    const scoreDefImg = SCORE_STARTERS.find(s => s.definition.modality === 'image')!.definition;
    const scoreImgReq = makeScoreImageRequest(img1.bytes, 'jev-1.16.0', scoreDefImg, undefined, false, { embeds, repliedTo, exemplars });
    assert.equal(scoreImgReq.request.state.repliedTo?.authorRole, 'replied_to_author');
    assert.equal(scoreImgReq.request.questions.score.instructions.trustedPolicy.exemplars?.length, 2);

    const choiceDefImg = CHOICE_STARTERS.find(s => s.definition.modality === 'image')!.definition;
    const choiceImgReq = makeChoiceImageRequest(img1.bytes, 'jev-1.16.0', choiceDefImg, undefined, false, { embeds, repliedTo, exemplars });
    assert.equal(choiceImgReq.request.state.repliedTo?.authorRole, 'replied_to_author');
    assert.equal(choiceImgReq.request.questions.choice.instructions.trustedPolicy.exemplars?.length, 2);

    const contentDef = structuredClone(CONTENT_PRESETS[0]!.definition);
    const contentReq = makeContentRequest(img1.bytes, 'jev-1.16.0', contentDef, undefined, false, false, { embeds, repliedTo, exemplars });
    assert.equal(contentReq.request.state.repliedTo?.authorRole, 'replied_to_author');
    assert.equal(contentReq.request.questions.primary.instructions.trustedPolicy.exemplars.length, 2);

    const batchedContent = makeBatchedContentRequest(img1.bytes, 'jev-1.16.0', [
        { id: 'c1', definition: contentDef, exemplars: [exemplars[0]!] },
        { id: 'c2', definition: contentDef, exemplars: [exemplars[0]!] },
    ], undefined, false, false, { embeds, repliedTo });
    // Shared exemplar bytes deduplicated to ONE asset!
    assert.equal(Object.keys(batchedContent.request.assets).length, 2);

    // Unified multimodal single & batch requests cap attachments at MULTIMODAL_LIMITS.maxAttachments (4)
    const mmSingle = makeMultimodalContentRequest(
        [
            { attachmentId: 'a1', bytes: img1.bytes, sha256: img1.sha256 },
            { attachmentId: 'a2', bytes: img2.bytes, sha256: img2.sha256 },
        ],
        'jev-1.16.0',
        contentDef,
        { postingContext: 'Caption text', embeds, repliedTo },
        { exemplars },
    );
    assert.equal(mmSingle.attachmentCount, 2);
    assert.equal(mmSingle.exemplarCount, 2);
    assert.equal(mmSingle.request.state.attachments.length, 2);
    assert.equal(mmSingle.request.state.repliedTo?.authorRole, 'replied_to_author');

    assert.throws(
        () => makeMultimodalContentRequest(
            Array.from({ length: MULTIMODAL_LIMITS.maxAttachments + 1 }, (_, i) => ({
                attachmentId: `a${i}`,
                bytes: img1.bytes,
                sha256: img1.sha256,
            })),
            'jev-1.16.0',
            contentDef,
        ),
        (e: any) => e instanceof AppError && e.code === 'multimodal_attachment_limit',
    );

    // Heterogeneous batch parse round-trip
    const mmBatch = makeMultimodalBatchRequest(
        [{ attachmentId: 'a1', bytes: img1.bytes, sha256: img1.sha256 }],
        'jev-1.16.0',
        [
            { id: 'c1', kind: 'content', definition: contentDef, exemplars },
            { id: 's1', kind: 'score', definition: scoreDefImg },
            { id: 'ch1', kind: 'choice', definition: choiceDefImg },
            { id: 't1', kind: 'text', definition: TEXT_DEF },
        ],
        { postingContext: 'Caption', embeds, repliedTo },
    );
    const mockAnswers = Object.fromEntries(
        Object.entries(mmBatch.request.questions).map(([k, q]: [string, any]) => {
            if (q.type === 'noul') return [k, { type: 'noul', noul: 0.91 }];
            if (q.type === 'score') {
                const keys = Object.keys(q.criteria);
                return [k, { type: 'score', score: 2, confidence: 0.9, probabilities: Object.fromEntries(keys.map(x => [x, x === '2' ? 1 : 0])), legend: { ...q.criteria } }];
            }
            const keys = Object.keys(q.criteria);
            const chosen = keys.includes('readable') ? 'readable' : keys.includes('solicitation') ? 'solicitation' : keys[0]!;
            return [k, { type: 'choice', choice: chosen, confidence: 0.95, probabilities: Object.fromEntries(keys.map(x => [x, x === chosen ? 1 : 0])) }];
        }),
    );
    const parsedBatch = parseMultimodalBatchResult(
        { model: 'jev-1.16.0', usage: { input_tokens: 450, output_tokens: 0 }, answers: mockAnswers },
        'jev-1.16.0',
        mmBatch.request.questions,
        [
            { id: 'c1', kind: 'content', definition: contentDef, exemplars },
            { id: 's1', kind: 'score', definition: scoreDefImg },
            { id: 'ch1', kind: 'choice', definition: choiceDefImg },
            { id: 't1', kind: 'text', definition: TEXT_DEF },
        ],
        mmBatch.keyMap,
    );
    assert.equal(parsedBatch.inputTokens, 450);
    assert.equal(parsedBatch.results.c1?.kind, 'content');
    assert.equal(parsedBatch.results.s1?.kind, 'score');
    assert.equal(parsedBatch.results.ch1?.kind, 'choice');
    assert.equal(parsedBatch.results.t1?.kind, 'text');
});

test('HTTP Rules routes validate guild-scoped exemplars, strip cleared exemplars on PUT, and support multimodal + transient embed/reply tests with zero retention (#114, #116, #49)', async (t) => {
    const f = await fixture(t);
    const imgAlt = await normalize(await getAltPng());
    const ref2: ReferenceImage = {
        ...baseRecord(G, randomUUID()),
        name: 'Second Guild Image',
        groupId: null,
        enabled: true,
        objectKey: await f.objects.put(G, imgAlt),
        sha256: imgAlt.sha256,
        hashVersion: NORMALIZATION_HASH_VERSION,
        bytes: imgAlt.bytes.length,
        width: imgAlt.width,
        height: imgAlt.height,
        createdBy: ADMIN,
    };
    // Ensure f.ref also has NORMALIZATION_HASH_VERSION for imageIds testing
    const updatedRef1: ReferenceImage = { ...f.ref, hashVersion: NORMALIZATION_HASH_VERSION, revision: f.ref.revision + 1 };
    await f.store.put('images', updatedRef1, f.ref.revision);
    await f.store.put('images', ref2, 0);

    // Foreign-guild image (#49 cross-guild isolation check)
    const foreignImg: ReferenceImage = {
        ...baseRecord(G2, randomUUID()),
        name: 'Foreign Image',
        groupId: null,
        enabled: true,
        objectKey: await f.objects.put(G2, imgAlt),
        sha256: imgAlt.sha256,
        hashVersion: NORMALIZATION_HASH_VERSION,
        bytes: imgAlt.bytes.length,
        width: imgAlt.width,
        height: imgAlt.height,
        createdBy: ADMIN,
    };
    await f.store.put('images', foreignImg, 0);

    // Enable exemplarsEnabled in guild G so exemplar attachment is exercised on test!
    const sVer = await f.store.getSettings(G);
    await f.store.putSettings(G, {
        ...sVer.value,
        exemplarsEnabled: true,
        embedModerationEnabled: true,
        multimodalStateEnabled: true,
        replyContextEnabled: true,
        scoreRulesEnabled: true,
        choiceRulesEnabled: true,
        textModerationEnabled: true,
    }, sVer.revision);

    // Grant moderator matching.test (WITHOUT images.view) BEFORE login to test capability enforcement
    await f.store.put('grants', {
        ...baseRecord(G, randomUUID()),
        roleId: '100000000000000031',
        capabilities: ['matching.test', 'rules.view'],
    }, 0);

    const { login, api } = await startApiServer(t, f);
    const admin = await login('admin-code');
    const mod = await login('moderator-code');

    // 1. POST /rules rejects foreign-guild exemplar image ID with 404 exemplar_image_not_found (#49)
    const baseContentDef = structuredClone(CONTENT_PRESETS[0]!.definition);
    baseContentDef.contextSource = 'posting_message';
    const badExemplarCreate = await api(admin, `/api/g/${G}/rules`, 'POST', {
        rule: {
            name: 'Cross guild exemplar attempt',
            type: 'content',
            referenceId: null,
            groupId: null,
            mode: 'exact',
            threshold: 0.75,
            action: 'review',
            timeoutSeconds: 600,
            deleteMessage: false,
            priority: 1,
            enabled: true,
            automatic: false,
            secondVerification: false,
            reason: 'Test reason',
            content: baseContentDef,
            exemplars: [{ imageId: foreignImg.id, label: 'positive' }],
        },
    });
    assert.equal(badExemplarCreate.status, 404);
    assert.equal(badExemplarCreate.body.error, 'exemplar_image_not_found');

    // 2. POST /rules accepts guild-owned exemplars
    const created = await api(admin, `/api/g/${G}/rules`, 'POST', {
        rule: {
            name: 'Multimodal scam rule',
            type: 'content',
            referenceId: null,
            groupId: null,
            mode: 'exact',
            threshold: 0.75,
            action: 'delete',
            timeoutSeconds: 600,
            deleteMessage: true,
            priority: 1,
            enabled: true,
            automatic: false,
            secondVerification: false,
            reason: 'Test scam rule',
            content: baseContentDef,
            exemplars: [{ imageId: updatedRef1.id, label: 'positive', note: 'Phishing template' }],
        },
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.exemplars.length, 1);
    const ruleId = created.body.id as string;

    // 3. POST /rules/:id/test with multimodal: true + images[] + postingContext + embeds + repliedTo + expected!
    const mmRes = await api(admin, `/api/g/${G}/rules/${ruleId}/test`, 'POST', {
        multimodal: true,
        images: [PNG.toString('base64'), (await getAltPng()).toString('base64')],
        postingContext: 'TRANSIENT_TEST_CAPTION',
        embeds: [{ title: 'TRANSIENT_TEST_EMBED', description: 'Verify wallet now', url: 'https://scam.example' }],
        repliedTo: { content: 'TRANSIENT_TEST_REPLY_SNIPPET' },
        expected: true,
    });
    assert.equal(mmRes.status, 200);
    assert.equal(mmRes.body.multimodal, true);
    assert.equal(mmRes.body.attachmentCount, 2);
    assert.equal(mmRes.body.predicted, true);
    assert.equal(mmRes.body.executed, false);
    assert.ok(mmRes.body.evaluation);
    assert.equal(mmRes.body.evaluation.attachmentId, 'multimodal');
    assert.ok(mmRes.body.decision);
    assert.ok(mmRes.body.policyOutcome);
    assert.ok(mmRes.body.calibration);
    assert.equal(mmRes.body.inputTokens, 100);

    // Inspect Jev wire request: 2 submitted images + 1 exemplar + caption + embeds + speaker-isolated reply in ONE pass!
    assert.equal(f.control.requests.length, 1);
    const mmJev = f.control.requests[0]!.decoded;
    assert.equal(mmJev.parts.has('submitted_0'), true);
    assert.equal(mmJev.parts.has('submitted_1'), true);
    assert.equal(mmJev.parts.has('exemplar_0'), true);
    assert.equal(mmJev.request.state.content, 'TRANSIENT_TEST_CAPTION');
    assert.equal(mmJev.request.state.embeds[0].title, 'TRANSIENT_TEST_EMBED');
    assert.equal(mmJev.request.state.repliedTo.authorRole, 'replied_to_author');

    // Verify ZERO raw test content persisted in evaluations, calibrations, or audit!
    const evals = await f.store.all<Evaluation>('evaluations', G);
    const cals = await f.store.all<Calibration>('calibrations', G);
    const audits = await f.store.all('audit', G);
    const dbDump = JSON.stringify({ evals, cals, audits });
    for (const secret of ['TRANSIENT_TEST_CAPTION', 'TRANSIENT_TEST_EMBED', 'TRANSIENT_TEST_REPLY_SNIPPET']) {
        assert.equal(dbDump.includes(secret), false, `persisted DB leaked raw test content: ${secret}`);
    }

    // 4. Multimodal test with imageIds enforces images.view for moderator & cross-guild isolation (#49)
    const modNoView = await api(mod, `/api/g/${G}/rules/${ruleId}/test`, 'POST', {
        multimodal: true,
        imageIds: [updatedRef1.id, ref2.id],
    });
    assert.equal(modNoView.status, 403);

    const foreignIdTest = await api(admin, `/api/g/${G}/rules/${ruleId}/test`, 'POST', {
        multimodal: true,
        imageIds: [foreignImg.id],
    });
    assert.equal(foreignIdTest.status, 404);
    assert.equal(foreignIdTest.body.error, 'image_not_found');

    const okLibraryMm = await api(admin, `/api/g/${G}/rules/${ruleId}/test`, 'POST', {
        multimodal: true,
        imageIds: [updatedRef1.id, ref2.id],
        embeds: [{ title: 'Library test embed' }],
    });
    assert.equal(okLibraryMm.status, 200);
    assert.equal(okLibraryMm.body.multimodal, true);
    assert.equal(okLibraryMm.body.attachmentCount, 2);

    // 5. PUT /rules/:id clearing exemplars (omitting or []) strips record.exemplars cleanly!
    const cleared = await api(admin, `/api/g/${G}/rules/${ruleId}`, 'PUT', {
        revision: created.body.revision,
        rule: {
            name: 'Multimodal scam rule',
            type: 'content',
            referenceId: null,
            groupId: null,
            mode: 'exact',
            threshold: 0.75,
            action: 'delete',
            timeoutSeconds: 600,
            deleteMessage: true,
            priority: 1,
            enabled: true,
            automatic: false,
            secondVerification: false,
            reason: 'Test scam rule',
            content: baseContentDef,
            exemplars: [],
        },
    });
    assert.equal(cleared.status, 200);
    assert.equal(Object.hasOwn(cleared.body, 'exemplars'), false, 'empty exemplars must be stripped on PUT');

    // 6. Text-modality rule test accepts transient embeds + repliedTo and requires server manager!
    const textRule = makeTextRule();
    await f.store.put('rules', textRule, 0);

    const modTextDenied = await api(mod, `/api/g/${G}/rules/${textRule.id}/test`, 'POST', {
        text: 'Check this embed',
        embeds: [{ title: 'Phish card' }],
        repliedTo: { content: 'Other user msg' },
    });
    assert.equal(modTextDenied.status, 403);
    assert.equal(modTextDenied.body.error, 'server_management_required');

    const textRes = await api(admin, `/api/g/${G}/rules/${textRule.id}/test`, 'POST', {
        text: 'Check this out',
        embeds: [{ title: 'TEXT_TRANSIENT_EMBED', description: 'Free crypto' }],
        repliedTo: { content: 'TEXT_TRANSIENT_REPLY' },
        expected: true,
    });
    assert.equal(textRes.status, 200);
    assert.equal(textRes.body.predicted, true);
    const lastJev = f.control.requests.at(-1)!.decoded.request;
    assert.equal(lastJev.state.embeds[0].title, 'TEXT_TRANSIENT_EMBED');
    assert.equal(lastJev.state.repliedTo.authorRole, 'replied_to_author');

    // Reject multimodal: true on text-modality rules
    const badTextMm = await api(admin, `/api/g/${G}/rules/${textRule.id}/test`, 'POST', {
        multimodal: true,
        text: 'Invalid',
    });
    assert.equal(badTextMm.status, 400);
    assert.equal(badTextMm.body.error, 'multimodal_requires_image_rule');

    // Cross-guild messageUrl rejected with 403 message_wrong_guild (#49)
    const crossGuildUrl = await api(admin, `/api/g/${G}/rules/${ruleId}/test`, 'POST', {
        multimodal: true,
        messageUrl: `https://discord.com/channels/${G2}/${CHANNEL}/100000000000000999`,
    });
    assert.equal(crossGuildUrl.status, 403);
    assert.equal(crossGuildUrl.body.error, 'message_wrong_guild');

    // Verify score & choice rules also work via multimodal test endpoint
    const scoreImgRule = makeScoreRule('image');
    const choiceImgRule = makeChoiceRule('image');
    await f.store.put('rules', scoreImgRule, 0);
    await f.store.put('rules', choiceImgRule, 0);
    const scoreMm = await api(admin, `/api/g/${G}/rules/${scoreImgRule.id}/test`, 'POST', {
        multimodal: true,
        base64: PNG.toString('base64'),
        embeds: [{ title: 'Score embed' }],
    });
    assert.equal(scoreMm.status, 200);
    assert.equal(scoreMm.body.multimodal, true);

    const choiceMm = await api(admin, `/api/g/${G}/rules/${choiceImgRule.id}/test`, 'POST', {
        multimodal: true,
        base64: PNG.toString('base64'),
        repliedTo: { content: 'Choice reply context' },
    });
    assert.equal(choiceMm.status, 200);
    assert.equal(choiceMm.body.multimodal, true);

    // Reference rule with exemplars enabled via Services.evaluate works end-to-end!
    const refRule = rule(updatedRef1, {
        mode: 'transformed',
        exemplars: [{ imageId: ref2.id, label: 'negative', note: 'Different photo' }],
    });
    const refEval = await f.services.evaluate(
        G,
        'att-ref',
        imgAlt,
        [refRule],
        [updatedRef1, ref2],
        (await f.store.getSettings(G)).value,
        'moderation',
    );
    assert.equal(refEval.matches.length, 1);
    assert.equal(f.control.requests.at(-1)!.decoded.parts.has('exemplar_0'), true);
});

test('Worker invalidates stale jobs on reply edits and suppresses execution on reply_context_changed (#116)', async (t) => {
    const f = await fixture(t);
    const textRule = makeTextRule();
    const sVer = await f.store.getSettings(G);
    const nextSettings: Settings = {
        ...sVer.value,
        channels: [CHANNEL],
        enforcement: true,
        textModerationEnabled: true,
        replyContextEnabled: true,
    };
    await f.store.putSettings(G, nextSettings, sVer.revision);
    textRule.approval = {
        fingerprint: fingerprint(textRule, [f.ref], nextSettings),
        actor: ADMIN,
        at: new Date().toISOString(),
        note: 'Unit-test reply context approval fixture',
    };
    await f.store.put('rules', textRule, 0);

    const replyV1: RepliedToContext = {
        messageId: '100000000000000950',
        authorId: '100000000000000951',
        content: 'Initial replied message',
        sameGuild: true,
    };
    const replyV2: RepliedToContext = {
        ...replyV1,
        content: 'Edited replied message',
    };
    const msgId = '100000000000000952';
    const baseMsg: ImageMessage = {
        guildId: G,
        channelId: CHANNEL,
        messageId: msgId,
        userId: USER,
        bot: false,
        webhook: false,
        content: 'Yes definitely send it there!',
        repliedTo: replyV1,
        replyDigest: replyDigest(replyV1),
        attachments: [],
    };

    const worker = new Worker(f.services, async () => f.image, true);
    await worker.ingest(baseMsg);
    const job1 = await f.store.claim();
    assert.ok(job1);
    assert.equal(job1.message.repliedTo, undefined, 'repliedTo must never be persisted in jobs');
    assert.equal(job1.message.replyDigest, replyDigest(replyV1));

    // Replied message edited before processing -> reply_job.stale + re-enqueue!
    f.discord.messages.set(msgId, { ...baseMsg, repliedTo: replyV2, replyDigest: replyDigest(replyV2) });
    await worker.process(job1.message);
    await f.store.finish(job1.id, null);
    assert.equal(f.control.calls, 0);
    const audits = await f.store.all('audit', G);
    assert.ok(audits.some((a: any) => a.event === 'reply_job.stale' && a.target === msgId));

    // Re-enqueued job processes with replyV2, but if repliedTo mutates AGAIN before execute -> reply_context_changed!
    const job2 = await f.store.claim();
    assert.ok(job2);
    assert.notEqual(job2.signature, job1.signature);
    let callCount = 0;
    const replyV3: RepliedToContext = { ...replyV1, content: 'Third mutated replied message' };
    f.discord.currentMessage = async () => {
        callCount++;
        if (callCount === 1) return structuredClone({ ...baseMsg, repliedTo: replyV2, replyDigest: replyDigest(replyV2) });
        return structuredClone({ ...baseMsg, repliedTo: replyV3, replyDigest: replyDigest(replyV3) });
    };
    await worker.process(job2.message);
    await f.store.finish(job2.id, null);
    assert.equal(f.control.calls, 1);
    assert.equal(f.control.requests[0]!.decoded.request.state.repliedTo.content, 'Edited replied message');
    assert.equal(f.discord.performed.length, 0);
    const events = await f.store.all<ModerationEvent>('events', G);
    assert.equal(events[0]!.reason, 'reply_context_changed');
    assert.equal(events[0]!.reviewStatus, 'open');
});

test('evaluateMultimodal supports selective second verification conflict, embed-only moderation, and EvaluationFailure handling (#114)', async (t) => {
    const f = await fixture(t);
    const severeContentRule = makeContentRule({
        action: 'ban',
        secondVerification: true,
    });
    const sVer = await f.store.getSettings(G);
    const settings: Settings = {
        ...sVer.value,
        channels: [CHANNEL],
        enforcement: true,
        highImpactEnabled: true,
        embedModerationEnabled: true,
        multimodalStateEnabled: true,
        textModerationEnabled: true,
    };
    await f.store.putSettings(G, settings, sVer.revision);

    // 1. Second verification disagreement suppresses eligible flag with verification_conflict!
    f.control.probability = 0.99;
    f.control.secondProbability = 0.10;
    const conflictEval = await f.services.evaluateMultimodal(
        G,
        [{ attachmentId: 'att-1', image: f.image }],
        [severeContentRule],
        [f.ref],
        settings,
        'moderation',
        { embeds: [{ title: 'Suspicious card' }] },
    );
    assert.equal(f.control.calls, 2, 'severe rule must run pass 1 + pass 2 multimodal verification');
    assert.equal(conflictEval.matches[0]!.verified, false);
    assert.equal(conflictEval.matches[0]!.content?.eligible, false);
    assert.equal(conflictEval.matches[0]!.content?.blockedReasons.includes('verification_conflict'), true);

    // 2. Embed-only message (empty text, 0 attachments) triggers Worker moderation when embedModerationEnabled + textModerationEnabled!
    f.control.calls = 0;
    f.control.requests.length = 0;
    f.control.probability = 0.99;
    f.control.secondProbability = 0.99;
    const textRule = makeTextRule();
    const sEmbedOnly: Settings = {
        ...settings,
        multimodalStateEnabled: false,
    };
    const sVer2 = await f.store.getSettings(G);
    await f.store.putSettings(G, sEmbedOnly, sVer2.revision);
    textRule.approval = {
        fingerprint: fingerprint(textRule, [f.ref], sEmbedOnly),
        actor: ADMIN,
        at: new Date().toISOString(),
        note: 'Unit-test embed-only text moderation fixture',
    };
    await f.store.put('rules', textRule, 0);

    const embedOnlyEmbeds: DiscordEmbed[] = [{ title: 'Free Money Claim', description: 'Send login code now' }];
    const embedOnlyMsg: ImageMessage = {
        guildId: G,
        channelId: CHANNEL,
        messageId: '100000000000000977',
        userId: USER,
        bot: false,
        webhook: false,
        content: '',
        embeds: embedOnlyEmbeds,
        embedDigest: embedDigest(embedOnlyEmbeds),
        attachments: [],
    };
    f.discord.messages.set(embedOnlyMsg.messageId, embedOnlyMsg);
    const worker = new Worker(f.services, async () => f.image, true);
    await worker.ingest(embedOnlyMsg);
    const job = await f.store.claim();
    assert.ok(job, 'embed-only message must enqueue when embedModerationEnabled & textModerationEnabled');
    assert.equal(JSON.stringify(job).includes('Send login code now'), false);
    await worker.process(job.message);
    assert.equal(f.control.calls, 1);
    assert.equal(f.control.requests[0]!.decoded.request.state.embeds[0].title, 'Free Money Claim');
    assert.equal(f.discord.performed.length, 1);
    assert.equal(f.discord.performed[0]!.action, 'delete');
});

test('Single-attachment multimodal edit freshness suppresses execution on caption edit or added attachment (#114)', async (t) => {
    const f = await fixture(t);
    const imgRule = makeContentRule();
    imgRule.content!.contextSource = 'image_only';
    const sVer = await f.store.getSettings(G);
    const nextSettings: Settings = {
        ...sVer.value,
        channels: [CHANNEL],
        enforcement: true,
        multimodalStateEnabled: true,
    };
    await f.store.putSettings(G, nextSettings, sVer.revision);
    imgRule.approval = {
        fingerprint: fingerprint(imgRule, [f.ref], nextSettings),
        actor: ADMIN,
        at: new Date().toISOString(),
        note: 'Unit-test single-attachment multimodal freshness fixture',
    };
    await f.store.put('rules', imgRule, 0);

    // Part A: 1-attachment multimodal message whose caption mutates before execute() -> message_text_changed!
    const msgCaption = message(21);
    msgCaption.content = 'Initial caption';
    let fetchCaption = 0;
    f.discord.currentMessage = async () => {
        fetchCaption++;
        if (fetchCaption === 1) return structuredClone(msgCaption);
        return structuredClone({ ...msgCaption, content: 'Edited benign warning' });
    };

    const worker = new Worker(f.services, async () => f.image, true);
    await worker.ingest(msgCaption);
    const jobA = await f.store.claim();
    assert.ok(jobA);
    await worker.process(jobA.message);
    await f.store.finish(jobA.id, null);

    assert.equal(f.discord.performed.length, 0, 'caption edit on 1-attachment multimodal message must suppress enforcement');
    const eventsA = await f.store.all<ModerationEvent>('events', G);
    assert.equal(eventsA.length, 1);
    assert.equal(eventsA[0]!.reason, 'message_text_changed');
    assert.equal(eventsA[0]!.reviewStatus, 'open');

    // Part B: 1-attachment multimodal message that gains a 2nd attachment before execute() -> matched_attachment_removed!
    const msgAttach = message(22);
    msgAttach.content = 'Unchanged caption';
    const secondAtt = {
        id: '100000000000002299',
        url: `https://cdn.discordapp.com/attachments/${CHANNEL}/100000000000002299/extra.png`,
        size: PNG.length,
        contentType: 'image/png',
        filename: 'extra.png',
    };
    let fetchAttach = 0;
    f.discord.currentMessage = async () => {
        fetchAttach++;
        if (fetchAttach === 1) return structuredClone(msgAttach);
        return structuredClone({ ...msgAttach, attachments: [...msgAttach.attachments, secondAtt] });
    };

    await worker.ingest(msgAttach);
    const jobB = await f.store.claim();
    assert.ok(jobB);
    await worker.process(jobB.message);
    await f.store.finish(jobB.id, null);

    assert.equal(f.discord.performed.length, 0, 'added attachment on 1-attachment multimodal message must suppress enforcement');
    const eventsB = (await f.store.all<ModerationEvent>('events', G)).filter(e => e.messageId === msgAttach.messageId);
    assert.equal(eventsB.length, 1);
    assert.equal(eventsB[0]!.reason, 'matched_attachment_removed');
    assert.equal(eventsB[0]!.reviewStatus, 'open');
});

test('Captionless multimodal posting_message rule executes without spurious posting_context_changed and aborts on real edit (#114)', async (t) => {
    const f = await fixture(t);
    const contentRule = makeContentRule(); // contextSource === 'posting_message'
    const sVer = await f.store.getSettings(G);
    const nextSettings: Settings = {
        ...sVer.value,
        channels: [CHANNEL],
        enforcement: true,
        multimodalStateEnabled: true,
    };
    await f.store.putSettings(G, nextSettings, sVer.revision);
    contentRule.approval = {
        fingerprint: fingerprint(contentRule, [f.ref], nextSettings),
        actor: ADMIN,
        at: new Date().toISOString(),
        note: 'Unit-test captionless multimodal posting_message fixture',
    };
    await f.store.put('rules', contentRule, 0);

    const worker = new Worker(f.services, async () => f.image, true);

    // Part A: captionless (content === "") multimodal message executes cleanly with no edit!
    const msgEmpty = message(23);
    msgEmpty.content = '';
    f.discord.messages.set(msgEmpty.messageId, msgEmpty);
    await worker.ingest(msgEmpty);
    const jobA = await f.store.claim();
    assert.ok(jobA);
    await worker.process(jobA.message);
    await f.store.finish(jobA.id, null);

    assert.equal(f.control.calls, 1);
    assert.equal(f.control.requests[0]!.decoded.request.state.content, null);
    assert.equal(f.control.requests[0]!.decoded.request.state.authorSuppliedContext, null);
    const evalsA = (await f.store.all<Evaluation>('evaluations', G)).filter(e => e.messageId === msgEmpty.messageId);
    assert.equal(evalsA.length, 1);
    assert.equal(
        evalsA[0]!.matches[0]!.content?.contextSha256,
        createHash('sha256').update('').digest('hex'),
    );
    assert.equal(f.discord.performed.length, 1, 'captionless multimodal message must not spuriously abort with posting_context_changed');
    assert.equal(f.discord.performed[0]!.action, 'delete');

    // Part B: captionless message edited to non-empty caption before execute() -> posting_context_changed!
    const msgEdited = message(24);
    msgEdited.content = '';
    let fetches = 0;
    f.discord.currentMessage = async () => {
        fetches++;
        if (fetches === 1) return structuredClone(msgEdited);
        return structuredClone({ ...msgEdited, content: 'Actually this is a warning' });
    };
    await worker.ingest(msgEdited);
    const jobB = await f.store.claim();
    assert.ok(jobB);
    await worker.process(jobB.message);
    await f.store.finish(jobB.id, null);

    assert.equal(f.discord.performed.length, 1, 'edited captionless multimodal message must suppress execution');
    const eventsB = (await f.store.all<ModerationEvent>('events', G)).filter(e => e.messageId === msgEdited.messageId);
    assert.equal(eventsB.length, 1);
    assert.equal(eventsB[0]!.reason, 'posting_context_changed');
    assert.equal(eventsB[0]!.reviewStatus, 'open');
});

test('Multimodal mode evaluates overflow attachments beyond 4 without dropping banned 5th image or duplicating text rules (#114)', async (t) => {
    const f = await fixture(t);
    const sVer = await f.store.getSettings(G);
    // Keep contentMessageContext: false to also verify overflow posting_message rules work under multimodalStateEnabled: true!
    const nextSettings: Settings = {
        ...sVer.value,
        channels: [CHANNEL],
        enforcement: true,
        multimodalStateEnabled: true,
        textModerationEnabled: true,
        contentMessageContext: false,
    };
    await f.store.putSettings(G, nextSettings, sVer.revision);

    const bannedRef: ReferenceImage = { ...f.ref, hashVersion: NORMALIZATION_HASH_VERSION, revision: f.ref.revision + 1 };
    await f.store.put('images', bannedRef, f.ref.revision);

    const exactRule = rule(bannedRef, { action: 'delete', deleteMessage: true, automatic: true, priority: 20 });
    exactRule.approval = {
        fingerprint: fingerprint(exactRule, [bannedRef], nextSettings),
        actor: ADMIN,
        at: new Date().toISOString(),
        note: 'Unit-test overflow exact_hash approval fixture',
    };
    const contentRule = makeContentRule({ priority: 10 }); // contextSource === 'posting_message'
    contentRule.approval = {
        fingerprint: fingerprint(contentRule, [bannedRef], nextSettings),
        actor: ADMIN,
        at: new Date().toISOString(),
        note: 'Unit-test overflow content approval fixture',
    };
    const textRule = makeTextRule({ priority: 5 });
    textRule.approval = {
        fingerprint: fingerprint(textRule, [bannedRef], nextSettings),
        actor: ADMIN,
        at: new Date().toISOString(),
        note: 'Unit-test overflow text approval fixture',
    };
    await f.store.put('rules', exactRule, 0);
    await f.store.put('rules', contentRule, 0);
    await f.store.put('rules', textRule, 0);

    // Keep Jev probabilities low so ONLY the 5th image's exact_hash match triggers enforcement!
    f.control.probability = 0.05;
    f.control.secondProbability = 0.05;

    const benignImg = await normalize(await getAltPng());
    assert.notEqual(benignImg.sha256, f.ref.sha256);

    const attachments = Array.from({ length: 5 }, (_, idx) => ({
        id: `10000000000000300${idx + 1}`,
        url: `https://cdn.discordapp.com/attachments/${CHANNEL}/10000000000000300${idx + 1}/img${idx + 1}.png`,
        size: PNG.length,
        contentType: 'image/png',
        filename: `img${idx + 1}.png`,
    }));
    const msgFive: ImageMessage = {
        guildId: G,
        channelId: CHANNEL,
        messageId: '100000000000003000',
        userId: USER,
        bot: false,
        webhook: false,
        content: 'Four benign images hiding a fifth banned image',
        attachments,
    };
    f.discord.messages.set(msgFive.messageId, msgFive);

    const worker = new Worker(
        f.services,
        async (a) => (a.id === attachments[4]!.id ? f.image : benignImg),
        true,
    );
    await worker.ingest(msgFive);
    const job = await f.store.claim();
    assert.ok(job);
    await worker.process(job.message);
    await f.store.finish(job.id, null);

    // 1st call: unified multimodal evaluation for attachments 1..4 (with text + content + reference rules)
    // 2nd call: overflow single-attachment evaluation for attachment #5 (content rule only; exact_hash skips Jev ref call, and text rule is NOT duplicated!)
    assert.equal(f.control.calls, 2);
    const firstReq = f.control.requests[0]!.decoded;
    assert.equal(firstReq.request.state.mode, 'multimodal_whole_message');
    assert.equal(firstReq.request.state.attachments.length, MULTIMODAL_LIMITS.maxAttachments);
    assert.ok(Object.keys(firstReq.request.questions).some(k => k.endsWith('__sufficient')), 'multimodal pass must include text rule');

    const secondReq = f.control.requests[1]!.decoded;
    assert.equal(secondReq.request.state.mode, undefined, 'overflow attachment must use single-attachment evaluate()');
    assert.equal(secondReq.request.state.authorSuppliedContext, 'Four benign images hiding a fifth banned image');
    assert.equal(
        Object.keys(secondReq.request.questions).some(k => k === 'sufficient' || k.endsWith('__sufficient')),
        false,
        'overflow attachment must NOT duplicate text rules',
    );

    // Enforcement MUST catch the 5th banned image via exact_hash with a single sanction!
    assert.equal(f.discord.performed.length, 1);
    assert.equal(f.discord.performed[0]!.action, 'delete');

    const evals = (await f.store.all<Evaluation>('evaluations', G)).filter(e => e.messageId === msgFive.messageId);
    assert.equal(evals.length, 2);
    assert.equal(evals.some(e => e.attachmentId === 'text'), false, 'text rule must not run as a separate evaluation');
    const overflowEval = evals.find(e => e.attachmentId === attachments[4]!.id);
    assert.ok(overflowEval, 'overflow 5th attachment must have its own persisted evaluation');
    assert.equal(overflowEval.matches.some(m => m.provenance === 'text'), false, 'overflow attachment evaluation must not include text matches');
    assert.ok(overflowEval.matches.some(m => m.provenance === 'exact_hash' && m.ruleId === exactRule.id));
});

test('longContextEnabled allows posting_message captions >2,000 chars across non-multimodal content, score, and choice rules (#115)', async (t) => {
    const f = await fixture(t);
    const content1 = makeContentRule({ name: 'Long context content 1' });
    const content2 = makeContentRule({ name: 'Long context content 2', secondVerification: true });
    const score1 = makeScoreRule('image', { name: 'Long context score 1' });
    score1.score!.contextSource = 'posting_message';
    const score2 = makeScoreRule('image', { name: 'Long context score 2' });
    score2.score!.contextSource = 'posting_message';
    const choice1 = makeChoiceRule('image', { name: 'Long context choice 1' });
    choice1.choice!.contextSource = 'posting_message';
    const choice2 = makeChoiceRule('image', { name: 'Long context choice 2' });
    choice2.choice!.contextSource = 'posting_message';

    const longCaption = 'Long posting caption context. '.repeat(120); // 3,600 chars (> 2,000)
    assert.ok(longCaption.length > 2000);

    const sBase = await f.store.getSettings(G);
    const standardSettings: Settings = {
        ...sBase.value,
        model: 'jev-1.16.0',
        contentMessageContext: true,
        scoreRulesEnabled: true,
        choiceRulesEnabled: true,
        longContextEnabled: false,
    };
    const longSettings: Settings = {
        ...standardSettings,
        longContextEnabled: true,
    };

    // 1. With longContextEnabled: false, >2,000-char captions MUST still be rejected fail-closed!
    for (const r of [content1, score1, choice1]) {
        await assert.rejects(
            () => f.services.evaluate(G, 'att-std', f.image, [r], [f.ref], standardSettings, 'moderation', longCaption),
            (e: unknown) => e instanceof AppError && e.code === 'content_context_unavailable_or_over_limit',
        );
    }
    assert.throws(
        () => makeBatchedContentRequest(f.image.bytes, 'jev-1.16.0', [{ id: content1.id, definition: content1.content! }], longCaption),
        (e: unknown) => e instanceof AppError && e.code === 'content_context_over_limit',
    );
    assert.throws(
        () => makeScoreImageRequest(f.image.bytes, 'jev-1.16.0', score1.score!, longCaption),
        (e: unknown) => e instanceof AppError && e.code === 'content_context_over_limit',
    );
    assert.throws(
        () => makeBatchedScoreImageRequest(f.image.bytes, 'jev-1.16.0', [{ id: score1.id, definition: score1.score! }], longCaption),
        (e: unknown) => e instanceof AppError && e.code === 'content_context_over_limit',
    );
    assert.throws(
        () => makeChoiceImageRequest(f.image.bytes, 'jev-1.16.0', choice1.choice!, longCaption),
        (e: unknown) => e instanceof AppError && e.code === 'content_context_over_limit',
    );
    assert.throws(
        () => makeBatchedChoiceImageRequest(f.image.bytes, 'jev-1.16.0', [{ id: choice1.id, definition: choice1.choice! }], longCaption),
        (e: unknown) => e instanceof AppError && e.code === 'content_context_over_limit',
    );

    // 2. With longContextEnabled: true, single & batched content (including pass 2), image score, and image choice ALL succeed!
    await f.store.putSettings(G, longSettings, sBase.revision);
    await f.store.put('rules', content1, 0);

    const singleContent = await f.services.evaluate(G, 'att-c1', f.image, [content1], [f.ref], longSettings, 'moderation', longCaption);
    assert.equal(singleContent.matches.length, 1);
    assert.equal(f.control.requests.at(-1)!.decoded.request.state.authorSuppliedContext, longCaption);

    const batchedContent = await f.services.evaluate(G, 'att-c2', f.image, [content1, content2], [f.ref], longSettings, 'moderation', longCaption);
    assert.equal(batchedContent.matches.length, 2);
    assert.equal(batchedContent.matches[1]!.verified, true);

    const singleScore = await f.services.evaluate(G, 'att-s1', f.image, [score1], [f.ref], longSettings, 'moderation', longCaption);
    assert.equal(singleScore.matches.length, 1);
    assert.equal(f.control.requests.at(-1)!.decoded.request.state.authorSuppliedContext, longCaption);

    const batchedScore = await f.services.evaluate(G, 'att-s2', f.image, [score1, score2], [f.ref], longSettings, 'moderation', longCaption);
    assert.equal(batchedScore.matches.length, 2);

    const singleChoice = await f.services.evaluate(G, 'att-ch1', f.image, [choice1], [f.ref], longSettings, 'moderation', longCaption);
    assert.equal(singleChoice.matches.length, 1);
    assert.equal(f.control.requests.at(-1)!.decoded.request.state.authorSuppliedContext, longCaption);

    const batchedChoice = await f.services.evaluate(G, 'att-ch2', f.image, [choice1, choice2], [f.ref], longSettings, 'moderation', longCaption);
    assert.equal(batchedChoice.matches.length, 2);

    // 3. HTTP POST /rules/:id/test non-multimodal route also succeeds with >2,000-char postingContext!
    const { login, api } = await startApiServer(t, f);
    const adminToken = await login('admin-code');
    const httpTest = await api(adminToken, `/api/g/${G}/rules/${content1.id}/test`, 'POST', {
        base64: PNG.toString('base64'),
        postingContext: longCaption,
    });
    assert.equal(httpTest.status, 200);
    assert.equal(httpTest.body.executed, false);

    // 4. Non-multimodal >131K-token postingContext emits TypeSafe-Danger-Zone-Long-Context: true header on jev-1.16.0!
    f.control.requests.length = 0;
    const hugeCaption = 'longctx '.repeat(60000); // 480,000 chars (~137K tokens > 131,072 standard limit)
    const hugeEval = await f.services.evaluate(G, 'att-huge', f.image, [content1], [f.ref], longSettings, 'moderation', hugeCaption);
    assert.equal(hugeEval.matches.length, 1);
    assert.equal(f.control.requests.length, 1);
    assert.equal(f.control.requests[0]!.headers[LONG_CONTEXT_HEADER.toLowerCase()], 'true');
});
