import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { canonicalJson } from '../shared/canonical.js';
import { CONTENT_PRESETS } from '../shared/content.js';
import {
    AppError,
    DEFAULT_SETTINGS,
    baseRecord,
    parseRule,
    parseSettings,
    storedSettings,
    type ImageMessage,
    type ReferenceImage,
    type Rule,
    type Settings,
} from '../shared/domain.js';
import {
    MULTIMODAL_LIMITS,
    embedDigest,
    formatTransientEmbedContext,
    formatTransientReplyContext,
    parseRuleExemplars,
    replyDigest,
    sanitizeEmbed,
    sanitizeEmbeds,
    sanitizeRepliedTo,
    type DiscordEmbed,
    type RepliedToContext,
    type RuleExemplar,
} from '../shared/multimodal.js';
import {
    CHOICE_STARTERS,
    SCORE_STARTERS,
} from '../shared/primitives.js';
import { TEXT_STARTERS } from '../shared/text-starters.js';
import { NORMALIZATION_HASH_VERSION } from '../server/images.js';
import {
    JEV_ENDPOINT,
    JEV_OPENROUTER_ENDPOINT,
    JevClient,
    isJevCredentialError,
    type BatchExecuteOptions,
    type CompareOptions,
} from '../server/jev.js';
import {
    DEFAULT_IMAGE_TOKEN_ESTIMATE,
    LONG_CONTEXT_HEADER,
    checkContextBudget,
    estimateImageTokens,
    estimateRequestContext,
    estimateTextTokens,
} from '../server/jev-budget.js';
import { fingerprint } from '../server/policy.js';
import { API_KEY, PNG, decodeJevRequest } from './helpers.js';

const GUILD_A = '100000000000000001';
const GUILD_B = '100000000000000002';
const CHANNEL_ID = '200000000000000001';
const MESSAGE_ID = '300000000000000001';
const AUTHOR_A = '400000000000000001';
const AUTHOR_B = '400000000000000002';

function throwsCode(fn: () => unknown, code: string, status?: number): void {
    assert.throws(
        fn,
        (err: unknown) =>
            err instanceof AppError &&
            err.code === code &&
            (status === undefined || err.status === status),
        `Expected AppError(${code}${status !== undefined ? `, ${status}` : ''})`,
    );
}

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

function baseRuleInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        name: 'Wave 7b test rule',
        type: 'individual',
        referenceId: randomUUID(),
        groupId: null,
        mode: 'exact',
        threshold: 0.75,
        action: 'timeout',
        timeoutSeconds: 600,
        deleteMessage: false,
        priority: 0,
        enabled: false,
        automatic: false,
        secondVerification: false,
        reason: 'Policy moderation rule',
        ...overrides,
    };
}

function makeRefImage(): ReferenceImage {
    return {
        ...baseRecord(GUILD_A, randomUUID()),
        name: 'Reference sample',
        groupId: null,
        enabled: true,
        objectKey: 'refs/sample.jpg',
        sha256: 'a'.repeat(64),
        hashVersion: NORMALIZATION_HASH_VERSION,
        bytes: 1024,
        width: 256,
        height: 256,
        createdBy: AUTHOR_A,
    };
}

function baseCompareOptions(overrides: Partial<CompareOptions> = {}): CompareOptions {
    return {
        key: API_KEY,
        model: 'jev-1.16.0',
        mode: 'exact',
        onAttempt: async () => { },
        ...overrides,
    };
}

function baseBatchOptions(overrides: Partial<BatchExecuteOptions> = {}): BatchExecuteOptions {
    return {
        key: API_KEY,
        model: 'jev-1.16.0',
        onAttempt: async () => { },
        ...overrides,
    };
}

test('MULTIMODAL_LIMITS exports exact Wave 7b frozen bounds', () => {
    assert.deepEqual(MULTIMODAL_LIMITS, {
        maxEmbeds: 10,
        maxEmbedFields: 25,
        maxEmbedTextChars: 4000,
        maxAttachments: 4,
        maxReplyChars: 2000,
        maxExemplars: 4,
        maxExemplarNoteChars: 300,
    });
});

