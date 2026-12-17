import { AppError, assert } from '../shared/domain.js';
import { getJevModel } from '../shared/jev-models.js';

export const LONG_CONTEXT_HEADER = 'TypeSafe-Danger-Zone-Long-Context' as const;
export const DEFAULT_IMAGE_TOKEN_ESTIMATE = 1024;

const DEFAULT_STANDARD_CONTEXT_LIMIT = 32768;
const NORMALIZED_IMAGE_BASE_BYTES = 512 * 1024;
const EXTRA_IMAGE_TILE_TOKENS = 256;
const TEXT_BYTES_PER_TOKEN = 3.5;
const REQUEST_STRUCTURAL_OVERHEAD_TOKENS = 32;
const QUESTION_STRUCTURAL_OVERHEAD_TOKENS = 8;

export interface JevBudgetRequestLike {
    model?: string;
    state?: unknown;
    assets?: Record<string, unknown>;
    questions?: Record<string, unknown>;
}

export interface RequestContextEstimate {
    stateTokens: number;
    imageTokens: number;
    sharedTokens: number;
    maxQuestionTokens: number;
    totalQuestionsTokens: number;
    estimatedRequestTokens: number;
    estimatedMaxQuestionTokens: number;
}

export type ContextBudgetRejectionReason =
    | 'jev_context_limit_exceeded'
    | 'jev_long_context_disabled'
    | 'jev_long_context_unsupported';

export interface CheckContextBudgetInput {
    model: string;
    request: JevBudgetRequestLike;
    imageCountOrBuffers?: number | readonly Uint8Array[];
    imageBuffers?: number | readonly Uint8Array[];
    longContextEnabled?: boolean;
    maxInputTokens?: number;
}

