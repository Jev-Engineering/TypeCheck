import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { AppError, baseRecord, type ModerationEvent, type ReferenceImage } from '../shared/domain.js';
import { safeServerError } from '../server/error-log.js';
import { backupMySql, BACKUP_QUERY_TIMEOUT_MS } from '../server/backup.js';
import { loadRelease } from '../server/release.js';
import { createShutdown, preMigrationBackupHook, runMaintenancePass } from '../server/main.js';
import { createHttp } from '../server/http.js';
import { Onboarding } from '../server/onboarding.js';
import type { Config } from '../server/config.js';
import type { QueryResult, SqlClient, SqlPool } from '../server/postgres.js';
import type { Store } from '../server/store.js';
import { ADMIN, API_KEY, BOT, CHANNEL, fixture, G, PNG } from './helpers.js';

const hexUtf8 = (s: string) => Buffer.from(s, 'utf8').toString('hex').toUpperCase();

async function httpSetup(t: import('node:test').TestContext) {
    const f = await fixture(t);
    const config: Config = {
        port: 0,
        databaseUrl: '',
        publicOrigin: 'http://localhost:3000',
        clientId: '100000000000000001',
        clientSecret: 'test-client-secret',
        botToken: 'test-bot-token',
        masterKey: randomBytes(32).toString('base64'),
        objectDir: f.objects.root,
        model: 'jev-v2',
        migrateOnStart: false,
        production: false,
        enforcementApproved: false,
        apiOnly: false,
    };
    const server = createHttp(f.services, config);
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    t.after(() => new Promise<void>(r => server.close(() => r())));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const request = async (path: string, method = 'GET', body?: unknown, token?: string) => {
        const headers: Record<string, string> = { Origin: config.publicOrigin };
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        if (token) headers.Authorization = `Bearer ${token}`;
        const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
        const raw = await res.text();
        return { status: res.status, raw, data: raw ? (() => { try { return JSON.parse(raw); } catch { return raw; } })() : null };
    };
    const login = async () => {
        const start = await request('/api/auth/start', 'POST', {});
        const ex = await request('/api/auth/exchange', 'POST', { code: 'admin-code', nonce: start.data.nonce, guildId: G });
        return ex.data.sessionToken as string;
    };
    return { ...f, server, request, login };
}