test('sanitizeEmbed and sanitizeEmbeds normalize raw Discord & normalized embeds, enforce https media URLs, caps, and idempotency', () => {
    const rawDiscordEmbed = {
        title: '  Claim\x00 Free\tNitro  ',
        description: 'Click\r\nnow\x07 for rewards',
        url: 'https://phish.example/claim?a=1',
        author: { name: '  Official\nSupport  ' },
        footer: { text: '  Verified\x1f Bot  ' },
        image: { url: 'https://cdn.example/banner.png' },
        thumbnail: { url: 'https://cdn.example/thumb.jpg' },
        fields: [
            { name: '  Step 1  ', value: '  Enter password  ' },
            { name: '   ', value: '   ' },
            { name: 'Step 2', value: 'Send seed phrase' },
        ],
    };

    const sanitized = sanitizeEmbed(rawDiscordEmbed);
    assert.deepEqual(sanitized, {
        title: 'Claim Free Nitro',
        description: 'Click\nnow  for rewards',
        url: 'https://phish.example/claim?a=1',
        authorName: 'Official Support',
        footerText: 'Verified Bot',
        fields: [
            { name: 'Step 1', value: 'Enter password' },
            { name: 'Step 2', value: 'Send seed phrase' },
        ],
        imageUrl: 'https://cdn.example/banner.png',
        thumbnailUrl: 'https://cdn.example/thumb.jpg',
    });

    // Idempotent on already-normalized DiscordEmbed objects.
    assert.deepEqual(sanitizeEmbed(sanitized), sanitized);

    // Media URLs MUST be valid https: without embedded credentials; unsafe schemes are stripped.
    const unsafeUrls = sanitizeEmbed({
        title: 'Keep me',
        url: 'javascript:alert(1)',
        image: { url: 'http://insecure.example/img.png' },
        thumbnail: { url: 'https://user:pass@cdn.example/thumb.png' },
    });
    assert.deepEqual(unsafeUrls, { title: 'Keep me' });
    assert.equal(Object.hasOwn(unsafeUrls!, 'url'), false);
    assert.equal(Object.hasOwn(unsafeUrls!, 'imageUrl'), false);
    assert.equal(Object.hasOwn(unsafeUrls!, 'thumbnailUrl'), false);

    // Non-https data/file media URLs stripped; embed becomes null if nothing else remains.
    assert.equal(sanitizeEmbed({ imageUrl: 'data:image/png;base64,AAAA' }), null);
    assert.equal(sanitizeEmbed({ thumbnailUrl: 'file:///etc/passwd' }), null);
    assert.equal(sanitizeEmbed({ title: '   ', description: '\x00\x01', fields: [{ name: '', value: ' ' }] }), null);
    assert.equal(sanitizeEmbed(null), null);
    assert.equal(sanitizeEmbed([]), null);

    // proxy_url fallback works only when image.url is absent and proxy_url is https:.
    assert.deepEqual(
        sanitizeEmbed({ image: { proxy_url: 'https://images-ext-1.discordapp.net/external/abc' } }),
        { imageUrl: 'https://images-ext-1.discordapp.net/external/abc' },
    );

    // Caps embeds at maxEmbeds (10) and fields at maxEmbedFields (25).
    const manyFields = Array.from({ length: 40 }, (_, i) => ({ name: `F${i}`, value: `V${i}` }));
    const cappedFields = sanitizeEmbed({ title: 'Many fields', fields: manyFields });
    assert.equal(cappedFields?.fields?.length, MULTIMODAL_LIMITS.maxEmbedFields);
    assert.equal(cappedFields?.fields?.[24]?.name, 'F24');

    const manyEmbeds = [
        {},
        ...Array.from({ length: 15 }, (_, i) => ({ title: `Embed ${i}` })),
    ];
    const cappedEmbeds = sanitizeEmbeds(manyEmbeds);
    assert.equal(cappedEmbeds.length, MULTIMODAL_LIMITS.maxEmbeds);
    assert.equal(cappedEmbeds[0]?.title, 'Embed 0');
    assert.equal(cappedEmbeds[9]?.title, 'Embed 9');
    assert.deepEqual(sanitizeEmbeds('not-an-array'), []);

    // Unicode surrogate-pair safe truncation never emits lone surrogates.
    const emojiFlood = '🚨'.repeat(3000);
    const boundedEmbed = sanitizeEmbed({ description: emojiFlood });
    assert.ok(boundedEmbed?.description);
    assert.ok(boundedEmbed.description.length <= MULTIMODAL_LIMITS.maxEmbedTextChars);
    assert.equal(
        new TextDecoder('utf-8', { fatal: true }).decode(new TextEncoder().encode(boundedEmbed.description)),
        boundedEmbed.description,
    );
});

test('embedDigest is deterministic SHA-256 matching node:crypto, returns undefined when empty, and invalidates on any edit', () => {
    assert.equal(embedDigest(undefined), undefined);
    assert.equal(embedDigest([]), undefined);
    assert.equal(embedDigest([{} as DiscordEmbed]), undefined);

    const embedA: DiscordEmbed = {
        title: 'AirDrop 警告 🚨',
        description: 'Connect wallet now',
        fields: [{ name: 'Reward', value: '5000 TOKENS' }],
        imageUrl: 'https://cdn.example/a.png',
    };
    const embedAReordered: DiscordEmbed = {
        imageUrl: 'https://cdn.example/a.png',
        fields: [{ value: '5000 TOKENS', name: 'Reward' }],
        description: 'Connect wallet now',
        title: 'AirDrop 警告 🚨',
    };

    const digestA = embedDigest([embedA]);
    const digestAReordered = embedDigest([embedAReordered]);
    assert.ok(digestA && /^[0-9a-f]{64}$/.test(digestA));
    assert.equal(digestA, digestAReordered);

    // Exact parity between pure-TS SHA-256 and Node crypto SHA-256 across canonical JSON + multi-byte UTF-8.
    const expected = createHash('sha256')
        .update('embeds-v1:' + canonicalJson(sanitizeEmbeds([embedA])), 'utf8')
        .digest('hex');
    assert.equal(digestA, expected);

    // Verify SHA-256 block-boundary lengths (55, 56, 63, 64, 128+ bytes) against node:crypto.
    for (const len of [1, 32, 55, 56, 63, 64, 119, 120, 256]) {
        const probe: DiscordEmbed[] = [{ description: 'x'.repeat(len) }];
        const expectedProbe = createHash('sha256')
            .update('embeds-v1:' + canonicalJson(sanitizeEmbeds(probe)), 'utf8')
            .digest('hex');
        assert.equal(embedDigest(probe), expectedProbe, `SHA-256 mismatch at length ${len}`);
    }

    // Any edit to embed text, URL, or fields changes the digest for stale-job invalidation.
    const edited = embedDigest([{ ...embedA, description: 'Connect wallet today' }]);
    assert.notEqual(digestA, edited);
    const editedUrl = embedDigest([{ ...embedA, imageUrl: 'https://cdn.example/b.png' }]);
    assert.notEqual(digestA, editedUrl);
});

