import { createHash } from 'node:crypto';
import { canonicalJson } from '../shared/canonical.js';
import { CONTENT_VERSION } from '../shared/content.js';
import {
    AppError,
    MATCH_THRESHOLDS,
    assert,
    effectiveThreshold,
    isPunitive,
    isSevere,
    parseRule,
    type Action,
    type Calibration,
    type Match,
    type ReferenceImage,
    type Rule,
    type RuleInput,
    type RuleType,
    type Settings,
} from '../shared/domain.js';
import {
    CHOICE_VERSION,
    SCORE_VERSION,
    effectiveConfidenceGate,
    parseConfidenceGate,
    type ChoiceCategory,
    type ScoreLevel,
} from '../shared/primitives.js';
import { TEXT_MODELS, TEXT_VERSION } from '../shared/text.js';
import { NORMALIZATION_HASH_VERSION } from './images.js';
import { chunkChoiceTextBatch, chunkScoreTextBatch, makeChoiceTextRequest, makeScoreTextRequest } from './primitives.js';
import { chunkTextBatch, textInputBoundary, type TextTransientContext } from './text.js';

export const PROMPT_VERSION = 'image-identity-v1';
const rank: Record<RuleType, number> = { individual: 0, group: 1, any_match: 2, content: 3, text: 4, score: 5, choice: 6, any_image: 7 };

export function referencesFor(rule: Rule, images: ReferenceImage[]): ReferenceImage[] {
    return images.filter(i => i.guildId === rule.guildId && i.enabled && (rule.type === 'individual' ? i.id === rule.referenceId : rule.type === 'group' ? i.groupId === rule.groupId : rule.type === 'any_match'));
}

const TEXT_BUDGET_ISSUES: readonly string[] = ['text_request_over_limit', 'text_question_over_limit'];

export function isTextModalityRule(rule: Pick<Rule, 'type' | 'score' | 'choice'>): boolean {
    return rule.type === 'text'
        || (rule.type === 'score' && rule.score?.modality === 'text')
        || (rule.type === 'choice' && rule.choice?.modality === 'text');
}

/**
 * Returns the code of the context limit a text-modality rule would exceed for this
 * message on the pinned model, or null. Both passes are checked before the first paid
 * call, because the verification prompt is longer than the initial one.
 * Evaluation always chunks first, and the chunk cap and keys leave less room than one request.
 */
export function textBudgetIssue(
    rule: Rule,
    settings: Settings,
    submitted: string,
    transient?: Omit<TextTransientContext, 'longContextEnabled'>,
): string | null {
    if (!isTextModalityRule(rule) || !TEXT_MODELS.includes(settings.model)) return null;
    const extras: TextTransientContext = { ...transient, longContextEnabled: settings.longContextEnabled === true };
    // An unusable message is reported by the caller; it says nothing about this rule.
    if (textInputBoundary(submitted, extras)) return null;
    try {
        for (const verification of [false, true]) {
            if (rule.type === 'text') {
                chunkTextBatch(submitted, settings.model, [{ id: 'budget', definition: rule.text! }], verification, undefined, undefined, extras);
            } else if (rule.type === 'score') {
                makeScoreTextRequest(submitted, settings.model, rule.score!, verification, extras);
                chunkScoreTextBatch(submitted, settings.model, [{ id: 'budget', definition: rule.score! }], verification, undefined, undefined, extras);
            } else {
                makeChoiceTextRequest(submitted, settings.model, rule.choice!, verification, extras);
                chunkChoiceTextBatch(submitted, settings.model, [{ id: 'budget', definition: rule.choice! }], verification, undefined, undefined, extras);
            }
        }
    } catch (e) {
        if (e instanceof AppError && TEXT_BUDGET_ISSUES.includes(e.code)) return e.code;
        throw e;
    }
    return null;
}

// Such a rule is never evaluated, so it can only meet a match cached by an earlier release.
const REFERENCE_BINDING_ISSUES: readonly (string | null)[] = ['individual_reference_required', 'group_reference_required'];