test('safeServerError returns safe driver diagnostics while strictly redacting URLs, tokens, headers, passwords, and secrets', () => {
    const dbErr = Object.assign(
        new Error('connect failed mysql://root:super-secret-pass@db.internal:3306/app Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig1234567890'),
        { code: 'ER_LOCK_WAIT_TIMEOUT', errno: 1205, sqlState: 'HY000', syscall: 'connect' }
    );
    dbErr.stack = [
        'Error: mysql://root:super-secret-pass@db.internal:3306/app',
        '    at query (https://alice:hunter2@api.example.com/v1?token=sk-live-secret12345678901234567890:14:9)',
        '    at run (/home/secretuser/repo/dist/server/mysql-pool.js:28:12)',
    ].join('\n');
    const safe = safeServerError(dbErr);
    assert.equal(safe.code, 'internal_error');
    assert.equal(safe.name, 'Error');
    assert.equal(safe.driverCode, 'ER_LOCK_WAIT_TIMEOUT');
    assert.equal(safe.errno, 1205);
    assert.equal(safe.sqlState, 'HY000');
    assert.equal(safe.syscall, 'connect');
    const serialized = JSON.stringify(safe);
    for (const forbidden of ['super-secret-pass', 'db.internal', 'hunter2', 'alice', 'api.example.com', 'sk-live-secret', 'eyJhbGciOiJIUzI1NiJ9']) {
        assert.ok(!serialized.includes(forbidden), `secret leaked into safeServerError: ${forbidden} in ${serialized}`);
    }

    const pgErr = Object.assign(new Error('duplicate key value violates unique constraint password=topsecret'), { code: '23505' });
    pgErr.stack = [
        'Error: duplicate key password=topsecret',
        '    at Pool.query (file:///home/complete/work/dist/server/postgres.js:68:15)',
    ].join('\n');
    const safePg = safeServerError(pgErr);
    assert.equal(safePg.driverCode, '23505');
    assert.equal(safePg.sqlState, '23505');
    assert.equal(safePg.frame, 'Pool.query (dist/server/postgres.js:68:15)');
    assert.ok(!JSON.stringify(safePg).includes('topsecret'));
    assert.ok(!JSON.stringify(safePg).includes('/home/complete'));

    // Multiline hostile error message with fake stack frame & auth header/token must be skipped and redacted.
    const hostile = new Error('boom\n    at leak (Authorization: Bearer secret_tok_123 password=mysecretpw)\nmore');
    hostile.stack = [
        'Error: boom',
        '    at leak (Authorization: Bearer secret_tok_123 password=mysecretpw)',
        'more',
        '    at realFn (Bearer ghp_123456789012345678901234567890123456 password="abc" cookie=sid=999)',
    ].join('\n');
    const safeHostile = safeServerError(hostile);
    const hostileJson = JSON.stringify(safeHostile);
    for (const secret of ['secret_tok_123', 'mysecretpw', 'ghp_123456789012345678901234567890123456', 'sid=999', '"abc"']) {
        assert.ok(!hostileJson.includes(secret), `hostile secret leaked: ${secret}`);
    }

    // AppError keeps its safe code and does not misclassify an AWS key or arbitrary text as driverCode.
    const appErr = new AppError('revision_conflict', 409);
    assert.equal(safeServerError(appErr).code, 'revision_conflict');
    assert.equal(safeServerError(appErr).driverCode, undefined);

    const awsCodeErr = Object.assign(new Error('bad'), { code: 'AKIAIOSFODNN7EXAMPLE' });
    assert.equal(safeServerError(awsCodeErr).driverCode, undefined);
});

