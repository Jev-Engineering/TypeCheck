import { TEXT_VERSION, TEXT_LIMITS, TEXT_MODELS, parseText, textBoundary, type TextDefinition, type TextEvidence } from '../shared/text.js';
import { TEXT_QUESTIONS_PER_RULE, chunkTextBatch, textDigest, textEligibility, type BatchedTextItem, type TextResult } from './text.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Deferred, type Throttle } from './throttle.js';
import { CONTENT_LIMITS, CONTENT_MODELS, CONTENT_VERSION, parseContent, type ContentDefinition, type ContentEvidence } from '../shared/content.js';
import { CONTENT_BASE_QUESTIONS_PER_RULE, chunkContentBatch, contentEligibility, partitionContentByContext, type BatchedContentItem, type ContentResult } from './content.js';
import { createHash, randomUUID } from 'node:crypto';
import { analyticsQuery, type AnalysisKind, type Purpose, type Attempt, type Completion } from '../shared/analytics.js';
import { canonicalJson } from '../shared/canonical.js';
import { assert, AppError, baseRecord, effectiveAuthority, effectiveThreshold, isSevere, type Action, type Authority, type Audit, type Calibration, type Credential, type Evaluation, type Match, type ReferenceImage, type RoleGrant, type Rule, type Settings } from '../shared/domain.js';
import { getJevModel, isKnownJevModel, openRouterModelId, resolveJevEndpoint, type JevGateway, type JevRegion } from '../shared/jev-models.js';
import type { Store } from './store.js';
import { Vault, safeError } from './security.js';
import { JevClient, chunkReferenceBatch, isJevCredentialError, jevThrottleScope, type BatchedReferenceItem, type CompareOptions, type JevResult } from './jev.js';
import { ObjectStore, normalize, NORMALIZATION_HASH_VERSION, type NormalizedImage } from './images.js';
import { PROMPT_VERSION, fingerprint, referencesFor, resolvePolicy } from './policy.js';
import type { DiscordAdapter } from './discord.js';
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
function historicalReferenceCacheKey(
    guild: string,
    historical: HistoricalCallContext,
    mode: Rule['mode'],
    model: string,
    verification: boolean,
    referenceSha256: string,
): string {
    return 'call:' + createHash('sha256')
        .update(canonicalJson([guild, historical.cache, 'reference', PROMPT_VERSION, mode, model, verification, referenceSha256]))
        .digest('hex');
}

