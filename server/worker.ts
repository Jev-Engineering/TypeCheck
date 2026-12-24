import { textDigest } from './text.js';
import { Historical, deferred } from './historical.js';
import { createHash } from 'node:crypto';
import { randomUUID } from 'node:crypto';
import { assert, baseRecord, AppError, type Evaluation, type ImageMessage, type Match, type MemberInfo, type ModerationEvent, type ReferenceImage, type Rule, type Settings, type Action } from '../shared/domain.js';
import { MULTIMODAL_LIMITS, embedDigest, replyDigest, sanitizeEmbeds } from '../shared/multimodal.js';
import type { TransientMessageContext } from './multimodal.js';
import { Services, EvaluationFailure } from './services.js';
import { downloadAttachment, supportedAttachment } from './images.js';
import { resolvePolicy, fingerprint, type Decision } from './policy.js';
import { safeError } from './security.js';
import { safeServerError } from './error-log.js';
export function monitored(m: ImageMessage, s: Settings): boolean {
    return s.monitoring && s.channels.includes(m.channelId) && !s.excludedChannels.includes(m.channelId) && (!m.bot || m.webhook || s.processBots) && (!m.webhook || s.processWebhooks);
}
function isTextModalityRule(r: Rule): boolean {
    return r.type === 'text'
        || (r.type === 'score' && r.score?.modality === 'text')
        || (r.type === 'choice' && r.choice?.modality === 'text');
}
function isActiveTextRule(r: Rule, guild: string, settings: Settings): boolean {
    return r.guildId === guild && r.enabled && (
        r.type === 'text'
        || (r.type === 'score' && settings.scoreRulesEnabled === true && r.score?.modality === 'text')
        || (r.type === 'choice' && settings.choiceRulesEnabled === true && r.choice?.modality === 'text')
    );
}
function usesPostingContext(r: Rule, settings: Settings): boolean {
    return r.enabled && (
        (r.type === 'content' && r.content?.contextSource === 'posting_message')
        || (r.type === 'score' && settings.scoreRulesEnabled === true && r.score?.modality === 'image' && r.score.contextSource === 'posting_message')
        || (r.type === 'choice' && settings.choiceRulesEnabled === true && r.choice?.modality === 'image' && r.choice.contextSource === 'posting_message')
    );
}
function isTextModalityMatch(m: Match): boolean {
    return m.provenance === 'text' || m.score?.modality === 'text' || m.choice?.modality === 'text';
}
export class Worker {
    private stopRequested = false;
    private liveTurns = 0;
    private healthTimer: ReturnType<typeof setInterval> | undefined;
    private healthRefreshInFlight = false;
    private sleepTimer: ReturnType<typeof setTimeout> | undefined;
    private sleepResolve: (() => void) | undefined;
    constructor(
        readonly services: Services,
        private download = downloadAttachment,
        private enforcementAllowed = true,
        private onError: (context: string, error: unknown) => void = (context, error) =>
            console.error('TYPECHECK_EVENT_V1 ' + JSON.stringify({ event: 'operational_error', ...safeServerError(error), context })),
        private healthIntervalMs = 5000,
    ) { }
    async historyStep() { return new Historical(this.services,this.download,()=>!this.stopRequested).step(); }
    stop() {
        this.stopRequested = true;
        if (this.healthTimer) {
            clearInterval(this.healthTimer);
            this.healthTimer = undefined;
        }
        if (this.sleepTimer) {
            clearTimeout(this.sleepTimer);
            this.sleepTimer = undefined;
        }
        const resolve = this.sleepResolve;
        this.sleepResolve = undefined;
        resolve?.();
    }
    private wait(ms: number): Promise<void> {
        if (this.stopRequested) return Promise.resolve();
        return new Promise(resolve => {
            this.sleepResolve = resolve;
            this.sleepTimer = setTimeout(() => {
                this.sleepTimer = undefined;
                this.sleepResolve = undefined;
                resolve();
            }, ms);
        });
    }
    private async refreshHealth() {
        if (this.stopRequested || this.healthRefreshInFlight) return;
        this.healthRefreshInFlight = true;
        try {
            const id = 'gateway:' + this.services.discord.botId;
            await this.services.store.durable.change(id, { id, guild: null, kind: 'health', due: 0, data: {} }, r => {
                r.data.online = this.services.discord.online;
                r.due = Date.now() + 15000;
            });
        } catch (e) {
            this.onError('worker_health_refresh_failed', e);
        } finally {
            this.healthRefreshInFlight = false;
        }
    }
    async ingest(m: ImageMessage) {
        if (this.stopRequested) return;
        if (m.userId === this.services.discord.botId)
            return;
        const images = m.attachments.filter(supportedAttachment);
        const settings = (await this.services.store.getSettings(m.guildId)).value;
        if (!monitored(m, settings)) return;
        const rules = await this.services.store.all<Rule>('rules', m.guildId);
        const embedsActive = settings.embedModerationEnabled === true || settings.multimodalStateEnabled === true;
        const replyActive = settings.replyContextEnabled === true;
        const sanitizedEmbeds = sanitizeEmbeds(m.embeds);
        const eDigest = m.embedDigest ?? embedDigest(sanitizedEmbeds);
        const rDigest = m.replyDigest ?? (m.repliedTo?.sameGuild === true ? replyDigest(m.repliedTo) : undefined);
        const hasActiveTextRules = rules.some(r => isActiveTextRule(r, m.guildId, settings));
        const hasActiveImageRules = rules.some(r => r.guildId === m.guildId && r.enabled && !isTextModalityRule(r));
        const hasEmbedTrigger = Boolean(eDigest) && embedsActive && (
            (settings.textModerationEnabled === true && hasActiveTextRules)
            || (settings.multimodalStateEnabled === true && hasActiveImageRules)
        );
        const emptyImageCaption = images.length > 0 && typeof m.content === 'string' && !m.content.trim() && !(embedsActive && Boolean(eDigest));
        const text = settings.textModerationEnabled === true && !emptyImageCaption && hasActiveTextRules;
        const postingContext = images.length > 0 && (
            (settings.contentMessageContext === true && rules.some(r => usesPostingContext(r, settings)))
            || settings.multimodalStateEnabled === true
        );
        if (!images.length && !text && !hasEmbedTrigger) return;
        // CRITICAL ZERO-RETENTION INVARIANT: strip raw content, embeds, and repliedTo before persisting jobs;
        // store only non-reversible SHA-256 digests so edits invalidate stale jobs cleanly.
        const { content: _content, embeds: _embeds, repliedTo: _repliedTo, textDigest: _td, embedDigest: _ed, replyDigest: _rd, ...stripped } = m;
        await this.services.store.enqueue({
            ...stripped,
            ...(text || postingContext || hasEmbedTrigger ? { textDigest: textDigest(m.content) } : {}),
            ...(embedsActive && eDigest ? { embedDigest: eDigest } : {}),
            ...(replyActive && rDigest ? { replyDigest: rDigest } : {}),
            attachments: images,
        });
    }
    async run() {
        if (!this.stopRequested) {
            await this.refreshHealth();
            if (!this.stopRequested) {
                this.healthTimer = setInterval(() => { void this.refreshHealth(); }, this.healthIntervalMs);
                this.healthTimer.unref?.();
            }
        }
        try {
            while (!this.stopRequested) {
                let job;
                if (this.liveTurns >= 8) {
                    this.liveTurns = 0;
                    try { await this.historyStep(); } catch (e) { this.onError('worker_history_step_failed', e); }
                }

                try {
                    job = await this.services.store.claim();
                }
                catch {
                    await this.wait(2000);
                    continue;
                }
                if (!job) {
                    try { if (await this.historyStep()) continue; } catch (e) { this.onError('worker_history_step_failed', e); }
                    await this.wait(500);
                    continue;
                }
                this.liveTurns++;
                let error: string | null = null;
                try {
                    await this.process(job.message);
                }
                catch (e) {
                    const wait = deferred(e);
                    if (wait) {
                        try {
                            const key = 'job:' + job.id;
                            const retries = await this.services.store.durable.change(key, { id: key, guild: null, kind: 'delay', due: wait.until, data: {} }, r => {
                                if (!['rate_limit_deferred', 'jev_account_budget_exhausted', 'text_concurrency_limit'].includes(wait.code))
                                    r.data.retries = (r.data.retries ?? 0) + 1;
                                return r.data.retries ?? 0;
                            });
                            if (retries < 3) {
                                await this.services.store.defer(job.id, wait.until);
                                continue;
                            }
                        } catch (deferErr) {
                            this.onError('worker_defer_failed', deferErr);
                            await this.wait(500);
                            continue;
                        }
                    }
                    error = safeError(e);
                    await this.services.audit(job.guildId, 'system', 'job.failed', job.id, { code: error }).catch(() => { });
                }
                for (let attempt = 0; attempt < 3; attempt++) {
                    try {
                        await this.services.store.finish(job.id, error);
                        break;
                    } catch (finishErr) {
                        if (attempt === 2)
                            this.onError('worker_finish_failed', finishErr);
                        else
                            await new Promise(r => setTimeout(r, 100 * (attempt + 1)));
                    }
                }
            }
        } finally {
            if (this.healthTimer) {
                clearInterval(this.healthTimer);
                this.healthTimer = undefined;
            }
        }
    }
    async process(original: ImageMessage) {
        const { store, discord } = this.services;
        const guild = original.guildId;
        const settings = (await store.getSettings(guild)).value;
        if (!monitored(original, settings))
            return;
        // Refresh signed attachment URLs and verify that the same author/message still exists.
        const live = await discord.currentMessage(original.channelId, original.messageId);
        assert(live.guildId === guild && live.userId === original.userId, 'source_message_changed');
        const ids = new Set(original.attachments.map(a => a.id));
        const attachments = live.attachments.filter(a => ids.has(a.id) && supportedAttachment(a));
        const rules = await store.all<Rule>('rules', guild);
        const embedsActive = settings.embedModerationEnabled === true || settings.multimodalStateEnabled === true;
        const replyActive = settings.replyContextEnabled === true;
        const liveEmbedDigest = live.embedDigest ?? embedDigest(live.embeds);
        const liveReplyDigest = live.replyDigest ?? (live.repliedTo?.sameGuild === true ? replyDigest(live.repliedTo) : undefined);
        const hasActiveTextRules = rules.some(r => isActiveTextRule(r, guild, settings));
        const hasText = settings.textModerationEnabled === true && (Boolean(original.textDigest) || (embedsActive && Boolean(liveEmbedDigest))) && hasActiveTextRules;
        const hasEmbedJob = embedsActive && Boolean(original.embedDigest || liveEmbedDigest);
        const attachmentIds = (m: ImageMessage) => m.attachments.filter(supportedAttachment).map(a => a.id).sort().join(',');
        if ((hasText || settings.multimodalStateEnabled === true) && attachmentIds(original) !== attachmentIds(live)) {
            await this.ingest(live);
            return;
        }
        if (!attachments.length && !hasText && !hasEmbedJob) return;
        if ((hasText || (settings.multimodalStateEnabled === true && Boolean(original.textDigest))) && original.textDigest && original.textDigest !== textDigest(live.content)) {
            await this.services.audit(guild, 'system', 'text_job.stale', live.messageId);
            await this.ingest(live);
            return;
        }
        if (embedsActive && (original.embedDigest ?? null) !== (liveEmbedDigest ?? null)) {
            await this.services.audit(guild, 'system', 'embed_job.stale', live.messageId);
            await this.ingest(live);
            return;
        }
        if (replyActive && (original.replyDigest ?? null) !== (liveReplyDigest ?? null)) {
            await this.services.audit(guild, 'system', 'reply_job.stale', live.messageId);
            await this.ingest(live);
            return;
        }
        if (!live.webhook) {
            // Exempting @everyone also covers an author who left before this job ran.
            if (settings.exemptRoles.includes(guild)) return;
            let member: MemberInfo | null = null;
            try {
                member = await discord.memberInfo(guild, live.userId);
            } catch (e) {
                if (!(e instanceof AppError && e.code === 'not_a_guild_member')) throw e;
            }
            if (member && (member.owner || member.administrator || member.roles.some(r => settings.exemptRoles.includes(r))))
                return;
        }
        const images = await store.all<ReferenceImage>('images', guild);
        const allMatches: Match[] = [];
        const processed: string[] = [];
        const previous = await store.messageEvaluations(guild, live.messageId);
        const transientEmbeds = embedsActive && live.embeds?.length ? live.embeds : undefined;
        const transientReply = replyActive && live.repliedTo?.sameGuild === true ? live.repliedTo : undefined;
        const transientContext: TransientMessageContext | undefined =
            typeof live.content === 'string' || transientEmbeds || transientReply
                ? {
                    ...(typeof live.content === 'string' ? { postingContext: live.content } : {}),
                    ...(transientEmbeds ? { embeds: transientEmbeds } : {}),
                    ...(transientReply ? { repliedTo: transientReply } : {}),
                }
                : undefined;
        const textTransientContext = (transientEmbeds || transientReply)
            ? {
                ...(transientEmbeds ? { embeds: transientEmbeds } : {}),
                ...(transientReply ? { repliedTo: transientReply } : {}),
            }
            : undefined;
        const liveContextSha = typeof live.content === 'string' ? createHash('sha256').update(live.content).digest('hex') : null;
        const hasPostingContextImage = (settings.contentMessageContext === true || settings.multimodalStateEnabled === true)
            && rules.some(r => r.guildId === guild && usesPostingContext(r, settings));
        const imagePolicy = createHash('sha256').update(JSON.stringify({
            fps: rules.filter(r => r.enabled && !isTextModalityRule(r)).map(r => fingerprint(r, images, settings)).sort(),
            confidenceGate: settings.confidenceGate ?? null,
            boxLocalizationEnabled: settings.boxLocalizationEnabled === true,
            ...(hasPostingContextImage ? { liveContextSha } : {}),
            ...(embedsActive && liveEmbedDigest ? { embedDigest: liveEmbedDigest } : {}),
            ...(replyActive && liveReplyDigest ? { replyDigest: liveReplyDigest } : {}),
        })).digest('hex');

        const evaluateSingleAttachment = async (a: ImageMessage['attachments'][number]) => {
            const cached = previous.find(e =>
                !e.test
                && e.messageId === live.messageId
                && e.attachmentId === a.id
                && e.outcome !== 'error'
                && e.policySnapshot === imagePolicy
                && e.matches.every(m =>
                    rules.some(r => r.id === m.ruleId && (!m.policyFingerprint || m.policyFingerprint === fingerprint(r, images, settings)))
                    && (m.content?.contextSource !== 'posting_message' || m.content.contextSha256 === liveContextSha)
                )
            );
            if (cached) {
                allMatches.push(...cached.matches);
                processed.push(a.id);
                await store.markSeen(guild, live.messageId, a.id);
                return;
            }
            try {
                const image = await this.download(a, live.channelId);
                const result = await this.services.evaluate(guild, a.id, image, rules, images, settings, 'moderation', live.content, undefined, transientContext);
                const imageOutcome = result.matches.some(m =>
                    m.provenance === 'exact_hash'
                    || m.score?.eligible
                    || m.choice?.eligible
                    || m.score?.status === 'low_confidence'
                    || m.choice?.status === 'low_confidence'
                    || (m.probability !== null && m.probability >= 0.5 && m.score?.selectedLevel.action !== 'none' && m.choice?.selectedCategory.action !== 'none'),
                ) ? 'evaluated' : 'no_match';
                const usedModel = result.matches.some(m =>
                    m.provenance === 'jev'
                    || m.provenance === 'content'
                    || m.provenance === 'score'
                    || m.provenance === 'choice',
                ) ? settings.model : null;
                const evaluation: Evaluation = { ...baseRecord(guild, randomUUID()), messageId: live.messageId, channelId: live.channelId, userId: live.userId, attachmentId: a.id, policySnapshot: imagePolicy, matches: result.matches, outcome: imageOutcome, error: null, inputTokens: result.inputTokens, hashComparisons: result.hashComparisons, model: usedModel, test: false };
                await store.put('evaluations', evaluation, 0);
                allMatches.push(...result.matches);
                processed.push(a.id);
            }
            catch (e) {
                const evaluation: Evaluation = { ...baseRecord(guild, randomUUID()), messageId: live.messageId, channelId: live.channelId, userId: live.userId, attachmentId: a.id, matches: e instanceof EvaluationFailure ? e.matches : [], outcome: 'error', error: safeError(e), inputTokens: e instanceof EvaluationFailure ? e.inputTokens : 0, hashComparisons: e instanceof EvaluationFailure ? e.hashComparisons : 0, model: null, test: false };
                await store.put('evaluations', evaluation, 0);
                // An incomplete multi-image decision cannot safely resolve overlapping rules.
                throw e;
            }
            await store.markSeen(guild, live.messageId, a.id);
        };

        const useMultimodal = settings.multimodalStateEnabled === true && (attachments.length > 0 || Boolean(liveEmbedDigest));
        if (useMultimodal) {
            const mmAttachments = attachments.slice(0, MULTIMODAL_LIMITS.maxAttachments);
            const overflowAttachments = attachments.slice(MULTIMODAL_LIMITS.maxAttachments);
            const multimodalPolicy = createHash('sha256').update(JSON.stringify({
                mode: 'multimodal',
                fps: rules.filter(r => r.enabled).map(r => fingerprint(r, images, settings)).sort(),
                confidenceGate: settings.confidenceGate ?? null,
                boxLocalizationEnabled: settings.boxLocalizationEnabled === true,
                attachments: mmAttachments.map(a => a.id).sort(),
                textDigest: textDigest(live.content),
                embedDigest: liveEmbedDigest ?? null,
                replyDigest: replyActive ? (liveReplyDigest ?? null) : null,
            })).digest('hex');
            const cached = previous.find(e =>
                !e.test
                && e.messageId === live.messageId
                && e.attachmentId === 'multimodal'
                && e.outcome !== 'error'
                && e.policySnapshot === multimodalPolicy,
            );
            if (cached) {
                allMatches.push(...cached.matches);
                processed.push('multimodal');
                for (const a of mmAttachments) {
                    await store.markSeen(guild, live.messageId, a.id);
                }
            } else {
                try {
                    const downloaded = [];
                    for (const a of mmAttachments) {
                        downloaded.push({ attachmentId: a.id, image: await this.download(a, live.channelId) });
                    }
                    const result = await this.services.evaluateMultimodal(
                        guild,
                        downloaded,
                        rules,
                        images,
                        settings,
                        'moderation',
                        transientContext,
                    );
                    const outcome = result.matches.some(m =>
                        m.provenance === 'exact_hash'
                        || m.content?.eligible
                        || m.text?.eligible
                        || m.score?.eligible
                        || m.choice?.eligible
                        || m.text?.status === 'insufficient_evidence'
                        || m.content?.status === 'insufficient_evidence'
                        || m.score?.status === 'low_confidence'
                        || m.choice?.status === 'low_confidence'
                        || (m.probability !== null && m.probability >= 0.5 && m.score?.selectedLevel.action !== 'none' && m.choice?.selectedCategory.action !== 'none'),
                    ) ? 'evaluated' : 'no_match';
                    const usedModel = result.matches.some(m =>
                        m.provenance === 'jev'
                        || m.provenance === 'content'
                        || m.provenance === 'text'
                        || m.provenance === 'score'
                        || m.provenance === 'choice',
                    ) ? settings.model : null;
                    const evaluation: Evaluation = {
                        ...baseRecord(guild, randomUUID()),
                        messageId: live.messageId,
                        channelId: live.channelId,
                        userId: live.userId,
                        attachmentId: 'multimodal',
                        policySnapshot: multimodalPolicy,
                        matches: result.matches,
                        outcome,
                        error: null,
                        inputTokens: result.inputTokens,
                        hashComparisons: result.hashComparisons,
                        model: usedModel,
                        test: false,
                    };
                    await store.put('evaluations', evaluation, 0);
                    allMatches.push(...result.matches);
                    processed.push('multimodal');
                    for (const a of mmAttachments) {
                        await store.markSeen(guild, live.messageId, a.id);
                    }
                } catch (e) {
                    if (!deferred(e)) {
                        const evaluation: Evaluation = {
                            ...baseRecord(guild, randomUUID()),
                            messageId: live.messageId,
                            channelId: live.channelId,
                            userId: live.userId,
                            attachmentId: 'multimodal',
                            matches: e instanceof EvaluationFailure ? e.matches : [],
                            outcome: 'error',
                            error: safeError(e),
                            inputTokens: e instanceof EvaluationFailure ? e.inputTokens : 0,
                            hashComparisons: e instanceof EvaluationFailure ? e.hashComparisons : 0,
                            model: null,
                            test: false,
                        };
                        await store.put('evaluations', evaluation, 0);
                    }
                    throw e;
                }
            }
            for (const a of overflowAttachments) {
                await evaluateSingleAttachment(a);
            }
        } else {
            const skipEmptyImageCaption = attachments.length > 0 && typeof live.content === 'string' && !live.content.trim() && !(embedsActive && Boolean(liveEmbedDigest));
            if (hasText && !skipEmptyImageCaption) {
                const active = rules.filter(r => isActiveTextRule(r, guild, settings));
                const textPolicy = createHash('sha256').update(JSON.stringify({
                    digest: original.textDigest ?? textDigest(live.content),
                    fps: active.map(r => fingerprint(r, images, settings)).sort(),
                    confidenceGate: settings.confidenceGate ?? null,
                    ...(embedsActive && liveEmbedDigest ? { embedDigest: liveEmbedDigest } : {}),
                    ...(replyActive && liveReplyDigest ? { replyDigest: liveReplyDigest } : {}),
                })).digest('hex');
                const cachedEval = previous.find(e => !e.test && e.messageId === live.messageId && e.attachmentId === 'text' && e.outcome !== 'error' && e.policySnapshot === textPolicy);
                const legacyCached = !cachedEval && !embedsActive && !replyActive && active.every(r => r.type === 'text')
                    ? active.flatMap(r => previous.filter(e => !e.test && e.messageId === live.messageId && e.outcome !== 'error').flatMap(e => e.matches).filter(m => m.ruleId === r.id && m.text?.sampleSha256 === original.textDigest && m.policyFingerprint === fingerprint(r, images, settings)).slice(0, 1))
                    : [];
                const cachedMatches = cachedEval ? cachedEval.matches : (legacyCached.length === active.length ? legacyCached : null);
                try {
                    const result = cachedMatches
                        ? { matches: cachedMatches, inputTokens: 0 }
                        : await this.services.evaluateText(guild, live.content, rules, images, settings, 'moderation', false, undefined, textTransientContext);
                    if (result.matches.length) {
                        allMatches.push(...result.matches);
                        processed.push('text');
                        if (!cachedMatches) {
                            const textOutcome = result.matches.some(m =>
                                m.text?.status === 'insufficient_evidence'
                                || m.score?.status === 'low_confidence'
                                || m.choice?.status === 'low_confidence'
                                || (m.score !== undefined && m.probability === null && m.score.blockedReasons.length > 0)
                                || (m.choice !== undefined && m.probability === null && m.choice.blockedReasons.length > 0),
                            ) ? 'insufficient_evidence' : 'evaluated';
                            await store.put('evaluations', {
                                ...baseRecord(guild, randomUUID()),
                                messageId: live.messageId,
                                channelId: live.channelId,
                                userId: live.userId,
                                attachmentId: 'text',
                                policySnapshot: textPolicy,
                                matches: result.matches,
                                outcome: textOutcome,
                                error: null,
                                inputTokens: result.inputTokens,
                                model: settings.model,
                                test: false,
                            } as Evaluation, 0);
                        }
                    }
                } catch (e) {
                    if (!deferred(e)) {
                        const failed = e instanceof EvaluationFailure ? e.matches : [];
                        await store.put('evaluations', { ...baseRecord(guild, randomUUID()), messageId: live.messageId, channelId: live.channelId, userId: live.userId, attachmentId: 'text', matches: failed, outcome: 'error', error: safeError(e), inputTokens: e instanceof EvaluationFailure ? e.inputTokens : 0, model: settings.model, test: false } as Evaluation, 0);
                        await store.put('events', { ...baseRecord(guild, randomUUID()), messageId: live.messageId, channelId: live.channelId, userId: live.userId, ruleId: null, intended: 'review', actual: 'suppressed', reason: safeError(e), matches: failed, reviewStatus: 'open' } as ModerationEvent, 0);
                    }
                    throw e;
                }
            }
            for (const a of attachments) {
                await evaluateSingleAttachment(a);
            }
        }
        if (!processed.length)
            return;
        const decision = resolvePolicy(rules, allMatches, settings, images);
        if (!decision)
            return;
        await this.execute(live, decision, allMatches, images, settings);
    }
    private async notifyChannelWithFallback(
        guild: string,
        messageId: string,
        reviewChannelId: string | null | undefined,
        logChannel: string | null,
        summary: string,
    ): Promise<void> {
        const { store, discord } = this.services;
        const primary = reviewChannelId ?? logChannel;
        if (!primary) return;
        const claimed = await store.beginAction({ guildId: guild, messageId, slot: 'log', action: 'notify', status: 'attempting', detail: '', createdAt: new Date().toISOString() });
        if (!claimed) return;
        try {
            await discord.notify(guild, primary, summary);
            await store.finishAction(guild, messageId, 'log', 'success', '');
        }
        catch (primaryErr) {
            if (reviewChannelId && logChannel && logChannel !== reviewChannelId) {
                try {
                    await discord.notify(guild, logChannel, summary);
                    await store.finishAction(guild, messageId, 'log', 'success', '');
                    return;
                }
                catch (fallbackErr) {
                    await store.finishAction(guild, messageId, 'log', 'unknown', safeError(fallbackErr)).catch(() => { });
                    return;
                }
            }
            await store.finishAction(guild, messageId, 'log', 'unknown', safeError(primaryErr)).catch(() => { });
        }
    }
    private async deletedEarlier(guild: string, messageId: string): Promise<boolean> {
        // An unreadable ledger is not proof, so the caller revalidates.
        const page = await this.services.store.pageActions(guild, { q: messageId }).catch(() => null);
        return page?.items.some(a => a.messageId === messageId && a.slot === 'delete' && a.status === 'success') === true;
    }
    async execute(message: ImageMessage, decision: Decision, matches: Match[], snapshotImages: ReferenceImage[], snapshotSettings: Settings) {
        const { store, discord } = this.services;
        const guild = message.guildId;
        const event: ModerationEvent = { ...baseRecord(guild, randomUUID()), messageId: message.messageId, channelId: message.channelId, userId: message.userId, ruleId: decision.rule.id, intended: decision.action, actual: 'suppressed', reason: decision.reason, matches, reviewStatus: decision.action === 'review' || !decision.execute ? 'open' : null };
        if (!decision.execute || !this.enforcementAllowed) {
            if (!this.enforcementAllowed) { event.reason = 'deployment_acceptance_required'; event.reviewStatus = 'open'; }
            await store.put('events', event, 0);
            if (this.enforcementAllowed && decision.action === 'review') {
                const settings = (await store.getSettings(guild)).value;
                const summary = `TypeCheck | review | user ${message.userId} | message ${message.messageId} | rule ${decision.rule.name} | ${event.reason}`;
                await this.notifyChannelWithFallback(guild, message.messageId, decision.reviewChannelId, settings.logChannel, summary);
            }
            return;
        }
        const outcomes: string[] = [];
        let source: ImageMessage;
        try {
            source = await discord.currentMessage(message.channelId, message.messageId);
        } catch (e) {
            if (e instanceof AppError && e.code === 'discord_http_404') {
                event.reason = 'message_deleted';
                event.reviewStatus = 'open';
                await store.put('events', event, 0);
                return;
            }
            throw e;
        }
        const matchedText = isTextModalityMatch(decision.match);
        const matchedMultimodal = decision.match.attachmentId === 'multimodal';
        const multimodalActive = matchedMultimodal || snapshotSettings.multimodalStateEnabled === true;
        const attachmentIds = (m: ImageMessage) => m.attachments.filter(supportedAttachment).map(a => a.id).sort().join(',');
        if (
            source.guildId !== guild
            || source.userId !== message.userId
            || (multimodalActive && attachmentIds(source) !== attachmentIds(message))
            || (!matchedText && !matchedMultimodal && !source.attachments.some(a => a.id === decision.match.attachmentId))
        ) {
            event.reason = 'matched_attachment_removed';
            if (decision.match.provenance === 'exact_hash' || multimodalActive) event.reviewStatus = 'open';
            await store.put('events', event, 0);
            return;
        }
        const sourceEmbedDigest = source.embedDigest ?? embedDigest(source.embeds) ?? null;
        const messageEmbedDigest = message.embedDigest ?? embedDigest(message.embeds) ?? null;
        if ((snapshotSettings.embedModerationEnabled === true || snapshotSettings.multimodalStateEnabled === true) && sourceEmbedDigest !== messageEmbedDigest) {
            event.reason = 'message_embeds_changed';
            event.reviewStatus = 'open';
            await store.put('events', event, 0);
            return;
        }
        const sourceReplyDigest = source.replyDigest ?? (source.repliedTo?.sameGuild ? replyDigest(source.repliedTo) : undefined) ?? null;
        const messageReplyDigest = message.replyDigest ?? (message.repliedTo?.sameGuild ? replyDigest(message.repliedTo) : undefined) ?? null;
        if (snapshotSettings.replyContextEnabled === true && sourceReplyDigest !== messageReplyDigest) {
            event.reason = 'reply_context_changed';
            event.reviewStatus = 'open';
            await store.put('events', event, 0);
            return;
        }
        if (decision.match.content?.contextSource === 'posting_message' && (typeof source.content !== 'string' || createHash('sha256').update(source.content).digest('hex') !== decision.match.content.contextSha256)) {
            event.reason = 'posting_context_changed'; event.reviewStatus = 'open';
            await store.put('events', event, 0); return;
        }
        if (
            ((decision.rule.type === 'score' && decision.rule.score?.modality === 'image' && decision.rule.score.contextSource === 'posting_message')
                || (decision.rule.type === 'choice' && decision.rule.choice?.modality === 'image' && decision.rule.choice.contextSource === 'posting_message'))
            && textDigest(source.content) !== textDigest(message.content)
        ) {
            event.reason = 'posting_context_changed'; event.reviewStatus = 'open';
            await store.put('events', event, 0); return;
        }
        if (multimodalActive && textDigest(source.content) !== textDigest(message.content)) {
            event.reason = 'message_text_changed';
            event.reviewStatus = 'open';
            await store.put('events', event, 0);
            return;
        }
        // Text can change a mixed-message policy outcome even when an image won precedence.
        const textEvidence = matches.filter(m => m.text);
        const allTextMatches = matches.filter(isTextModalityMatch);
        const originalTextDigest = textDigest(message.content);
        if (allTextMatches.length && attachmentIds(source) !== attachmentIds(message)) { event.reason = 'message_attachments_changed'; event.reviewStatus = 'open'; await store.put('events', event, 0); return; }
        if (textEvidence.some(m => m.text!.sampleSha256 !== textDigest(source.content)) || (allTextMatches.length > 0 && textDigest(source.content) !== originalTextDigest)) {
            event.reason = 'message_text_changed'; event.reviewStatus = 'open';
            await store.put('events', event, 0); return;
        }
        const expected = fingerprint(decision.rule, snapshotImages, snapshotSettings);
        const effectiveTimeoutSeconds = decision.timeoutSeconds ?? decision.rule.timeoutSeconds;
        const actions: Action[] = [];
        if (decision.deleteMessage)
            actions.push('delete');
        if (!['delete', 'none', 'review'].includes(decision.action))
            actions.push(decision.action);
        for (const action of actions) {
            const slot = action === 'delete' ? 'delete' : 'user';
            let claimed = false;
            try {
                // Do network reads before taking the guild lock so pause/settings writes are not
                // blocked by a slow Discord preflight. Authority is refreshed for each action.
                const preflightSettings = (await store.getSettings(guild)).value;
                let member: MemberInfo | null = null;
                let memberLeft = false;
                if (!message.webhook) {
                    try {
                        member = await discord.memberInfo(guild, message.userId);
                    } catch (e) {
                        if (e instanceof AppError && e.code === 'not_a_guild_member') memberLeft = true;
                        else throw e;
                    }
                }
                if (memberLeft && ['kick', 'timeout', 'warn'].includes(action))
                    throw new AppError('member_left_guild', 403);
                await discord.preflight(message, action, preflightSettings);
                // Claim is durably committed BEFORE the Discord mutation; no external mutation in a DB transaction.
                claimed = await store.withGuild(guild, async (tx) => {
                    const settings = (await tx.getSettings(guild)).value;
                    assert(monitored(message, settings) && settings.enforcement, 'enforcement_paused', 409);
                    const rules = await tx.all<Rule>('rules', guild), images = await tx.all<ReferenceImage>('images', guild);
                    const current = resolvePolicy(rules, matches, settings, images);
                    assert(
                        current?.execute
                        && current.rule.id === decision.rule.id
                        && current.action === decision.action
                        && current.deleteMessage === decision.deleteMessage
                        && (current.timeoutSeconds ?? current.rule.timeoutSeconds) === effectiveTimeoutSeconds
                        && fingerprint(current.rule, images, settings) === expected,
                        'policy_changed',
                        409,
                    );
                    if (!message.webhook) {
                        // `member` is null for an author who left; the @everyone exemption still applies to them.
                        const exempt = [...(member?.roles ?? []), guild].some(r => settings.exemptRoles.includes(r));
                        assert(!member?.owner && !member?.administrator && !exempt, 'protected_or_exempt_member', 403);
                    }
                    return tx.beginAction({ guildId: guild, messageId: message.messageId, slot, action, status: 'attempting', detail: '', createdAt: new Date().toISOString() });
                });
                if (!claimed) {
                    outcomes.push(`${action}:duplicate_suppressed`);
                    continue;
                }
                // A pause that committed after the claim still prevents this dispatch where observable.
                const latest = (await store.getSettings(guild)).value;
                if (!latest.enforcement || !monitored(message, latest)) {
                    await store.finishAction(guild, message.messageId, slot, 'suppressed', 'enforcement_paused');
                    outcomes.push(`${action}:paused`);
                    continue;
                }
                // Text of a deleted message can no longer change. A suppressed duplicate proves nothing by
                // itself: the earlier attempt may have failed, been paused or have an unknown outcome.
                const textMayChange = allTextMatches.length > 0
                    && !outcomes.includes('delete:success')
                    && !(outcomes.includes('delete:duplicate_suppressed') && await this.deletedEarlier(guild, message.messageId));
                if(textMayChange) {
                    const fresh=await discord.currentMessage(message.channelId,message.messageId);
                    assert(
                        fresh.guildId===guild
                        && fresh.userId===message.userId
                        && attachmentIds(fresh)===attachmentIds(message)
                        && textEvidence.every(m=>m.text!.sampleSha256===textDigest(fresh.content))
                        && textDigest(fresh.content) === originalTextDigest,
                        'message_text_changed',
                        409,
                    );
                }
                assert(!this.stopRequested, 'worker_stopped', 503);
                const { content: _c, embeds: _e, repliedTo: _r, ...strippedPerformMessage } = message;
                await discord.perform(strippedPerformMessage, action, effectiveTimeoutSeconds, decision.rule.reason);
                await store.finishAction(guild, message.messageId, slot, 'success', '');
                outcomes.push(`${action}:success`);
            }
            catch (e) {
                const code = safeError(e);
                const unknown = claimed && (code === 'discord_network_unknown_outcome' || code === 'internal_error' || /^discord_http_5/.test(code));
                if (claimed)
                    await store.finishAction(guild, message.messageId, slot, unknown ? 'unknown' : 'failed', code).catch(() => { });
                outcomes.push(`${action}:${unknown ? 'unknown' : 'suppressed'}:${code}`);
            }
        }
        event.actual = outcomes.join(';');
        event.reason = 'execution_recorded';
        event.reviewStatus = outcomes.some(o => o.includes(':unknown') || o.endsWith(':member_left_guild')) ? 'open' : null;
        if (decision.match.provenance === 'exact_hash' && outcomes.some(o => o.includes(':suppressed') || o.endsWith(':paused'))) {
            event.reviewStatus = 'open';
            event.reason = `exact_hash:${outcomes.join(';')}`;
        }
        await store.put('events', event, 0);
        const settings = (await store.getSettings(guild)).value;
        const summary = `TypeCheck | user ${message.userId} | message ${message.messageId} | rule ${decision.rule.name} | ${event.actual}`;
        await this.notifyChannelWithFallback(guild, message.messageId, decision.reviewChannelId, settings.logChannel, summary);
        if (settings.dmNotify && !message.webhook && outcomes.some(o => o.endsWith(':success'))) {
            const claimed = await store.beginAction({ guildId: guild, messageId: message.messageId, slot: 'dm', action: 'notify', status: 'attempting', detail: '', createdAt: new Date().toISOString() });
            if (claimed) {
                try {
                    await discord.dm(message.userId, `${decision.rule.reason}\n${event.actual}`);
                    await store.finishAction(guild, message.messageId, 'dm', 'success', '');
                }
                catch (e) {
                    await store.finishAction(guild, message.messageId, 'dm', 'unknown', safeError(e)).catch(() => { });
                }
            }
        }
    }
}
