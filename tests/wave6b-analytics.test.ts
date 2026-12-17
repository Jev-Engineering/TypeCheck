import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import {
    ANALYSIS_KINDS,
    MAX_ANALYTICS_BATCH_SIZE,
    analyticsQuery,
    computeAverageBatchSize,
    normalizeBatchSize,
    normalizeQuestionCount,
    parseRate,
    summarizeBuckets,
    type AnalyticsReport,
    type Attempt,
    type Bucket,
} from '../shared/analytics.js';
import { DEFAULT_SETTINGS, type Authority } from '../shared/domain.js';
import {
    DEFAULT_JEV_MODEL,
    JEV_ENDPOINTS,
    JEV_US_COST_MULTIPLIER,
} from '../shared/jev-models.js';
import type { Config } from '../server/config.js';
import { createHttp, drainHttp } from '../server/http.js';
import { MySqlStore } from '../server/mysql.js';
import { PostgresStore, type QueryResult, type SqlClient, type SqlPool } from '../server/postgres.js';
import { ANALYTICS_CSV_FIELDS } from '../server/routes/analytics.js';
import {
    batchSizeSqlExpr,
    purposeSqlExpr,
    sqlPurposeColumn,
} from '../server/usage-sql.js';
import { bucketTable, costSummary, costsPage } from '../activity/src/pages/costs.js';
import { setButtonErrorHandler } from '../activity/src/dom.js';
import { resetAppState, state } from '../activity/src/state.js';
import { ADMIN, API_KEY, G, G2, fixture } from './helpers.js';

const MODEL = DEFAULT_JEV_MODEL;
const ORIGIN = 'https://typecheck.example';

function makeRate(overrides: Partial<ReturnType<typeof parseRate>> = {}) {
    return parseRate({
        model: MODEL,
        revision: 0,
        currency: 'USD',
        perMillion: '2.000000',
        effectiveAt: '2020-01-01T00:00:00.000Z',
        note: 'Synthetic Wave 6b rate',
        ...overrides,
    });
}

function makeAttempt(overrides: Partial<Attempt> = {}): Attempt {
    return {
        id: randomUUID(),
        correlationId: randomUUID(),
        guildId: G,
        model: MODEL,
        purpose: 'moderation',
        mode: 'exact',
        verification: false,
        retry: 0,
        startedAt: new Date().toISOString(),
        completedAt: null,
        outcome: 'reserved',
        error: null,
        inputTokens: null,
        rate: null,
        costMicros: null,
        ...overrides,
    };
}

/**
 * Faithful dialect-aware SQL simulator for usage_attempts/usage_rates/usage_daily/usage_legacy/usage_tracking.
 * Evaluates batchSizeSqlExpr and purposeSqlExpr semantics for both PostgreSQL 16 and MySQL 8.0
 * directly from serialized JSON strings so JSON type edge cases match real DB behavior.
 */
