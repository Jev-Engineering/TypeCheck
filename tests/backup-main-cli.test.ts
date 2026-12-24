import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { BACKUP_QUERY_TIMEOUT_MS, BACKUP_SUBDIR, backupMySql } from '../server/backup.js';
import {
    parseContentEvaluateCliArgs,
    runContentEvaluateCli,
    summarizeComparison,
} from '../server/content-evaluate-cli.js';
import { migrateDatabase } from '../server/database.js';
import { JevClient } from '../server/jev.js';
import {
    createPartialFetchFilter,
    createShutdown,
    formatOperationalError,
    isEntrypoint,
    isReadyForTraffic,
    preMigrationBackupHook,
    runMaintenancePass,
    startupElectionDelayMs,
} from '../server/main.js';
import type { QueryOptions, QueryResult, SqlClient, SqlPool } from '../server/postgres.js';
import { AppError, baseRecord, type ReferenceImage } from '../shared/domain.js';
import { JEV_ENDPOINTS, openRouterModelId } from '../shared/jev-models.js';
import { decodeJevRequest, PNG } from './helpers.js';

const hexUtf8 = (s: string) => Buffer.from(s, 'utf8').toString('hex').toUpperCase();

// ---------------------------------------------------------------------------
// 1. server/backup.ts: streaming backupMySql() & non-MySQL rejection
// ---------------------------------------------------------------------------