test('backupMySql streams bounded keyset chunks with dedicated timeout, verifies SHA-256, and cleans temp file on failure', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'wave1-backup-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const singlePkRows = [
        { id: '01', name: 'alpha', payload: Buffer.from([0x00, 0xff]) },
        { id: '02', name: "o'brien — ünïcødé", payload: null },
        { id: '03', name: 'gamma', payload: Buffer.from([0xde, 0xad]) },
        { id: '04', name: 'delta', payload: Buffer.from([0x01]) },
        { id: '05', name: 'epsilon', payload: Buffer.from([0x02]) },
    ];
    const compositePkRows = [
        { guild_id: '100', day: '2026-10-01', calls: 1 },
        { guild_id: '100', day: '2026-10-02', calls: 2 },
        { guild_id: '200', day: '2026-10-01', calls: 3 },
    ];

    const seenTimeouts: Array<number | undefined> = [];
    const seenSelects: string[] = [];
    let released = 0;
    let rolledBack = 0;
    let failOnSecondChunk = false;

    const makePool = (): SqlPool => {
        const client: SqlClient = {
            query: (async (sql: string, values?: unknown[], options?: { timeoutMs?: number }): Promise<QueryResult> => {
                seenTimeouts.push(options?.timeoutMs);
                if (sql.startsWith('SET TRANSACTION') || sql.startsWith('START TRANSACTION') || sql === 'COMMIT') {
                    return { rows: [], rowCount: 0 };
                }
                if (sql === 'ROLLBACK') {
                    rolledBack++;
                    return { rows: [], rowCount: 0 };
                }
                if (sql.includes('information_schema.tables')) {
                    return { rows: [{ name: 'items' }, { name: 'usage_daily' }], rowCount: 2 };
                }
                if (sql === 'SHOW CREATE TABLE `items`') {
                    return { rows: [{ 'Create Table': 'CREATE TABLE `items` (`id` VARCHAR(8) PRIMARY KEY, `name` TEXT, `payload` BLOB, `gen_id` VARCHAR(8) GENERATED ALWAYS AS (`id`) VIRTUAL)' }], rowCount: 1 };
                }
                if (sql === 'SHOW CREATE TABLE `usage_daily`') {
                    return { rows: [{ 'Create Table': 'CREATE TABLE `usage_daily` (`guild_id` VARCHAR(22), `day` DATE, `calls` INT, PRIMARY KEY (`guild_id`, `day`))' }], rowCount: 1 };
                }
                if (sql.includes('information_schema.columns')) {
                    if (values?.[0] === 'items') {
                        return {
                            rows: [
                                { name: 'id', type: 'varchar', gen: '' },
                                { name: 'name', type: 'text', gen: '' },
                                { name: 'payload', type: 'blob', gen: '' },
                                { name: 'gen_id', type: 'varchar', gen: '`id`' },
                            ],
                            rowCount: 4,
                        };
                    }
                    return {
                        rows: [
                            { name: 'guild_id', type: 'varchar', gen: '' },
                            { name: 'day', type: 'date', gen: '' },
                            { name: 'calls', type: 'int', gen: '' },
                        ],
                        rowCount: 3,
                    };
                }
                if (sql.includes('information_schema.key_column_usage')) {
                    if (values?.[0] === 'items') return { rows: [{ name: 'id' }], rowCount: 1 };
                    return { rows: [{ name: 'guild_id' }, { name: 'day' }], rowCount: 2 };
                }
                if (sql.includes('FROM `items`')) {
                    seenSelects.push(sql);
                    if (failOnSecondChunk && values?.length) throw new Error('simulated_mid_stream_failure');
                    const after = values?.[0] as string | undefined;
                    const limit = Number(/LIMIT (\d+)/.exec(sql)?.[1] ?? 500);
                    const slice = singlePkRows.filter(r => !after || r.id > after).slice(0, limit);
                    return {
                        rows: slice.map(r => ({
                            c0: hexUtf8(r.id),
                            c1: hexUtf8(r.name),
                            c2: r.payload ? r.payload.toString('hex').toUpperCase() : null,
                            k0: r.id,
                        })),
                        rowCount: slice.length,
                    };
                }
                if (sql.includes('FROM `usage_daily`')) {
                    seenSelects.push(sql);
                    const [afterGuild, afterDay] = (values ?? []) as [string | undefined, string | undefined];
                    const limit = Number(/LIMIT (\d+)/.exec(sql)?.[1] ?? 500);
                    const slice = compositePkRows
                        .filter(r => !afterGuild || r.guild_id > afterGuild || (r.guild_id === afterGuild && r.day > afterDay!))
                        .slice(0, limit);
                    return {
                        rows: slice.map(r => ({
                            c0: hexUtf8(r.guild_id),
                            c1: hexUtf8(r.day),
                            c2: hexUtf8(String(r.calls)),
                            k0: r.guild_id,
                            k1: r.day,
                        })),
                        rowCount: slice.length,
                    };
                }
                throw new Error(`unexpected query: ${sql}`);
            }) as SqlClient['query'],
            release: () => { released++; },
        };
        return {
            connect: async () => client,
            query: client.query,
            end: async () => { },
        };
    };

    const receipt = await backupMySql(makePool(), dir, 'pre-migration', 2);
    assert.equal(receipt.tables, 2);
    assert.equal(receipt.rows, 8);
    assert.equal(released, 1);
    assert.ok(seenTimeouts.every(ms => ms === BACKUP_QUERY_TIMEOUT_MS), 'every backup query must use dedicated timeout');
    assert.equal(seenSelects.filter(s => s.includes('`items`')).length, 3, '5 rows with chunkSize=2 should take 3 bounded queries');
    assert.equal(seenSelects.filter(s => s.includes('`usage_daily`')).length, 2, '3 rows with chunkSize=2 should take 2 bounded queries');

    const body = await readFile(join(dir, receipt.file), 'utf8');
    assert.equal(createHash('sha256').update(body).digest('hex'), receipt.sha256);
    assert.ok(!body.includes('`gen_id`) VALUES'), 'generated column must not appear in INSERT column list');
    assert.ok(body.includes(`CONVERT(X'${hexUtf8("o'brien — ünïcødé")}' USING utf8mb4), NULL`));
    assert.ok(body.includes("X'00FF'"));
    assert.ok(body.endsWith('\nSET FOREIGN_KEY_CHECKS = 1;\n'));
    assert.equal((await stat(join(dir, receipt.file))).mode & 0o777, 0o600);
    assert.deepEqual(await readdir(dir), [receipt.file]);

    // Mid-stream failure rolls back and leaves zero temporary or partial files behind.
    const failDir = await mkdtemp(join(tmpdir(), 'wave1-backup-fail-'));
    t.after(() => rm(failDir, { recursive: true, force: true }));
    failOnSecondChunk = true;
    await assert.rejects(backupMySql(makePool(), failDir, 'pre-migration', 2), /simulated_mid_stream_failure/);
    assert.equal(rolledBack, 1);
    assert.deepEqual(await readdir(failDir), []);
});