function makeBatchSqlPool(kind: 'postgres' | 'mysql') {
    interface StoredRow {
        guildId: string;
        id: string;
        startedAt: string;
        day: string;
        model: string;
        sqlPurpose: string;
        verification: number;
        outcome: string;
        inputTokens: number | null;
        currency: string | null;
        costMicros: string | null;
        rawJson: string;
    }

    const attempts = new Map<string, StoredRow>();
    const rates = new Map<string, ReturnType<typeof parseRate>[]>();
    const dailyTokens = new Map<string, number>();
    const dailyCalls = new Map<string, number>();
    const queries: { sql: string; values: unknown[] }[] = [];

    const evalDialectBatchSize = (rawJson: string): number => {
        const parsed = JSON.parse(rawJson) as Record<string, unknown>;
        if (!Object.prototype.hasOwnProperty.call(parsed, 'batchSize')) return 1;
        const val = parsed.batchSize;
        // Both PG jsonb_typeof(...)='number' + regex ^[1-9][0-9]{0,8}$ and
        // MySQL JSON_TYPE(...) IN ('INTEGER','UNSIGNED INTEGER') + REGEXP_LIKE('^[1-9][0-9]{0,8}$')
        // accept only JSON numbers that are positive integers <= 999,999,999.
        if (typeof val !== 'number' || !Number.isFinite(val)) return 1;
        const asText = String(val);
        return /^[1-9][0-9]{0,8}$/.test(asText) ? Number(asText) : 1;
    };

    const evalDialectPurpose = (row: StoredRow): string => {
        const parsed = JSON.parse(row.rawJson) as Record<string, unknown>;
        return typeof parsed.purpose === 'string' ? parsed.purpose : row.sqlPurpose;
    };

    const run = async (sql: string, values: unknown[] = []): Promise<QueryResult> => {
        queries.push({ sql, values: [...values] });
        if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
        if (sql.includes('pg_advisory_xact_lock') || sql.includes('FOR UPDATE') || sql.includes('INSERT INTO guilds')) {
            return { rows: [{ id: String(values[0] ?? G) }], rowCount: 1 };
        }
        if (sql.includes('usage_daily') && sql.startsWith('INSERT INTO usage_daily')) {
            const k = `${values[0]}:${values[1]}`;
            dailyCalls.set(k, (dailyCalls.get(k) ?? 0) + 1);
            return { rows: [], rowCount: 1 };
        }
        if (sql.includes('usage_daily') && sql.startsWith('UPDATE usage_daily SET calls=')) {
            const k = `${values[0]}:${values[1]}`;
            dailyCalls.set(k, (dailyCalls.get(k) ?? 0) + 1);
            return { rows: [], rowCount: 1 };
        }
        if (sql.startsWith('UPDATE usage_daily SET input_tokens=')) {
            const tokens = Number(values[0]);
            const k = `${values[1]}:${values[2]}`;
            dailyTokens.set(k, (dailyTokens.get(k) ?? 0) + tokens);
            return { rows: [], rowCount: 1 };
        }
        if (sql.startsWith('SELECT MAX(revision) AS revision FROM usage_rates')) {
            const list = (rates.get(String(values[0])) ?? []).filter(r => r.model === String(values[1]));
            const maxRev = list.reduce((m, r) => Math.max(m, r.revision), 0);
            return { rows: [{ revision: list.length ? maxRev : null }], rowCount: 1 };
        }
        if (sql.startsWith('SELECT r.data FROM usage_rates')) {
            const list = rates.get(String(values[0])) ?? [];
            const latest = new Map<string, ReturnType<typeof parseRate>>();
            for (const r of list) {
                const cur = latest.get(r.model);
                if (!cur || r.revision > cur.revision) latest.set(r.model, r);
            }
            const out = [...latest.values()]
                .sort((a, b) => a.model.localeCompare(b.model))
                .map(r => ({ data: structuredClone(r) }));
            return { rows: out, rowCount: out.length };
        }
        if (sql.startsWith('INSERT INTO usage_rates')) {
            const guildId = String(values[0]);
            const rateObj = JSON.parse(String(values[4])) as ReturnType<typeof parseRate>;
            const list = rates.get(guildId) ?? [];
            list.push(rateObj);
            rates.set(guildId, list);
            return { rows: [], rowCount: 1 };
        }
        if (sql.startsWith('SELECT data FROM usage_rates')) {
            const guildId = String(values[0]);
            const model = String(values[1]);
            const startedAt = String(values[2]);
            const found = (rates.get(guildId) ?? [])
                .filter(r => r.model === model && r.effectiveAt <= startedAt)
                .sort((a, b) => b.effectiveAt.localeCompare(a.effectiveAt) || b.revision - a.revision)[0];
            return { rows: found ? [{ data: structuredClone(found) }] : [], rowCount: found ? 1 : 0 };
        }
        if (sql.startsWith('SELECT id FROM usage_attempts')) {
            const row = attempts.get(`${values[0]}:${values[1]}`);
            return { rows: row ? [{ id: row.id }] : [], rowCount: row ? 1 : 0 };
        }
        if (sql.startsWith('INSERT INTO usage_attempts')) {
            const sqlPurpose = String(values[5]);
            // Enforce immutable db/002_usage.sql CHECK constraint
            assert.ok(
                ['moderation', 'rule_test', 'credential_validation'].includes(sqlPurpose),
                `SQL purpose CHECK violated: ${sqlPurpose}`,
            );
            const row: StoredRow = {
                guildId: String(values[0]),
                id: String(values[1]),
                startedAt: String(values[2]),
                day: String(values[3]),
                model: String(values[4]),
                sqlPurpose,
                verification: Number(values[6]),
                outcome: String(values[7]),
                inputTokens: values[8] === null ? null : Number(values[8]),
                currency: values[9] === null ? null : String(values[9]),
                costMicros: values[10] === null ? null : String(values[10]),
                rawJson: String(values[11]),
            };
            attempts.set(`${row.guildId}:${row.id}`, row);
            return { rows: [], rowCount: 1 };
        }
        if (sql.startsWith('SELECT data FROM usage_attempts WHERE guild_id=') && !sql.includes('started_at>=')) {
            const row = attempts.get(`${values[0]}:${values[1]}`);
            return { rows: row ? [{ data: JSON.parse(row.rawJson) }] : [], rowCount: row ? 1 : 0 };
        }
        if (sql.startsWith("UPDATE usage_attempts SET outcome='dispatching'")) {
            const row = attempts.get(`${values[1]}:${values[2]}`)!;
            row.outcome = 'dispatching';
            row.rawJson = String(values[0]);
            return { rows: [], rowCount: 1 };
        }
        if (sql.startsWith('UPDATE usage_attempts SET outcome=')) {
            const row = attempts.get(`${values[4]}:${values[5]}`)!;
            row.outcome = String(values[0]);
            row.inputTokens = values[1] === null ? null : Number(values[1]);
            row.costMicros = values[2] === null ? null : String(values[2]);
            row.rawJson = String(values[3]);
            return { rows: [], rowCount: 1 };
        }
        if (sql.includes('usage_legacy')) {
            return { rows: [{ calls: '0', tokens: '0' }], rowCount: 1 };
        }
        if (sql.includes('usage_tracking')) {
            return { rows: [{ started_at: '2026-01-01T00:00:00.000Z' }], rowCount: 1 };
        }

        const filterRows = (): StoredRow[] => {
            const guildId = String(values[0]);
            const startIso = String(values[1]);
            const endIso = String(values[2]);
            let idx = 3;
            let rows = [...attempts.values()].filter(
                r => r.guildId === guildId && r.startedAt >= startIso && r.startedAt < endIso,
            );
            const pExpr = purposeSqlExpr(kind);
            if (sql.includes(' AND model=')) {
                const v = String(values[idx++]);
                rows = rows.filter(r => r.model === v);
            }
            if (sql.includes(` AND ${pExpr}=`)) {
                const v = String(values[idx++]);
                rows = rows.filter(r => evalDialectPurpose(r) === v);
            }
            if (sql.includes(' AND outcome=')) {
                const v = String(values[idx++]);
                rows = rows.filter(r => r.outcome === v);
            }
            if (sql.includes(' AND verification=')) {
                const v = Number(values[idx++]);
                rows = rows.filter(r => r.verification === v);
            }
            const corrExpr =
                kind === 'postgres'
                    ? "data->>'correlationId'"
                    : "JSON_UNQUOTE(JSON_EXTRACT(data,'$.correlationId'))";
            if (sql.includes(` AND ${corrExpr}=`)) {
                const v = String(values[idx++]);
                rows = rows.filter(r => (JSON.parse(r.rawJson) as Attempt).correlationId === v);
            }
            return rows;
        };

        if (sql.startsWith('SELECT data FROM usage_attempts WHERE guild_id=')) {
            const rows = filterRows().sort(
                (a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id),
            );
            return { rows: rows.map(r => ({ data: JSON.parse(r.rawJson) })), rowCount: rows.length };
        }

        if (sql.includes('AS bucket_key') && sql.includes('FROM usage_attempts')) {
            const bExpr = batchSizeSqlExpr(kind);
            const pExpr = purposeSqlExpr(kind);
            assert.ok(sql.includes(`SUM(CASE WHEN (${bExpr})>1 THEN 1 ELSE 0 END) AS batched_attempts`));
            assert.ok(sql.includes(`COALESCE(SUM(${bExpr}),0) AS total_batched_items`));
            assert.ok(sql.includes(`COALESCE(SUM(GREATEST((${bExpr})-1,0)),0) AS estimated_calls_saved`));

            const rows = filterRows();
            const keyFor = (r: StoredRow): string => {
                if (sql.includes("SELECT 'all' AS bucket_key")) return 'all';
                if (sql.includes('SELECT day AS bucket_key')) return r.day;
                if (sql.includes('SELECT model AS bucket_key')) return r.model;
                if (sql.includes(`SELECT ${pExpr} AS bucket_key`)) return evalDialectPurpose(r);
                if (sql.includes('SELECT verification AS bucket_key')) return String(r.verification);
                if (sql.includes('SELECT outcome AS bucket_key')) return r.outcome;
                throw new Error(`Unexpected bucket_key SQL: ${sql}`);
            };
            const groups = new Map<string, StoredRow[]>();
            for (const r of rows) {
                const gk = `${keyFor(r)}\0${r.currency ?? '\u0001NULL'}`;
                const list = groups.get(gk) ?? [];
                list.push(r);
                groups.set(gk, list);
            }
            const out = [...groups.values()]
                .map(groupRows => {
                    const first = groupRows[0]!;
                    const bucket_key = keyFor(first);
                    const currency = first.currency;
                    let batched_attempts = 0;
                    let total_batched_items = 0;
                    let estimated_calls_saved = 0;
                    let input_tokens = 0n;
                    let cost_micros = 0n;
                    for (const r of groupRows) {
                        const bs = evalDialectBatchSize(r.rawJson);
                        if (bs > 1) batched_attempts++;
                        total_batched_items += bs;
                        estimated_calls_saved += Math.max(bs - 1, 0);
                        input_tokens += BigInt(r.inputTokens ?? 0);
                        cost_micros += BigInt(r.costMicros ?? 0);
                    }
                    return {
                        bucket_key,
                        currency,
                        attempts: String(groupRows.length),
                        successes: String(groupRows.filter(r => r.outcome === 'success').length),
                        failures: String(groupRows.filter(r => r.outcome === 'failure').length),
                        pending: String(groupRows.filter(r => r.outcome === 'reserved' || r.outcome === 'dispatching').length),
                        uncertain: String(groupRows.filter(r => r.outcome === 'uncertain').length),
                        dispatched: String(groupRows.filter(r => r.outcome !== 'reserved').length),
                        unknown_usage: String(groupRows.filter(r => r.inputTokens === null).length),
                        priced: String(groupRows.filter(r => r.currency !== null).length),
                        covered: String(groupRows.filter(r => r.costMicros !== null).length),
                        input_tokens: input_tokens.toString(),
                        cost_micros: cost_micros.toString(),
                        batched_attempts: String(batched_attempts),
                        total_batched_items: String(total_batched_items),
                        estimated_calls_saved: String(estimated_calls_saved),
                    };
                })
                .sort((a, b) => {
                    const kc = a.bucket_key.localeCompare(b.bucket_key);
                    if (kc !== 0) return kc;
                    const aNull = a.currency === null ? 1 : 0;
                    const bNull = b.currency === null ? 1 : 0;
                    if (aNull !== bNull) return aNull - bNull;
                    return (a.currency ?? '').localeCompare(b.currency ?? '');
                });
            return { rows: out, rowCount: out.length };
        }
        return { rows: [], rowCount: 0 };
    };

    const client: SqlClient = {
        query: run,
        release: () => {},
        destroy: () => {},
    };
    const pool: SqlPool = {
        query: run,
        connect: async () => client,
        end: async () => {},
    };
    return { pool, attempts, dailyTokens, dailyCalls, queries };
}