test('backupMySql streams hex-escaped rows across single-PK, composite-PK, keyless, empty, and generated-column tables', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'tc-backup-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const queries: { sql: string; values?: unknown[]; timeoutMs?: number }[] = [];
    let released = 0;

    const singlePkRows = [
        { c0: hexUtf8('1'), c1: hexUtf8("O'Reilly; DROP TABLE x;--"), c2: 'DEADBEEF', k0: 1 },
        { c0: hexUtf8('2'), c1: null, c2: '00FF', k0: 2 },
        { c0: hexUtf8('3'), c1: hexUtf8('emoji 🚀'), c2: null, k0: 3 },
    ];
    const compositeRows = [
        { c0: hexUtf8('g1'), c1: hexUtf8('2026-10-01'), k0: 'g1', k1: '2026-10-01' },
        { c0: hexUtf8('g1'), c1: hexUtf8('2026-10-02'), k0: 'g1', k1: '2026-10-02' },
    ];
    const keylessRows = [
        { c0: hexUtf8('a') },
        { c0: hexUtf8('b') },
    ];

    const client: SqlClient = {
        async query(sql: string, values?: unknown[], options?: QueryOptions): Promise<QueryResult> {
            queries.push({ sql, values, timeoutMs: options?.timeoutMs });
            if (sql.includes('information_schema.tables')) {
                return {
                    rows: [
                        { name: 'empty_tbl' },
                        { name: 'gen_only' },
                        { name: 'keyless_tbl' },
                        { name: 'multi_pk' },
                        { name: 'single_pk' },
                    ],
                    rowCount: 5,
                };
            }
            if (sql.startsWith('SHOW CREATE TABLE')) {
                const match = sql.match(/`([^`]+)`/);
                return { rows: [{ 'Create Table': `CREATE TABLE \`${match![1]}\` (id INT)` }], rowCount: 1 };
            }
            if (sql.includes('information_schema.columns')) {
                const tbl = String(values?.[0]);
                if (tbl === 'empty_tbl') return { rows: [{ name: 'id', type: 'int', gen: '' }], rowCount: 1 };
                if (tbl === 'gen_only') return { rows: [{ name: 'computed', type: 'varchar', gen: 'CONCAT(1)' }], rowCount: 1 };
                if (tbl === 'keyless_tbl') return { rows: [{ name: 'note', type: 'text', gen: '' }], rowCount: 1 };
                if (tbl === 'multi_pk') {
                    return {
                        rows: [
                            { name: 'guild_id', type: 'varchar', gen: '' },
                            { name: 'day', type: 'date', gen: '' },
                            { name: 'created', type: 'datetime', gen: '' },
                        ],
                        rowCount: 3,
                    };
                }
                if (tbl === 'single_pk') {
                    return {
                        rows: [
                            { name: 'id', type: 'int', gen: '' },
                            { name: 'label', type: 'varchar', gen: '' },
                            { name: 'raw_bytes', type: 'varbinary', gen: '' },
                            { name: 'gen_col', type: 'varchar', gen: 'LOWER(label)' },
                        ],
                        rowCount: 4,
                    };
                }
            }
            if (sql.includes('information_schema.key_column_usage')) {
                const tbl = String(values?.[0]);
                if (tbl === 'single_pk' || tbl === 'empty_tbl') return { rows: [{ name: 'id' }], rowCount: 1 };
                if (tbl === 'multi_pk') return { rows: [{ name: 'guild_id' }, { name: 'day' }], rowCount: 2 };
                return { rows: [], rowCount: 0 };
            }
            if (sql.includes('FROM `empty_tbl`')) {
                return { rows: [], rowCount: 0 };
            }
            if (sql.includes('FROM `single_pk`')) {
                const after = values ? Number(values[0]) : 0;
                const slice = singlePkRows.filter(r => r.k0 > after).slice(0, 2);
                return { rows: slice, rowCount: slice.length };
            }
            if (sql.includes('FROM `multi_pk`')) {
                if (!values) {
                    const first = [{ ...compositeRows[0]!, c2: hexUtf8('2026-10-01 00:00:00') }, { ...compositeRows[1]!, c2: hexUtf8('2026-10-02 00:00:00') }];
                    return { rows: first, rowCount: first.length };
                }
                return { rows: [], rowCount: 0 };
            }
            if (sql.includes('FROM `keyless_tbl`')) {
                const offsetMatch = sql.match(/OFFSET (\d+)/);
                const offset = offsetMatch ? Number(offsetMatch[1]) : 0;
                const slice = keylessRows.slice(offset, offset + 2);
                return { rows: slice, rowCount: slice.length };
            }
            return { rows: [], rowCount: 0 };
        },
        release() {
            released++;
        },
    };
    const pool: SqlPool = {
        query: client.query,
        connect: async () => client,
        end: async () => {},
    };

    const receipt = await backupMySql(pool, dir, 'pre-migration', 2);
    assert.equal(receipt.tables, 5);
    assert.equal(receipt.rows, 7);
    assert.equal(released, 1);

    // Every query used the dedicated backup timeout
    assert.ok(queries.every(q => q.timeoutMs === BACKUP_QUERY_TIMEOUT_MS));
    assert.equal(queries[0]!.sql, 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    assert.equal(queries[1]!.sql, 'START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
    assert.ok(queries.some(q => q.sql === 'COMMIT'));

    // Composite PK uses CAST(date AS CHAR) and tuple cursor comparison
    const multiSelect = queries.find(q => q.sql.includes('FROM `multi_pk`') && q.values);
    assert.ok(multiSelect?.sql.includes('CAST(`day` AS CHAR) AS k1'));
    assert.ok(multiSelect?.sql.includes('WHERE (`guild_id`, `day`) > (?, ?)'));

    // File contents, SHA-256 integrity, mode 0o600, and zero leftover temp files
    const entries = await readdir(dir);
    assert.deepEqual(entries, [receipt.file]);
    const fullPath = join(dir, receipt.file);
    const bytes = await readFile(fullPath);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), receipt.sha256);
    assert.equal((await stat(fullPath)).mode & 0o777, 0o600);

    const dump = bytes.toString('utf8');
    assert.ok(dump.startsWith('-- TypeCheck database backup\n'));
    assert.ok(dump.includes('SET FOREIGN_KEY_CHECKS = 0;'));
    assert.ok(dump.trimEnd().endsWith('SET FOREIGN_KEY_CHECKS = 1;'));
    assert.ok(dump.includes('DROP TABLE IF EXISTS `empty_tbl`;'));
    assert.ok(dump.includes('DROP TABLE IF EXISTS `gen_only`;'));
    assert.ok(!dump.includes('`gen_col`'), 'generated column must be excluded from INSERT');
    assert.ok(dump.includes(`CONVERT(X'${hexUtf8("O'Reilly; DROP TABLE x;--")}' USING utf8mb4)`));
    assert.ok(dump.includes("X'DEADBEEF'"), 'binary column must use raw X hex literal');
    assert.ok(dump.includes('NULL'));
});

