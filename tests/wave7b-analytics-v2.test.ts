import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import {
    ANALYSIS_KINDS,
    ANALYTICS_GROUPS,
    JEV_PRICING_TEMPLATES,
    analyticsQuery,
    buildCalibrationHistogram,
    estimate,
    normalizeAnalysisKind,
    parseRate,
    pricingTemplatesForModel,
    summarizeBuckets,
    type AnalyticsReport,
    type Attempt,
    type Bucket,
    type CalibrationHistogram,
} from '../shared/analytics.js';
import {
    DEFAULT_SETTINGS,
    baseRecord,
    type Authority,
    type Calibration,
    type RoleGrant,
} from '../shared/domain.js';
import {
    DEFAULT_JEV_MODEL,
    JEV_ENDPOINTS,
    JEV_US_COST_MULTIPLIER,
} from '../shared/jev-models.js';
import type { Config } from '../server/config.js';
import { createHttp, drainHttp } from '../server/http.js';
import { MySqlStore } from '../server/mysql.js';
import { PostgresStore, type QueryResult, type SqlClient, type SqlPool } from '../server/postgres.js';
import { analysisKindSqlExpr, batchSizeSqlExpr, purposeSqlExpr } from '../server/usage-sql.js';
import {
    COST_BREAKDOWN_GROUPS,
    calibrationHistogramView,
    costsPage,
    pricingTemplateBar,
} from '../activity/src/pages/costs.js';
import { setButtonErrorHandler } from '../activity/src/dom.js';
import { resetAppState, state } from '../activity/src/state.js';
import { ADMIN, API_KEY, G, G2, MOD, ROLE, fixture } from './helpers.js';

const MODEL = DEFAULT_JEV_MODEL;
const ORIGIN = 'https://typecheck.example';