test('shared batch analytics normalization, rounding, and bucket rollup helpers handle all edge cases', () => {
    assert.deepEqual([...ANALYSIS_KINDS], ['content', 'text', 'reference', 'score', 'choice', 'multimodal', 'mixed']);

    // normalizeBatchSize accepts positive integers <= MAX_ANALYTICS_BATCH_SIZE and falls back to 1
    assert.equal(normalizeBatchSize(1), 1);
    assert.equal(normalizeBatchSize(4), 4);
    assert.equal(normalizeBatchSize(16), 16);
    assert.equal(normalizeBatchSize(MAX_ANALYTICS_BATCH_SIZE), MAX_ANALYTICS_BATCH_SIZE);
    for (const bad of [
        undefined,
        null,
        0,
        -1,
        -50,
        2.5,
        NaN,
        Infinity,
        -Infinity,
        '4',
        'bad',
        true,
        false,
        {},
        [4],
        MAX_ANALYTICS_BATCH_SIZE + 1,
        Number.MAX_SAFE_INTEGER,
    ]) {
        assert.equal(normalizeBatchSize(bad), 1, `expected fallback 1 for ${String(bad)}`);
    }

    // normalizeQuestionCount returns null for invalid/missing values
    assert.equal(normalizeQuestionCount(1), 1);
    assert.equal(normalizeQuestionCount(12), 12);
    for (const bad of [undefined, null, 0, -2, 1.5, '6', NaN, MAX_ANALYTICS_BATCH_SIZE + 1]) {
        assert.equal(normalizeQuestionCount(bad), null, `expected null for ${String(bad)}`);
    }

    // computeAverageBatchSize rounds to 2 decimal places
    assert.equal(computeAverageBatchSize(0, 0), 0);
    assert.equal(computeAverageBatchSize(1, 1), 1);
    assert.equal(computeAverageBatchSize(10, 3), 3.33);
    assert.equal(computeAverageBatchSize(5, 3), 1.67);
    assert.equal(computeAverageBatchSize(3, 2), 1.5);
    assert.equal(computeAverageBatchSize(7, 3), 2.33);

    // summarizeBuckets computes weighted averageBatchSize (not unweighted average of averages)
    const buckets: Bucket[] = [
        {
            key: 'all',
            currency: 'USD',
            attempts: 2,
            successes: 2,
            failures: 0,
            pending: 0,
            uncertain: 0,
            dispatched: 2,
            unknownUsage: 0,
            priced: 2,
            covered: 2,
            inputTokens: '1500',
            costMicros: '3000',
            batchedAttempts: 1,
            totalBatchedItems: 5,
            estimatedCallsSaved: 3,
            averageBatchSize: 2.5,
        },
        {
            key: 'all',
            currency: 'EUR',
            attempts: 1,
            successes: 1,
            failures: 0,
            pending: 0,
            uncertain: 0,
            dispatched: 1,
            unknownUsage: 0,
            priced: 1,
            covered: 1,
            inputTokens: '900',
            costMicros: '1800',
            batchedAttempts: 1,
            totalBatchedItems: 2,
            estimatedCallsSaved: 1,
            averageBatchSize: 2,
        },
    ];
    assert.deepEqual(summarizeBuckets(buckets), {
        attempts: 3,
        successes: 3,
        failures: 0,
        pending: 0,
        uncertain: 0,
        dispatched: 3,
        unknownUsage: 0,
        priced: 3,
        covered: 3,
        inputTokens: '2400',
        batchedAttempts: 2,
        totalBatchedItems: 7,
        estimatedCallsSaved: 4,
        averageBatchSize: 2.33,
    });

    // Empty report totals
    assert.deepEqual(summarizeBuckets([]), {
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
        batchedAttempts: 0,
        totalBatchedItems: 0,
        estimatedCallsSaved: 0,
        averageBatchSize: 0,
    });
});

test('multi-rule batched attempt attributes input_tokens and cost ONCE (never multiplied by ruleIds or batchSize)', async t => {
    const f = await fixture(t);
    await f.store.analytics.putRate(G, makeRate({ perMillion: '2.000000' }));

    const batched = makeAttempt({
        ruleIds: ['rule-1', 'rule-2', 'rule-3', 'rule-4'],
        analysisKind: 'content',
        batchSize: 4,
        questionCount: 12,
        endpoint: JEV_ENDPOINTS.us,
        jevRegion: 'us',
        jevGateway: 'typesafe',
    });
    await f.store.analytics.reserve(batched, 50);
    await f.store.analytics.dispatch(G, batched.id);
    await f.store.analytics.finalize(G, batched.id, {
        outcome: 'success',
        error: null,
        inputTokens: 1500,
        completedAt: new Date().toISOString(),
    });

    // Daily quota & usage tokens must count 1 call and 1500 tokens ONCE
    const usage = await f.store.usage(G);
    assert.equal(usage.calls, 1);
    assert.equal(usage.inputTokens, 1500);

    const report = await f.store.analytics.report(G, analyticsQuery(new URLSearchParams()));
    assert.equal(report.buckets.length, 1);
    const bucket = report.buckets[0]!;
    assert.equal(bucket.attempts, 1);
    assert.equal(bucket.inputTokens, '1500');
    assert.equal(bucket.costMicros, '3000'); // 1500 * 2_000_000 / 1_000_000 = 3000 (NOT 12000!)
    assert.equal(bucket.batchedAttempts, 1);
    assert.equal(bucket.totalBatchedItems, 4);
    assert.equal(bucket.estimatedCallsSaved, 3);
    assert.equal(bucket.averageBatchSize, 4);

    assert.equal(report.totals.attempts, 1);
    assert.equal(report.totals.inputTokens, '1500');
    assert.equal(report.totals.batchedAttempts, 1);
    assert.equal(report.totals.totalBatchedItems, 4);
    assert.equal(report.totals.estimatedCallsSaved, 3);
    assert.equal(report.totals.averageBatchSize, 4);

    const saved = (await f.store.analytics.attempts(G, analyticsQuery(new URLSearchParams()))).items[0]!;
    assert.deepEqual(saved.ruleIds, ['rule-1', 'rule-2', 'rule-3', 'rule-4']);
    assert.equal(saved.analysisKind, 'content');
    assert.equal(saved.batchSize, 4);
    assert.equal(saved.questionCount, 12);
    assert.equal(saved.endpoint, JEV_ENDPOINTS.us);
    assert.equal(saved.jevRegion, 'us');
    assert.equal(saved.jevGateway, 'typesafe');
});