test('backupMySql validates label/chunkSize, rolls back and cleans temp files on failure, and destroys connection if rollback fails', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'tc-backup-fail-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const noopPool: SqlPool = {
        query: async () => ({ rows: [], rowCount: 0 }),
        connect: async () => ({ query: async () => ({ rows: [], rowCount: 0 }) }),
        end: async () => {},
    };

    await assert.rejects(backupMySql(noopPool, dir, 'Bad_Label!'), (e: unknown) => e instanceof AppError && e.code === 'invalid_backup_label');
    await assert.rejects(backupMySql(noopPool, dir, 'valid', 0), (e: unknown) => e instanceof AppError && e.code === 'invalid_backup_chunk_size');
    await assert.rejects(backupMySql(noopPool, dir, 'valid', 10001), (e: unknown) => e instanceof AppError && e.code === 'invalid_backup_chunk_size');

    // Non-MySQL rejection in migrateDatabase (fails before touching db/ directory!)
    await assert.rejects(
        migrateDatabase(noopPool, 'postgres', async () => 'nope'),
        (e: unknown) => e instanceof AppError && e.code === 'backup_requires_mysql',
    );

    // Mid-stream invalid hex value -> ROLLBACK + release + temp file deleted
    let rolledBack = 0;
    let released = 0;
    let destroyed = 0;
    let failRollback = false;

    const failingPool: SqlPool = {
        query: async () => ({ rows: [], rowCount: 0 }),
        connect: async () => ({
            async query(sql: string): Promise<QueryResult> {
                if (sql === 'ROLLBACK') {
                    rolledBack++;
                    if (failRollback) throw new Error('connection_dead');
                    return { rows: [], rowCount: 0 };
                }
                if (sql.includes('information_schema.tables')) return { rows: [{ name: 't1' }], rowCount: 1 };
                if (sql.startsWith('SHOW CREATE TABLE')) return { rows: [{ 'Create Table': 'CREATE TABLE `t1` (a INT)' }], rowCount: 1 };
                if (sql.includes('information_schema.columns')) return { rows: [{ name: 'a', type: 'int', gen: '' }], rowCount: 1 };
                if (sql.includes('information_schema.key_column_usage')) return { rows: [], rowCount: 0 };
                if (sql.includes('FROM `t1`')) return { rows: [{ c0: 'NOT-HEX!' }], rowCount: 1 };
                return { rows: [], rowCount: 0 };
            },
            release() { released++; },
            destroy() { destroyed++; },
        }),
        end: async () => {},
    };

    await assert.rejects(
        backupMySql(failingPool, dir, 'fail-clean'),
        (e: unknown) => e instanceof AppError && e.code === 'invalid_backup_value',
    );
    assert.equal(rolledBack, 1);
    assert.equal(released, 1);
    assert.equal(destroyed, 0);
    assert.deepEqual(await readdir(dir), []);

    // If ROLLBACK itself throws, connection must be destroyed instead of returned to pool
    failRollback = true;
    await assert.rejects(
        backupMySql(failingPool, dir, 'fail-destroy'),
        (e: unknown) => e instanceof AppError && e.code === 'invalid_backup_value',
    );
    assert.equal(rolledBack, 2);
    assert.equal(released, 1);
    assert.equal(destroyed, 1);
    assert.deepEqual(await readdir(dir), []);
});

