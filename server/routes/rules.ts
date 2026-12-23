import { randomUUID } from 'node:crypto';
import { CONTENT_LIMITS, CONTENT_MODELS, CONTENT_PRESETS, parseContent } from '../../shared/content.js';
import {
    AppError,
    assert,
    baseRecord,
    bool,
    canManageServer,
    number,
    object,
    onlyKeys,
    parseRule,
    requireCapability,
    text,
    uuid,
    type Action,
    type Authority,
    type ReferenceImage,
    type Rule,
    type RuleInput,
} from '../../shared/domain.js';
import { getJevModel, isKnownJevModel, jevModelSupportsPrimitive } from '../../shared/jev-models.js';
import {
    MULTIMODAL_LIMITS,
    sanitizeEmbeds,
    sanitizeRepliedTo,
    type DiscordEmbed,
    type RepliedToContext,
} from '../../shared/multimodal.js';
import {
    CHOICE_LIMITS,
    CHOICE_STARTERS,
    SCORE_LIMITS,
    SCORE_STARTERS,
} from '../../shared/primitives.js';
import { TEXT_STARTERS } from '../../shared/text-starters.js';
import { TEXT_LIMITS, TEXT_MODELS } from '../../shared/text.js';
import {
    NORMALIZATION_HASH_VERSION,
    downloadAttachment,
    normalize,
    supportedAttachment,
    type NormalizedImage,
} from '../images.js';
import { fingerprint, storedRuleIssue } from '../policy.js';
import { installTextStarters } from '../text-starters.js';
import {
    AUTH_BODY,
    DEFAULT_BODY,
    IMAGE_BODY,
    MAX_TEST_IMAGES,
    TEST_DEADLINE_MS,
    decodeImage,
    jsonBody,
    requireManager,
    type GuildContext,
    type Reply,
} from './context.js';

function isTextModalityRule(rule: Pick<RuleInput, 'type' | 'score' | 'choice'> | null | undefined): boolean {
    if (!rule)
        return false;
    return rule.type === 'text'
        || (rule.type === 'score' && rule.score?.modality === 'text')
        || (rule.type === 'choice' && rule.choice?.modality === 'text');
}

function ruleUsesPostingContext(rule: Pick<Rule, 'type' | 'content' | 'score' | 'choice'>): boolean {
    return (rule.type === 'content' && rule.content?.contextSource === 'posting_message')
        || (rule.type === 'score' && rule.score?.modality === 'image' && rule.score.contextSource === 'posting_message')
        || (rule.type === 'choice' && rule.choice?.modality === 'image' && rule.choice.contextSource === 'posting_message');
}

function checkActionCapabilities(
    a: Authority,
    nextEnabled: boolean,
    nextAction: Action,
    nextDeleteMessage: boolean,
    nextTimeoutSeconds: number,
    oldEntry?: { action: Action; deleteMessage: boolean; timeoutSeconds: number },
) {
    if (
        (!oldEntry && (nextAction !== 'none' || nextDeleteMessage))
        || (oldEntry && (oldEntry.action !== nextAction || oldEntry.deleteMessage !== nextDeleteMessage))
    ) {
        requireCapability(a, 'actions.change');
    }
    if (
        nextAction === 'timeout'
        && (!oldEntry || oldEntry.timeoutSeconds !== nextTimeoutSeconds || oldEntry.action !== nextAction)
    ) {
        requireCapability(a, 'timeouts.configure');
    }
    if (nextAction === 'kick' && nextEnabled) {
        requireCapability(a, 'kick.enable');
    }
    if (nextAction === 'ban' && nextEnabled) {
        requireCapability(a, 'ban.enable');
    }
}

function hasActionEntries<T extends object>(value: T[] | undefined): value is T[] {
    return Array.isArray(value) && value.every(entry => entry !== null && typeof entry === 'object');
}

function rulePermissions(a: Authority, next: RuleInput, old?: Rule) {
    if (
        (!old && next.action !== 'none')
        || (old && (old.action !== next.action || old.deleteMessage !== next.deleteMessage || old.automatic !== next.automatic))
    ) {
        requireCapability(a, 'actions.change');
    }
    if (next.action === 'timeout' && (!old || old.timeoutSeconds !== next.timeoutSeconds || old.action !== next.action)) {
        requireCapability(a, 'timeouts.configure');
    }
    if (next.action === 'kick' && next.enabled) {
        requireCapability(a, 'kick.enable');
    }
    if (next.action === 'ban' && next.enabled) {
        requireCapability(a, 'ban.enable');
    }

    // A malformed saved definition hides which actions it held, so replacing it needs the
    // capability that any action change needs.
    if ((old?.type === 'score' && !hasActionEntries(old.score?.levels)) || (old?.type === 'choice' && !hasActionEntries(old.choice?.categories)))
        requireCapability(a, 'actions.change');

    const savedLevels = old?.score?.levels, savedCategories = old?.choice?.categories;
    const oldScoreLevels = new Map((hasActionEntries(savedLevels) ? savedLevels : []).map(level => [level.score, level]));
    const nextScoreScores = new Set<number>();
    for (const level of next.score?.levels ?? []) {
        nextScoreScores.add(level.score);
        checkActionCapabilities(
            a,
            next.enabled,
            level.action,
            level.deleteMessage,
            level.timeoutSeconds,
            oldScoreLevels.get(level.score),
        );
    }
    for (const [score, oldLevel] of oldScoreLevels) {
        if (!nextScoreScores.has(score) && (oldLevel.action !== 'none' || oldLevel.deleteMessage)) {
            requireCapability(a, 'actions.change');
        }
    }

    const oldChoiceCategories = new Map((hasActionEntries(savedCategories) ? savedCategories : []).map(category => [category.key, category]));
    const nextChoiceKeys = new Set<string>();
    for (const category of next.choice?.categories ?? []) {
        nextChoiceKeys.add(category.key);
        checkActionCapabilities(
            a,
            next.enabled,
            category.action,
            category.deleteMessage,
            category.timeoutSeconds,
            oldChoiceCategories.get(category.key),
        );
    }
    for (const [key, oldCategory] of oldChoiceCategories) {
        if (!nextChoiceKeys.has(key) && (oldCategory.action !== 'none' || oldCategory.deleteMessage)) {
            requireCapability(a, 'actions.change');
        }
    }
}

