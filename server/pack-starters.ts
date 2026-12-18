import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { assert, DEFAULT_SETTINGS } from '../shared/domain.js';
import { CONTENT_PRESETS, CONTENT_VERSION } from '../shared/content.js';
import { CHOICE_STARTERS, SCORE_STARTERS } from '../shared/primitives.js';
import { PACK_FORMAT, PACK_FORMAT_V2, type Pack, type PackComponent, type PackFormat } from '../shared/packs.js';
import { packDigest } from './packs.js';
import { NORMALIZATION_HASH_VERSION } from './images.js';

export interface StarterPackSummary {
    id: string;
    name: string;
    description: string;
    format: PackFormat;
    v2Features: readonly string[];
}

export const STARTER_PACKS: readonly StarterPackSummary[] = [
    { id: 'reviewed-scam-references', name: 'Scam references', description: '33 owner-reviewed scam examples. Reference matching only; no measured model accuracy.', format: PACK_FORMAT, v2Features: [] },
    { id: 'image-scam-analysis', name: 'Image scam analysis', description: 'Editable criteria, exclusions, readability and context gates. Supplied template; not evaluated.', format: PACK_FORMAT, v2Features: [] },
    { id: 'combined-scam-setup', name: 'Combined scam setup', description: 'Separate reference-match and content-analysis rules. References do not condition the content prompt.', format: PACK_FORMAT, v2Features: [] },
    { id: 'custom-template', name: 'Custom policy template', description: 'Adapt observable criteria and exclusions before testing and approving.', format: PACK_FORMAT, v2Features: [] },
    { id: 'jev-1.16-moderation-suite-v2', name: 'Jev 1.16 moderation suite', description: 'Packs v2 starter showcasing a score severity rubric, multi-class choice triage taxonomy, and localized image content rule with confidence gates. Disabled and review-only; not evaluated.', format: PACK_FORMAT_V2, v2Features: ['score', 'choice', 'box', 'confidence_gate'] },
];
export function scamReferenceComponent(dependencies: string[] = []): PackComponent {
    return { id: 'reference-rule', kind: 'rules', name: 'Known scam reference match (review first)', dependencies, value: { type: 'group', referenceId: null, groupId: 'scam-references', mode: 'exact', threshold: .9, action: 'review', timeoutSeconds: 600, deleteMessage: false, priority: 1, enabled: false, automatic: false, secondVerification: true, reason: 'Review a match to owner-reviewed scam references' } };
}
const MAX_STARTER_CACHE_ENTRIES = 64;
const starterPackCache = new Map<string, Pack>();
const starterPackInFlight = new Map<string, Promise<Pack>>();
async function buildStarterPack(resolvedRoot: string, id: string): Promise<Pack> {
    const starter = STARTER_PACKS.find(s => s.id === id);
    assert(starter, 'starter_not_found', 404);
    if (id === 'jev-1.16-moderation-suite-v2') {
        const scamContent = structuredClone(CONTENT_PRESETS.find(p => p.id === 'scams')!.definition);
        const scoreDefinition = structuredClone(SCORE_STARTERS.find(s => s.id === 'harassment_toxicity_text')!.definition);
        const choiceDefinition = structuredClone(CHOICE_STARTERS.find(s => s.id === 'moderation_triage_text')!.definition);
        const pack: Pack = {
            format: PACK_FORMAT_V2,
            id,
            version: '1.0.0',
            description: starter.description,
            compatibility: {
                app: '0.1.0',
                schema: '004',
                prompt: CONTENT_VERSION,
                model: 'jev-1.16.0',
                normalization: NORMALIZATION_HASH_VERSION,
            },
            provenance: {
                source: 'TypeCheck supplied Jev 1.16 Packs v2 starter templates (score rubric, choice triage taxonomy, localized content analysis); no bundled reference images',
                redistribution: 'Supplied policy templates are MIT-licensed with TypeCheck; no model accuracy or destination suitability is implied.',
            },
            components: [
                {
                    id: 'localized-scam-definition',
                    kind: 'definitions',
                    name: 'Localized scam image analysis',
                    dependencies: [],
                    value: { content: scamContent },
                },
                {
                    id: 'score-severity-rubric',
                    kind: 'rules',
                    name: 'Harassment and toxicity severity rubric (review first)',
                    dependencies: [],
                    value: {
                        type: 'score',
                        score: scoreDefinition,
                        referenceId: null,
                        groupId: null,
                        mode: 'exact',
                        threshold: 0.75,
                        confidenceGate: 0.7,
                        action: 'review',
                        timeoutSeconds: 600,
                        deleteMessage: false,
                        priority: 2,
                        enabled: false,
                        automatic: false,
                        secondVerification: true,
                        reason: 'Review graduated harassment or toxicity severity score before action',
                    },
                },
                {
                    id: 'choice-moderation-triage',
                    kind: 'rules',
                    name: 'Moderation triage taxonomy (review first)',
                    dependencies: [],
                    value: {
                        type: 'choice',
                        choice: choiceDefinition,
                        referenceId: null,
                        groupId: null,
                        mode: 'exact',
                        threshold: 0.75,
                        confidenceGate: 0.7,
                        action: 'review',
                        timeoutSeconds: 600,
                        deleteMessage: false,
                        priority: 1,
                        enabled: false,
                        automatic: false,
                        secondVerification: true,
                        reason: 'Review single-pass moderation triage classification before action',
                    },
                },
                {
                    id: 'localized-content-rule',
                    kind: 'rules',
                    name: 'Localized image scam analysis (review first)',
                    dependencies: [],
                    value: {
                        type: 'content',
                        content: structuredClone(scamContent),
                        referenceId: null,
                        groupId: null,
                        mode: 'exact',
                        threshold: 0.9,
                        localize: true,
                        confidenceGate: 0.75,
                        action: 'review',
                        timeoutSeconds: 600,
                        deleteMessage: false,
                        priority: 0,
                        enabled: false,
                        automatic: false,
                        secondVerification: true,
                        reason: 'Review localized apparent scam content with confidence gate',
                    },
                },
            ],
            assets: [],
            policy: null,
            evidence: [],
        };
        const digest = packDigest(pack);
        pack.evidence.push({
            kind: 'template',
            digest,
            source: 'Bundled TypeCheck Jev 1.16 Packs v2 starter',
            details: {
                format: PACK_FORMAT_V2,
                targetModel: 'jev-1.16.0',
                features: [...starter.v2Features],
                modelEvaluation: 'not performed',
                liveValidation: 'not performed',
                limitations: 'No accuracy claim, no held-out split, no destination approval. Imported rules remain disabled and review-only.',
            },
        });
        return pack;
    }
    const pack: Pack = { format: PACK_FORMAT, id, version: '1.0.0', description: starter.description, compatibility: { app: '0.1.0', schema: '004', prompt: CONTENT_VERSION, model: DEFAULT_SETTINGS.model, normalization: NORMALIZATION_HASH_VERSION }, provenance: { source: 'TypeCheck supplied starter; reference images supplied and reviewed by project owner on 2026-10-17', redistribution: 'Supplied image redistribution rights are not established. MIT code licensing does not grant image rights.' }, components: [], assets: [], policy: null, evidence: [] };
    if (['reviewed-scam-references', 'combined-scam-setup'].includes(id)) {
        pack.components.push({ id: 'scam-references', kind: 'groups', name: 'Starter scams (user-reviewed)', dependencies: [], value: {} });
        const manifest = JSON.parse(await readFile(resolve(resolvedRoot, 'data/scams/manifest.json'), 'utf8'));
        assert(Array.isArray(manifest?.images), 'invalid_starter_manifest');
        for (const entry of manifest.images) {
            assert(/^images\/scam_[a-z0-9_]+\.(jpg|png)$/.test(entry.file), 'invalid_starter_path');
            const bytes = await readFile(resolve(resolvedRoot, 'data/scams', entry.file));
            assert(createHash('sha256').update(bytes).digest('hex') === entry.sha256, 'starter_checksum_mismatch');
            const asset = 'asset-' + entry.sha256, component = 'reference-' + entry.sha256.slice(0, 32);
            pack.assets.push({ id: asset, sha256: entry.sha256, base64: bytes.toString('base64') });
            pack.components.push({ id: component, kind: 'images', name: entry.file.slice(7), dependencies: ['scam-references'], value: { groupId: 'scam-references', enabled: true, asset } });
        }
    }
    if (id !== 'reviewed-scam-references') {
        const content = CONTENT_PRESETS.find(p => p.id === (id === 'custom-template' ? 'custom' : 'scams'))!.definition;
        pack.components.push({ id: 'analysis-definition', kind: 'definitions', name: id === 'custom-template' ? 'Custom observable policy' : 'Image scam analysis', dependencies: [], value: { content } });
        pack.components.push({ id: 'analysis-rule', kind: 'rules', name: id === 'custom-template' ? 'Custom policy (configure first)' : 'Image scam analysis (review first)', dependencies: [], value: { type: 'content', content, referenceId: null, groupId: null, mode: 'exact', threshold: .9, action: 'review', timeoutSeconds: 600, deleteMessage: false, priority: 0, enabled: false, automatic: false, secondVerification: true, reason: 'Review apparent scam content with visible context' } });
    }
    if (id === 'combined-scam-setup')
        pack.components.push(scamReferenceComponent(pack.components.filter(c => ['groups', 'images'].includes(c.kind)).map(c => c.id)));
    const digest = packDigest(pack);
    pack.evidence.push({ kind: 'template', digest, source: 'Bundled TypeCheck starter', details: { modelEvaluation: 'not performed', liveValidation: 'not performed', limitations: 'No accuracy claim, no held-out split, no destination approval.' } });
    if (pack.assets.length)
        pack.evidence.push({ kind: 'human_review', digest, source: 'data/scams/manifest.json and README.md', details: { reviewer: 'project owner', date: '2026-10-17', sampleCount: pack.assets.length, scope: 'Owner labeled supplied images as scams. Collection is not asserted to be exclusively crypto-related.', dataset: 'Supplied positive examples only; no negative or held-out split.', assetDigests: pack.assets.map(a => a.sha256) } });
    return pack;
}
export async function starterPack(root: string, id: string): Promise<Pack> {
    const starter = STARTER_PACKS.find(s => s.id === id);
    assert(starter, 'starter_not_found', 404);
    const resolvedRoot = resolve(root);
    const cacheKey = `${resolvedRoot}\0${id}`;
    const cached = starterPackCache.get(cacheKey);
    if (cached)
        return structuredClone(cached);
    let pending = starterPackInFlight.get(cacheKey);
    if (!pending) {
        pending = buildStarterPack(resolvedRoot, id).then(pack => {
            if (starterPackCache.size >= MAX_STARTER_CACHE_ENTRIES) {
                const oldest = starterPackCache.keys().next().value;
                if (oldest !== undefined)
                    starterPackCache.delete(oldest);
            }
            starterPackCache.set(cacheKey, pack);
            return pack;
        }).finally(() => {
            starterPackInFlight.delete(cacheKey);
        });
        starterPackInFlight.set(cacheKey, pending);
    }
    return structuredClone(await pending);
}
