import {
    analyticsQuery,
    normalizeBatchSize,
    normalizeQuestionCount,
    parseRate,
} from '../../shared/analytics.js';
import { requireCapability } from '../../shared/domain.js';
import { csvCell } from '../security.js';
import {
    AUTH_BODY,
    jsonBody,
    requireManager,
    type GuildContext,
    type Reply,
} from './context.js';

export const ANALYTICS_CSV_FIELDS = [
    'id',
    'correlationId',
    'model',
    'purpose',
    'mode',
    'verification',
    'retry',
    'startedAt',
    'completedAt',
    'outcome',
    'error',
    'inputTokens',
    'currency',
    'estimatedCostMicros',
    'pricingRevision',
    'analysisKind',
    'ruleIds',
    'batchSize',
    'questionCount',
    'jevRegion',
    'jevGateway',
    'endpoint',
] as const;

const REPORT_ROUTES = new Set([
    'analytics/summary',
    'analytics/daily',
    'analytics/breakdown',
    'analytics/attempts',
    'analytics/export',
]);

export async function handleAnalyticsRoutes(ctx: GuildContext): Promise<Reply | null> {
    const { req, url, method, route, guild, authority, runtime } = ctx;
    const { services } = runtime;
    const { store } = services;

    if (route === 'analytics/pricing' && method === 'GET') {
        requireCapability(authority, 'dashboard.view');
        return { body: await store.analytics.rates(guild) };
    }

    if (route === 'analytics/pricing' && method === 'PUT') {
        requireManager(authority);
        const rate = parseRate(await jsonBody(req, AUTH_BODY));
        await store.withGuild(guild, async (tx) => {
            await tx.analytics.putRate(guild, rate);
            await services.audit(
                guild,
                authority.userId,
                'pricing.updated',
                rate.model,
                { ...rate, revision: rate.revision + 1 },
                tx,
            );
        });
        return { body: await store.analytics.rates(guild) };
    }

    if (REPORT_ROUTES.has(route) && method === 'GET') {
        requireCapability(authority, 'dashboard.view');
        const query = analyticsQuery(url.searchParams);
        if (route === 'analytics/attempts' || route === 'analytics/export') {
            const page = await store.analytics.attempts(guild, query);
            if (route === 'analytics/attempts')
                return { body: page };
            const fields = [...ANALYTICS_CSV_FIELDS];
            const lines = page.items.map(v => [
                v.id,
                v.correlationId,
                v.model,
                v.purpose,
                v.mode,
                v.verification,
                v.retry,
                v.startedAt,
                v.completedAt,
                v.outcome,
                v.error,
                v.inputTokens ?? 'Usage unknown',
                v.rate?.currency ?? 'Rate not configured',
                v.costMicros ?? 'Partial estimate: unavailable',
                v.rate?.revision ?? '',
                v.analysisKind ?? 'reference',
                v.ruleIds?.join(';') ?? '',
                normalizeBatchSize(v.batchSize),
                normalizeQuestionCount(v.questionCount) ?? '',
                v.jevRegion ?? '',
                v.jevGateway ?? '',
                v.endpoint ?? '',
            ]);
            const csv = [fields, ...lines].map(row => row.map(csvCell).join(',')).join('\r\n');
            return {
                bytes: Buffer.from(csv),
                type: 'text/csv; charset=utf-8',
                headers: {
                    'Content-Disposition': 'attachment; filename="estimated-jev-usage-page.csv"',
                    ...(page.next
                        ? {
                            'X-Next-Before': page.next.before,
                            'X-Next-Before-Id': page.next.beforeId,
                        }
                        : {}),
                },
            };
        }
        if (route === 'analytics/summary')
            query.group = 'summary';
        if (route === 'analytics/daily')
            query.group = 'day';
        return { body: await store.analytics.report(guild, query) };
    }

    return null;
}