test('formatTransientEmbedContext produces bounded structured summary up to maxEmbedTextChars', () => {
    assert.equal(formatTransientEmbedContext([]), '');
    const formatted = formatTransientEmbedContext([
        {
            authorName: 'Support Desk',
            title: 'Verify Account',
            url: 'https://verify.example/login',
            description: 'Submit your token here.',
            fields: [{ name: 'Deadline', value: '5 minutes' }],
            footerText: 'Automated alert',
            imageUrl: 'https://cdn.example/pic.png',
        },
    ]);
    assert.ok(formatted.includes('[Embed 1]'));
    assert.ok(formatted.includes('Author: Support Desk'));
    assert.ok(formatted.includes('Title: Verify Account'));
    assert.ok(formatted.includes('Field (Deadline): 5 minutes'));

    // Strictly bounded to maxEmbedTextChars even with 10 huge embeds.
    const hugeEmbeds: DiscordEmbed[] = Array.from({ length: 10 }, (_, i) => ({
        title: `Huge ${i}`,
        description: '🚨'.repeat(1000),
    }));
    const bounded = formatTransientEmbedContext(hugeEmbeds);
    assert.ok(bounded.length > 0 && bounded.length <= MULTIMODAL_LIMITS.maxEmbedTextChars);
    assert.equal(
        new TextDecoder('utf-8', { fatal: true }).decode(new TextEncoder().encode(bounded)),
        bounded,
    );
});

test('sanitizeRepliedTo, replyDigest, and formatTransientReplyContext enforce strict same-guild isolation and speaker attribution', () => {
    // Valid raw Discord referenced_message with matching guild_id.
    const fromDiscord = sanitizeRepliedTo(
        {
            id: MESSAGE_ID,
            guild_id: GUILD_A,
            author: { id: AUTHOR_B },
            content: '  Send me your seed phrase for a free prize!  ',
        },
        GUILD_A,
    );
    assert.deepEqual(fromDiscord, {
        messageId: MESSAGE_ID,
        authorId: AUTHOR_B,
        content: 'Send me your seed phrase for a free prize!',
        sameGuild: true,
    });

    // Idempotent on normalized RepliedToContext with sameGuild: true.
    assert.deepEqual(sanitizeRepliedTo(fromDiscord, GUILD_A), fromDiscord);

    // Bounds content to maxReplyChars (2000) without breaking UTF-16 surrogate pairs.
    const longReply = sanitizeRepliedTo(
        { messageId: MESSAGE_ID, authorId: AUTHOR_B, content: '🔥'.repeat(1500), sameGuild: true },
        GUILD_A,
    );
    assert.ok(longReply && longReply.content.length <= MULTIMODAL_LIMITS.maxReplyChars);
    assert.equal(
        new TextDecoder('utf-8', { fatal: true }).decode(new TextEncoder().encode(longReply!.content)),
        longReply!.content,
    );

    // STRICT same-guild isolation: cross-guild, DM (null), sameGuild !== true, and unproven guild ALL return null!
    const rejectedCases: unknown[] = [
        { id: MESSAGE_ID, guild_id: GUILD_B, author: { id: AUTHOR_B }, content: 'Cross-guild leak' },
        { messageId: MESSAGE_ID, guildId: GUILD_B, authorId: AUTHOR_B, content: 'Cross-guild camel', sameGuild: true },
        { id: MESSAGE_ID, guild_id: GUILD_B, author: { id: AUTHOR_B }, content: 'Spoofed sameGuild', sameGuild: true },
        { id: MESSAGE_ID, guild_id: null, author: { id: AUTHOR_B }, content: 'DM reply', sameGuild: true },
        { id: MESSAGE_ID, guild_id: GUILD_A, author: { id: AUTHOR_B }, content: 'Explicit false', sameGuild: false },
        { messageId: MESSAGE_ID, authorId: AUTHOR_B, content: 'False flag', sameGuild: false },
        { messageId: MESSAGE_ID, authorId: AUTHOR_B, content: 'String flag', sameGuild: 'true' },
        { messageId: MESSAGE_ID, authorId: AUTHOR_B, content: 'Missing guild proof' },
        { id: 'bad-id', guild_id: GUILD_A, author: { id: AUTHOR_B }, content: 'Bad message id' },
        { id: MESSAGE_ID, guild_id: GUILD_A, author: { id: 'bad-author' }, content: 'Bad author id' },
        { id: MESSAGE_ID, guild_id: GUILD_A, author: { id: AUTHOR_B }, content: '   ' },
        null,
        [],
    ];
    for (const raw of rejectedCases) {
        assert.equal(sanitizeRepliedTo(raw, GUILD_A), null, `Expected null for ${JSON.stringify(raw)}`);
    }
    assert.equal(sanitizeRepliedTo(fromDiscord, 'not-a-guild-snowflake'), null);

    // replyDigest matches node:crypto SHA-256, returns undefined for absent/non-sameGuild, invalidates on edit.
    const rDigest = replyDigest(fromDiscord);
    assert.ok(rDigest && /^[0-9a-f]{64}$/.test(rDigest));
    const expectedReplyDigest = createHash('sha256')
        .update('reply-v1:' + canonicalJson({
            messageId: fromDiscord!.messageId,
            authorId: fromDiscord!.authorId,
            content: fromDiscord!.content,
        }), 'utf8')
        .digest('hex');
    assert.equal(rDigest, expectedReplyDigest);
    assert.notEqual(rDigest, replyDigest({ ...fromDiscord!, content: 'Edited reply content' }));
    assert.equal(replyDigest(null), undefined);
    assert.equal(replyDigest(undefined), undefined);
    assert.equal(replyDigest({ ...fromDiscord!, sameGuild: false }), undefined);

    // formatTransientReplyContext enforces explicit separate speaker attribution & rejects cross-guild objects.
    const formattedReply = formatTransientReplyContext(fromDiscord!);
    assert.equal(formattedReply.messageId, MESSAGE_ID);
    assert.equal(formattedReply.authorRole, 'replied_to_author');
    assert.equal(formattedReply.content, fromDiscord!.content);
    assert.match(formattedReply.speakerIsolation, /replied-to/i);
    assert.match(formattedReply.speakerIsolation, /NEVER attribute/i);

    throwsCode(
        () => formatTransientReplyContext({ ...fromDiscord!, sameGuild: false }),
        'invalid_reply_context',
    );
});