function historicalContentCacheKey(
    guild: string,
    historical: HistoricalCallContext,
    model: string,
    verification: boolean,
    definition: ContentDefinition,
    context: string | undefined,
): string {
    return 'call:' + createHash('sha256')
        .update(canonicalJson([
            guild,
            historical.cache,
            'content',
            CONTENT_VERSION,
            model,
            verification,
            definition,
            context === undefined ? null : createHash('sha256').update(context).digest('hex'),
        ]))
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
    const severe = isSevere(rule.action);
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
            && (rule.type === 'text' ? t.text?.modality === 'text' : !t.text),
    );
    const bySample = new Map<string, Calibration>();
    let conflictingLabels = false;
    for (const t of trials) {
        const sampleKey = t.text
            ? `text:${t.sampleSha256}`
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
    const hasRefs = rule.type === 'text' || rule.type === 'content' || referencesFor(rule, images).length > 0;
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
    async evaluate(guild: string, attachmentId: string, image: NormalizedImage, rules: Rule[], images: ReferenceImage[], settings: Settings, purpose: Purpose = 'moderation', postingContext?: string, control?: EvaluationControl): Promise<{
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
        try {
            checkEvaluationControl(deadline, signal);
            const contentRules = rules.filter(r => r.guildId === guild && r.enabled && r.type === 'content');
            assert(contentRules.length <= CONTENT_LIMITS.rules, 'content_active_rule_limit', 503);
            assert(contentRules.reduce((n, r) => n + CONTENT_BASE_QUESTIONS_PER_RULE + parseContent(r.content).supporting.length, 0) <= CONTENT_LIMITS.questions, 'content_question_limit', 503);

            interface ContentPlan {
                rule: Rule;
                ruleOrder: number;
                definition: ContentDefinition;
                floor: number;
                policyFingerprint: string;
            }
            interface RefDep {
                rule: Rule;
                ref: ReferenceImage;
                floor: number;
                policyFingerprint: string;
                ruleOrder: number;
                refOrder: number;
            }
            interface RefPair {
                key: string;
                ref: ReferenceImage;
                mode: Rule['mode'];
                deps: RefDep[];
            }

            const contentPlans: ContentPlan[] = [];
            const refPairs = new Map<string, RefPair>();

            // Phase 1: zero-cost any_image + exact_hash across all active rules first.
            for (let ruleOrder = 0; ruleOrder < rules.length; ruleOrder++) {
                const rule = rules[ruleOrder]!;
                if (rule.guildId !== guild || !rule.enabled || rule.type === 'text') continue;
                checkEvaluationControl(deadline, signal);
                if (rule.mode === 'semantic' && !settings.semanticEnabled) continue;
                if (rule.type === 'any_image') {
                    if (settings.anyImageEnabled) {
                        recordMatch(ruleOrder, 0, { provenance: 'any_image', ruleId: rule.id, referenceId: null, probability: 1, verified: true, model: settings.model, attachmentId });
                    }
                    continue;
                }
                if (rule.type === 'content') {
                    contentPlans.push({
                        rule,
                        ruleOrder,
                        definition: parseContent(rule.content),
                        floor: effectiveThreshold(rule, settings),
                        policyFingerprint: fingerprint(rule, images, settings),
                    });
                    continue;
                }
                const refs = referencesFor(rule, images);
                assert(refs.length <= 250, 'reference_comparison_limit');
                const policyFingerprint = fingerprint(rule, images, settings);
                const floor = effectiveThreshold(rule, settings);
                for (let refOrder = 0; refOrder < refs.length; refOrder++) {
                    checkEvaluationControl(deadline, signal);
                    const ref = refs[refOrder]!;
                    if (image.hashVersion === NORMALIZATION_HASH_VERSION && image.hashVersion === ref.hashVersion && /^[a-f0-9]{64}$/.test(image.sha256) && image.sha256 === ref.sha256) {
                        recordMatch(ruleOrder, refOrder, { referenceRevision: ref.revision, policyFingerprint, provenance: 'exact_hash', ruleId: rule.id, referenceId: ref.id, hashVersion: image.hashVersion, probability: null, model: null, verified: false, attachmentId });
                        hashComparisons++;
                        continue;
                    }
                    const pairKey = `${ref.id}:${rule.mode}`;
                    let pair = refPairs.get(pairKey);
                    if (!pair) {
                        pair = { key: pairKey, ref, mode: rule.mode, deps: [] };
                        refPairs.set(pairKey, pair);
                    }
                    pair.deps.push({ rule, ref, floor, policyFingerprint, ruleOrder, refOrder });
                }
            }

            // Phase 2: batched image-content rules, strictly partitioned by contextSource.
            if (contentPlans.length > 0) {
                const planById = new Map<string, ContentPlan>(contentPlans.map(p => [p.rule.id, p]));
                const { imageOnly, postingMessage } = partitionContentByContext(
                    contentPlans.map(p => ({ id: p.rule.id, definition: p.definition })),
                );
                if (postingMessage.length > 0) {
                    assert(settings.contentMessageContext === true, 'content_message_context_disabled', 503);
                    assert(typeof postingContext === 'string' && postingContext.length <= CONTENT_LIMITS.context, 'content_context_unavailable_or_over_limit', 503);
                }

                const runContentPartition = async (items: BatchedContentItem[], groupContext: string | undefined) => {
                    if (items.length === 0) return;
                    const pass1Results = new Map<string, ContentResult>();
                    const pass1Misses: BatchedContentItem[] = [];
                    for (const item of items) {
                        checkEvaluationControl(deadline, signal);
                        const cached = historical
                            ? await this.getHistoricalCache<ContentResult>(guild, historicalContentCacheKey(guild, historical, settings.model, false, item.definition, groupContext))
                            : null;
                        if (cached) pass1Results.set(item.id, cached);
                        else pass1Misses.push(item);
                    }
                    if (pass1Misses.length > 0) {
                        for (const chunk of chunkContentBatch(pass1Misses)) {
                            checkEvaluationControl(deadline, signal);
                            if (chunk.length === 1) {
                                const item = chunk[0]!;
                                const questionCount = CONTENT_BASE_QUESTIONS_PER_RULE + item.definition.supporting.length;
                                const r = await this.executeJevCall(
                                    guild,
                                    settings.model,
                                    'exact',
                                    false,
                                    purpose,
                                    correlationId,
                                    { ruleIds: [item.id], analysisKind: 'content', batchSize: 1, questionCount, signal },
                                    options => this.jev.analyze(image.bytes, item.definition, groupContext, options),
                                );
                                inputTokens += r.inputTokens;
                                if (historical) {
                                    await this.putHistoricalCache(guild, historicalContentCacheKey(guild, historical, settings.model, false, item.definition, groupContext), r);
                                }
                                pass1Results.set(item.id, r);
                            } else {
                                const questionCount = chunk.reduce((n, i) => n + CONTENT_BASE_QUESTIONS_PER_RULE + i.definition.supporting.length, 0);
                                const batched = await this.executeJevCall(
                                    guild,
                                    settings.model,
                                    'exact',
                                    false,
                                    purpose,
                                    correlationId,
                                    { ruleIds: chunk.map(i => i.id), analysisKind: 'content', batchSize: chunk.length, questionCount, signal },
                                    options => this.jev.analyzeBatch(image.bytes, chunk, groupContext, options),
                                );
                                inputTokens += batched.inputTokens;
                                for (const item of chunk) {
                                    const r = batched.results[item.id]!;
                                    if (historical) {
                                        await this.putHistoricalCache(guild, historicalContentCacheKey(guild, historical, settings.model, false, item.definition, groupContext), r);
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
                        const gate = contentEligibility(first, d, floor);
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
                                contextEnabled: settings.contentMessageContext === true,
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
                            context: first.context,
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
                        };
                        recordMatch(ruleOrder, 0, match);
                        if (gate.eligible && (rule.secondVerification || isSevere(rule.action))) {
                            needsVerification.push({ item, plan, evidence, match });
                        }
                    }

                    if (needsVerification.length > 0) {
                        const pass2Results = new Map<string, ContentResult>();
                        const pass2Misses: typeof needsVerification = [];
                        for (const entry of needsVerification) {
                            checkEvaluationControl(deadline, signal);
                            const cached = historical
                                ? await this.getHistoricalCache<ContentResult>(guild, historicalContentCacheKey(guild, historical, settings.model, true, entry.item.definition, groupContext))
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
                                        const r = await this.executeJevCall(
                                            guild,
                                            settings.model,
                                            'exact',
                                            true,
                                            purpose,
                                            correlationId,
                                            { ruleIds: [item.id], analysisKind: 'content', batchSize: 1, questionCount, signal },
                                            options => this.jev.analyze(image.bytes, item.definition, groupContext, options),
                                        );
                                        inputTokens += r.inputTokens;
                                        if (historical) {
                                            await this.putHistoricalCache(guild, historicalContentCacheKey(guild, historical, settings.model, true, item.definition, groupContext), r);
                                        }
                                        pass2Results.set(item.id, r);
                                        remaining.delete(item.id);
                                    } else {
                                        const questionCount = chunk.reduce((n, i) => n + CONTENT_BASE_QUESTIONS_PER_RULE + i.definition.supporting.length, 0);
                                        const batched = await this.executeJevCall(
                                            guild,
                                            settings.model,
                                            'exact',
                                            true,
                                            purpose,
                                            correlationId,
                                            { ruleIds: chunk.map(i => i.id), analysisKind: 'content', batchSize: chunk.length, questionCount, signal },
                                            options => this.jev.analyzeBatch(image.bytes, chunk, groupContext, options),
                                        );
                                        inputTokens += batched.inputTokens;
                                        for (const item of chunk) {
                                            const r = batched.results[item.id]!;
                                            if (historical) {
                                                await this.putHistoricalCache(guild, historicalContentCacheKey(guild, historical, settings.model, true, item.definition, groupContext), r);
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
                            const secondGate = contentEligibility(second, entry.item.definition, entry.plan.floor);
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
                await runContentPartition(postingMessage, postingContext);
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
                    const cached = historical
                        ? await this.getHistoricalCache<JevResult>(guild, historicalReferenceCacheKey(guild, historical, pair.mode, settings.model, false, pair.refSha256))
                        : null;
                    if (cached) pass1Results.set(pair.key, cached);
                    else pass1MissPairs.push(pair);
                }
                if (pass1MissPairs.length > 0) {
                    const activeSettings = (await this.store.getSettings(guild)).value;
                    const { jevGateway } = resolveGuildJevRouting(activeSettings, settings.model);
                    const missItems: BatchedReferenceItem[] = pass1MissPairs.map(p => ({ key: p.key, bytes: p.bytes, mode: p.mode, contentHash: p.refSha256 }));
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
                                { ruleIds: chunkRuleIds, analysisKind: 'reference', batchSize: 1, questionCount: 1, signal },
                                options => this.jev.compare(image.bytes, item.bytes, options),
                            );
                            inputTokens += r.inputTokens;
                            if (historical) {
                                await this.putHistoricalCache(guild, historicalReferenceCacheKey(guild, historical, pair.mode, settings.model, false, pair.refSha256), r);
                            }
                            pass1Results.set(pair.key, r);
                        } else {
                            const batched = await this.executeJevCall(
                                guild,
                                settings.model,
                                chunk[0]!.mode,
                                false,
                                purpose,
                                correlationId,
                                { ruleIds: chunkRuleIds, analysisKind: 'reference', batchSize: chunk.length, questionCount: chunk.length, signal },
                                options => this.jev.compareBatch(image.bytes, chunk, options),
                            );
                            inputTokens += batched.inputTokens;
                            for (const item of chunk) {
                                const pair = pairByKey.get(item.key)!;
                                const r = batched.results[item.key]!;
                                if (historical) {
                                    await this.putHistoricalCache(guild, historicalReferenceCacheKey(guild, historical, pair.mode, settings.model, false, pair.refSha256), r);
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
                        const cached = historical
                            ? await this.getHistoricalCache<JevResult>(guild, historicalReferenceCacheKey(guild, historical, entry.pair.mode, settings.model, true, entry.pair.refSha256))
                            : null;
                        if (cached) pass2Results.set(entry.pair.key, cached);
                        else pass2MissEntries.push(entry);
                    }
                    if (pass2MissEntries.length > 0) {
                        const activeSettings = (await this.store.getSettings(guild)).value;
                        const { jevGateway } = resolveGuildJevRouting(activeSettings, settings.model);
                        const entryByKey = new Map(pass2MissEntries.map(e => [e.pair.key, e]));
                        const missItems: BatchedReferenceItem[] = pass2MissEntries.map(e => ({ key: e.pair.key, bytes: e.pair.bytes, mode: e.pair.mode, contentHash: e.pair.refSha256 }));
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
                                    { ruleIds: chunkRuleIds, analysisKind: 'reference', batchSize: 1, questionCount: 1, signal },
                                    options => this.jev.compare(image.bytes, item.bytes, options),
                                );
                                inputTokens += r.inputTokens;
                                if (historical) {
                                    await this.putHistoricalCache(guild, historicalReferenceCacheKey(guild, historical, pair.mode, settings.model, true, pair.refSha256), r);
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
                                    { ruleIds: chunkRuleIds, analysisKind: 'reference', batchSize: chunk.length, questionCount: chunk.length, signal },
                                    options => this.jev.compareBatch(image.bytes, chunk, options),
                                );
                                inputTokens += batched.inputTokens;
                                for (const item of chunk) {
                                    const pair = pairByKey.get(item.key)!;
                                    const r = batched.results[item.key]!;
                                    if (historical) {
                                        await this.putHistoricalCache(guild, historicalReferenceCacheKey(guild, historical, pair.mode, settings.model, true, pair.refSha256), r);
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

    async evaluateText(guild: string, submitted: unknown, rules: Rule[], images: ReferenceImage[], settings: Settings, purpose: Purpose = 'moderation', testing = false, control?: EvaluationControl) {
        const active = rules.filter(r => r.guildId === guild && r.type === 'text' && r.enabled && (testing || settings.textModerationEnabled === true));
        const matches: Match[] = [];
        let inputTokens = 0;
        if (!active.length)
            return { matches, inputTokens, hashComparisons: 0 };
        assert(active.length <= TEXT_LIMITS.rules, 'text_active_rule_limit', 503);
        const boundary = textBoundary(submitted), digest = textDigest(submitted), correlationId = randomUUID();
        // Separate bounded admission for live moderation vs UI/migration tests; defer on saturation so live jobs retry cleanly.
        const isTest = testing || purpose === 'rule_test' || purpose === 'model_migration_test';
        const inFlight = isTest ? this.textTestInFlight : this.textModerationInFlight;
        if (inFlight >= 2)
            throw new Deferred(Date.now() + 500, 'text_concurrency_limit');
        if (isTest) this.textTestInFlight++;
        else this.textModerationInFlight++;
        const deadline = control?.deadline ?? Date.now() + 120000;
        const signal = control?.signal;
        try {
            const plans: Array<{ rule: Rule; definition: TextDefinition; floor: number; evidence: TextEvidence; match: Match }> = [];
            for (const rule of active) {
                checkEvaluationControl(deadline, signal);
                const d = parseText(rule.text), floor = effectiveThreshold(rule, settings);
                const evidence: TextEvidence = { modality: 'text', promptVersion: TEXT_VERSION, definition: d, sampleSha256: digest, correlationId, normalizationVersion: 'utf8-exact-v1', decision: { ruleRevision: rule.revision, ruleThreshold: rule.threshold, actionFloor: settings.thresholds[rule.action], effectiveThreshold: floor, approvalFingerprint: rule.approval?.fingerprint ?? null }, eligible: false, status: 'insufficient_evidence', blockedReasons: [boundary ?? 'not_evaluated'], context: 'insufficient_context', promotionProbability: null, sufficientProbability: null };
                const match: Match = { ruleId: rule.id, referenceId: null, provenance: 'text', probability: null, verified: false, model: settings.model, attachmentId: 'text', policyFingerprint: fingerprint(rule, images, settings), text: evidence };
                matches.push(match);
                plans.push({ rule, definition: d, floor, evidence, match });
            }
            if (!boundary) {
                const submittedText = submitted as string;
                const runTextChunks = async (items: BatchedTextItem[], verification: boolean): Promise<Map<string, TextResult>> => {
                    const results = new Map<string, TextResult>();
                    for (const chunk of chunkTextBatch(submittedText, settings.model, items, verification)) {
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
                                { ruleIds: [item.id], analysisKind: 'text', batchSize: 1, questionCount: TEXT_QUESTIONS_PER_RULE, signal },
                                options => this.jev.analyzeText(submittedText, item.definition, options),
                            );
                            inputTokens += r.inputTokens;
                            results.set(item.id, r);
                        } else {
                            const batched = await this.executeJevCall(
                                guild,
                                settings.model,
                                'exact',
                                verification,
                                purpose,
                                correlationId,
                                { ruleIds: chunk.map(i => i.id), analysisKind: 'text', batchSize: chunk.length, questionCount: chunk.length * TEXT_QUESTIONS_PER_RULE, signal },
                                options => this.jev.analyzeTextBatch(submittedText, chunk, options),
                            );
                            inputTokens += batched.inputTokens;
                            for (const item of chunk) {
                                results.set(item.id, batched.results[item.id]!);
                            }
                        }
                        checkEvaluationControl(deadline, signal);
                    }
                    return results;
                };

                const pass1Results = await runTextChunks(plans.map(p => ({ id: p.rule.id, definition: p.definition })), false);
                const needsVerification: typeof plans = [];
                for (const plan of plans) {
                    const first = pass1Results.get(plan.rule.id)!;
                    const gate = textEligibility(first, plan.definition, plan.floor);
                    Object.assign(plan.evidence, gate, { context: first.context, promotionProbability: first.promotionProbability, sufficientProbability: first.sufficientProbability });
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
                        const secondGate = textEligibility(second, plan.definition, plan.floor);
                        plan.evidence.verification = { probability: second.probability, eligible: secondGate.eligible, context: second.context, promotionProbability: second.promotionProbability, sufficientProbability: second.sufficientProbability };
                        plan.match.verified = secondGate.eligible;
                        if (!secondGate.eligible)
                            Object.assign(plan.evidence, { eligible: false, status: 'insufficient_evidence', blockedReasons: ['verification_conflict'] });
                    }
                }
            }
        }
        catch (e) {
            for (const m of matches)
                if (m.text)
                    Object.assign(m.text, { eligible: false, status: 'insufficient_evidence', blockedReasons: ['evaluation_failed'] });
            throw new EvaluationFailure(e, matches, inputTokens, 0);
        }
        finally {
            if (isTest) this.textTestInFlight--;
            else this.textModerationInFlight--;
        }
        return { matches, inputTokens, hashComparisons: 0 };
    }
    async compareRuleModel(guild: string, actor: string, ruleId: string, options: CompareRuleModelOptions): Promise<ModelComparisonResult> {
        const rule = await this.store.get<Rule>('rules', guild, ruleId);
        assert(rule, 'rule_not_found', 404);
        assert(typeof options.targetModel === 'string' && options.targetModel.trim().length > 0, 'invalid_target_model');
        const targetModel = options.targetModel.trim();
        assert(/^jev-\d+\.\d+\.\d+$/.test(targetModel), 'pin_versioned_jev_model');
        assert(isKnownJevModel(targetModel), 'unsupported_jev_model');
        const targetSpec = getJevModel(targetModel);
        if (rule.type === 'text') {
            assert(options.sample.kind === 'text', 'text_rule_requires_text_sample');
            assert(targetSpec?.supportsText && TEXT_MODELS.includes(targetModel), 'unsupported_text_model');
        } else {
            assert(options.sample.kind === 'image', 'text_sample_requires_text_rule');
            if (rule.type === 'content') {
                assert(targetSpec?.supportsImages && CONTENT_MODELS.includes(targetModel), 'unsupported_content_model');
            } else {
                assert(targetSpec?.supportsImages, 'unsupported_image_model');
            }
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
        ): { side: ModelComparisonSide; contentMatch: Match | undefined } => {
            const exact = sideResult.matches.some(m => m.provenance === 'exact_hash');
            const contentMatch = sideResult.matches.find(m => m.provenance === 'content');
            const probability = contentMatch
                ? contentMatch.probability
                : exact
                    ? null
                    : Math.max(0, ...sideResult.matches.map(m => m.probability ?? 0));
            const thresholdApplies = !exact && rule.type !== 'any_image';
            const actionFloor = sideSettings.thresholds[rule.action];
            const effective = thresholdApplies ? effectiveThreshold(rule, sideSettings) : null;
            const predicted = contentMatch
                ? contentMatch.content!.eligible
                : exact || (thresholdApplies ? probability! >= effective! : sideResult.matches.length > 0);
            const status = contentMatch
                ? contentMatch.content!.status
                : exact
                    ? 'exact_hash'
                    : predicted
                        ? 'match'
                        : 'no_match';
            const decision = resolvePolicy([{ ...rule, enabled: true }], sideResult.matches, sideSettings, images);
            const policyOutcome = decision
                ? { action: decision.action, reason: decision.reason, wouldExecute: decision.execute }
                : { action: 'none' as Action, reason: 'not_detected', wouldExecute: false };
            return {
                contentMatch,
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
                    blockedReasons: contentMatch?.content?.blockedReasons ?? [],
                },
            };
        };

        const summarizeTextSide = (
            sideResult: { matches: Match[]; inputTokens: number; hashComparisons: number },
            sideSettings: Settings,
            sideFingerprint: string,
        ): { side: ModelComparisonSide; evidence: TextEvidence } => {
            const match = sideResult.matches[0]!;
            const evidence = match.text!;
            const actionFloor = sideSettings.thresholds[rule.action];
            const effective = effectiveThreshold(rule, sideSettings);
            const decision = resolvePolicy([{ ...rule, enabled: true }], sideResult.matches, sideSettings, images);
            const policyOutcome = decision
                ? { action: decision.action, reason: decision.reason, wouldExecute: decision.execute }
                : { action: 'none' as Action, reason: sideSettings.textModerationEnabled === true ? evidence.status : 'text_moderation_disabled', wouldExecute: false };
            return {
                evidence,
                side: {
                    model: sideSettings.model,
                    fingerprint: sideFingerprint,
                    probability: match.probability,
                    predicted: evidence.eligible,
                    status: evidence.status,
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
                    verification: evidence.verification ?? null,
                    blockedReasons: evidence.blockedReasons,
                },
            };
        };

        let currentSide: ModelComparisonSide;
        let targetSide: ModelComparisonSide;
        let sampleSha256: string;
        let calibrationRecorded = false;
        let calibrationNote: string | null = null;

        if (rule.type === 'text') {
            const sample = options.sample as { kind: 'text'; text: unknown };
            const currentResult = await runSide(() =>
                this.evaluateText(guild, sample.text, [{ ...rule, enabled: true }], images, settings, 'model_migration_test', true, { deadline, signal }),
            );
            const targetResult = await runSide(() =>
                this.evaluateText(guild, sample.text, [{ ...rule, enabled: true }], images, targetSettings, 'model_migration_test', true, { deadline, signal }),
            );
            currentSide = summarizeTextSide(currentResult, settings, currentFingerprint).side;
            const targetSummary = summarizeTextSide(targetResult, targetSettings, targetFingerprint);
            targetSide = targetSummary.side;
            sampleSha256 = targetSummary.evidence.sampleSha256;
            if (recordCalibration && options.expected !== undefined) {
                const trial: Calibration = {
                    ...baseRecord(guild, randomUUID()),
                    text: targetSummary.evidence,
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
    async testTextRule(guild: string, actor: string, ruleId: string, submitted: unknown, expected?: boolean) {
        const rule = await this.store.get<Rule>('rules', guild, ruleId);
        assert(rule?.type === 'text', 'text_rule_not_found', 404);
        const settings = (await this.store.getSettings(guild)).value, images = await this.store.all<ReferenceImage>('images', guild);
        const result = await this.evaluateText(guild, submitted, [{ ...rule, enabled: true }], images, settings, 'rule_test', true);
        const match = result.matches[0]!, evidence = match.text!, fp = fingerprint(rule, images, settings);
        await this.store.put('evaluations', { ...baseRecord(guild, randomUUID()), messageId: 'test', channelId: 'test', userId: actor, attachmentId: 'text', matches: result.matches, outcome: evidence.status, error: null, inputTokens: result.inputTokens, model: settings.model, test: true } as Evaluation, 0);
        if (expected !== undefined)
            await this.store.put('calibrations', { ...baseRecord(guild, randomUUID()), text: evidence, ruleId, fingerprint: fp, model: settings.model, expected, predicted: evidence.eligible, probability: match.probability, provenance: 'jev', sampleSha256: evidence.sampleSha256, actor } as Calibration, 0);
        await this.audit(guild, actor, 'text_rule.tested', ruleId, { expected: expected ?? null, status: evidence.status });
        const decision = resolvePolicy([{ ...rule, enabled: true }], result.matches, settings, images);
        return { ...result, status: evidence.status, predicted: evidence.eligible, probability: match.probability, ruleThreshold: rule.threshold, actionFloor: settings.thresholds[rule.action], effectiveThreshold: effectiveThreshold(rule, settings), verification: evidence.verification ?? null, expected: expected ?? null, policyOutcome: decision ? { action: decision.action, reason: decision.reason, wouldExecute: decision.execute } : { action: 'none', reason: settings.textModerationEnabled === true ? evidence.status : 'text_moderation_disabled', wouldExecute: false }, executed: false };
    }
    async testRule(guild: string, actor: string, ruleId: string, image: NormalizedImage, expected?: boolean, postingContext?: string) {
        const rule = await this.store.get<Rule>('rules', guild, ruleId);
        assert(rule, 'rule_not_found', 404);
        assert(rule.type !== 'text', 'text_rule_requires_text_sample');
        const images = await this.store.all<ReferenceImage>('images', guild);
        const settings = (await this.store.getSettings(guild)).value;
        assert(rule.type !== 'any_image' || settings.anyImageEnabled, 'any_image_mode_disabled');
        assert(rule.mode !== 'semantic' || settings.semanticEnabled, 'semantic_mode_disabled');
        const result = await this.evaluate(guild, 'test', image, [{ ...rule, enabled: true }], images, settings, 'rule_test', postingContext);
        if (rule.type === 'content') await this.store.put('evaluations', { ...baseRecord(guild, randomUUID()), messageId: 'test', channelId: 'test', userId: actor, attachmentId: 'test', matches: result.matches, outcome: result.matches[0]?.content?.status ?? 'not_evaluated', error: null, inputTokens: result.inputTokens, model: settings.model, hashComparisons: result.hashComparisons, test: true } as Evaluation, 0);
        const exact = result.matches.some(m => m.provenance === 'exact_hash');
        const probability = exact ? null : Math.max(0, ...result.matches.map(m => m.probability ?? 0));
        const thresholdApplies = !exact && rule.type !== 'any_image';
        const actionFloor = settings.thresholds[rule.action];
        const effective = thresholdApplies ? effectiveThreshold(rule, settings) : null;
        const contentMatch = result.matches.find(m => m.provenance === 'content');
        const predicted = contentMatch ? contentMatch.content!.eligible : exact || (thresholdApplies ? probability! >= effective! : result.matches.length > 0);
        const fp = fingerprint(rule, images, settings);
        if (expected !== undefined) {
            const trial: Calibration = { ...(contentMatch?.content ? { content: contentMatch.content } : {}), ...baseRecord(guild, randomUUID()), ruleId, fingerprint: fp, provenance: exact ? 'exact_hash' : 'jev', model: exact ? null : settings.model, expected, predicted, probability, sampleSha256: image.sha256, actor };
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
        return { ...result, calibrationNote: exact ? 'exact_hash: identical reference images do not count toward approval calibration. Use content rules or non-identical references.' : null, accounting, policyOutcome: decision ? { action: decision.action, reason: decision.reason, wouldExecute: decision.execute } : { action: 'none', reason: 'not_detected', wouldExecute: false }, probability, predicted, ruleThreshold: rule.threshold, actionFloor, effectiveThreshold: effective, thresholdApplies, meetsThreshold: thresholdApplies ? probability! >= effective! : null, fingerprint: fp, executed: false };
    }
    async approveRule(guild: string, actor: string, ruleId: string, note: string) {
        return this.store.withGuild(guild, async (tx) => {
            const rule = await tx.get<Rule>('rules', guild, ruleId);
            assert(rule, 'rule_not_found', 404);
            const images = await tx.all<ReferenceImage>('images', guild);
            const settings = (await tx.getSettings(guild)).value;
            const fp = fingerprint(rule, images, settings);
            assert(rule.mode !== 'semantic', 'semantic_automatic_enforcement_not_supported');
            if(rule.type === 'text') assert(parseText(rule.text).configured, 'text_policy_configuration_required');
            let positives = 0, negatives = 0, falsePositives = 0, truePositives = 0;
            if (rule.type !== 'any_image') {
                assert(rule.type === 'text' || rule.type === 'content' || referencesFor(rule, images).length > 0, 'no_active_references');
                const currentTrials = (await tx.all<Calibration>('calibrations', guild)).filter(t => t.ruleId === ruleId && t.fingerprint === fp);
                // Deterministic false positives must not disappear from approval review.
                assert(!currentTrials.some(t => t.provenance === 'exact_hash' && !t.expected && t.predicted), 'calibration_failed');
                const trials = currentTrials.filter(t => t.model === settings.model && t.provenance !== 'exact_hash' && t.content?.status !== 'insufficient_evidence' && t.text?.status !== 'insufficient_evidence' && (rule.type === 'text' ? t.text?.modality === 'text' : !t.text));
                const bySample = new Map<string, Calibration>();
                for (const t of trials) {
                    const sampleKey = t.text ? `text:${t.sampleSha256}` : t.content ? `${t.sampleSha256}:${t.content.contextSha256 ?? 'image_only'}` : t.sampleSha256;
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
                const severe = isSevere(rule.action);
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