test('release.ts logs a safe warning for corrupt or invalid release.json but stays silent on ENOENT', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'wave1-release-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const errors: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')); };
    t.after(() => { console.error = origError; });

    assert.equal(await loadRelease(dir), null);
    assert.equal(errors.length, 0, 'missing release.json (ENOENT) should not log a warning');

    await writeFile(join(dir, 'release.json'), '{not-json secret=should-not-appear');
    assert.equal(await loadRelease(dir), null);
    assert.equal(errors.length, 1);
    const jsonWarn = JSON.parse(errors[0]!);
    assert.equal(jsonWarn.event, 'release_metadata_warning');
    assert.equal(jsonWarn.reason, 'invalid_json');
    assert.ok(!errors[0]!.includes('should-not-appear'));

    await writeFile(join(dir, 'release.json'), JSON.stringify({ commit: 'not-a-sha', secret: 'hidden-val' }));
    assert.equal(await loadRelease(dir), null);
    assert.equal(errors.length, 2);
    const schemaWarn = JSON.parse(errors[1]!);
    assert.equal(schemaWarn.event, 'release_metadata_warning');
    assert.equal(schemaWarn.reason, 'invalid_schema');
    assert.ok(!errors[1]!.includes('hidden-val'));
});

test('standby botOnline reads durable gateway:<botId> health on both /dashboard and onboarding/context', async t => {
    const f = await httpSetup(t);
    const token = await f.login();
    const onboarding = new Onboarding(f.services);

    // Wire frozen Wave 1 Store Contract method on MemoryStore instance so /dashboard works pre- and post-integration.
    let summaryCalls = 0;
    Object.assign(f.store, {
        dashboardSummary: async () => {
            summaryCalls++;
            return { counts: { images: 1, rules: 0, evaluations: 0, events: 0, successful: 0, suppressedOrFailed: 0 }, recent: [] };
        },
    });

    // Standby replica: local discord.online is false, no durable heartbeat yet -> offline.
    f.discord.online = false;
    const offlineDash = await f.request(`/api/g/${G}/dashboard`, 'GET', undefined, token);
    assert.equal(offlineDash.status, 200);
    assert.equal(offlineDash.data.botOnline, false);
    assert.equal(summaryCalls, 1);
    const offlineCtx = await onboarding.context(G, ADMIN);
    assert.equal(offlineCtx.botOnline, false);
    assert.ok(offlineCtx.blockers.includes('bot_offline'));

    // Fresh leader heartbeat in durable_work -> standby reports botOnline: true.
    await f.store.durable.change('gateway:' + BOT, { id: 'gateway:' + BOT, guild: null, kind: 'health', due: Date.now() + 15000, data: { online: true } }, r => {
        r.data.online = true;
        r.due = Date.now() + 15000;
    });
    const onlineDash = await f.request(`/api/g/${G}/dashboard`, 'GET', undefined, token);
    assert.equal(onlineDash.status, 200);
    assert.equal(onlineDash.data.botOnline, true);
    assert.deepEqual(onlineDash.data.counts, { images: 1, rules: 0, evaluations: 0, events: 0, successful: 0, suppressedOrFailed: 0 });
    const onlineCtx = await onboarding.context(G, ADMIN);
    assert.equal(onlineCtx.botOnline, true);
    assert.ok(!onlineCtx.blockers.includes('bot_offline'));

    // Expired heartbeat -> back to offline.
    await f.store.durable.change('gateway:' + BOT, { id: 'gateway:' + BOT, guild: null, kind: 'health', due: Date.now() - 1000, data: { online: true } }, r => {
        r.data.online = true;
        r.due = Date.now() - 1000;
    });
    assert.equal((await f.request(`/api/g/${G}/dashboard`, 'GET', undefined, token)).data.botOnline, false);
    assert.equal((await onboarding.context(G, ADMIN)).botOnline, false);

    // Non-expired heartbeat with online: false -> offline.
    await f.store.durable.change('gateway:' + BOT, { id: 'gateway:' + BOT, guild: null, kind: 'health', due: Date.now() + 15000, data: { online: false } }, r => {
        r.data.online = false;
        r.due = Date.now() + 15000;
    });
    assert.equal((await f.request(`/api/g/${G}/dashboard`, 'GET', undefined, token)).data.botOnline, false);
    assert.equal((await onboarding.context(G, ADMIN)).botOnline, false);
});