// ---------------------------------------------------------------------------
// 2. server/content-evaluate-cli.ts: args, gates, offline runs, compare, OpenRouter, path safety
// ---------------------------------------------------------------------------

test('parseContentEvaluateCliArgs validates model, compare-model, region, gateway, zstd, and threshold flags', () => {
    const defaults = parseContentEvaluateCliArgs([], {});
    assert.equal(defaults.model, 'jev-1.16.0');
    assert.equal(defaults.compareModel, null);
    assert.equal(defaults.region, 'global');
    assert.equal(defaults.gateway, 'typesafe');
    assert.equal(defaults.endpoint, JEV_ENDPOINTS.global);
    assert.equal(defaults.compression, 'zstd');
    assert.equal(defaults.threshold, 0.7);

    const usCompare = parseContentEvaluateCliArgs(
        ['--model', 'jev-1.16.0', '--compare-model=jev-1.14.0', '--region', 'us', '--no-zstd', '--', 'custom.json'],
        { CONTENT_EVAL_THRESHOLD: '0.82' },
    );
    assert.equal(usCompare.model, 'jev-1.16.0');
    assert.equal(usCompare.compareModel, 'jev-1.14.0');
    assert.equal(usCompare.region, 'us');
    assert.equal(usCompare.endpoint, JEV_ENDPOINTS.us);
    assert.equal(usCompare.compression, 'none');
    assert.equal(usCompare.threshold, 0.82);
    assert.ok(usCompare.manifestPath.endsWith('custom.json'));

    const openRouter = parseContentEvaluateCliArgs(['--gateway', 'openrouter'], { JEV_ZSTD: 'false' });
    assert.equal(openRouter.gateway, 'openrouter');
    assert.equal(openRouter.endpoint, JEV_ENDPOINTS.openrouter);
    assert.equal(openRouter.openRouterModel, openRouterModelId('jev-1.16.0'));
    assert.equal(openRouter.compression, 'none');

    // Validation rejections
    assert.throws(() => parseContentEvaluateCliArgs(['--model', 'jev-v2'], {}), /pin_versioned_jev_model/);
    assert.throws(() => parseContentEvaluateCliArgs(['--model', 'jev-9.9.9'], {}), /unsupported_content_model/);
    assert.throws(() => parseContentEvaluateCliArgs(['--model', 'jev-1.16.0', '--compare-model', 'jev-1.16.0'], {}), /compare_model_must_differ/);
    assert.throws(() => parseContentEvaluateCliArgs(['--gateway', 'openrouter', '--region', 'us'], {}), /openrouter_us_region_unsupported/);
    assert.throws(() => parseContentEvaluateCliArgs(['--gateway', 'openrouter', '--compare-model', 'jev-1.14.0'], {}), /openrouter_model_unsupported/);
    assert.throws(() => parseContentEvaluateCliArgs(['--unknown'], {}), /unknown_cli_flag/);
    assert.throws(() => parseContentEvaluateCliArgs(['--no-zstd', '--no-zstd'], {}), /duplicate_cli_flag/);
    assert.throws(() => parseContentEvaluateCliArgs(['--region'], {}), /missing_cli_flag_value/);
    assert.throws(() => parseContentEvaluateCliArgs(['a.json', 'b.json'], {}), /unexpected_cli_argument/);
    assert.throws(() => parseContentEvaluateCliArgs([], { JEV_ZSTD: 'maybe' }), /invalid_JEV_ZSTD/);
});