test('batchSizeSqlExpr and SqlAnalytics.report have exact PostgreSQL 16, MySQL 8.0, and MemoryAnalytics parity', async t => {
    // Dialect SQL hygiene checks (no '?' placeholders that could collide with PG $n rewrite)
    const pgExpr = batchSizeSqlExpr('postgres');
    const mysqlExpr = batchSizeSqlExpr('mysql');
    assert.ok(!pgExpr.includes('?'), 'PG batchSizeSqlExpr must not contain ? placeholder');
    assert.ok(!mysqlExpr.includes('?'), 'MySQL batchSizeSqlExpr must not contain ? placeholder');
    assert.ok(pgExpr.includes("jsonb_typeof(data->'batchSize')='number'"));
    assert.ok(pgExpr.includes("(data->>'batchSize') ~ '^[1-9][0-9]{0,8}$'"));
    assert.ok(pgExpr.includes("::bigint ELSE 1 END"));
    assert.ok(mysqlExpr.includes("JSON_TYPE(JSON_EXTRACT(data,'$.batchSize')) IN ('INTEGER','UNSIGNED INTEGER')"));
    assert.ok(mysqlExpr.includes("REGEXP_LIKE(JSON_UNQUOTE(JSON_EXTRACT(data,'$.batchSize')),'^[1-9][0-9]{0,8}$')"));
    assert.ok(mysqlExpr.includes('AS SIGNED) ELSE 1 END'));

    // Purpose mapping parity stays 100% intact
    assert.equal(sqlPurposeColumn('model_migration_test'), 'rule_test');
    assert.equal(purposeSqlExpr('postgres'), "COALESCE(data->>'purpose',purpose)");
    assert.ok(purposeSqlExpr('mysql').includes('COLLATE utf8mb4_bin,purpose)'));

    const now = new Date();
    const day = now.toISOString().slice(0, 10);
    const ts = (sec: number) => `${day}T00:00:${String(sec).padStart(2, '0')}.000Z`;
    const sharedCorr = randomUUID();

    const seedAttempts = async (
        analytics: {
            putRate(g: string, r: ReturnType<typeof parseRate>): Promise<void>;
            reserve(a: Attempt, limit: number): Promise<void>;
            dispatch(g: string, id: string): Promise<void>;
            finalize(g: string, id: string, c: { outcome: 'success' | 'failure' | 'uncertain'; error: string | null; inputTokens: number | null; completedAt: string }): Promise<void>;
        },
        injectMalformed?: (attemptId: string, badBatchSize: unknown) => void,
    ) => {
        // USD rate effective before t=10s
        await analytics.putRate(G, makeRate({ revision: 0, currency: 'USD', perMillion: '2.000000', effectiveAt: '2020-01-01T00:00:00.000Z' }));
        // Legacy attempt (no batchSize, no questionCount, no analysisKind) -> treated as batchSize=1, 0 saved
        const a1 = makeAttempt({
            id: '00000000-0000-4000-8000-000000000001',
            correlationId: sharedCorr,
            startedAt: ts(1),
            purpose: 'moderation',
        });
        // Unbatched reference attempt (batchSize=1, analysisKind='reference')
        const a2 = makeAttempt({
            id: '00000000-0000-4000-8000-000000000002',
            correlationId: sharedCorr,
            startedAt: ts(2),
            purpose: 'moderation',
            analysisKind: 'reference',
            ruleIds: ['ref-rule-1'],
            batchSize: 1,
            questionCount: 1,
            jevRegion: 'global',
            jevGateway: 'typesafe',
            endpoint: JEV_ENDPOINTS.global,
        });
        // Batched content attempt (3 rules, 6 questions, USD rate, US endpoint)
        const a3 = makeAttempt({
            id: '00000000-0000-4000-8000-000000000003',
            correlationId: sharedCorr,
            startedAt: ts(3),
            purpose: 'moderation',
            analysisKind: 'content',
            ruleIds: ['content-r1', 'content-r2', 'content-r3'],
            batchSize: 3,
            questionCount: 6,
            jevRegion: 'us',
            jevGateway: 'typesafe',
            endpoint: JEV_ENDPOINTS.us,
        });
        for (const [a, tokens] of [[a1, 100], [a2, 200], [a3, 1200]] as const) {
            await analytics.reserve(a, 100);
            await analytics.dispatch(G, a.id);
            await analytics.finalize(G, a.id, { outcome: 'success', error: null, inputTokens: tokens, completedAt: ts(4) });
        }

        // Switch rate to EUR for subsequent timestamps
        await analytics.putRate(G, makeRate({ revision: 1, currency: 'EUR', perMillion: '3.000000', effectiveAt: ts(5) }));
        // Batched text attempt under EUR + OpenRouter
        const a4 = makeAttempt({
            id: '00000000-0000-4000-8000-000000000004',
            correlationId: randomUUID(),
            startedAt: ts(6),
            purpose: 'rule_test',
            analysisKind: 'text',
            ruleIds: ['text-r1', 'text-r2', 'text-r3', 'text-r4'],
            batchSize: 4,
            questionCount: 12,
            jevRegion: 'global',
            jevGateway: 'openrouter',
            endpoint: JEV_ENDPOINTS.openrouter,
        });
        await analytics.reserve(a4, 100);
        await analytics.dispatch(G, a4.id);
        await analytics.finalize(G, a4.id, { outcome: 'success', error: null, inputTokens: 1000, completedAt: ts(7) });

        // Unpriced model_migration_test batched mixed attempt (different model with no rate -> currency=null)
        const a5 = makeAttempt({
            id: '00000000-0000-4000-8000-000000000005',
            correlationId: randomUUID(),
            model: 'jev-1.14.0',
            startedAt: ts(8),
            purpose: 'model_migration_test',
            analysisKind: 'mixed',
            ruleIds: ['mix-r1', 'mix-r2'],
            batchSize: 2,
            questionCount: 5,
            verification: true,
            jevRegion: 'us',
            jevGateway: 'typesafe',
            endpoint: JEV_ENDPOINTS.us,
        });
        await analytics.reserve(a5, 100);
        await analytics.dispatch(G, a5.id);
        await analytics.finalize(G, a5.id, { outcome: 'failure', error: 'jev_timeout', inputTokens: null, completedAt: ts(9) });

        // Malformed batchSize rows (string, 0, negative, float, null) -> must all normalize to 1!
        const badCases: [string, unknown][] = [
            ['00000000-0000-4000-8000-000000000006', '9'],
            ['00000000-0000-4000-8000-000000000007', 0],
            ['00000000-0000-4000-8000-000000000008', -3],
            ['00000000-0000-4000-8000-000000000009', 2.5],
            ['00000000-0000-4000-8000-000000000010', null],
        ];
        for (let i = 0; i < badCases.length; i++) {
            const [id, badVal] = badCases[i]!;
            const badAttempt = makeAttempt({
                id,
                startedAt: ts(10 + i),
                purpose: 'moderation',
                batchSize: badVal as number,
            });
            await analytics.reserve(badAttempt, 100);
            await analytics.dispatch(G, id);
            await analytics.finalize(G, id, { outcome: 'success', error: null, inputTokens: 50, completedAt: ts(15) });
            injectMalformed?.(id, badVal);
        }

        // Cross-tenant attempt in G2 must NEVER leak into G (#49 isolation)
        const otherGuildAttempt = makeAttempt({
            id: '00000000-0000-4000-8000-000000000099',
            guildId: G2,
            startedAt: ts(11),
            batchSize: 50,
            questionCount: 100,
            ruleIds: ['other-1', 'other-2'],
        });
        await analytics.reserve(otherGuildAttempt, 100);
        await analytics.dispatch(G2, otherGuildAttempt.id);
        await analytics.finalize(G2, otherGuildAttempt.id, { outcome: 'success', error: null, inputTokens: 99999, completedAt: ts(12) });
    };

    // 1. Seed MemoryAnalytics
    const mem = await fixture(t);
    await seedAttempts(mem.store.analytics);

    // 2. Seed Postgres & MySQL SqlAnalytics
    const pgSim = makeBatchSqlPool('postgres');
    const mysqlSim = makeBatchSqlPool('mysql');
    const pgStore = new PostgresStore(pgSim.pool as any);
    const mysqlStore = new MySqlStore(mysqlSim.pool as any);

    await seedAttempts(pgStore.analytics, (id, badVal) => {
        const row = pgSim.attempts.get(`${G}:${id}`)!;
        const parsed = JSON.parse(row.rawJson) as Record<string, unknown>;
        parsed.batchSize = badVal;
        row.rawJson = JSON.stringify(parsed);
    });
    await seedAttempts(mysqlStore.analytics, (id, badVal) => {
        const row = mysqlSim.attempts.get(`${G}:${id}`)!;
        const parsed = JSON.parse(row.rawJson) as Record<string, unknown>;
        parsed.batchSize = badVal;
        row.rawJson = JSON.stringify(parsed);
    });

    // Helper to canonicalize bucket ordering when comparing Memory vs SQL (Postgres/MySQL sort by key, currency IS NULL, currency)
    const sortBuckets = (buckets: Bucket[]) =>
        [...buckets].sort((a, b) => {
            const kc = a.key.localeCompare(b.key);
            if (kc !== 0) return kc;
            const aNull = a.currency === null ? 1 : 0;
            const bNull = b.currency === null ? 1 : 0;
            if (aNull !== bNull) return aNull - bNull;
            return (a.currency ?? '').localeCompare(b.currency ?? '');
        });

    // Verify ALL 6 group modes match 100% identically across Memory, PG16, and MySQL 8.0
    for (const group of ['summary', 'day', 'model', 'purpose', 'verification', 'outcome'] as const) {
        const q = analyticsQuery(new URLSearchParams({ group }), now);
        const [memReport, pgReport, mysqlReport] = await Promise.all([
            mem.store.analytics.report(G, q),
            pgStore.analytics.report(G, q),
            mysqlStore.analytics.report(G, q),
        ]);

        // Exact PG <-> MySQL parity including ordering
        assert.deepEqual(pgReport.buckets, mysqlReport.buckets, `PG vs MySQL buckets mismatch for group=${group}`);
        assert.deepEqual(pgReport.totals, mysqlReport.totals, `PG vs MySQL totals mismatch for group=${group}`);

        // Exact Memory <-> SQL parity
        // Note: SQL maps boolean verification column to '0'/'1' while Memory uses String(boolean). Normalize only key for verification group.
        const normKey = (bs: Bucket[]) =>
            sortBuckets(
                bs.map(b =>
                    group === 'verification'
                        ? { ...b, key: b.key === '1' || b.key === 'true' ? 'true' : 'false' }
                        : b,
                ),
            );
        assert.deepEqual(normKey(memReport.buckets), normKey(pgReport.buckets), `Memory vs PG buckets mismatch for group=${group}`);
        assert.deepEqual(memReport.totals, pgReport.totals, `Memory vs PG totals mismatch for group=${group}`);
    }

    // Verify exact expected summary math for G:
    // Attempts (10 total):
    //   USD: a1(1), a2(1), a3(3) -> 3 attempts, 1 batched, 5 items, 2 saved, avg 1.67, tokens 1500
    //   EUR: a4(4), 5 malformed(1 each) -> 6 attempts, 1 batched, 9 items, 3 saved, avg 1.5, tokens 1250
    //   null: a5(2) -> 1 attempt, 1 batched, 2 items, 1 saved, avg 2, tokens 0
    // Totals: 10 attempts, 3 batchedAttempts, 16 totalBatchedItems, 6 estimatedCallsSaved, averageBatchSize 1.6, inputTokens '2750'
    const summary = await pgStore.analytics.report(G, analyticsQuery(new URLSearchParams({ group: 'summary' }), now));
    assert.deepEqual(summary.totals, {
        attempts: 10,
        successes: 9,
        failures: 1,
        pending: 0,
        uncertain: 0,
        dispatched: 10,
        unknownUsage: 1,
        priced: 9,
        covered: 9,
        inputTokens: '2750',
        batchedAttempts: 3,
        totalBatchedItems: 16,
        estimatedCallsSaved: 6,
        averageBatchSize: 1.6,
    });

    // Verify filtered report & attempts by correlationId and purpose across all 3 stores
    const corrQuery = analyticsQuery(new URLSearchParams({ correlationId: sharedCorr }), now);
    const [memCorr, pgCorr, mysqlCorr] = await Promise.all([
        mem.store.analytics.report(G, corrQuery),
        pgStore.analytics.report(G, corrQuery),
        mysqlStore.analytics.report(G, corrQuery),
    ]);
    assert.deepEqual(pgCorr.totals, mysqlCorr.totals);
    assert.deepEqual(memCorr.totals, pgCorr.totals);
    assert.equal(pgCorr.totals.attempts, 3);
    assert.equal(pgCorr.totals.batchedAttempts, 1);
    assert.equal(pgCorr.totals.totalBatchedItems, 5);
    assert.equal(pgCorr.totals.estimatedCallsSaved, 2);
    assert.equal(pgCorr.totals.averageBatchSize, 1.67);

    // Verify multi-rule ruleIds survive reserve -> dispatch -> finalize -> attempts() in PG & MySQL
    const migQuery = analyticsQuery(new URLSearchParams({ purpose: 'model_migration_test' }), now);
    for (const store of [mem.store, pgStore, mysqlStore]) {
        const items = (await store.analytics.attempts(G, migQuery)).items;
        assert.equal(items.length, 1);
        assert.deepEqual(items[0]!.ruleIds, ['mix-r1', 'mix-r2']);
        assert.equal(items[0]!.analysisKind, 'mixed');
        assert.equal(items[0]!.batchSize, 2);
        assert.equal(items[0]!.questionCount, 5);
        assert.equal(items[0]!.jevRegion, 'us');
        assert.equal(items[0]!.endpoint, JEV_ENDPOINTS.us);
    }

    // Verify PG & MySQL daily token sums did NOT multiply batched input_tokens
    assert.equal(pgSim.dailyTokens.get(`${G}:${day}`), 2750);
    assert.equal(mysqlSim.dailyTokens.get(`${G}:${day}`), 2750);
});

