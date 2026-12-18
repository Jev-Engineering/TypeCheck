import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { analyticsQuery, type AnalysisKind, type Attempt, type Completion, type Purpose } from '../shared/analytics.js';
import { canonicalJson } from '../shared/canonical.js';
import { CONTENT_LIMITS, CONTENT_MODELS, CONTENT_VERSION, parseContent, type ContentDefinition, type ContentEvidence } from '../shared/content.js';
import {
    AppError,
    assert,
    baseRecord,
    effectiveAuthority,
    effectiveThreshold,
    isSevere,
    type Action,
    type Audit,
    type Authority,
    type Calibration,
    type Credential,
    type Evaluation,
    type Match,
    type ReferenceImage,
    type RoleGrant,
    type Rule,
    type Settings,
} from '../shared/domain.js';
import {
    getJevModel,
    isKnownJevModel,
    jevModelSupportsPrimitive,
    openRouterModelId,
    resolveJevEndpoint,
    type JevGateway,
    type JevRegion,
} from '../shared/jev-models.js';
import {
    CHOICE_LIMITS,
    CHOICE_VERSION,
    SCORE_LIMITS,
    SCORE_VERSION,
    choiceCriteria,
    effectiveConfidenceGate,
    parseChoice,
    parseScore,
    scoreCriteria,
    validateBoxResult,
    type BoxResult,
    type ChoiceDefinition,
    type ChoiceEvidence,
    type ScoreDefinition,
    type ScoreEvidence,
} from '../shared/primitives.js';
import { TEXT_LIMITS, TEXT_MODELS, TEXT_VERSION, parseText, textBoundary, type TextDefinition, type TextEvidence } from '../shared/text.js';
import {
    MULTIMODAL_LIMITS,
    embedDigest,
    sanitizeEmbeds,
    sanitizeRepliedTo,
    type DiscordEmbed,
    type RepliedToContext,
} from '../shared/multimodal.js';
import {
    CONTENT_BASE_QUESTIONS_PER_RULE,
    chunkContentBatch,
    contentEligibility,
    makeBatchedContentRequest,
    makeContentRequest,
    parseBatchedContentResult,
    parseContentResult,
    partitionContentByContext,
    type BatchedContentItem,
    type ContentResult,
} from './content.js';
import type { DiscordAdapter } from './discord.js';
import { NORMALIZATION_HASH_VERSION, ObjectStore, normalize, type NormalizedImage } from './images.js';
import {
    JevClient,
    chunkReferenceBatch,
    isJevCredentialError,
    jevThrottleScope,
    type BatchedReferenceItem,
    type CompareOptions,
    type JevResult,
} from './jev.js';
import {
    chunkMultimodalBatch,
    makeMultimodalBatchRequest,
    parseMultimodalBatchResult,
    type MultimodalAttachment,
    type MultimodalBatchItem,
    type ResolvedExemplar,
    type TransientMessageContext,
} from './multimodal.js';
import { PROMPT_VERSION, fingerprint, referencesFor, resolvePolicy } from './policy.js';
import {
    choiceEligibility,
    chunkChoiceImageBatch,
    chunkChoiceTextBatch,
    chunkScoreImageBatch,
    chunkScoreTextBatch,
    makeBatchedChoiceImageRequest,
    makeBatchedChoiceTextRequest,
    makeBatchedScoreImageRequest,
    makeBatchedScoreTextRequest,
    makeChoiceImageRequest,
    makeChoiceTextRequest,
    makeScoreImageRequest,
    makeScoreTextRequest,
    parseBatchedChoiceResult,
    parseBatchedScoreResult,
    parseChoiceResult,
    parseScoreResult,
    partitionChoiceByContext,
    partitionScoreByContext,
    scoreEligibility,
    scoreMatchProbability,
    selectScoreLevel,
    type BatchedChoiceItem,
    type BatchedScoreItem,
    type ChoiceResult,
    type ScoreResult,
} from './primitives.js';
import { Vault, safeError } from './security.js';
import type { Store } from './store.js';
import {
    TEXT_QUESTIONS_PER_RULE,
    chunkTextBatch,
    makeBatchedTextRequest,
    makeTextRequest,
    parseBatchedTextResult,
    parseTextResult,
    textDigest,
    textEligibility,
    textInputBoundary,
    type BatchedTextItem,
    type TextResult,
} from './text.js';
import { Deferred, type Throttle } from './throttle.js';
export class EvaluationFailure extends AppError {
    constructor(readonly cause: unknown, readonly matches: Match[], readonly inputTokens: number, readonly hashComparisons: number) {
        super(safeError(cause), 503);
    }
}
export interface HistoricalCallContext { scanId: string; cache: string; beforeAttempt: () => Promise<void> }
export const historicalCall = new AsyncLocalStorage<HistoricalCallContext>();
export interface EvaluationControl {
    deadline?: number;
    signal?: AbortSignal;
}
export interface CalibrationReadiness {
    model: string;
    fingerprint: string;
    positives: number;
    negatives: number;
    requiredPositives: number;
    requiredNegatives: number;
    truePositives: number;
    falsePositives: number;
    conflictingLabels: boolean;
    exactHashFalsePositive: boolean;
    ready: boolean;
}
export interface ModelComparisonSide {
    model: string;
    fingerprint: string;
    probability: number | null;
    predicted: boolean;
    status: string;
    ruleThreshold: number;
    actionFloor: number;
    effectiveThreshold: number | null;
    thresholdApplies: boolean;
    meetsThreshold: boolean | null;
    inputTokens: number;
    hashComparisons: number;
    exactHash: boolean;
    policyOutcome: {
        action: Action;
        reason: string;
        wouldExecute: boolean;
        timeoutSeconds?: number;
        reviewChannelId?: string | null;
    };
    matches: Match[];
    verification: unknown;
    blockedReasons: string[];
}
export interface ModelComparisonResult {
    ruleId: string;
    ruleType: Rule['type'];
    currentModel: string;
    targetModel: string;
    current: ModelComparisonSide;
    target: ModelComparisonSide;
    flipped: boolean;
    probabilityDelta: number | null;
    totalInputTokens: number;
    targetFingerprint: string;
    calibrationRecorded: boolean;
    calibrationNote: string | null;
    targetCalibration: CalibrationReadiness;
    sampleSha256: string;
    expected: boolean | null;
    executed: false;
}
export interface CompareRuleModelOptions {
    targetModel: string;
    sample: { kind: 'image'; image: NormalizedImage; postingContext?: string } | { kind: 'text'; text: unknown };
    expected?: boolean;
    recordCalibration?: boolean;
    deadline?: number;
    signal?: AbortSignal;
}
interface ResolvedGuildRouting {
    jevRegion: JevRegion;
    jevGateway: JevGateway;
    endpoint: string;
    openRouterModel?: string;
    compression: 'zstd' | 'none';
}
function resolveGuildJevRouting(settings: Settings, model: string): ResolvedGuildRouting {
    const jevRegion: JevRegion = settings.jevRegion ?? 'global';
    const jevGateway: JevGateway = settings.jevGateway ?? 'typesafe';
    let endpoint: string;
    try {
        endpoint = resolveJevEndpoint(jevRegion, jevGateway);
    } catch (e) {
        throw new AppError(e instanceof Error ? e.message : 'jev_invalid_endpoint', 400);
    }
    const openRouterModel = jevGateway === 'openrouter' ? openRouterModelId(model) : undefined;
    if (jevGateway === 'openrouter') {
        assert(openRouterModel !== null, 'openrouter_model_unsupported', 400);
    }
    return {
        jevRegion,
        jevGateway,
        endpoint,
        ...(openRouterModel ? { openRouterModel } : {}),
        compression: settings.jevZstd === false ? 'none' : 'zstd',
    };
}
function isTextModalityRule(rule: Pick<Rule, 'type' | 'score' | 'choice'>): boolean {
    return rule.type === 'text'
        || (rule.type === 'score' && rule.score?.modality === 'text')
        || (rule.type === 'choice' && rule.choice?.modality === 'text');
}

function isSevereRule(rule: Pick<Rule, 'action' | 'score' | 'choice'>): boolean {
    return isSevere(rule.action)
        || (rule.score?.levels.some(l => isSevere(l.action)) ?? false)
        || (rule.choice?.categories.some(c => isSevere(c.action)) ?? false);
}

function effectiveLocalize(rule: Pick<Rule, 'type' | 'mode' | 'localize'>, settings: Settings): boolean {
    return Boolean(
        rule.localize === true
        && settings.boxLocalizationEnabled === true
        && jevModelSupportsPrimitive(settings.model, 'box')
        && (rule.type === 'content' || ((rule.type === 'individual' || rule.type === 'group' || rule.type === 'any_match') && rule.mode === 'partial')),
    );
}

