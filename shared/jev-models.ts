export const JEV_MODEL_IDS = ['jev-1.13.0', 'jev-1.14.0', 'jev-1.16.0'] as const;
export type JevModelId = typeof JEV_MODEL_IDS[number];

export const DEFAULT_JEV_MODEL: JevModelId = 'jev-1.16.0';

export const JEV_PRIMITIVES = ['noul', 'choice', 'score', 'box'] as const;
export type JevPrimitive = typeof JEV_PRIMITIVES[number];

export const JEV_MODALITIES = ['text', 'images'] as const;
export type JevModality = typeof JEV_MODALITIES[number];

export const JEV_REGIONS = ['global', 'us'] as const;
export type JevRegion = typeof JEV_REGIONS[number];

export const JEV_GATEWAYS = ['typesafe', 'openrouter'] as const;
export type JevGateway = typeof JEV_GATEWAYS[number];

export const JEV_ENDPOINTS = {
    global: 'https://api.typesafe.ai/v1/systemone',
    us: 'https://api.us.typesafe.ai/v1/systemone',
    openrouter: 'https://openrouter.ai/api/v1/decisions',
} as const;

export const JEV_US_COST_MULTIPLIER = 1.1;

export interface JevModelSpec {
    readonly id: JevModelId;
    readonly label: string;
    readonly lts: boolean;
    readonly ltsUntil: string | null;
    readonly releasedAt: string | null;
    readonly modalities: readonly JevModality[];
    readonly primitives: readonly JevPrimitive[];
    readonly supportsText: boolean;
    readonly supportsImages: boolean;
    readonly supportsBox: boolean;
    readonly supportsLongContext: boolean;
    readonly defaultContextTokens: number;
    readonly perRequestContext: number;
    readonly perQuestionContext: number;
    readonly longContextTokens: number | null;
    readonly maxContextTokens: number;
    readonly requiredHeaders: {
        readonly dangerZoneImages: string;
        readonly dangerZoneLongContext: string | null;
    };
    readonly baselineInputPerMillion: string;
    readonly promoInputPerMillion: string | null;
    readonly promoEnd: string | null;
    readonly openRouterId: string | null;
    readonly notes: string;
}

export interface JevRegionSpec {
    readonly id: JevRegion;
    readonly label: string;
    readonly endpoint: string;
    readonly costMultiplier: number;
    readonly residency: string;
    readonly note: string;
}

export interface JevGatewaySpec {
    readonly id: JevGateway;
    readonly label: string;
    readonly endpoint: string;
    readonly supportsRegionalRouting: boolean;
    readonly note: string;
}

export const JEV_MODELS: Readonly<Record<JevModelId, JevModelSpec>> = {
    'jev-1.13.0': {
        id: 'jev-1.13.0',
        label: 'Jev 1.13.0 (legacy)',
        lts: false,
        ltsUntil: null,
        releasedAt: null,
        modalities: ['text', 'images'],
        primitives: ['noul', 'choice', 'score'],
        supportsText: true,
        supportsImages: true,
        supportsBox: false,
        supportsLongContext: false,
        defaultContextTokens: 32768,
        perRequestContext: 32768,
        perQuestionContext: 32768,
        longContextTokens: null,
        maxContextTokens: 32768,
        requiredHeaders: {
            dangerZoneImages: 'TypeSafe-Danger-Zone-Images',
            dangerZoneLongContext: null,
        },
        baselineInputPerMillion: '0.042',
        promoInputPerMillion: null,
        promoEnd: null,
        openRouterId: null,
        notes: 'Legacy pinned release with 32K context window. Does not support the box primitive or long-context mode.',
    },
    'jev-1.14.0': {
        id: 'jev-1.14.0',
        label: 'Jev 1.14.0',
        lts: false,
        ltsUntil: null,
        releasedAt: null,
        modalities: ['text', 'images'],
        primitives: ['noul', 'choice', 'score', 'box'],
        supportsText: true,
        supportsImages: true,
        supportsBox: true,
        supportsLongContext: false,
        defaultContextTokens: 32768,
        perRequestContext: 32768,
        perQuestionContext: 32768,
        longContextTokens: null,
        maxContextTokens: 32768,
        requiredHeaders: {
            dangerZoneImages: 'TypeSafe-Danger-Zone-Images',
            dangerZoneLongContext: null,
        },
        baselineInputPerMillion: '0.042',
        promoInputPerMillion: null,
        promoEnd: null,
        openRouterId: null,
        notes: 'Prior default pinned release with 32K context window and box primitive support.',
    },
    'jev-1.16.0': {
        id: 'jev-1.16.0',
        label: 'Jev 1.16.0 (LTS)',
        lts: true,
        ltsUntil: '2028-12-16',
        releasedAt: '2026-12-16',
        modalities: ['text', 'images'],
        primitives: ['noul', 'choice', 'score', 'box'],
        supportsText: true,
        supportsImages: true,
        supportsBox: true,
        supportsLongContext: true,
        defaultContextTokens: 131072,
        perRequestContext: 131072,
        perQuestionContext: 131072,
        longContextTokens: 262144,
        maxContextTokens: 262144,
        requiredHeaders: {
            dangerZoneImages: 'TypeSafe-Danger-Zone-Images',
            dangerZoneLongContext: 'TypeSafe-Danger-Zone-Long-Context',
        },
        baselineInputPerMillion: '0.042',
        promoInputPerMillion: '0.021',
        promoEnd: '2026-12-31',
        openRouterId: 'typesafe/jev-1.16',
        notes: 'LTSafe release supported through 2028-12-16 with 128K default context (256K long-context) and full noul/choice/score/box primitives.',
    },
};

