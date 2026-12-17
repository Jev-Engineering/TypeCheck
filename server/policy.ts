import { TEXT_VERSION } from '../shared/text.js';
import { CONTENT_VERSION } from '../shared/content.js';
import { createHash } from 'node:crypto';
import { isPunitive, isSevere, type Rule, type ReferenceImage, type Match, type Settings, type Action } from '../shared/domain.js';
import { NORMALIZATION_HASH_VERSION } from './images.js';
import { effectiveThreshold } from '../shared/domain.js';
export const PROMPT_VERSION = 'image-identity-v1';
const rank = { individual: 0, group: 1, any_match: 2, content: 3, text: 4, any_image: 5 };
export function referencesFor(rule: Rule, images: ReferenceImage[]): ReferenceImage[] {
    return images.filter(i => i.guildId === rule.guildId && i.enabled && (rule.type === 'individual' ? i.id === rule.referenceId : rule.type === 'group' ? i.groupId === rule.groupId : rule.type === 'any_match'));
}
export function fingerprint(rule: Rule, images: ReferenceImage[], settings: Settings): string {
    // enabled/automatic gate execution, not detection, so calibration on a disabled or
    // review-only rule stays valid. They are pinned (not dropped) so fingerprints of
    // enabled automatic content/text rules are unchanged. Every payload is key-sorted.
    return digestPayload(policyPayload({ ...rule, enabled: true, automatic: true }, images, settings), true);
}
// Pre-#80 formula: hashed enabled/automatic and, for image rules, database key order.
// Accepted only where an approval or calibration trial recorded before then is checked.
export function legacyFingerprint(rule: Rule, images: ReferenceImage[], settings: Settings): string {
    return digestPayload(policyPayload(rule, images, settings), ['content','text'].includes(rule.type));
}
export function fingerprintCurrent(value: string | null | undefined, rule: Rule, images: ReferenceImage[], settings: Settings): boolean {
    return !!value && (value === fingerprint(rule, images, settings) || value === legacyFingerprint(rule, images, settings));
}
function policyPayload(rule: Rule, images: ReferenceImage[], settings: Settings) {
    const { approval, revision, createdAt, updatedAt, ...policy } = rule;
    return { ...(rule.type === 'text' ? { textVersion: TEXT_VERSION, modality: 'text', textEnabled: settings.textModerationEnabled===true } : {}), ...(rule.type === 'content' ? { contentVersion: CONTENT_VERSION, contextPolicy: settings.contentMessageContext === true } : {}), policy, hashScheme: rule.type === 'text' ? 'utf8-exact-v1' : NORMALIZATION_HASH_VERSION, model: settings.model, prompt: rule.type === 'text' ? TEXT_VERSION : PROMPT_VERSION, thresholds: settings.thresholds,
        refs: referencesFor(rule, images).map(i => [i.id, i.sha256, i.revision, i.hashVersion ?? null, i.objectKey]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))) };
}
function digestPayload(payload: unknown, sorted: boolean): string {
    return createHash('sha256').update(JSON.stringify(sorted ? canonical(payload) : payload)).digest('hex');
}
export interface Decision {
    rule: Rule;
    match: Match;
    action: Action;
    deleteMessage: boolean;
    execute: boolean;
    reason: string;
}
export function resolvePolicy(rules: Rule[], matches: Match[], settings: Settings, images: ReferenceImage[]): Decision | null {
    const eligible = rules.filter(r => r.enabled && (r.type !== 'text' || settings.textModerationEnabled===true) && (r.type !== 'any_image' || settings.anyImageEnabled) && (r.mode !== 'semantic' || settings.semanticEnabled));
    // Use the same validity checks and precedence for action and review candidates.
    const candidates = eligible.flatMap(rule => {
        const floor = effectiveThreshold(rule, settings);
        const valid = matches.filter(m => m.ruleId === rule.id && (rule.type === 'text' ? m.provenance === 'text' && m.text?.modality === 'text' && m.policyFingerprint === fingerprint(rule, images, settings) && m.model === settings.model && m.referenceId === null && (m.probability === null ? m.text.status === 'insufficient_evidence' : Number.isFinite(m.probability) && m.probability >= 0 && m.probability <= 1) : rule.type === 'content' ? m.provenance === 'content' && m.policyFingerprint === fingerprint(rule, images, settings) && m.content !== undefined && m.model === settings.model && m.referenceId === null && m.probability !== null && Number.isFinite(m.probability) && m.probability >= 0 && m.probability <= 1 : ['content','text'].includes(m.provenance??'') ? false : m.provenance === 'exact_hash'
            ? m.probability === null && m.model === null && !m.verified && m.policyFingerprint === fingerprint(rule, images, settings) && referencesFor(rule, images).some(ref => ref.id === m.referenceId && ref.revision === m.referenceRevision && ref.hashVersion === m.hashVersion && ref.hashVersion === NORMALIZATION_HASH_VERSION)
            : (m.policyFingerprint === undefined || (m.policyFingerprint === fingerprint(rule, images, settings) && referencesFor(rule, images).some(ref => ref.id === m.referenceId && ref.revision === m.referenceRevision))) && m.probability !== null && Number.isFinite(m.probability) && m.probability >= 0 && m.probability <= 1 && m.model === settings.model))
            .sort((a, b) => Number((b.text??b.content)?.eligible === true) - Number((a.text??a.content)?.eligible === true) || Number((b.text??b.content)?.status === 'insufficient_evidence') - Number((a.text??a.content)?.status === 'insufficient_evidence') || Number(b.provenance === 'exact_hash') - Number(a.provenance === 'exact_hash') || (b.probability ?? 0) - (a.probability ?? 0) || a.attachmentId.localeCompare(b.attachmentId) || (a.referenceId ?? '').localeCompare(b.referenceId ?? '') || Number(a.verified) - Number(b.verified));
        return valid[0] ? [{ rule, match: valid[0], floor }] : [];
    }).sort((a, b) => b.rule.priority - a.rule.priority || rank[a.rule.type] - rank[b.rule.type] || a.rule.id.localeCompare(b.rule.id));
    const selected = candidates.find(c => ['content','text'].includes(c.match.provenance??'') ? ((c.match.text??c.match.content)!.eligible && c.match.probability !== null && c.match.probability >= c.floor) || (c.match.text??c.match.content)!.status === 'insufficient_evidence' : c.match.provenance === 'exact_hash' || (c.match.probability !== null && c.match.probability >= c.floor));
    if (!selected) {
        if (settings.uncertain === 'ignore')
            return null;
        // If review >= floor this half-open band is empty; action selection still wins.
        // Content/text matches already excluded (warning, reporting, unreadable...) stay out of it.
        const uncertain = candidates.find(c => c.match.provenance !== 'exact_hash' && !(c.match.text??c.match.content)?.blockedReasons.length && c.match.probability !== null && c.match.probability >= settings.thresholds.review && c.match.probability < c.floor);
        return uncertain ? { rule: uncertain.rule, match: uncertain.match, action: 'review', deleteMessage: false, execute: false, reason: 'uncertain' } : null;
    }
    const { rule, match } = selected;
    if (['content','text'].includes(match.provenance??'') && !(match.text??match.content)?.eligible) return { rule, match, action: 'review', deleteMessage: false, execute: false, reason: (match.text??match.content)?.blockedReasons.join(',') || 'insufficient_evidence' };
    let reason = 'eligible';
    if (!settings.enforcement)
        reason = 'monitoring_only';
    else if (!rule.automatic)
        reason = 'rule_not_automatic';
    else if (!isPunitive(rule.action))
        reason = 'nonpunitive';
    else if (rule.mode === 'semantic')
        reason = 'semantic_review_only';
    else if (isSevere(rule.action) && !settings.highImpactEnabled)
        reason = 'high_impact_disabled';
    else if ((rule.secondVerification || isSevere(rule.action)) && !match.verified && rule.type !== 'any_image')
        reason = 'verification_required';
    else if (!fingerprintCurrent(rule.approval?.fingerprint, rule, images, settings))
        reason = 'calibration_approval_required';
    if (match.provenance === 'exact_hash' && reason !== 'eligible')
        return { rule, match, action: 'review', deleteMessage: false, execute: false, reason: `exact_hash:${reason}` };
    return { rule, match, action: rule.action, deleteMessage: rule.deleteMessage || rule.action === 'delete', execute: reason === 'eligible', reason };
}

function canonical(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(canonical);
    if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonical(v)]));
    return value;
}