export async function handleRuleRoutes(ctx: GuildContext): Promise<Reply | null> {
    const { req, res, url, method, segments, route, guild, authority, runtime } = ctx;
    const { services } = runtime;
    const { store, discord } = services;

    if (route === 'text-starters' && method === 'GET') {
        requireCapability(authority, 'rules.view');
        return { body: TEXT_STARTERS };
    }

    if (route === 'text-starters/install' && method === 'POST') {
        requireManager(authority);
        onlyKeys(await jsonBody(req, AUTH_BODY), []);
        return { body: await installTextStarters(services, guild, authority.userId) };
    }

    if (route === 'content-presets' && method === 'GET') {
        requireCapability(authority, 'rules.view');
        return { body: CONTENT_PRESETS };
    }

    if (route === 'score-starters' && method === 'GET') {
        requireCapability(authority, 'rules.view');
        return { body: SCORE_STARTERS };
    }

    if (route === 'choice-starters' && method === 'GET') {
        requireCapability(authority, 'rules.view');
        return { body: CHOICE_STARTERS };
    }

    if (route === 'rules' && method === 'GET') {
        requireCapability(authority, 'rules.view');
        const rules = await store.all<Rule>('rules', guild);
        const images = await store.all<ReferenceImage>('images', guild);
        const settings = (await store.getSettings(guild)).value;
        return {
            body: rules.map(r => {
                const configurationIssue = storedRuleIssue(r, settings);
                return {
                    ...r,
                    approvalCurrent: configurationIssue === null && r.approval?.fingerprint === fingerprint(r, images, settings),
                    configurationIssue,
                };
            }),
        };
    }

    if (
        (route === 'rules' && method === 'POST')
        || (segments[3] === 'rules' && uuid(segments[4]) && segments.length === 5 && method === 'PUT')
    ) {
        const creating = method === 'POST';
        requireCapability(authority, creating ? 'rules.create' : 'rules.edit');
        const b = await jsonBody(req, DEFAULT_BODY);
        onlyKeys(b, ['rule', ...(creating ? [] : ['revision'])]);
        const id = creating ? randomUUID() : segments[4]!.toLowerCase();
        const rawRule = b.rule && typeof b.rule === 'object' && !Array.isArray(b.rule)
            ? (b.rule as Record<string, unknown>)
            : null;
        const rawChoice = rawRule?.type === 'choice'
            && rawRule.choice
            && typeof rawRule.choice === 'object'
            && !Array.isArray(rawRule.choice)
            ? (rawRule.choice as Record<string, unknown>)
            : null;
        const hasReviewChannelIds = Array.isArray(rawChoice?.categories)
            && rawChoice.categories.some(
                c => c !== null && typeof c === 'object' && !Array.isArray(c)
                    && (c as Record<string, unknown>).reviewChannelId !== undefined
                    && (c as Record<string, unknown>).reviewChannelId !== null,
            );
        if (hasReviewChannelIds && rawChoice?.modality === 'text')
            requireManager(authority);
        // Fetch guild channels BEFORE acquiring the per-guild lock (Wave 1 non-blocking lock discipline).
        const allowedReviewChannelIds = hasReviewChannelIds
            ? new Set(
                (await discord.metadata(guild)).channels
                    .filter(c => (c.guild_id === undefined || c.guild_id === guild) && (c.type === 0 || c.type === 5))
                    .map(c => c.id),
            )
            : null;
        return store.withGuild(guild, async (tx) => {
            const old = creating ? null : await tx.get<Rule>('rules', guild, id);
            assert(creating || old, 'rule_not_found', 404);
            if (isTextModalityRule(old))
                requireManager(authority);
            const next = parseRule(b.rule, old?.threshold);
            next.referenceId = next.referenceId?.toLowerCase() ?? null;
            next.groupId = next.groupId?.toLowerCase() ?? null;
            if (['content', 'text', 'score', 'choice'].includes(next.type) && (creating || old?.type !== next.type))
                next.automatic = false;
            if (isTextModalityRule(next) || isTextModalityRule(old))
                requireManager(authority);
            if (next.type === 'text' && next.enabled) {
                const activeTextRules = (await tx.all<Rule>('rules', guild))
                    .filter(r => r.id !== id && r.type === 'text' && r.enabled);
                assert(activeTextRules.length < TEXT_LIMITS.rules, 'text_active_rule_limit');
            }
            if (old)
                assert(old.revision === number(b.revision, 1, 1e9, true), 'revision_conflict', 409);
            if (creating)
                assert((await tx.all('rules', guild)).length < 250, 'rule_limit');
            rulePermissions(authority, next, old ?? undefined);
            if (next.type === 'content' && next.enabled) {
                const active = (await tx.all<Rule>('rules', guild))
                    .filter(r => r.id !== id && r.type === 'content' && r.enabled);
                assert(active.length + 1 <= CONTENT_LIMITS.rules, 'content_active_rule_limit');
                // Runtime leaves unusable saved rules out of this budget, and they cannot be parsed here.
                const currentSettings = (await tx.getSettings(guild)).value;
                const totalQuestions = [...active.filter(r => storedRuleIssue(r, currentSettings) === null), next]
                    .reduce((n, r) => n + 5 + parseContent(r.content).supporting.length + (r.localize === true ? 1 : 0), 0);
                assert(totalQuestions <= CONTENT_LIMITS.questions, 'content_question_limit');
            }
            if (next.type === 'score' && next.enabled) {
                const activeScoreRules = (await tx.all<Rule>('rules', guild))
                    .filter(r => r.id !== id && r.type === 'score' && r.enabled);
                assert(activeScoreRules.length < SCORE_LIMITS.maxRules, 'score_active_rule_limit');
            }
            if (next.type === 'choice' && next.enabled) {
                const activeChoiceRules = (await tx.all<Rule>('rules', guild))
                    .filter(r => r.id !== id && r.type === 'choice' && r.enabled);
                assert(activeChoiceRules.length < CHOICE_LIMITS.maxRules, 'choice_active_rule_limit');
            }
            if (next.type === 'choice' && next.choice) {
                const referencedReviewChannels = next.choice.categories
                    .map(c => c.reviewChannelId)
                    .filter((cid): cid is string => cid !== null);
                if (referencedReviewChannels.length > 0) {
                    assert(
                        allowedReviewChannelIds !== null
                        && referencedReviewChannels.every(cid => allowedReviewChannelIds.has(cid)),
                        'channel_not_in_guild',
                    );
                }
            }
            if (next.localize === true) {
                const supportsLocalize =
                    next.type === 'content'
                    || ((next.type === 'individual' || next.type === 'group' || next.type === 'any_match') && next.mode === 'partial');
                assert(supportsLocalize, 'box_localization_not_supported_for_rule');
                const currentSettings = (await tx.getSettings(guild)).value;
                assert(jevModelSupportsPrimitive(currentSettings.model, 'box'), 'box_localization_unsupported_by_model');
            }
            if (next.referenceId)
                assert(await tx.get('images', guild, next.referenceId), 'image_not_found', 404);
            if (next.groupId)
                assert(await tx.get('groups', guild, next.groupId), 'group_not_found', 404);
            if (next.exemplars) {
                next.exemplars = next.exemplars.map(ex => ({ ...ex, imageId: ex.imageId.toLowerCase() }));
                for (const ex of next.exemplars) {
                    assert(await tx.get('images', guild, ex.imageId), 'exemplar_image_not_found', 404);
                }
            }
            const record: Rule = {
                ...(old ?? baseRecord(guild, id)),
                ...next,
                revision: (old?.revision ?? 0) + 1,
                updatedAt: new Date().toISOString(),
                approval: null,
            };
            if (next.type !== 'content')
                delete record.content;
            if (next.type !== 'text')
                delete record.text;
            if (next.type !== 'score')
                delete record.score;
            if (next.type !== 'choice')
                delete record.choice;
            if (!next.localize)
                delete record.localize;
            if (next.confidenceGate === undefined || next.confidenceGate === null)
                delete record.confidenceGate;
            if (!next.exemplars || next.exemplars.length === 0)
                delete record.exemplars;
            if (record.enabled) {
                // Also covers context limits that depend on the pinned model, not only the definition.
                const issue = storedRuleIssue(record, (await tx.getSettings(guild)).value);
                assert(issue === null, issue ?? 'invalid_rule_configuration');
            }
            await tx.put('rules', record, old?.revision ?? 0);
            await services.audit(
                guild,
                authority.userId,
                creating ? 'rule.created' : 'rule.updated',
                id,
                { approvalInvalidated: true },
                tx,
            );
            return { status: creating ? 201 : 200, body: record };
        });
    }

    if (segments[3] === 'rules' && uuid(segments[4])) {
        const id = segments[4].toLowerCase();

        if (segments.length === 5 && method === 'DELETE') {
            requireCapability(authority, 'rules.delete');
            const b = await jsonBody(req, AUTH_BODY);
            onlyKeys(b, ['revision']);
            const revision = number(b.revision, 1, 1e9, true);
            await store.withGuild(guild, async (tx) => {
                const old = await tx.get<Rule>('rules', guild, id);
                assert(old, 'rule_not_found', 404);
                if (isTextModalityRule(old))
                    requireManager(authority);
                await tx.remove('rules', guild, id, revision);
                await services.audit(guild, authority.userId, 'rule.removed', id, {}, tx);
            });
            return { body: { ok: true } };
        }

        if (segments.length === 6 && segments[5] === 'test' && method === 'POST') {
            requireCapability(authority, 'matching.test');
            const testRule = await store.get<Rule>('rules', guild, id);
            assert(testRule, 'rule_not_found', 404);
            const textModality = isTextModalityRule(testRule);
            if (textModality) {
                requireManager(authority);
            }
            const b = await jsonBody(req, IMAGE_BODY);
            onlyKeys(b, [
                'base64',
                'images',
                'messageUrl',
                'imageIds',
                'expected',
                'context',
                'postingContext',
                'text',
                'embeds',
                'repliedTo',
                'multimodal',
            ]);
            const multimodal = b.multimodal === undefined ? false : bool(b.multimodal);
            let parsedEmbeds: DiscordEmbed[] | undefined;
            if (b.embeds !== undefined) {
                assert(Array.isArray(b.embeds) && b.embeds.length <= MULTIMODAL_LIMITS.maxEmbeds, 'invalid_embeds');
                const sanitized = sanitizeEmbeds(b.embeds);
                if (b.embeds.length > 0) {
                    assert(sanitized.length > 0, 'invalid_embeds');
                    parsedEmbeds = sanitized;
                }
            }
            let parsedRepliedTo: RepliedToContext | undefined;
            if (b.repliedTo !== undefined) {
                const rawReply = object(b.repliedTo);
                onlyKeys(rawReply, ['messageId', 'authorId', 'content']);
                assert(typeof rawReply.content === 'string' && rawReply.content.trim().length > 0, 'invalid_reply_context');
                const sanitized = sanitizeRepliedTo(
                    {
                        messageId: rawReply.messageId ?? '100000000000000001',
                        authorId: rawReply.authorId ?? '100000000000000002',
                        content: rawReply.content,
                        guildId: guild,
                        sameGuild: true,
                    },
                    guild,
                );
                assert(sanitized, 'invalid_reply_context');
                parsedRepliedTo = sanitized;
            }
            assert(!(b.context !== undefined && b.postingContext !== undefined), 'duplicate_context_field');
            const rawContext = b.postingContext !== undefined ? b.postingContext : b.context;
            if (rawContext !== undefined) {
                assert(typeof rawContext === 'string', 'content_context_over_limit');
                if (rawContext.length > CONTENT_LIMITS.context) {
                    const currentSettings = (await store.getSettings(guild)).value;
                    assert(currentSettings.longContextEnabled === true, 'content_context_over_limit');
                }
            }
            const expected = b.expected === undefined ? undefined : bool(b.expected);
            if (textModality) {
                assert(!multimodal, 'multimodal_requires_image_rule');
                assert(rawContext === undefined, 'text_has_no_external_context');
                assert(b.base64 === undefined && b.images === undefined && b.imageIds === undefined, 'text_rule_requires_text_sample');
            }
            if (!multimodal) {
                assert(b.images === undefined, 'images_requires_multimodal');
                assert(
                    [b.base64, b.messageUrl, b.imageIds, b.text].filter(v => v !== undefined).length === 1,
                    'choose_one_sample_source',
                );
            } else {
                assert(b.text === undefined, 'text_sample_requires_text_rule');
                const sourceCount = [b.base64, b.images, b.imageIds, b.messageUrl].filter(v => v !== undefined).length;
                assert(sourceCount <= 1, 'choose_one_sample_source');
                if (sourceCount === 0) {
                    assert(
                        Boolean(parsedEmbeds?.length) && ['content', 'score', 'choice'].includes(testRule.type),
                        'choose_one_sample_source',
                    );
                }
            }

            const buildTransient = (
                posting?: string,
                fallbackEmbeds?: DiscordEmbed[],
                fallbackReply?: RepliedToContext,
            ) => {
                const effEmbeds = parsedEmbeds ?? (fallbackEmbeds?.length ? fallbackEmbeds : undefined);
                const effReply = parsedRepliedTo ?? (fallbackReply?.sameGuild === true ? fallbackReply : undefined);
                if (posting === undefined && !effEmbeds && !effReply) return undefined;
                return {
                    ...(posting !== undefined ? { postingContext: posting } : {}),
                    ...(effEmbeds ? { embeds: effEmbeds } : {}),
                    ...(effReply ? { repliedTo: effReply } : {}),
                };
            };

            if (b.text !== undefined) {
                assert(textModality, 'text_sample_requires_text_rule');
                assert(typeof b.text === 'string', 'invalid_text_sample');
                const textTransient = (parsedEmbeds || parsedRepliedTo)
                    ? { ...(parsedEmbeds ? { embeds: parsedEmbeds } : {}), ...(parsedRepliedTo ? { repliedTo: parsedRepliedTo } : {}) }
                    : undefined;
                return { body: await services.testTextRule(guild, authority.userId, id, b.text, expected, textTransient) };
            }

            const disconnected = () => res.closed || res.destroyed || (!req.complete && req.destroyed) || Boolean(req.socket?.destroyed);

            if (multimodal) {
                const deadline = Date.now() + TEST_DEADLINE_MS;
                const attachments: Array<{ attachmentId: string; image: NormalizedImage }> = [];
                let effectivePosting = rawContext as string | undefined;
                let fallbackEmbeds: DiscordEmbed[] | undefined;
                let fallbackReply: RepliedToContext | undefined;

                if (b.images !== undefined) {
                    assert(
                        Array.isArray(b.images)
                        && b.images.length > 0
                        && b.images.length <= MULTIMODAL_LIMITS.maxAttachments
                        && b.images.length <= MAX_TEST_IMAGES,
                        'invalid_test_images',
                    );
                    for (let i = 0; i < b.images.length; i++) {
                        assert(!disconnected(), 'client_disconnected', 499);
                        assert(Date.now() < deadline, 'evaluation_deadline_exceeded', 503);
                        const normalized = await normalize(decodeImage(b.images[i]));
                        attachments.push({ attachmentId: `upload_${i}`, image: normalized });
                    }
                } else if (b.imageIds !== undefined) {
                    requireCapability(authority, 'images.view');
                    assert(
                        Array.isArray(b.imageIds)
                        && b.imageIds.length > 0
                        && b.imageIds.length <= MULTIMODAL_LIMITS.maxAttachments
                        && b.imageIds.length <= MAX_TEST_IMAGES
                        && b.imageIds.every(uuid),
                        'invalid_image_ids',
                    );
                    const uniqueIds = [...new Set((b.imageIds as string[]).map(v => v.toLowerCase()))];
                    for (const imageId of uniqueIds) {
                        assert(!disconnected(), 'client_disconnected', 499);
                        assert(Date.now() < deadline, 'evaluation_deadline_exceeded', 503);
                        const image = await store.get<ReferenceImage>('images', guild, imageId);
                        assert(image, 'image_not_found', 404);
                        assert(image.hashVersion === NORMALIZATION_HASH_VERSION, 'library_image_requires_reupload');
                        attachments.push({
                            attachmentId: image.id,
                            image: {
                                bytes: await services.objects.get(guild, image.objectKey),
                                sha256: image.sha256,
                                hashVersion: image.hashVersion,
                                width: image.width,
                                height: image.height,
                            },
                        });
                    }
                } else if (b.base64 !== undefined) {
                    assert(!disconnected(), 'client_disconnected', 499);
                    assert(Date.now() < deadline, 'evaluation_deadline_exceeded', 503);
                    const normalized = await normalize(decodeImage(b.base64));
                    attachments.push({ attachmentId: 'upload_0', image: normalized });
                } else if (b.messageUrl !== undefined) {
                    assert(typeof b.messageUrl === 'string', 'invalid_message_url');
                    const link = /^https:\/\/(?:discord\.com|canary\.discord\.com|ptb\.discord\.com)\/channels\/(\d{6,22})\/(\d{6,22})\/(\d{6,22})$/.exec(b.messageUrl);
                    assert(link, 'invalid_message_url');
                    assert(link[1] === guild, 'message_wrong_guild', 403);
                    await discord.assertCanReadMessage(guild, authority.userId, link[2]!);
                    let message;
                    try {
                        message = await discord.currentMessage(link[2]!, link[3]!);
                    }
                    catch (e) {
                        if (e instanceof AppError && e.code === 'discord_http_404')
                            throw new AppError('message_not_found', 404);
                        throw e;
                    }
                    assert(
                        message.guildId === guild && message.channelId === link[2] && message.messageId === link[3],
                        'message_wrong_guild',
                        403,
                    );
                    if (effectivePosting === undefined && typeof message.content === 'string') {
                        effectivePosting = message.content;
                    }
                    fallbackEmbeds = message.embeds;
                    fallbackReply = message.repliedTo;
                    const supported = message.attachments
                        .filter(supportedAttachment)
                        .slice(0, Math.min(MAX_TEST_IMAGES, MULTIMODAL_LIMITS.maxAttachments));
                    const hasEmbedContent = Boolean((parsedEmbeds ?? fallbackEmbeds)?.length);
                    if (supported.length === 0) {
                        assert(hasEmbedContent && ['content', 'score', 'choice'].includes(testRule.type), 'message_has_no_supported_images');
                    }
                    for (const attachment of supported) {
                        assert(!disconnected(), 'client_disconnected', 499);
                        assert(Date.now() < deadline, 'evaluation_deadline_exceeded', 503);
                        const image = await downloadAttachment(attachment, message.channelId);
                        attachments.push({ attachmentId: attachment.id, image });
                    }
                }

                assert(!disconnected(), 'client_disconnected', 499);
                assert(Date.now() < deadline, 'evaluation_deadline_exceeded', 503);
                return {
                    body: await services.testMultimodalRule(
                        guild,
                        authority.userId,
                        id,
                        attachments,
                        expected,
                        buildTransient(effectivePosting, fallbackEmbeds, fallbackReply),
                        { deadline },
                    ),
                };
            }

            if (b.messageUrl !== undefined) {
                assert(typeof b.messageUrl === 'string', 'invalid_message_url');
                const link = /^https:\/\/(?:discord\.com|canary\.discord\.com|ptb\.discord\.com)\/channels\/(\d{6,22})\/(\d{6,22})\/(\d{6,22})$/.exec(b.messageUrl);
                assert(link, 'invalid_message_url');
                assert(link[1] === guild, 'message_wrong_guild', 403);
                await discord.assertCanReadMessage(guild, authority.userId, link[2]!);
                let message;
                try {
                    message = await discord.currentMessage(link[2]!, link[3]!);
                }
                catch (e) {
                    if (e instanceof AppError && e.code === 'discord_http_404')
                        throw new AppError('message_not_found', 404);
                    throw e;
                }
                assert(
                    message.guildId === guild && message.channelId === link[2] && message.messageId === link[3],
                    'message_wrong_guild',
                    403,
                );
                if (textModality) {
                    const effEmbeds = parsedEmbeds ?? (message.embeds?.length ? message.embeds : undefined);
                    const effReply = parsedRepliedTo ?? (message.repliedTo?.sameGuild === true ? message.repliedTo : undefined);
                    const textTransient = (effEmbeds || effReply)
                        ? { ...(effEmbeds ? { embeds: effEmbeds } : {}), ...(effReply ? { repliedTo: effReply } : {}) }
                        : undefined;
                    return { body: await services.testTextRule(guild, authority.userId, id, message.content, expected, textTransient) };
                }
                const attachments = message.attachments.filter(supportedAttachment).slice(0, MAX_TEST_IMAGES);
                assert(attachments.length, 'message_has_no_supported_images');
                const messagePostingContext = rawContext !== undefined
                    ? (rawContext as string)
                    : (ruleUsesPostingContext(testRule) && typeof message.content === 'string' ? message.content : undefined);
                const transient = buildTransient(undefined, message.embeds, message.repliedTo);
                const deadline = Date.now() + TEST_DEADLINE_MS;
                const results = [];
                for (const attachment of attachments) {
                    assert(!disconnected(), 'client_disconnected', 499);
                    assert(Date.now() < deadline, 'evaluation_deadline_exceeded', 503);
                    const image = await downloadAttachment(attachment, message.channelId);
                    assert(!disconnected(), 'client_disconnected', 499);
                    assert(Date.now() < deadline, 'evaluation_deadline_exceeded', 503);
                    results.push(await services.testRule(guild, authority.userId, id, image, expected, messagePostingContext, transient));
                }
                return { body: { results } };
            }
            if (b.imageIds !== undefined) {
                requireCapability(authority, 'images.view');
                assert(
                    Array.isArray(b.imageIds)
                    && b.imageIds.length > 0
                    && b.imageIds.length <= MAX_TEST_IMAGES
                    && b.imageIds.every(uuid),
                    'invalid_image_ids',
                );
                const uniqueIds = [...new Set((b.imageIds as string[]).map(v => v.toLowerCase()))];
                const images = await Promise.all(uniqueIds.map(async (imageId) => {
                    const image = await store.get<ReferenceImage>('images', guild, imageId);
                    assert(image, 'image_not_found', 404);
                    assert(image.hashVersion === NORMALIZATION_HASH_VERSION, 'library_image_requires_reupload');
                    return {
                        bytes: await services.objects.get(guild, image.objectKey),
                        sha256: image.sha256,
                        hashVersion: image.hashVersion,
                        width: image.width,
                        height: image.height,
                    };
                }));
                const transient = buildTransient(undefined);
                const deadline = Date.now() + TEST_DEADLINE_MS;
                const results = [];
                for (const image of images) {
                    assert(!disconnected(), 'client_disconnected', 499);
                    assert(Date.now() < deadline, 'evaluation_deadline_exceeded', 503);
                    results.push(await services.testRule(guild, authority.userId, id, image, expected, rawContext as string | undefined, transient));
                }
                return { body: { results } };
            }
            const normalized = await normalize(decodeImage(b.base64));
            return {
                body: await services.testRule(
                    guild,
                    authority.userId,
                    id,
                    normalized,
                    expected,
                    rawContext as string | undefined,
                    buildTransient(undefined),
                ),
            };
        }

        if (segments.length === 6 && segments[5] === 'compare-model' && method === 'POST') {
            requireCapability(authority, 'matching.test');
            const compareRule = await store.get<Rule>('rules', guild, id);
            assert(compareRule, 'rule_not_found', 404);
            const textModality = isTextModalityRule(compareRule);
            if (textModality) {
                requireManager(authority);
            }
            const b = await jsonBody(req, IMAGE_BODY);
            onlyKeys(b, [
                'targetModel',
                'base64',
                'messageUrl',
                'imageIds',
                'text',
                'context',
                'postingContext',
                'expected',
                'recordCalibration',
            ]);
            assert(typeof b.targetModel === 'string' && b.targetModel.trim().length > 0, 'invalid_target_model');
            const targetModel = b.targetModel.trim();
            assert(/^jev-\d+\.\d+\.\d+$/.test(targetModel), 'pin_versioned_jev_model');
            assert(isKnownJevModel(targetModel), 'unsupported_jev_model');
            const spec = getJevModel(targetModel);
            if (textModality) {
                assert(spec?.supportsText && TEXT_MODELS.includes(targetModel), 'unsupported_text_model');
            } else if (compareRule.type === 'content') {
                assert(spec?.supportsImages && CONTENT_MODELS.includes(targetModel), 'unsupported_content_model');
            } else {
                assert(spec?.supportsImages, 'unsupported_image_model');
            }
            if (compareRule.type === 'score') {
                assert(jevModelSupportsPrimitive(targetModel, 'score'), 'score_unsupported_by_model');
            } else if (compareRule.type === 'choice') {
                assert(jevModelSupportsPrimitive(targetModel, 'choice'), 'choice_unsupported_by_model');
            }
            if (compareRule.localize === true) {
                assert(jevModelSupportsPrimitive(targetModel, 'box'), 'box_localization_unsupported_by_model');
            }
            assert(
                [b.base64, b.messageUrl, b.imageIds, b.text].filter(v => v !== undefined).length === 1,
                'choose_one_sample_source',
            );
            assert(!(b.context !== undefined && b.postingContext !== undefined), 'duplicate_context_field');
            const rawContext = b.postingContext !== undefined ? b.postingContext : b.context;
            assert(
                rawContext === undefined || (typeof rawContext === 'string' && rawContext.length <= CONTENT_LIMITS.context),
                'content_context_over_limit',
            );
            const expected = b.expected === undefined ? undefined : bool(b.expected);
            const recordCalibration = b.recordCalibration === undefined ? false : bool(b.recordCalibration);
            if (recordCalibration) {
                assert(expected !== undefined, 'expected_label_required_for_calibration');
            }
            if (textModality) {
                assert(rawContext === undefined, 'text_has_no_external_context');
                assert(b.base64 === undefined && b.imageIds === undefined, 'text_rule_requires_text_sample');
            }

            const abortController = new AbortController();
            const disconnected = () =>
                res.closed || res.destroyed || (!req.complete && req.destroyed) || Boolean(req.socket?.destroyed);
            const onDisconnect = () => {
                if (!res.writableEnded && !abortController.signal.aborted) {
                    abortController.abort(new AppError('client_disconnected', 499));
                }
            };
            res.once('close', onDisconnect);
            req.once('aborted', onDisconnect);
            const deadline = Date.now() + TEST_DEADLINE_MS;
            const assertActive = () => {
                if (disconnected() && !abortController.signal.aborted) {
                    abortController.abort(new AppError('client_disconnected', 499));
                }
                if (abortController.signal.aborted) {
                    throw new AppError('client_disconnected', 499);
                }
                assert(Date.now() < deadline, 'evaluation_deadline_exceeded', 503);
            };
            const summarizeBatch = (results: Awaited<ReturnType<typeof services.compareRuleModel>>[]) => {
                const flippedCount = results.filter(r => r.flipped).length;
                const calibrationRecordedCount = results.filter(r => r.calibrationRecorded).length;
                const last = results[results.length - 1]!;
                return {
                    ruleId: id,
                    ruleType: compareRule.type,
                    currentModel: results[0]!.currentModel,
                    targetModel,
                    targetFingerprint: results[0]!.targetFingerprint,
                    results,
                    totalInputTokens: results.reduce((n, r) => n + r.totalInputTokens, 0),
                    flippedCount,
                    flipped: flippedCount > 0,
                    calibrationRecordedCount,
                    calibrationRecorded: calibrationRecordedCount > 0,
                    targetCalibration: last.targetCalibration,
                    executed: false as const,
                };
            };

            try {
                if (b.text !== undefined) {
                    assert(textModality, 'text_sample_requires_text_rule');
                    assert(typeof b.text === 'string', 'invalid_text_sample');
                    assertActive();
                    return {
                        body: await services.compareRuleModel(guild, authority.userId, id, {
                            targetModel,
                            sample: { kind: 'text', text: b.text },
                            expected,
                            recordCalibration,
                            deadline,
                            signal: abortController.signal,
                        }),
                    };
                }
                if (b.messageUrl !== undefined) {
                    assert(typeof b.messageUrl === 'string', 'invalid_message_url');
                    const link = /^https:\/\/(?:discord\.com|canary\.discord\.com|ptb\.discord\.com)\/channels\/(\d{6,22})\/(\d{6,22})\/(\d{6,22})$/.exec(b.messageUrl);
                    assert(link, 'invalid_message_url');
                    assert(link[1] === guild, 'message_wrong_guild', 403);
                    await discord.assertCanReadMessage(guild, authority.userId, link[2]!);
                    let message;
                    try {
                        message = await discord.currentMessage(link[2]!, link[3]!);
                    }
                    catch (e) {
                        if (e instanceof AppError && e.code === 'discord_http_404')
                            throw new AppError('message_not_found', 404);
                        throw e;
                    }
                    assert(
                        message.guildId === guild && message.channelId === link[2] && message.messageId === link[3],
                        'message_wrong_guild',
                        403,
                    );
                    if (textModality) {
                        assertActive();
                        return {
                            body: await services.compareRuleModel(guild, authority.userId, id, {
                                targetModel,
                                sample: { kind: 'text', text: message.content },
                                expected,
                                recordCalibration,
                                deadline,
                                signal: abortController.signal,
                            }),
                        };
                    }
                    const attachments = message.attachments.filter(supportedAttachment).slice(0, MAX_TEST_IMAGES);
                    assert(attachments.length, 'message_has_no_supported_images');
                    const messagePostingContext = rawContext !== undefined
                        ? (rawContext as string)
                        : (ruleUsesPostingContext(compareRule) && typeof message.content === 'string' ? message.content : undefined);
                    const results = [];
                    for (const attachment of attachments) {
                        assertActive();
                        const image = await downloadAttachment(attachment, message.channelId);
                        assertActive();
                        results.push(await services.compareRuleModel(guild, authority.userId, id, {
                            targetModel,
                            sample: { kind: 'image', image, postingContext: messagePostingContext },
                            expected,
                            recordCalibration,
                            deadline,
                            signal: abortController.signal,
                        }));
                    }
                    return { body: summarizeBatch(results) };
                }
                if (b.imageIds !== undefined) {
                    requireCapability(authority, 'images.view');
                    assert(
                        Array.isArray(b.imageIds)
                        && b.imageIds.length > 0
                        && b.imageIds.length <= MAX_TEST_IMAGES
                        && b.imageIds.every(uuid),
                        'invalid_image_ids',
                    );
                    const uniqueIds = [...new Set((b.imageIds as string[]).map(v => v.toLowerCase()))];
                    const images = await Promise.all(uniqueIds.map(async (imageId) => {
                        const image = await store.get<ReferenceImage>('images', guild, imageId);
                        assert(image, 'image_not_found', 404);
                        assert(image.hashVersion === NORMALIZATION_HASH_VERSION, 'library_image_requires_reupload');
                        return {
                            bytes: await services.objects.get(guild, image.objectKey),
                            sha256: image.sha256,
                            hashVersion: image.hashVersion,
                            width: image.width,
                            height: image.height,
                        };
                    }));
                    const results = [];
                    for (const image of images) {
                        assertActive();
                        results.push(await services.compareRuleModel(guild, authority.userId, id, {
                            targetModel,
                            sample: { kind: 'image', image, postingContext: rawContext as string | undefined },
                            expected,
                            recordCalibration,
                            deadline,
                            signal: abortController.signal,
                        }));
                    }
                    return { body: summarizeBatch(results) };
                }
                assertActive();
                const normalized = await normalize(decodeImage(b.base64));
                assertActive();
                return {
                    body: await services.compareRuleModel(guild, authority.userId, id, {
                        targetModel,
                        sample: { kind: 'image', image: normalized, postingContext: rawContext as string | undefined },
                        expected,
                        recordCalibration,
                        deadline,
                        signal: abortController.signal,
                    }),
                };
            } finally {
                res.off('close', onDisconnect);
                req.off('aborted', onDisconnect);
            }
        }

        if (segments.length === 6 && (segments[5] === 'calibration' || segments[5] === 'calibrations') && method === 'GET') {
            requireCapability(authority, 'matching.test');
            const allowedParams = new Set(['targetModel', 'model', 'view']);
            for (const key of url.searchParams.keys()) {
                assert(allowedParams.has(key) && url.searchParams.getAll(key).length === 1, 'invalid_query_parameter');
            }
            assert(!(url.searchParams.has('targetModel') && url.searchParams.has('model')), 'invalid_query_parameter');
            const modelParam = url.searchParams.get('targetModel') ?? url.searchParams.get('model');
            const view = url.searchParams.get('view');
            assert(view === null || view === 'eligibility', 'invalid_query_parameter');
            let filterModel: string | undefined;
            if (modelParam !== null) {
                const trimmed = modelParam.trim();
                assert(/^jev-\d+\.\d+\.\d+$/.test(trimmed), 'pin_versioned_jev_model');
                assert(isKnownJevModel(trimmed), 'unsupported_jev_model');
                filterModel = trimmed;
            }
            const history = await services.calibrationHistory(guild, id, filterModel);
            if (view === null)
                return { body: history.trials };
            const permitted = canManageServer(authority);
            return { body: { ...history, permitted, approvable: history.eligible && permitted } };
        }

        if (segments.length === 6 && segments[5] === 'approve' && method === 'POST') {
            requireManager(authority);
            const b = await jsonBody(req, AUTH_BODY);
            onlyKeys(b, ['note', 'fingerprint']);
            assert(b.fingerprint === undefined || (typeof b.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(b.fingerprint)), 'invalid_fingerprint');
            return { body: await services.approveRule(guild, authority.userId, id, text(b.note, 1000), b.fingerprint) };
        }
    }

    return null;
}
