import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { resetAppState, state } from '../activity/src/state.js';
import { settingsPage } from '../activity/src/pages/settings.js';
import { setButtonErrorHandler } from '../activity/src/dom.js';
import { fail } from '../activity/src/api.js';
import { PURPOSES, analyticsQuery, type Attempt } from '../shared/analytics.js';
import { CONTENT_MODELS, CONTENT_PRESETS } from '../shared/content.js';
import {
    AppError,
    CAPABILITIES,
    DEFAULT_SETTINGS,
    parseSettings,
    storedSettings,
    type Authority,
    type Settings,
} from '../shared/domain.js';
import {
    DEFAULT_JEV_MODEL,
    JEV_ENDPOINTS,
    JEV_GATEWAYS,
    JEV_MODELS,
    JEV_MODEL_IDS,
    JEV_REGIONS,
    getJevModel,
    isKnownJevModel,
    jevCostMultiplier,
    jevModelCatalog,
    jevModelSupportsPrimitive,
    openRouterModelId,
    resolveJevEndpoint,
} from '../shared/jev-models.js';
import { TEXT_MODELS } from '../shared/text.js';
import { TEXT_STARTERS } from '../shared/text-starters.js';
import { loadConfig, type Config } from '../server/config.js';
import { makeContentRequest } from '../server/content.js';
import { createHttp, drainHttp } from '../server/http.js';
import { MySqlStore } from '../server/mysql.js';
import { fingerprint } from '../server/policy.js';
import { PostgresStore, type QueryResult, type SqlClient, type SqlPool } from '../server/postgres.js';
import { makeTextRequest } from '../server/text.js';
import { purposeSqlExpr, sqlPurposeColumn } from '../server/usage-sql.js';
import { ADMIN, CHANNEL, G, G2, MOD, ROLE, fixture, rule } from './helpers.js';

const ORIGIN = 'http://localhost:3000';

const throwsCode = (fn: () => unknown, code: string) =>
    assert.throws(fn, (e: unknown) => e instanceof AppError && e.code === code);

const baseEnv: NodeJS.ProcessEnv = {
    PUBLIC_ORIGIN: 'https://typecheck.example',
    DISCORD_CLIENT_ID: G,
    DISCORD_CLIENT_SECRET: 'test-client-secret',
    DISCORD_BOT_TOKEN: 'test-bot-token',
    DATABASE_URL: 'postgres://user:pass@127.0.0.1:5432/typecheck',
    CREDENTIAL_MASTER_KEY: randomBytes(32).toString('base64'),
};

test('shared/jev-models.ts catalogs pinned Jev models, LTS metadata, context limits, pricing, and routing helpers', () => {
    assert.equal(DEFAULT_JEV_MODEL, 'jev-1.16.0');
    assert.deepEqual([...JEV_MODEL_IDS], ['jev-1.13.0', 'jev-1.14.0', 'jev-1.16.0']);
    assert.deepEqual([...JEV_REGIONS], ['global', 'us']);
    assert.deepEqual([...JEV_GATEWAYS], ['typesafe', 'openrouter']);
    assert.equal(JEV_ENDPOINTS.global, 'https://api.typesafe.ai/v1/systemone');
    assert.equal(JEV_ENDPOINTS.us, 'https://api.us.typesafe.ai/v1/systemone');
    assert.equal(JEV_ENDPOINTS.openrouter, 'https://openrouter.ai/api/v1/decisions');

    const m16 = JEV_MODELS['jev-1.16.0'];
    assert.equal(m16.lts, true);
    assert.equal(m16.ltsUntil, '2028-12-16');
    assert.deepEqual([...m16.primitives], ['noul', 'choice', 'score', 'box']);
    assert.equal(m16.supportsImages, true);
    assert.equal(m16.supportsBox, true);
    assert.equal(m16.supportsLongContext, true);
    assert.equal(m16.defaultContextTokens, 131072);
    assert.equal(m16.longContextTokens, 262144);
    assert.equal(m16.maxContextTokens, 262144);
    assert.equal(m16.baselineInputPerMillion, '0.042');
    assert.equal(m16.promoInputPerMillion, '0.021');
    assert.equal(m16.promoEnd, '2026-12-31');
    assert.equal(m16.openRouterId, 'typesafe/jev-1.16');
    assert.equal(m16.requiredHeaders.dangerZoneImages, 'TypeSafe-Danger-Zone-Images');
    assert.equal(m16.requiredHeaders.dangerZoneLongContext, 'TypeSafe-Danger-Zone-Long-Context');

    const m14 = JEV_MODELS['jev-1.14.0'];
    assert.equal(m14.lts, false);
    assert.equal(m14.ltsUntil, null);
    assert.equal(m14.supportsBox, true);
    assert.equal(m14.defaultContextTokens, 32768);
    assert.equal(m14.longContextTokens, null);

    const m13 = JEV_MODELS['jev-1.13.0'];
    assert.equal(m13.lts, false);
    assert.equal(m13.supportsBox, false);
    assert.deepEqual([...m13.primitives], ['noul', 'choice', 'score']);
    assert.equal(m13.defaultContextTokens, 32768);
    assert.equal(jevModelSupportsPrimitive('jev-1.13.0', 'box'), false);
    assert.equal(jevModelSupportsPrimitive('jev-1.14.0', 'box'), true);
    assert.equal(jevModelSupportsPrimitive('jev-1.16.0', 'box'), true);

    for (const known of JEV_MODEL_IDS) {
        assert.equal(isKnownJevModel(known), true);
        assert.equal(getJevModel(known)?.id, known);
    }
    for (const unknown of ['jev-latest', 'jev-preview', 'jev-1.15.0', 'jev-9.0.0', '__proto__', 'constructor', 'toString', '', null, undefined, 116]) {
        assert.equal(isKnownJevModel(unknown), false);
        assert.equal(getJevModel(unknown), null);
    }

    assert.equal(openRouterModelId('jev-1.16.0'), 'typesafe/jev-1.16');
    assert.equal(openRouterModelId('jev-1.14.0'), null);
    assert.equal(openRouterModelId('jev-1.13.0'), null);
    assert.equal(openRouterModelId('jev-latest'), null);

    assert.equal(resolveJevEndpoint('global', 'typesafe'), JEV_ENDPOINTS.global);
    assert.equal(resolveJevEndpoint('us', 'typesafe'), JEV_ENDPOINTS.us);
    assert.equal(resolveJevEndpoint('global', 'openrouter'), JEV_ENDPOINTS.openrouter);
    assert.throws(() => resolveJevEndpoint('us', 'openrouter'), /openrouter_us_region_unsupported/);
    assert.throws(() => resolveJevEndpoint('https://evil.invalid' as any, 'typesafe'), /invalid_jev_region/);
    assert.throws(() => resolveJevEndpoint('global', 'https://evil.invalid' as any), /invalid_jev_gateway/);

    assert.equal(jevCostMultiplier('global', 'typesafe'), 1.0);
    assert.equal(jevCostMultiplier('us', 'typesafe'), 1.1);
    assert.equal(jevCostMultiplier('global', 'openrouter'), 1.0);

    const catalog = jevModelCatalog();
    assert.equal(catalog.defaultModel, 'jev-1.16.0');
    assert.equal(catalog.models.length, 3);
    assert.equal(catalog.regions.length, 2);
    assert.equal(catalog.gateways.length, 2);
});

