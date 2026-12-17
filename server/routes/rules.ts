import { randomUUID } from 'node:crypto';
import { CONTENT_LIMITS, CONTENT_MODELS, CONTENT_PRESETS, parseContent } from '../../shared/content.js';
import {
    AppError,
    assert,
    baseRecord,
    bool,
    number,
    onlyKeys,
    parseRule,
    requireCapability,
    text,
    uuid,
    type Authority,
    type Calibration,
    type ReferenceImage,
    type Rule,
    type RuleInput,
} from '../../shared/domain.js';
import { getJevModel, isKnownJevModel } from '../../shared/jev-models.js';
import { TEXT_STARTERS } from '../../shared/text-starters.js';
import { TEXT_LIMITS, TEXT_MODELS } from '../../shared/text.js';
import {
    NORMALIZATION_HASH_VERSION,
    downloadAttachment,
    normalize,
    supportedAttachment,
} from '../images.js';
import { fingerprint } from '../policy.js';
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

    if (route === 'rules' && method === 'GET') {
        requireCapability(authority, 'rules.view');
        const rules = await store.all<Rule>('rules', guild);
        const images = await store.all<ReferenceImage>('images', guild);
        const settings = (await store.getSettings(guild)).value;
        return {
            body: rules.map(r => ({
                ...r,
                approvalCurrent: r.approval?.fingerprint === fingerprint(r, images, settings),
            })),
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
        return store.withGuild(guild, async (tx) => {
            const old = creating ? null : await tx.get<Rule>('rules', guild, id);
            assert(creating || old, 'rule_not_found', 404);
            if (old?.type === 'text')
                requireManager(authority);
            const next = parseRule(b.rule, old?.threshold);
            next.referenceId = next.referenceId?.toLowerCase() ?? null;
            next.groupId = next.groupId?.toLowerCase() ?? null;
            if (['content', 'text'].includes(next.type) && (creating || old?.type !== next.type))
                next.automatic = false;
            if (next.type === 'text' || old?.type === 'text')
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
                const totalQuestions = [...active, next]
                    .reduce((n, r) => n + 5 + parseContent(r.content).supporting.length, 0);
                assert(totalQuestions <= CONTENT_LIMITS.questions, 'content_question_limit');
            }
            if (next.referenceId)
                assert(await tx.get('images', guild, next.referenceId), 'image_not_found', 404);
            if (next.groupId)
                assert(await tx.get('groups', guild, next.groupId), 'group_not_found', 404);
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
                if (old.type === 'text')
                    requireManager(authority);
                await tx.remove('rules', guild, id, revision);
                await services.audit(guild, authority.userId, 'rule.removed', id, {}, tx);
            });
            return { body: { ok: true } };
        }

        if (segments.length === 6 && segments[5] === 'test' && method === 'POST') {
            requireCapability(authority, 'matching.test');
            const b = await jsonBody(req, IMAGE_BODY);
            onlyKeys(b, ['base64', 'messageUrl', 'imageIds', 'expected', 'context', 'text']);
            assert(
                [b.base64, b.messageUrl, b.imageIds, b.text].filter(v => v !== undefined).length === 1,
                'choose_one_sample_source',
            );
            assert(
                b.context === undefined || (typeof b.context === 'string' && b.context.length <= 2000),
                'content_context_over_limit',
            );
            const expected = b.expected === undefined ? undefined : bool(b.expected);
            const testRule = await store.get<Rule>('rules', guild, id);
            assert(testRule, 'rule_not_found', 404);
            if (testRule.type === 'text') {
                assert(b.context === undefined, 'text_has_no_external_context');
                assert(b.base64 === undefined && b.imageIds === undefined, 'text_rule_requires_text_sample');
            }
            if (b.text !== undefined) {
                assert(testRule.type === 'text', 'text_sample_requires_text_rule');
                assert(typeof b.text === 'string', 'invalid_text_sample');
                return { body: await services.testTextRule(guild, authority.userId, id, b.text, expected) };
            }
            const disconnected = () => res.closed || res.destroyed || (!req.complete && req.destroyed) || Boolean(req.socket?.destroyed);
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
                if (testRule.type === 'text') {
                    return { body: await services.testTextRule(guild, authority.userId, id, message.content, expected) };
                }
                const attachments = message.attachments.filter(supportedAttachment).slice(0, MAX_TEST_IMAGES);
                assert(attachments.length, 'message_has_no_supported_images');
                const deadline = Date.now() + TEST_DEADLINE_MS;
                const results = [];
                for (const attachment of attachments) {
                    assert(!disconnected(), 'client_disconnected', 499);
                    assert(Date.now() < deadline, 'evaluation_deadline_exceeded', 503);
                    const image = await downloadAttachment(attachment, message.channelId);
                    assert(!disconnected(), 'client_disconnected', 499);
                    assert(Date.now() < deadline, 'evaluation_deadline_exceeded', 503);
                    results.push(await services.testRule(guild, authority.userId, id, image, expected, b.context as string | undefined));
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
                const deadline = Date.now() + TEST_DEADLINE_MS;
                const results = [];
                for (const image of images) {
                    assert(!disconnected(), 'client_disconnected', 499);
                    assert(Date.now() < deadline, 'evaluation_deadline_exceeded', 503);
                    results.push(await services.testRule(guild, authority.userId, id, image, expected, b.context as string | undefined));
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
                    b.context as string | undefined,
                ),
            };
        }

        if (segments.length === 6 && segments[5] === 'compare-model' && method === 'POST') {
            requireCapability(authority, 'matching.test');
            const compareRule = await store.get<Rule>('rules', guild, id);
            assert(compareRule, 'rule_not_found', 404);
            if (compareRule.type === 'text') {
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
            if (compareRule.type === 'text') {
                assert(spec?.supportsText && TEXT_MODELS.includes(targetModel), 'unsupported_text_model');
            } else if (compareRule.type === 'content') {
                assert(spec?.supportsImages && CONTENT_MODELS.includes(targetModel), 'unsupported_content_model');
            } else {
                assert(spec?.supportsImages, 'unsupported_image_model');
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
            if (compareRule.type === 'text') {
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
                    assert(compareRule.type === 'text', 'text_sample_requires_text_rule');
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
                    if (compareRule.type === 'text') {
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
                    const results = [];
                    for (const attachment of attachments) {
                        assertActive();
                        const image = await downloadAttachment(attachment, message.channelId);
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
            const allowedParams = new Set(['targetModel', 'model']);
            for (const key of url.searchParams.keys()) {
                assert(allowedParams.has(key) && url.searchParams.getAll(key).length === 1, 'invalid_query_parameter');
            }
            assert(!(url.searchParams.has('targetModel') && url.searchParams.has('model')), 'invalid_query_parameter');
            const modelParam = url.searchParams.get('targetModel') ?? url.searchParams.get('model');
            let filterModel: string | null = null;
            if (modelParam !== null) {
                const trimmed = modelParam.trim();
                assert(/^jev-\d+\.\d+\.\d+$/.test(trimmed), 'pin_versioned_jev_model');
                assert(isKnownJevModel(trimmed), 'unsupported_jev_model');
                filterModel = trimmed;
            }
            return {
                body: (await store.all<Calibration>('calibrations', guild))
                    .filter(t => t.ruleId === id && (filterModel === null || t.model === filterModel)),
            };
        }

        if (segments.length === 6 && segments[5] === 'approve' && method === 'POST') {
            requireManager(authority);
            const b = await jsonBody(req, AUTH_BODY);
            onlyKeys(b, ['note']);
            return { body: await services.approveRule(guild, authority.userId, id, text(b.note, 1000)) };
        }
    }

    return null;
}