const STORED_RULE_FIELDS = [
    'name', 'type', 'referenceId', 'groupId', 'mode', 'threshold', 'action', 'timeoutSeconds', 'deleteMessage', 'priority', 'enabled',
    'automatic', 'secondVerification', 'reason', 'content', 'text', 'score', 'choice', 'localize', 'confidenceGate', 'exemplars',
] as const satisfies readonly (keyof RuleInput)[];

/**
 * Runs the write parser on a saved rule, so every invariant a save enforces also holds at
 * runtime: a string such as "false" is truthy and must never switch anything on. Null and
 * absent optional fields are the same here, and fields the parser does not know are ignored.
 */
function assertStoredRule(rule: Rule): void {
    const input: Record<string, unknown> = Object.fromEntries(
        STORED_RULE_FIELDS.map(key => [key, rule[key]] as const)
            .filter(([key, value]) => key === 'referenceId' || key === 'groupId' || (value !== undefined && value !== null)),
    );
    // Writes require at least 0.5. A lower saved value still runs, because the action floor applies to it.
    const legacy = typeof rule.threshold === 'number' && rule.threshold >= 0 && rule.threshold < MATCH_THRESHOLDS.min;
    input.threshold = legacy ? MATCH_THRESHOLDS.min : rule.threshold;
    parseRule(input);
    if (rule.type === 'text') assert(rule.text?.configured, 'text_policy_configuration_required');
}

/**
 * Checks a saved rule with the same parser that guards writes, plus the pinned
 * model's context limits. A rule with an issue is never evaluated, reviewed, approved or
 * enforced, and never fails the other rules. Returns the reason code, or null when usable.
 */
export function storedRuleIssue(rule: Rule, settings: Settings): string | null {
    try {
        assertStoredRule(rule);
        return textBudgetIssue(rule, settings, 'x');
    } catch (e) {
        return e instanceof AppError ? e.code : 'invalid_rule_configuration';
    }
}

// Fingerprints must stay computable for malformed saved rules: callers hash every enabled
// rule, so throwing here would fail the valid ones. Well-formed input hashes exactly as before.
function fingerprintGate(rule: Rule, settings: Settings): unknown {
    try {
        parseConfidenceGate(rule.confidenceGate);
    } catch {
        return ['invalid_confidence_gate', rule.confidenceGate];
    }
    return effectiveConfidenceGate(rule, settings);
}