test('CONTENT_MODELS and TEXT_MODELS derive from shared/jev-models.ts and accept jev-1.16.0', () => {
    assert.deepEqual(CONTENT_MODELS, ['jev-1.13.0', 'jev-1.14.0', 'jev-1.16.0']);
    assert.deepEqual(TEXT_MODELS, ['jev-1.13.0', 'jev-1.14.0', 'jev-1.16.0']);

    const contentReq = makeContentRequest(Buffer.from('test'), 'jev-1.16.0', CONTENT_PRESETS[0]!.definition, undefined);
    assert.equal(contentReq.request.model, 'jev-1.16.0');
    assert.throws(() => makeContentRequest(Buffer.from('test'), 'jev-preview', CONTENT_PRESETS[0]!.definition, undefined), /unsupported_content_model/);

    const textReq = makeTextRequest('Sample message text', 'jev-1.16.0', TEXT_STARTERS[0]!.definition);
    assert.equal(textReq.request.model, 'jev-1.16.0');
    assert.throws(() => makeTextRequest('Sample message text', 'jev-preview', TEXT_STARTERS[0]!.definition), /unsupported_text_model/);
});

test('DEFAULT_SETTINGS defaults to jev-1.16.0 while storedSettings and parseSettings never silently upgrade existing guilds', () => {
    assert.equal(DEFAULT_SETTINGS.model, 'jev-1.16.0');
    assert.equal(DEFAULT_SETTINGS.jevRegion, 'global');
    assert.equal(DEFAULT_SETTINGS.jevGateway, 'typesafe');
    assert.equal(DEFAULT_SETTINGS.jevZstd, true);
    assert.equal(DEFAULT_SETTINGS.enforcement, false);
    assert.deepEqual(DEFAULT_SETTINGS.channels, []);

    // Existing guilds persisted with jev-1.13.0 or jev-1.14.0 keep their pinned model.
    for (const savedModel of ['jev-1.13.0', 'jev-1.14.0'] as const) {
        const loaded = storedSettings({ model: savedModel, monitoring: true });
        assert.equal(loaded.model, savedModel);
        assert.equal(loaded.jevRegion, 'global');
        assert.equal(loaded.jevGateway, 'typesafe');
        assert.equal(loaded.jevZstd, true);

        const updated = parseSettings({ monitoring: false, dailyCallLimit: 250 }, loaded);
        assert.equal(updated.model, savedModel);
        assert.equal(updated.monitoring, false);
        assert.equal(updated.dailyCallLimit, 250);
    }

    // Strict allowlist validation and SSRF rejection.
    throwsCode(() => parseSettings({ model: 'jev-latest' }), 'pin_versioned_jev_model');
    throwsCode(() => parseSettings({ model: 'jev-preview' }), 'pin_versioned_jev_model');
    throwsCode(() => parseSettings({ model: 'jev-1.15.0' }), 'unsupported_jev_model');
    throwsCode(() => parseSettings({ model: 'jev-99.0.0' }), 'unsupported_jev_model');
    throwsCode(() => parseSettings({ jevRegion: 'https://evil.invalid' }), 'invalid_jev_region');
    throwsCode(() => parseSettings({ jevRegion: 'eu' }), 'invalid_jev_region');
    throwsCode(() => parseSettings({ jevGateway: 'https://evil.invalid' }), 'invalid_jev_gateway');
    throwsCode(() => parseSettings({ jevGateway: 'custom' }), 'invalid_jev_gateway');
    throwsCode(() => parseSettings({ providerEndpoint: 'https://evil.invalid' }), 'unknown_field');
    throwsCode(() => parseSettings({ jevZstd: 'true' }), 'invalid_boolean');

    // Cross-field routing combinations.
    const usDirect = parseSettings({ model: 'jev-1.16.0', jevRegion: 'us', jevGateway: 'typesafe', jevZstd: false });
    assert.equal(usDirect.jevRegion, 'us');
    assert.equal(usDirect.jevGateway, 'typesafe');
    assert.equal(usDirect.jevZstd, false);

    const openRouter = parseSettings({ model: 'jev-1.16.0', jevRegion: 'global', jevGateway: 'openrouter' });
    assert.equal(openRouter.jevGateway, 'openrouter');
    assert.equal(openRouter.jevRegion, 'global');

    throwsCode(() => parseSettings({ model: 'jev-1.16.0', jevRegion: 'us', jevGateway: 'openrouter' }), 'openrouter_us_region_unsupported');
    throwsCode(() => parseSettings({ model: 'jev-1.14.0', jevRegion: 'global', jevGateway: 'openrouter' }), 'openrouter_model_unsupported');
    throwsCode(() => parseSettings({ model: 'jev-1.13.0', jevRegion: 'global', jevGateway: 'openrouter' }), 'openrouter_model_unsupported');
});