test('runContentEvaluateCli enforces paid gates, path containment, zero raw context retention, US/OpenRouter routing, and compare-model diffs', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'tc-content-cli-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    // 1. Authorization gates fail closed before reading files or making calls
    await assert.rejects(
        runContentEvaluateCli({ argv: [], env: {}, outputPath: null, log: () => {} }),
        /explicit_paid_content_evaluation_authorization_required/,
    );
    await assert.rejects(
        runContentEvaluateCli({ argv: [], env: { ALLOW_PAID_CONTENT_EVALUATION: 'true' }, outputPath: null, log: () => {} }),
        /TYPESAFE_EVAL_KEY_required/,
    );

    const imgPath = join(dir, 'sample.png');
    await writeFile(imgPath, PNG);

    const secretContext = 'SUPER_SECRET_USER_CONTEXT_DO_NOT_RETAIN_999';
    const manifestPath = join(dir, 'manifest.json');
    await writeFile(manifestPath, JSON.stringify([
        {
            id: 'case_1',
            file: 'sample.png',
            language: 'en',
            category: 'scam',
            preset: 'scams',
            expected: true,
            split: 'held_out',
            postingContext: secretContext,
        },
        {
            id: 'case_2',
            file: 'sample.png',
            language: 'en',
            category: 'benign',
            preset: 'scams',
            expected: false,
            split: 'tuning',
        },
    ]));

    // Mock JevClient HTTP transport offline (no real network!)
    const seenCalls: { url: string; model: string; compressed: boolean }[] = [];
    const mockHttp = (async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        const decoded = await decodeJevRequest(init);
        const req = decoded.request as { model: string; questions: Record<string, { type: string; criteria?: Record<string, string> }> };
        const model = String(req.model ?? '');
        seenCalls.push({ url, model, compressed: decoded.compressed });

        // Primary model (jev-1.14.0) misses case_1 (0.4), candidate (jev-1.16.0) detects case_1 (0.92)!
        const isFirstCase = seenCalls.length <= 2;
        const isCandidate = model.includes('1.16.0');
        const prob = isFirstCase ? (isCandidate ? 0.92 : 0.4) : 0.1;
        const answers: Record<string, unknown> = {};
        for (const [k, q] of Object.entries(req.questions)) {
            if (q.type === 'noul') {
                answers[k] = {
                    type: 'noul',
                    noul: k === 'primary' || k === 'promotion' || k === 'depicted' ? prob : 0.05,
                };
            } else if (q.type === 'choice' && q.criteria) {
                const keys = Object.keys(q.criteria);
                const chosen = k === 'readability' ? 'readable' : k === 'context' ? 'solicitation' : keys[0]!;
                const probabilities = Object.fromEntries(keys.map(key => [key, key === chosen ? 1 : 0]));
                answers[k] = { type: 'choice', choice: chosen, confidence: 0.95, probabilities };
            }
        }
        return Response.json({
            model,
            usage: { input_tokens: isCandidate ? 120 : 150, output_tokens: 0 },
            answers,
        });
    }) as typeof fetch;

    const jev = new JevClient(mockHttp, async () => {});
    const outPath = join(dir, 'report.json');
    const logs: string[] = [];

    const pricing = [
        { model: 'jev-1.14.0', revision: 1, currency: 'USD', perMillion: '0.050000', effectiveAt: '2026-01-01T00:00:00.000Z', note: 'base' },
        { model: 'jev-1.16.0', revision: 1, currency: 'USD', perMillion: '0.046200', effectiveAt: '2026-01-01T00:00:00.000Z', note: 'us' },
    ];

    const report = await runContentEvaluateCli({
        argv: ['--model', 'jev-1.14.0', '--compare-model', 'jev-1.16.0', '--region', 'us', '--no-zstd', manifestPath],
        env: {
            ALLOW_PAID_CONTENT_EVALUATION: 'true',
            TYPESAFE_EVAL_KEY: 'sk-eval-synthetic',
            JEV_EVAL_PRICING: JSON.stringify(pricing),
        },
        jev,
        outputPath: outPath,
        log: line => logs.push(line),
    });

    assert.equal(report.failure, null);
    assert.equal(report.incomplete, false);
    assert.equal(report.productionAccuracyAccepted, false);
    assert.equal(report.approvalGranted, false);
    assert.equal(report.region, 'us');
    assert.equal(report.costMultiplier, 1.1);
    assert.equal(report.compression, 'none');
    assert.equal(report.completed, 2);
    assert.equal(report.compareCompleted, 2);
    assert.equal(report.attempts.every(a => a.purpose === 'model_migration_test'), true);
    assert.equal(seenCalls.every(c => c.url === JEV_ENDPOINTS.us && !c.compressed), true);

    // Zero raw postingContext retention anywhere in report or written file
    const writtenJson = await readFile(outPath, 'utf8');
    assert.ok(!writtenJson.includes(secretContext), 'raw postingContext must NEVER be written to evaluation report');
    assert.ok(report.results[0]!.contextSha256 && report.results[0]!.contextSha256.length === 64);
    assert.equal(report.results[1]!.contextSha256, null);

    // Comparison summary captures the improved flip and token/cost deltas
    assert.ok(report.comparison);
    assert.equal(report.comparison.comparedCases, 2);
    assert.equal(report.comparison.flippedCount, 1);
    assert.equal(report.comparison.improvedCount, 1);
    assert.equal(report.comparison.regressedCount, 0);
    assert.equal(report.comparison.costComplete, true);
    assert.equal(report.comparison.tokenDelta, -60);
    assert.equal(logs.length, 1);

    // OpenRouter gateway routing forwards openRouterModelId
    seenCalls.length = 0;
    const orReport = await runContentEvaluateCli({
        argv: ['--gateway', 'openrouter', '--no-zstd', manifestPath],
        env: { ALLOW_PAID_CONTENT_EVALUATION: 'true', TYPESAFE_EVAL_KEY: 'sk-eval-synthetic' },
        jev,
        outputPath: null,
        log: () => {},
    });
    assert.equal(orReport.failure, null);
    assert.equal(orReport.gateway, 'openrouter');
    assert.equal(seenCalls[0]!.url, JEV_ENDPOINTS.openrouter);
    assert.equal(seenCalls[0]!.model, openRouterModelId('jev-1.16.0'));

    // Path traversal containment rejects ../ outside manifest directory
    const escapeManifest = join(dir, 'escape.json');
    await writeFile(escapeManifest, JSON.stringify([
        { id: 'esc_1', file: '../outside.png', language: 'en', category: 'scam', preset: 'scams', expected: true, split: 'tuning' },
    ]));
    const escapeReport = await runContentEvaluateCli({
        argv: ['--no-zstd', escapeManifest],
        env: { ALLOW_PAID_CONTENT_EVALUATION: 'true', TYPESAFE_EVAL_KEY: 'sk-eval-synthetic' },
        jev,
        outputPath: null,
        log: () => {},
    });
    assert.equal(escapeReport.failure, 'fixture_path_outside_manifest');
    assert.equal(escapeReport.incomplete, true);

    // Duplicate case ID rejected cleanly
    const dupManifest = join(dir, 'dup.json');
    await writeFile(dupManifest, JSON.stringify([
        { id: 'dup_1', file: 'sample.png', language: 'en', category: 'scam', preset: 'scams', expected: true, split: 'tuning' },
        { id: 'dup_1', file: 'sample.png', language: 'en', category: 'scam', preset: 'scams', expected: false, split: 'tuning' },
    ]));
    const dupReport = await runContentEvaluateCli({
        argv: ['--no-zstd', dupManifest],
        env: { ALLOW_PAID_CONTENT_EVALUATION: 'true', TYPESAFE_EVAL_KEY: 'sk-eval-synthetic' },
        jev,
        outputPath: null,
        log: () => {},
    });
    assert.equal(dupReport.failure, 'duplicate_case_id');

    // Direct empty summarizeComparison edge case
    const emptyCmp = summarizeComparison('jev-1.14.0', 'jev-1.16.0', [], []);
    assert.equal(emptyCmp.comparedCases, 0);
    assert.equal(emptyCmp.meanProbabilityDelta, null);
    assert.equal(emptyCmp.tokenDeltaPercent, null);
});