function sanitizeBoxLabel(raw: string | undefined, fallback: string): string {
    const clean = (raw ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (clean.length > 0) return clean;
    return fallback.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
}

function toValidatedBoxes(
    box: { top: number; bottom: number; left: number; right: number; confidence: number } | undefined,
    label: string,
): BoxResult[] | undefined {
    if (!box) return undefined;
    return [validateBoxResult({ ...box, ...(label ? { label } : {}) })];
}

function historicalReferenceCacheKey(
    guild: string,
    historical: HistoricalCallContext,
    mode: Rule['mode'],
    model: string,
    verification: boolean,
    referenceSha256: string,
    localize = false,
): string {
    const parts: unknown[] = [guild, historical.cache, 'reference', PROMPT_VERSION, mode, model, verification, referenceSha256];
    if (localize) parts.push('box');
    return 'call:' + createHash('sha256')
        .update(canonicalJson(parts))
        .digest('hex');
}

function historicalContentCacheKey(
    guild: string,
    historical: HistoricalCallContext,
    model: string,
    verification: boolean,
    definition: ContentDefinition,
    context: string | undefined,
    localize = false,
): string {
    const parts: unknown[] = [
        guild,
        historical.cache,
        'content',
        CONTENT_VERSION,
        model,
        verification,
        definition,
        context === undefined ? null : createHash('sha256').update(context).digest('hex'),
    ];
    if (localize) parts.push('box');
    return 'call:' + createHash('sha256')
        .update(canonicalJson(parts))
        .digest('hex');
}

function historicalTextCacheKey(
    guild: string,
    historical: HistoricalCallContext,
    model: string,
    verification: boolean,
    definition: TextDefinition,
    submitted: string,
): string {
    return 'call:' + createHash('sha256')
        .update(canonicalJson([guild, historical.cache, 'text', TEXT_VERSION, model, verification, definition, textDigest(submitted)]))
        .digest('hex');
}

function historicalScoreCacheKey(
    guild: string,
    historical: HistoricalCallContext,
    model: string,
    verification: boolean,
    definition: ScoreDefinition,
    sampleKey: string | null,
): string {
    return 'call:' + createHash('sha256')
        .update(canonicalJson([guild, historical.cache, 'score', SCORE_VERSION, model, verification, definition, sampleKey]))
        .digest('hex');
}

function historicalChoiceCacheKey(
    guild: string,
    historical: HistoricalCallContext,
    model: string,
    verification: boolean,
    definition: ChoiceDefinition,
    sampleKey: string | null,
): string {
    return 'call:' + createHash('sha256')
        .update(canonicalJson([guild, historical.cache, 'choice', CHOICE_VERSION, model, verification, definition, sampleKey]))
        .digest('hex');
}

function checkEvaluationControl(deadline: number, signal?: AbortSignal): void {
    if (signal?.aborted) {
        if (signal.reason instanceof AppError) throw signal.reason;
        throw new AppError('client_disconnected', 499);
    }
    assert(Date.now() < deadline, 'evaluation_deadline_exceeded', 503);
}
function abortableWait(ms: number, signal?: AbortSignal): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    if (signal?.aborted) {
        return Promise.reject(signal.reason instanceof AppError ? signal.reason : new AppError('client_disconnected', 499));
    }
    return new Promise<void>((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal?.reason instanceof AppError ? signal.reason : new AppError('client_disconnected', 499));
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        timer.unref?.();
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}
export function summarizeCalibrationReadiness(
    rule: Rule,
    images: ReferenceImage[],
    settings: Settings,
    calibrations: readonly Calibration[],
): CalibrationReadiness {
    const fp = fingerprint(rule, images, settings);
    const severe = isSevereRule(rule);
    const requiredPositives = rule.type === 'any_image' ? 0 : (severe ? 5 : 1);
    const requiredNegatives = rule.type === 'any_image' ? 0 : (severe ? 20 : 1);
    if (rule.type === 'any_image') {
        return {
            model: settings.model,
            fingerprint: fp,
            positives: 0,
            negatives: 0,
            requiredPositives,
            requiredNegatives,
            truePositives: 0,
            falsePositives: 0,
            conflictingLabels: false,
            exactHashFalsePositive: false,
            ready: settings.anyImageEnabled,
        };
    }
    const currentTrials = calibrations.filter(t => t.ruleId === rule.id && t.fingerprint === fp);
    const exactHashFalsePositive = currentTrials.some(t => t.provenance === 'exact_hash' && !t.expected && t.predicted);
    const trials = currentTrials.filter(
        t => t.model === settings.model
            && t.provenance !== 'exact_hash'
            && t.content?.status !== 'insufficient_evidence'
            && t.text?.status !== 'insufficient_evidence'
            && t.score?.status !== 'low_confidence'
            && t.choice?.status !== 'low_confidence'
            && !(t.score !== undefined && t.probability === null)
            && !(t.choice !== undefined && t.probability === null)
            && (rule.type === 'text'
                ? t.text?.modality === 'text'
                : rule.type === 'score'
                    ? (t.score?.modality === rule.score?.modality && !t.text && !t.content && !t.choice)
                    : rule.type === 'choice'
                        ? (t.choice?.modality === rule.choice?.modality && !t.text && !t.content && !t.score)
                        : (!t.text && !t.score && !t.choice)),
    );
    const bySample = new Map<string, Calibration>();
    let conflictingLabels = false;
    for (const t of trials) {
        const sampleKey = t.text
            ? `text:${t.sampleSha256}`
            : t.score
                ? `score:${t.score.modality}:${t.sampleSha256}`
                : t.choice
                    ? `choice:${t.choice.modality}:${t.sampleSha256}`
                    : t.content
                        ? `${t.sampleSha256}:${t.content.contextSha256 ?? 'image_only'}`
                        : t.sampleSha256;
        const old = bySample.get(sampleKey);
        if (old && old.expected !== t.expected) {
            conflictingLabels = true;
        } else if (!old) {
            bySample.set(sampleKey, t);
        }
    }
    const anyFalsePositive = trials.some(t => !t.expected && t.predicted);
    const positiveSamples = new Set<string>();
    const negativeSamples = new Set<string>();
    const detectedSamples = new Set<string>();
    let falsePositives = 0;
    for (const t of bySample.values()) {
        if (t.expected) {
            positiveSamples.add(t.sampleSha256);
            if (t.predicted) detectedSamples.add(t.sampleSha256);
        } else {
            negativeSamples.add(t.sampleSha256);
            if (t.predicted) falsePositives++;
        }
    }
    if (anyFalsePositive && falsePositives === 0) {
        falsePositives = trials.filter(t => !t.expected && t.predicted).length;
    }
    const hasRefs = rule.type === 'text' || rule.type === 'content' || rule.type === 'score' || rule.type === 'choice' || referencesFor(rule, images).length > 0;
    const textConfigured = rule.type !== 'text' || parseText(rule.text).configured;
    const positives = positiveSamples.size;
    const negatives = negativeSamples.size;
    const truePositives = detectedSamples.size;
    const ready = hasRefs
        && textConfigured
        && rule.mode !== 'semantic'
        && !exactHashFalsePositive
        && !conflictingLabels
        && !anyFalsePositive
        && positives >= requiredPositives
        && negatives >= requiredNegatives
        && falsePositives === 0
        && truePositives > 0;
    return {
        model: settings.model,
        fingerprint: fp,
        positives,
        negatives,
        requiredPositives,
        requiredNegatives,
        truePositives,
        falsePositives,
        conflictingLabels,
        exactHashFalsePositive,
        ready,
    };
}
export class Services {
    constructor(readonly store: Store, readonly objects: ObjectStore, readonly vault: Vault, readonly jev: JevClient, readonly discord: DiscordAdapter) { }
    async audit(guild: string, actor: string, event: string, target: string, detail: Record<string, unknown> = {}, store: Store = this.store) {
        const record: Audit = { ...baseRecord(guild, randomUUID()), actor, event, target, detail };
        await store.put('audit', record, 0);
    }
    async authority(guild: string, user: string): Promise<Authority> { return effectiveAuthority(await this.discord.memberInfo(guild, user), await this.store.all<RoleGrant>('grants', guild)); }
    async credential(guild: string, store: Store = this.store): Promise<Credential | null> { return (await store.all<Credential>('credentials', guild))[0] ?? null; }
    async credentialStatus(guild: string) { const c = await this.credential(guild); return { configured: !!c, status: c?.status ?? 'missing', validatedAt: c?.validatedAt ?? null, lastError: c?.lastError ?? null, revision: c?.revision ?? 0 }; }
    private textModerationInFlight = 0;
    private textTestInFlight = 0;
    private async getHistoricalCache<T>(guild: string, cacheId: string): Promise<T | null> {
        const cached = await this.store.durable.get(cacheId);
        if (cached && cached.guild === guild) return cached.data as T;
        return null;
    }
    private async putHistoricalCache(guild: string, cacheId: string, data: unknown): Promise<void> {
        await this.store.durable.change(cacheId, { id: cacheId, guild, kind: 'call', due: 0, data }, () => { });
    }
    private resolveTransientContext(
        guild: string,
        settings: Settings,
        purpose: Purpose,
        raw?: TransientMessageContext,
        includeEmbedsOverride = false,
    ): { postingContext?: string; embeds?: DiscordEmbed[]; repliedTo?: RepliedToContext } {
        const isTest = purpose === 'rule_test' || purpose === 'model_migration_test';
        const allowEmbeds = settings.embedModerationEnabled === true || includeEmbedsOverride || isTest;
        const allowReply = settings.replyContextEnabled === true || isTest;
        const embeds = allowEmbeds && raw?.embeds?.length ? sanitizeEmbeds(raw.embeds) : [];
        const repliedTo = allowReply && raw?.repliedTo
            ? (sanitizeRepliedTo(raw.repliedTo, guild) ?? undefined)
            : undefined;
        return {
            ...(raw?.postingContext !== undefined ? { postingContext: raw.postingContext } : {}),
            ...(embeds.length > 0 ? { embeds } : {}),
            ...(repliedTo !== undefined ? { repliedTo } : {}),
        };
    }
    private async loadRuleExemplars(
        guild: string,
        rule: Rule,
        images: ReferenceImage[],
        settings: Settings,
        cache: Map<string, { bytes: Buffer; sha256: string }>,
    ): Promise<ResolvedExemplar[]> {
        if (settings.exemplarsEnabled !== true || !Array.isArray(rule.exemplars) || rule.exemplars.length === 0) {
            return [];
        }
        const resolved: ResolvedExemplar[] = [];
        for (const ex of rule.exemplars) {
            const idLower = ex.imageId.toLowerCase();
            const img = images.find(i => i.guildId === guild && i.id.toLowerCase() === idLower);
            assert(img && img.guildId === guild, 'exemplar_image_not_found', 404);
            let loaded = cache.get(img.objectKey);
            if (!loaded) {
                let bytes: Buffer;
                try {
                    bytes = await this.objects.get(guild, img.objectKey);
                } catch {
                    throw new AppError('exemplar_image_not_found', 404);
                }
                loaded = { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
                cache.set(img.objectKey, loaded);
            }
            resolved.push({
                imageId: img.id,
                label: ex.label,
                ...(ex.note !== undefined ? { note: ex.note } : {}),
                bytes: loaded.bytes,
                sha256: loaded.sha256,
            });
        }
        return resolved;
    }
    private async executeJevCall<T>(
        guild: string,
        model: string,
        mode: Rule['mode'],
        verification: boolean,
        purpose: Purpose,
        correlationId: string,
        meta: {
            ruleIds?: string[];
            analysisKind?: AnalysisKind;
            batchSize?: number;
            questionCount?: number;
            keyOverride?: string;
            longContextEnabled?: boolean;
            signal?: AbortSignal;
        },
        run: (options: CompareOptions, routing: ResolvedGuildRouting) => Promise<T>,
    ): Promise<T> {
        if (meta.signal?.aborted) {
            throw meta.signal.reason instanceof AppError ? meta.signal.reason : new AppError('client_disconnected', 499);
        }
        const historical = historicalCall.getStore();
        const c = meta.keyOverride ? null : await this.credential(guild);
        const key = meta.keyOverride ?? (c ? this.vault.decrypt(guild, c.encrypted) : null);
        assert(key, 'jev_credential_missing', 503);
        assert(!(c?.status === 'error' && c.lastError === 'jev_authentication_failed'), 'jev_authentication_failed', 503);
        const activeSettings = (await this.store.getSettings(guild)).value;
        const routing = resolveGuildJevRouting(activeSettings, model);
        const longContextEnabled = meta.longContextEnabled ?? (activeSettings.longContextEnabled === true);
        try {
            const persist = async (work: () => Promise<void>) => {
                // Retry only the same idempotent database write, never the provider request.
                for (let i = 0; i < 3; i++) try { await work(); return; } catch (e) {
                    if (e instanceof AppError && e.code === 'daily_jev_call_budget_exhausted') throw e;
                    if (i === 2) throw new AppError('usage_accounting_unavailable', 503);
                }
            };
            const dedupRuleIds = meta.ruleIds ? [...new Set(meta.ruleIds)] : undefined;
            const options: CompareOptions = {
                key,
                model,
                mode,
                verification,
                longContextEnabled,
                endpoint: routing.endpoint,
                gateway: routing.jevGateway,
                ...(routing.openRouterModel !== undefined ? { openRouterModel: routing.openRouterModel } : {}),
                compression: routing.compression,
                onAttempt: async (info?: { id: string; retry: number; startedAt: string }) => {
                    assert(info, 'usage_attempt_missing', 503);
                    await historical?.beforeAttempt();
                    const a: Attempt = {
                        ...info,
                        ...(dedupRuleIds && dedupRuleIds.length > 0 ? { ruleIds: dedupRuleIds } : {}),
                        ...(meta.analysisKind !== undefined ? { analysisKind: meta.analysisKind } : {}),
                        ...(meta.batchSize !== undefined ? { batchSize: meta.batchSize } : {}),
                        ...(meta.questionCount !== undefined ? { questionCount: meta.questionCount } : {}),
                        endpoint: routing.endpoint,
                        jevRegion: routing.jevRegion,
                        jevGateway: routing.jevGateway,
                        guildId: guild,
                        correlationId: historical?.scanId ?? correlationId,
                        model,
                        purpose,
                        mode,
                        verification,
                        completedAt: null,
                        outcome: 'reserved',
                        error: null,
                        inputTokens: null,
                        rate: null,
                        costMicros: null,
                    };
                    await persist(async () => { const settings = (await this.store.getSettings(guild)).value; await this.store.analytics.reserve(a, settings.dailyCallLimit); });
                },
                onDispatch: (id: string) => persist(() => this.store.analytics.dispatch(guild, id)),
                onComplete: (id: string, completion: Completion) => persist(() => this.store.analytics.finalize(guild, id, completion)),
            };
            const result = await run(options, routing);
            if (c?.status === 'error')
                await this.store.put('credentials', { ...c, status: 'valid', lastError: null, revision: c.revision + 1, updatedAt: new Date().toISOString() }, c.revision).catch(() => { });
            return result;
        }
        catch (e) {
            if (isJevCredentialError(e) && c && c.status !== 'error') {
                const code = safeError(e);
                const marked = await this.store.put('credentials', { ...c, status: 'error', lastError: code, revision: c.revision + 1, updatedAt: new Date().toISOString() }, c.revision).then(() => true, () => false);
                if (marked) {
                    await this.audit(guild, 'system', 'jev.unhealthy', 'credential', { code, endpoint: routing.endpoint, jevRegion: routing.jevRegion, jevGateway: routing.jevGateway }).catch(() => { });
                    const settings = await this.store.getSettings(guild).then(s => s.value, () => null);
                    if (settings?.logChannel)
                        await this.discord.notify(guild, settings.logChannel, `TypeCheck: moderation evaluations are unhealthy (${code}). No punishment is performed for failed evaluations.`).catch(() => { });
                }
            }
            throw e;
        }
    }
    async call(guild: string, submitted: Buffer, reference: Buffer, mode: Rule['mode'], model: string, verification = false, keyOverride?: string, purpose: Purpose = 'moderation', correlationId = randomUUID(), content?: { definition: ContentDefinition | TextDefinition; context?: string; ruleId: string; text?: string }, signal?: AbortSignal): Promise<JevResult | ContentResult | TextResult> {
        if (signal?.aborted) {
            throw signal.reason instanceof AppError ? signal.reason : new AppError('client_disconnected', 499);
        }
        const historical = historicalCall.getStore();
        const cacheId = historical
            ? content
                ? content.text !== undefined
                    ? historicalTextCacheKey(guild, historical, model, verification, content.definition as TextDefinition, content.text)
                    : historicalContentCacheKey(guild, historical, model, verification, content.definition as ContentDefinition, content.context)
                : historicalReferenceCacheKey(guild, historical, mode, model, verification, createHash('sha256').update(reference).digest('hex'))
            : null;
        if (cacheId) {
            const cached = await this.getHistoricalCache<JevResult | ContentResult | TextResult>(guild, cacheId);
            if (cached) return cached;
        }
        const analysisKind: AnalysisKind = content ? (content.text === undefined ? 'content' : 'text') : 'reference';
        const questionCount = content
            ? (content.text !== undefined ? TEXT_QUESTIONS_PER_RULE : CONTENT_BASE_QUESTIONS_PER_RULE + (content.definition as ContentDefinition).supporting.length)
            : 1;
        const result = await this.executeJevCall<JevResult | ContentResult | TextResult>(
            guild,
            model,
            mode,
            verification,
            purpose,
            correlationId,
            {
                ...(content ? { ruleIds: [content.ruleId] } : {}),
                analysisKind,
                batchSize: 1,
                questionCount,
                keyOverride,
                signal,
            },
            (options) => content
                ? content.text !== undefined
                    ? this.jev.analyzeText(content.text, content.definition as TextDefinition, options)
                    : this.jev.analyze(submitted, content.definition as ContentDefinition, content.context, options)
                : this.jev.compare(submitted, reference, options),
        );
        if (cacheId) await this.putHistoricalCache(guild, cacheId, result);
        return result;
    }
    async setCredential(guild: string, actor: string, key: string) {
        assert(key.length >= 8 && key.length <= 4096 && !/[\r\n]/.test(key), 'invalid_api_key');
        const before = await this.credential(guild);
        const settings = (await this.store.getSettings(guild)).value;
        const routing = resolveGuildJevRouting(settings, settings.model);
        const sample = await normalize(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4//8/AAX+Av5Y8msOAAAAAElFTkSuQmCC', 'base64'));
        const clearable = this.jev.throttle as (Throttle & { clear?: (key: string) => Promise<void> }) | undefined;
        await clearable?.clear?.(jevThrottleScope(key, routing.endpoint));
        await this.call(guild, sample.bytes, sample.bytes, 'exact', settings.model, false, key, 'credential_validation');
        await this.store.withGuild(guild, async (tx) => {
            const current = await this.credential(guild, tx);
            assert((current?.revision ?? 0) === (before?.revision ?? 0), 'credential_changed_retry', 409);
            const currentSettings = (await tx.getSettings(guild)).value;
            assert(currentSettings.model === settings.model, 'model_changed_retry', 409);
            assert(
                (currentSettings.jevRegion ?? 'global') === routing.jevRegion
                && (currentSettings.jevGateway ?? 'typesafe') === routing.jevGateway,
                'endpoint_changed_retry',
                409,
            );
            const now = new Date().toISOString();
            const record: Credential = { ...(current ?? baseRecord(guild, randomUUID())), revision: (current?.revision ?? 0) + 1, updatedAt: now, encrypted: this.vault.encrypt(guild, key), status: 'valid', validatedAt: now, lastError: null };
            await tx.put('credentials', record, current?.revision ?? 0);
            await this.audit(guild, actor, current ? 'credential.rotated' : 'credential.created', record.id, { endpoint: routing.endpoint, jevRegion: routing.jevRegion, jevGateway: routing.jevGateway }, tx);
        });
        return this.credentialStatus(guild);
    }
    async testCredential(guild: string) { const c = await this.credential(guild); assert(c, 'jev_credential_missing', 404); const key = this.vault.decrypt(guild, c.encrypted); await this.setCredential(guild, 'system-connection-check', key); return this.credentialStatus(guild); }
    async evaluate(
        guild: string,
        attachmentId: string,
        image: NormalizedImage,
        rules: Rule[],
        images: ReferenceImage[],
        settings: Settings,
        purpose: Purpose = 'moderation',
        postingContext?: string,
        control?: EvaluationControl,
        transientContext?: TransientMessageContext,
    ): Promise<{
        matches: Match[];
        inputTokens: number;
        hashComparisons: number;
    }> {
        const correlationId = randomUUID();
        const matches: Match[] = [];
        const orderedMatches: Array<{ ruleOrder: number; refOrder: number; match: Match }> = [];
        const recordMatch = (ruleOrder: number, refOrder: number, match: Match) => {
            orderedMatches.push({ ruleOrder, refOrder, match });
            matches.push(match);
        };
        let inputTokens = 0, hashComparisons = 0;
        const deadline = control?.deadline ?? Date.now() + 120000;
        const signal = control?.signal;
        const historical = historicalCall.getStore();
        const resolvedTransient = this.resolveTransientContext(guild, settings, purpose, transientContext, settings.multimodalStateEnabled === true);
        const effectivePostingContext = postingContext ?? resolvedTransient.postingContext;
        const effectiveEmbeds = resolvedTransient.embeds;
        const effectiveRepliedTo = resolvedTransient.repliedTo;
        const hasExtraContext = Boolean(effectiveEmbeds?.length || effectiveRepliedTo);
        const longContextEnabled = settings.longContextEnabled === true;
        const exemplarCache = new Map<string, { bytes: Buffer; sha256: string }>();
        try {
            checkEvaluationControl(deadline, signal);
            const isTestPurpose = purpose === 'rule_test' || purpose === 'model_migration_test';
            const allowScore = settings.scoreRulesEnabled === true || isTestPurpose;
            const allowChoice = settings.choiceRulesEnabled === true || isTestPurpose;

            const contentRules = rules.filter(r => r.guildId === guild && r.enabled && r.type === 'content');
            assert(contentRules.length <= CONTENT_LIMITS.rules, 'content_active_rule_limit', 503);
            assert(
                contentRules.reduce(
                    (n, r) => n + CONTENT_BASE_QUESTIONS_PER_RULE + parseContent(r.content).supporting.length + (effectiveLocalize(r, settings) ? 1 : 0),
                    0,
                ) <= CONTENT_LIMITS.questions,
                'content_question_limit',
                503,
            );
            const scoreImageRules = rules.filter(r => r.guildId === guild && r.enabled && r.type === 'score' && r.score?.modality === 'image' && allowScore);
            assert(scoreImageRules.length <= SCORE_LIMITS.maxRules, 'score_active_rule_limit', 503);
            const choiceImageRules = rules.filter(r => r.guildId === guild && r.enabled && r.type === 'choice' && r.choice?.modality === 'image' && allowChoice);
            assert(choiceImageRules.length <= CHOICE_LIMITS.maxRules, 'choice_active_rule_limit', 503);

            interface ContentPlan {
                rule: Rule;
                ruleOrder: number;
                definition: ContentDefinition;
                floor: number;
                policyFingerprint: string;
                localize: boolean;
                confidenceGate: number | null;
                exemplars: ResolvedExemplar[];
            }
            interface ScoreImagePlan {
                rule: Rule;
                ruleOrder: number;
                definition: ScoreDefinition;
                policyFingerprint: string;
                confidenceGate: number | null;
                exemplars: ResolvedExemplar[];
            }
            interface ChoiceImagePlan {
                rule: Rule;
                ruleOrder: number;
                definition: ChoiceDefinition;
                policyFingerprint: string;
                confidenceGate: number | null;
                exemplars: ResolvedExemplar[];
            }
            interface RefDep {
                rule: Rule;
                ref: ReferenceImage;
                floor: number;
                policyFingerprint: string;
                ruleOrder: number;
                refOrder: number;
                localize: boolean;
            }
            interface RefPair {
                key: string;
                ref: ReferenceImage;
                mode: Rule['mode'];
                localize: boolean;
                exemplars: ResolvedExemplar[];
                deps: RefDep[];
            }

            const contentPlans: ContentPlan[] = [];
            const scorePlans: ScoreImagePlan[] = [];
            const choicePlans: ChoiceImagePlan[] = [];
            const refPairs = new Map<string, RefPair>();

            // Phase 1: zero-cost any_image + exact_hash across all active rules first.
            for (let ruleOrder = 0; ruleOrder < rules.length; ruleOrder++) {
                const rule = rules[ruleOrder]!;
                if (rule.guildId !== guild || !rule.enabled || isTextModalityRule(rule)) continue;
                checkEvaluationControl(deadline, signal);
                if (rule.mode === 'semantic' && !settings.semanticEnabled) continue;
                if (rule.type === 'any_image') {
                    if (settings.anyImageEnabled) {
                        recordMatch(ruleOrder, 0, { provenance: 'any_image', ruleId: rule.id, referenceId: null, probability: 1, verified: true, model: settings.model, attachmentId });
                    }
                    continue;
                }
                if (rule.type === 'content') {
                    const exemplars = await this.loadRuleExemplars(guild, rule, images, settings, exemplarCache);
                    contentPlans.push({
                        rule,
                        ruleOrder,
                        definition: parseContent(rule.content),
                        floor: effectiveThreshold(rule, settings),
                        policyFingerprint: fingerprint(rule, images, settings),
                        localize: effectiveLocalize(rule, settings),
                        confidenceGate: effectiveConfidenceGate(rule, settings),
                        exemplars,
                    });
                    continue;
                }
                if (rule.type === 'score') {
                    if (!allowScore) continue;
                    const exemplars = await this.loadRuleExemplars(guild, rule, images, settings, exemplarCache);
                    scorePlans.push({
                        rule,
                        ruleOrder,
                        definition: parseScore(rule.score),
                        policyFingerprint: fingerprint(rule, images, settings),
                        confidenceGate: effectiveConfidenceGate(rule, settings),
                        exemplars,
                    });
                    continue;
                }
                if (rule.type === 'choice') {
                    if (!allowChoice) continue;
                    const exemplars = await this.loadRuleExemplars(guild, rule, images, settings, exemplarCache);
                    choicePlans.push({
                        rule,
                        ruleOrder,
                        definition: parseChoice(rule.choice),
                        policyFingerprint: fingerprint(rule, images, settings),
                        confidenceGate: effectiveConfidenceGate(rule, settings),
                        exemplars,
                    });
                    continue;
                }
                const refs = referencesFor(rule, images);
                assert(refs.length <= 250, 'reference_comparison_limit');
                const exemplars = await this.loadRuleExemplars(guild, rule, images, settings, exemplarCache);
                const exKey = exemplars.length > 0
                    ? ':ex:' + createHash('sha256').update(canonicalJson(exemplars.map(e => [e.imageId, e.sha256, e.label, e.note ?? null]))).digest('hex').slice(0, 16)
                    : '';
                const policyFingerprint = fingerprint(rule, images, settings);
                const floor = effectiveThreshold(rule, settings);
                const localize = effectiveLocalize(rule, settings);
                for (let refOrder = 0; refOrder < refs.length; refOrder++) {
                    checkEvaluationControl(deadline, signal);
                    const ref = refs[refOrder]!;
                    if (image.hashVersion === NORMALIZATION_HASH_VERSION && image.hashVersion === ref.hashVersion && /^[a-f0-9]{64}$/.test(image.sha256) && image.sha256 === ref.sha256) {
                        recordMatch(ruleOrder, refOrder, { referenceRevision: ref.revision, policyFingerprint, provenance: 'exact_hash', ruleId: rule.id, referenceId: ref.id, hashVersion: image.hashVersion, probability: null, model: null, verified: false, attachmentId });
                        hashComparisons++;
                        continue;
                    }
                    const pairKey = `${ref.id}:${rule.mode}${exKey}`;
                    let pair = refPairs.get(pairKey);
                    if (!pair) {
                        pair = { key: pairKey, ref, mode: rule.mode, localize, exemplars, deps: [] };
                        refPairs.set(pairKey, pair);
                    } else if (localize) {
                        pair.localize = true;
                    }
                    pair.deps.push({ rule, ref, floor, policyFingerprint, ruleOrder, refOrder, localize });
                }
            }

            // Phase 2: batched image-content rules, strictly partitioned by contextSource.
            if (contentPlans.length > 0) {
                const planById = new Map<string, ContentPlan>(contentPlans.map(p => [p.rule.id, p]));
                const { imageOnly, postingMessage } = partitionContentByContext(
                    contentPlans.map(p => ({
                        id: p.rule.id,
                        definition: p.definition,
                        ...(p.localize ? { localize: true } : {}),
                        ...(p.exemplars.length > 0 ? { exemplars: p.exemplars } : {}),
                    })),
                );
                if (postingMessage.length > 0) {
                    assert(settings.contentMessageContext === true || settings.multimodalStateEnabled === true, 'content_message_context_disabled', 503);
                    assert(
                        typeof effectivePostingContext === 'string' && (longContextEnabled || effectivePostingContext.length <= CONTENT_LIMITS.context),
                        'content_context_unavailable_or_over_limit',
                        503,
                    );
                }

                const runContentPartition = async (items: BatchedContentItem[], groupContext: string | undefined) => {
                    if (items.length === 0) return;
                    const longContextCaption = longContextEnabled && typeof groupContext === 'string' && groupContext.length > CONTENT_LIMITS.context;
                    const pass1Results = new Map<string, ContentResult>();
                    const pass1Misses: BatchedContentItem[] = [];
                    for (const item of items) {
                        checkEvaluationControl(deadline, signal);
                        const useHistCache = historical && !hasExtraContext && !longContextCaption && !(item.exemplars?.length);
                        const cached = useHistCache
                            ? await this.getHistoricalCache<ContentResult>(guild, historicalContentCacheKey(guild, historical, settings.model, false, item.definition, groupContext, item.localize === true))
                            : null;
                        if (cached) pass1Results.set(item.id, cached);
                        else pass1Misses.push(item);
                    }
                    if (pass1Misses.length > 0) {
                        for (const chunk of chunkContentBatch(pass1Misses)) {
                            checkEvaluationControl(deadline, signal);
                            if (chunk.length === 1) {
                                const item = chunk[0]!;
                                const questionCount = CONTENT_BASE_QUESTIONS_PER_RULE + item.definition.supporting.length + (item.localize === true ? 1 : 0);
                                const useCustom = hasExtraContext || longContextCaption || Boolean(item.exemplars?.length);
                                const r = await this.executeJevCall(
                                    guild,
                                    settings.model,
                                    'exact',
                                    false,
                                    purpose,
                                    correlationId,
                                    { ruleIds: [item.id], analysisKind: 'content', batchSize: 1, questionCount, longContextEnabled, signal },
                                    options => {
                                        if (useCustom) {
                                            const built = makeContentRequest(
                                                image.bytes,
                                                settings.model,
                                                item.definition,
                                                groupContext,
                                                false,
                                                item.localize === true,
                                                {
                                                    ...(effectiveEmbeds ? { embeds: effectiveEmbeds } : {}),
                                                    ...(effectiveRepliedTo ? { repliedTo: effectiveRepliedTo } : {}),
                                                    ...(item.exemplars?.length ? { exemplars: item.exemplars } : {}),
                                                    ...(longContextEnabled ? { longContextEnabled: true } : {}),
                                                },
                                            );
                                            return this.jev.executeBatch(built.body, options, data => parseContentResult(data, settings.model, built.request.questions));
                                        }
                                        return this.jev.analyze(image.bytes, item.definition, groupContext, { ...options, ...(item.localize === true ? { localize: true } : {}) });
                                    },
                                );
                                inputTokens += r.inputTokens;
                                if (historical && !useCustom) {
                                    await this.putHistoricalCache(guild, historicalContentCacheKey(guild, historical, settings.model, false, item.definition, groupContext, item.localize === true), r);
                                }
                                pass1Results.set(item.id, r);
                            } else {
                                const questionCount = chunk.reduce((n, i) => n + CONTENT_BASE_QUESTIONS_PER_RULE + i.definition.supporting.length + (i.localize === true ? 1 : 0), 0);
                                const useCustom = hasExtraContext || longContextCaption || chunk.some(i => Boolean(i.exemplars?.length));
                                const batched = await this.executeJevCall(
                                    guild,
                                    settings.model,
                                    'exact',
                                    false,
                                    purpose,
                                    correlationId,
                                    { ruleIds: chunk.map(i => i.id), analysisKind: 'content', batchSize: chunk.length, questionCount, longContextEnabled, signal },
                                    options => {
                                        if (useCustom) {
                                            const built = makeBatchedContentRequest(
                                                image.bytes,
                                                settings.model,
                                                chunk,
                                                groupContext,
                                                false,
                                                false,
                                                {
                                                    ...(effectiveEmbeds ? { embeds: effectiveEmbeds } : {}),
                                                    ...(effectiveRepliedTo ? { repliedTo: effectiveRepliedTo } : {}),
                                                    ...(longContextEnabled ? { longContextEnabled: true } : {}),
                                                },
                                            );
                                            return this.jev.executeBatch(built.body, options, data => parseBatchedContentResult(data, settings.model, built.request.questions, chunk, built.keyMap));
                                        }
                                        return this.jev.analyzeBatch(image.bytes, chunk, groupContext, options);
                                    },
                                );
                                inputTokens += batched.inputTokens;
                                for (const item of chunk) {
                                    const r = batched.results[item.id]!;
                                    if (historical && !useCustom) {
                                        await this.putHistoricalCache(guild, historicalContentCacheKey(guild, historical, settings.model, false, item.definition, groupContext, item.localize === true), r);
                                    }
                                    pass1Results.set(item.id, r);
                                }
                            }
                            checkEvaluationControl(deadline, signal);
                        }
                    }

                    const contextSha256 = groupContext === undefined ? null : createHash('sha256').update(groupContext).digest('hex');
                    const needsVerification: Array<{ item: BatchedContentItem; plan: ContentPlan; evidence: ContentEvidence; match: Match }> = [];
                    for (const item of items) {
                        const plan = planById.get(item.id)!;
                        const { rule, definition: d, floor, policyFingerprint, ruleOrder } = plan;
                        const first = pass1Results.get(item.id)!;
                        const gate = contentEligibility(first, d, floor, 0.5, plan.confidenceGate);
                        const boxes = plan.localize && first.box
                            ? toValidatedBoxes(first.box, sanitizeBoxLabel(rule.name, d.preset))
                            : undefined;
                        const evidence: ContentEvidence = {
                            decision: {
                                ruleRevision: rule.revision,
                                ruleThreshold: rule.threshold,
                                actionFloor: settings.thresholds[rule.action],
                                effectiveThreshold: floor,
                                action: rule.action,
                                priority: rule.priority,
                                automatic: rule.automatic,
                                secondVerification: rule.secondVerification || isSevere(rule.action),
                                deleteMessage: rule.deleteMessage,
                                timeoutSeconds: rule.timeoutSeconds,
                                approvalFingerprint: rule.approval?.fingerprint ?? null,
                                globalEnforcement: settings.enforcement,
                                highImpactEnabled: settings.highImpactEnabled,
                                contextEnabled: settings.contentMessageContext === true || settings.multimodalStateEnabled === true,
                                uncertain: settings.uncertain,
                            },
                            definition: d,
                            promptVersion: CONTENT_VERSION,
                            correlationId,
                            contextSource: d.contextSource,
                            contextSha256,
                            sampleSha256: image.sha256,
                            normalizationVersion: image.hashVersion ?? 'unknown',
                            readability: first.readability,
                            ...(first.readabilityConfidence !== undefined ? { readabilityConfidence: first.readabilityConfidence } : {}),
                            ...(first.readabilityProbabilities !== undefined ? { readabilityProbabilities: first.readabilityProbabilities } : {}),
                            context: first.context,
                            ...(first.contextConfidence !== undefined ? { contextConfidence: first.contextConfidence } : {}),
                            ...(first.contextProbabilities !== undefined ? { contextProbabilities: first.contextProbabilities } : {}),
                            ...(boxes ? { boxes } : {}),
                            promotionProbability: first.promotionProbability,
                            depictedProbability: first.depictedProbability,
                            signals: first.signals,
                            ...gate,
                        };
                        const match: Match = {
                            provenance: 'content',
                            ruleId: rule.id,
                            referenceId: null,
                            probability: first.probability,
                            verified: false,
                            model: first.model,
                            attachmentId,
                            policyFingerprint,
                            content: evidence,
                            ...(boxes ? { boxes } : {}),
                        };
                        recordMatch(ruleOrder, 0, match);
                        if (gate.eligible && (rule.secondVerification || isSevere(rule.action))) {
                            needsVerification.push({
                                item: { id: item.id, definition: item.definition, ...(item.exemplars?.length ? { exemplars: item.exemplars } : {}) },
                                plan,
                                evidence,
                                match,
                            });
                        }
                    }

                    if (needsVerification.length > 0) {
                        const pass2Results = new Map<string, ContentResult>();
                        const pass2Misses: typeof needsVerification = [];
                        for (const entry of needsVerification) {
                            checkEvaluationControl(deadline, signal);
                            const useHistCache = historical && !hasExtraContext && !longContextCaption && !(entry.item.exemplars?.length);
                            const cached = useHistCache
                                ? await this.getHistoricalCache<ContentResult>(guild, historicalContentCacheKey(guild, historical, settings.model, true, entry.item.definition, groupContext, false))
                                : null;
                            if (cached) pass2Results.set(entry.item.id, cached);
                            else pass2Misses.push(entry);
                        }
                        if (pass2Misses.length > 0) {
                            const remaining = new Set(pass2Misses.map(e => e.item.id));
                            for (const chunk of chunkContentBatch(pass2Misses.map(e => e.item))) {
                                checkEvaluationControl(deadline, signal);
                                try {
                                    if (chunk.length === 1) {
                                        const item = chunk[0]!;
                                        const questionCount = CONTENT_BASE_QUESTIONS_PER_RULE + item.definition.supporting.length;
                                        const useCustom = hasExtraContext || longContextCaption || Boolean(item.exemplars?.length);
                                        const r = await this.executeJevCall(
                                            guild,
                                            settings.model,
                                            'exact',
                                            true,
                                            purpose,
                                            correlationId,
                                            { ruleIds: [item.id], analysisKind: 'content', batchSize: 1, questionCount, longContextEnabled, signal },
                                            options => {
                                                if (useCustom) {
                                                    const built = makeContentRequest(
                                                        image.bytes,
                                                        settings.model,
                                                        item.definition,
                                                        groupContext,
                                                        true,
                                                        false,
                                                        {
                                                            ...(effectiveEmbeds ? { embeds: effectiveEmbeds } : {}),
                                                            ...(effectiveRepliedTo ? { repliedTo: effectiveRepliedTo } : {}),
                                                            ...(item.exemplars?.length ? { exemplars: item.exemplars } : {}),
                                                            ...(longContextEnabled ? { longContextEnabled: true } : {}),
                                                        },
                                                    );
                                                    return this.jev.executeBatch(built.body, options, data => parseContentResult(data, settings.model, built.request.questions));
                                                }
                                                return this.jev.analyze(image.bytes, item.definition, groupContext, options);
                                            },
                                        );
                                        inputTokens += r.inputTokens;
                                        if (historical && !useCustom) {
                                            await this.putHistoricalCache(guild, historicalContentCacheKey(guild, historical, settings.model, true, item.definition, groupContext, false), r);
                                        }
                                        pass2Results.set(item.id, r);
                                        remaining.delete(item.id);
                                    } else {
                                        const questionCount = chunk.reduce((n, i) => n + CONTENT_BASE_QUESTIONS_PER_RULE + i.definition.supporting.length, 0);
                                        const useCustom = hasExtraContext || longContextCaption || chunk.some(i => Boolean(i.exemplars?.length));
                                        const batched = await this.executeJevCall(
                                            guild,
                                            settings.model,
                                            'exact',
                                            true,
                                            purpose,
                                            correlationId,
                                            { ruleIds: chunk.map(i => i.id), analysisKind: 'content', batchSize: chunk.length, questionCount, longContextEnabled, signal },
                                            options => {
                                                if (useCustom) {
                                                    const built = makeBatchedContentRequest(
                                                        image.bytes,
                                                        settings.model,
                                                        chunk,
                                                        groupContext,
                                                        true,
                                                        false,
                                                        {
                                                            ...(effectiveEmbeds ? { embeds: effectiveEmbeds } : {}),
                                                            ...(effectiveRepliedTo ? { repliedTo: effectiveRepliedTo } : {}),
                                                            ...(longContextEnabled ? { longContextEnabled: true } : {}),
                                                        },
                                                    );
                                                    return this.jev.executeBatch(built.body, options, data => parseBatchedContentResult(data, settings.model, built.request.questions, chunk, built.keyMap));
                                                }
                                                return this.jev.analyzeBatch(image.bytes, chunk, groupContext, options);
                                            },
                                        );
                                        inputTokens += batched.inputTokens;
                                        for (const item of chunk) {
                                            const r = batched.results[item.id]!;
                                            if (historical && !useCustom) {
                                                await this.putHistoricalCache(guild, historicalContentCacheKey(guild, historical, settings.model, true, item.definition, groupContext, false), r);
                                            }
                                            pass2Results.set(item.id, r);
                                            remaining.delete(item.id);
                                        }
                                    }
                                } catch (error) {
                                    for (const entry of pass2Misses) {
                                        if (remaining.has(entry.item.id)) {
                                            entry.evidence.eligible = false;
                                            entry.evidence.status = 'insufficient_evidence';
                                            entry.evidence.blockedReasons.push('verification_failed');
                                        }
                                    }
                                    throw error;
                                }
                                checkEvaluationControl(deadline, signal);
                            }
                        }
                        for (const entry of needsVerification) {
                            const second = pass2Results.get(entry.item.id)!;
                            const secondGate = contentEligibility(second, entry.item.definition, entry.plan.floor, 0.5, entry.plan.confidenceGate);
                            entry.evidence.verification = {
                                probability: second.probability,
                                eligible: secondGate.eligible,
                                readability: second.readability,
                                context: second.context,
                                promotionProbability: second.promotionProbability,
                                depictedProbability: second.depictedProbability,
                                signals: second.signals,
                                blockedReasons: secondGate.blockedReasons,
                            };
                            entry.match.verified = secondGate.eligible;
                            if (!entry.match.verified) {
                                entry.evidence.eligible = false;
                                entry.evidence.status = 'insufficient_evidence';
                                entry.evidence.blockedReasons.push('verification_conflict');
                            }
                        }
                    }
                };

                await runContentPartition(imageOnly, undefined);
                await runContentPartition(postingMessage, effectivePostingContext);
            }

            // Phase 2b: batched image-modality score rules, strictly partitioned by contextSource.
            if (scorePlans.length > 0) {
                const planById = new Map<string, ScoreImagePlan>(scorePlans.map(p => [p.rule.id, p]));
                const { imageOnly, postingMessage } = partitionScoreByContext(
                    scorePlans.map(p => ({ id: p.rule.id, definition: p.definition, ...(p.exemplars.length > 0 ? { exemplars: p.exemplars } : {}) })),
                );
                if (postingMessage.length > 0) {
                    assert(settings.contentMessageContext === true || settings.multimodalStateEnabled === true, 'content_message_context_disabled', 503);
                    assert(
                        typeof effectivePostingContext === 'string' && (longContextEnabled || effectivePostingContext.length <= CONTENT_LIMITS.context),
                        'content_context_unavailable_or_over_limit',
                        503,
                    );
                }

                const runScoreImagePartition = async (items: BatchedScoreItem[], groupContext: string | undefined) => {
                    if (items.length === 0) return;
                    const contextSha256 = groupContext === undefined ? null : createHash('sha256').update(groupContext).digest('hex');
                    const runScoreChunks = async (batchItems: BatchedScoreItem[], verification: boolean): Promise<Map<string, ScoreResult>> => {
                        const results = new Map<string, ScoreResult>();
                        const misses: BatchedScoreItem[] = [];
                        for (const item of batchItems) {
                            checkEvaluationControl(deadline, signal);
                            const useHistCache = historical && !hasExtraContext && !(item.exemplars?.length);
                            const cached = useHistCache
                                ? await this.getHistoricalCache<ScoreResult>(guild, historicalScoreCacheKey(guild, historical, settings.model, verification, item.definition, contextSha256))
                                : null;
                            if (cached) results.set(item.id, cached);
                            else misses.push(item);
                        }
                        if (misses.length > 0) {
                            for (const chunk of chunkScoreImageBatch(misses)) {
                                checkEvaluationControl(deadline, signal);
                                if (chunk.length === 1) {
                                    const item = chunk[0]!;
                                    const built = makeScoreImageRequest(
                                        image.bytes,
                                        settings.model,
                                        item.definition,
                                        groupContext,
                                        verification,
                                        (hasExtraContext || item.exemplars?.length || longContextEnabled)
                                            ? {
                                                ...(effectiveEmbeds ? { embeds: effectiveEmbeds } : {}),
                                                ...(effectiveRepliedTo ? { repliedTo: effectiveRepliedTo } : {}),
                                                ...(item.exemplars?.length ? { exemplars: item.exemplars } : {}),
                                                ...(longContextEnabled ? { longContextEnabled: true } : {}),
                                            }
                                            : undefined,
                                    );
                                    const r = await this.executeJevCall(
                                        guild,
                                        settings.model,
                                        'exact',
                                        verification,
                                        purpose,
                                        correlationId,
                                        { ruleIds: [item.id], analysisKind: 'content', batchSize: 1, questionCount: 1, longContextEnabled, signal },
                                        options => this.jev.executeBatch(built.body, options, data => parseScoreResult(data, settings.model, built.request.questions)),
                                    );
                                    inputTokens += r.inputTokens;
                                    if (historical && !hasExtraContext && !(item.exemplars?.length)) {
                                        await this.putHistoricalCache(guild, historicalScoreCacheKey(guild, historical, settings.model, verification, item.definition, contextSha256), r);
                                    }
                                    results.set(item.id, r);
                                } else {
                                    const built = makeBatchedScoreImageRequest(
                                        image.bytes,
                                        settings.model,
                                        chunk,
                                        groupContext,
                                        verification,
                                        (hasExtraContext || longContextEnabled)
                                            ? {
                                                ...(effectiveEmbeds ? { embeds: effectiveEmbeds } : {}),
                                                ...(effectiveRepliedTo ? { repliedTo: effectiveRepliedTo } : {}),
                                                ...(longContextEnabled ? { longContextEnabled: true } : {}),
                                            }
                                            : undefined,
                                    );
                                    const batched = await this.executeJevCall(
                                        guild,
                                        settings.model,
                                        'exact',
                                        verification,
                                        purpose,
                                        correlationId,
                                        { ruleIds: chunk.map(i => i.id), analysisKind: 'content', batchSize: chunk.length, questionCount: built.questionCount, longContextEnabled, signal },
                                        options => this.jev.executeBatch(built.body, options, data => parseBatchedScoreResult(data, settings.model, built.request.questions, chunk, built.keyMap)),
                                    );
                                    inputTokens += batched.inputTokens;
                                    for (const item of chunk) {
                                        const r = batched.results[item.id]!;
                                        if (historical && !hasExtraContext && !(item.exemplars?.length)) {
                                            await this.putHistoricalCache(guild, historicalScoreCacheKey(guild, historical, settings.model, verification, item.definition, contextSha256), r);
                                        }
                                        results.set(item.id, r);
                                    }
                                }
                                checkEvaluationControl(deadline, signal);
                            }
                        }
                        return results;
                    };

                    const pass1Results = await runScoreChunks(items, false);
                    const needsVerification: Array<{ item: BatchedScoreItem; plan: ScoreImagePlan; evidence: ScoreEvidence; match: Match; effectiveFloor: number }> = [];
                    for (const item of items) {
                        const plan = planById.get(item.id)!;
                        const { rule, definition, policyFingerprint, ruleOrder, confidenceGate } = plan;
                        const first = pass1Results.get(item.id)!;
                        const selectedLevel = selectScoreLevel(first.score, definition);
                        const effectiveFloor = Math.max(rule.threshold, settings.thresholds[selectedLevel.action]);
                        const evidence = scoreEligibility(first, definition, effectiveFloor, confidenceGate);
                        evidence.decision = {
                            ruleRevision: rule.revision,
                            effectiveThreshold: effectiveFloor,
                            confidenceGate,
                            action: selectedLevel.action,
                            priority: rule.priority,
                            automatic: rule.automatic,
                            secondVerification: rule.secondVerification || isSevere(rule.action) || isSevere(selectedLevel.action),
                            deleteMessage: selectedLevel.deleteMessage,
                            timeoutSeconds: selectedLevel.timeoutSeconds,
                            approvalFingerprint: rule.approval?.fingerprint ?? null,
                        };
                        const prob = scoreMatchProbability(first, definition, selectedLevel);
                        const match: Match = {
                            provenance: 'score',
                            ruleId: rule.id,
                            referenceId: null,
                            probability: prob,
                            verified: false,
                            model: first.model,
                            attachmentId,
                            policyFingerprint,
                            score: evidence,
                        };
                        recordMatch(ruleOrder, 0, match);
                        if (evidence.eligible && (rule.secondVerification || isSevere(rule.action) || isSevere(selectedLevel.action))) {
                            needsVerification.push({ item, plan, evidence, match, effectiveFloor });
                        }
                    }

                    if (needsVerification.length > 0) {
                        let pass2Results: Map<string, ScoreResult>;
                        try {
                            pass2Results = await runScoreChunks(needsVerification.map(e => e.item), true);
                        } catch (error) {
                            for (const entry of needsVerification) {
                                entry.evidence.eligible = false;
                                entry.evidence.blockedReasons.push('verification_failed');
                            }
                            throw error;
                        }
                        for (const entry of needsVerification) {
                            const second = pass2Results.get(entry.item.id)!;
                            const secondLevel = selectScoreLevel(second.score, entry.plan.definition);
                            const secondFloor = Math.max(entry.plan.rule.threshold, settings.thresholds[secondLevel.action]);
                            const secondEv = scoreEligibility(second, entry.plan.definition, secondFloor, entry.plan.confidenceGate);
                            const secondTierProb = scoreMatchProbability(second, entry.plan.definition, entry.evidence.selectedLevel);
                            const agreed = secondEv.eligible
                                && secondEv.selectedLevel.action !== 'none'
                                && secondEv.selectedLevel.score >= entry.evidence.selectedLevel.score
                                && secondTierProb >= entry.effectiveFloor;
                            entry.match.verified = agreed;
                            if (agreed) {
                                entry.match.probability = Math.min(entry.match.probability ?? secondTierProb, secondTierProb);
                            } else {
                                entry.evidence.eligible = false;
                                entry.evidence.blockedReasons.push('verification_conflict');
                            }
                        }
                    }
                };

                await runScoreImagePartition(imageOnly, undefined);
                await runScoreImagePartition(postingMessage, effectivePostingContext);
            }

            // Phase 2c: batched image-modality choice rules, strictly partitioned by contextSource.
            if (choicePlans.length > 0) {
                const planById = new Map<string, ChoiceImagePlan>(choicePlans.map(p => [p.rule.id, p]));
                const { imageOnly, postingMessage } = partitionChoiceByContext(
                    choicePlans.map(p => ({ id: p.rule.id, definition: p.definition, ...(p.exemplars.length > 0 ? { exemplars: p.exemplars } : {}) })),
                );
                if (postingMessage.length > 0) {
                    assert(settings.contentMessageContext === true || settings.multimodalStateEnabled === true, 'content_message_context_disabled', 503);
                    assert(
                        typeof effectivePostingContext === 'string' && (longContextEnabled || effectivePostingContext.length <= CONTENT_LIMITS.context),
                        'content_context_unavailable_or_over_limit',
                        503,
                    );
                }

                const runChoiceImagePartition = async (items: BatchedChoiceItem[], groupContext: string | undefined) => {
                    if (items.length === 0) return;
                    const contextSha256 = groupContext === undefined ? null : createHash('sha256').update(groupContext).digest('hex');
                    const runChoiceChunks = async (batchItems: BatchedChoiceItem[], verification: boolean): Promise<Map<string, ChoiceResult>> => {
                        const results = new Map<string, ChoiceResult>();
                        const misses: BatchedChoiceItem[] = [];
                        for (const item of batchItems) {
                            checkEvaluationControl(deadline, signal);
                            const useHistCache = historical && !hasExtraContext && !(item.exemplars?.length);
                            const cached = useHistCache
                                ? await this.getHistoricalCache<ChoiceResult>(guild, historicalChoiceCacheKey(guild, historical, settings.model, verification, item.definition, contextSha256))
                                : null;
                            if (cached) results.set(item.id, cached);
                            else misses.push(item);
                        }
                        if (misses.length > 0) {
                            for (const chunk of chunkChoiceImageBatch(misses)) {
                                checkEvaluationControl(deadline, signal);
                                if (chunk.length === 1) {
                                    const item = chunk[0]!;
                                    const built = makeChoiceImageRequest(
                                        image.bytes,
                                        settings.model,
                                        item.definition,
                                        groupContext,
                                        verification,
                                        (hasExtraContext || item.exemplars?.length || longContextEnabled)
                                            ? {
                                                ...(effectiveEmbeds ? { embeds: effectiveEmbeds } : {}),
                                                ...(effectiveRepliedTo ? { repliedTo: effectiveRepliedTo } : {}),
                                                ...(item.exemplars?.length ? { exemplars: item.exemplars } : {}),
                                                ...(longContextEnabled ? { longContextEnabled: true } : {}),
                                            }
                                            : undefined,
                                    );
                                    const r = await this.executeJevCall(
                                        guild,
                                        settings.model,
                                        'exact',
                                        verification,
                                        purpose,
                                        correlationId,
                                        { ruleIds: [item.id], analysisKind: 'content', batchSize: 1, questionCount: 1, longContextEnabled, signal },
                                        options => this.jev.executeBatch(built.body, options, data => parseChoiceResult(data, settings.model, built.request.questions)),
                                    );
                                    inputTokens += r.inputTokens;
                                    if (historical && !hasExtraContext && !(item.exemplars?.length)) {
                                        await this.putHistoricalCache(guild, historicalChoiceCacheKey(guild, historical, settings.model, verification, item.definition, contextSha256), r);
                                    }
                                    results.set(item.id, r);
                                } else {
                                    const built = makeBatchedChoiceImageRequest(
                                        image.bytes,
                                        settings.model,
                                        chunk,
                                        groupContext,
                                        verification,
                                        (hasExtraContext || longContextEnabled)
                                            ? {
                                                ...(effectiveEmbeds ? { embeds: effectiveEmbeds } : {}),
                                                ...(effectiveRepliedTo ? { repliedTo: effectiveRepliedTo } : {}),
                                                ...(longContextEnabled ? { longContextEnabled: true } : {}),
                                            }
                                            : undefined,
                                    );
                                    const batched = await this.executeJevCall(
                                        guild,
                                        settings.model,
                                        'exact',
                                        verification,
                                        purpose,
                                        correlationId,
                                        { ruleIds: chunk.map(i => i.id), analysisKind: 'content', batchSize: chunk.length, questionCount: built.questionCount, longContextEnabled, signal },
                                        options => this.jev.executeBatch(built.body, options, data => parseBatchedChoiceResult(data, settings.model, built.request.questions, chunk, built.keyMap)),
                                    );
                                    inputTokens += batched.inputTokens;
                                    for (const item of chunk) {
                                        const r = batched.results[item.id]!;
                                        if (historical && !hasExtraContext && !(item.exemplars?.length)) {
                                            await this.putHistoricalCache(guild, historicalChoiceCacheKey(guild, historical, settings.model, verification, item.definition, contextSha256), r);
                                        }
                                        results.set(item.id, r);
                                    }
                                }
                                checkEvaluationControl(deadline, signal);
                            }
                        }
                        return results;
                    };

                    const pass1Results = await runChoiceChunks(items, false);
                    const needsVerification: Array<{ item: BatchedChoiceItem; plan: ChoiceImagePlan; evidence: ChoiceEvidence; match: Match }> = [];
                    for (const item of items) {
                        const plan = planById.get(item.id)!;
                        const { rule, definition, policyFingerprint, ruleOrder, confidenceGate } = plan;
                        const first = pass1Results.get(item.id)!;
                        const selectedCategory = definition.categories.find(c => c.key === first.choice)!;
                        const effectiveFloor = Math.max(rule.threshold, selectedCategory.threshold, settings.thresholds[selectedCategory.action]);
                        const evidence = choiceEligibility(first, definition, effectiveFloor, confidenceGate);
                        evidence.decision = {
                            ruleRevision: rule.revision,
                            effectiveThreshold: effectiveFloor,
                            confidenceGate,
                            action: selectedCategory.action,
                            reviewChannelId: selectedCategory.reviewChannelId,
                            priority: rule.priority,
                            automatic: rule.automatic,
                            secondVerification: rule.secondVerification || isSevere(rule.action) || isSevere(selectedCategory.action),
                            deleteMessage: selectedCategory.deleteMessage,
                            timeoutSeconds: selectedCategory.timeoutSeconds,
                            approvalFingerprint: rule.approval?.fingerprint ?? null,
                        };
                        const prob = first.probabilities[first.choice]!;
                        const match: Match = {
                            provenance: 'choice',
                            ruleId: rule.id,
                            referenceId: null,
                            probability: prob,
                            verified: false,
                            model: first.model,
                            attachmentId,
                            policyFingerprint,
                            choice: evidence,
                        };
                        recordMatch(ruleOrder, 0, match);
                        if (evidence.eligible && (rule.secondVerification || isSevere(rule.action) || isSevere(selectedCategory.action))) {
                            needsVerification.push({ item, plan, evidence, match });
                        }
                    }

                    if (needsVerification.length > 0) {
                        let pass2Results: Map<string, ChoiceResult>;
                        try {
                            pass2Results = await runChoiceChunks(needsVerification.map(e => e.item), true);
                        } catch (error) {
                            for (const entry of needsVerification) {
                                entry.evidence.eligible = false;
                                entry.evidence.blockedReasons.push('verification_failed');
                            }
                            throw error;
                        }
                        for (const entry of needsVerification) {
                            const second = pass2Results.get(entry.item.id)!;
                            const secondCat = entry.plan.definition.categories.find(c => c.key === second.choice)!;
                            const secondFloor = Math.max(entry.plan.rule.threshold, secondCat.threshold, settings.thresholds[secondCat.action]);
                            const secondEv = choiceEligibility(second, entry.plan.definition, secondFloor, entry.plan.confidenceGate);
                            const agreed = secondEv.eligible && secondEv.choice === entry.evidence.choice;
                            entry.match.verified = agreed;
                            if (agreed) {
                                const secondProb = second.probabilities[second.choice]!;
                                entry.match.probability = Math.min(entry.match.probability ?? secondProb, secondProb);
                            } else {
                                entry.evidence.eligible = false;
                                entry.evidence.blockedReasons.push('verification_conflict');
                            }
                        }
                    }
                };

                await runChoiceImagePartition(imageOnly, undefined);
                await runChoiceImagePartition(postingMessage, effectivePostingContext);
            }

            // Phase 3: batched multi-reference matching with cross-rule deduplication & selective verification.
            if (refPairs.size > 0) {
                const bytesByKey = new Map<string, { bytes: Buffer; sha256: string }>();
                const resolvedPairs: Array<RefPair & { bytes: Buffer; refSha256: string }> = [];
                for (const pair of refPairs.values()) {
                    checkEvaluationControl(deadline, signal);
                    let loaded = bytesByKey.get(pair.ref.objectKey);
                    if (!loaded) {
                        const bytes = await this.objects.get(guild, pair.ref.objectKey);
                        loaded = { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
                        bytesByKey.set(pair.ref.objectKey, loaded);
                    }
                    resolvedPairs.push({ ...pair, bytes: loaded.bytes, refSha256: loaded.sha256 });
                }
                const pairByKey = new Map(resolvedPairs.map(p => [p.key, p]));

                const pass1Results = new Map<string, JevResult>();
                const pass1MissPairs: typeof resolvedPairs = [];
                for (const pair of resolvedPairs) {
                    checkEvaluationControl(deadline, signal);
                    const useHistCache = historical && pair.exemplars.length === 0;
                    const cached = useHistCache
                        ? await this.getHistoricalCache<JevResult>(guild, historicalReferenceCacheKey(guild, historical, pair.mode, settings.model, false, pair.refSha256, pair.localize))
                        : null;
                    if (cached) pass1Results.set(pair.key, cached);
                    else pass1MissPairs.push(pair);
                }
                if (pass1MissPairs.length > 0) {
                    const activeSettings = (await this.store.getSettings(guild)).value;
                    const { jevGateway } = resolveGuildJevRouting(activeSettings, settings.model);
                    const standardPairs = pass1MissPairs.filter(p => p.exemplars.length === 0);
                    const exemplarPairs = pass1MissPairs.filter(p => p.exemplars.length > 0);
                    if (exemplarPairs.length > 0) {
                        const mmItems: MultimodalBatchItem[] = exemplarPairs.map(p => ({
                            id: p.key,
                            kind: 'reference',
                            referenceBytes: p.bytes,
                            referenceSha256: p.refSha256,
                            mode: p.mode,
                            ...(p.localize ? { localize: true } : {}),
                            exemplars: p.exemplars,
                        }));
                        for (const chunk of chunkMultimodalBatch(mmItems)) {
                            checkEvaluationControl(deadline, signal);
                            const chunkRuleIds = [...new Set(chunk.flatMap(item => pairByKey.get(item.id)!.deps.map(d => d.rule.id)))];
                            const built = makeMultimodalBatchRequest(
                                [{ attachmentId, bytes: image.bytes, sha256: image.sha256 }],
                                settings.model,
                                chunk,
                                undefined,
                                { verification: false, longContextEnabled },
                            );
                            const batched = await this.executeJevCall(
                                guild,
                                settings.model,
                                pairByKey.get(chunk[0]!.id)!.mode,
                                false,
                                purpose,
                                correlationId,
                                { ruleIds: chunkRuleIds, analysisKind: 'reference', batchSize: chunk.length, questionCount: built.questionCount, longContextEnabled, signal },
                                options => this.jev.executeBatch(built.body, options, data => parseMultimodalBatchResult(data, settings.model, built.request.questions, chunk, built.keyMap)),
                            );
                            inputTokens += batched.inputTokens;
                            for (const item of chunk) {
                                const entry = batched.results[item.id]!;
                                assert(entry.kind === 'reference', 'jev_response_schema_invalid', 502);
                                pass1Results.set(item.id, entry.result);
                            }
                        }
                    }
                    const missItems: BatchedReferenceItem[] = standardPairs.map(p => ({
                        key: p.key,
                        bytes: p.bytes,
                        mode: p.mode,
                        contentHash: p.refSha256,
                        ...(p.localize ? { localize: true } : {}),
                    }));
                    for (const chunk of chunkReferenceBatch(image.bytes, missItems, { gateway: jevGateway })) {
                        checkEvaluationControl(deadline, signal);
                        const chunkRuleIds = [...new Set(chunk.flatMap(item => pairByKey.get(item.key)!.deps.map(d => d.rule.id)))];
                        if (chunk.length === 1) {
                            const item = chunk[0]!;
                            const pair = pairByKey.get(item.key)!;
                            const r = await this.executeJevCall(
                                guild,
                                settings.model,
                                item.mode,
                                false,
                                purpose,
                                correlationId,
                                { ruleIds: chunkRuleIds, analysisKind: 'reference', batchSize: 1, questionCount: item.localize === true ? 2 : 1, longContextEnabled, signal },
                                options => this.jev.compare(image.bytes, item.bytes, { ...options, ...(item.localize === true ? { localize: true } : {}) }),
                            );
                            inputTokens += r.inputTokens;
                            if (historical) {
                                await this.putHistoricalCache(guild, historicalReferenceCacheKey(guild, historical, pair.mode, settings.model, false, pair.refSha256, pair.localize), r);
                            }
                            pass1Results.set(pair.key, r);
                        } else {
                            const questionCount = chunk.reduce((n, item) => n + (item.localize === true ? 2 : 1), 0);
                            const batched = await this.executeJevCall(
                                guild,
                                settings.model,
                                chunk[0]!.mode,
                                false,
                                purpose,
                                correlationId,
                                { ruleIds: chunkRuleIds, analysisKind: 'reference', batchSize: chunk.length, questionCount, longContextEnabled, signal },
                                options => this.jev.compareBatch(image.bytes, chunk, options),
                            );
                            inputTokens += batched.inputTokens;
                            for (const item of chunk) {
                                const pair = pairByKey.get(item.key)!;
                                const r = batched.results[item.key]!;
                                if (historical) {
                                    await this.putHistoricalCache(guild, historicalReferenceCacheKey(guild, historical, pair.mode, settings.model, false, pair.refSha256, pair.localize), r);
                                }
                                pass1Results.set(pair.key, r);
                            }
                        }
                        checkEvaluationControl(deadline, signal);
                    }
                }

                const needsVerification: Array<{ pair: (typeof resolvedPairs)[number]; verifyDeps: RefDep[]; verifyRuleIds: string[] }> = [];
                for (const pair of resolvedPairs) {
                    const first = pass1Results.get(pair.key)!;
                    const verifyDeps: RefDep[] = [];
                    for (const dep of pair.deps) {
                        if (first.probability >= dep.floor && (dep.rule.secondVerification || isSevere(dep.rule.action))) {
                            verifyDeps.push(dep);
                        } else {
                            const boxes = dep.localize && first.box
                                ? toValidatedBoxes(first.box, sanitizeBoxLabel(dep.ref.name, 'reference'))
                                : undefined;
                            recordMatch(dep.ruleOrder, dep.refOrder, {
                                referenceRevision: dep.ref.revision,
                                policyFingerprint: dep.policyFingerprint,
                                provenance: 'jev',
                                ruleId: dep.rule.id,
                                referenceId: dep.ref.id,
                                probability: first.probability,
                                verified: false,
                                model: first.model,
                                attachmentId,
                                ...(boxes ? { boxes } : {}),
                            });
                        }
                    }
                    if (verifyDeps.length > 0) {
                        needsVerification.push({
                            pair,
                            verifyDeps,
                            verifyRuleIds: [...new Set(verifyDeps.map(d => d.rule.id))],
                        });
                    }
                }

                if (needsVerification.length > 0) {
                    const pass2Results = new Map<string, JevResult>();
                    const pass2MissEntries: typeof needsVerification = [];
                    for (const entry of needsVerification) {
                        checkEvaluationControl(deadline, signal);
                        const useHistCache = historical && entry.pair.exemplars.length === 0;
                        const cached = useHistCache
                            ? await this.getHistoricalCache<JevResult>(guild, historicalReferenceCacheKey(guild, historical, entry.pair.mode, settings.model, true, entry.pair.refSha256, false))
                            : null;
                        if (cached) pass2Results.set(entry.pair.key, cached);
                        else pass2MissEntries.push(entry);
                    }
                    if (pass2MissEntries.length > 0) {
                        const activeSettings = (await this.store.getSettings(guild)).value;
                        const { jevGateway } = resolveGuildJevRouting(activeSettings, settings.model);
                        const entryByKey = new Map(pass2MissEntries.map(e => [e.pair.key, e]));
                        const standardPass2 = pass2MissEntries.filter(e => e.pair.exemplars.length === 0);
                        const exemplarPass2 = pass2MissEntries.filter(e => e.pair.exemplars.length > 0);
                        if (exemplarPass2.length > 0) {
                            const mmItems: MultimodalBatchItem[] = exemplarPass2.map(e => ({
                                id: e.pair.key,
                                kind: 'reference',
                                referenceBytes: e.pair.bytes,
                                referenceSha256: e.pair.refSha256,
                                mode: e.pair.mode,
                                exemplars: e.pair.exemplars,
                            }));
                            for (const chunk of chunkMultimodalBatch(mmItems)) {
                                checkEvaluationControl(deadline, signal);
                                const chunkRuleIds = [...new Set(chunk.flatMap(item => entryByKey.get(item.id)!.verifyRuleIds))];
                                const built = makeMultimodalBatchRequest(
                                    [{ attachmentId, bytes: image.bytes, sha256: image.sha256 }],
                                    settings.model,
                                    chunk,
                                    undefined,
                                    { verification: true, longContextEnabled },
                                );
                                const batched = await this.executeJevCall(
                                    guild,
                                    settings.model,
                                    pairByKey.get(chunk[0]!.id)!.mode,
                                    true,
                                    purpose,
                                    correlationId,
                                    { ruleIds: chunkRuleIds, analysisKind: 'reference', batchSize: chunk.length, questionCount: built.questionCount, longContextEnabled, signal },
                                    options => this.jev.executeBatch(built.body, options, data => parseMultimodalBatchResult(data, settings.model, built.request.questions, chunk, built.keyMap)),
                                );
                                inputTokens += batched.inputTokens;
                                for (const item of chunk) {
                                    const entry = batched.results[item.id]!;
                                    assert(entry.kind === 'reference', 'jev_response_schema_invalid', 502);
                                    pass2Results.set(item.id, entry.result);
                                }
                            }
                        }
                        const missItems: BatchedReferenceItem[] = standardPass2.map(e => ({ key: e.pair.key, bytes: e.pair.bytes, mode: e.pair.mode, contentHash: e.pair.refSha256 }));
                        for (const chunk of chunkReferenceBatch(image.bytes, missItems, { gateway: jevGateway })) {
                            checkEvaluationControl(deadline, signal);
                            const chunkRuleIds = [...new Set(chunk.flatMap(item => entryByKey.get(item.key)!.verifyRuleIds))];
                            if (chunk.length === 1) {
                                const item = chunk[0]!;
                                const pair = pairByKey.get(item.key)!;
                                const r = await this.executeJevCall(
                                    guild,
                                    settings.model,
                                    item.mode,
                                    true,
                                    purpose,
                                    correlationId,
                                    { ruleIds: chunkRuleIds, analysisKind: 'reference', batchSize: 1, questionCount: 1, longContextEnabled, signal },
                                    options => this.jev.compare(image.bytes, item.bytes, options),
                                );
                                inputTokens += r.inputTokens;
                                if (historical) {
                                    await this.putHistoricalCache(guild, historicalReferenceCacheKey(guild, historical, pair.mode, settings.model, true, pair.refSha256, false), r);
                                }
                                pass2Results.set(pair.key, r);
                            } else {
                                const batched = await this.executeJevCall(
                                    guild,
                                    settings.model,
                                    chunk[0]!.mode,
                                    true,
                                    purpose,
                                    correlationId,
                                    { ruleIds: chunkRuleIds, analysisKind: 'reference', batchSize: chunk.length, questionCount: chunk.length, longContextEnabled, signal },
                                    options => this.jev.compareBatch(image.bytes, chunk, options),
                                );
                                inputTokens += batched.inputTokens;
                                for (const item of chunk) {
                                    const pair = pairByKey.get(item.key)!;
                                    const r = batched.results[item.key]!;
                                    if (historical) {
                                        await this.putHistoricalCache(guild, historicalReferenceCacheKey(guild, historical, pair.mode, settings.model, true, pair.refSha256, false), r);
                                    }
                                    pass2Results.set(pair.key, r);
                                }
                            }
                            checkEvaluationControl(deadline, signal);
                        }
                    }
                    for (const entry of needsVerification) {
                        const first = pass1Results.get(entry.pair.key)!;
                        const second = pass2Results.get(entry.pair.key)!;
                        for (const dep of entry.verifyDeps) {
                            const p = Math.min(first.probability, second.probability);
                            const verified = second.probability >= dep.floor;
                            const boxes = dep.localize && first.box
                                ? toValidatedBoxes(first.box, sanitizeBoxLabel(dep.ref.name, 'reference'))
                                : undefined;
                            recordMatch(dep.ruleOrder, dep.refOrder, {
                                referenceRevision: dep.ref.revision,
                                policyFingerprint: dep.policyFingerprint,
                                provenance: 'jev',
                                ruleId: dep.rule.id,
                                referenceId: dep.ref.id,
                                probability: p,
                                verified,
                                model: first.model,
                                attachmentId,
                                ...(boxes ? { boxes } : {}),
                            });
                        }
                    }
                }
            }
        } catch (error) {
            throw new EvaluationFailure(error, matches, inputTokens, hashComparisons);
        }
        orderedMatches.sort((a, b) => a.ruleOrder - b.ruleOrder || a.refOrder - b.refOrder);
        return { matches: orderedMatches.map(m => m.match), inputTokens, hashComparisons };
    }

    async evaluateText(
        guild: string,
        submitted: unknown,
        rules: Rule[],
        images: ReferenceImage[],
        settings: Settings,
        purpose: Purpose = 'moderation',
        testing = false,
        control?: EvaluationControl,
        transientContext?: Omit<TransientMessageContext, 'postingContext'>,
    ) {
        const allowText = testing || settings.textModerationEnabled === true;
        const allowScore = testing || (settings.textModerationEnabled === true && settings.scoreRulesEnabled === true);
        const allowChoice = testing || (settings.textModerationEnabled === true && settings.choiceRulesEnabled === true);

        const activeText: Array<{ rule: Rule; order: number }> = [];
        const activeScore: Array<{ rule: Rule; order: number }> = [];
        const activeChoice: Array<{ rule: Rule; order: number }> = [];
        for (let i = 0; i < rules.length; i++) {
            const r = rules[i]!;
            if (r.guildId !== guild || !r.enabled) continue;
            if (r.type === 'text' && allowText) activeText.push({ rule: r, order: i });
            else if (r.type === 'score' && r.score?.modality === 'text' && allowScore) activeScore.push({ rule: r, order: i });
            else if (r.type === 'choice' && r.choice?.modality === 'text' && allowChoice) activeChoice.push({ rule: r, order: i });
        }

        const totalActive = activeText.length + activeScore.length + activeChoice.length;
        const orderedMatches: Array<{ order: number; match: Match }> = [];
        const matches: Match[] = [];
        const record = (order: number, match: Match) => {
            orderedMatches.push({ order, match });
            matches.push(match);
        };
        let inputTokens = 0;
        if (totalActive === 0)
            return { matches, inputTokens, hashComparisons: 0 };
        assert(activeText.length <= TEXT_LIMITS.rules, 'text_active_rule_limit', 503);
        assert(activeScore.length <= SCORE_LIMITS.maxRules, 'score_active_rule_limit', 503);
        assert(activeChoice.length <= CHOICE_LIMITS.maxRules, 'choice_active_rule_limit', 503);

        const isTest = testing || purpose === 'rule_test' || purpose === 'model_migration_test';
        const resolvedTransient = this.resolveTransientContext(
            guild,
            settings,
            isTest ? 'rule_test' : purpose,
            transientContext,
        );
        const effectiveEmbeds = resolvedTransient.embeds;
        const effectiveRepliedTo = resolvedTransient.repliedTo;
        const longContextEnabled = settings.longContextEnabled === true;
        const hasExtraContext = Boolean(effectiveEmbeds?.length || effectiveRepliedTo);
        const textExtras = (hasExtraContext || longContextEnabled)
            ? {
                ...(effectiveEmbeds?.length ? { embeds: effectiveEmbeds } : {}),
                ...(effectiveRepliedTo ? { repliedTo: effectiveRepliedTo } : {}),
                ...(longContextEnabled ? { longContextEnabled: true } : {}),
            }
            : undefined;

        const boundary = textExtras ? textInputBoundary(submitted, textExtras) : textBoundary(submitted);
        const digest = textDigest(submitted);
        const correlationId = randomUUID();
        const historical = historicalCall.getStore();
        // Separate bounded admission for live moderation vs UI/migration tests; defer on saturation so live jobs retry cleanly.
        const inFlight = isTest ? this.textTestInFlight : this.textModerationInFlight;
        if (inFlight >= 2)
            throw new Deferred(Date.now() + 500, 'text_concurrency_limit');
        if (isTest) this.textTestInFlight++;
        else this.textModerationInFlight++;
        const deadline = control?.deadline ?? Date.now() + 120000;
        const signal = control?.signal;
        try {
            const textPlans: Array<{ rule: Rule; order: number; definition: TextDefinition; floor: number; confidenceGate: number | null; evidence: TextEvidence; match: Match }> = [];
            for (const { rule, order } of activeText) {
                checkEvaluationControl(deadline, signal);
                const d = parseText(rule.text), floor = effectiveThreshold(rule, settings);
                const confidenceGate = effectiveConfidenceGate(rule, settings);
                const evidence: TextEvidence = {
                    modality: 'text',
                    promptVersion: TEXT_VERSION,
                    definition: d,
                    sampleSha256: digest,
                    correlationId,
                    normalizationVersion: 'utf8-exact-v1',
                    decision: {
                        ruleRevision: rule.revision,
                        ruleThreshold: rule.threshold,
                        actionFloor: settings.thresholds[rule.action],
                        effectiveThreshold: floor,
                        approvalFingerprint: rule.approval?.fingerprint ?? null,
                    },
                    eligible: false,
                    status: 'insufficient_evidence',
                    blockedReasons: [boundary ?? 'not_evaluated'],
                    context: 'insufficient_context',
                    promotionProbability: null,
                    sufficientProbability: null,
                };
                const match: Match = {
                    ruleId: rule.id,
                    referenceId: null,
                    provenance: 'text',
                    probability: null,
                    verified: false,
                    model: settings.model,
                    attachmentId: 'text',
                    policyFingerprint: fingerprint(rule, images, settings),
                    text: evidence,
                };
                record(order, match);
                textPlans.push({ rule, order, definition: d, floor, confidenceGate, evidence, match });
            }

            const scorePlans: Array<{ rule: Rule; order: number; definition: ScoreDefinition; confidenceGate: number | null; policyFingerprint: string; match: Match }> = [];
            for (const { rule, order } of activeScore) {
                checkEvaluationControl(deadline, signal);
                const d = parseScore(rule.score);
                const confidenceGate = effectiveConfidenceGate(rule, settings);
                const policyFingerprint = fingerprint(rule, images, settings);
                const placeholder: ScoreEvidence = {
                    version: SCORE_VERSION,
                    modality: 'text',
                    score: 0,
                    confidence: 0,
                    probabilities: Object.fromEntries(d.levels.map(l => [String(l.score), 0])),
                    legend: scoreCriteria(d),
                    selectedLevel: { ...d.levels[0]! },
                    eligible: false,
                    status: 'not_detected',
                    blockedReasons: [boundary ?? 'not_evaluated'],
                };
                const match: Match = {
                    ruleId: rule.id,
                    referenceId: null,
                    provenance: 'score',
                    probability: null,
                    verified: false,
                    model: settings.model,
                    attachmentId: 'text',
                    policyFingerprint,
                    score: placeholder,
                };
                record(order, match);
                scorePlans.push({ rule, order, definition: d, confidenceGate, policyFingerprint, match });
            }

            const choicePlans: Array<{ rule: Rule; order: number; definition: ChoiceDefinition; confidenceGate: number | null; policyFingerprint: string; match: Match }> = [];
            for (const { rule, order } of activeChoice) {
                checkEvaluationControl(deadline, signal);
                const d = parseChoice(rule.choice);
                const confidenceGate = effectiveConfidenceGate(rule, settings);
                const policyFingerprint = fingerprint(rule, images, settings);
                const placeholder: ChoiceEvidence = {
                    version: CHOICE_VERSION,
                    modality: 'text',
                    choice: d.categories[0]!.key,
                    confidence: 0,
                    probabilities: Object.fromEntries(d.categories.map(c => [c.key, 0])),
                    selectedCategory: { ...d.categories[0]! },
                    eligible: false,
                    status: 'not_detected',
                    blockedReasons: [boundary ?? 'not_evaluated'],
                };
                const match: Match = {
                    ruleId: rule.id,
                    referenceId: null,
                    provenance: 'choice',
                    probability: null,
                    verified: false,
                    model: settings.model,
                    attachmentId: 'text',
                    policyFingerprint,
                    choice: placeholder,
                };
                record(order, match);
                choicePlans.push({ rule, order, definition: d, confidenceGate, policyFingerprint, match });
            }

            if (!boundary) {
                const submittedText = typeof submitted === 'string' ? submitted : '';

                // 1. Native text rules
                if (textPlans.length > 0) {
                    const runTextChunks = async (items: BatchedTextItem[], verification: boolean): Promise<Map<string, TextResult>> => {
                        const results = new Map<string, TextResult>();
                        const misses: BatchedTextItem[] = [];
                        for (const item of items) {
                            checkEvaluationControl(deadline, signal);
                            const useHistCache = historical && !hasExtraContext;
                            const cached = useHistCache
                                ? await this.getHistoricalCache<TextResult>(guild, historicalTextCacheKey(guild, historical, settings.model, verification, item.definition, submittedText))
                                : null;
                            if (cached) results.set(item.id, cached);
                            else misses.push(item);
                        }
                        if (misses.length > 0) {
                            for (const chunk of chunkTextBatch(submittedText, settings.model, misses, verification, undefined, undefined, textExtras)) {
                                checkEvaluationControl(deadline, signal);
                                if (chunk.length === 1) {
                                    const item = chunk[0]!;
                                    const r = await this.executeJevCall(
                                        guild,
                                        settings.model,
                                        'exact',
                                        verification,
                                        purpose,
                                        correlationId,
                                        { ruleIds: [item.id], analysisKind: 'text', batchSize: 1, questionCount: TEXT_QUESTIONS_PER_RULE, longContextEnabled, signal },
                                        options => {
                                            if (textExtras) {
                                                const built = makeTextRequest(submittedText, settings.model, item.definition, verification, textExtras);
                                                return this.jev.executeBatch(built.body, options, data => parseTextResult(data, settings.model, built.request.questions));
                                            }
                                            return this.jev.analyzeText(submittedText, item.definition, options);
                                        },
                                    );
                                    inputTokens += r.inputTokens;
                                    if (historical && !hasExtraContext) {
                                        await this.putHistoricalCache(guild, historicalTextCacheKey(guild, historical, settings.model, verification, item.definition, submittedText), r);
                                    }
                                    results.set(item.id, r);
                                } else {
                                    const batched = await this.executeJevCall(
                                        guild,
                                        settings.model,
                                        'exact',
                                        verification,
                                        purpose,
                                        correlationId,
                                        { ruleIds: chunk.map(i => i.id), analysisKind: 'text', batchSize: chunk.length, questionCount: chunk.length * TEXT_QUESTIONS_PER_RULE, longContextEnabled, signal },
                                        options => {
                                            if (textExtras) {
                                                const built = makeBatchedTextRequest(submittedText, settings.model, chunk, verification, textExtras);
                                                return this.jev.executeBatch(built.body, options, data => parseBatchedTextResult(data, settings.model, built.request.questions, chunk, built.keyMap));
                                            }
                                            return this.jev.analyzeTextBatch(submittedText, chunk, options);
                                        },
                                    );
                                    inputTokens += batched.inputTokens;
                                    for (const item of chunk) {
                                        const r = batched.results[item.id]!;
                                        if (historical && !hasExtraContext) {
                                            await this.putHistoricalCache(guild, historicalTextCacheKey(guild, historical, settings.model, verification, item.definition, submittedText), r);
                                        }
                                        results.set(item.id, r);
                                    }
                                }
                                checkEvaluationControl(deadline, signal);
                            }
                        }
                        return results;
                    };

                    const pass1Results = await runTextChunks(textPlans.map(p => ({ id: p.rule.id, definition: p.definition })), false);
                    const needsVerification: typeof textPlans = [];
                    for (const plan of textPlans) {
                        const first = pass1Results.get(plan.rule.id)!;
                        const gate = textEligibility(first, plan.definition, plan.floor, plan.confidenceGate);
                        Object.assign(plan.evidence, gate, {
                            context: first.context,
                            ...(first.contextConfidence !== undefined ? { contextConfidence: first.contextConfidence } : {}),
                            ...(first.contextProbabilities !== undefined ? { contextProbabilities: first.contextProbabilities } : {}),
                            promotionProbability: first.promotionProbability,
                            sufficientProbability: first.sufficientProbability,
                        });
                        plan.match.probability = first.probability;
                        plan.match.model = first.model;
                        if (gate.eligible && (plan.rule.secondVerification || isSevere(plan.rule.action))) {
                            needsVerification.push(plan);
                        }
                    }
                    if (needsVerification.length > 0) {
                        const pass2Results = await runTextChunks(needsVerification.map(p => ({ id: p.rule.id, definition: p.definition })), true);
                        for (const plan of needsVerification) {
                            const second = pass2Results.get(plan.rule.id)!;
                            const secondGate = textEligibility(second, plan.definition, plan.floor, plan.confidenceGate);
                            plan.evidence.verification = {
                                probability: second.probability,
                                eligible: secondGate.eligible,
                                context: second.context,
                                promotionProbability: second.promotionProbability,
                                sufficientProbability: second.sufficientProbability,
                            };
                            plan.match.verified = secondGate.eligible;
                            if (!secondGate.eligible)
                                Object.assign(plan.evidence, { eligible: false, status: 'insufficient_evidence', blockedReasons: ['verification_conflict'] });
                        }
                    }
                }

                // 2. Text-modality score rules
                if (scorePlans.length > 0) {
                    const runScoreTextChunks = async (items: BatchedScoreItem[], verification: boolean): Promise<Map<string, ScoreResult>> => {
                        const results = new Map<string, ScoreResult>();
                        const misses: BatchedScoreItem[] = [];
                        for (const item of items) {
                            checkEvaluationControl(deadline, signal);
                            const useHistCache = historical && !hasExtraContext;
                            const cached = useHistCache
                                ? await this.getHistoricalCache<ScoreResult>(guild, historicalScoreCacheKey(guild, historical, settings.model, verification, item.definition, digest))
                                : null;
                            if (cached) results.set(item.id, cached);
                            else misses.push(item);
                        }
                        if (misses.length > 0) {
                            for (const chunk of chunkScoreTextBatch(submittedText, settings.model, misses, verification, undefined, undefined, textExtras)) {
                                checkEvaluationControl(deadline, signal);
                                if (chunk.length === 1) {
                                    const item = chunk[0]!;
                                    const built = makeScoreTextRequest(submittedText, settings.model, item.definition, verification, textExtras);
                                    const r = await this.executeJevCall(
                                        guild,
                                        settings.model,
                                        'exact',
                                        verification,
                                        purpose,
                                        correlationId,
                                        { ruleIds: [item.id], analysisKind: 'text', batchSize: 1, questionCount: 1, longContextEnabled, signal },
                                        options => this.jev.executeBatch(built.body, options, data => parseScoreResult(data, settings.model, built.request.questions)),
                                    );
                                    inputTokens += r.inputTokens;
                                    if (historical && !hasExtraContext) {
                                        await this.putHistoricalCache(guild, historicalScoreCacheKey(guild, historical, settings.model, verification, item.definition, digest), r);
                                    }
                                    results.set(item.id, r);
                                } else {
                                    const built = makeBatchedScoreTextRequest(submittedText, settings.model, chunk, verification, textExtras);
                                    const batched = await this.executeJevCall(
                                        guild,
                                        settings.model,
                                        'exact',
                                        verification,
                                        purpose,
                                        correlationId,
                                        { ruleIds: chunk.map(i => i.id), analysisKind: 'text', batchSize: chunk.length, questionCount: built.questionCount, longContextEnabled, signal },
                                        options => this.jev.executeBatch(built.body, options, data => parseBatchedScoreResult(data, settings.model, built.request.questions, chunk, built.keyMap)),
                                    );
                                    inputTokens += batched.inputTokens;
                                    for (const item of chunk) {
                                        const r = batched.results[item.id]!;
                                        if (historical && !hasExtraContext) {
                                            await this.putHistoricalCache(guild, historicalScoreCacheKey(guild, historical, settings.model, verification, item.definition, digest), r);
                                        }
                                        results.set(item.id, r);
                                    }
                                }
                                checkEvaluationControl(deadline, signal);
                            }
                        }
                        return results;
                    };

                    const pass1Results = await runScoreTextChunks(scorePlans.map(p => ({ id: p.rule.id, definition: p.definition })), false);
                    const needsVerification: Array<{ plan: (typeof scorePlans)[number]; evidence: ScoreEvidence; effectiveFloor: number }> = [];
                    for (const plan of scorePlans) {
                        const first = pass1Results.get(plan.rule.id)!;
                        const selectedLevel = selectScoreLevel(first.score, plan.definition);
                        const effectiveFloor = Math.max(plan.rule.threshold, settings.thresholds[selectedLevel.action]);
                        const evidence = scoreEligibility(first, plan.definition, effectiveFloor, plan.confidenceGate);
                        evidence.decision = {
                            ruleRevision: plan.rule.revision,
                            effectiveThreshold: effectiveFloor,
                            confidenceGate: plan.confidenceGate,
                            action: selectedLevel.action,
                            priority: plan.rule.priority,
                            automatic: plan.rule.automatic,
                            secondVerification: plan.rule.secondVerification || isSevere(plan.rule.action) || isSevere(selectedLevel.action),
                            deleteMessage: selectedLevel.deleteMessage,
                            timeoutSeconds: selectedLevel.timeoutSeconds,
                            approvalFingerprint: plan.rule.approval?.fingerprint ?? null,
                        };
                        plan.match.score = evidence;
                        plan.match.probability = scoreMatchProbability(first, plan.definition, selectedLevel);
                        plan.match.model = first.model;
                        if (evidence.eligible && (plan.rule.secondVerification || isSevere(plan.rule.action) || isSevere(selectedLevel.action))) {
                            needsVerification.push({ plan, evidence, effectiveFloor });
                        }
                    }
                    if (needsVerification.length > 0) {
                        const pass2Results = await runScoreTextChunks(needsVerification.map(e => ({ id: e.plan.rule.id, definition: e.plan.definition })), true);
                        for (const entry of needsVerification) {
                            const second = pass2Results.get(entry.plan.rule.id)!;
                            const secondLevel = selectScoreLevel(second.score, entry.plan.definition);
                            const secondFloor = Math.max(entry.plan.rule.threshold, settings.thresholds[secondLevel.action]);
                            const secondEv = scoreEligibility(second, entry.plan.definition, secondFloor, entry.plan.confidenceGate);
                            const secondTierProb = scoreMatchProbability(second, entry.plan.definition, entry.evidence.selectedLevel);
                            const agreed = secondEv.eligible
                                && secondEv.selectedLevel.action !== 'none'
                                && secondEv.selectedLevel.score >= entry.evidence.selectedLevel.score
                                && secondTierProb >= entry.effectiveFloor;
                            entry.plan.match.verified = agreed;
                            if (agreed) {
                                entry.plan.match.probability = Math.min(entry.plan.match.probability ?? secondTierProb, secondTierProb);
                            } else {
                                entry.evidence.eligible = false;
                                entry.evidence.blockedReasons.push('verification_conflict');
                            }
                        }
                    }
                }

                // 3. Text-modality choice rules
                if (choicePlans.length > 0) {
                    const runChoiceTextChunks = async (items: BatchedChoiceItem[], verification: boolean): Promise<Map<string, ChoiceResult>> => {
                        const results = new Map<string, ChoiceResult>();
                        const misses: BatchedChoiceItem[] = [];
                        for (const item of items) {
                            checkEvaluationControl(deadline, signal);
                            const useHistCache = historical && !hasExtraContext;
                            const cached = useHistCache
                                ? await this.getHistoricalCache<ChoiceResult>(guild, historicalChoiceCacheKey(guild, historical, settings.model, verification, item.definition, digest))
                                : null;
                            if (cached) results.set(item.id, cached);
                            else misses.push(item);
                        }
                        if (misses.length > 0) {
                            for (const chunk of chunkChoiceTextBatch(submittedText, settings.model, misses, verification, undefined, undefined, textExtras)) {
                                checkEvaluationControl(deadline, signal);
                                if (chunk.length === 1) {
                                    const item = chunk[0]!;
                                    const built = makeChoiceTextRequest(submittedText, settings.model, item.definition, verification, textExtras);
                                    const r = await this.executeJevCall(
                                        guild,
                                        settings.model,
                                        'exact',
                                        verification,
                                        purpose,
                                        correlationId,
                                        { ruleIds: [item.id], analysisKind: 'text', batchSize: 1, questionCount: 1, longContextEnabled, signal },
                                        options => this.jev.executeBatch(built.body, options, data => parseChoiceResult(data, settings.model, built.request.questions)),
                                    );
                                    inputTokens += r.inputTokens;
                                    if (historical && !hasExtraContext) {
                                        await this.putHistoricalCache(guild, historicalChoiceCacheKey(guild, historical, settings.model, verification, item.definition, digest), r);
                                    }
                                    results.set(item.id, r);
                                } else {
                                    const built = makeBatchedChoiceTextRequest(submittedText, settings.model, chunk, verification, textExtras);
                                    const batched = await this.executeJevCall(
                                        guild,
                                        settings.model,
                                        'exact',
                                        verification,
                                        purpose,
                                        correlationId,
                                        { ruleIds: chunk.map(i => i.id), analysisKind: 'text', batchSize: chunk.length, questionCount: built.questionCount, longContextEnabled, signal },
                                        options => this.jev.executeBatch(built.body, options, data => parseBatchedChoiceResult(data, settings.model, built.request.questions, chunk, built.keyMap)),
                                    );
                                    inputTokens += batched.inputTokens;
                                    for (const item of chunk) {
                                        const r = batched.results[item.id]!;
                                        if (historical && !hasExtraContext) {
                                            await this.putHistoricalCache(guild, historicalChoiceCacheKey(guild, historical, settings.model, verification, item.definition, digest), r);
                                        }
                                        results.set(item.id, r);
                                    }
                                }
                                checkEvaluationControl(deadline, signal);
                            }
                        }
                        return results;
                    };

                    const pass1Results = await runChoiceTextChunks(choicePlans.map(p => ({ id: p.rule.id, definition: p.definition })), false);
                    const needsVerification: Array<{ plan: (typeof choicePlans)[number]; evidence: ChoiceEvidence }> = [];
                    for (const plan of choicePlans) {
                        const first = pass1Results.get(plan.rule.id)!;
                        const selectedCategory = plan.definition.categories.find(c => c.key === first.choice)!;
                        const effectiveFloor = Math.max(plan.rule.threshold, selectedCategory.threshold, settings.thresholds[selectedCategory.action]);
                        const evidence = choiceEligibility(first, plan.definition, effectiveFloor, plan.confidenceGate);
                        evidence.decision = {
                            ruleRevision: plan.rule.revision,
                            effectiveThreshold: effectiveFloor,
                            confidenceGate: plan.confidenceGate,
                            action: selectedCategory.action,
                            reviewChannelId: selectedCategory.reviewChannelId,
                            priority: plan.rule.priority,
                            automatic: plan.rule.automatic,
                            secondVerification: plan.rule.secondVerification || isSevere(plan.rule.action) || isSevere(selectedCategory.action),
                            deleteMessage: selectedCategory.deleteMessage,
                            timeoutSeconds: selectedCategory.timeoutSeconds,
                            approvalFingerprint: plan.rule.approval?.fingerprint ?? null,
                        };
                        plan.match.choice = evidence;
                        plan.match.probability = first.probabilities[first.choice]!;
                        plan.match.model = first.model;
                        if (evidence.eligible && (plan.rule.secondVerification || isSevere(plan.rule.action) || isSevere(selectedCategory.action))) {
                            needsVerification.push({ plan, evidence });
                        }
                    }
                    if (needsVerification.length > 0) {
                        const pass2Results = await runChoiceTextChunks(needsVerification.map(e => ({ id: e.plan.rule.id, definition: e.plan.definition })), true);
                        for (const entry of needsVerification) {
                            const second = pass2Results.get(entry.plan.rule.id)!;
                            const secondCat = entry.plan.definition.categories.find(c => c.key === second.choice)!;
                            const secondFloor = Math.max(entry.plan.rule.threshold, secondCat.threshold, settings.thresholds[secondCat.action]);
                            const secondEv = choiceEligibility(second, entry.plan.definition, secondFloor, entry.plan.confidenceGate);
                            const agreed = secondEv.eligible && secondEv.choice === entry.evidence.choice;
                            entry.plan.match.verified = agreed;
                            if (agreed) {
                                const secondProb = second.probabilities[second.choice]!;
                                entry.plan.match.probability = Math.min(entry.plan.match.probability ?? secondProb, secondProb);
                            } else {
                                entry.evidence.eligible = false;
                                entry.evidence.blockedReasons.push('verification_conflict');
                            }
                        }
                    }
                }
            }
        }
        catch (e) {
            for (const m of matches) {
                if (m.text)
                    Object.assign(m.text, { eligible: false, status: 'insufficient_evidence', blockedReasons: ['evaluation_failed'] });
                if (m.score)
                    Object.assign(m.score, { eligible: false, blockedReasons: ['evaluation_failed'] });
                if (m.choice)
                    Object.assign(m.choice, { eligible: false, blockedReasons: ['evaluation_failed'] });
            }
            throw new EvaluationFailure(e, matches, inputTokens, 0);
        }
        finally {
            if (isTest) this.textTestInFlight--;
            else this.textModerationInFlight--;
        }
        orderedMatches.sort((a, b) => a.order - b.order);
        return { matches: orderedMatches.map(m => m.match), inputTokens, hashComparisons: 0 };
    }
    async evaluateMultimodal(
        guild: string,
        attachments: readonly { attachmentId: string; image: NormalizedImage }[],
        rules: Rule[],
        images: ReferenceImage[],
        settings: Settings,
        purpose: Purpose = 'moderation',
        transientContext?: TransientMessageContext,
        control?: EvaluationControl,
    ): Promise<{
        matches: Match[];
        inputTokens: number;
        hashComparisons: number;
    }> {
        assert(Array.isArray(attachments) && attachments.length <= MULTIMODAL_LIMITS.maxAttachments, 'multimodal_attachment_limit');
        const correlationId = randomUUID();
        const matches: Match[] = [];
        const orderedMatches: Array<{ ruleOrder: number; refOrder: number; match: Match }> = [];
        const recordMatch = (ruleOrder: number, refOrder: number, match: Match) => {
            orderedMatches.push({ ruleOrder, refOrder, match });
            matches.push(match);
        };
        let inputTokens = 0;
        let hashComparisons = 0;
        const deadline = control?.deadline ?? Date.now() + 120000;
        const signal = control?.signal;
        const isTestPurpose = purpose === 'rule_test' || purpose === 'model_migration_test';
        const allowScore = settings.scoreRulesEnabled === true || isTestPurpose;
        const allowChoice = settings.choiceRulesEnabled === true || isTestPurpose;
        const allowText = settings.textModerationEnabled === true || isTestPurpose;
        const longContextEnabled = settings.longContextEnabled === true;

        const resolvedTransient = this.resolveTransientContext(
            guild,
            settings,
            purpose,
            transientContext,
            settings.multimodalStateEnabled === true,
        );
        const effectivePostingContext = resolvedTransient.postingContext;
        const effectiveEmbeds = resolvedTransient.embeds;
        const effectiveRepliedTo = resolvedTransient.repliedTo;
        const exemplarCache = new Map<string, { bytes: Buffer; sha256: string }>();

        try {
            checkEvaluationControl(deadline, signal);

            const contentRules = rules.filter(r => r.guildId === guild && r.enabled && r.type === 'content');
            assert(contentRules.length <= CONTENT_LIMITS.rules, 'content_active_rule_limit', 503);
            assert(
                contentRules.reduce(
                    (n, r) => n + CONTENT_BASE_QUESTIONS_PER_RULE + parseContent(r.content).supporting.length + (effectiveLocalize(r, settings) ? 1 : 0),
                    0,
                ) <= CONTENT_LIMITS.questions,
                'content_question_limit',
                503,
            );
            const scoreRules = rules.filter(r => r.guildId === guild && r.enabled && r.type === 'score' && allowScore && (r.score?.modality !== 'text' || allowText));
            assert(scoreRules.length <= SCORE_LIMITS.maxRules, 'score_active_rule_limit', 503);
            const choiceRules = rules.filter(r => r.guildId === guild && r.enabled && r.type === 'choice' && allowChoice && (r.choice?.modality !== 'text' || allowText));
            assert(choiceRules.length <= CHOICE_LIMITS.maxRules, 'choice_active_rule_limit', 503);
            const textRules = rules.filter(r => r.guildId === guild && r.enabled && r.type === 'text' && allowText);
            assert(textRules.length <= TEXT_LIMITS.rules, 'text_active_rule_limit', 503);

            const hasPostingText = typeof effectivePostingContext === 'string' && effectivePostingContext.trim().length > 0;
            const hasEmbeds = Boolean(effectiveEmbeds?.length);
            const hasAnyVisualOrContext = attachments.length > 0 || hasEmbeds || hasPostingText;
            if (!hasAnyVisualOrContext) {
                return { matches: [], inputTokens: 0, hashComparisons: 0 };
            }

            const mmAttachments: MultimodalAttachment[] = attachments.map(a => ({
                attachmentId: a.attachmentId,
                bytes: a.image.bytes,
                sha256: a.image.sha256,
            }));
            const primaryAttachmentId = attachments.length === 1 ? attachments[0]!.attachmentId : 'multimodal';
            const compositeSampleSha256 = attachments.length === 1
                ? attachments[0]!.image.sha256
                : attachments.length > 1
                    ? createHash('sha256').update(canonicalJson(attachments.map(a => a.image.sha256))).digest('hex')
                    : (embedDigest(effectiveEmbeds) ?? textDigest(effectivePostingContext));
            const normalizationVersion = attachments.length > 0
                ? (attachments[0]!.image.hashVersion ?? NORMALIZATION_HASH_VERSION)
                : 'utf8-exact-v1';
            const contextSha256 = typeof effectivePostingContext === 'string'
                ? createHash('sha256').update(effectivePostingContext).digest('hex')
                : null;
            const postingDigest = textDigest(effectivePostingContext);

            interface ContentItemMeta {
                kind: 'content';
                batchId: string;
                rule: Rule;
                ruleOrder: number;
                definition: ContentDefinition;
                floor: number;
                policyFingerprint: string;
                localize: boolean;
                confidenceGate: number | null;
                exemplars: ResolvedExemplar[];
            }
            interface ScoreItemMeta {
                kind: 'score';
                batchId: string;
                rule: Rule;
                ruleOrder: number;
                definition: ScoreDefinition;
                policyFingerprint: string;
                confidenceGate: number | null;
                exemplars: ResolvedExemplar[];
            }
            interface ChoiceItemMeta {
                kind: 'choice';
                batchId: string;
                rule: Rule;
                ruleOrder: number;
                definition: ChoiceDefinition;
                policyFingerprint: string;
                confidenceGate: number | null;
                exemplars: ResolvedExemplar[];
            }
            interface TextItemMeta {
                kind: 'text';
                batchId: string;
                rule: Rule;
                ruleOrder: number;
                definition: TextDefinition;
                floor: number;
                policyFingerprint: string;
                confidenceGate: number | null;
            }
            interface RefDep {
                rule: Rule;
                ref: ReferenceImage;
                floor: number;
                policyFingerprint: string;
                ruleOrder: number;
                refOrder: number;
                localize: boolean;
            }
            interface RefItemMeta {
                kind: 'reference';
                batchId: string;
                ref: ReferenceImage;
                mode: Rule['mode'];
                localize: boolean;
                exemplars: ResolvedExemplar[];
                bytes: Buffer;
                refSha256: string;
                deps: RefDep[];
            }
            type AnyItemMeta = ContentItemMeta | ScoreItemMeta | ChoiceItemMeta | TextItemMeta | RefItemMeta;

            const itemMetas = new Map<string, AnyItemMeta>();
            const batchItems: MultimodalBatchItem[] = [];
            const refPairs = new Map<string, Omit<RefItemMeta, 'bytes' | 'refSha256'>>();

            // Phase 1: zero-cost any_image + exact_hash across all attachments, and plan unified multimodal items.
            for (let ruleOrder = 0; ruleOrder < rules.length; ruleOrder++) {
                const rule = rules[ruleOrder]!;
                if (rule.guildId !== guild || !rule.enabled) continue;
                checkEvaluationControl(deadline, signal);
                if (rule.mode === 'semantic' && !settings.semanticEnabled) continue;

                if (rule.type === 'any_image') {
                    if (settings.anyImageEnabled && attachments.length > 0) {
                        for (let i = 0; i < attachments.length; i++) {
                            recordMatch(ruleOrder, i, {
                                provenance: 'any_image',
                                ruleId: rule.id,
                                referenceId: null,
                                probability: 1,
                                verified: true,
                                model: settings.model,
                                attachmentId: attachments[i]!.attachmentId,
                            });
                        }
                    }
                    continue;
                }

                if (rule.type === 'content') {
                    const definition = parseContent(rule.content);
                    const exemplars = await this.loadRuleExemplars(guild, rule, images, settings, exemplarCache);
                    const localize = effectiveLocalize(rule, settings) && attachments.length > 0;
                    const batchId = `content:${rule.id}`;
                    const meta: ContentItemMeta = {
                        kind: 'content',
                        batchId,
                        rule,
                        ruleOrder,
                        definition,
                        floor: effectiveThreshold(rule, settings),
                        policyFingerprint: fingerprint(rule, images, settings),
                        localize,
                        confidenceGate: effectiveConfidenceGate(rule, settings),
                        exemplars,
                    };
                    itemMetas.set(batchId, meta);
                    batchItems.push({
                        id: batchId,
                        kind: 'content',
                        definition,
                        ...(localize ? { localize: true } : {}),
                        ...(exemplars.length > 0 ? { exemplars } : {}),
                    });
                    continue;
                }

                if (rule.type === 'score') {
                    if (!allowScore) continue;
                    const definition = parseScore(rule.score);
                    if (definition.modality === 'text' && (!allowText || (!hasPostingText && !hasEmbeds))) continue;
                    if (definition.modality === 'image' && attachments.length === 0 && !hasEmbeds) continue;
                    const exemplars = definition.modality === 'image'
                        ? await this.loadRuleExemplars(guild, rule, images, settings, exemplarCache)
                        : [];
                    const batchId = `score:${rule.id}`;
                    itemMetas.set(batchId, {
                        kind: 'score',
                        batchId,
                        rule,
                        ruleOrder,
                        definition,
                        policyFingerprint: fingerprint(rule, images, settings),
                        confidenceGate: effectiveConfidenceGate(rule, settings),
                        exemplars,
                    });
                    batchItems.push({
                        id: batchId,
                        kind: 'score',
                        definition,
                        ...(exemplars.length > 0 ? { exemplars } : {}),
                    });
                    continue;
                }

                if (rule.type === 'choice') {
                    if (!allowChoice) continue;
                    const definition = parseChoice(rule.choice);
                    if (definition.modality === 'text' && (!allowText || (!hasPostingText && !hasEmbeds))) continue;
                    if (definition.modality === 'image' && attachments.length === 0 && !hasEmbeds) continue;
                    const exemplars = definition.modality === 'image'
                        ? await this.loadRuleExemplars(guild, rule, images, settings, exemplarCache)
                        : [];
                    const batchId = `choice:${rule.id}`;
                    itemMetas.set(batchId, {
                        kind: 'choice',
                        batchId,
                        rule,
                        ruleOrder,
                        definition,
                        policyFingerprint: fingerprint(rule, images, settings),
                        confidenceGate: effectiveConfidenceGate(rule, settings),
                        exemplars,
                    });
                    batchItems.push({
                        id: batchId,
                        kind: 'choice',
                        definition,
                        ...(exemplars.length > 0 ? { exemplars } : {}),
                    });
                    continue;
                }

                if (rule.type === 'text') {
                    if (!allowText || (!hasPostingText && !hasEmbeds)) continue;
                    const definition = parseText(rule.text);
                    if (!definition.configured) continue;
                    const batchId = `text:${rule.id}`;
                    itemMetas.set(batchId, {
                        kind: 'text',
                        batchId,
                        rule,
                        ruleOrder,
                        definition,
                        floor: effectiveThreshold(rule, settings),
                        policyFingerprint: fingerprint(rule, images, settings),
                        confidenceGate: effectiveConfidenceGate(rule, settings),
                    });
                    batchItems.push({ id: batchId, kind: 'text', definition });
                    continue;
                }

                // Reference rules (individual / group / any_match) require at least one submitted attachment.
                if (attachments.length === 0) continue;
                const refs = referencesFor(rule, images);
                assert(refs.length <= 250, 'reference_comparison_limit');
                const exemplars = await this.loadRuleExemplars(guild, rule, images, settings, exemplarCache);
                const exKey = exemplars.length > 0
                    ? ':ex:' + createHash('sha256').update(canonicalJson(exemplars.map(e => [e.imageId, e.sha256, e.label, e.note ?? null]))).digest('hex').slice(0, 16)
                    : '';
                const policyFingerprint = fingerprint(rule, images, settings);
                const floor = effectiveThreshold(rule, settings);
                const localize = effectiveLocalize(rule, settings);
                for (let refOrder = 0; refOrder < refs.length; refOrder++) {
                    checkEvaluationControl(deadline, signal);
                    const ref = refs[refOrder]!;
                    let exactMatched = false;
                    for (const att of attachments) {
                        if (
                            att.image.hashVersion === NORMALIZATION_HASH_VERSION
                            && att.image.hashVersion === ref.hashVersion
                            && /^[a-f0-9]{64}$/.test(att.image.sha256)
                            && att.image.sha256 === ref.sha256
                        ) {
                            recordMatch(ruleOrder, refOrder, {
                                referenceRevision: ref.revision,
                                policyFingerprint,
                                provenance: 'exact_hash',
                                ruleId: rule.id,
                                referenceId: ref.id,
                                hashVersion: att.image.hashVersion,
                                probability: null,
                                model: null,
                                verified: false,
                                attachmentId: att.attachmentId,
                            });
                            hashComparisons++;
                            exactMatched = true;
                        }
                    }
                    if (exactMatched) continue;
                    const batchId = `ref:${ref.id}:${rule.mode}${exKey}`;
                    let pair = refPairs.get(batchId);
                    if (!pair) {
                        pair = { kind: 'reference', batchId, ref, mode: rule.mode, localize, exemplars, deps: [] };
                        refPairs.set(batchId, pair);
                    } else if (localize) {
                        pair.localize = true;
                    }
                    pair.deps.push({ rule, ref, floor, policyFingerprint, ruleOrder, refOrder, localize });
                }
            }

            // Load reference bytes for any non-exact reference pairs and enqueue them in the unified multimodal batch.
            if (refPairs.size > 0) {
                const bytesByKey = new Map<string, { bytes: Buffer; sha256: string }>();
                for (const pair of refPairs.values()) {
                    checkEvaluationControl(deadline, signal);
                    let loaded = bytesByKey.get(pair.ref.objectKey);
                    if (!loaded) {
                        const bytes = await this.objects.get(guild, pair.ref.objectKey);
                        loaded = { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
                        bytesByKey.set(pair.ref.objectKey, loaded);
                    }
                    const fullMeta: RefItemMeta = { ...pair, bytes: loaded.bytes, refSha256: loaded.sha256 };
                    itemMetas.set(pair.batchId, fullMeta);
                    batchItems.push({
                        id: pair.batchId,
                        kind: 'reference',
                        referenceBytes: loaded.bytes,
                        referenceSha256: loaded.sha256,
                        mode: pair.mode,
                        ...(pair.localize ? { localize: true } : {}),
                        ...(pair.exemplars.length > 0 ? { exemplars: pair.exemplars } : {}),
                    });
                }
            }

            // Phase 2: execute unified multimodal batch (pass 1) and selective second verification (pass 2).
            if (batchItems.length > 0) {
                const effectiveCtx: TransientMessageContext = {
                    ...(typeof effectivePostingContext === 'string' && effectivePostingContext.length > 0 ? { postingContext: effectivePostingContext } : {}),
                    ...(effectiveEmbeds?.length ? { embeds: effectiveEmbeds } : {}),
                    ...(effectiveRepliedTo ? { repliedTo: effectiveRepliedTo } : {}),
                };
                const runMultimodalChunks = async (items: MultimodalBatchItem[], verification: boolean) => {
                    const out = new Map<string, ReturnType<typeof parseMultimodalBatchResult>['results'][string]>();
                    for (const chunk of chunkMultimodalBatch(items)) {
                        checkEvaluationControl(deadline, signal);
                        const chunkRuleIds = [...new Set(chunk.flatMap(item => {
                            const meta = itemMetas.get(item.id)!;
                            return meta.kind === 'reference' ? meta.deps.map(d => d.rule.id) : [meta.rule.id];
                        }))];
                        const built = makeMultimodalBatchRequest(
                            mmAttachments,
                            settings.model,
                            chunk,
                            effectiveCtx,
                            { verification, longContextEnabled },
                        );
                        const batched = await this.executeJevCall(
                            guild,
                            settings.model,
                            'exact',
                            verification,
                            purpose,
                            correlationId,
                            {
                                ruleIds: chunkRuleIds,
                                analysisKind: 'multimodal',
                                batchSize: chunk.length,
                                questionCount: built.questionCount,
                                longContextEnabled,
                                signal,
                            },
                            options => this.jev.executeBatch(
                                built.body,
                                options,
                                data => parseMultimodalBatchResult(data, settings.model, built.request.questions, chunk, built.keyMap),
                            ),
                        );
                        inputTokens += batched.inputTokens;
                        for (const item of chunk) {
                            out.set(item.id, batched.results[item.id]!);
                        }
                        checkEvaluationControl(deadline, signal);
                    }
                    return out;
                };

                const pass1 = await runMultimodalChunks(batchItems, false);

                type VerifyEntry =
                    | { kind: 'content'; item: MultimodalBatchItem; meta: ContentItemMeta; evidence: ContentEvidence; match: Match }
                    | { kind: 'score'; item: MultimodalBatchItem; meta: ScoreItemMeta; evidence: ScoreEvidence; match: Match; effectiveFloor: number }
                    | { kind: 'choice'; item: MultimodalBatchItem; meta: ChoiceItemMeta; evidence: ChoiceEvidence; match: Match }
                    | { kind: 'text'; item: MultimodalBatchItem; meta: TextItemMeta; evidence: TextEvidence; match: Match }
                    | { kind: 'reference'; item: MultimodalBatchItem; meta: RefItemMeta; first: JevResult; verifyDeps: RefDep[] };

                const needsVerification: VerifyEntry[] = [];

                for (const item of batchItems) {
                    const meta = itemMetas.get(item.id)!;
                    const entry = pass1.get(item.id)!;

                    if (meta.kind === 'content' && entry.kind === 'content') {
                        const first = entry.result;
                        const gate = contentEligibility(first, meta.definition, meta.floor, 0.5, meta.confidenceGate);
                        const boxes = meta.localize && first.box
                            ? toValidatedBoxes(first.box, sanitizeBoxLabel(meta.rule.name, meta.definition.preset))
                            : undefined;
                        const evidence: ContentEvidence = {
                            decision: {
                                ruleRevision: meta.rule.revision,
                                ruleThreshold: meta.rule.threshold,
                                actionFloor: settings.thresholds[meta.rule.action],
                                effectiveThreshold: meta.floor,
                                action: meta.rule.action,
                                priority: meta.rule.priority,
                                automatic: meta.rule.automatic,
                                secondVerification: meta.rule.secondVerification || isSevere(meta.rule.action),
                                deleteMessage: meta.rule.deleteMessage,
                                timeoutSeconds: meta.rule.timeoutSeconds,
                                approvalFingerprint: meta.rule.approval?.fingerprint ?? null,
                                globalEnforcement: settings.enforcement,
                                highImpactEnabled: settings.highImpactEnabled,
                                contextEnabled: settings.contentMessageContext === true || settings.multimodalStateEnabled === true,
                                uncertain: settings.uncertain,
                            },
                            definition: meta.definition,
                            promptVersion: CONTENT_VERSION,
                            correlationId,
                            contextSource: meta.definition.contextSource,
                            contextSha256,
                            sampleSha256: compositeSampleSha256,
                            normalizationVersion,
                            readability: first.readability,
                            ...(first.readabilityConfidence !== undefined ? { readabilityConfidence: first.readabilityConfidence } : {}),
                            ...(first.readabilityProbabilities !== undefined ? { readabilityProbabilities: first.readabilityProbabilities } : {}),
                            context: first.context,
                            ...(first.contextConfidence !== undefined ? { contextConfidence: first.contextConfidence } : {}),
                            ...(first.contextProbabilities !== undefined ? { contextProbabilities: first.contextProbabilities } : {}),
                            ...(boxes ? { boxes } : {}),
                            promotionProbability: first.promotionProbability,
                            depictedProbability: first.depictedProbability,
                            signals: first.signals,
                            ...gate,
                        };
                        const match: Match = {
                            provenance: 'content',
                            ruleId: meta.rule.id,
                            referenceId: null,
                            probability: first.probability,
                            verified: false,
                            model: first.model,
                            attachmentId: primaryAttachmentId,
                            policyFingerprint: meta.policyFingerprint,
                            content: evidence,
                            ...(boxes ? { boxes } : {}),
                        };
                        recordMatch(meta.ruleOrder, 0, match);
                        if (gate.eligible && (meta.rule.secondVerification || isSevere(meta.rule.action))) {
                            needsVerification.push({
                                kind: 'content',
                                item: { id: item.id, kind: 'content', definition: meta.definition, ...(meta.exemplars.length > 0 ? { exemplars: meta.exemplars } : {}) },
                                meta,
                                evidence,
                                match,
                            });
                        }
                    } else if (meta.kind === 'score' && entry.kind === 'score') {
                        const first = entry.result;
                        const selectedLevel = selectScoreLevel(first.score, meta.definition);
                        const effectiveFloor = Math.max(meta.rule.threshold, settings.thresholds[selectedLevel.action]);
                        const evidence = scoreEligibility(first, meta.definition, effectiveFloor, meta.confidenceGate);
                        evidence.decision = {
                            ruleRevision: meta.rule.revision,
                            effectiveThreshold: effectiveFloor,
                            confidenceGate: meta.confidenceGate,
                            action: selectedLevel.action,
                            priority: meta.rule.priority,
                            automatic: meta.rule.automatic,
                            secondVerification: meta.rule.secondVerification || isSevere(meta.rule.action) || isSevere(selectedLevel.action),
                            deleteMessage: selectedLevel.deleteMessage,
                            timeoutSeconds: selectedLevel.timeoutSeconds,
                            approvalFingerprint: meta.rule.approval?.fingerprint ?? null,
                        };
                        const prob = scoreMatchProbability(first, meta.definition, selectedLevel);
                        const match: Match = {
                            provenance: 'score',
                            ruleId: meta.rule.id,
                            referenceId: null,
                            probability: prob,
                            verified: false,
                            model: first.model,
                            attachmentId: meta.definition.modality === 'text' ? 'text' : primaryAttachmentId,
                            policyFingerprint: meta.policyFingerprint,
                            score: evidence,
                        };
                        recordMatch(meta.ruleOrder, 0, match);
                        if (evidence.eligible && (meta.rule.secondVerification || isSevere(meta.rule.action) || isSevere(selectedLevel.action))) {
                            needsVerification.push({ kind: 'score', item, meta, evidence, match, effectiveFloor });
                        }
                    } else if (meta.kind === 'choice' && entry.kind === 'choice') {
                        const first = entry.result;
                        const selectedCategory = meta.definition.categories.find(c => c.key === first.choice)!;
                        const effectiveFloor = Math.max(meta.rule.threshold, selectedCategory.threshold, settings.thresholds[selectedCategory.action]);
                        const evidence = choiceEligibility(first, meta.definition, effectiveFloor, meta.confidenceGate);
                        evidence.decision = {
                            ruleRevision: meta.rule.revision,
                            effectiveThreshold: effectiveFloor,
                            confidenceGate: meta.confidenceGate,
                            action: selectedCategory.action,
                            reviewChannelId: selectedCategory.reviewChannelId,
                            priority: meta.rule.priority,
                            automatic: meta.rule.automatic,
                            secondVerification: meta.rule.secondVerification || isSevere(meta.rule.action) || isSevere(selectedCategory.action),
                            deleteMessage: selectedCategory.deleteMessage,
                            timeoutSeconds: selectedCategory.timeoutSeconds,
                            approvalFingerprint: meta.rule.approval?.fingerprint ?? null,
                        };
                        const prob = first.probabilities[first.choice]!;
                        const match: Match = {
                            provenance: 'choice',
                            ruleId: meta.rule.id,
                            referenceId: null,
                            probability: prob,
                            verified: false,
                            model: first.model,
                            attachmentId: meta.definition.modality === 'text' ? 'text' : primaryAttachmentId,
                            policyFingerprint: meta.policyFingerprint,
                            choice: evidence,
                        };
                        recordMatch(meta.ruleOrder, 0, match);
                        if (evidence.eligible && (meta.rule.secondVerification || isSevere(meta.rule.action) || isSevere(selectedCategory.action))) {
                            needsVerification.push({ kind: 'choice', item, meta, evidence, match });
                        }
                    } else if (meta.kind === 'text' && entry.kind === 'text') {
                        const first = entry.result;
                        const gate = textEligibility(first, meta.definition, meta.floor, meta.confidenceGate);
                        const evidence: TextEvidence = {
                            modality: 'text',
                            promptVersion: TEXT_VERSION,
                            definition: meta.definition,
                            sampleSha256: postingDigest,
                            correlationId,
                            normalizationVersion: 'utf8-exact-v1',
                            decision: {
                                ruleRevision: meta.rule.revision,
                                ruleThreshold: meta.rule.threshold,
                                actionFloor: settings.thresholds[meta.rule.action],
                                effectiveThreshold: meta.floor,
                                approvalFingerprint: meta.rule.approval?.fingerprint ?? null,
                            },
                            ...gate,
                            context: first.context,
                            ...(first.contextConfidence !== undefined ? { contextConfidence: first.contextConfidence } : {}),
                            ...(first.contextProbabilities !== undefined ? { contextProbabilities: first.contextProbabilities } : {}),
                            promotionProbability: first.promotionProbability,
                            sufficientProbability: first.sufficientProbability,
                        };
                        const match: Match = {
                            ruleId: meta.rule.id,
                            referenceId: null,
                            provenance: 'text',
                            probability: first.probability,
                            verified: false,
                            model: first.model,
                            attachmentId: 'text',
                            policyFingerprint: meta.policyFingerprint,
                            text: evidence,
                        };
                        recordMatch(meta.ruleOrder, 0, match);
                        if (gate.eligible && (meta.rule.secondVerification || isSevere(meta.rule.action))) {
                            needsVerification.push({ kind: 'text', item, meta, evidence, match });
                        }
                    } else if (meta.kind === 'reference' && entry.kind === 'reference') {
                        const first = entry.result;
                        const verifyDeps: RefDep[] = [];
                        for (const dep of meta.deps) {
                            if (first.probability >= dep.floor && (dep.rule.secondVerification || isSevere(dep.rule.action))) {
                                verifyDeps.push(dep);
                            } else {
                                const boxes = dep.localize && first.box
                                    ? toValidatedBoxes(first.box, sanitizeBoxLabel(dep.ref.name, 'reference'))
                                    : undefined;
                                recordMatch(dep.ruleOrder, dep.refOrder, {
                                    referenceRevision: dep.ref.revision,
                                    policyFingerprint: dep.policyFingerprint,
                                    provenance: 'jev',
                                    ruleId: dep.rule.id,
                                    referenceId: dep.ref.id,
                                    probability: first.probability,
                                    verified: false,
                                    model: first.model,
                                    attachmentId: primaryAttachmentId,
                                    ...(boxes ? { boxes } : {}),
                                });
                            }
                        }
                        if (verifyDeps.length > 0) {
                            needsVerification.push({
                                kind: 'reference',
                                item: {
                                    id: item.id,
                                    kind: 'reference',
                                    referenceBytes: meta.bytes,
                                    referenceSha256: meta.refSha256,
                                    mode: meta.mode,
                                    ...(meta.exemplars.length > 0 ? { exemplars: meta.exemplars } : {}),
                                },
                                meta,
                                first,
                                verifyDeps,
                            });
                        }
                    }
                }

                if (needsVerification.length > 0) {
                    let pass2: Map<string, ReturnType<typeof parseMultimodalBatchResult>['results'][string]>;
                    try {
                        pass2 = await runMultimodalChunks(needsVerification.map(v => v.item), true);
                    } catch (error) {
                        for (const v of needsVerification) {
                            if (v.kind === 'content') {
                                v.evidence.eligible = false;
                                v.evidence.status = 'insufficient_evidence';
                                v.evidence.blockedReasons.push('verification_failed');
                            } else if (v.kind === 'score' || v.kind === 'choice') {
                                v.evidence.eligible = false;
                                v.evidence.blockedReasons.push('verification_failed');
                            } else if (v.kind === 'text') {
                                v.evidence.eligible = false;
                                v.evidence.status = 'insufficient_evidence';
                                v.evidence.blockedReasons.push('verification_failed');
                            }
                        }
                        throw error;
                    }

                    for (const v of needsVerification) {
                        const res = pass2.get(v.item.id)!;
                        if (v.kind === 'content' && res.kind === 'content') {
                            const second = res.result;
                            const secondGate = contentEligibility(second, v.meta.definition, v.meta.floor, 0.5, v.meta.confidenceGate);
                            v.evidence.verification = {
                                probability: second.probability,
                                eligible: secondGate.eligible,
                                readability: second.readability,
                                context: second.context,
                                promotionProbability: second.promotionProbability,
                                depictedProbability: second.depictedProbability,
                                signals: second.signals,
                                blockedReasons: secondGate.blockedReasons,
                            };
                            v.match.verified = secondGate.eligible;
                            if (!v.match.verified) {
                                v.evidence.eligible = false;
                                v.evidence.status = 'insufficient_evidence';
                                v.evidence.blockedReasons.push('verification_conflict');
                            }
                        } else if (v.kind === 'score' && res.kind === 'score') {
                            const second = res.result;
                            const secondLevel = selectScoreLevel(second.score, v.meta.definition);
                            const secondFloor = Math.max(v.meta.rule.threshold, settings.thresholds[secondLevel.action]);
                            const secondEv = scoreEligibility(second, v.meta.definition, secondFloor, v.meta.confidenceGate);
                            const secondTierProb = scoreMatchProbability(second, v.meta.definition, v.evidence.selectedLevel);
                            const agreed = secondEv.eligible
                                && secondEv.selectedLevel.action !== 'none'
                                && secondEv.selectedLevel.score >= v.evidence.selectedLevel.score
                                && secondTierProb >= v.effectiveFloor;
                            v.match.verified = agreed;
                            if (agreed) {
                                v.match.probability = Math.min(v.match.probability ?? secondTierProb, secondTierProb);
                            } else {
                                v.evidence.eligible = false;
                                v.evidence.blockedReasons.push('verification_conflict');
                            }
                        } else if (v.kind === 'choice' && res.kind === 'choice') {
                            const second = res.result;
                            const secondCat = v.meta.definition.categories.find(c => c.key === second.choice)!;
                            const secondFloor = Math.max(v.meta.rule.threshold, secondCat.threshold, settings.thresholds[secondCat.action]);
                            const secondEv = choiceEligibility(second, v.meta.definition, secondFloor, v.meta.confidenceGate);
                            const agreed = secondEv.eligible && secondEv.choice === v.evidence.choice;
                            v.match.verified = agreed;
                            if (agreed) {
                                const secondProb = second.probabilities[second.choice]!;
                                v.match.probability = Math.min(v.match.probability ?? secondProb, secondProb);
                            } else {
                                v.evidence.eligible = false;
                                v.evidence.blockedReasons.push('verification_conflict');
                            }
                        } else if (v.kind === 'text' && res.kind === 'text') {
                            const second = res.result;
                            const secondGate = textEligibility(second, v.meta.definition, v.meta.floor, v.meta.confidenceGate);
                            v.evidence.verification = {
                                probability: second.probability,
                                eligible: secondGate.eligible,
                                context: second.context,
                                promotionProbability: second.promotionProbability,
                                sufficientProbability: second.sufficientProbability,
                            };
                            v.match.verified = secondGate.eligible;
                            if (!secondGate.eligible) {
                                Object.assign(v.evidence, { eligible: false, status: 'insufficient_evidence', blockedReasons: ['verification_conflict'] });
                            }
                        } else if (v.kind === 'reference' && res.kind === 'reference') {
                            const second = res.result;
                            for (const dep of v.verifyDeps) {
                                const p = Math.min(v.first.probability, second.probability);
                                const verified = second.probability >= dep.floor;
                                const boxes = dep.localize && v.first.box
                                    ? toValidatedBoxes(v.first.box, sanitizeBoxLabel(dep.ref.name, 'reference'))
                                    : undefined;
                                recordMatch(dep.ruleOrder, dep.refOrder, {
                                    referenceRevision: dep.ref.revision,
                                    policyFingerprint: dep.policyFingerprint,
                                    provenance: 'jev',
                                    ruleId: dep.rule.id,
                                    referenceId: dep.ref.id,
                                    probability: p,
                                    verified,
                                    model: v.first.model,
                                    attachmentId: primaryAttachmentId,
                                    ...(boxes ? { boxes } : {}),
                                });
                            }
                        }
                    }
                }
            }
        } catch (error) {
            throw new EvaluationFailure(error, matches, inputTokens, hashComparisons);
        }

        orderedMatches.sort((a, b) => a.ruleOrder - b.ruleOrder || a.refOrder - b.refOrder);
        return { matches: orderedMatches.map(m => m.match), inputTokens, hashComparisons };
    }
    async compareRuleModel(guild: string, actor: string, ruleId: string, options: CompareRuleModelOptions): Promise<ModelComparisonResult> {
        const rule = await this.store.get<Rule>('rules', guild, ruleId);
        assert(rule, 'rule_not_found', 404);
        assert(typeof options.targetModel === 'string' && options.targetModel.trim().length > 0, 'invalid_target_model');
        const targetModel = options.targetModel.trim();
        assert(/^jev-\d+\.\d+\.\d+$/.test(targetModel), 'pin_versioned_jev_model');
        assert(isKnownJevModel(targetModel), 'unsupported_jev_model');
        const targetSpec = getJevModel(targetModel);
        const textModality = isTextModalityRule(rule);
        if (textModality) {
            assert(options.sample.kind === 'text', 'text_rule_requires_text_sample');
            assert(targetSpec?.supportsText && TEXT_MODELS.includes(targetModel), 'unsupported_text_model');
        } else {
            assert(options.sample.kind === 'image', 'text_sample_requires_text_rule');
            if (rule.type === 'content' || rule.type === 'score' || rule.type === 'choice') {
                assert(targetSpec?.supportsImages && CONTENT_MODELS.includes(targetModel), 'unsupported_content_model');
            } else {
                assert(targetSpec?.supportsImages, 'unsupported_image_model');
            }
        }
        if (rule.type === 'score') {
            assert(jevModelSupportsPrimitive(targetModel, 'score'), 'unsupported_jev_model');
        }
        if (rule.type === 'choice') {
            assert(jevModelSupportsPrimitive(targetModel, 'choice'), 'unsupported_jev_model');
        }
        if (rule.localize === true) {
            assert(jevModelSupportsPrimitive(targetModel, 'box'), 'box_localization_unsupported_by_model');
        }
        const recordCalibration = options.recordCalibration === true;
        if (recordCalibration) {
            assert(typeof options.expected === 'boolean', 'expected_label_required_for_calibration');
        }
        const settings = (await this.store.getSettings(guild)).value;
        const images = await this.store.all<ReferenceImage>('images', guild);
        assert(rule.type !== 'any_image' || settings.anyImageEnabled, 'any_image_mode_disabled');
        assert(rule.mode !== 'semantic' || settings.semanticEnabled, 'semantic_mode_disabled');
        // Validate active routing compatibility for both models before making any provider request.
        resolveGuildJevRouting(settings, settings.model);
        resolveGuildJevRouting(settings, targetModel);

        const targetSettings: Settings = { ...settings, model: targetModel };
        const currentFingerprint = fingerprint(rule, images, settings);
        const targetFingerprint = fingerprint(rule, images, targetSettings);
        const deadline = options.deadline ?? Date.now() + 110_000;
        const signal = options.signal;
        checkEvaluationControl(deadline, signal);

        const runSide = async <T>(work: () => Promise<T>): Promise<T> => {
            for (let attempt = 0; attempt < 2; attempt++) {
                checkEvaluationControl(deadline, signal);
                try {
                    return await work();
                } catch (e) {
                    const unwrapped = e instanceof EvaluationFailure && e.cause instanceof AppError ? e.cause : e;
                    if (
                        attempt === 0
                        && unwrapped instanceof Deferred
                        && unwrapped.code === 'rate_limit_deferred'
                    ) {
                        const waitMs = unwrapped.until - Date.now();
                        if (waitMs > 0 && waitMs <= 2000 && unwrapped.until < deadline) {
                            await abortableWait(waitMs, signal);
                            continue;
                        }
                    }
                    throw unwrapped;
                }
            }
            throw new AppError('jev_unavailable', 503);
        };

        const summarizeImageSide = (
            sideResult: { matches: Match[]; inputTokens: number; hashComparisons: number },
            sideSettings: Settings,
            sideFingerprint: string,
        ): { side: ModelComparisonSide; contentMatch: Match | undefined; scoreMatch: Match | undefined; choiceMatch: Match | undefined; boxes: BoxResult[] | undefined } => {
            const exact = sideResult.matches.some(m => m.provenance === 'exact_hash');
            const contentMatch = sideResult.matches.find(m => m.provenance === 'content');
            const scoreMatch = sideResult.matches.find(m => m.provenance === 'score');
            const choiceMatch = sideResult.matches.find(m => m.provenance === 'choice');
            const boxes = contentMatch?.boxes ?? sideResult.matches.find(m => m.boxes?.length)?.boxes;

            const probability = contentMatch
                ? contentMatch.probability
                : scoreMatch
                    ? scoreMatch.probability
                    : choiceMatch
                        ? choiceMatch.probability
                        : exact
                            ? null
                            : Math.max(0, ...sideResult.matches.map(m => m.probability ?? 0));
            const thresholdApplies = !exact && rule.type !== 'any_image';
            const actionFloor = scoreMatch
                ? sideSettings.thresholds[scoreMatch.score!.selectedLevel.action]
                : choiceMatch
                    ? sideSettings.thresholds[choiceMatch.choice!.selectedCategory.action]
                    : sideSettings.thresholds[rule.action];
            const effective = !thresholdApplies
                ? null
                : scoreMatch
                    ? (scoreMatch.score!.decision?.effectiveThreshold ?? Math.max(rule.threshold, actionFloor))
                    : choiceMatch
                        ? (choiceMatch.choice!.decision?.effectiveThreshold ?? Math.max(rule.threshold, choiceMatch.choice!.selectedCategory.threshold, actionFloor))
                        : effectiveThreshold(rule, sideSettings);
            const predicted = contentMatch
                ? contentMatch.content!.eligible
                : scoreMatch
                    ? scoreMatch.score!.eligible
                    : choiceMatch
                        ? choiceMatch.choice!.eligible
                        : exact || (thresholdApplies ? probability! >= effective! : sideResult.matches.length > 0);
            const status = contentMatch
                ? contentMatch.content!.status
                : scoreMatch
                    ? scoreMatch.score!.status
                    : choiceMatch
                        ? choiceMatch.choice!.status
                        : exact
                            ? 'exact_hash'
                            : predicted
                                ? 'match'
                                : 'no_match';
            const decision = resolvePolicy([{ ...rule, enabled: true }], sideResult.matches, sideSettings, images);
            const disabledReason = rule.type === 'score' && sideSettings.scoreRulesEnabled !== true
                ? 'score_rules_disabled'
                : rule.type === 'choice' && sideSettings.choiceRulesEnabled !== true
                    ? 'choice_rules_disabled'
                    : 'not_detected';
            const policyOutcome = decision
                ? {
                    action: decision.action,
                    reason: decision.reason,
                    wouldExecute: decision.execute,
                    ...(decision.timeoutSeconds !== undefined ? { timeoutSeconds: decision.timeoutSeconds } : {}),
                    ...(decision.reviewChannelId !== undefined ? { reviewChannelId: decision.reviewChannelId } : {}),
                }
                : { action: 'none' as Action, reason: disabledReason, wouldExecute: false };
            const blockedReasons = contentMatch?.content?.blockedReasons
                ?? scoreMatch?.score?.blockedReasons
                ?? choiceMatch?.choice?.blockedReasons
                ?? [];
            return {
                contentMatch,
                scoreMatch,
                choiceMatch,
                boxes,
                side: {
                    model: sideSettings.model,
                    fingerprint: sideFingerprint,
                    probability,
                    predicted,
                    status,
                    ruleThreshold: rule.threshold,
                    actionFloor,
                    effectiveThreshold: effective,
                    thresholdApplies,
                    meetsThreshold: thresholdApplies && probability !== null && effective !== null ? probability >= effective : null,
                    inputTokens: sideResult.inputTokens,
                    hashComparisons: sideResult.hashComparisons,
                    exactHash: exact,
                    policyOutcome,
                    matches: sideResult.matches,
                    verification: contentMatch?.content?.verification ?? null,
                    blockedReasons,
                },
            };
        };

        const summarizeTextSide = (
            sideResult: { matches: Match[]; inputTokens: number; hashComparisons: number },
            sideSettings: Settings,
            sideFingerprint: string,
            rawText: unknown,
        ): { side: ModelComparisonSide; textEvidence?: TextEvidence; scoreEvidence?: ScoreEvidence; choiceEvidence?: ChoiceEvidence; sampleSha256: string } => {
            const match = sideResult.matches[0]!;
            const textEvidence = match.text;
            const scoreEvidence = match.score;
            const choiceEvidence = match.choice;
            const decision = resolvePolicy([{ ...rule, enabled: true }], sideResult.matches, sideSettings, images);
            const status = textEvidence?.status ?? scoreEvidence?.status ?? choiceEvidence?.status ?? 'not_detected';
            const predicted = textEvidence?.eligible ?? scoreEvidence?.eligible ?? choiceEvidence?.eligible ?? false;
            const blockedReasons = textEvidence?.blockedReasons ?? scoreEvidence?.blockedReasons ?? choiceEvidence?.blockedReasons ?? [];
            const actionFloor = scoreEvidence
                ? sideSettings.thresholds[scoreEvidence.selectedLevel.action]
                : choiceEvidence
                    ? sideSettings.thresholds[choiceEvidence.selectedCategory.action]
                    : sideSettings.thresholds[rule.action];
            const effective = scoreEvidence
                ? (scoreEvidence.decision?.effectiveThreshold ?? Math.max(rule.threshold, actionFloor))
                : choiceEvidence
                    ? (choiceEvidence.decision?.effectiveThreshold ?? Math.max(rule.threshold, choiceEvidence.selectedCategory.threshold, actionFloor))
                    : effectiveThreshold(rule, sideSettings);
            const fallbackReason = sideSettings.textModerationEnabled !== true
                ? 'text_moderation_disabled'
                : rule.type === 'score' && sideSettings.scoreRulesEnabled !== true
                    ? 'score_rules_disabled'
                    : rule.type === 'choice' && sideSettings.choiceRulesEnabled !== true
                        ? 'choice_rules_disabled'
                        : status;
            const policyOutcome = decision
                ? {
                    action: decision.action,
                    reason: decision.reason,
                    wouldExecute: decision.execute,
                    ...(decision.timeoutSeconds !== undefined ? { timeoutSeconds: decision.timeoutSeconds } : {}),
                    ...(decision.reviewChannelId !== undefined ? { reviewChannelId: decision.reviewChannelId } : {}),
                }
                : { action: 'none' as Action, reason: fallbackReason, wouldExecute: false };
            return {
                textEvidence,
                scoreEvidence,
                choiceEvidence,
                sampleSha256: textEvidence?.sampleSha256 ?? textDigest(rawText),
                side: {
                    model: sideSettings.model,
                    fingerprint: sideFingerprint,
                    probability: match.probability,
                    predicted,
                    status,
                    ruleThreshold: rule.threshold,
                    actionFloor,
                    effectiveThreshold: effective,
                    thresholdApplies: true,
                    meetsThreshold: match.probability !== null ? match.probability >= effective : null,
                    inputTokens: sideResult.inputTokens,
                    hashComparisons: 0,
                    exactHash: false,
                    policyOutcome,
                    matches: sideResult.matches,
                    verification: textEvidence?.verification ?? null,
                    blockedReasons,
                },
            };
        };

        let currentSide: ModelComparisonSide;
        let targetSide: ModelComparisonSide;
        let sampleSha256: string;
        let calibrationRecorded = false;
        let calibrationNote: string | null = null;

        if (textModality) {
            const sample = options.sample as { kind: 'text'; text: unknown };
            const currentResult = await runSide(() =>
                this.evaluateText(guild, sample.text, [{ ...rule, enabled: true }], images, settings, 'model_migration_test', true, { deadline, signal }),
            );
            const targetResult = await runSide(() =>
                this.evaluateText(guild, sample.text, [{ ...rule, enabled: true }], images, targetSettings, 'model_migration_test', true, { deadline, signal }),
            );
            currentSide = summarizeTextSide(currentResult, settings, currentFingerprint, sample.text).side;
            const targetSummary = summarizeTextSide(targetResult, targetSettings, targetFingerprint, sample.text);
            targetSide = targetSummary.side;
            sampleSha256 = targetSummary.sampleSha256;
            if (recordCalibration && options.expected !== undefined) {
                const trial: Calibration = {
                    ...baseRecord(guild, randomUUID()),
                    ...(targetSummary.textEvidence ? { text: targetSummary.textEvidence } : {}),
                    ...(targetSummary.scoreEvidence ? { score: targetSummary.scoreEvidence } : {}),
                    ...(targetSummary.choiceEvidence ? { choice: targetSummary.choiceEvidence } : {}),
                    ruleId,
                    fingerprint: targetFingerprint,
                    model: targetModel,
                    expected: options.expected,
                    predicted: targetSide.predicted,
                    probability: targetSide.probability,
                    provenance: 'jev',
                    sampleSha256,
                    actor,
                };
                await this.store.put('calibrations', trial, 0);
                calibrationRecorded = true;
            }
        } else {
            const sample = options.sample as { kind: 'image'; image: NormalizedImage; postingContext?: string };
            const currentResult = await runSide(() =>
                this.evaluate(guild, 'compare-current', sample.image, [{ ...rule, enabled: true }], images, settings, 'model_migration_test', sample.postingContext, { deadline, signal }),
            );
            const targetResult = await runSide(() =>
                this.evaluate(guild, 'compare-target', sample.image, [{ ...rule, enabled: true }], images, targetSettings, 'model_migration_test', sample.postingContext, { deadline, signal }),
            );
            currentSide = summarizeImageSide(currentResult, settings, currentFingerprint).side;
            const targetSummary = summarizeImageSide(targetResult, targetSettings, targetFingerprint);
            targetSide = targetSummary.side;
            sampleSha256 = sample.image.sha256;
            if (targetSide.exactHash) {
                calibrationNote = 'exact_hash: identical reference images do not count toward approval calibration. Use content rules or non-identical references.';
            }
            if (recordCalibration && options.expected !== undefined) {
                const trial: Calibration = {
                    ...(targetSummary.contentMatch?.content ? { content: targetSummary.contentMatch.content } : {}),
                    ...(targetSummary.scoreMatch?.score ? { score: targetSummary.scoreMatch.score } : {}),
                    ...(targetSummary.choiceMatch?.choice ? { choice: targetSummary.choiceMatch.choice } : {}),
                    ...(targetSummary.boxes?.length ? { boxes: targetSummary.boxes } : {}),
                    ...baseRecord(guild, randomUUID()),
                    ruleId,
                    fingerprint: targetFingerprint,
                    provenance: targetSide.exactHash ? 'exact_hash' : 'jev',
                    model: targetSide.exactHash ? null : targetModel,
                    expected: options.expected,
                    predicted: targetSide.predicted,
                    probability: targetSide.probability,
                    sampleSha256,
                    actor,
                };
                await this.store.put('calibrations', trial, 0);
                calibrationRecorded = true;
            }
        }

        const flipped = currentSide.predicted !== targetSide.predicted || currentSide.policyOutcome.action !== targetSide.policyOutcome.action;
        const probabilityDelta = currentSide.probability !== null && targetSide.probability !== null
            ? Number((targetSide.probability - currentSide.probability).toFixed(6))
            : null;
        const totalInputTokens = currentSide.inputTokens + targetSide.inputTokens;
        const targetCalibration = summarizeCalibrationReadiness(
            rule,
            images,
            targetSettings,
            await this.store.all<Calibration>('calibrations', guild),
        );

        await this.audit(guild, actor, 'rule.model_compared', ruleId, {
            currentModel: settings.model,
            targetModel,
            flipped,
            probabilityDelta,
            totalInputTokens,
            calibrationRecorded,
            expected: options.expected ?? null,
            sampleSha256,
        });

        return {
            ruleId,
            ruleType: rule.type,
            currentModel: settings.model,
            targetModel,
            current: currentSide,
            target: targetSide,
            flipped,
            probabilityDelta,
            totalInputTokens,
            targetFingerprint,
            calibrationRecorded,
            calibrationNote,
            targetCalibration,
            sampleSha256,
            expected: options.expected ?? null,
            executed: false,
        };
    }
    async testTextRule(
        guild: string,
        actor: string,
        ruleId: string,
        submitted: unknown,
        expected?: boolean,
        transientContext?: Omit<TransientMessageContext, 'postingContext'>,
    ) {
        const rule = await this.store.get<Rule>('rules', guild, ruleId);
        assert(rule && isTextModalityRule(rule), 'text_rule_not_found', 404);
        const settings = (await this.store.getSettings(guild)).value, images = await this.store.all<ReferenceImage>('images', guild);
        const result = await this.evaluateText(guild, submitted, [{ ...rule, enabled: true }], images, settings, 'rule_test', true, undefined, transientContext);
        const match = result.matches[0]!, fp = fingerprint(rule, images, settings);
        const digest = match.text?.sampleSha256 ?? textDigest(submitted);
        const status = match.text?.status ?? match.score?.status ?? match.choice?.status ?? 'not_detected';
        const predicted = match.text?.eligible ?? match.score?.eligible ?? match.choice?.eligible ?? false;
        const actionFloor = match.score
            ? settings.thresholds[match.score.selectedLevel.action]
            : match.choice
                ? settings.thresholds[match.choice.selectedCategory.action]
                : settings.thresholds[rule.action];
        const effective = match.score
            ? (match.score.decision?.effectiveThreshold ?? Math.max(rule.threshold, actionFloor))
            : match.choice
                ? (match.choice.decision?.effectiveThreshold ?? Math.max(rule.threshold, match.choice.selectedCategory.threshold, actionFloor))
                : effectiveThreshold(rule, settings);

        await this.store.put('evaluations', {
            ...baseRecord(guild, randomUUID()),
            messageId: 'test',
            channelId: 'test',
            userId: actor,
            attachmentId: 'text',
            matches: result.matches,
            outcome: status,
            error: null,
            inputTokens: result.inputTokens,
            model: settings.model,
            test: true,
        } as Evaluation, 0);
        if (expected !== undefined) {
            await this.store.put('calibrations', {
                ...baseRecord(guild, randomUUID()),
                ...(match.text ? { text: match.text } : {}),
                ...(match.score ? { score: match.score } : {}),
                ...(match.choice ? { choice: match.choice } : {}),
                ruleId,
                fingerprint: fp,
                model: settings.model,
                expected,
                predicted,
                probability: match.probability,
                provenance: 'jev',
                sampleSha256: digest,
                actor,
            } as Calibration, 0);
        }
        await this.audit(guild, actor, 'text_rule.tested', ruleId, { expected: expected ?? null, status });
        const decision = resolvePolicy([{ ...rule, enabled: true }], result.matches, settings, images);
        const fallbackReason = settings.textModerationEnabled !== true
            ? 'text_moderation_disabled'
            : rule.type === 'score' && settings.scoreRulesEnabled !== true
                ? 'score_rules_disabled'
                : rule.type === 'choice' && settings.choiceRulesEnabled !== true
                    ? 'choice_rules_disabled'
                    : status;
        return {
            ...result,
            status,
            predicted,
            probability: match.probability,
            ruleThreshold: rule.threshold,
            actionFloor,
            effectiveThreshold: effective,
            verification: match.text?.verification ?? null,
            expected: expected ?? null,
            fingerprint: fp,
            policyOutcome: decision
                ? {
                    action: decision.action,
                    reason: decision.reason,
                    wouldExecute: decision.execute,
                    ...(decision.timeoutSeconds !== undefined ? { timeoutSeconds: decision.timeoutSeconds } : {}),
                    ...(decision.reviewChannelId !== undefined ? { reviewChannelId: decision.reviewChannelId } : {}),
                }
                : { action: 'none' as Action, reason: fallbackReason, wouldExecute: false },
            executed: false,
        };
    }
    async testRule(
        guild: string,
        actor: string,
        ruleId: string,
        image: NormalizedImage,
        expected?: boolean,
        postingContext?: string,
        transientContext?: TransientMessageContext,
    ) {
        const rule = await this.store.get<Rule>('rules', guild, ruleId);
        assert(rule, 'rule_not_found', 404);
        assert(!isTextModalityRule(rule), 'text_rule_requires_text_sample');
        const images = await this.store.all<ReferenceImage>('images', guild);
        const settings = (await this.store.getSettings(guild)).value;
        assert(rule.type !== 'any_image' || settings.anyImageEnabled, 'any_image_mode_disabled');
        assert(rule.mode !== 'semantic' || settings.semanticEnabled, 'semantic_mode_disabled');
        const result = await this.evaluate(guild, 'test', image, [{ ...rule, enabled: true }], images, settings, 'rule_test', postingContext, undefined, transientContext);
        const contentMatch = result.matches.find(m => m.provenance === 'content');
        const scoreMatch = result.matches.find(m => m.provenance === 'score');
        const choiceMatch = result.matches.find(m => m.provenance === 'choice');
        const boxes = contentMatch?.boxes ?? result.matches.find(m => m.boxes?.length)?.boxes;
        if (rule.type === 'content' || rule.type === 'score' || rule.type === 'choice') {
            const evalOutcome = contentMatch?.content?.status
                ?? scoreMatch?.score?.status
                ?? choiceMatch?.choice?.status
                ?? 'not_evaluated';
            await this.store.put('evaluations', {
                ...baseRecord(guild, randomUUID()),
                messageId: 'test',
                channelId: 'test',
                userId: actor,
                attachmentId: 'test',
                matches: result.matches,
                outcome: evalOutcome,
                error: null,
                inputTokens: result.inputTokens,
                model: settings.model,
                hashComparisons: result.hashComparisons,
                test: true,
            } as Evaluation, 0);
        }
        const exact = result.matches.some(m => m.provenance === 'exact_hash');
        const probability = contentMatch
            ? contentMatch.probability
            : scoreMatch
                ? scoreMatch.probability
                : choiceMatch
                    ? choiceMatch.probability
                    : exact
                        ? null
                        : Math.max(0, ...result.matches.map(m => m.probability ?? 0));
        const thresholdApplies = !exact && rule.type !== 'any_image';
        const actionFloor = scoreMatch
            ? settings.thresholds[scoreMatch.score!.selectedLevel.action]
            : choiceMatch
                ? settings.thresholds[choiceMatch.choice!.selectedCategory.action]
                : settings.thresholds[rule.action];
        const effective = !thresholdApplies
            ? null
            : scoreMatch
                ? (scoreMatch.score!.decision?.effectiveThreshold ?? Math.max(rule.threshold, actionFloor))
                : choiceMatch
                    ? (choiceMatch.choice!.decision?.effectiveThreshold ?? Math.max(rule.threshold, choiceMatch.choice!.selectedCategory.threshold, actionFloor))
                    : effectiveThreshold(rule, settings);
        const predicted = contentMatch
            ? contentMatch.content!.eligible
            : scoreMatch
                ? scoreMatch.score!.eligible
                : choiceMatch
                    ? choiceMatch.choice!.eligible
                    : exact || (thresholdApplies ? probability! >= effective! : result.matches.length > 0);
        const fp = fingerprint(rule, images, settings);
        if (expected !== undefined) {
            const trial: Calibration = {
                ...(contentMatch?.content ? { content: contentMatch.content } : {}),
                ...(scoreMatch?.score ? { score: scoreMatch.score } : {}),
                ...(choiceMatch?.choice ? { choice: choiceMatch.choice } : {}),
                ...(boxes?.length ? { boxes } : {}),
                ...baseRecord(guild, randomUUID()),
                ruleId,
                fingerprint: fp,
                provenance: exact ? 'exact_hash' : 'jev',
                model: exact ? null : settings.model,
                expected,
                predicted,
                probability,
                sampleSha256: image.sha256,
                actor,
            };
            await this.store.put('calibrations', trial, 0);
        }
        await this.audit(guild, actor, 'rule.tested', ruleId, { expected: expected ?? null, predicted, probability });
        const decision = resolvePolicy([{ ...rule, enabled: true }], result.matches, settings, images);
        const correlations = [...new Set(result.matches.flatMap(m => m.content ? [m.content.correlationId] : []))];
        let accounting = null;
        if (correlations.length) {
            const now = new Date();
            const todayMidnight = Date.parse(now.toISOString().slice(0, 10));
            const start = new Date(todayMidnight - 86400000).toISOString().slice(0, 10);
            const end = new Date(todayMidnight + 86400000).toISOString().slice(0, 10);
            const attempts: Attempt[] = [];
            let hasMore = false;
            for (const cid of correlations) {
                const params = new URLSearchParams({ range: 'custom', start, end, limit: '100', correlationId: cid });
                const page = await this.store.analytics.attempts(guild, analyticsQuery(params, now));
                attempts.push(...page.items);
                if (page.next) hasMore = true;
            }
            const currencies = [...new Set(attempts.flatMap(a => a.rate ? [a.rate.currency] : []))];
            accounting = { attempts: attempts.length, inputTokens: attempts.reduce((n, a) => n + (a.inputTokens ?? 0), 0), unknownUsage: attempts.filter(a => a.inputTokens === null).length, estimatedCostMicros: currencies.length === 1 ? attempts.reduce((n, a) => n + BigInt(a.costMicros ?? 0), 0n).toString() : null, currency: currencies.length === 1 ? currencies[0] : null, partial: hasMore || currencies.length !== 1 || attempts.some(a => a.costMicros === null), label: 'Request-level estimate; not a provider invoice. Missing rates and unknown usage are excluded.' };
        }
        const fallbackReason = rule.type === 'score' && settings.scoreRulesEnabled !== true
            ? 'score_rules_disabled'
            : rule.type === 'choice' && settings.choiceRulesEnabled !== true
                ? 'choice_rules_disabled'
                : 'not_detected';
        return {
            ...result,
            calibrationNote: exact ? 'exact_hash: identical reference images do not count toward approval calibration. Use content rules or non-identical references.' : null,
            accounting,
            policyOutcome: decision
                ? {
                    action: decision.action,
                    reason: decision.reason,
                    wouldExecute: decision.execute,
                    ...(decision.timeoutSeconds !== undefined ? { timeoutSeconds: decision.timeoutSeconds } : {}),
                    ...(decision.reviewChannelId !== undefined ? { reviewChannelId: decision.reviewChannelId } : {}),
                }
                : { action: 'none' as Action, reason: fallbackReason, wouldExecute: false },
            probability,
            predicted,
            ruleThreshold: rule.threshold,
            actionFloor,
            effectiveThreshold: effective,
            thresholdApplies,
            meetsThreshold: thresholdApplies && probability !== null && effective !== null ? probability >= effective : null,
            fingerprint: fp,
            executed: false,
        };
    }
    async testMultimodalRule(
        guild: string,
        actor: string,
        ruleId: string,
        attachments: readonly { attachmentId: string; image: NormalizedImage }[],
        expected?: boolean,
        transientContext?: TransientMessageContext,
        control?: EvaluationControl,
    ) {
        const rule = await this.store.get<Rule>('rules', guild, ruleId);
        assert(rule, 'rule_not_found', 404);
        assert(!isTextModalityRule(rule), 'multimodal_requires_image_rule');
        assert(Array.isArray(attachments) && attachments.length <= MULTIMODAL_LIMITS.maxAttachments, 'multimodal_attachment_limit');
        const images = await this.store.all<ReferenceImage>('images', guild);
        const settings = (await this.store.getSettings(guild)).value;
        assert(rule.type !== 'any_image' || settings.anyImageEnabled, 'any_image_mode_disabled');
        assert(rule.mode !== 'semantic' || settings.semanticEnabled, 'semantic_mode_disabled');

        const result = await this.evaluateMultimodal(
            guild,
            attachments,
            [{ ...rule, enabled: true }],
            images,
            settings,
            'rule_test',
            transientContext,
            control,
        );

        const contentMatch = result.matches.find(m => m.provenance === 'content');
        const scoreMatch = result.matches.find(m => m.provenance === 'score');
        const choiceMatch = result.matches.find(m => m.provenance === 'choice');
        const boxes = contentMatch?.boxes ?? result.matches.find(m => m.boxes?.length)?.boxes;
        const exact = result.matches.some(m => m.provenance === 'exact_hash');
        const probability = contentMatch
            ? contentMatch.probability
            : scoreMatch
                ? scoreMatch.probability
                : choiceMatch
                    ? choiceMatch.probability
                    : exact
                        ? null
                        : Math.max(0, ...result.matches.map(m => m.probability ?? 0));
        const thresholdApplies = !exact && rule.type !== 'any_image';
        const actionFloor = scoreMatch
            ? settings.thresholds[scoreMatch.score!.selectedLevel.action]
            : choiceMatch
                ? settings.thresholds[choiceMatch.choice!.selectedCategory.action]
                : settings.thresholds[rule.action];
        const effective = !thresholdApplies
            ? null
            : scoreMatch
                ? (scoreMatch.score!.decision?.effectiveThreshold ?? Math.max(rule.threshold, actionFloor))
                : choiceMatch
                    ? (choiceMatch.choice!.decision?.effectiveThreshold ?? Math.max(rule.threshold, choiceMatch.choice!.selectedCategory.threshold, actionFloor))
                    : effectiveThreshold(rule, settings);
        const predicted = contentMatch
            ? contentMatch.content!.eligible
            : scoreMatch
                ? scoreMatch.score!.eligible
                : choiceMatch
                    ? choiceMatch.choice!.eligible
                    : exact || (thresholdApplies ? probability! >= effective! : result.matches.length > 0);
        const status = contentMatch?.content?.status
            ?? scoreMatch?.score?.status
            ?? choiceMatch?.choice?.status
            ?? (exact ? 'exact_hash' : predicted ? 'match' : 'no_match');

        const evaluationRecord: Evaluation = {
            ...baseRecord(guild, randomUUID()),
            messageId: 'test',
            channelId: 'test',
            userId: actor,
            attachmentId: 'multimodal',
            matches: result.matches,
            outcome: status,
            error: null,
            inputTokens: result.inputTokens,
            model: exact ? null : settings.model,
            hashComparisons: result.hashComparisons,
            test: true,
        };
        if (rule.type === 'content' || rule.type === 'score' || rule.type === 'choice') {
            await this.store.put('evaluations', evaluationRecord, 0);
        }

        const sampleSha256 = attachments.length === 1
            ? attachments[0]!.image.sha256
            : attachments.length > 1
                ? createHash('sha256').update(canonicalJson(attachments.map(a => a.image.sha256))).digest('hex')
                : (embedDigest(transientContext?.embeds) ?? textDigest(transientContext?.postingContext));
        const fp = fingerprint(rule, images, settings);
        let calibration: Calibration | null = null;
        if (expected !== undefined) {
            calibration = {
                ...(contentMatch?.content ? { content: contentMatch.content } : {}),
                ...(scoreMatch?.score ? { score: scoreMatch.score } : {}),
                ...(choiceMatch?.choice ? { choice: choiceMatch.choice } : {}),
                ...(boxes?.length ? { boxes } : {}),
                ...baseRecord(guild, randomUUID()),
                ruleId,
                fingerprint: fp,
                provenance: exact ? 'exact_hash' : 'jev',
                model: exact ? null : settings.model,
                expected,
                predicted,
                probability,
                sampleSha256,
                actor,
            };
            await this.store.put('calibrations', calibration, 0);
        }

        await this.audit(guild, actor, 'rule.tested', ruleId, {
            multimodal: true,
            attachmentCount: attachments.length,
            expected: expected ?? null,
            predicted,
            probability,
        });

        const decision = resolvePolicy([{ ...rule, enabled: true }], result.matches, settings, images);
        const correlations = [...new Set(result.matches.flatMap(m => m.content ? [m.content.correlationId] : []))];
        let accounting = null;
        if (correlations.length) {
            const now = new Date();
            const todayMidnight = Date.parse(now.toISOString().slice(0, 10));
            const start = new Date(todayMidnight - 86400000).toISOString().slice(0, 10);
            const end = new Date(todayMidnight + 86400000).toISOString().slice(0, 10);
            const attempts: Attempt[] = [];
            let hasMore = false;
            for (const cid of correlations) {
                const params = new URLSearchParams({ range: 'custom', start, end, limit: '100', correlationId: cid });
                const page = await this.store.analytics.attempts(guild, analyticsQuery(params, now));
                attempts.push(...page.items);
                if (page.next) hasMore = true;
            }
            const currencies = [...new Set(attempts.flatMap(a => a.rate ? [a.rate.currency] : []))];
            accounting = {
                attempts: attempts.length,
                inputTokens: attempts.reduce((n, a) => n + (a.inputTokens ?? 0), 0),
                unknownUsage: attempts.filter(a => a.inputTokens === null).length,
                estimatedCostMicros: currencies.length === 1 ? attempts.reduce((n, a) => n + BigInt(a.costMicros ?? 0), 0n).toString() : null,
                currency: currencies.length === 1 ? currencies[0] : null,
                partial: hasMore || currencies.length !== 1 || attempts.some(a => a.costMicros === null),
                label: 'Request-level estimate; not a provider invoice. Missing rates and unknown usage are excluded.',
            };
        }

        const fallbackReason = rule.type === 'score' && settings.scoreRulesEnabled !== true
            ? 'score_rules_disabled'
            : rule.type === 'choice' && settings.choiceRulesEnabled !== true
                ? 'choice_rules_disabled'
                : 'not_detected';
        const policyOutcome = decision
            ? {
                action: decision.action,
                reason: decision.reason,
                wouldExecute: decision.execute,
                ...(decision.timeoutSeconds !== undefined ? { timeoutSeconds: decision.timeoutSeconds } : {}),
                ...(decision.reviewChannelId !== undefined ? { reviewChannelId: decision.reviewChannelId } : {}),
            }
            : { action: 'none' as Action, reason: fallbackReason, wouldExecute: false };

        return {
            multimodal: true as const,
            attachmentCount: attachments.length,
            ...result,
            evaluation: evaluationRecord,
            decision: decision
                ? {
                    ruleId: decision.rule.id,
                    action: decision.action,
                    deleteMessage: decision.deleteMessage,
                    execute: decision.execute,
                    reason: decision.reason,
                    ...(decision.timeoutSeconds !== undefined ? { timeoutSeconds: decision.timeoutSeconds } : {}),
                    ...(decision.reviewChannelId !== undefined ? { reviewChannelId: decision.reviewChannelId } : {}),
                }
                : null,
            policyOutcome,
            calibration,
            calibrationNote: exact ? 'exact_hash: identical reference images do not count toward approval calibration. Use content rules or non-identical references.' : null,
            accounting,
            probability,
            predicted,
            status,
            ruleThreshold: rule.threshold,
            actionFloor,
            effectiveThreshold: effective,
            thresholdApplies,
            meetsThreshold: thresholdApplies && probability !== null && effective !== null ? probability >= effective : null,
            fingerprint: fp,
            executed: false as const,
        };
    }
    async approveRule(guild: string, actor: string, ruleId: string, note: string) {
        return this.store.withGuild(guild, async (tx) => {
            const rule = await tx.get<Rule>('rules', guild, ruleId);
            assert(rule, 'rule_not_found', 404);
            const images = await tx.all<ReferenceImage>('images', guild);
            const settings = (await tx.getSettings(guild)).value;
            const fp = fingerprint(rule, images, settings);
            assert(rule.mode !== 'semantic', 'semantic_automatic_enforcement_not_supported');
            if (rule.type === 'text') assert(parseText(rule.text).configured, 'text_policy_configuration_required');
            let positives = 0, negatives = 0, falsePositives = 0, truePositives = 0;
            if (rule.type !== 'any_image') {
                assert(rule.type === 'text' || rule.type === 'content' || rule.type === 'score' || rule.type === 'choice' || referencesFor(rule, images).length > 0, 'no_active_references');
                const currentTrials = (await tx.all<Calibration>('calibrations', guild)).filter(t => t.ruleId === ruleId && t.fingerprint === fp);
                // Deterministic false positives must not disappear from approval review.
                assert(!currentTrials.some(t => t.provenance === 'exact_hash' && !t.expected && t.predicted), 'calibration_failed');
                const trials = currentTrials.filter(
                    t => t.model === settings.model
                        && t.provenance !== 'exact_hash'
                        && t.content?.status !== 'insufficient_evidence'
                        && t.text?.status !== 'insufficient_evidence'
                        && t.score?.status !== 'low_confidence'
                        && t.choice?.status !== 'low_confidence'
                        && !(t.score !== undefined && t.probability === null)
                        && !(t.choice !== undefined && t.probability === null)
                        && (rule.type === 'text'
                            ? t.text?.modality === 'text'
                            : rule.type === 'score'
                                ? (t.score?.modality === rule.score?.modality && !t.text && !t.content && !t.choice)
                                : rule.type === 'choice'
                                    ? (t.choice?.modality === rule.choice?.modality && !t.text && !t.content && !t.score)
                                    : (!t.text && !t.score && !t.choice)),
                );
                const bySample = new Map<string, Calibration>();
                for (const t of trials) {
                    const sampleKey = t.text
                        ? `text:${t.sampleSha256}`
                        : t.score
                            ? `score:${t.score.modality}:${t.sampleSha256}`
                            : t.choice
                                ? `choice:${t.choice.modality}:${t.sampleSha256}`
                                : t.content
                                    ? `${t.sampleSha256}:${t.content.contextSha256 ?? 'image_only'}`
                                    : t.sampleSha256;
                    const old = bySample.get(sampleKey);
                    assert(!old || old.expected === t.expected, 'conflicting_calibration_labels');
                    if (!old)
                        bySample.set(sampleKey, t);
                }
                const positiveImages = new Set<string>(), negativeImages = new Set<string>(), detectedImages = new Set<string>();
                // Repeating a sample must not hide an earlier model false positive.
                assert(!trials.some(t => !t.expected && t.predicted), 'calibration_failed');
                for (const t of bySample.values()) {
                    if (t.expected) {
                        positiveImages.add(t.sampleSha256);
                        if (t.predicted) detectedImages.add(t.sampleSha256);
                    }
                    else {
                        negativeImages.add(t.sampleSha256);
                        if (t.predicted)
                            falsePositives++;
                    }
                }
                positives = positiveImages.size; negatives = negativeImages.size; truePositives = detectedImages.size;
                const severe = isSevereRule(rule);
                assert(positives >= (severe ? 5 : 1) && negatives >= (severe ? 20 : 1), 'more_labeled_examples_required');
                assert(falsePositives === 0 && truePositives > 0, 'calibration_failed');
            }
            else
                assert(settings.anyImageEnabled, 'any_image_mode_disabled');
            assert(note.trim().length >= 20 && note.length <= 1000, 'approval_note_minimum_20_characters');
            const updated: Rule = { ...rule, revision: rule.revision + 1, updatedAt: new Date().toISOString(), approval: { fingerprint: fp, actor, at: new Date().toISOString(), note } };
            await tx.put('rules', updated, rule.revision);
            await this.audit(guild, actor, 'rule.approved', ruleId, { fingerprint: fp, positives, negatives, falsePositives, truePositives }, tx);
            return updated;
        });
    }
}