test('changing pinned model invalidates rule approval fingerprints across reference, content, and text rules', async t => {
    const f = await fixture(t);
    const s14: Settings = { ...DEFAULT_SETTINGS, model: 'jev-1.14.0' };
    const s16: Settings = { ...DEFAULT_SETTINGS, model: 'jev-1.16.0' };
    const s13: Settings = { ...DEFAULT_SETTINGS, model: 'jev-1.13.0' };

    const refRule = rule(f.ref);
    assert.notEqual(fingerprint(refRule, [f.ref], s14), fingerprint(refRule, [f.ref], s16));
    assert.notEqual(fingerprint(refRule, [f.ref], s16), fingerprint(refRule, [f.ref], s13));

    const contentRule = rule(f.ref, { type: 'content', referenceId: null, content: CONTENT_PRESETS[0]!.definition });
    assert.notEqual(fingerprint(contentRule, [], s14), fingerprint(contentRule, [], s16));

    const textRule = rule(f.ref, { type: 'text', referenceId: null, text: TEXT_STARTERS[0]!.definition });
    assert.notEqual(fingerprint(textRule, [], s14), fingerprint(textRule, [], s16));
});

test('loadConfig defaults to jev-1.16.0 and strictly validates optional JEV_REGION, JEV_GATEWAY, and JEV_ZSTD', () => {
    const defaults = loadConfig(baseEnv);
    assert.equal(defaults.model, 'jev-1.16.0');
    assert.equal(defaults.jevRegion, 'global');
    assert.equal(defaults.jevGateway, 'typesafe');
    assert.equal(defaults.jevZstd, true);

    const usCfg = loadConfig({ ...baseEnv, JEV_MODEL: 'jev-1.14.0', JEV_REGION: 'us', JEV_GATEWAY: 'typesafe', JEV_ZSTD: '0' });
    assert.equal(usCfg.model, 'jev-1.14.0');
    assert.equal(usCfg.jevRegion, 'us');
    assert.equal(usCfg.jevGateway, 'typesafe');
    assert.equal(usCfg.jevZstd, false);

    const orCfg = loadConfig({ ...baseEnv, JEV_MODEL: 'jev-1.16.0', JEV_REGION: 'global', JEV_GATEWAY: 'openrouter', JEV_ZSTD: 'false' });
    assert.equal(orCfg.jevGateway, 'openrouter');
    assert.equal(orCfg.jevZstd, false);

    throwsCode(() => loadConfig({ ...baseEnv, JEV_MODEL: 'jev-latest' }), 'pin_versioned_jev_model');
    throwsCode(() => loadConfig({ ...baseEnv, JEV_MODEL: 'jev-1.15.0' }), 'unsupported_jev_model');
    throwsCode(() => loadConfig({ ...baseEnv, JEV_REGION: 'eu' }), 'invalid_JEV_REGION');
    throwsCode(() => loadConfig({ ...baseEnv, JEV_GATEWAY: 'proxy' }), 'invalid_JEV_GATEWAY');
    throwsCode(() => loadConfig({ ...baseEnv, JEV_ZSTD: 'yes' }), 'invalid_JEV_ZSTD');
    throwsCode(() => loadConfig({ ...baseEnv, JEV_GATEWAY: 'openrouter', JEV_REGION: 'us' }), 'openrouter_us_region_unsupported');
    throwsCode(() => loadConfig({ ...baseEnv, JEV_GATEWAY: 'openrouter', JEV_MODEL: 'jev-1.14.0' }), 'openrouter_model_unsupported');
});