async function setupHttp(t: TestContext) {
    const f = await fixture(t);
    const config: Config = {
        port: 0,
        production: false,
        publicOrigin: ORIGIN,
        clientId: G,
        clientSecret: 'fake-secret',
        botToken: 'fake-token',
        databaseUrl: 'not-used',
        masterKey: randomBytes(32).toString('base64'),
        objectDir: f.objects.root,
        model: DEFAULT_JEV_MODEL,
        apiOnly: true,
    };
    const server = createHttp(f.services, config);
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    t.after(async () => {
        await drainHttp(server);
        await new Promise<void>(r => {
            server.closeAllConnections();
            server.close(() => r());
        });
    });
    const request = async (path: string, method = 'GET', body?: unknown, session?: string) => {
        const res = await fetch(base + path, {
            method,
            headers: {
                ...(body ? { 'content-type': 'application/json' } : {}),
                ...(session ? { authorization: `Bearer ${session}` } : {}),
                origin: ORIGIN,
            },
            body: body ? JSON.stringify(body) : undefined,
        });
        const raw = await res.text();
        let data: any = null;
        try {
            data = JSON.parse(raw);
        } catch {
            data = null;
        }
        return { status: res.status, data, raw, headers: res.headers };
    };
    const login = async (code = 'admin-code') => {
        const start = await request('/api/auth/start', 'POST', {});
        assert.equal(start.status, 200);
        const auth = await request('/api/auth/exchange', 'POST', { code, nonce: start.data.nonce, guildId: G });
        assert.equal(auth.status, 200);
        return auth.data.sessionToken as string;
    };
    return { ...f, request, login };
}