test('parseRuleExemplars strictly validates up to 4 unique UUID exemplars, labels, notes, and unknown keys', () => {
    assert.deepEqual(parseRuleExemplars([]), []);

    const ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const validInput: RuleExemplar[] = [
        { imageId: ids[0]!, label: 'positive', note: '  Fake Nitro giveaway banner  ' },
        { imageId: ids[1]!, label: 'negative' },
        { imageId: ids[2]!, label: 'positive', note: 'Seed-phrase modal' },
        { imageId: ids[3]!, label: 'negative', note: 'Legitimate Discord billing receipt' },
    ];
    const parsed = parseRuleExemplars(validInput);
    assert.equal(parsed.length, 4);
    assert.equal(parsed[0]!.note, 'Fake Nitro giveaway banner');
    assert.equal(Object.hasOwn(parsed[1]!, 'note'), false);

    // Rejects > maxExemplars (5).
    throwsCode(
        () => parseRuleExemplars([...validInput, { imageId: randomUUID(), label: 'positive' }]),
        'rule_exemplars_limit',
    );
    // Rejects duplicate UUID (including case-insensitive duplicate).
    throwsCode(
        () => parseRuleExemplars([
            { imageId: ids[0]!, label: 'positive' },
            { imageId: ids[0]!.toUpperCase(), label: 'negative' },
        ]),
        'duplicate_exemplar_image',
    );
    // Rejects invalid types, invalid UUID, bad label, bad note, unknown keys.
    throwsCode(() => parseRuleExemplars('not-array'), 'invalid_rule_exemplars');
    throwsCode(() => parseRuleExemplars([{ imageId: 'not-a-uuid', label: 'positive' }]), 'invalid_exemplar_image');
    throwsCode(() => parseRuleExemplars([{ imageId: ids[0]!, label: 'neutral' }]), 'invalid_exemplar_label');
    throwsCode(() => parseRuleExemplars([{ imageId: ids[0]!, label: 'positive', note: '   ' }]), 'invalid_exemplar_note');
    throwsCode(() => parseRuleExemplars([{ imageId: ids[0]!, label: 'positive', note: 'x'.repeat(301) }]), 'invalid_exemplar_note');
    throwsCode(() => parseRuleExemplars([{ imageId: ids[0]!, label: 'positive', note: 'bad\x00note' }]), 'invalid_exemplar_note');
    throwsCode(() => parseRuleExemplars([{ imageId: ids[0]!, label: 'positive', extra: true }]), 'unknown_field');
});