function makeUsagePool(kind: 'postgres' | 'mysql') {
    const ALLOWED_SQL_PURPOSES = new Set(['moderation', 'rule_test', 'credential_validation']);
    const attempts = new Map<string, { sqlPurpose: string; data: Attempt; outcome: string; inputTokens: number | null; costMicros: string | null; currency: string | null; startedAt: string; day: string; model: string; verification: number }>();
    const queries: { sql: string; values: unknown[] }[] = [];

    const run = async (sql: string, values: unknown[] = []): Promise<QueryResult> => {
        queries.push({ sql, values });
        if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK' || sql.includes('pg_advisory_xact_lock') || sql.includes('GET_LOCK') || sql.includes('RELEASE_LOCK')) {
            return { rows: [{ locked: 1 }], rowCount: 1 };
        }
        if (sql.includes('INSERT INTO usage_daily')) {
            return { rows: [{ calls: 1 }], rowCount: 1 };
        }
        if (sql.includes('SELECT id FROM usage_attempts')) {
            const key = `${values[0]}:${values[1]}`;
            return { rows: attempts.has(key) ? [{ id: values[1] }] : [], rowCount: attempts.has(key) ? 1 : 0 };
        }
        if (sql.includes('SELECT data FROM usage_rates')) {
            return { rows: [], rowCount: 0 };
        }
        if (sql.startsWith('INSERT INTO usage_attempts')) {
            const [guildId, id, startedAt, day, model, sqlPurpose, verification, outcome, inputTokens, currency, costMicros, rawData] = values;
            // Enforce the exact immutable 002_usage CHECK constraint on both PG and MySQL!
            assert.ok(ALLOWED_SQL_PURPOSES.has(String(sqlPurpose)), `CHECK constraint violated on ${kind} for SQL purpose '${String(sqlPurpose)}'`);
            attempts.set(`${guildId}:${id}`, {
                sqlPurpose: String(sqlPurpose),
                data: JSON.parse(String(rawData)) as Attempt,
                outcome: String(outcome),
                inputTokens: inputTokens as number | null,
                costMicros: costMicros as string | null,
                currency: currency as string | null,
                startedAt: String(startedAt),
                day: String(day),
                model: String(model),
                verification: Number(verification),
            });
            return { rows: [], rowCount: 1 };
        }
        if (sql.startsWith('SELECT data FROM usage_attempts WHERE guild_id=') && !sql.includes('started_at>=')) {
            const row = attempts.get(`${values[0]}:${values[1]}`);
            return { rows: row ? [{ data: structuredClone(row.data) }] : [], rowCount: row ? 1 : 0 };
        }
        if (sql.startsWith("UPDATE usage_attempts SET outcome='dispatching'")) {
            const [rawData, guildId, id] = values;
            const row = attempts.get(`${guildId}:${id}`)!;
            row.outcome = 'dispatching';
            row.data = JSON.parse(String(rawData)) as Attempt;
            return { rows: [], rowCount: 1 };
        }
        if (sql.startsWith('UPDATE usage_attempts SET outcome=?') || sql.startsWith('UPDATE usage_attempts SET outcome=$1')) {
            const [outcome, inputTokens, costMicros, rawData, guildId, id] = values;
            const row = attempts.get(`${guildId}:${id}`)!;
            row.outcome = String(outcome);
            row.inputTokens = inputTokens as number | null;
            row.costMicros = costMicros as string | null;
            row.data = JSON.parse(String(rawData)) as Attempt;
            return { rows: [], rowCount: 1 };
        }
        if (sql.startsWith('UPDATE usage_daily')) {
            return { rows: [], rowCount: 1 };
        }
        if (sql.includes('usage_legacy')) {
            return { rows: [{ calls: '0', tokens: '0' }], rowCount: 1 };
        }
        if (sql.includes('usage_tracking')) {
            return { rows: [{ started_at: '2026-01-01T00:00:00.000Z' }], rowCount: 1 };
        }
        const effectivePurpose = (r: { sqlPurpose: string; data: Attempt }) => r.data.purpose ?? r.sqlPurpose;
        if (sql.startsWith('SELECT data FROM usage_attempts WHERE guild_id=')) {
            const guildId = String(values[0]);
            const expectedExpr = purposeSqlExpr(kind);
            let rows = [...attempts.values()].filter(r => r.data.guildId === guildId);
            if (sql.includes(`${expectedExpr}=`)) {
                const purposeVal = String(values[3]);
                rows = rows.filter(r => effectivePurpose(r) === purposeVal);
            }
            return { rows: rows.map(r => ({ data: structuredClone(r.data) })), rowCount: rows.length };
        }
        if (sql.includes('AS bucket_key') && sql.includes('FROM usage_attempts')) {
            const guildId = String(values[0]);
            const expectedExpr = purposeSqlExpr(kind);
            let rows = [...attempts.values()].filter(r => r.data.guildId === guildId);
            if (sql.includes(`${expectedExpr}=`)) {
                const purposeVal = String(values[3]);
                rows = rows.filter(r => effectivePurpose(r) === purposeVal);
            }
            const grouped = new Map<string, number>();
            for (const r of rows) {
                const k = sql.includes(`SELECT ${expectedExpr} AS bucket_key`) ? effectivePurpose(r) : 'all';
                grouped.set(k, (grouped.get(k) ?? 0) + 1);
            }
            const out = [...grouped.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([bucket_key, count]) => ({
                bucket_key,
                currency: null,
                attempts: count,
                successes: count,
                failures: 0,
                pending: 0,
                uncertain: 0,
                dispatched: count,
                unknown_usage: 0,
                priced: 0,
                covered: 0,
                input_tokens: '100',
                cost_micros: '0',
            }));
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
    return { pool, attempts, queries };
}

test('model_migration_test analytics has exact PG16, MySQL 8.0, and MemoryAnalytics parity without violating 002_usage CHECK', async t => {
    assert.ok(PURPOSES.includes('model_migration_test'));
    assert.equal(sqlPurposeColumn('model_migration_test'), 'rule_test');
    assert.equal(sqlPurposeColumn('rule_test'), 'rule_test');
    assert.equal(sqlPurposeColumn('moderation'), 'moderation');
    assert.equal(sqlPurposeColumn('credential_validation'), 'credential_validation');

    const now = new Date();
    const qAll = analyticsQuery(new URLSearchParams('group=purpose'), now);
    const qMigration = analyticsQuery(new URLSearchParams('group=purpose&purpose=model_migration_test'), now);
    const qRuleTest = analyticsQuery(new URLSearchParams('group=purpose&purpose=rule_test'), now);
    assert.equal(qMigration.purpose, 'model_migration_test');

    const makeAttempt = (purpose: Attempt['purpose']): Attempt => ({
        id: randomUUID(),
        correlationId: randomUUID(),
        guildId: G,
        model: 'jev-1.16.0',
        purpose,
        mode: 'exact',
        verification: false,
        retry: 0,
        startedAt: now.toISOString(),
        completedAt: null,
        outcome: 'reserved',
        error: null,
        inputTokens: null,
        rate: null,
        costMicros: null,
        endpoint: JEV_ENDPOINTS.global,
        jevRegion: 'global',
        jevGateway: 'typesafe',
    });

    // 1. MemoryAnalytics parity
    const mem = await fixture(t);
    const memMig = makeAttempt('model_migration_test');
    const memRule = makeAttempt('rule_test');
    for (const a of [memMig, memRule]) {
        await mem.store.analytics.reserve(a, 100);
        await mem.store.analytics.dispatch(G, a.id);
        await mem.store.analytics.finalize(G, a.id, { outcome: 'success', error: null, inputTokens: 100, completedAt: now.toISOString() });
    }
    const memByPurpose = (await mem.store.analytics.report(G, qAll)).buckets.map(b => [b.key, b.attempts]).sort();
    assert.deepEqual(memByPurpose, [['model_migration_test', 1], ['rule_test', 1]]);
    assert.deepEqual((await mem.store.analytics.attempts(G, qMigration)).items.map(a => a.purpose), ['model_migration_test']);
    assert.deepEqual((await mem.store.analytics.attempts(G, qRuleTest)).items.map(a => a.purpose), ['rule_test']);

    // 2. Postgres & MySQL SqlAnalytics parity
    for (const kind of ['postgres', 'mysql'] as const) {
        const { pool, attempts, queries } = makeUsagePool(kind);
        const store = kind === 'postgres' ? new PostgresStore(pool as any) : new MySqlStore(pool as any);
        const mig = makeAttempt('model_migration_test');
        const rt = makeAttempt('rule_test');
        for (const a of [mig, rt]) {
            await store.analytics.reserve(a, 100);
            await store.analytics.dispatch(G, a.id);
            await store.analytics.finalize(G, a.id, { outcome: 'success', error: null, inputTokens: 100, completedAt: now.toISOString() });
        }

        // SQL column must satisfy immutable CHECK constraint while JSON preserves 'model_migration_test'
        assert.equal(attempts.get(`${G}:${mig.id}`)!.sqlPurpose, 'rule_test');
        assert.equal(attempts.get(`${G}:${mig.id}`)!.data.purpose, 'model_migration_test');

        const expr = purposeSqlExpr(kind);
        if (kind === 'postgres') {
            assert.equal(expr, "COALESCE(data->>'purpose',purpose)");
        } else {
            assert.ok(expr.includes("COALESCE(JSON_UNQUOTE(JSON_EXTRACT(data,'$.purpose'))") && expr.includes('COLLATE utf8mb4_bin,purpose)'));
        }

        const report = await store.analytics.report(G, qAll);
        assert.deepEqual(report.buckets.map(b => [b.key, b.attempts]), [['model_migration_test', 1], ['rule_test', 1]]);

        const migItems = await store.analytics.attempts(G, qMigration);
        assert.deepEqual(migItems.items.map(a => a.purpose), ['model_migration_test']);

        const rtItems = await store.analytics.attempts(G, qRuleTest);
        assert.deepEqual(rtItems.items.map(a => a.purpose), ['rule_test']);

        // Confirm generated SQL uses COALESCE for both WHERE and GROUP BY/ORDER BY
        assert.ok(queries.some(q => q.sql.includes(`SELECT ${expr} AS bucket_key`) && q.sql.includes(`GROUP BY ${expr},currency`)));
        assert.ok(queries.some(q => q.sql.includes(`AND ${expr}=`)));
    }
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
                Origin: ORIGIN,
                ...(session ? { Authorization: `Bearer ${session}` } : {}),
                ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const raw = await res.text();
        let data: any = raw;
        try {
            data = JSON.parse(raw);
        } catch {
            // keep raw text
        }
        return { status: res.status, data };
    };
    const login = async (code = 'admin-code') => {
        const start = await request('/api/auth/start', 'POST', {});
        const ex = await request('/api/auth/exchange', 'POST', { code, nonce: start.data.nonce, guildId: G });
        return ex.data.sessionToken as string;
    };
    return { ...f, request, login };
}

test('GET /jev-models and PUT /settings enforce auth, allowlists, routing constraints, and preserve saved model pins', async t => {
    const f = await setupHttp(t);
    const adminToken = await f.login('admin-code');

    assert.equal((await f.request(`/api/g/${G}/jev-models`)).status, 401);
    assert.equal((await f.request(`/api/g/${G2}/jev-models`, 'GET', undefined, adminToken)).status, 403);

    const cat = await f.request(`/api/g/${G}/jev-models`, 'GET', undefined, adminToken);
    assert.equal(cat.status, 200);
    assert.equal(cat.data.defaultModel, 'jev-1.16.0');
    assert.deepEqual(cat.data.models.map((m: any) => m.id), ['jev-1.16.0', 'jev-1.14.0', 'jev-1.13.0']);
    assert.equal(cat.data.endpoints.us, 'https://api.us.typesafe.ai/v1/systemone');
    assert.equal(cat.data.endpoints.openrouter, 'https://openrouter.ai/api/v1/decisions');

    // Pin guild to jev-1.14.0, then perform a partial update without model -> pin must stay jev-1.14.0
    let s = await f.store.getSettings(G);
    const pin14 = await f.request(`/api/g/${G}/settings`, 'PUT', { value: { model: 'jev-1.14.0' }, revision: s.revision }, adminToken);
    assert.equal(pin14.status, 200);
    assert.equal(pin14.data.value.model, 'jev-1.14.0');

    const partial = await f.request(`/api/g/${G}/settings`, 'PUT', { value: { jevRegion: 'us', jevZstd: false }, revision: pin14.data.revision }, adminToken);
    assert.equal(partial.status, 200);
    assert.equal(partial.data.value.model, 'jev-1.14.0');
    assert.equal(partial.data.value.jevRegion, 'us');
    assert.equal(partial.data.value.jevZstd, false);

    // Invalid combinations rejected cleanly
    assert.equal((await f.request(`/api/g/${G}/settings`, 'PUT', { value: { jevGateway: 'openrouter' }, revision: partial.data.revision }, adminToken)).status, 400);
    assert.equal((await f.request(`/api/g/${G}/settings`, 'PUT', { value: { model: 'jev-1.16.0', jevGateway: 'openrouter', jevRegion: 'us' }, revision: partial.data.revision }, adminToken)).status, 400);
    assert.equal((await f.request(`/api/g/${G}/settings`, 'PUT', { value: { model: 'jev-latest' }, revision: partial.data.revision }, adminToken)).status, 400);
    assert.equal((await f.request(`/api/g/${G}/settings`, 'PUT', { value: { jevRegion: 'https://evil.invalid' }, revision: partial.data.revision }, adminToken)).status, 400);

    // Valid switch to jev-1.16.0 + openrouter + global
    const orRes = await f.request(
        `/api/g/${G}/settings`,
        'PUT',
        { value: { model: 'jev-1.16.0', jevGateway: 'openrouter', jevRegion: 'global', jevZstd: true }, revision: partial.data.revision },
        adminToken,
    );
    assert.equal(orRes.status, 200);
    assert.equal(orRes.data.value.model, 'jev-1.16.0');
    assert.equal(orRes.data.value.jevGateway, 'openrouter');
    assert.equal(orRes.data.value.jevRegion, 'global');
    assert.equal(orRes.data.value.jevZstd, true);

    // Delegated moderator with dashboard.view can read /jev-models but cannot PUT /settings
    await f.store.put('grants', { id: randomUUID(), guildId: G, revision: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), roleId: ROLE, capabilities: ['dashboard.view'] }, 0);
    const modToken = await f.login('moderator-code');
    assert.equal((await f.request(`/api/g/${G}/jev-models`, 'GET', undefined, modToken)).status, 200);
    assert.equal((await f.request(`/api/g/${G}/settings`, 'PUT', { value: { jevRegion: 'us' }, revision: orRes.data.revision }, modToken)).status, 403);
});