function parseCsvLine(line: string): string[] {
    const cells: string[] = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i]!;
        if (inQuotes) {
            if (ch === '"' && line[i + 1] === '"') {
                cur += '"';
                i++;
            } else if (ch === '"') {
                inQuotes = false;
            } else {
                cur += ch;
            }
        } else if (ch === '"') {
            inQuotes = true;
        } else if (ch === ',') {
            cells.push(cur);
            cur = '';
        } else {
            cur += ch;
        }
    }
    cells.push(cur);
    return cells;
}

test('analytics HTTP summary and CSV export expose batchSize, questionCount, analysisKind, region, gateway, endpoint with formula safety', async t => {
    const f = await setupHttp(t);
    const token = await f.login();
    const now = new Date();
    const day = now.toISOString().slice(0, 10);

    await f.store.analytics.putRate(G, makeRate({ perMillion: '1.000000' }));

    // 1. Batched US attempt with multiple ruleIds
    const batched = makeAttempt({
        startedAt: `${day}T00:01:00.000Z`,
        analysisKind: 'mixed',
        ruleIds: ['r-alpha', 'r-beta', 'r-gamma'],
        batchSize: 3,
        questionCount: 9,
        jevRegion: 'us',
        jevGateway: 'typesafe',
        endpoint: JEV_ENDPOINTS.us,
    });
    // 2. Legacy attempt with formula-injection payloads in error and ruleIds
    const legacyFormula = makeAttempt({
        startedAt: `${day}T00:00:30.000Z`,
        ruleIds: ['=CMD("bad")', '+SUM(A1:A2)'],
        endpoint: '=HYPERLINK("https://evil.invalid")',
    });
    // 3. OpenRouter text batch attempt
    const openRouter = makeAttempt({
        startedAt: `${day}T00:02:00.000Z`,
        analysisKind: 'text',
        ruleIds: ['t-1', 't-2'],
        batchSize: 2,
        questionCount: 6,
        jevRegion: 'global',
        jevGateway: 'openrouter',
        endpoint: JEV_ENDPOINTS.openrouter,
    });

    for (const [a, outcome, err, tokens] of [
        [legacyFormula, 'failure', '@evil-formula', null],
        [batched, 'success', null, 800],
        [openRouter, 'success', null, 400],
    ] as const) {
        await f.store.analytics.reserve(a, 50);
        await f.store.analytics.dispatch(G, a.id);
        await f.store.analytics.finalize(G, a.id, {
            outcome,
            error: err,
            inputTokens: tokens,
            completedAt: `${day}T00:02:05.000Z`,
        });
    }

    // Verify /analytics/summary includes batch efficiency in buckets and totals
    const summaryRes = await f.request(`/api/g/${G}/analytics/summary`, 'GET', undefined, token);
    assert.equal(summaryRes.status, 200);
    assert.equal(summaryRes.data.totals.attempts, 3);
    assert.equal(summaryRes.data.totals.batchedAttempts, 2);
    assert.equal(summaryRes.data.totals.totalBatchedItems, 6);
    assert.equal(summaryRes.data.totals.estimatedCallsSaved, 3);
    assert.equal(summaryRes.data.totals.averageBatchSize, 2);
    assert.equal(summaryRes.data.totals.inputTokens, '1200');

    // Verify /analytics/export CSV headers, values, and formula neutralization
    const csvRes = await f.request(`/api/g/${G}/analytics/export`, 'GET', undefined, token);
    assert.equal(csvRes.status, 200);
    assert.ok(!csvRes.raw.includes(API_KEY), 'CSV must never leak credentials');
    const lines = csvRes.raw.split('\r\n');
    assert.equal(lines.length, 4);

    const header = parseCsvLine(lines[0]!);
    assert.deepEqual(header, [...ANALYTICS_CSV_FIELDS]);
    for (const requiredCol of ['batchSize', 'questionCount', 'analysisKind', 'jevRegion', 'jevGateway', 'endpoint'] as const) {
        assert.ok(header.includes(requiredCol), `CSV must include ${requiredCol}`);
    }

    const rowMap = (line: string) => {
        const vals = parseCsvLine(line);
        return Object.fromEntries(header.map((k, i) => [k, vals[i]]));
    };
    // Sorted newest first: openRouter -> batched -> legacyFormula
    const rOpenRouter = rowMap(lines[1]!);
    const rBatched = rowMap(lines[2]!);
    const rLegacy = rowMap(lines[3]!);

    assert.equal(rOpenRouter.analysisKind, 'text');
    assert.equal(rOpenRouter.ruleIds, 't-1;t-2');
    assert.equal(rOpenRouter.batchSize, '2');
    assert.equal(rOpenRouter.questionCount, '6');
    assert.equal(rOpenRouter.jevRegion, 'global');
    assert.equal(rOpenRouter.jevGateway, 'openrouter');
    assert.equal(rOpenRouter.endpoint, JEV_ENDPOINTS.openrouter);

    assert.equal(rBatched.analysisKind, 'mixed');
    assert.equal(rBatched.ruleIds, 'r-alpha;r-beta;r-gamma');
    assert.equal(rBatched.batchSize, '3');
    assert.equal(rBatched.questionCount, '9');
    assert.equal(rBatched.jevRegion, 'us');
    assert.equal(rBatched.jevGateway, 'typesafe');
    assert.equal(rBatched.endpoint, JEV_ENDPOINTS.us);

    // Legacy defaults & formula-injection neutralization
    assert.equal(rLegacy.analysisKind, 'reference');
    assert.equal(rLegacy.batchSize, '1');
    assert.equal(rLegacy.questionCount, '');
    assert.equal(rLegacy.jevRegion, '');
    assert.equal(rLegacy.jevGateway, '');
    assert.ok(rLegacy.error!.startsWith("'@"), 'error formula must be neutralized');
    assert.ok(rLegacy.ruleIds!.startsWith("'="), 'ruleIds formula must be neutralized');
    assert.ok(rLegacy.endpoint!.startsWith("'="), 'endpoint formula must be neutralized');

    // Cross-guild CSV export denied
    const cross = await f.request(`/api/g/${G2}/analytics/export`, 'GET', undefined, token);
    assert.equal(cross.status, 403);

    // Cursor-paginated CSV export preserves all columns and next-page headers
    const page1 = await f.request(`/api/g/${G}/analytics/export?limit=2`, 'GET', undefined, token);
    assert.equal(page1.status, 200);
    assert.equal(page1.raw.split('\r\n').length, 3);
    assert.ok(page1.headers.get('x-next-before'));
    assert.ok(page1.headers.get('x-next-before-id'));
    const nextParams = new URLSearchParams({
        limit: '2',
        before: page1.headers.get('x-next-before')!,
        beforeId: page1.headers.get('x-next-before-id')!,
    });
    const page2 = await f.request(`/api/g/${G}/analytics/export?${nextParams}`, 'GET', undefined, token);
    assert.equal(page2.status, 200);
    assert.equal(page2.raw.split('\r\n').length, 2);
    assert.equal(page2.headers.get('x-next-before'), null);
    assert.deepEqual(parseCsvLine(page2.raw.split('\r\n')[0]!), [...ANALYTICS_CSV_FIELDS]);
});

