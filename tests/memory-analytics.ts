import { assert } from '../shared/domain.js';
import {
    ANALYTICS_GROUPS,
    computeAverageBatchSize,
    estimate,
    normalizeBatchSize,
    summarizeBuckets,
    type AnalyticsQuery,
    type AnalyticsReport,
    type AnalyticsStore,
    type Attempt,
    type Bucket,
    type Completion,
    type Rate,
} from '../shared/analytics.js';
import type { Store } from '../server/store.js';

function attemptAnalysisKind(a: Attempt): string {
    return typeof a.analysisKind === 'string' && a.analysisKind.length > 0 ? a.analysisKind : 'reference';
}

export class MemoryAnalytics implements AnalyticsStore {
    records = new Map<string, Attempt>();
    history = new Map<string, Rate[]>();
    trackingStart = new Date().toISOString();

    constructor(private store: Store, private recordTokens: (guild: string, tokens: number, day: string) => void = () => {}) {}

    async rates(g: string) {
        return structuredClone([...new Map((this.history.get(g) ?? []).map(r => [r.model, r])).values()]);
    }

    async putRate(g: string, rate: Rate) {
        const all = this.history.get(g) ?? [];
        assert((all.filter(r => r.model === rate.model).at(-1)?.revision ?? 0) === rate.revision, 'revision_conflict', 409);
        this.history.set(g, [...all, { ...rate, revision: rate.revision + 1 }]);
    }

    async reserve(a: Attempt, limit: number) {
        await this.store.withGuild(a.guildId, async tx => {
            const key = a.guildId + ':' + a.id;
            if (this.records.has(key)) return;
            await tx.reserveCall(a.guildId, limit, a.startedAt.slice(0, 10));
            const rate = (this.history.get(a.guildId) ?? [])
                .filter(r => r.model === a.model && r.effectiveAt <= a.startedAt)
                .sort((x, y) => y.effectiveAt.localeCompare(x.effectiveAt) || y.revision - x.revision)[0] ?? null;
            this.records.set(key, structuredClone({ ...a, rate }));
        });
    }

    async dispatch(g: string, id: string) {
        const a = this.records.get(g + ':' + id);
        assert(a, 'usage_attempt_missing');
        if (a.outcome === 'reserved') a.outcome = 'dispatching';
    }

    async finalize(g: string, id: string, c: Completion) {
        await this.store.withGuild(g, async () => {
            const a = this.records.get(g + ':' + id);
            assert(a, 'usage_attempt_missing');
            if (a.completedAt) return;
            assert(a.outcome === 'dispatching', 'usage_attempt_not_dispatched');
            if (c.inputTokens !== null) this.recordTokens(g, c.inputTokens, a.startedAt.slice(0, 10));
            Object.assign(a, c, { costMicros: estimate(c.inputTokens, a.rate) });
        });
    }

    private filtered(g: string, q: AnalyticsQuery) {
        return [...this.records.values()].filter(
            a => a.guildId === g
                && a.startedAt >= q.start + 'T00:00:00.000Z'
                && a.startedAt < q.end + 'T00:00:00.000Z'
                && (['correlationId', 'model', 'purpose', 'outcome', 'verification'] as const).every(k => q[k] === undefined || q[k] === a[k])
                && (q.analysisKind === undefined || q.analysisKind === attemptAnalysisKind(a)),
        );
    }

    async report(g: string, q: AnalyticsQuery): Promise<AnalyticsReport> {
        assert((ANALYTICS_GROUPS as readonly string[]).includes(q.group), 'invalid_group');
        const map = new Map<string, Bucket>();
        for (const a of this.filtered(g, q)) {
            const key = q.group === 'summary'
                ? 'all'
                : q.group === 'day'
                    ? a.startedAt.slice(0, 10)
                    : q.group === 'analysisKind'
                        ? attemptAnalysisKind(a)
                        : String(a[q.group]);
            const currency = a.rate?.currency ?? null;
            const k = key + ':' + currency;
            let b = map.get(k);
            if (!b) {
                b = {
                    key,
                    currency,
                    attempts: 0,
                    successes: 0,
                    failures: 0,
                    pending: 0,
                    uncertain: 0,
                    dispatched: 0,
                    unknownUsage: 0,
                    priced: 0,
                    covered: 0,
                    inputTokens: '0',
                    costMicros: '0',
                    batchedAttempts: 0,
                    totalBatchedItems: 0,
                    estimatedCallsSaved: 0,
                    averageBatchSize: 0,
                };
                map.set(k, b);
            }
            const batchSize = normalizeBatchSize(a.batchSize);
            b.attempts++;
            b.successes += Number(a.outcome === 'success');
            b.failures += Number(a.outcome === 'failure');
            b.pending += Number(['reserved', 'dispatching'].includes(a.outcome));
            b.uncertain += Number(a.outcome === 'uncertain');
            b.dispatched += Number(a.outcome !== 'reserved');
            b.unknownUsage += Number(a.inputTokens === null);
            b.priced += Number(!!a.rate);
            b.covered += Number(a.costMicros !== null);
            b.inputTokens = (BigInt(b.inputTokens) + BigInt(a.inputTokens ?? 0)).toString();
            b.costMicros = (BigInt(b.costMicros) + BigInt(a.costMicros ?? 0)).toString();
            b.batchedAttempts += Number(batchSize > 1);
            b.totalBatchedItems += batchSize;
            b.estimatedCallsSaved += Math.max(batchSize - 1, 0);
        }
        const buckets = [...map.values()].map(b => ({
            ...b,
            averageBatchSize: computeAverageBatchSize(b.totalBatchedItems, b.attempts),
        }));
        const totals = summarizeBuckets(buckets);
        return {
            partial: q.start + 'T00:00:00.000Z' < this.trackingStart || buckets.some(b => b.covered < b.attempts),
            buckets,
            totals,
            trackingStart: this.trackingStart,
            legacy: { calls: '0', inputTokens: '0' },
            start: q.start,
            end: q.end,
        };
    }

    async attempts(g: string, q: AnalyticsQuery) {
        const all = this.filtered(g, q)
            .filter(a => !q.before || a.startedAt < q.before || (a.startedAt === q.before && a.id < q.beforeId!))
            .sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id));
        const items = structuredClone(all.slice(0, q.limit));
        const last = items.at(-1);
        return { items, next: all.length > q.limit && last ? { before: last.startedAt, beforeId: last.id } : null };
    }
}