// Minimal mock DOM for testing settingsPage model & routing controls cleanly without external deps.
class SimpleNode {
    parentNode: SimpleElement | null = null;
    childNodes: SimpleNode[] = [];
    get isConnected(): boolean {
        let cur: SimpleNode | null = this;
        while (cur) {
            if (cur === activeDoc?.body) return true;
            cur = cur.parentNode;
        }
        return false;
    }
    remove(): void {
        if (!this.parentNode) return;
        const idx = this.parentNode.childNodes.indexOf(this);
        if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
        this.parentNode = null;
    }
    get textContent(): string {
        return '';
    }
}

class SimpleText extends SimpleNode {
    constructor(public data: string) {
        super();
    }
    override get textContent(): string {
        return this.data;
    }
}

class SimpleEvent {
    defaultPrevented = false;
    constructor(public type: string) {}
    preventDefault(): void {
        this.defaultPrevented = true;
    }
}

class SimpleElement extends SimpleNode {
    readonly tagName: string;
    className = '';
    private _value = '';
    checked = false;
    disabled = false;
    multiple = false;
    selected = false;
    type = '';
    name = '';
    placeholder = '';
    min = '';
    max = '';
    step = '';
    accept = '';
    autocomplete = '';
    required = false;
    hidden = false;
    dataset: Record<string, string> = {};
    private attrs = new Map<string, string>();
    private listeners = new Map<string, ((e: SimpleEvent) => void)[]>();