test('PUT /settings calls discord.metadata outside store.withGuild', async t => {
    const f = await httpSetup(t);
    const token = await f.login();

    let inWithGuild = false;
    let metadataCalls = 0;
    let metadataSeenInsideTx = false;
    const origWithGuild = f.store.withGuild.bind(f.store);
    f.store.withGuild = async <T>(guild: string, work: (s: Store) => Promise<T>): Promise<T> => {
        inWithGuild = true;
        try {
            return await origWithGuild(guild, work);
        } finally {
            inWithGuild = false;
        }
    };
    const origMetadata = f.discord.metadata.bind(f.discord);
    f.discord.metadata = async (guild: string) => {
        metadataCalls++;
        if (inWithGuild) metadataSeenInsideTx = true;
        return origMetadata(guild);
    };

    const s = await f.store.getSettings(G);
    const res = await f.request(`/api/g/${G}/settings`, 'PUT', { value: { ...s.value, channels: [CHANNEL] }, revision: s.revision }, token);
    assert.equal(res.status, 200);
    assert.equal(metadataCalls, 1);
    assert.equal(metadataSeenInsideTx, false, 'discord.metadata must execute outside store.withGuild');
});

test('POST/PUT /images validates before writing objects and leaves a shared object to deferred collection on tx failure', async t => {
    const f = await httpSetup(t);
    const token = await f.login();
    let putCalls = 0;
    const origPut = f.objects.put.bind(f.objects);
    f.objects.put = async (guild, img) => { putCalls++; return origPut(guild, img); };

    // Non-existent groupId fails before writing to disk.
    const badGroup = await f.request(`/api/g/${G}/images`, 'POST', { name: 'x', groupId: randomUUID(), enabled: true, base64: PNG.toString('base64') }, token);
    assert.equal(badGroup.status, 404);
    assert.equal(putCalls, 0);

    // Stale revision on PUT fails before writing to disk.
    const stalePut = await f.request(`/api/g/${G}/images/${f.ref.id}`, 'PUT', { name: 'x', groupId: null, enabled: true, revision: 99, base64: PNG.toString('base64') }, token);
    assert.equal(stalePut.status, 409);
    assert.equal(putCalls, 0);

    // Files are shared by content, so a failed upload must not unlink its object: another writer may be
    // about to commit a row for it. Maintenance removes it once it has gone unreferenced for 24 hours.
    const altPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    const origWithGuild = f.store.withGuild.bind(f.store);
    f.store.withGuild = async () => { throw new AppError('revision_conflict', 409); };
    const dir = join(f.objects.root, G);
    const files = async () => (await readdir(dir)).sort();
    const age = async (file: string, hours: number) => {
        const at = new Date(Date.now() - hours * 3600 * 1000);
        await utimes(join(dir, file), at, at);
    };
    const uploadAlt = (name: string) => f.request(`/api/g/${G}/images`, 'POST', { name, groupId: null, enabled: true, base64: altPng.toString('base64') }, token);
    const refFile = f.ref.objectKey.split('/')[1]!;
    const beforeFiles = await files();
    const failedUpload = await uploadAlt('new');
    assert.equal(failedUpload.status, 409);
    assert.equal(putCalls, 1);
    const added = (await files()).filter(file => !beforeFiles.includes(file));
    assert.equal(added.length, 1, 'the failed upload leaves exactly its one object and no temporary file');
    const altFile = added[0]!;
    assert.deepEqual(await files(), [...beforeFiles, altFile].sort());

    // Deferred collection: young orphans stay, old ones go, and a referenced object stays at any age.
    await age(refFile, 30 * 24);
    await age(altFile, 23);
    await runMaintenancePass(f.store, f.objects);
    assert.deepEqual(await files(), [...beforeFiles, altFile].sort());
    await age(altFile, 25);
    await runMaintenancePass(f.store, f.objects);
    assert.deepEqual(await files(), beforeFiles);

    // Uploading duplicate bytes of existing f.ref must NOT delete the pre-existing file on failure.
    const dupFail = await f.request(`/api/g/${G}/images`, 'POST', { name: 'dup', groupId: null, enabled: true, base64: PNG.toString('base64') }, token);
    assert.equal(dupFail.status, 409);
    assert.ok((await files()).includes(refFile));

    // A failed upload of the same new image must not take the object away from the upload that commits.
    f.store.withGuild = async () => {
        f.store.withGuild = origWithGuild;
        const committed = await uploadAlt('committed');
        assert.equal(committed.status, 201);
        throw new AppError('revision_conflict', 409);
    };
    assert.equal((await uploadAlt('failed')).status, 409);
    const rows = (await f.store.all<ReferenceImage>('images', G)).filter(i => i.objectKey === `${G}/${altFile}`);
    assert.deepEqual(rows.map(i => i.name), ['committed']);
    await age(altFile, 30 * 24);
    await runMaintenancePass(f.store, f.objects);
    assert.deepEqual(await files(), [...beforeFiles, altFile].sort(), 'a committed object is never collected');
});