// ---------------------------------------------------------------------------
// 3. server/main.ts: entrypoint guard, startup/backup/readiness, maintenance GC, shutdown, redaction
// ---------------------------------------------------------------------------

test('server/main.ts entrypoint guard, startup delay, readiness, backup gate, and partial fetch filter behave cleanly', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'tc-main-entry-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    // Entrypoint guard handles missing argv, mismatched path, exact path, and symlinked path
    const realFile = join(dir, 'main.js');
    const linkFile = join(dir, 'link.js');
    await writeFile(realFile, '// stub\n');
    await symlink(realFile, linkFile);
    const modUrl = pathToFileURL(realFile).href;

    assert.equal(isEntrypoint(undefined, modUrl), false);
    assert.equal(isEntrypoint(join(dir, 'other.js'), modUrl), false);
    assert.equal(isEntrypoint(realFile, modUrl), true);
    assert.equal(isEntrypoint(linkFile, modUrl), true);

    // Startup election delay & readiness probe logic
    const release = { commit: 'a'.repeat(40), run: '42', migrate: true };
    assert.equal(startupElectionDelayMs(false, null), 0);
    assert.equal(startupElectionDelayMs(true, null), 30000);
    assert.equal(startupElectionDelayMs(false, release), 30000);

    assert.equal(isReadyForTraffic(true, 'lost', false), true);
    assert.equal(isReadyForTraffic(false, 'standby', false), true);
    assert.equal(isReadyForTraffic(false, 'leader', true), true);
    assert.equal(isReadyForTraffic(false, 'leader', false), false);
    assert.equal(isReadyForTraffic(false, 'lost', true), false);
    assert.equal(isReadyForTraffic(false, 'stopping', true), false);

    // Pre-migration backup hook activates ONLY for release.migrate + mysql
    const dummyPool: SqlPool = {
        query: async () => ({ rows: [], rowCount: 0 }),
        connect: async () => ({ query: async () => ({ rows: [], rowCount: 0 }) }),
        end: async () => {},
    };
    assert.equal(preMigrationBackupHook(dummyPool, 'postgres', dir, release), undefined);
    assert.equal(preMigrationBackupHook(dummyPool, 'mysql', dir, null), undefined);
    assert.equal(preMigrationBackupHook(dummyPool, 'mysql', dir, { ...release, migrate: false }), undefined);
    assert.equal(typeof preMigrationBackupHook(dummyPool, 'mysql', dir, release), 'function');
    assert.equal(BACKUP_SUBDIR, 'backups');

    // createPartialFetchFilter caches within TTL and filters by monitoring/channels/excludedChannels
    let clock = 10_000;
    let fetches = 0;
    let monitored = true;
    const filter = createPartialFetchFilter(
        async () => {
            fetches++;
            return { value: { monitoring: monitored, channels: ['100', '200'], excludedChannels: ['200'] } };
        },
        5000,
        () => clock,
    );
    assert.equal(await filter('g1', '100'), true);
    assert.equal(await filter('g1', '200'), false);
    assert.equal(await filter('g1', '300'), false);
    assert.equal(fetches, 1, 'cached within 5s TTL');

    clock += 5000;
    monitored = false;
    assert.equal(await filter('g1', '100'), false);
    assert.equal(fetches, 2, 'refetched after TTL expired');
});