    constructor(tag: string) {
        super();
        this.tagName = tag.toUpperCase();
    }
    get value(): string {
        if (this.tagName === 'SELECT') {
            const opts = this.querySelectorAll('option');
            if (this._value && opts.some(o => o.value === this._value)) return this._value;
            return opts.find(o => o.selected)?.value ?? opts[0]?.value ?? this._value;
        }
        return this._value;
    }
    set value(v: string) {
        this._value = String(v);
        if (this.tagName === 'SELECT') {
            for (const o of this.querySelectorAll('option')) o.selected = o.value === this._value;
        }
    }
    get options(): SimpleElement[] {
        return this.querySelectorAll('option');
    }
    get selectedOptions(): SimpleElement[] {
        return this.options.filter(o => o.selected);
    }
    override get textContent(): string {
        return this.childNodes.map(c => c.textContent).join('');
    }
    set textContent(v: string) {
        this.replaceChildren(new SimpleText(v));
    }
    setAttribute(k: string, v: string): void {
        if (k === 'class') this.className = v;
        else this.attrs.set(k, v);
    }
    getAttribute(k: string): string | null {
        return k === 'class' ? this.className || null : this.attrs.get(k) ?? null;
    }
    removeAttribute(k: string): void {
        this.attrs.delete(k);
    }
    append(...nodes: (SimpleNode | string)[]): void {
        for (const item of nodes) {
            const node = typeof item === 'string' ? new SimpleText(item) : item;
            node.remove();
            node.parentNode = this;
            this.childNodes.push(node);
        }
    }
    prepend(...nodes: (SimpleNode | string)[]): void {
        const list = nodes.map(item => (typeof item === 'string' ? new SimpleText(item) : item));
        for (const node of list) {
            node.remove();
            node.parentNode = this;
        }
        this.childNodes.unshift(...list);
    }
    replaceChildren(...nodes: (SimpleNode | string)[]): void {
        for (const c of [...this.childNodes]) c.parentNode = null;
        this.childNodes.length = 0;
        this.append(...nodes);
    }
    addEventListener(type: string, fn: (e: SimpleEvent) => void): void {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
    }
    dispatchEvent(e: SimpleEvent): boolean {
        for (const fn of [...(this.listeners.get(e.type) ?? [])]) fn(e);
        return !e.defaultPrevented;
    }
    click(): void {
        this.dispatchEvent(new SimpleEvent('click'));
    }
    querySelectorAll(tag: string): SimpleElement[] {
        const out: SimpleElement[] = [];
        const walk = (el: SimpleElement) => {
            for (const c of el.childNodes) {
                if (c instanceof SimpleElement) {
                    if (c.tagName === tag.toUpperCase()) out.push(c);
                    walk(c);
                }
            }
        };
        walk(this);
        return out;
    }
}