// ---------------------------------------------------------------------------
// Minimal self-contained DOM mock for testing activity/src/pages/costs.ts
// ---------------------------------------------------------------------------

class MiniNode {
    parentNode: MiniElement | null = null;
    childNodes: MiniNode[] = [];
    get textContent(): string {
        return this.childNodes.map(c => c.textContent).join('');
    }
    remove(): void {
        if (!this.parentNode) return;
        const idx = this.parentNode.childNodes.indexOf(this);
        if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
        this.parentNode = null;
    }
}

class MiniText extends MiniNode {
    constructor(public data: string) {
        super();
    }
    override get textContent(): string {
        return this.data;
    }
}

class MiniElement extends MiniNode {
    tagName: string;
    className = '';
    type = '';
    value = '';
    name = '';
    min = '';
    max = '';
    disabled = false;
    selected = false;
    dataset: Record<string, string> = {};
    private attrs = new Map<string, string>();
    private listeners = new Map<string, ((e: any) => void)[]>();

    constructor(tag: string, private readonly doc: MiniDocument) {
        super();
        this.tagName = tag.toUpperCase();
    }

    get isConnected(): boolean {
        let cur: MiniElement | null = this;
        while (cur) {
            if (cur === this.doc.body) return true;
            cur = cur.parentNode;
        }
        return false;
    }

    setAttribute(k: string, v: string): void {
        this.attrs.set(k, String(v));
        if (k === 'class') this.className = String(v);
    }
    getAttribute(k: string): string | null {
        return this.attrs.get(k) ?? null;
    }
    removeAttribute(k: string): void {
        this.attrs.delete(k);
    }
    addEventListener(type: string, fn: (e: any) => void): void {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
    }
    dispatchEvent(event: { type: string; preventDefault?: () => void }): boolean {
        for (const fn of [...(this.listeners.get(event.type) ?? [])]) {
            fn(event);
        }
        return true;
    }
    click(): void {
        if (this.disabled) return;
        this.dispatchEvent({ type: 'click', preventDefault: () => {} });
    }
    append(...nodes: (MiniNode | string)[]): void {
        for (const n of nodes) {
            const child = typeof n === 'string' ? new MiniText(n) : n;
            child.remove();
            child.parentNode = this;
            this.childNodes.push(child);
        }
    }
    replaceChildren(...nodes: (MiniNode | string)[]): void {
        for (const c of [...this.childNodes]) c.parentNode = null;
        this.childNodes = [];
        this.append(...nodes);
    }
    querySelectorAll(selector: string): MiniElement[] {
        const out: MiniElement[] = [];
        const walk = (el: MiniElement) => {
            for (const c of el.childNodes) {
                if (c instanceof MiniElement) {
                    if (c.tagName === selector.toUpperCase()) out.push(c);
                    walk(c);
                }
            }
        };
        walk(this);
        return out;
    }
}

class MiniDocument {
    body: MiniElement;
    constructor() {
        this.body = new MiniElement('body', this);
    }
    createElement(tag: string): MiniElement {
        return new MiniElement(tag, this);
    }
    createTextNode(text: string): MiniText {
        return new MiniText(text);
    }
}

function setupUiEnv(t: TestContext, fetchHandler?: (url: string, init?: RequestInit) => Promise<Response> | Response) {
    const doc = new MiniDocument();
    const prevDocument = (globalThis as any).document;
    const prevNode = (globalThis as any).Node;
    const prevFetch = globalThis.fetch;
    const prevLocation = (globalThis as any).location;

    (globalThis as any).document = doc;
    (globalThis as any).Node = MiniNode;
    (globalThis as any).location = { href: `${ORIGIN}/activity`, origin: ORIGIN };
    if (fetchHandler) {
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
            fetchHandler(String(input), init)) as typeof fetch;
    }
    resetAppState();
    state.guild = G;
    state.session = 'ui-session';
    setButtonErrorHandler(() => {});

    t.after(() => {
        (globalThis as any).document = prevDocument;
        (globalThis as any).Node = prevNode;
        (globalThis as any).location = prevLocation;
        globalThis.fetch = prevFetch;
        resetAppState();
    });

    const root = doc.createElement('div');
    doc.body.append(root);
    return { doc, root };
}

