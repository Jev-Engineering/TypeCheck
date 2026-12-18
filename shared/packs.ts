import type { ContentDefinition } from './content.js';
import type { PackOrigin, RecordBase, RuleInput, Settings } from './domain.js';
export type { PackOrigin };
export const PACK_FORMAT = 'typecheck-pack-v1';
export const PACK_FORMAT_V2 = 'typecheck-pack-v2';
export const PACK_FORMATS = [PACK_FORMAT, PACK_FORMAT_V2] as const;
export type PackFormat = typeof PACK_FORMATS[number];
export function isPackFormat(value: unknown): value is PackFormat {
    return typeof value === 'string' && (PACK_FORMATS as readonly string[]).includes(value);
}
export const V2_POLICY_SETTING_KEYS = [
    'scoreRulesEnabled',
    'choiceRulesEnabled',
    'boxLocalizationEnabled',
    'confidenceGate',
    'embedModerationEnabled',
    'multimodalStateEnabled',
    'longContextEnabled',
    'replyContextEnabled',
    'exemplarsEnabled',
    'jevRegion',
    'jevGateway',
    'jevZstd',
] as const;
export type V2PolicySettingKey = typeof V2_POLICY_SETTING_KEYS[number];
export const PACK_LIMITS = { bytes: 48 * 1024 * 1024, assets: 250, expanded: 32 * 1024 * 1024, components: 1000 };
export type PackKind = 'groups' | 'images' | 'definitions' | 'rules';
export interface PackComponent {
    id: string;
    kind: PackKind;
    name: string;
    dependencies: string[];
    value: Record<string, any>;
}
export interface Pack {
    format: PackFormat;
    id: string;
    version: string;
    description: string;
    compatibility: {
        app: string;
        schema: string;
        prompt: string;
        normalization: string;
        model: string;
    };
    provenance: {
        source: string;
        redistribution: string;
    };
    components: PackComponent[];
    assets: {
        id: string;
        sha256: string;
        base64: string;
        normalized?: string;
    }[];
    policy: {
        settings: Partial<Settings>;
        bindings: {
            id: string;
            kind: 'channel' | 'role';
            purpose: string;
        }[];
        grants: {
            role: string;
            capabilities: string[];
        }[];
    } | null;
    evidence: {
        kind: 'template' | 'human_review' | 'software' | 'model_evaluation' | 'live';
        digest: string;
        source: string;
        details: Record<string, unknown>;
    }[];
}
export interface Definition extends RecordBase {
    name: string;
    content: ContentDefinition;
    packOrigin?: PackOrigin;
}
export interface PackSelection {
    complete?: boolean;
    components?: {
        kind: PackKind;
        id: string;
    }[];
    name?: string;
    version?: string;
    format?: PackFormat;
}
export interface ImportOptions {
    choices?: Record<string, 'keep' | 'replace'>;
    mappings?: Record<string, string>;
    policy?: boolean;
    restoreDeleted?: boolean;
}
export interface PackPreview {
    token: string;
    digest: string;
    pack: {
        id: string;
        version: string;
        description: string;
        format?: PackFormat;
        v2Features?: string[];
    };
    components: {
        id: string;
        kind: PackKind;
        name: string;
        status: string;
        choice: string;
        dependencies: string[];
    }[];
    bindings: NonNullable<Pack['policy']>['bindings'];
    warnings: string[];
    evidence: {
        kind: string;
        status: string;
        source: string;
    }[];
    intendedRules: {
        name: string;
        policy: RuleInput;
    }[];
    intendedSettings: Partial<Settings> | null;
    policyChanges: {
        setting: string;
        destination: unknown;
        intended: unknown;
    }[];
    grants: {
        role: string;
        capabilities: string[];
        status: string;
    }[];
}

const V2_FEATURE_ORDER = [
    'score',
    'choice',
    'box',
    'confidence_gate',
    'exemplars',
    'embeds',
    'multimodal',
    'long_context',
    'reply_context',
    'jev_routing',
] as const;

function orderV2Features(features: ReadonlySet<string>): string[] {
    return V2_FEATURE_ORDER.filter(f => features.has(f));
}

export function detectComponentV2Features(components: readonly PackComponent[] | null | undefined): string[] {
    const found = new Set<string>();
    if (!Array.isArray(components))
        return [];
    for (const component of components) {
        if (!component || typeof component !== 'object')
            continue;
        if (Array.isArray(component.dependencies) && component.dependencies.some((d: unknown) => typeof d === 'string' && d.startsWith('image:')))
            found.add('exemplars');
        if (component.kind !== 'rules' || !component.value || typeof component.value !== 'object')
            continue;
        const v = component.value;
        if (v.type === 'score' || v.score !== undefined)
            found.add('score');
        if (v.type === 'choice' || v.choice !== undefined)
            found.add('choice');
        if (v.localize === true)
            found.add('box');
        if (v.confidenceGate !== undefined && v.confidenceGate !== null)
            found.add('confidence_gate');
        if (Array.isArray(v.exemplars) && v.exemplars.length > 0)
            found.add('exemplars');
    }
    return orderV2Features(found);
}

export function detectPolicyV2Features(settings: Partial<Settings> | null | undefined): string[] {
    const found = new Set<string>();
    if (!settings || typeof settings !== 'object')
        return [];
    if (settings.scoreRulesEnabled === true)
        found.add('score');
    if (settings.choiceRulesEnabled === true)
        found.add('choice');
    if (settings.boxLocalizationEnabled === true)
        found.add('box');
    if (settings.confidenceGate !== undefined && settings.confidenceGate !== null)
        found.add('confidence_gate');
    if (settings.exemplarsEnabled === true)
        found.add('exemplars');
    if (settings.embedModerationEnabled === true)
        found.add('embeds');
    if (settings.multimodalStateEnabled === true)
        found.add('multimodal');
    if (settings.longContextEnabled === true)
        found.add('long_context');
    if (settings.replyContextEnabled === true)
        found.add('reply_context');
    if (
        (settings.jevRegion !== undefined && settings.jevRegion !== 'global')
        || (settings.jevGateway !== undefined && settings.jevGateway !== 'typesafe')
        || settings.jevZstd === false
    ) {
        found.add('jev_routing');
    }
    return orderV2Features(found);
}

export function detectPackV2Features(pack: Pick<Pack, 'components' | 'policy'> | null | undefined): string[] {
    if (!pack || typeof pack !== 'object')
        return [];
    const found = new Set<string>([
        ...detectComponentV2Features(pack.components),
        ...detectPolicyV2Features(pack.policy?.settings),
    ]);
    if (Array.isArray(pack.policy?.bindings) && pack.policy.bindings.some(b => typeof b?.purpose === 'string' && b.purpose.startsWith('choice_review:')))
        found.add('choice');
    return orderV2Features(found);
}