test('Settings Wave 7b opt-in flags default false, parseRule validates exemplars per rule type, and existing fingerprints have ZERO drift', () => {
    assert.equal(DEFAULT_SETTINGS.embedModerationEnabled, false);
    assert.equal(DEFAULT_SETTINGS.multimodalStateEnabled, false);
    assert.equal(DEFAULT_SETTINGS.longContextEnabled, false);
    assert.equal(DEFAULT_SETTINGS.replyContextEnabled, false);
    assert.equal(DEFAULT_SETTINGS.exemplarsEnabled, false);

    // Legacy guild settings without Wave 7b fields preserve threshold key order and default all 5 flags false.
    const legacyLoaded = storedSettings({
        model: 'jev-1.14.0',
        monitoring: true,
        enforcement: false,
        thresholds: {
            ban: 0.95,
            kick: 0.92,
            timeout: 0.9,
            warn: 0.75,
            delete: 0.72,
            none: 0.7,
            review: 0.6,
        },
    });
    assert.equal(legacyLoaded.embedModerationEnabled, false);
    assert.equal(legacyLoaded.multimodalStateEnabled, false);
    assert.equal(legacyLoaded.longContextEnabled, false);
    assert.equal(legacyLoaded.replyContextEnabled, false);
    assert.equal(legacyLoaded.exemplarsEnabled, false);
    assert.deepEqual(Object.keys(legacyLoaded.thresholds), ['ban', 'kick', 'timeout', 'warn', 'delete', 'none', 'review']);

    // Patching against defaults missing Wave 7b fields still defaults all 5 flags false.
    const strippedDefaults: Settings = { ...DEFAULT_SETTINGS };
    delete strippedDefaults.embedModerationEnabled;
    delete strippedDefaults.multimodalStateEnabled;
    delete strippedDefaults.longContextEnabled;
    delete strippedDefaults.replyContextEnabled;
    delete strippedDefaults.exemplarsEnabled;
    const patched = parseSettings({ monitoring: false }, strippedDefaults);
    assert.equal(patched.embedModerationEnabled, false);
    assert.equal(patched.multimodalStateEnabled, false);
    assert.equal(patched.longContextEnabled, false);
    assert.equal(patched.replyContextEnabled, false);
    assert.equal(patched.exemplarsEnabled, false);

    // Explicit opt-in round-trip & strict boolean validation.
    const optedIn = parseSettings({
        embedModerationEnabled: true,
        multimodalStateEnabled: true,
        longContextEnabled: true,
        replyContextEnabled: true,
        exemplarsEnabled: true,
    });
    assert.equal(optedIn.embedModerationEnabled, true);
    assert.equal(optedIn.multimodalStateEnabled, true);
    assert.equal(optedIn.longContextEnabled, true);
    assert.equal(optedIn.replyContextEnabled, true);
    assert.equal(optedIn.exemplarsEnabled, true);

    for (const key of [
        'embedModerationEnabled',
        'multimodalStateEnabled',
        'longContextEnabled',
        'replyContextEnabled',
        'exemplarsEnabled',
    ]) {
        throwsCode(() => parseSettings({ [key]: 'true' }), 'invalid_boolean');
    }

    // Rule exemplars allowed on content, score, choice, individual, group, any_match; rejected on any_image and text.
    const sampleExemplars: RuleExemplar[] = [
        { imageId: randomUUID(), label: 'positive', note: 'Confirmed phishing screenshot' },
        { imageId: randomUUID(), label: 'negative', note: 'Benign invoice' },
    ];
    const allowedCases: Record<string, unknown>[] = [
        baseRuleInput({ type: 'content', referenceId: null, groupId: null, mode: 'exact', content: CONTENT_PRESETS[0]!.definition }),
        baseRuleInput({ type: 'score', referenceId: null, groupId: null, mode: 'exact', action: 'review', score: SCORE_STARTERS[2]!.definition }),
        baseRuleInput({ type: 'choice', referenceId: null, groupId: null, mode: 'exact', action: 'review', choice: CHOICE_STARTERS[1]!.definition }),
        baseRuleInput({ type: 'individual', referenceId: randomUUID(), groupId: null, mode: 'exact' }),
        baseRuleInput({ type: 'group', referenceId: null, groupId: randomUUID(), mode: 'transformed' }),
        baseRuleInput({ type: 'any_match', referenceId: null, groupId: null, mode: 'partial' }),
    ];
    for (const raw of allowedCases) {
        const parsed = parseRule({ ...raw, exemplars: sampleExemplars });
        assert.deepEqual(parsed.exemplars, sampleExemplars);
    }

    // Rejected on any_image and text when non-empty; omitted cleanly when empty.
    const anyImageRaw = baseRuleInput({ type: 'any_image', referenceId: null, groupId: null, mode: 'exact', action: 'delete' });
    const textRaw = baseRuleInput({ type: 'text', referenceId: null, groupId: null, mode: 'exact', text: TEXT_STARTERS[0]!.definition });
    throwsCode(() => parseRule({ ...anyImageRaw, exemplars: sampleExemplars }), 'exemplars_not_supported_for_rule');
    throwsCode(() => parseRule({ ...textRaw, exemplars: sampleExemplars }), 'exemplars_not_supported_for_rule');
    assert.equal(Object.hasOwn(parseRule({ ...anyImageRaw, exemplars: [] }), 'exemplars'), false);
    assert.equal(Object.hasOwn(parseRule({ ...textRaw, exemplars: [] }), 'exemplars'), false);

    // ZERO fingerprint drift for all existing rules when Wave 7b settings are toggled or exemplars omitted/[].
    const ref = makeRefImage();
    const images = [ref];
    const baseSettings = storedSettings({
        model: 'jev-1.16.0',
        monitoring: true,
        enforcement: true,
        textModerationEnabled: true,
        contentMessageContext: true,
        scoreRulesEnabled: true,
        choiceRulesEnabled: true,
        anyImageEnabled: true,
    });
    const allWave7bSettings = parseSettings(
        {
            embedModerationEnabled: true,
            multimodalStateEnabled: true,
            longContextEnabled: true,
            replyContextEnabled: true,
            exemplarsEnabled: true,
        },
        baseSettings,
    );

    const existingRuleInputs: Record<string, unknown>[] = [
        baseRuleInput({ type: 'individual', referenceId: ref.id, groupId: null, mode: 'exact' }),
        baseRuleInput({ type: 'content', referenceId: null, groupId: null, mode: 'exact', content: CONTENT_PRESETS[0]!.definition }),
        baseRuleInput({ type: 'score', referenceId: null, groupId: null, mode: 'exact', action: 'review', score: SCORE_STARTERS[2]!.definition }),
        baseRuleInput({ type: 'choice', referenceId: null, groupId: null, mode: 'exact', action: 'review', choice: CHOICE_STARTERS[1]!.definition }),
        anyImageRaw,
        textRaw,
    ];
    for (const raw of existingRuleInputs) {
        const parsed = parseRule(raw);
        const parsedEmptyExemplars = parseRule({ ...raw, exemplars: [] });
        assert.equal(Object.hasOwn(parsed, 'exemplars'), false);
        assert.deepEqual(parsedEmptyExemplars, parsed);

        const recBase = baseRecord(GUILD_A, randomUUID());
        const rule: Rule = { ...recBase, ...parsed, approval: null };
        const ruleEmpty: Rule = { ...recBase, ...parsedEmptyExemplars, approval: null };
        const fpBase = fingerprint(rule, images, baseSettings);
        assert.equal(fingerprint(ruleEmpty, images, baseSettings), fpBase);
        assert.equal(fingerprint(rule, images, allWave7bSettings), fpBase);
    }

    // Adding or mutating exemplars MUST invalidate rule approval fingerprint.
    const contentRecBase = baseRecord(GUILD_A, randomUUID());
    const contentNoEx: Rule = {
        ...contentRecBase,
        ...parseRule(allowedCases[0]!),
        approval: null,
    };
    const contentWithEx: Rule = {
        ...contentRecBase,
        ...parseRule({ ...allowedCases[0]!, exemplars: sampleExemplars }),
        approval: null,
    };
    const contentEditedEx: Rule = {
        ...contentRecBase,
        ...parseRule({
            ...allowedCases[0]!,
            exemplars: [{ ...sampleExemplars[0]!, label: 'negative' }, sampleExemplars[1]!],
        }),
        approval: null,
    };
    assert.notEqual(fingerprint(contentNoEx, images, baseSettings), fingerprint(contentWithEx, images, baseSettings));
    assert.notEqual(fingerprint(contentWithEx, images, baseSettings), fingerprint(contentEditedEx, images, baseSettings));

    // ImageMessage accepts optional transient embeds, embedDigest, repliedTo, replyDigest.
    const transientEmbeds = sanitizeEmbeds([{ title: 'Check this' }]);
    const transientReply = sanitizeRepliedTo({ id: MESSAGE_ID, guild_id: GUILD_A, author: { id: AUTHOR_B }, content: 'Parent' }, GUILD_A)!;
    const msg: ImageMessage = {
        guildId: GUILD_A,
        channelId: CHANNEL_ID,
        messageId: MESSAGE_ID,
        userId: AUTHOR_A,
        bot: false,
        webhook: false,
        attachments: [],
        embeds: transientEmbeds,
        embedDigest: embedDigest(transientEmbeds),
        repliedTo: transientReply,
        replyDigest: replyDigest(transientReply),
    };
    assert.equal(msg.embeds?.length, 1);
    assert.equal(msg.embedDigest?.length, 64);
    assert.equal(msg.repliedTo?.sameGuild, true);
    assert.equal(msg.replyDigest?.length, 64);
});