test('costSummary, bucketTable, and costsPage surface batch efficiency, US 1.1x pricing hint, and attempt route metadata without innerHTML', async t => {
    const sampleBucket: Bucket = {
        key: 'all',
        currency: 'USD',
        attempts: 4,
        successes: 4,
        failures: 0,
        pending: 0,
        uncertain: 0,
        dispatched: 4,
        unknownUsage: 0,
        priced: 4,
        covered: 4,
        inputTokens: '4000',
        costMicros: '8000',
        batchedAttempts: 3,
        totalBatchedItems: 11,
        estimatedCallsSaved: 7,
        averageBatchSize: 2.75,
    };
    const sampleReport: AnalyticsReport = {
        partial: false,
        buckets: [sampleBucket],
        totals: summarizeBuckets([sampleBucket]),
        trackingStart: '2026-01-01T00:00:00.000Z',
        legacy: { calls: '0', inputTokens: '0' },
        start: '2026-12-10',
        end: '2026-12-17',
    };

    const sampleAttempt = makeAttempt({
        model: MODEL,
        purpose: 'moderation',
        analysisKind: 'mixed',
        ruleIds: ['rule-a', 'rule-b', 'rule-c'],
        batchSize: 3,
        questionCount: 9,
        jevRegion: 'us',
        jevGateway: 'typesafe',
        endpoint: JEV_ENDPOINTS.us,
        outcome: 'success',
        inputTokens: 1000,
        rate: makeRate(),
        costMicros: '2000',
    });

    const env = setupUiEnv(t, url => {
        if (url.includes('/analytics/summary') || url.includes('/analytics/daily') || url.includes('/analytics/breakdown')) {
            return Response.json(sampleReport);
        }
        if (url.includes('/analytics/attempts')) {
            return Response.json({ items: [sampleAttempt], next: null });
        }
        if (url.endsWith('/analytics/pricing')) {
            return Response.json([]);
        }
        return Response.json({});
    });

    const adminAuthority: Authority = {
        userId: ADMIN,
        guildId: G,
        owner: false,
        administrator: true,
        manageGuild: true,
        roles: [],
        capabilities: ['dashboard.view'],
    };
    state.authority = adminAuthority;

    // 1. Global region -> NO US 1.1x hint, batch efficiency readout present
    state.settings = {
        value: { ...DEFAULT_SETTINGS, jevRegion: 'global', jevGateway: 'typesafe' },
        revision: 1,
    };
    const globalSummary = costSummary(sampleReport) as unknown as MiniElement;
    assert.ok(globalSummary.textContent.includes('3 batched calls'));
    assert.ok(globalSummary.textContent.includes('7 estimated API calls saved'));
    assert.ok(globalSummary.textContent.includes('avg batch size 2.75'));
    assert.ok(!globalSummary.textContent.includes(`${JEV_US_COST_MULTIPLIER}x`), 'Global region must not show US 1.1x hint');

    // 2. OpenRouter gateway -> NO US 1.1x hint
    const openRouterSummary = costSummary(sampleReport, {
        jevRegion: 'global',
        jevGateway: 'openrouter',
    }) as unknown as MiniElement;
    assert.ok(!openRouterSummary.textContent.includes(`${JEV_US_COST_MULTIPLIER}x`));

    // 3. US region on direct TypeSafe -> clear US 1.1x pricing multiplier hint
    state.settings = {
        value: { ...DEFAULT_SETTINGS, jevRegion: 'us', jevGateway: 'typesafe' },
        revision: 2,
    };
    const usSummary = costSummary(sampleReport) as unknown as MiniElement;
    assert.ok(usSummary.textContent.includes(`${JEV_US_COST_MULTIPLIER}x`));
    assert.ok(usSummary.textContent.includes(JEV_ENDPOINTS.us));

    // 4. Legacy report missing totals/batch fields renders cleanly with zero NaN
    const legacyReport = {
        partial: false,
        buckets: [
            {
                key: 'all',
                currency: 'USD',
                attempts: 2,
                successes: 2,
                failures: 0,
                pending: 0,
                uncertain: 0,
                dispatched: 2,
                unknownUsage: 0,
                priced: 2,
                covered: 2,
                inputTokens: '500',
                costMicros: '1000',
            },
        ],
        trackingStart: '2026-01-01T00:00:00.000Z',
        legacy: { calls: '0', inputTokens: '0' },
        start: '2026-12-10',
        end: '2026-12-17',
    } as unknown as AnalyticsReport;
    const legacySummary = costSummary(legacyReport) as unknown as MiniElement;
    assert.ok(!legacySummary.textContent.includes('NaN'));
    assert.ok(legacySummary.textContent.includes('0 batched calls'));
    assert.ok(legacySummary.textContent.includes('avg batch size 1.00'));

    const legacyTable = bucketTable(legacyReport.buckets) as unknown as MiniElement;
    assert.ok(!legacyTable.textContent.includes('NaN'));
    assert.ok(legacyTable.textContent.includes('0 batched · 0 saved · avg 1.00'));

    // 5. Full costsPage() render under US region: forms intact, batch summary, US 1.1x hint, and attempt route metadata
    await costsPage(env.root as unknown as HTMLElement);
    const fullText = env.root.textContent;
    assert.equal(env.root.querySelectorAll('form').length, 2, 'Range and pricing forms must both remain <form>');
    assert.ok(fullText.includes('Single-state batching: 3 batched calls'));
    assert.ok(fullText.includes('7 estimated API calls saved'));
    assert.ok(fullText.includes('avg batch size 2.75'));
    assert.ok(fullText.includes('3 batched · 7 saved · avg 2.75'));
    assert.ok(fullText.includes(`${JEV_US_COST_MULTIPLIER}x`));
    assert.ok(fullText.includes(JEV_ENDPOINTS.us));
    assert.ok(fullText.includes('mixed analysis'));
    assert.ok(fullText.includes('3 items (9 q)'));
    assert.ok(fullText.includes(`us (${JEV_US_COST_MULTIPLIER}x)`));
    assert.ok(fullText.includes('rule-a, rule-b, rule-c'));

    // 6. Static security check: zero innerHTML sinks in activity/src/pages/costs.ts
    const costsSrc = await readFile(resolve(process.cwd(), 'activity/src/pages/costs.ts'), 'utf8');
    assert.ok(!/\binnerHTML\b/.test(costsSrc), 'activity/src/pages/costs.ts must have zero innerHTML sinks');
    assert.ok(!/\bouterHTML\b/.test(costsSrc), 'activity/src/pages/costs.ts must have zero outerHTML sinks');
});