function makeRate(overrides: Partial<ReturnType<typeof parseRate>> = {}) {
    return parseRate({
        model: MODEL,
        revision: 0,
        currency: 'USD',
        perMillion: '0.042',
        effectiveAt: '2020-01-01T00:00:00.000Z',
        note: 'Synthetic Wave 7b rate',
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

function makeCalibration(overrides: Partial<Calibration> = {}): Calibration {
    return {
        ...baseRecord(overrides.guildId ?? G, randomUUID()),
        ruleId: randomUUID(),
        fingerprint: 'fp-' + randomUUID().slice(0, 8),
        model: 'jev-1.16.0',
        expected: true,
        predicted: true,
        probability: 0.85,
        provenance: 'jev',
        sampleSha256: 'a'.repeat(64),
        actor: ADMIN,
        ...overrides,
    };
}

/**
 * Faithful dialect-aware SQL simulator covering analysisKindSqlExpr, purposeSqlExpr,
 * and batchSizeSqlExpr for PostgreSQL 16 and MySQL 8.0 parity verification.
 */
function makeAnalyticsSqlPool(kind: 'postgres' | 'mysql') {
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
    const queries: { sql: string; values: unknown[] }[] = [];

    const evalDialectBatchSize = (rawJson: string): number => {
        const parsed = JSON.parse(rawJson) as Record<string, unknown>;
        const val = parsed.batchSize;
        if (typeof val !== 'number' || !Number.isFinite(val)) return 1;
        const asText = String(val);
        return /^[1-9][0-9]{0,8}$/.test(asText) ? Number(asText) : 1;
    };

    const evalDialectPurpose = (row: StoredRow): string => {
        const parsed = JSON.parse(row.rawJson) as Record<string, unknown>;
        return typeof parsed.purpose === 'string' ? parsed.purpose : row.sqlPurpose;
    };

    const evalDialectAnalysisKind = (row: StoredRow): string => {
        const parsed = JSON.parse(row.rawJson) as Record<string, unknown>;
        return typeof parsed.analysisKind === 'string' && parsed.analysisKind.length > 0
            ? parsed.analysisKind
            : 'reference';
    };

    const run = async (sql: string, values: unknown[] = []): Promise<QueryResult> => {
        queries.push({ sql, values: [...values] });
        if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
        if (sql.includes('pg_advisory_xact_lock') || sql.includes('FOR UPDATE') || sql.includes('INSERT INTO guilds')) {
            return { rows: [{ id: String(values[0] ?? G) }], rowCount: 1 };
        }
        if (sql.includes('usage_daily')) {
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
            const row: StoredRow = {
                guildId: String(values[0]),
                id: String(values[1]),
                startedAt: String(values[2]),
                day: String(values[3]),
                model: String(values[4]),
                sqlPurpose: String(values[5]),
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

        const pExpr = purposeSqlExpr(kind);
        const akExpr = analysisKindSqlExpr(kind);
        const filterRows = (): StoredRow[] => {
            const guildId = String(values[0]);
            const startIso = String(values[1]);
            const endIso = String(values[2]);
            let idx = 3;
            let rows = [...attempts.values()].filter(
                r => r.guildId === guildId && r.startedAt >= startIso && r.startedAt < endIso,
            );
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
            if (sql.includes(` AND ${akExpr}=`)) {
                const v = String(values[idx++]);
                rows = rows.filter(r => evalDialectAnalysisKind(r) === v);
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
            assert.ok(sql.includes(`COALESCE(SUM(${bExpr}),0) AS total_batched_items`));

            const rows = filterRows();
            const keyFor = (r: StoredRow): string => {
                if (sql.includes("SELECT 'all' AS bucket_key")) return 'all';
                if (sql.includes('SELECT day AS bucket_key')) return r.day;
                if (sql.includes('SELECT model AS bucket_key')) return r.model;
                if (sql.includes(`SELECT ${pExpr} AS bucket_key`)) return evalDialectPurpose(r);
                if (sql.includes(`SELECT ${akExpr} AS bucket_key`)) return evalDialectAnalysisKind(r);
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
    return { pool, queries };
}

test('shared analytics v2: ANALYSIS_KINDS, ANALYTICS_GROUPS, query parsing, and Jev 1.16 pricing templates', () => {
    assert.deepEqual([...ANALYSIS_KINDS], ['content', 'text', 'reference', 'score', 'choice', 'multimodal', 'mixed']);
    assert.deepEqual(
        [...ANALYTICS_GROUPS],
        ['summary', 'day', 'model', 'purpose', 'verification', 'outcome', 'analysisKind'],
    );

    assert.equal(normalizeAnalysisKind('score'), 'score');
    assert.equal(normalizeAnalysisKind('choice'), 'choice');
    assert.equal(normalizeAnalysisKind('multimodal'), 'multimodal');
    assert.equal(normalizeAnalysisKind(''), 'reference');
    assert.equal(normalizeAnalysisKind(undefined), 'reference');
    assert.equal(normalizeAnalysisKind('unknown'), 'reference');

    const now = new Date('2026-12-17T12:00:00.000Z');
    const qGroup = analyticsQuery(new URLSearchParams({ group: 'analysisKind', analysisKind: 'multimodal' }), now);
    assert.equal(qGroup.group, 'analysisKind');
    assert.equal(qGroup.analysisKind, 'multimodal');

    for (const kind of ANALYSIS_KINDS) {
        const parsed = analyticsQuery(new URLSearchParams({ analysisKind: kind }), now);
        assert.equal(parsed.analysisKind, kind);
    }
    assert.throws(() => analyticsQuery(new URLSearchParams({ analysisKind: 'evil' }), now), /invalid_analysis_kind/);
    assert.throws(() => analyticsQuery(new URLSearchParams('analysisKind=text&analysisKind=score'), now), /invalid_analytics_parameter/);

    // Jev 1.16 pricing templates (all 4 required variants, exact rates, $0/M output tokens, valid parseRate)
    assert.equal(JEV_PRICING_TEMPLATES.length, 4);
    assert.equal(pricingTemplatesForModel('jev-1.16.0').length, 4);
    assert.equal(pricingTemplatesForModel('jev-1.16.0', 'global').length, 2);
    assert.equal(pricingTemplatesForModel('jev-1.16.0', 'us').length, 2);
    assert.equal(pricingTemplatesForModel('jev-1.14.0').length, 0);
    assert.equal(pricingTemplatesForModel('').length, 0);

    const byRate = new Map(JEV_PRICING_TEMPLATES.map(t => [`${t.region}:${t.promotional ? 'promo' : 'std'}`, t]));
    assert.equal(byRate.get('global:std')?.perMillion, '0.042');
    assert.equal(byRate.get('global:promo')?.perMillion, '0.021');
    assert.equal(byRate.get('global:promo')?.validThrough, '2026-12-31');
    assert.equal(byRate.get('us:std')?.perMillion, '0.0462');
    assert.equal(byRate.get('us:promo')?.perMillion, '0.0231');
    assert.equal(byRate.get('us:promo')?.validThrough, '2026-12-31');

    for (const tpl of JEV_PRICING_TEMPLATES) {
        assert.equal(tpl.model, 'jev-1.16.0');
        assert.equal(tpl.currency, 'USD');
        assert.equal(tpl.outputPerMillion, '0');
        assert.ok(tpl.note.includes('$0/M output tokens'), `Template note must disclose $0/M output tokens: ${tpl.note}`);
        const rate = parseRate({
            model: tpl.model,
            revision: 0,
            currency: tpl.currency,
            perMillion: tpl.perMillion,
            effectiveAt: '2026-12-17T00:00:00.000Z',
            note: tpl.note,
        });
        assert.equal(rate.perMillion, tpl.perMillion);
    }

    // Exact BigInt micro estimates for 1,000,000 input tokens across all 4 templates
    assert.equal(estimate(1_000_000, makeRate({ perMillion: '0.042' })), '42000');
    assert.equal(estimate(1_000_000, makeRate({ perMillion: '0.021' })), '21000');
    assert.equal(estimate(1_000_000, makeRate({ perMillion: '0.0462' })), '46200');
    assert.equal(estimate(1_000_000, makeRate({ perMillion: '0.0231' })), '23100');
});

test('buildCalibrationHistogram aggregates probabilities and score/choice/content/text confidences safely', () => {
    const emptyHist = buildCalibrationHistogram([]);
    assert.equal(emptyHist.total, 0);
    assert.equal(emptyHist.withProbability, 0);
    assert.equal(emptyHist.withConfidence, 0);
    assert.equal(emptyHist.probabilityBins.length, 10);
    assert.equal(emptyHist.confidenceBins.length, 10);
    assert.equal(emptyHist.probabilityBins[0]!.label, '[0.0\u20130.1)');
    assert.equal(emptyHist.probabilityBins[9]!.label, '[0.9\u20131.0]');
    assert.deepEqual(emptyHist.byModel, {});

    assert.throws(() => buildCalibrationHistogram([], 0), /invalid_histogram_bins/);
    assert.throws(() => buildCalibrationHistogram([], 21), /invalid_histogram_bins/);
    assert.throws(() => buildCalibrationHistogram([], 2.5), /invalid_histogram_bins/);

    const samples = [
        // Reference match at exact 0.0 boundary (no confidence)
        { model: 'jev-1.16.0', expected: false, probability: 0.0 },
        // Score calibration at exact 1.0 boundary
        { model: 'jev-1.16.0', expected: true, probability: 1.0, score: { confidence: 0.95 } },
        // Choice calibration
        { model: 'jev-1.16.0', expected: true, probability: 0.82, choice: { confidence: 0.78 } },
        // Content calibration: takes min(readabilityConfidence, contextConfidence) = 0.62
        {
            model: 'jev-1.14.0',
            expected: false,
            probability: 0.15,
            content: { readabilityConfidence: 0.91, contextConfidence: 0.62 },
        },
        // Text calibration with only contextConfidence and null probability
        {
            model: 'jev-1.14.0',
            expected: true,
            probability: null,
            text: { contextConfidence: 0.44 },
        },
        // Exact-hash calibration (model null, provenance exact_hash)
        { model: null, provenance: 'exact_hash', expected: false, probability: 1.0 },
        // Prototype pollution attempt + out-of-range values safely ignored
        { model: '__proto__', expected: true, probability: 1.5, score: { confidence: -0.2 } },
    ];

    const hist = buildCalibrationHistogram(samples, 10);
    assert.equal(hist.total, 7);
    assert.equal(hist.withProbability, 5);
    assert.equal(hist.withConfidence, 4);

    // Probability bins:
    // 0.0 -> bin 0 (expectedNegative=1)
    assert.equal(hist.probabilityBins[0]!.total, 1);
    assert.equal(hist.probabilityBins[0]!.expectedNegative, 1);
    // 0.15 -> bin 1 (expectedNegative=1)
    assert.equal(hist.probabilityBins[1]!.total, 1);
    assert.equal(hist.probabilityBins[1]!.expectedNegative, 1);
    // 0.82 -> bin 8 (expectedPositive=1)
    assert.equal(hist.probabilityBins[8]!.total, 1);
    assert.equal(hist.probabilityBins[8]!.expectedPositive, 1);
    // 1.0 (x2: 1 pos, 1 neg) -> bin 9
    assert.equal(hist.probabilityBins[9]!.total, 2);
    assert.equal(hist.probabilityBins[9]!.expectedPositive, 1);
    assert.equal(hist.probabilityBins[9]!.expectedNegative, 1);

    // Confidence bins:
    // 0.44 -> bin 4 (pos=1)
    assert.equal(hist.confidenceBins[4]!.total, 1);
    assert.equal(hist.confidenceBins[4]!.expectedPositive, 1);
    // 0.62 (min of 0.91 and 0.62) -> bin 6 (neg=1)
    assert.equal(hist.confidenceBins[6]!.total, 1);
    assert.equal(hist.confidenceBins[6]!.expectedNegative, 1);
    // 0.78 -> bin 7 (pos=1)
    assert.equal(hist.confidenceBins[7]!.total, 1);
    assert.equal(hist.confidenceBins[7]!.expectedPositive, 1);
    // 0.95 -> bin 9 (pos=1)
    assert.equal(hist.confidenceBins[9]!.total, 1);
    assert.equal(hist.confidenceBins[9]!.expectedPositive, 1);

    assert.deepEqual(hist.byModel, {
        exact_hash: 1,
        'jev-1.14.0': 2,
        'jev-1.16.0': 3,
        unattributed: 1,
    });
    assert.equal(Object.prototype.hasOwnProperty.call(hist.byModel, '__proto__'), false);

    // Custom 5-bin histogram
    const hist5 = buildCalibrationHistogram(samples, 5);
    assert.equal(hist5.probabilityBins.length, 5);
    assert.equal(hist5.probabilityBins[0]!.label, '[0.0\u20130.2)');
    assert.equal(hist5.probabilityBins[4]!.label, '[0.8\u20131.0]');
    assert.equal(hist5.probabilityBins[0]!.total, 2); // 0.0 and 0.15
    assert.equal(hist5.probabilityBins[4]!.total, 3); // 0.82, 1.0, 1.0
});

test('analysisKindSqlExpr, group=analysisKind, and analysisKind filter maintain exact PG16, MySQL 8.0, and Memory parity', async t => {
    const pgExpr = analysisKindSqlExpr('postgres');
    const mysqlExpr = analysisKindSqlExpr('mysql');
    assert.equal(pgExpr, "COALESCE(NULLIF(data->>'analysisKind', ''), 'reference')");
    assert.equal(
        mysqlExpr,
        "COALESCE(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(data, '$.analysisKind')) COLLATE utf8mb4_bin, ''), 'reference')",
    );
    assert.ok(!pgExpr.includes('?'), 'PG analysisKindSqlExpr must not contain ?');
    assert.ok(!mysqlExpr.includes('?'), 'MySQL analysisKindSqlExpr must not contain ?');

    const now = new Date();
    const day = now.toISOString().slice(0, 10);
    const ts = (sec: number) => `${day}T00:00:${String(sec).padStart(2, '0')}.000Z`;

    const seed = async (analytics: {
        putRate(g: string, r: ReturnType<typeof parseRate>): Promise<void>;
        reserve(a: Attempt, limit: number): Promise<void>;
        dispatch(g: string, id: string): Promise<void>;
        finalize(g: string, id: string, c: { outcome: 'success' | 'failure' | 'uncertain'; error: string | null; inputTokens: number | null; completedAt: string }): Promise<void>;
    }) => {
        await analytics.putRate(G, makeRate({ perMillion: '0.042' }));
        const rows: [Attempt, number][] = [
            // Legacy row with undefined analysisKind -> defaults to 'reference'
            [makeAttempt({ id: '00000000-0000-4000-8000-000000000001', startedAt: ts(1), batchSize: 1 }), 1000],
            // Explicit empty analysisKind -> defaults to 'reference'
            [makeAttempt({ id: '00000000-0000-4000-8000-000000000002', startedAt: ts(2), analysisKind: '' as any, batchSize: 2 }), 2000],
            [makeAttempt({ id: '00000000-0000-4000-8000-000000000003', startedAt: ts(3), analysisKind: 'reference', batchSize: 3 }), 3000],
            [makeAttempt({ id: '00000000-0000-4000-8000-000000000004', startedAt: ts(4), analysisKind: 'content', batchSize: 2 }), 4000],
            [makeAttempt({ id: '00000000-0000-4000-8000-000000000005', startedAt: ts(5), analysisKind: 'text', batchSize: 4 }), 5000],
            [makeAttempt({ id: '00000000-0000-4000-8000-000000000006', startedAt: ts(6), analysisKind: 'score', batchSize: 3 }), 6000],
            [makeAttempt({ id: '00000000-0000-4000-8000-000000000007', startedAt: ts(7), analysisKind: 'choice', batchSize: 2 }), 7000],
            [makeAttempt({ id: '00000000-0000-4000-8000-000000000008', startedAt: ts(8), analysisKind: 'multimodal', batchSize: 5 }), 8000],
            [makeAttempt({ id: '00000000-0000-4000-8000-000000000009', startedAt: ts(9), analysisKind: 'mixed', batchSize: 2 }), 9000],
            // Cross-guild attempt in G2 must never leak into G
            [makeAttempt({ id: '00000000-0000-4000-8000-000000000099', guildId: G2, startedAt: ts(10), analysisKind: 'multimodal', batchSize: 9 }), 99999],
        ];
        for (const [a, tokens] of rows) {
            await analytics.reserve(a, 100);
            await analytics.dispatch(a.guildId, a.id);
            await analytics.finalize(a.guildId, a.id, { outcome: 'success', error: null, inputTokens: tokens, completedAt: ts(20) });
        }
    };

    const mem = await fixture(t);
    const pgSim = makeAnalyticsSqlPool('postgres');
    const mysqlSim = makeAnalyticsSqlPool('mysql');
    const pgStore = new PostgresStore(pgSim.pool as any);
    const mysqlStore = new MySqlStore(mysqlSim.pool as any);

    await Promise.all([seed(mem.store.analytics), seed(pgStore.analytics), seed(mysqlStore.analytics)]);

    const sortBuckets = (bs: Bucket[]) => [...bs].sort((a, b) => a.key.localeCompare(b.key));
    const groupQuery = analyticsQuery(new URLSearchParams({ group: 'analysisKind' }), now);
    const [memRep, pgRep, mysqlRep] = await Promise.all([
        mem.store.analytics.report(G, groupQuery),
        pgStore.analytics.report(G, groupQuery),
        mysqlStore.analytics.report(G, groupQuery),
    ]);

    assert.deepEqual(pgRep.buckets, mysqlRep.buckets);
    assert.deepEqual(pgRep.totals, mysqlRep.totals);
    assert.deepEqual(sortBuckets(memRep.buckets), sortBuckets(pgRep.buckets));
    assert.deepEqual(memRep.totals, pgRep.totals);

    // Verify all 7 kinds appear cleanly, with legacy + empty + explicit collapsed under 'reference'
    const byKey = new Map(pgRep.buckets.map(b => [b.key, b]));
    assert.deepEqual([...byKey.keys()].sort(), ['choice', 'content', 'mixed', 'multimodal', 'reference', 'score', 'text']);
    assert.equal(byKey.get('reference')!.attempts, 3);
    assert.equal(byKey.get('reference')!.batchedAttempts, 2);
    assert.equal(byKey.get('reference')!.totalBatchedItems, 6);
    assert.equal(byKey.get('reference')!.estimatedCallsSaved, 3);
    assert.equal(byKey.get('reference')!.inputTokens, '6000');
    assert.equal(byKey.get('multimodal')!.attempts, 1);
    assert.equal(byKey.get('multimodal')!.estimatedCallsSaved, 4);
    assert.equal(byKey.get('score')!.inputTokens, '6000');
    assert.equal(byKey.get('choice')!.inputTokens, '7000');

    // Filter by analysisKind in both report() and attempts() across all 3 backends
    for (const kind of ['reference', 'score', 'choice', 'multimodal'] as const) {
        const fq = analyticsQuery(new URLSearchParams({ analysisKind: kind }), now);
        const [mr, pr, myr] = await Promise.all([
            mem.store.analytics.report(G, fq),
            pgStore.analytics.report(G, fq),
            mysqlStore.analytics.report(G, fq),
        ]);
        assert.deepEqual(pr.totals, myr.totals);
        assert.deepEqual(mr.totals, pr.totals);
        const expectedAttempts = kind === 'reference' ? 3 : 1;
        assert.equal(pr.totals.attempts, expectedAttempts);

        const [ma, pa, mya] = await Promise.all([
            mem.store.analytics.attempts(G, fq),
            pgStore.analytics.attempts(G, fq),
            mysqlStore.analytics.attempts(G, fq),
        ]);
        assert.equal(ma.items.length, expectedAttempts);
        assert.equal(pa.items.length, expectedAttempts);
        assert.equal(mya.items.length, expectedAttempts);
    }

    // Invalid group rejected on MemoryAnalytics as well as SQL
    await assert.rejects(() => mem.store.analytics.report(G, { ...groupQuery, group: 'bogus' as any }), /invalid_group/);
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
    const login = async (code = 'admin-code', guildId = G) => {
        const start = await request('/api/auth/start', 'POST', {});
        assert.equal(start.status, 200);
        const auth = await request('/api/auth/exchange', 'POST', { code, nonce: start.data.nonce, guildId });
        assert.equal(auth.status, 200);
        return auth.data.sessionToken as string;
    };
    return { ...f, request, login };
}

test('GET /api/g/:guild/analytics/calibrations and analysisKind HTTP routes enforce auth, tenant isolation, strict query validation, and zero raw content', async t => {
    const f = await setupHttp(t);
    const adminToken = await f.login('admin-code');

    // Non-admin user with only images.view (no dashboard.view) can sign in, gets 403 on analytics/calibrations; granting dashboard.view allows 200
    f.discord.members.set(MOD, {
        userId: MOD,
        guildId: G,
        owner: false,
        administrator: false,
        roles: [ROLE],
    });
    const grantId = randomUUID();
    const initialGrant: RoleGrant = {
        ...baseRecord(G, grantId),
        roleId: ROLE,
        capabilities: ['images.view'],
    };
    await f.store.put('grants', initialGrant, 0);
    const modToken = await f.login('moderator-code');
    assert.equal((await f.request(`/api/g/${G}/analytics/calibrations`)).status, 401);
    assert.equal((await f.request(`/api/g/${G}/analytics/calibrations`, 'GET', undefined, modToken)).status, 403);

    await f.store.put(
        'grants',
        { ...initialGrant, revision: 2, capabilities: ['images.view', 'dashboard.view'] },
        1,
    );

    const ruleA = randomUUID();
    const ruleB = randomUUID();
    const secretMarker = 'SENSITIVE-RAW-MESSAGE-CONTENT-MUST-NOT-LEAK';
    await f.store.put(
        'calibrations',
        makeCalibration({
            ruleId: ruleA,
            model: 'jev-1.16.0',
            expected: true,
            probability: 0.91,
            score: { confidence: 0.87 } as any,
            sampleSha256: 'b'.repeat(64),
        }),
        0,
    );
    await f.store.put(
        'calibrations',
        makeCalibration({
            ruleId: ruleB,
            model: 'jev-1.14.0',
            expected: false,
            probability: 0.14,
            choice: { confidence: 0.72 } as any,
            sampleSha256: 'c'.repeat(64),
        }),
        0,
    );
    // Cross-guild calibration in G2 must never leak into G
    await f.store.put(
        'calibrations',
        makeCalibration({
            guildId: G2,
            ruleId: ruleA,
            model: 'jev-1.16.0',
            expected: true,
            probability: 0.55,
            actor: secretMarker,
        }),
        0,
    );

    // Delegated viewer with dashboard.view succeeds
    const allRes = await f.request(`/api/g/${G}/analytics/calibrations`, 'GET', undefined, modToken);
    assert.equal(allRes.status, 200);
    assert.equal(allRes.data.total, 2);
    assert.equal(allRes.data.withProbability, 2);
    assert.equal(allRes.data.withConfidence, 2);
    assert.deepEqual(allRes.data.byModel, { 'jev-1.14.0': 1, 'jev-1.16.0': 1 });
    assert.ok(!allRes.raw.includes(secretMarker));
    assert.ok(!allRes.raw.includes('b'.repeat(64)), 'Response must not expose sampleSha256');
    assert.ok(!allRes.raw.includes(API_KEY), 'Response must not expose API key');
    assert.ok(!allRes.raw.includes(ADMIN), 'Response must not expose actor ID');

    // Filter by ?model=
    const modelRes = await f.request(`/api/g/${G}/analytics/calibrations?model=jev-1.16.0`, 'GET', undefined, adminToken);
    assert.equal(modelRes.status, 200);
    assert.equal(modelRes.data.total, 1);
    assert.equal(modelRes.data.probabilityBins[9]!.expectedPositive, 1);
    assert.equal(modelRes.data.confidenceBins[8]!.expectedPositive, 1);

    // Filter by ?ruleId= (case-insensitive UUID) and ?bins=5
    const ruleRes = await f.request(
        `/api/g/${G}/analytics/calibrations?ruleId=${ruleB.toUpperCase()}&bins=5`,
        'GET',
        undefined,
        adminToken,
    );
    assert.equal(ruleRes.status, 200);
    assert.equal(ruleRes.data.total, 1);
    assert.equal(ruleRes.data.probabilityBins.length, 5);
    assert.equal(ruleRes.data.probabilityBins[0]!.expectedNegative, 1);

    // Cross-guild access denied
    assert.equal((await f.request(`/api/g/${G2}/analytics/calibrations`, 'GET', undefined, adminToken)).status, 403);

    // Strict query parameter validation
    for (const badQuery of [
        '?unknown=1',
        '?model=jev-1.16.0&model=jev-1.14.0',
        '?model=bad%20model',
        '?ruleId=not-a-uuid',
        '?bins=0',
        '?bins=21',
        '?bins=abc',
    ]) {
        const res = await f.request(`/api/g/${G}/analytics/calibrations${badQuery}`, 'GET', undefined, adminToken);
        assert.equal(res.status, 400, `Expected 400 for ${badQuery}, got ${res.status}`);
    }

    // End-to-end breakdown?group=analysisKind & attempts?analysisKind=score
    const day = new Date().toISOString().slice(0, 10);
    const aScore = makeAttempt({
        startedAt: `${day}T00:01:00.000Z`,
        analysisKind: 'score',
        batchSize: 3,
        questionCount: 3,
    });
    const aChoice = makeAttempt({
        startedAt: `${day}T00:02:00.000Z`,
        analysisKind: 'choice',
        batchSize: 2,
        questionCount: 2,
    });
    for (const a of [aScore, aChoice]) {
        await f.store.analytics.reserve(a, 50);
        await f.store.analytics.dispatch(G, a.id);
        await f.store.analytics.finalize(G, a.id, {
            outcome: 'success',
            error: null,
            inputTokens: 1000,
            completedAt: `${day}T00:03:00.000Z`,
        });
    }
    const breakdownRes = await f.request(`/api/g/${G}/analytics/breakdown?group=analysisKind`, 'GET', undefined, adminToken);
    assert.equal(breakdownRes.status, 200);
    assert.deepEqual(breakdownRes.data.buckets.map((b: Bucket) => b.key).sort(), ['choice', 'score']);

    const filteredAttempts = await f.request(`/api/g/${G}/analytics/attempts?analysisKind=score`, 'GET', undefined, adminToken);
    assert.equal(filteredAttempts.status, 200);
    assert.equal(filteredAttempts.data.items.length, 1);
    assert.equal(filteredAttempts.data.items[0].analysisKind, 'score');
});

// ---------------------------------------------------------------------------
// Minimal self-contained DOM harness for activity/src/pages/costs.ts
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

async function flushMicrotasks(turns = 10) {
    for (let i = 0; i < turns; i++) {
        await Promise.resolve();
    }
}

test('costsPage UI: analysisKind Group by, Jev 1.16 pricing templates (US 1.1x highlight + manual save), and sequence-guarded calibration histogram', async t => {
    assert.ok(COST_BREAKDOWN_GROUPS.some(([k, label]) => k === 'analysisKind' && label === 'Primitive / workflow'));

    const kindBuckets: Bucket[] = [
        {
            key: 'score',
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
            inputTokens: '4000',
            costMicros: '185',
            batchedAttempts: 2,
            totalBatchedItems: 6,
            estimatedCallsSaved: 4,
            averageBatchSize: 3,
        },
        {
            key: 'multimodal',
            currency: 'USD',
            attempts: 1,
            successes: 1,
            failures: 0,
            pending: 0,
            uncertain: 0,
            dispatched: 1,
            unknownUsage: 0,
            priced: 1,
            covered: 1,
            inputTokens: '3000',
            costMicros: '139',
            batchedAttempts: 1,
            totalBatchedItems: 4,
            estimatedCallsSaved: 3,
            averageBatchSize: 4,
        },
    ];
    const kindReport: AnalyticsReport = {
        partial: false,
        buckets: kindBuckets,
        totals: summarizeBuckets(kindBuckets),
        trackingStart: '2026-01-01T00:00:00.000Z',
        legacy: { calls: '0', inputTokens: '0' },
        start: '2026-12-10',
        end: '2026-12-17',
    };
    const modelReport: AnalyticsReport = {
        ...kindReport,
        buckets: [{ ...kindBuckets[0]!, key: 'jev-1.16.0' }],
        totals: summarizeBuckets([{ ...kindBuckets[0]!, key: 'jev-1.16.0' }]),
    };

    const fullHistogram: CalibrationHistogram = buildCalibrationHistogram([
        { model: 'jev-1.16.0', expected: true, probability: 0.92, score: { confidence: 0.88 } },
        { model: 'jev-1.14.0', expected: false, probability: 0.18, choice: { confidence: 0.64 } },
    ]);
    const filteredHistogram116: CalibrationHistogram = buildCalibrationHistogram([
        { model: 'jev-1.16.0', expected: true, probability: 0.92, score: { confidence: 0.88 } },
    ]);
    const staleHistogram114: CalibrationHistogram = buildCalibrationHistogram([
        { model: 'jev-1.14.0', expected: false, probability: 0.05, text: { contextConfidence: 0.12 } },
        { model: 'jev-1.14.0', expected: false, probability: 0.06, text: { contextConfidence: 0.13 } },
        { model: 'jev-1.14.0', expected: false, probability: 0.07, text: { contextConfidence: 0.14 } },
    ]);

    const seenUrls: string[] = [];
    const putPricingPayloads: unknown[] = [];
    let resolveSlowCal114: ((res: Response) => void) | null = null;

    const env = setupUiEnv(t, (url, init) => {
        seenUrls.push(url);
        const method = init?.method ?? 'GET';
        if (url.includes('/analytics/breakdown') && url.includes('group=model')) {
            return Response.json(modelReport);
        }
        if (url.includes('/analytics/summary') || url.includes('/analytics/daily') || url.includes('/analytics/breakdown')) {
            return Response.json(kindReport);
        }
        if (url.includes('/analytics/calibrations?model=jev-1.14.0')) {
            return new Promise<Response>(resolvePromise => {
                resolveSlowCal114 = resolvePromise;
            });
        }
        if (url.includes('/analytics/calibrations?model=jev-1.16.0')) {
            return Response.json(filteredHistogram116);
        }
        if (url.includes('/analytics/calibrations')) {
            return Response.json(fullHistogram);
        }
        if (url.includes('/analytics/attempts')) {
            return Response.json({ items: [], next: null });
        }
        if (url.endsWith('/analytics/pricing') && method === 'GET') {
            return Response.json([]);
        }
        if (url.endsWith('/analytics/pricing') && method === 'PUT') {
            putPricingPayloads.push(JSON.parse(String(init?.body)));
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
    state.settings = {
        value: { ...DEFAULT_SETTINGS, jevRegion: 'us', jevGateway: 'typesafe' },
        revision: 1,
    };

    // Pure component tests: calibrationHistogramView + pricingTemplateBar (global vs US)
    const emptyHistEl = calibrationHistogramView(buildCalibrationHistogram([])) as unknown as MiniElement;
    assert.ok(emptyHistEl.textContent.includes('No calibration samples recorded yet'));
    const fullHistEl = calibrationHistogramView(fullHistogram) as unknown as MiniElement;
    assert.ok(fullHistEl.textContent.includes('2 labeled calibration samples'));
    assert.ok(fullHistEl.querySelectorAll('meter').length >= 20, 'Probability and confidence bins must use <meter>');
    assert.equal(fullHistEl.querySelectorAll('table').length, 1);

    const globalTemplates = pricingTemplateBar({ region: 'global', gateway: 'typesafe', onSelect: () => {} }) as unknown as MiniElement;
    assert.ok(!globalTemplates.textContent.includes(`US ${JEV_US_COST_MULTIPLIER}x active`));
    assert.equal(globalTemplates.querySelectorAll('button').filter(b => b.dataset.recommended === 'true').length, 2);

    // Full costsPage render under US region
    await costsPage(env.root as unknown as HTMLElement);
    const forms = env.root.querySelectorAll('form');
    assert.equal(forms.length, 2, 'Range and pricing forms must remain exactly 2 <form> elements');

    // Initial breakdown requested analysisKind and rendered primitive labels
    assert.ok(seenUrls.some(u => u.includes('/analytics/breakdown?') && u.includes('group=analysisKind')));
    assert.ok(env.root.textContent.includes('Score rubric (score)'));
    assert.ok(env.root.textContent.includes('Multimodal whole-message (multimodal)'));

    // Switching Group by selector to 'model' triggers group=model breakdown
    const rangeSelects = forms[0]!.querySelectorAll('select');
    assert.equal(rangeSelects.length, 2);
    const groupSelect = rangeSelects[1]!;
    assert.equal(groupSelect.value, 'analysisKind');
    groupSelect.value = 'model';
    groupSelect.dispatchEvent({ type: 'change' });
    await flushMicrotasks();
    assert.ok(seenUrls.some(u => u.includes('/analytics/breakdown?') && u.includes('group=model')));
    assert.ok(env.root.textContent.includes('Breakdown by Model'));

    // Pricing templates: US 1.1x templates are highlighted, clicking pre-fills form WITHOUT calling PUT
    const templateButtons = env.root.querySelectorAll('button').filter(b => Boolean(b.dataset.templateId));
    assert.equal(templateButtons.length, 4);
    const usButtons = templateButtons.filter(b => b.dataset.region === 'us');
    assert.equal(usButtons.length, 2);
    assert.ok(usButtons.every(b => b.dataset.recommended === 'true' && b.className.includes('primary')));

    const usPromoBtn = templateButtons.find(b => b.dataset.templateId === 'jev-1.16.0-us-promo')!;
    usPromoBtn.click();
    await flushMicrotasks();
    const pricingInputs = forms[1]!.querySelectorAll('input');
    assert.equal(pricingInputs[0]!.value, 'jev-1.16.0');
    assert.equal(pricingInputs[1]!.value, 'USD');
    assert.equal(pricingInputs[2]!.value, '0.0231');
    assert.ok(pricingInputs[4]!.value.includes('$0/M output tokens'));
    assert.ok(pricingInputs[4]!.value.includes('2026-12-31'));
    assert.equal(putPricingPayloads.length, 0, 'Clicking a pricing template must NEVER auto-save without operator confirmation');

    // Calibration histogram model filter sequence guard: slow jev-1.14.0 must not overwrite newer jev-1.16.0
    const allSelects = env.root.querySelectorAll('select');
    const calModelSelect = allSelects[2]!;
    calModelSelect.value = 'jev-1.14.0';
    calModelSelect.dispatchEvent({ type: 'change' });
    await flushMicrotasks(3);
    const triggerSlowCal114 = () => resolveSlowCal114;
    assert.ok(triggerSlowCal114() !== null, 'Slow calibration request should be in-flight');

    // Trigger newer request before slow one resolves (select element was replaced with loading status, so re-trigger via Apply range with filter or directly verify stale guard)
    calModelSelect.value = 'jev-1.16.0';
    calModelSelect.dispatchEvent({ type: 'change' });
    await flushMicrotasks();
    assert.ok(env.root.textContent.includes('1 labeled calibration sample'));

    // Resolve slow jev-1.14.0 AFTER jev-1.16.0 finished -> must be discarded!
    triggerSlowCal114()!(Response.json(staleHistogram114));
    await flushMicrotasks();
    assert.ok(!env.root.textContent.includes('3 labeled calibration samples'), 'Stale calibration response must not overwrite newer view');
    assert.ok(env.root.textContent.includes('1 labeled calibration sample'));

    // Static check: zero innerHTML sinks in activity/src/pages/costs.ts
    const costsSrc = await readFile(resolve(process.cwd(), 'activity/src/pages/costs.ts'), 'utf8');
    assert.ok(!/\b(innerHTML|outerHTML|insertAdjacentHTML)\b/.test(costsSrc));
});