test('server/jev-budget.ts estimators and checkContextBudget enforce 32K/131K/262K limits across 1.13, 1.14, and 1.16', () => {
    assert.equal(LONG_CONTEXT_HEADER, 'TypeSafe-Danger-Zone-Long-Context');
    assert.equal(DEFAULT_IMAGE_TOKEN_ESTIMATE, 1024);

    // estimateTextTokens: 0 for empty, conservative UTF-8 byte scaling.
    assert.equal(estimateTextTokens(''), 0);
    assert.ok(estimateTextTokens('hello') >= 2);
    assert.ok(estimateTextTokens('a'.repeat(3500)) >= 1000);
    assert.ok(estimateTextTokens('警'.repeat(1000)) > estimateTextTokens('a'.repeat(1000)));

    // estimateImageTokens: >= 1024 for normalized 768x768 buffers, monotonically increasing for larger buffers.
    assert.equal(estimateImageTokens(Buffer.alloc(0)), 1024);
    assert.equal(estimateImageTokens(Buffer.alloc(128 * 1024)), 1024);
    assert.equal(estimateImageTokens(Buffer.alloc(512 * 1024)), 1024);
    assert.ok(estimateImageTokens(Buffer.alloc(1024 * 1024)) > 1024);
    assert.ok(estimateImageTokens(Buffer.alloc(4 * 1024 * 1024)) > estimateImageTokens(Buffer.alloc(1024 * 1024)));

    // estimateRequestContext exact invariants + implicit OpenRouter base64 asset handling.
    const est = estimateRequestContext(
        {
            model: 'jev-1.16.0',
            state: { message: 'x'.repeat(700) },
            questions: {
                q1: { type: 'noul', instructions: 'a'.repeat(350) },
                q2: { type: 'noul', instructions: 'b'.repeat(1400) },
            },
        },
        [Buffer.alloc(1024), Buffer.alloc(1024)],
    );
    assert.equal(est.imageTokens, 2048);
    assert.equal(est.sharedTokens, est.stateTokens + est.imageTokens);
    assert.equal(est.estimatedRequestTokens, est.sharedTokens + est.totalQuestionsTokens);
    assert.equal(est.estimatedMaxQuestionTokens, est.sharedTokens + est.maxQuestionTokens);
    assert.ok(est.estimatedMaxQuestionTokens < est.estimatedRequestTokens);

    // OpenRouter inline base64 data URI does not inflate text token count with raw base64 string bytes.
    const fakeB64 = Buffer.alloc(100 * 1024, 0x42).toString('base64');
    const inlineEst = estimateRequestContext({
        model: 'jev-1.16.0',
        state: { submitted: 'img-1' },
        assets: { 'img-1': { type: 'image', url: `data:image/jpeg;base64,${fakeB64}` } },
        questions: { match: { type: 'noul', instructions: 'Check image' } },
    });
    assert.equal(inlineEst.imageTokens, 1024);
    assert.ok(inlineEst.stateTokens < 200, `Expected compact stateTokens, got ${inlineEst.stateTokens}`);

    // Construct sized requests: ~40K tokens (over 32K), ~150K tokens (between 131K and 262K), ~280K tokens (over 262K).
    const req40k = {
        model: 'jev-1.14.0',
        state: { message: 'a'.repeat(140_000) },
        questions: { q0: { type: 'noul', instructions: 'Check' } },
    };
    const req150k = {
        model: 'jev-1.16.0',
        state: { message: 'a'.repeat(525_000) },
        questions: { q0: { type: 'noul', instructions: 'Check' } },
    };
    const req280k = {
        model: 'jev-1.16.0',
        state: { message: 'a'.repeat(980_000) },
        questions: { q0: { type: 'noul', instructions: 'Check' } },
    };
    const reqSmall = {
        model: 'jev-1.16.0',
        state: { message: 'short message' },
        questions: { q0: { type: 'noul', instructions: 'Check' } },
    };

    // jev-1.13.0 and jev-1.14.0: 32K ceiling, no long-context support.
    for (const legacyModel of ['jev-1.13.0', 'jev-1.14.0']) {
        const okSmall = checkContextBudget({ model: legacyModel, request: reqSmall, longContextEnabled: false });
        assert.equal(okSmall.ok, true);
        assert.equal(okSmall.standardLimit, 32768);
        assert.equal(okSmall.longContextLimit, 32768);
        assert.equal(okSmall.activeLimit, 32768);
        assert.equal(okSmall.requiresLongContextHeader, false);

        const overDisabled = checkContextBudget({ model: legacyModel, request: req40k, longContextEnabled: false });
        assert.equal(overDisabled.ok, false);
        assert.equal(overDisabled.requiresLongContextHeader, false);
        assert.equal(overDisabled.reason, 'jev_context_limit_exceeded');

        const overOptIn = checkContextBudget({ model: legacyModel, request: req40k, longContextEnabled: true });
        assert.equal(overOptIn.ok, false);
        assert.equal(overOptIn.requiresLongContextHeader, false);
        assert.equal(overOptIn.reason, 'jev_long_context_unsupported');
    }

    // jev-1.16.0: 131K standard, 262K opt-in long context.
    const small16WithLongOn = checkContextBudget({ model: 'jev-1.16.0', request: reqSmall, longContextEnabled: true });
    assert.equal(small16WithLongOn.ok, true);
    assert.equal(small16WithLongOn.standardLimit, 131072);
    assert.equal(small16WithLongOn.longContextLimit, 262144);
    assert.equal(small16WithLongOn.activeLimit, 262144);
    assert.equal(small16WithLongOn.requiresLongContextHeader, false);

    // 150K on 1.16.0 with longContextEnabled: false -> jev_long_context_disabled.
    const mid16Disabled = checkContextBudget({ model: 'jev-1.16.0', request: req150k, longContextEnabled: false });
    assert.equal(mid16Disabled.ok, false);
    assert.equal(mid16Disabled.activeLimit, 131072);
    assert.equal(mid16Disabled.requiresLongContextHeader, true);
    assert.equal(mid16Disabled.reason, 'jev_long_context_disabled');

    // 150K on 1.16.0 with longContextEnabled: true -> ok + requiresLongContextHeader: true!
    const mid16Enabled = checkContextBudget({ model: 'jev-1.16.0', request: req150k, longContextEnabled: true });
    assert.equal(mid16Enabled.ok, true);
    assert.equal(mid16Enabled.activeLimit, 262144);
    assert.equal(mid16Enabled.requiresLongContextHeader, true);
    assert.equal(mid16Enabled.reason, undefined);

    // 280K on 1.16.0 fails closed even with longContextEnabled: true -> jev_context_limit_exceeded.
    const over16 = checkContextBudget({ model: 'jev-1.16.0', request: req280k, longContextEnabled: true });
    assert.equal(over16.ok, false);
    assert.equal(over16.requiresLongContextHeader, false);
    assert.equal(over16.reason, 'jev_context_limit_exceeded');

    // Supports Beat 7b-2 `imageBuffers` alias as well as `imageCountOrBuffers`.
    const withImageBuffers = checkContextBudget({
        model: 'jev-1.14.0',
        request: reqSmall,
        imageBuffers: Array.from({ length: 33 }, () => Buffer.alloc(1024)),
        longContextEnabled: false,
    });
    assert.equal(withImageBuffers.ok, false);
    assert.equal(withImageBuffers.reason, 'jev_context_limit_exceeded');
    assert.ok(withImageBuffers.estimatedMaxQuestionTokens > 32768);

    // Optional maxInputTokens budget guardrail fails closed cleanly.
    const cappedByGuardrail = checkContextBudget({
        model: 'jev-1.16.0',
        request: req40k,
        longContextEnabled: false,
        maxInputTokens: 20_000,
    });
    assert.equal(cappedByGuardrail.ok, false);
    assert.equal(cappedByGuardrail.activeLimit, 20_000);
    assert.equal(cappedByGuardrail.reason, 'jev_context_limit_exceeded');
});