test('server/main.ts runMaintenancePass, createShutdown, and formatOperationalError cover full lifecycle & error paths', async () => {
    // 1. Maintenance pass runs store.maintenance() and collects per-guild objects, aborting cleanly if stopping
    const collected: { guild: string; keys: string[] }[] = [];
    let maintRuns = 0;
    let stopAfterFirst = false;
    const g1Img = { ...baseRecord('100000000000000001', '00000000-0000-4000-8000-000000000001'), objectKey: 'k1' } as unknown as ReferenceImage;
    const g2Img = { ...baseRecord('100000000000000002', '00000000-0000-4000-8000-000000000002'), objectKey: 'k2' } as unknown as ReferenceImage;

    await runMaintenancePass(
        {
            maintenance: async () => { maintRuns++; },
            guilds: async () => ['100000000000000001', '100000000000000002'],
            all: (async (_kind: string, guild: string) => (guild.endsWith('1') ? [g1Img] : [g2Img])) as any,
        },
        {
            collect: async (guild, keys) => {
                collected.push({ guild, keys: [...keys] });
                stopAfterFirst = true;
            },
        },
        () => stopAfterFirst,
    );
    assert.equal(maintRuns, 1);
    assert.deepEqual(collected, [{ guild: '100000000000000001', keys: ['k1'] }]);

    // 2. createShutdown clean path + idempotence + ERR_SERVER_NOT_RUNNING tolerance
    const order: string[] = [];
    const exits: number[] = [];
    const shutdown = createShutdown({
        http: {
            close(cb) {
                order.push('http.close');
                const err = Object.assign(new Error('not running'), { code: 'ERR_SERVER_NOT_RUNNING' });
                cb(err);
            },
            closeIdleConnections() { order.push('http.closeIdle'); },
        },
        drainTasks: async () => { order.push('drainTasks'); },
        activeMaintenance: () => Promise.resolve().then(() => { order.push('maintenance'); }),
        clearMaintenance: () => { order.push('clearMaintenance'); },
        leadership: { stop: async () => { order.push('leadership.stop'); } },
        pool: { end: async () => { order.push('pool.end'); } },
        exit: code => { exits.push(code); },
    });

    const code1 = await shutdown();
    const code2 = await shutdown(); // duplicate signal is a no-op
    assert.equal(code1, 0);
    assert.equal(code2, 0);
    assert.deepEqual(exits, [0]);
    assert.deepEqual(order, ['clearMaintenance', 'http.close', 'http.closeIdle', 'drainTasks', 'maintenance', 'leadership.stop', 'pool.end']);

    // 3. createShutdown failure path records each context error and exits 1 while still running leadership & pool cleanup
    const errs: string[] = [];
    const failExits: number[] = [];
    const failShutdown = createShutdown({
        http: { close(cb) { cb(new Error('http boom')); } },
        clearMaintenance: () => {},
        leadership: { stop: async () => { throw new Error('leader boom'); } },
        pool: { end: async () => { throw new Error('pool boom'); } },
        onError: ctx => { errs.push(ctx); },
        exit: code => { failExits.push(code); },
    });
    assert.equal(await failShutdown(), 1);
    assert.deepEqual(errs, ['shutdown_drain_failed', 'shutdown_leadership_failed', 'shutdown_pool_failed']);
    assert.deepEqual(failExits, [1]);

    // 4. formatOperationalError redacts credentials & formats code-only events cleanly
    // The prefix keeps the fields: the hosting log processor collapses bare JSON to its event name.
    const eventFields = (line: string) => {
        assert.ok(line.startsWith('TYPECHECK_EVENT_V1 {'));
        return JSON.parse(line.slice('TYPECHECK_EVENT_V1 '.length)) as Record<string, unknown>;
    };
    assert.deepEqual(eventFields(formatOperationalError('gateway_fatal_4004')), {
        event: 'operational_error',
        code: 'gateway_fatal_4004',
    });
    const redacted = formatOperationalError(
        'database_pool_error',
        Object.assign(new Error('failed postgres://admin:top-secret-pw@db.internal:5432/prod Bearer tok123456'), { code: '57P01' }),
    );
    const parsed = eventFields(redacted);
    assert.equal(parsed.event, 'operational_error');
    assert.equal(parsed.context, 'database_pool_error');
    assert.equal(parsed.driverCode, '57P01');
    assert.ok(!redacted.includes('top-secret-pw'));
    assert.ok(!redacted.includes('db.internal'));
    assert.ok(!redacted.includes('tok123456'));
});
