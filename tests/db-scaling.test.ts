import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppError, baseRecord, type ModerationEvent } from '../shared/domain.js';
import { createHttp } from '../server/http.js';
import { PostgresStore, type SqlClient, type SqlPool, type QueryResult } from '../server/postgres.js';
import { MySqlStore } from '../server/mysql.js';
import type { MySqlPool } from '../server/mysql-pool.js';
import { backupMySql, preMigrationBackup } from '../server/backup.js';
import { gracefulShutdown } from '../server/shutdown.js';
import { logKey, logSearchPage, type LogCursor } from '../server/store.js';
import { MemoryStore } from './memory.js';
import { errorCause, safeError } from '../server/security.js';
import { fixture, G, BOT } from './helpers.js';

const ORIGIN = 'http://localhost:3000';
async function setup(t: TestContext) {
    const f = await fixture(t);
    const config = { port: 3000, production: false, publicOrigin: ORIGIN, clientId: G, clientSecret: 'fake-secret', botToken: 'fake-token', databaseUrl: 'not-used', masterKey: 'not-used', objectDir: 'not-used', model: 'jev-1.14.0', apiOnly: true };
    const server = createHttp(f.services, config);
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    t.after(() => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }));
    const request = async (path: string, session?: string) => {
        const response = await fetch(base + path, { headers: { Origin: ORIGIN, ...(session ? { Authorization: `Bearer ${session}` } : {}) } });
        const raw = await response.text();
        let data: any;
        try { data = JSON.parse(raw); } catch { data = raw; }
        return { status: response.status, data, raw };
    };
    const start = await fetch(base + '/api/auth/start', { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json' }, body: '{}' }).then(r => r.json()) as { nonce: string };
    const login = await fetch(base + '/api/auth/exchange', { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json' }, body: JSON.stringify({ code: 'admin-code', nonce: start.nonce, guildId: G }) }).then(r => r.json()) as { sessionToken: string };
    await server.drain();
    return { ...f, server, request, token: login.sessionToken };
}
function event(createdAt: string, actual = 'timeout:success', n = 0): ModerationEvent {
    return { ...baseRecord(G, randomUUID()), createdAt, updatedAt: createdAt, messageId: String(100000000000000500n + BigInt(n)), channelId: '100000000000000021', userId: '100000000000000013', ruleId: null, intended: 'timeout', actual, reason: 'test', matches: [], reviewStatus: 'open' } as ModerationEvent;
}

test('log pages never skip records that share a millisecond and keep the legacy cursor', async t => {
    const f = await setup(t), same = '2026-12-01T10:00:00.000Z';
    for (let i = 0; i < 150; i++) await f.store.put('events', event(same, 'timeout:success', i), 0);
    for (let i = 0; i < 30; i++) await f.store.put('events', event('2026-12-01T09:00:00.000Z', 'timeout:failed', 200 + i), 0);
    const seen = new Set<string>();
    let path = `/api/g/${G}/events`, pages = 0;
    for (;;) {
        const r = await f.request(path, f.token);
        assert.equal(r.status, 200);
        assert.equal(r.data.totalRetained, 180);
        for (const item of r.data.items) seen.add(item.id);
        pages++;
        if (!r.data.nextBefore) { assert.equal(r.data.nextBeforeId, null); break; }
        path = `/api/g/${G}/events?` + new URLSearchParams({ before: r.data.nextBefore, beforeId: r.data.nextBeforeId });
    }
    assert.equal(pages, 2);
    assert.equal(seen.size, 180);
    // A cursor without beforeId keeps the older strict boundary.
    const legacy = await f.request(`/api/g/${G}/events?before=${encodeURIComponent(same)}`, f.token);
    assert.equal(legacy.data.items.length, 30);
    assert.ok(legacy.data.items.every((e: ModerationEvent) => e.createdAt < same));
    for (const bad of ['before=yesterday', `beforeId=${randomUUID()}`, `before=${encodeURIComponent(same)}&beforeId=not-a-uuid`])
        assert.equal((await f.request(`/api/g/${G}/events?${bad}`, f.token)).data.error, 'invalid_log_cursor');
});

test('log search reads bounded batches and still finds matches beyond the first batch', async t => {
    const f = await setup(t);
    for (let i = 0; i < 620; i++) await f.store.put('events', event(new Date(Date.UTC(2026, 11, 1, 0, 0, i)).toISOString(), i < 3 ? 'ban:needle' : 'timeout:success', i), 0);
    const r = await f.request(`/api/g/${G}/events?q=NEEDLE`, f.token);
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.items.map((e: ModerationEvent) => e.actual), ['ban:needle', 'ban:needle', 'ban:needle']);
    assert.equal(r.data.nextBefore, null);
    assert.equal(r.data.totalRetained, 620);
});

test('log search stops at its scan limit and the cursor walks every row once', async () => {
    const store = new MemoryStore(), limits = { page: 5, batch: 4, scan: 10 };
    // 37 rows over 4 timestamps (so cursors land inside runs of equal createdAt); every 4th matches.
    const rows = Array.from({ length: 37 }, (_, i) => event(`2026-12-01T10:00:0${i % 4}.000Z`, i % 4 === 1 ? 'ban:needle' : 'timeout:success', i));
    for (const r of rows) await store.put('events', r, 0);
    const order = (await store.logPage('events', G, 1000, null)).map(logKey);
    const calls: number[] = [], logPage = store.logPage.bind(store);
    store.logPage = async (...args) => { calls.push(args[2]); return logPage(...args); };
    // No matches: each request reads at most 10 rows and returns no items and a cursor at the last row read.
    let cursor: LogCursor | null = null, requests = 0;
    for (;;) {
        calls.length = 0;
        const page = await logSearchPage(store, 'events', G, 'nothing-matches', cursor, limits);
        requests++;
        assert.deepEqual(page.items, []);
        assert.ok(calls.reduce((a, b) => a + b, 0) <= 10 && calls.length <= 3);
        if (!page.next) break;
        assert.equal(page.next.beforeId, order[Math.min(requests * 10, 37) - 1]);
        cursor = page.next;
    }
    assert.equal(requests, 4);
    // Some matches: paging collects exactly the matching rows, in order, with no duplicate or gap.
    const expected = order.filter(id => rows.find(r => r.id === id)!.actual === 'ban:needle');
    const seen: string[] = [];
    let short = 0;
    cursor = null;
    for (let i = 0; i < 20; i++) {
        const page = await logSearchPage(store, 'events', G, 'needle', cursor, limits);
        seen.push(...page.items.map(logKey));
        assert.ok(page.items.length <= 5);
        if (page.next && page.items.length < 5) short++;
        if (!page.next) break;
        cursor = page.next;
    }
    assert.deepEqual(seen, expected);
    assert.ok(short > 0);
    // Without q a page is one query of page + 1 rows.
    calls.length = 0;
    const plain = await logSearchPage(store, 'events', G, '', null, limits);
    assert.deepEqual(calls, [6]);
    assert.deepEqual(plain.items.map(logKey), order.slice(0, 5));
    assert.equal(plain.next?.beforeId, order[4]);
});

test('a log search with no matches in 5,000 rows returns an empty page with a cursor', async t => {
    const f = await setup(t);
    for (let i = 0; i < 5200; i++) await f.store.put('events', event(new Date(Date.UTC(2026, 10, 1, 0, 0, i)).toISOString(), i < 2 ? 'ban:needle' : 'timeout:success', i), 0);
    let calls = 0;
    const logPage = f.store.logPage.bind(f.store);
    f.store.logPage = async (...args) => { calls++; return logPage(...args); };
    const first = await f.request(`/api/g/${G}/events?q=needle`, f.token);
    assert.equal(first.status, 200);
    assert.deepEqual(first.data.items, []);
    assert.ok(first.data.nextBefore && first.data.nextBeforeId);
    assert.equal(calls, 5);
    // The cursor is the 5,000th newest row; the next request finds the two oldest matches and ends.
    // An upper-case beforeId is read the same way.
    assert.equal(first.data.nextBefore, new Date(Date.UTC(2026, 10, 1, 0, 0, 200)).toISOString());
    const second = await f.request(`/api/g/${G}/events?` + new URLSearchParams({ q: 'needle', before: first.data.nextBefore, beforeId: first.data.nextBeforeId.toUpperCase() }), f.token);
    assert.equal(second.status, 200);
    assert.deepEqual(second.data.items.map((e: ModerationEvent) => e.messageId), ['100000000000000501', '100000000000000500']);
    assert.equal(second.data.nextBefore, null);
    assert.equal(second.data.totalRetained, 5200);
});

test('action ledger pages use messageId:slot as the tie-breaker', async t => {
    const f = await setup(t), at = '2026-12-01T10:00:00.000Z';
    for (let i = 0; i < 60; i++) for (const slot of ['delete', 'user'])
        await f.store.beginAction({ guildId: G, messageId: String(100000000000000600n + BigInt(i)), slot, action: slot === 'delete' ? 'delete' : 'timeout', status: 'success', detail: '', createdAt: at });
    const first = await f.request(`/api/g/${G}/actions`, f.token);
    assert.equal(first.data.items.length, 100);
    assert.match(first.data.nextBeforeId, /^\d+:(delete|user)$/);
    const second = await f.request(`/api/g/${G}/actions?` + new URLSearchParams({ before: first.data.nextBefore, beforeId: first.data.nextBeforeId }), f.token);
    const keys = new Set([...first.data.items, ...second.data.items].map((a: { messageId: string; slot: string }) => a.messageId + ':' + a.slot));
    assert.equal(keys.size, 120);
    assert.equal((await f.request(`/api/g/${G}/actions?before=${encodeURIComponent(at)}&beforeId=${randomUUID()}`, f.token)).data.error, 'invalid_log_cursor');
});

test('dashboard counts come from the summary and a standby reads the durable gateway heartbeat', async t => {
    const f = await setup(t);
    await f.store.put('events', event('2026-12-01T10:00:00.000Z', 'timeout:success'), 0);
    await f.store.put('events', event('2026-12-01T10:00:01.000Z', 'suppressed'), 0);
    for (let i = 0; i < 12; i++) await f.store.put('events', event(`2026-12-01T10:01:${String(i).padStart(2, '0')}.000Z`, 'delete:success'), 0);
    const r = await f.request(`/api/g/${G}/dashboard`, f.token);
    assert.equal(r.status, 200);
    assert.deepEqual({ ...r.data.counts }, { images: 1, rules: 0, evaluations: 0, events: 14, successful: 13, suppressedOrFailed: 1 });
    assert.equal(r.data.recent.length, 10);
    assert.equal(r.data.botOnline, true);
    // A standby has no gateway of its own: it reports the leader's live heartbeat, and offline once it expires.
    f.discord.online = false;
    assert.equal((await f.request(`/api/g/${G}/dashboard`, f.token)).data.botOnline, false);
    await f.store.durable.change('gateway:' + BOT, { id: 'gateway:' + BOT, guild: null, kind: 'health', due: 0, data: {} }, row => { row.data.online = true; row.due = Date.now() + 15000; });
    assert.equal((await f.request(`/api/g/${G}/dashboard`, f.token)).data.botOnline, true);
    const context = await f.request(`/api/g/${G}/onboarding/context`, f.token);
    assert.equal(context.data.botOnline, true);
    assert.ok(!context.data.blockers.includes('bot_offline'));
    await f.store.durable.change('gateway:' + BOT, { id: 'gateway:' + BOT, guild: null, kind: 'health', due: 0, data: {} }, row => { row.due = Date.now() - 1; });
    assert.equal((await f.request(`/api/g/${G}/dashboard`, f.token)).data.botOnline, false);
    assert.ok((await f.request(`/api/g/${G}/onboarding/context`, f.token)).data.blockers.includes('bot_offline'));
});

test('event export reads keyset batches and exports every row once', async t => {
    const f = await setup(t), same = '2026-12-01T10:00:00.000Z';
    for (let i = 0; i < 1100; i++) await f.store.put('events', event(i < 520 ? same : new Date(Date.UTC(2026, 10, 1, 0, 0, i)).toISOString(), 'timeout:success', i), 0);
    const csv = await f.request(`/api/g/${G}/events/export`, f.token);
    assert.equal(csv.status, 200);
    const lines = csv.raw.split('\r\n');
    assert.equal(lines.length, 1101);
    assert.equal(new Set(lines.slice(1).map(l => l.split(',')[3])).size, 1100);
    const audit = (await f.store.all<{ event: string; detail: { rows: number } } & import('../shared/domain.js').RecordBase>('audit', G)).find(a => a.event === 'logs.exported');
    assert.equal(audit?.detail.rows, 1100);
});

// A scripted SQL connection that records each statement and its values.
function fakeSql(answer: (sql: string, values: unknown[]) => QueryResult = () => ({ rows: [], rowCount: 0 })) {
    const log: { sql: string; values: unknown[] }[] = [];
    const client: SqlClient = { async query(sql: string, values: unknown[] = []) { log.push({ sql, values }); return answer(sql, values); }, release() { } };
    const pool = { ...client, connect: async () => client, end: async () => { } } as SqlPool & MySqlPool;
    return { pool, log };
}
const stores = [['PostgreSQL', (p: SqlPool) => new PostgresStore(p)], ['MySQL', (p: SqlPool) => new MySqlStore(p as MySqlPool)]] as const;
for (const [name, make] of stores) {
    test(`${name} log pages are bounded keyset queries`, async () => {
        const f = fakeSql();
        const store = make(f.pool), id = randomUUID(), at = '2026-12-01T10:00:00.000Z';
        await store.logPage('events', G, 101, null);
        await store.logPage('events', G, 101, { before: at, beforeId: null });
        await store.logPage('evaluations', G, 500, { before: at, beforeId: id });
        await store.logPage('actions', G, 101, { before: at, beforeId: '100000000000000600:user' });
        await store.latest('events', G, 10);
        const [plain, legacy, keyset, actions, latest] = f.log;
        for (const q of f.log) { assert.match(q.sql, /LIMIT \d+$/); assert.doesNotMatch(q.sql, /LIMIT (0|[1-9]\d{3,})$/); }
        assert.deepEqual(plain!.values, [G]);
        assert.match(plain!.sql, /ORDER BY .*createdAt.* DESC,id DESC LIMIT 101$/);
        assert.deepEqual(legacy!.values, [G, at]);
        assert.doesNotMatch(legacy!.sql, / OR /);
        assert.match(keyset!.sql, /FROM image_evaluations WHERE guild_id=.*createdAt.*<.* OR \(.*createdAt.*=.* AND id<.*LIMIT 500$/);
        assert.deepEqual(keyset!.values.filter(v => v === id), [id]);
        assert.match(actions!.sql, /FROM action_ledger WHERE guild_id=.* AND \(.*created_at.*<.* OR .*message_id.*<.* OR .*slot.*<.*ORDER BY .*created_at.* DESC,message_id.* DESC,slot.* DESC LIMIT 101$/);
        assert.ok(actions!.values.includes('100000000000000600') && actions!.values.includes('user'));
        assert.match(latest!.sql, /ORDER BY updated_at DESC,id LIMIT 10$/);
    });
    test(`${name} log counts and dashboard summary are single COUNT queries`, async () => {
        const f = fakeSql(sql => ({ rows: [sql.includes('AS evaluations') ? { evaluations: '4', events: '9', successful: '7' } : { n: '12' }], rowCount: 1 }));
        const store = make(f.pool);
        assert.deepEqual(await store.logSummary(G), { evaluations: 4, events: 9, successful: 7 });
        assert.equal(await store.logCount('actions', G), 12);
        assert.equal(await store.logCount('audit', G), 12);
        assert.equal(f.log.length, 3);
        assert.match(f.log[0]!.sql, /:success/);
        assert.match(f.log[1]!.sql, /FROM action_ledger WHERE guild_id/);
        assert.match(f.log[2]!.sql, /FROM audit_events WHERE guild_id/);
        assert.ok(f.log.every(q => /count\(\*\)/i.test(q.sql) && !/SELECT data/.test(q.sql)));
    });
    test(`${name} maintenance keeps scans that have not finished`, async () => {
        const f = fakeSql(() => ({ rows: [], rowCount: 0 }));
        await make(f.pool).maintenance();
        const prune = f.log.find(q => /DELETE .*durable_work d .*logRetentionDays/.test(q.sql));
        assert.ok(prune);
        assert.match(prune.sql, /AND NOT \(d\.kind='scan' AND COALESCE\(.*status.*,''\) NOT IN \('completed','completed_with_gaps','cancelled','failed'\)\)/);
    });
}

test('MySQL backup streams primary-key chunks into a file whose hash matches the receipt', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'backup-chunks-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const hex = (s: string) => Buffer.from(s).toString('hex').toUpperCase();
    // Five rows of a table with a two-column primary key, served by keyset.
    const rows = ([['1', 'a'], ['1', 'b'], ['2', 'a'], ['3', 'a'], ['3', 'c']] as [string, string][]).map(([a, b]) => ({ a, b }));
    const f = fakeSql((sql, values) => {
        if (sql.includes('information_schema.tables')) return { rows: [{ name: 'pairs' }], rowCount: 1 };
        if (sql.startsWith('SHOW CREATE TABLE')) return { rows: [{ 'Create Table': 'CREATE TABLE `pairs` (...)' }], rowCount: 1 };
        if (sql.includes('information_schema.columns')) return { rows: [{ name: 'a', type: 'varchar' }, { name: 'b', type: 'varbinary' }], rowCount: 2 };
        if (sql.includes('key_column_usage')) return { rows: [{ name: 'a' }, { name: 'b' }], rowCount: 2 };
        if (sql.startsWith('SELECT HEX')) {
            const limit = Number(/LIMIT (\d+)$/.exec(sql)![1]);
            const [a, , b] = values as string[];
            const page = rows.filter(r => !values.length || r.a > a! || (r.a === a && r.b > b!)).slice(0, limit);
            return { rows: page.map(r => ({ c0: hex(r.a), c1: hex(r.b), k0: r.a, k1: r.b })), rowCount: page.length };
        }
        return { rows: [], rowCount: 0 };
    });
    const receipt = await backupMySql(f.pool, dir, 'pre-migration', 2);
    const selects = f.log.filter(q => q.sql.startsWith('SELECT HEX'));
    assert.equal(selects.length, 3);
    assert.deepEqual(selects.map(q => q.values), [[], ['1', '1', 'b'], ['3', '3', 'a']]);
    assert.match(selects[1]!.sql, /WHERE `a`>\? OR \(`a`=\? AND \(`b`>\?\)\) ORDER BY `a`, `b` LIMIT 2$/);
    assert.equal(receipt.rows, 5);
    assert.equal(receipt.tables, 1);
    const body = await readFile(join(dir, receipt.file));
    assert.equal(createHash('sha256').update(body).digest('hex'), receipt.sha256);
    const text = body.toString('utf8');
    assert.ok(text.startsWith('-- TypeCheck database backup\n'));
    assert.ok(text.endsWith('\nSET FOREIGN_KEY_CHECKS = 1;\n'));
    assert.equal(text.match(/^INSERT INTO `pairs` \(`a`, `b`\) VALUES \(CONVERT\(X'[0-9A-F]+' USING utf8mb4\), X'[0-9A-F]+'\);$/gm)?.length, 5);
    assert.deepEqual(await readdir(dir), [receipt.file]);
    assert.ok(f.log.some(q => q.sql === 'COMMIT'));
});

test('a failed MySQL backup leaves no file behind', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'backup-fail-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const f = fakeSql(sql => { if (sql.includes('information_schema.tables')) throw Object.assign(new Error('gone'), { code: 'PROTOCOL_CONNECTION_LOST' }); return { rows: [], rowCount: 0 }; });
    await assert.rejects(backupMySql(f.pool, dir, 'pre-migration'), /gone/);
    assert.deepEqual(await readdir(dir), []);
    assert.ok(f.log.some(q => q.sql === 'ROLLBACK'));
});

test('the pre-migration backup hook is MySQL only', () => {
    const { pool } = fakeSql();
    assert.equal(typeof preMigrationBackup('mysql', { migrate: true }, pool, '/unused'), 'function');
    assert.equal(preMigrationBackup('postgres', { migrate: true }, pool, '/unused'), undefined);
    assert.equal(preMigrationBackup('mysql', { migrate: false }, pool, '/unused'), undefined);
    assert.equal(preMigrationBackup('mysql', null, pool, '/unused'), undefined);
});

test('graceful shutdown closes the pool only after requests, the worker and background work finish', async () => {
    const order: string[] = [];
    let finishRequest!: () => void, finishWork!: () => void;
    const requestDone = new Promise<void>(r => { finishRequest = r; }), workDone = new Promise<void>(r => { finishWork = r; });
    const reports: string[] = [];
    const done = gracefulShutdown({
        http: { close: cb => { order.push('close'); void requestDone.then(() => { order.push('closed'); cb?.(); }); }, closeIdleConnections: () => { order.push('idle'); } },
        leadership: { stop: async () => { order.push('leadership'); } },
        pending: () => [workDone.then(() => { order.push('work'); }), null],
        pool: { end: async () => { order.push('pool'); } },
        report: code => reports.push(code)
    });
    await new Promise(r => setImmediate(r));
    assert.ok(!order.includes('pool'));
    finishWork(); await new Promise(r => setImmediate(r));
    assert.ok(!order.includes('pool'));
    finishRequest();
    assert.equal(await done, true);
    assert.deepEqual(order.slice(0, 3), ['close', 'idle', 'leadership']);
    assert.equal(order.at(-1), 'pool');
    assert.ok(order.indexOf('closed') < order.indexOf('pool') && order.indexOf('work') < order.indexOf('pool'));
    assert.deepEqual(reports, []);
});

test('graceful shutdown cuts off a request that outlasts the grace period, then closes the pool', async () => {
    const order: string[] = [];
    let closeDone: ((error?: Error) => void) | undefined;
    const clean = await gracefulShutdown({
        http: { close: cb => { order.push('close'); closeDone = cb; }, closeIdleConnections: () => { order.push('idle'); }, closeAllConnections: () => { order.push('all'); closeDone?.(); } },
        leadership: { stop: async () => { order.push('leadership'); } },
        pending: () => [],
        pool: { end: async () => { order.push('pool'); } },
        report: code => order.push('report:' + code),
        graceMs: 20
    });
    assert.equal(clean, true);
    assert.deepEqual(order, ['close', 'idle', 'leadership', 'all', 'pool']);
});

test('graceful shutdown reports each failure with its cause and still closes the pool', async () => {
    const reports: [string, string | undefined][] = [];
    let ended = false;
    const clean = await gracefulShutdown({
        http: { close: cb => { cb?.(Object.assign(new Error('not running'), { code: 'ERR_SERVER_NOT_RUNNING' })); } },
        leadership: { stop: async () => { throw new AppError('worker_leadership_lost', 503); } },
        pending: () => [Promise.reject(new TypeError('boom'))],
        pool: { end: async () => { ended = true; } },
        report: (code, cause) => reports.push([code, cause])
    });
    assert.equal(clean, false);
    assert.ok(ended);
    assert.deepEqual(reports.sort(), [['background_work:internal_error', 'TypeError'], ['http_close:internal_error', 'ERR_SERVER_NOT_RUNNING'], ['leadership_stop:worker_leadership_lost', undefined]]);
});

test('server logs keep a safe driver or OS code while clients still get an opaque code', async t => {
    assert.equal(errorCause(new AppError('revision_conflict', 409)), undefined);
    assert.equal(errorCause(Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:3306 password=secret'), { code: 'ECONNREFUSED' })), 'ECONNREFUSED');
    assert.equal(errorCause(Object.assign(new Error('x'), { code: '40001' })), '40001');
    assert.equal(errorCause(Object.assign(new Error('x'), { code: 'bad code; drop table' })), 'Error');
    assert.equal(errorCause(new RangeError('x')), 'RangeError');
    assert.equal(errorCause({ code: 42 }), undefined);
    assert.equal(errorCause(null), undefined);
    assert.equal(safeError(Object.assign(new Error('x'), { code: 'ECONNRESET' })), 'internal_error');
    // The HTTP error log carries the cause; the reply does not.
    const f = await setup(t);
    const lines: string[] = [], original = console.log;
    console.log = (line: string) => { lines.push(line); };
    t.after(() => { console.log = original; });
    f.store.logSummary = async () => { throw Object.assign(new Error('Connection lost: user=admin'), { code: 'PROTOCOL_CONNECTION_LOST' }); };
    const r = await f.request(`/api/g/${G}/dashboard`, f.token);
    console.log = original;
    assert.equal(r.status, 500);
    assert.equal(r.data.error, 'internal_error');
    assert.ok(!r.raw.includes('PROTOCOL_CONNECTION_LOST'));
    const logged = lines.map(l => /^TYPECHECK_EVENT_V1 (.*)$/.exec(l)?.[1]).filter(Boolean).map(l => JSON.parse(l!)).find(e => e.event === 'http_error');
    assert.equal(logged?.cause, 'PROTOCOL_CONNECTION_LOST');
    assert.ok(!JSON.stringify(logged).includes('admin'));
});