test('JevClient enforces pre-flight context budget, injects TypeSafe-Danger-Zone-Long-Context only when opted in & required, blocks smuggling, and isolates credential health', async () => {
    // 1. Header smuggling via extraHeaders is rejected fail-closed BEFORE onAttempt or network, even when longContextEnabled is true.
    let smuggleAttempts = 0;
    let smuggleHttpCalls = 0;
    const smuggleClient = new JevClient((async () => {
        smuggleHttpCalls++;
        return Response.json({ model: 'jev-1.16.0', answers: { match: { type: 'noul', noul: 0.5 } }, usage: { input_tokens: 10 } });
    }) as typeof fetch, async () => { });

    for (const smuggleHeaders of [
        { 'TypeSafe-Danger-Zone-Long-Context': 'true' },
        { 'typesafe-danger-zone-long-context': 'true' },
        { 'TYPESAFE-DANGER-ZONE-LONG-CONTEXT': 'false' },
    ] as Record<string, string>[]) {
        for (const enabled of [false, true]) {
            await assert.rejects(
                smuggleClient.compare(
                    PNG,
                    PNG,
                    baseCompareOptions({
                        longContextEnabled: enabled,
                        extraHeaders: smuggleHeaders,
                        onAttempt: async () => { smuggleAttempts++; },
                    }),
                ),
                (e: unknown) => e instanceof AppError && e.code === 'jev_invalid_headers' && e.status === 400,
            );
        }
    }
    assert.equal(smuggleAttempts, 0);
    assert.equal(smuggleHttpCalls, 0);

    // Non-boolean longContextEnabled fails closed pre-flight.
    await assert.rejects(
        smuggleClient.compare(PNG, PNG, baseCompareOptions({ longContextEnabled: 'true' as unknown as boolean })),
        (e: unknown) => e instanceof AppError && e.code === 'jev_invalid_request' && e.status === 400,
    );

    // 2. Standard-sized jev-1.16.0 request does NOT emit TypeSafe-Danger-Zone-Long-Context even when longContextEnabled is true!
    const seenHeaders: Array<{ url: string; longContext?: string; images?: string }> = [];
    const okClient = new JevClient((async (url, init) => {
        const decoded = await decodeJevRequest(init);
        seenHeaders.push({
            url: String(url),
            longContext: readHeader(init?.headers, LONG_CONTEXT_HEADER),
            images: readHeader(init?.headers, 'TypeSafe-Danger-Zone-Images'),
        });
        const responseModel = String(url) === JEV_OPENROUTER_ENDPOINT ? 'typesafe/jev-1.16' : decoded.request.model;
        return Response.json({
            model: responseModel,
            answers: { q0: { type: 'noul', noul: 0.88 } },
            usage: { input_tokens: 150_000, output_tokens: 0 },
        });
    }) as typeof fetch, async () => { });

    const smallJson = JSON.stringify({
        model: 'jev-1.16.0',
        state: { message: 'Normal short message' },
        questions: { q0: { type: 'noul', instructions: 'Check' } },
    });
    await okClient.executeBatch(
        smallJson,
        baseBatchOptions({ model: 'jev-1.16.0', longContextEnabled: true }),
        (raw) => {
            const r = raw as { model: string; usage: { input_tokens: number } };
            return { model: r.model, inputTokens: r.usage.input_tokens };
        },
    );
    assert.equal(seenHeaders[0]?.url, JEV_ENDPOINT);
    assert.equal(seenHeaders[0]?.longContext, undefined);

    // 3. 150K-token JSON batch on jev-1.16.0:
    //    - Rejected BEFORE quota/network when longContextEnabled is omitted/false.
    //    - Admitted WITH TypeSafe-Danger-Zone-Long-Context: true when longContextEnabled is true!
    const longJson150k = JSON.stringify({
        model: 'jev-1.16.0',
        state: { message: 'x'.repeat(525_000) },
        questions: { q0: { type: 'noul', instructions: 'Check long context' } },
    });

    let blockedAttempts = 0;
    let blockedHttp = 0;
    const guardClient = new JevClient((async () => {
        blockedHttp++;
        return Response.json({});
    }) as typeof fetch, async () => { });

    await assert.rejects(
        guardClient.executeBatch(
            longJson150k,
            baseBatchOptions({
                model: 'jev-1.16.0',
                longContextEnabled: false,
                onAttempt: async () => { blockedAttempts++; },
            }),
            () => ({ model: 'jev-1.16.0', inputTokens: 0 }),
        ),
        (e: unknown) => e instanceof AppError && e.code === 'jev_long_context_disabled' && e.status === 413,
    );
    assert.equal(blockedAttempts, 0);
    assert.equal(blockedHttp, 0);

    const longRes = await okClient.executeBatch(
        longJson150k,
        baseBatchOptions({ model: 'jev-1.16.0', longContextEnabled: true }),
        (raw) => {
            const r = raw as { model: string; usage: { input_tokens: number } };
            return { model: r.model, inputTokens: r.usage.input_tokens };
        },
    );
    assert.equal(longRes.model, 'jev-1.16.0');
    assert.equal(seenHeaders[1]?.longContext, 'true');
    assert.equal(seenHeaders[1]?.images, undefined);

    // 4. Multipart FormData (images + long text state ~150K tokens) emits BOTH Danger-Zone-Images and Danger-Zone-Long-Context when opted in!
    const imgId = randomUUID();
    const multipartReq = {
        model: 'jev-1.16.0',
        state: { submitted: imgId, message: 'y'.repeat(520_000) },
        assets: { [imgId]: { type: 'image', part: 'submitted' } },
        questions: { q0: { type: 'noul', instructions: 'Check multimodal long context' } },
    };
    const makeLongForm = () => {
        const fd = new FormData();
        fd.append('request', new Blob([JSON.stringify(multipartReq)], { type: 'application/json' }));
        fd.append('submitted', new Blob([new Uint8Array(PNG)], { type: 'image/jpeg' }), 'submitted.jpg');
        return fd;
    };

    await assert.rejects(
        guardClient.executeBatch(
            makeLongForm(),
            baseBatchOptions({ model: 'jev-1.16.0', longContextEnabled: false, onAttempt: async () => { blockedAttempts++; } }),
            () => ({ model: 'jev-1.16.0', inputTokens: 0 }),
        ),
        (e: unknown) => e instanceof AppError && e.code === 'jev_long_context_disabled' && e.status === 413,
    );

    await okClient.executeBatch(
        makeLongForm(),
        baseBatchOptions({ model: 'jev-1.16.0', longContextEnabled: true }),
        (raw) => {
            const r = raw as { model: string; usage: { input_tokens: number } };
            return { model: r.model, inputTokens: r.usage.input_tokens };
        },
    );
    assert.equal(seenHeaders[2]?.images, 'true');
    assert.equal(seenHeaders[2]?.longContext, 'true');

    // 5. > 262K on jev-1.16.0 (even with longContextEnabled: true) and > 32K on jev-1.14.0 fail closed pre-flight with 413.
    const over262kJson = JSON.stringify({
        model: 'jev-1.16.0',
        state: { message: 'z'.repeat(980_000) },
        questions: { q0: { type: 'noul', instructions: 'Over max' } },
    });
    await assert.rejects(
        guardClient.executeBatch(
            over262kJson,
            baseBatchOptions({ model: 'jev-1.16.0', longContextEnabled: true, onAttempt: async () => { blockedAttempts++; } }),
            () => ({ model: 'jev-1.16.0', inputTokens: 0 }),
        ),
        (e: unknown) => e instanceof AppError && e.code === 'jev_context_limit_exceeded' && e.status === 413,
    );

    const over32kJson = JSON.stringify({
        model: 'jev-1.14.0',
        state: { message: 'w'.repeat(140_000) },
        questions: { q0: { type: 'noul', instructions: 'Over 32K' } },
    });
    await assert.rejects(
        guardClient.executeBatch(
            over32kJson,
            baseBatchOptions({ model: 'jev-1.14.0', longContextEnabled: true, onAttempt: async () => { blockedAttempts++; } }),
            () => ({ model: 'jev-1.14.0', inputTokens: 0 }),
        ),
        (e: unknown) => e instanceof AppError && e.code === 'jev_long_context_unsupported' && e.status === 413,
    );
    await assert.rejects(
        guardClient.executeBatch(
            over32kJson,
            baseBatchOptions({ model: 'jev-1.14.0', longContextEnabled: false, onAttempt: async () => { blockedAttempts++; } }),
            () => ({ model: 'jev-1.14.0', inputTokens: 0 }),
        ),
        (e: unknown) => e instanceof AppError && e.code === 'jev_context_limit_exceeded' && e.status === 413,
    );
    assert.equal(blockedAttempts, 0);
    assert.equal(blockedHttp, 0);

    // 6. All context-budget errors MUST return false from isJevCredentialError() so oversized requests NEVER poison guild credentials!
    for (const code of ['jev_context_limit_exceeded', 'jev_long_context_disabled', 'jev_long_context_unsupported']) {
        assert.equal(isJevCredentialError(new AppError(code, 413)), false, `isJevCredentialError must be false for ${code}`);
    }
});