test('GET /events and /actions forward keyset pagination cursors (before, beforeId, q, limit) to store', async t => {
    const f = await httpSetup(t);
    const token = await f.login();
    const recordQueries: unknown[] = [];
    const actionQueries: unknown[] = [];
    const sampleEvent: ModerationEvent = { ...baseRecord(G, randomUUID()), messageId: '100000000000000101', channelId: CHANNEL, userId: ADMIN, ruleId: null, intended: 'review', actual: 'suppressed', reason: 'test', matches: [], reviewStatus: 'open' };
    Object.assign(f.store, {
        pageRecords: async (kind: string, guild: string, query?: unknown) => {
            recordQueries.push({ kind, guild, query });
            return { items: [sampleEvent], nextBefore: '2026-10-15T00:00:00.000Z', nextBeforeId: sampleEvent.id, totalRetained: 42 };
        },
        pageActions: async (guild: string, query?: unknown) => {
            actionQueries.push({ guild, query });
            return { items: [], nextBefore: null, nextBeforeId: null, totalRetained: 0 };
        },
    });

    const ev = await f.request(`/api/g/${G}/events?before=2026-10-16T00:00:00.000Z&beforeId=${sampleEvent.id}&q=test&limit=25`, 'GET', undefined, token);
    assert.equal(ev.status, 200);
    assert.equal(ev.data.nextBefore, '2026-10-15T00:00:00.000Z');
    assert.equal(ev.data.nextBeforeId, sampleEvent.id);
    assert.equal(ev.data.totalRetained, 42);
    assert.deepEqual(recordQueries[0], { kind: 'events', guild: G, query: { before: '2026-10-16T00:00:00.000Z', beforeId: sampleEvent.id, q: 'test', limit: 25 } });

    const act = await f.request(`/api/g/${G}/actions?before=2026-10-16T00:00:00.000Z&beforeId=100000000000000101:user`, 'GET', undefined, token);
    assert.equal(act.status, 200);
    assert.equal(act.data.nextBeforeId, null);
    assert.deepEqual(actionQueries[0], { guild: G, query: { before: '2026-10-16T00:00:00.000Z', beforeId: '100000000000000101:user', limit: 100 } });
});