export function fingerprint(rule: Rule, images: ReferenceImage[], settings: Settings): string {
    const { approval, revision, createdAt, updatedAt, enabled, ...policy } = rule;
    const isScore = rule.type === 'score';
    const isChoice = rule.type === 'choice';
    const isPrimitive = isScore || isChoice;
    const isTextModality =
        rule.type === 'text'
        || (isScore && rule.score?.modality === 'text')
        || (isChoice && rule.choice?.modality === 'text');
    const gate = fingerprintGate(rule, settings);
    const includeConfidenceGate = gate !== null && (isPrimitive || (rule.confidenceGate !== undefined && rule.confidenceGate !== null));
    const hasExemplars = Array.isArray(rule.exemplars) && rule.exemplars.length > 0;
    const exemplarEntries = hasExemplars
        ? rule.exemplars!
            .map(ex => {
                if (typeof ex?.imageId !== 'string') return ['invalid_exemplar', ex ?? null];
                const idLower = ex.imageId.toLowerCase();
                const img = images.find(i => i.guildId === rule.guildId && i.id.toLowerCase() === idLower);
                return [
                    idLower,
                    img?.sha256 ?? null,
                    img?.revision ?? null,
                    img?.hashVersion ?? null,
                    img?.objectKey ?? null,
                    ex.label,
                    ex.note ?? null,
                ];
            })
            .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
        : null;

    const payload = {
        ...(rule.type === 'text' ? { textVersion: TEXT_VERSION, modality: 'text', textEnabled: settings.textModerationEnabled === true } : {}),
        ...(rule.type === 'content' ? { contentVersion: CONTENT_VERSION, contextPolicy: settings.contentMessageContext === true } : {}),
        ...(isScore
            ? {
                scoreVersion: SCORE_VERSION,
                scoreEnabled: settings.scoreRulesEnabled === true,
                modality: isTextModality ? 'text' : 'image',
                ...(isTextModality
                    ? { textEnabled: settings.textModerationEnabled === true }
                    : { contextPolicy: settings.contentMessageContext === true }),
            }
            : {}),
        ...(isChoice
            ? {
                choiceVersion: CHOICE_VERSION,
                choiceEnabled: settings.choiceRulesEnabled === true,
                modality: isTextModality ? 'text' : 'image',
                ...(isTextModality
                    ? { textEnabled: settings.textModerationEnabled === true }
                    : { contextPolicy: settings.contentMessageContext === true }),
            }
            : {}),
        ...(rule.localize === true ? { localize: true, boxLocalizationEnabled: settings.boxLocalizationEnabled === true } : {}),
        ...(includeConfidenceGate ? { confidenceGate: gate } : {}),
        ...(exemplarEntries !== null ? { exemplars: exemplarEntries, exemplarsEnabled: settings.exemplarsEnabled === true } : {}),
        policy,
        hashScheme: isTextModality ? 'utf8-exact-v1' : NORMALIZATION_HASH_VERSION,
        model: settings.model,
        prompt: rule.type === 'text'
            ? TEXT_VERSION
            : isScore
                ? SCORE_VERSION
                : isChoice
                    ? CHOICE_VERSION
                    : PROMPT_VERSION,
        thresholds: settings.thresholds,
        refs: referencesFor(rule, images).map(i => [i.id, i.sha256, i.revision, i.hashVersion ?? null, i.objectKey]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    };
    return createHash('sha256').update(canonicalJson(payload)).digest('hex');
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

export type CalibrationExclusion =
    | 'different_model'
    | 'different_configuration'
    | 'exact_hash_match'
    | 'insufficient_evidence'
    | 'low_confidence'
    | 'different_modality'
    | 'duplicate_sample'
    | 'rule_configuration_invalid'
    | 'calibration_not_required';

export interface CalibrationTrialEligibility {
    /** Recorded for exactly this rule, model, references and thresholds. */
    current: boolean;
    /** Adds to the positive or negative total that approval requires. */
    counted: boolean;
    reason: CalibrationExclusion | null;
}

export interface CalibrationAssessment {
    readiness: CalibrationReadiness;
    /** The error approval returns right now, or null when the evidence is sufficient. */
    blocker: string | null;
    configurationIssue: string | null;
    trials: Map<Calibration, CalibrationTrialEligibility>;
}

function isSevereRule(rule: Rule): boolean {
    const entries: unknown = rule.type === 'score' ? rule.score?.levels : rule.type === 'choice' ? rule.choice?.categories : [];
    // A malformed saved list cannot show that it is harmless, so it needs the larger evidence set.
    return isSevere(rule.action) || !Array.isArray(entries) || entries.some(e => isSevere(e?.action));
}

function trialExclusion(rule: Rule, settings: Settings, fp: string, t: Calibration): CalibrationExclusion | null {
    if (t.fingerprint !== fp) return t.model !== null && t.model !== settings.model ? 'different_model' : 'different_configuration';
    if (t.provenance === 'exact_hash') return 'exact_hash_match';
    if (t.model !== settings.model) return 'different_model';
    if (t.content?.status === 'insufficient_evidence' || t.text?.status === 'insufficient_evidence') return 'insufficient_evidence';
    if (t.score?.status === 'low_confidence' || t.choice?.status === 'low_confidence') return 'low_confidence';
    if ((t.score !== undefined || t.choice !== undefined) && t.probability === null) return 'insufficient_evidence';
    const sameModality = rule.type === 'text'
        ? t.text?.modality === 'text'
        : rule.type === 'score'
            ? (t.score?.modality === rule.score?.modality && !t.text && !t.content && !t.choice)
            : rule.type === 'choice'
                ? (t.choice?.modality === rule.choice?.modality && !t.text && !t.content && !t.score)
                : (!t.text && !t.score && !t.choice);
    return sameModality ? null : 'different_modality';
}

function calibrationSampleKey(t: Calibration): string {
    if (t.text) return `text:${t.sampleSha256}`;
    if (t.score) return `score:${t.score.modality}:${t.sampleSha256}`;
    if (t.choice) return `choice:${t.choice.modality}:${t.sampleSha256}`;
    return t.content ? `${t.sampleSha256}:${t.content.contextSha256 ?? 'image_only'}` : t.sampleSha256;
}

/**
 * The one decision on calibration evidence. Approval enforces `blocker`; history, model
 * comparison and the Activity only report this result, so they cannot disagree with it.
 */
export function assessCalibration(
    rule: Rule,
    images: ReferenceImage[],
    settings: Settings,
    calibrations: readonly Calibration[],
): CalibrationAssessment {
    const fp = fingerprint(rule, images, settings);
    const configurationIssue = storedRuleIssue(rule, settings);
    const own = calibrations.filter(t => t.ruleId === rule.id);
    const trials = new Map<Calibration, CalibrationTrialEligibility>();
    const needsTrials = rule.type !== 'any_image';
    const severe = isSevereRule(rule);
    const readiness: CalibrationReadiness = {
        model: settings.model,
        fingerprint: fp,
        positives: 0,
        negatives: 0,
        requiredPositives: needsTrials ? (severe ? 5 : 1) : 0,
        requiredNegatives: needsTrials ? (severe ? 20 : 1) : 0,
        truePositives: 0,
        falsePositives: 0,
        conflictingLabels: false,
        exactHashFalsePositive: false,
        ready: false,
    };
    if (configurationIssue !== null || !needsTrials) {
        const reason = needsTrials ? 'rule_configuration_invalid' : 'calibration_not_required';
        for (const t of own) trials.set(t, { current: t.fingerprint === fp, counted: false, reason });
        const blocker = rule.mode === 'semantic'
            ? 'semantic_automatic_enforcement_not_supported'
            : configurationIssue ?? (settings.anyImageEnabled ? null : 'any_image_mode_disabled');
        return { readiness: { ...readiness, ready: blocker === null }, blocker, configurationIssue, trials };
    }

    const bySample = new Map<string, Calibration>();
    const positives = new Set<string>(), negatives = new Set<string>(), detected = new Set<string>();
    let modelFalsePositives = 0;
    for (const t of own) {
        const reason = trialExclusion(rule, settings, fp, t);
        if (reason) {
            trials.set(t, { current: t.fingerprint === fp, counted: false, reason });
            // Deterministic false positives must not disappear from approval review.
            if (reason === 'exact_hash_match' && !t.expected && t.predicted) readiness.exactHashFalsePositive = true;
            continue;
        }
        // Repeating a sample must not hide an earlier model false positive.
        if (!t.expected && t.predicted) modelFalsePositives++;
        const key = calibrationSampleKey(t), old = bySample.get(key);
        if (old && old.expected !== t.expected) readiness.conflictingLabels = true;
        const total = t.expected ? positives : negatives;
        const counted = !old && !total.has(t.sampleSha256);
        trials.set(t, { current: true, counted, reason: counted ? null : 'duplicate_sample' });
        if (old) continue;
        bySample.set(key, t);
        total.add(t.sampleSha256);
        if (t.expected && t.predicted) detected.add(t.sampleSha256);
        if (!t.expected && t.predicted) readiness.falsePositives++;
    }
    readiness.positives = positives.size;
    readiness.negatives = negatives.size;
    readiness.truePositives = detected.size;
    if (readiness.falsePositives === 0) readiness.falsePositives = modelFalsePositives;

    const needsReferences = rule.type === 'individual' || rule.type === 'group' || rule.type === 'any_match';
    let blocker: string | null = null;
    if (rule.mode === 'semantic') blocker = 'semantic_automatic_enforcement_not_supported';
    else if (needsReferences && referencesFor(rule, images).length === 0) blocker = 'no_active_references';
    else if (readiness.exactHashFalsePositive) blocker = 'calibration_failed';
    else if (readiness.conflictingLabels) blocker = 'conflicting_calibration_labels';
    else if (readiness.falsePositives > 0) blocker = 'calibration_failed';
    else if (readiness.positives < readiness.requiredPositives || readiness.negatives < readiness.requiredNegatives) blocker = 'more_labeled_examples_required';
    else if (readiness.truePositives === 0) blocker = 'calibration_failed';
    readiness.ready = blocker === null;
    return { readiness, blocker, configurationIssue, trials };
}

export function summarizeCalibrationReadiness(
    rule: Rule,
    images: ReferenceImage[],
    settings: Settings,
    calibrations: readonly Calibration[],
): CalibrationReadiness {
    return assessCalibration(rule, images, settings, calibrations).readiness;
}

export interface Decision {
    rule: Rule;
    match: Match;
    action: Action;
    deleteMessage: boolean;
    execute: boolean;
    reason: string;
    timeoutSeconds?: number;
    reviewChannelId?: string | null;
}

function isLowConfidenceMatch(rule: Rule, m: Match, settings: Settings): boolean {
    const gate = effectiveConfidenceGate(rule, settings);
    if (m.provenance === 'content' && m.content) {
        if (m.content.blockedReasons.includes('low_confidence')) return true;
        if (gate !== null) {
            const rc = m.content.readabilityConfidence;
            const cc = m.content.contextConfidence;
            if (typeof rc === 'number' && Number.isFinite(rc) && rc < gate) return true;
            if (typeof cc === 'number' && Number.isFinite(cc) && cc < gate) return true;
        }
        return false;
    }
    if (m.provenance === 'text' && m.text) {
        if (m.text.blockedReasons.includes('low_confidence')) return true;
        if (gate !== null) {
            const cc = m.text.contextConfidence;
            if (typeof cc === 'number' && Number.isFinite(cc) && cc < gate) return true;
        }
        return false;
    }
    if (m.provenance === 'score' && m.score) {
        if (m.probability === null && !m.score.blockedReasons.includes('low_confidence')) return false;
        if (m.score.status === 'low_confidence' || m.score.blockedReasons.includes('low_confidence')) return true;
        if (gate !== null && (!Number.isFinite(m.score.confidence) || m.score.confidence < gate)) return true;
        return false;
    }
    if (m.provenance === 'choice' && m.choice) {
        if (m.probability === null && !m.choice.blockedReasons.includes('low_confidence')) return false;
        if (m.choice.status === 'low_confidence' || m.choice.blockedReasons.includes('low_confidence')) return true;
        if (gate !== null && (!Number.isFinite(m.choice.confidence) || m.choice.confidence < gate)) return true;
        return false;
    }
    return false;
}

function scoreLevelFor(rule: Rule, m: Match): ScoreLevel | null {
    if (rule.type !== 'score' || !rule.score || !m.score) return null;
    const idx = m.score.selectedLevel?.score;
    if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0 || idx >= rule.score.levels.length) return null;
    const canonical = rule.score.levels[idx];
    return canonical && canonical.score === idx ? canonical : null;
}

function choiceCategoryFor(rule: Rule, m: Match): ChoiceCategory | null {
    if (rule.type !== 'choice' || !rule.choice || !m.choice) return null;
    const key = m.choice.choice;
    if (typeof key !== 'string' || m.choice.selectedCategory?.key !== key) return null;
    return rule.choice.categories.find(c => c.key === key) ?? null;
}

function matchNeedsReview(rule: Rule, m: Match, settings: Settings): boolean {
    if (isLowConfidenceMatch(rule, m, settings)) return true;
    if (m.provenance === 'text' && m.text) return m.text.status === 'insufficient_evidence';
    if (m.provenance === 'content' && m.content) return m.content.status === 'insufficient_evidence';
    if (m.provenance === 'score' && m.score) {
        return m.score.blockedReasons.includes('verification_conflict')
            || m.score.blockedReasons.includes('verification_failed')
            || (m.probability === null && m.score.blockedReasons.length > 0);
    }
    if (m.provenance === 'choice' && m.choice) {
        return m.choice.blockedReasons.includes('verification_conflict')
            || m.choice.blockedReasons.includes('verification_failed')
            || (m.probability === null && m.choice.blockedReasons.length > 0);
    }
    return false;
}

function matchEligibleFlag(rule: Rule, m: Match, settings: Settings): boolean {
    if (isLowConfidenceMatch(rule, m, settings)) return false;
    const ev = m.text ?? m.content ?? m.score ?? m.choice;
    return ev?.eligible === true;
}

function matchUnblockedFlag(m: Match): boolean {
    const ev = m.text ?? m.content ?? m.score ?? m.choice;
    return !((ev?.blockedReasons.length) ?? 0);
}

function matchFloor(rule: Rule, m: Match, settings: Settings): number {
    if (rule.type === 'score') {
        const lvl = scoreLevelFor(rule, m);
        return lvl ? Math.max(rule.threshold, settings.thresholds[lvl.action]) : effectiveThreshold(rule, settings);
    }
    if (rule.type === 'choice') {
        const cat = choiceCategoryFor(rule, m);
        return cat ? Math.max(rule.threshold, cat.threshold, settings.thresholds[cat.action]) : effectiveThreshold(rule, settings);
    }
    return effectiveThreshold(rule, settings);
}

// A usable rule that could not fit this one message on the pinned model.
function isBudgetAbstention(m: Match): boolean {
    const evidence = m.text ?? m.score ?? m.choice;
    return m.probability === null && (evidence?.blockedReasons.some(r => TEXT_BUDGET_ISSUES.includes(r)) ?? false);
}

export function resolvePolicy(rules: Rule[], matches: Match[], settings: Settings, images: ReferenceImage[]): Decision | null {
    // An abstention asks for review only when the rules that did run decide nothing.
    const evaluated = matches.filter(m => !isBudgetAbstention(m));
    return (evaluated.length < matches.length ? resolveMatches(rules, evaluated, settings, images) : null)
        ?? resolveMatches(rules, matches, settings, images);
}

function resolveMatches(rules: Rule[], matches: Match[], settings: Settings, images: ReferenceImage[]): Decision | null {
    const issues = new Map(rules.map(r => [r, storedRuleIssue(r, settings)] as const));
    const eligible = rules.filter(r =>
        r.enabled
        && (issues.get(r) === null || REFERENCE_BINDING_ISSUES.includes(issues.get(r)!))
        && (r.type !== 'text' || settings.textModerationEnabled === true)
        && (r.type !== 'any_image' || settings.anyImageEnabled)
        && (r.mode !== 'semantic' || settings.semanticEnabled)
        && (r.type !== 'score' || (settings.scoreRulesEnabled === true && r.score !== undefined && (r.score.modality !== 'text' || settings.textModerationEnabled === true)))
        && (r.type !== 'choice' || (settings.choiceRulesEnabled === true && r.choice !== undefined && (r.choice.modality !== 'text' || settings.textModerationEnabled === true))),
    );

    // Use the same validity checks and precedence for action and review candidates.
    const candidates = eligible.flatMap(rule => {
        const fp = fingerprint(rule, images, settings);
        const refs = referencesFor(rule, images);
        const valid = matches.filter(m => {
            if (m.ruleId !== rule.id) return false;
            if (rule.type === 'text') {
                return m.provenance === 'text'
                    && m.text?.modality === 'text'
                    && m.policyFingerprint === fp
                    && m.model === settings.model
                    && m.referenceId === null
                    && (m.probability === null ? m.text.status === 'insufficient_evidence' : Number.isFinite(m.probability) && m.probability >= 0 && m.probability <= 1);
            }
            if (rule.type === 'content') {
                return m.provenance === 'content'
                    && m.policyFingerprint === fp
                    && m.content !== undefined
                    && m.model === settings.model
                    && m.referenceId === null
                    && m.probability !== null
                    && Number.isFinite(m.probability)
                    && m.probability >= 0
                    && m.probability <= 1;
            }
            if (rule.type === 'score') {
                const lvl = scoreLevelFor(rule, m);
                return m.provenance === 'score'
                    && m.score !== undefined
                    && m.score.version === SCORE_VERSION
                    && m.score.modality === rule.score?.modality
                    && lvl !== null
                    && Number.isFinite(m.score.confidence)
                    && m.score.confidence >= 0
                    && m.score.confidence <= 1
                    && m.policyFingerprint === fp
                    && m.model === settings.model
                    && m.referenceId === null
                    && (m.probability === null
                        ? (m.score.status === 'low_confidence' || m.score.blockedReasons.length > 0)
                        : (Number.isFinite(m.probability) && m.probability >= 0 && m.probability <= 1));
            }
            if (rule.type === 'choice') {
                const cat = choiceCategoryFor(rule, m);
                return m.provenance === 'choice'
                    && m.choice !== undefined
                    && m.choice.version === CHOICE_VERSION
                    && m.choice.modality === rule.choice?.modality
                    && cat !== null
                    && Number.isFinite(m.choice.confidence)
                    && m.choice.confidence >= 0
                    && m.choice.confidence <= 1
                    && m.policyFingerprint === fp
                    && m.model === settings.model
                    && m.referenceId === null
                    && (m.probability === null
                        ? (m.choice.status === 'low_confidence' || m.choice.blockedReasons.length > 0)
                        : (Number.isFinite(m.probability) && m.probability >= 0 && m.probability <= 1));
            }
            if (['content', 'text', 'score', 'choice'].includes(m.provenance ?? '')) return false;
            if (m.provenance === 'exact_hash') {
                return m.probability === null
                    && m.model === null
                    && !m.verified
                    && m.policyFingerprint === fp
                    && refs.some(ref => ref.id === m.referenceId && ref.revision === m.referenceRevision && ref.hashVersion === m.hashVersion && ref.hashVersion === NORMALIZATION_HASH_VERSION);
            }
            return (m.policyFingerprint === undefined || (m.policyFingerprint === fp && refs.some(ref => ref.id === m.referenceId && ref.revision === m.referenceRevision)))
                && m.probability !== null
                && Number.isFinite(m.probability)
                && m.probability >= 0
                && m.probability <= 1
                && m.model === settings.model;
        })
            // Conservative verification tie-breaker: sort unverified ahead of verified on exact ties so conflicting unverified evidence suppresses severe execution.
            .sort((a, b) =>
                Number(matchEligibleFlag(rule, b, settings)) - Number(matchEligibleFlag(rule, a, settings))
                || Number(matchNeedsReview(rule, b, settings)) - Number(matchNeedsReview(rule, a, settings))
                || Number(b.provenance === 'exact_hash') - Number(a.provenance === 'exact_hash')
                || Number(matchUnblockedFlag(b)) - Number(matchUnblockedFlag(a))
                || ((b.score?.eligible ? b.score.selectedLevel.score : -1) - (a.score?.eligible ? a.score.selectedLevel.score : -1))
                || (b.probability ?? 0) - (a.probability ?? 0)
                || a.attachmentId.localeCompare(b.attachmentId)
                || (a.referenceId ?? '').localeCompare(b.referenceId ?? '')
                || Number(a.verified) - Number(b.verified),
            );
        const top = valid[0];
        return top ? [{ rule, match: top, floor: matchFloor(rule, top, settings), fp }] : [];
    }).sort((a, b) => b.rule.priority - a.rule.priority || rank[a.rule.type] - rank[b.rule.type] || a.rule.id.localeCompare(b.rule.id));

    const selected = candidates.find(c => {
        const { rule, match, floor } = c;
        const lowConf = isLowConfidenceMatch(rule, match, settings);
        if (match.provenance === 'content' || match.provenance === 'text') {
            const ev = (match.text ?? match.content)!;
            return (ev.eligible && !lowConf && match.probability !== null && match.probability >= floor)
                || ev.status === 'insufficient_evidence'
                || lowConf;
        }
        if (match.provenance === 'score') {
            const lvl = scoreLevelFor(rule, match)!;
            return (match.score!.eligible && !lowConf && lvl.action !== 'none' && match.probability !== null && match.probability >= floor)
                || matchNeedsReview(rule, match, settings);
        }
        if (match.provenance === 'choice') {
            const cat = choiceCategoryFor(rule, match)!;
            return (match.choice!.eligible && !lowConf && cat.action !== 'none' && match.probability !== null && match.probability >= floor)
                || matchNeedsReview(rule, match, settings);
        }
        return match.provenance === 'exact_hash' || (match.probability !== null && match.probability >= floor);
    });

    if (!selected) {
        if (settings.uncertain === 'ignore')
            return null;
        // If review >= floor this half-open band is empty; action selection still wins.
        const uncertain = candidates.find(c => {
            if (c.match.provenance === 'exact_hash' || c.match.probability === null) return false;
            if (c.match.provenance === 'score') {
                const lvl = scoreLevelFor(c.rule, c.match);
                if (!lvl || lvl.action === 'none') return false;
                if (c.match.score!.blockedReasons.some(r => r !== 'threshold_not_met')) return false;
            } else if (c.match.provenance === 'choice') {
                const cat = choiceCategoryFor(c.rule, c.match);
                if (!cat || cat.action === 'none') return false;
                if (c.match.choice!.blockedReasons.some(r => r !== 'threshold_not_met')) return false;
            } else if ((c.match.text ?? c.match.content)?.blockedReasons.length) {
                return false;
            }
            return c.match.probability >= settings.thresholds.review && c.match.probability < c.floor;
        });
        if (!uncertain) return null;
        const reviewChannelId = uncertain.match.provenance === 'choice'
            ? choiceCategoryFor(uncertain.rule, uncertain.match)?.reviewChannelId
            : undefined;
        return {
            rule: uncertain.rule,
            match: uncertain.match,
            action: 'review',
            deleteMessage: false,
            execute: false,
            reason: 'uncertain',
            ...(reviewChannelId !== undefined ? { reviewChannelId } : {}),
        };
    }

    const { rule, match, fp } = selected;
    const choiceCat = match.provenance === 'choice' ? choiceCategoryFor(rule, match) : null;
    const reviewChannelId = match.provenance === 'choice' ? (choiceCat?.reviewChannelId ?? null) : undefined;

    if (isLowConfidenceMatch(rule, match, settings)) {
        return {
            rule,
            match,
            action: 'review',
            deleteMessage: false,
            execute: false,
            reason: 'low_confidence',
            ...(reviewChannelId !== undefined ? { reviewChannelId } : {}),
        };
    }

    if (['content', 'text'].includes(match.provenance ?? '') && !(match.text ?? match.content)?.eligible) {
        return {
            rule,
            match,
            action: 'review',
            deleteMessage: false,
            execute: false,
            reason: (match.text ?? match.content)?.blockedReasons.join(',') || 'insufficient_evidence',
        };
    }

    if (['score', 'choice'].includes(match.provenance ?? '') && !(match.score ?? match.choice)?.eligible) {
        return {
            rule,
            match,
            action: 'review',
            deleteMessage: false,
            execute: false,
            reason: (match.score ?? match.choice)?.blockedReasons.join(',') || 'insufficient_evidence',
            ...(reviewChannelId !== undefined ? { reviewChannelId } : {}),
        };
    }

    let resolvedAction: Action = rule.action;
    let resolvedDelete = rule.deleteMessage || rule.action === 'delete';
    let resolvedTimeout: number | undefined;
    if (match.provenance === 'score') {
        const lvl = scoreLevelFor(rule, match)!;
        resolvedAction = lvl.action;
        resolvedDelete = lvl.deleteMessage || lvl.action === 'delete';
        resolvedTimeout = lvl.timeoutSeconds;
    } else if (match.provenance === 'choice') {
        const cat = choiceCat!;
        resolvedAction = cat.action;
        resolvedDelete = cat.deleteMessage || cat.action === 'delete';
        resolvedTimeout = cat.timeoutSeconds;
    }

    let reason = 'eligible';
    const bindingIssue = issues.get(rule) ?? null;
    if (bindingIssue !== null)
        reason = bindingIssue;
    else if (!settings.enforcement)
        reason = 'monitoring_only';
    else if (!rule.automatic)
        reason = 'rule_not_automatic';
    else if (!isPunitive(resolvedAction))
        reason = 'nonpunitive';
    else if (rule.mode === 'semantic')
        reason = 'semantic_review_only';
    else if (isSevere(resolvedAction) && !settings.highImpactEnabled)
        reason = 'high_impact_disabled';
    else if ((rule.secondVerification || isSevere(resolvedAction)) && !match.verified && rule.type !== 'any_image')
        reason = 'verification_required';
    else if (rule.approval?.fingerprint !== fp)
        reason = 'calibration_approval_required';

    if (match.provenance === 'exact_hash' && reason !== 'eligible')
        return { rule, match, action: 'review', deleteMessage: false, execute: false, reason: `exact_hash:${reason}` };

    return {
        rule,
        match,
        action: resolvedAction,
        deleteMessage: resolvedDelete,
        execute: reason === 'eligible',
        reason,
        ...(resolvedTimeout !== undefined ? { timeoutSeconds: resolvedTimeout } : {}),
        ...(reviewChannelId !== undefined ? { reviewChannelId } : {}),
    };
}