export const JEV_MODEL_LIST: readonly JevModelSpec[] = [
    JEV_MODELS['jev-1.16.0'],
    JEV_MODELS['jev-1.14.0'],
    JEV_MODELS['jev-1.13.0'],
];

export const JEV_IMAGE_MODELS: readonly JevModelId[] = JEV_MODEL_IDS.filter(id => JEV_MODELS[id].supportsImages);
export const JEV_TEXT_MODELS: readonly JevModelId[] = JEV_MODEL_IDS.filter(id => JEV_MODELS[id].supportsText);

export const JEV_REGION_SPECS: Readonly<Record<JevRegion, JevRegionSpec>> = {
    global: {
        id: 'global',
        label: 'Global (api.typesafe.ai)',
        endpoint: JEV_ENDPOINTS.global,
        costMultiplier: 1.0,
        residency: 'Global routing',
        note: 'Default TypeSafe AI global endpoint at 1.0x standard input-token rate.',
    },
    us: {
        id: 'us',
        label: 'US-only (api.us.typesafe.ai · 1.1x)',
        endpoint: JEV_ENDPOINTS.us,
        costMultiplier: JEV_US_COST_MULTIPLIER,
        residency: 'US-only data residency',
        note: 'Guaranteed US-only processing via api.us.typesafe.ai at a 1.1x input-token cost multiplier.',
    },
};

export const JEV_GATEWAY_SPECS: Readonly<Record<JevGateway, JevGatewaySpec>> = {
    typesafe: {
        id: 'typesafe',
        label: 'TypeSafe AI Direct',
        endpoint: JEV_ENDPOINTS.global,
        supportsRegionalRouting: true,
        note: 'Direct TypeSafe AI Decisions API supporting global and US-only regional endpoints.',
    },
    openrouter: {
        id: 'openrouter',
        label: 'OpenRouter (/api/v1/decisions)',
        endpoint: JEV_ENDPOINTS.openrouter,
        supportsRegionalRouting: false,
        note: 'Compatible OpenRouter Decisions gateway (POST https://openrouter.ai/api/v1/decisions) for unified billing and ZDR agreements. US-only regional routing is not supported (requires global region and jev-1.16.0).',
    },
};

export function isKnownJevModel(id: unknown): id is JevModelId {
    return typeof id === 'string' && Object.hasOwn(JEV_MODELS, id);
}

export function getJevModel(id: unknown): JevModelSpec | null {
    return isKnownJevModel(id) ? JEV_MODELS[id] : null;
}

export function isJevRegion(value: unknown): value is JevRegion {
    return typeof value === 'string' && (JEV_REGIONS as readonly string[]).includes(value);
}

export function isJevGateway(value: unknown): value is JevGateway {
    return typeof value === 'string' && (JEV_GATEWAYS as readonly string[]).includes(value);
}

export function openRouterModelId(model: string): string | null {
    return getJevModel(model)?.openRouterId ?? null;
}

export function resolveJevEndpoint(region: JevRegion = 'global', gateway: JevGateway = 'typesafe'): string {
    if (!isJevRegion(region)) {
        throw new Error('invalid_jev_region');
    }
    if (!isJevGateway(gateway)) {
        throw new Error('invalid_jev_gateway');
    }
    if (gateway === 'openrouter') {
        if (region !== 'global') {
            throw new Error('openrouter_us_region_unsupported');
        }
        return JEV_ENDPOINTS.openrouter;
    }
    return region === 'us' ? JEV_ENDPOINTS.us : JEV_ENDPOINTS.global;
}

export function jevCostMultiplier(region: JevRegion = 'global', gateway: JevGateway = 'typesafe'): number {
    return gateway === 'typesafe' && region === 'us' ? JEV_US_COST_MULTIPLIER : 1.0;
}

export function jevModelSupportsPrimitive(model: string, primitive: JevPrimitive): boolean {
    return getJevModel(model)?.primitives.includes(primitive) ?? false;
}

export interface JevModelCatalog {
    defaultModel: JevModelId;
    models: readonly JevModelSpec[];
    regions: readonly JevRegionSpec[];
    gateways: readonly JevGatewaySpec[];
    endpoints: typeof JEV_ENDPOINTS;
}

export function jevModelCatalog(): JevModelCatalog {
    return {
        defaultModel: DEFAULT_JEV_MODEL,
        models: JEV_MODEL_LIST,
        regions: [JEV_REGION_SPECS.global, JEV_REGION_SPECS.us],
        gateways: [JEV_GATEWAY_SPECS.typesafe, JEV_GATEWAY_SPECS.openrouter],
        endpoints: JEV_ENDPOINTS,
    };
}