let activeDoc: { body: SimpleElement } | null = null;

test('settingsPage renders structured Jev model/routing selectors, warnings, OpenRouter lock, and has zero innerHTML sinks', async t => {
    const src = await readFile(resolve(process.cwd(), 'activity/src/pages/settings.ts'), 'utf8');
    assert.doesNotMatch(src, /\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/);

    const prevDocument = globalThis.document;
    const prevNode = globalThis.Node;
    const prevFetch = globalThis.fetch;
    const body = new SimpleElement('body');
    const doc = {
        body,
        createElement: (tag: string) => new SimpleElement(tag),
        createTextNode: (text: string) => new SimpleText(text),
        querySelectorAll: (tag: string) => body.querySelectorAll(tag),
    };
    activeDoc = doc;
    (globalThis as any).document = doc;
    (globalThis as any).Node = SimpleNode;

    const buttonErrors: unknown[] = [];
    setButtonErrorHandler(e => buttonErrors.push(e));

    const requests: { url: string; method: string; body?: any }[] = [];
    (globalThis as any).fetch = async (urlInput: string | URL, init?: RequestInit) => {
        const url = String(urlInput);
        const method = init?.method ?? 'GET';
        const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined;
        requests.push({ url, method, body: parsedBody });
        if (url.endsWith('/settings') && method === 'GET') {
            return Response.json({ value: { ...DEFAULT_SETTINGS, channels: [CHANNEL] }, revision: 2 });
        }
        if (url.endsWith('/settings') && method === 'PUT') {
            return Response.json({ value: parsedBody.value, revision: 3 });
        }
        if (url.endsWith('/meta')) {
            return Response.json({ name: 'Test Guild', roles: [{ id: ROLE, name: 'Mod', permissions: '0' }], channels: [{ id: CHANNEL, name: 'general', type: 0 }] });
        }
        if (url.endsWith('/credentials')) {
            return Response.json({ configured: true, status: 'valid', validatedAt: '2026-12-16T00:00:00.000Z', lastError: null, revision: 1 });
        }
        return Response.json({});
    };

    t.after(() => {
        activeDoc = null;
        (globalThis as any).document = prevDocument;
        (globalThis as any).Node = prevNode;
        (globalThis as any).fetch = prevFetch;
        setButtonErrorHandler(fail);
        resetAppState(state);
    });

    resetAppState(state);
    state.guild = G;
    state.session = 'test-session';
    state.status = new SimpleElement('div') as any;
    body.append(state.status as any);
    state.authority = {
        guildId: G,
        userId: ADMIN,
        owner: true,
        administrator: true,
        roles: [],
        capabilities: [...CAPABILITIES],
    } as Authority;

    const root = new SimpleElement('div');
    body.append(root);
    let rerenders = 0;
    await settingsPage(root as any, async () => {
        rerenders++;
    });

    const selects = root.querySelectorAll('select');
    const modelSel = selects.find(s => s.name === 'model')!;
    const gatewaySel = selects.find(s => s.name === 'jevGateway')!;
    const regionSel = selects.find(s => s.name === 'jevRegion')!;
    assert.ok(modelSel && gatewaySel && regionSel, 'Expected structured model, gateway, and region <select> controls');
    assert.equal(modelSel.value, 'jev-1.16.0');
    assert.equal(gatewaySel.value, 'typesafe');
    assert.equal(regionSel.value, 'global');

    // Initial render shows LTS badge, context window, and approval fingerprint invalidation notice
    assert.match(root.textContent, /LTS THROUGH 2028-12-16/);
    assert.match(root.textContent, /131,072/);
    assert.match(root.textContent, /262,144/);
    assert.match(root.textContent, /approval fingerprints/i);

    // Switching to US region shows api.us.typesafe.ai and 1.1x cost multiplier notice
    regionSel.value = 'us';
    regionSel.dispatchEvent(new SimpleEvent('change'));
    assert.match(root.textContent, /api\.us\.typesafe\.ai/);
    assert.match(root.textContent, /1\.1x/i);
    assert.match(root.textContent, /US-only/i);

    // Switching to OpenRouter locks region to global and shows /api/v1/decisions & typesafe/jev-1.16 notes
    gatewaySel.value = 'openrouter';
    gatewaySel.dispatchEvent(new SimpleEvent('change'));
    assert.equal(regionSel.value, 'global');
    assert.equal(regionSel.disabled, true);
    assert.match(root.textContent, /openrouter\.ai\/api\/v1\/decisions/);
    assert.match(root.textContent, /typesafe\/jev-1\.16/);

    // Selecting jev-1.14.0 while OpenRouter is active surfaces unsupported gateway model warning
    modelSel.value = 'jev-1.14.0';
    modelSel.dispatchEvent(new SimpleEvent('change'));
    assert.match(root.textContent, /UNSUPPORTED GATEWAY MODEL/);

    // Switching back to TypeSafe Direct unlocks region; downgrading to jev-1.13.0 shows box capability warning + stale approval alert
    gatewaySel.value = 'typesafe';
    gatewaySel.dispatchEvent(new SimpleEvent('change'));
    assert.equal(regionSel.disabled, false);

    modelSel.value = 'jev-1.13.0';
    modelSel.dispatchEvent(new SimpleEvent('change'));
    assert.match(root.textContent, /box primitive/i);
    assert.match(root.textContent, /APPROVALS WILL BECOME STALE/);

    // Switch to jev-1.16.0 + US + Save
    modelSel.value = 'jev-1.16.0';
    modelSel.dispatchEvent(new SimpleEvent('change'));
    regionSel.value = 'us';
    regionSel.dispatchEvent(new SimpleEvent('change'));

    const settingsForm = root.querySelectorAll('form')[0]!;
    settingsForm.dispatchEvent(new SimpleEvent('submit'));
    await new Promise(r => setTimeout(r, 10));

    assert.equal(buttonErrors.length, 0);
    assert.equal(rerenders, 1);
    const put = requests.find(r => r.url.endsWith('/settings') && r.method === 'PUT');
    assert.ok(put);
    assert.equal(put.body.value.model, 'jev-1.16.0');
    assert.equal(put.body.value.jevGateway, 'typesafe');
    assert.equal(put.body.value.jevRegion, 'us');
    assert.equal(put.body.value.jevZstd, true);
});