test('HTTP 5xx logs redacted safeServerError while returning opaque safeError to clients', async t => {
    const f = await httpSetup(t);
    const token = await f.login();
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };
    t.after(() => { console.log = origLog; });

    f.services.credentialStatus = async () => {
        const err = Object.assign(new Error(`db failed mysql://u:${API_KEY}@host/db`), { code: 'ECONNRESET', errno: -104 });
        throw err;
    };
    const res = await f.request(`/api/g/${G}/credentials`, 'GET', undefined, token);
    assert.equal(res.status, 500);
    assert.equal(res.data.error, 'internal_error');
    assert.equal(res.data.driverCode, undefined);
    assert.ok(!res.raw.includes(API_KEY));

    const errorLine = logs.find(l => l.includes('"event":"http_error"'));
    assert.ok(errorLine, 'expected http_error log line');
    const parsed = JSON.parse(errorLine!.replace(/^TYPECHECK_EVENT_V1 /, ''));
    assert.equal(parsed.code, 'internal_error');
    assert.equal(parsed.driverCode, 'ECONNRESET');
    assert.equal(parsed.errno, -104);
    assert.ok(!errorLine!.includes(API_KEY));
});

test('main.ts gates backupMySql on kind=mysql and shutdown awaits HTTP close, tasks, maintenance, leadership, then pool.end', async () => {
    const fakePool = {} as SqlPool;
    const migrateRelease = { commit: 'a'.repeat(40), run: '1-1', migrate: true };
    assert.equal(preMigrationBackupHook(fakePool, 'postgres', '/tmp/obj', migrateRelease), undefined);
    assert.equal(preMigrationBackupHook(fakePool, 'mysql', '/tmp/obj', { ...migrateRelease, migrate: false }), undefined);
    assert.equal(typeof preMigrationBackupHook(fakePool, 'mysql', '/tmp/obj', migrateRelease), 'function');

    const order: string[] = [];
    let releaseMaint!: () => void;
    const inflightMaint = new Promise<void>(r => { releaseMaint = r; });
    const exitCodes: number[] = [];
    const shutdown = createShutdown({
        http: {
            close: cb => {
                order.push('http.close.start');
                setTimeout(() => { order.push('http.close.done'); cb(); }, 10);
            },
            closeIdleConnections: () => { order.push('http.closeIdleConnections'); },
        },
        drainTasks: async () => { order.push('drainTasks'); },
        activeMaintenance: () => inflightMaint.then(() => { order.push('maintenance.done'); }),
        clearMaintenance: () => { order.push('clearMaintenance'); },
        leadership: { stop: async () => { order.push('leadership.stop'); } },
        pool: { end: async () => { order.push('pool.end'); } },
        exit: code => { exitCodes.push(code); },
    });

    const p = shutdown();
    setTimeout(() => releaseMaint(), 20);
    const code = await p;
    assert.equal(code, 0);
    assert.deepEqual(exitCodes, [0]);
    assert.deepEqual(order, [
        'clearMaintenance',
        'http.close.start',
        'http.closeIdleConnections',
        'http.close.done',
        'drainTasks',
        'maintenance.done',
        'leadership.stop',
        'pool.end',
    ]);

    // Errors during drain still stop leadership, close pool, report error, and exit with 1.
    const reported: string[] = [];
    const failExit: number[] = [];
    const failShutdown = createShutdown({
        http: { close: cb => cb(new Error('close_failed')) },
        clearMaintenance: () => { },
        leadership: { stop: async () => { reported.push('leadership_stopped'); } },
        pool: { end: async () => { reported.push('pool_ended'); } },
        onError: ctx => { reported.push(ctx); },
        exit: c => { failExit.push(c); },
    });
    assert.equal(await failShutdown(), 1);
    assert.deepEqual(failExit, [1]);
    assert.deepEqual(reported, ['shutdown_drain_failed', 'leadership_stopped', 'pool_ended']);
});