export interface ContextBudgetResult {
    ok: boolean;
    estimatedRequestTokens: number;
    estimatedMaxQuestionTokens: number;
    standardLimit: number;
    longContextLimit: number;
    activeLimit: number;
    requiresLongContextHeader: boolean;
    reason?: ContextBudgetRejectionReason;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeJson(value: unknown): string {
    try {
        return JSON.stringify(value) ?? '';
    } catch {
        throw new AppError('jev_invalid_request', 400);
    }
}

export function estimateTextTokens(text: string): number {
    if (typeof text !== 'string' || text.length === 0) return 0;
    const bytes = Buffer.byteLength(text, 'utf8');
    return Math.ceil(bytes / TEXT_BYTES_PER_TOKEN);
}

export function estimateImageTokens(bytes?: Uint8Array | number): number {
    let byteLen = 0;
    if (bytes instanceof Uint8Array) {
        byteLen = bytes.byteLength;
    } else if (typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0) {
        byteLen = bytes;
    }
    if (byteLen <= NORMALIZED_IMAGE_BASE_BYTES) {
        return DEFAULT_IMAGE_TOKEN_ESTIMATE;
    }
    const extraChunks = Math.ceil((byteLen - NORMALIZED_IMAGE_BASE_BYTES) / NORMALIZED_IMAGE_BASE_BYTES);
    return DEFAULT_IMAGE_TOKEN_ESTIMATE + extraChunks * EXTRA_IMAGE_TILE_TOKENS;
}

function inspectAssets(assets: Record<string, unknown> | undefined): {
    metaForTextEstimate: Record<string, unknown> | undefined;
    implicitImageByteSizes: number[];
} {
    if (!isPlainObject(assets)) {
        return { metaForTextEstimate: undefined, implicitImageByteSizes: [] };
    }
    const meta: Record<string, unknown> = {};
    const implicitImageByteSizes: number[] = [];
    for (const [assetId, rawDef] of Object.entries(assets)) {
        if (isPlainObject(rawDef) && rawDef.type === 'image') {
            if (typeof rawDef.url === 'string' && /^data:[^;]+;base64,/i.test(rawDef.url)) {
                const comma = rawDef.url.indexOf(',');
                const b64Len = comma >= 0 ? rawDef.url.length - comma - 1 : 0;
                implicitImageByteSizes.push(Math.floor((b64Len * 3) / 4));
                meta[assetId] = { ...rawDef, url: '[inline-image]' };
            } else {
                implicitImageByteSizes.push(0);
                meta[assetId] = rawDef;
            }
        } else {
            meta[assetId] = rawDef;
        }
    }
    return { metaForTextEstimate: meta, implicitImageByteSizes };
}

export function estimateRequestContext(
    request: JevBudgetRequestLike,
    imageCountOrBuffers?: number | readonly Uint8Array[],
): RequestContextEstimate {
    const req = isPlainObject(request) ? request : {};
    const stateJson = req.state !== undefined ? safeJson(req.state) : '';
    const modelStr = typeof req.model === 'string' ? req.model : '';
    const { metaForTextEstimate, implicitImageByteSizes } = inspectAssets(
        isPlainObject(req.assets) ? (req.assets as Record<string, unknown>) : undefined,
    );
    const assetsMetaJson = metaForTextEstimate ? safeJson(metaForTextEstimate) : '';

    const stateTokens =
        estimateTextTokens(stateJson) +
        estimateTextTokens(assetsMetaJson) +
        estimateTextTokens(modelStr) +
        REQUEST_STRUCTURAL_OVERHEAD_TOKENS;

    let imageTokens = 0;
    if (typeof imageCountOrBuffers === 'number') {
        const count = Number.isFinite(imageCountOrBuffers) && imageCountOrBuffers > 0
            ? Math.floor(imageCountOrBuffers)
            : 0;
        imageTokens = count * DEFAULT_IMAGE_TOKEN_ESTIMATE;
    } else if (Array.isArray(imageCountOrBuffers)) {
        for (const buf of imageCountOrBuffers) {
            imageTokens += estimateImageTokens(buf);
        }
    } else {
        for (const byteSize of implicitImageByteSizes) {
            imageTokens += estimateImageTokens(byteSize);
        }
    }

    const sharedTokens = stateTokens + imageTokens;

    let maxQuestionTokens = 0;
    let totalQuestionsTokens = 0;
    if (isPlainObject(req.questions)) {
        for (const [qKey, qValue] of Object.entries(req.questions)) {
            const qTokens = estimateTextTokens(safeJson({ [qKey]: qValue })) + QUESTION_STRUCTURAL_OVERHEAD_TOKENS;
            totalQuestionsTokens += qTokens;
            if (qTokens > maxQuestionTokens) {
                maxQuestionTokens = qTokens;
            }
        }
    }

    const estimatedRequestTokens = sharedTokens + totalQuestionsTokens;
    const estimatedMaxQuestionTokens = sharedTokens + maxQuestionTokens;

    return {
        stateTokens,
        imageTokens,
        sharedTokens,
        maxQuestionTokens,
        totalQuestionsTokens,
        estimatedRequestTokens,
        estimatedMaxQuestionTokens,
    };
}

export function checkContextBudget(input: CheckContextBudgetInput): ContextBudgetResult {
    const spec = getJevModel(input.model);
    const standardRequestLimit = spec?.perRequestContext ?? DEFAULT_STANDARD_CONTEXT_LIMIT;
    const standardQuestionLimit = spec?.perQuestionContext ?? standardRequestLimit;
    const standardLimit = Math.min(standardRequestLimit, standardQuestionLimit);
    const supportsLongContext =
        spec !== null &&
        spec.supportsLongContext === true &&
        spec.longContextTokens !== null &&
        spec.longContextTokens > standardRequestLimit;
    const longContextLimit = spec?.longContextTokens ?? standardRequestLimit;
    const enabled = input.longContextEnabled === true;

    let activeLimit = enabled && supportsLongContext ? longContextLimit : standardLimit;
    if (input.maxInputTokens !== undefined) {
        assert(
            typeof input.maxInputTokens === 'number' &&
            Number.isSafeInteger(input.maxInputTokens) &&
            input.maxInputTokens > 0,
            'jev_invalid_request',
            400,
        );
        activeLimit = Math.min(activeLimit, input.maxInputTokens);
    }

    const imageSpec = input.imageCountOrBuffers !== undefined ? input.imageCountOrBuffers : input.imageBuffers;
    const estimate = estimateRequestContext(input.request, imageSpec);
    const { estimatedRequestTokens, estimatedMaxQuestionTokens } = estimate;

    if (
        input.maxInputTokens !== undefined &&
        (estimatedRequestTokens > input.maxInputTokens || estimatedMaxQuestionTokens > input.maxInputTokens)
    ) {
        return {
            ok: false,
            estimatedRequestTokens,
            estimatedMaxQuestionTokens,
            standardLimit,
            longContextLimit,
            activeLimit,
            requiresLongContextHeader: false,
            reason: 'jev_context_limit_exceeded',
        };
    }

    const fitsStandard =
        estimatedRequestTokens <= standardRequestLimit &&
        estimatedMaxQuestionTokens <= standardQuestionLimit;

    if (fitsStandard) {
        return {
            ok: true,
            estimatedRequestTokens,
            estimatedMaxQuestionTokens,
            standardLimit,
            longContextLimit,
            activeLimit,
            requiresLongContextHeader: false,
        };
    }

    if (!supportsLongContext) {
        return {
            ok: false,
            estimatedRequestTokens,
            estimatedMaxQuestionTokens,
            standardLimit,
            longContextLimit,
            activeLimit,
            requiresLongContextHeader: false,
            reason: enabled ? 'jev_long_context_unsupported' : 'jev_context_limit_exceeded',
        };
    }

    const fitsLongContext =
        estimatedRequestTokens <= longContextLimit &&
        estimatedMaxQuestionTokens <= longContextLimit;

    if (!fitsLongContext) {
        return {
            ok: false,
            estimatedRequestTokens,
            estimatedMaxQuestionTokens,
            standardLimit,
            longContextLimit,
            activeLimit,
            requiresLongContextHeader: false,
            reason: 'jev_context_limit_exceeded',
        };
    }

    if (!enabled) {
        return {
            ok: false,
            estimatedRequestTokens,
            estimatedMaxQuestionTokens,
            standardLimit,
            longContextLimit,
            activeLimit,
            requiresLongContextHeader: true,
            reason: 'jev_long_context_disabled',
        };
    }

    return {
        ok: true,
        estimatedRequestTokens,
        estimatedMaxQuestionTokens,
        standardLimit,
        longContextLimit,
        activeLimit,
        requiresLongContextHeader: true,
    };
}
