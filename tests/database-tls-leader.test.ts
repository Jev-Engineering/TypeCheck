import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import type { PeerCertificate } from 'node:tls';
import { PostgresStore, openPool, poolOptions, type QueryResult, type SqlClient, type SqlPool } from '../server/postgres.js';
import { MySqlStore } from '../server/mysql.js';
import { openDatabase, migrateDatabase, assertMigrated, MIGRATIONS } from '../server/database.js';
import { SqlDurable } from '../server/durable.js';
import { SqlAnalytics } from '../server/usage-sql.js';
import type { MySqlPool } from '../server/mysql-pool.js';
import type { AnalyticsQuery } from '../shared/analytics.js';
import type { Store } from '../server/store.js';
import { G } from './helpers.js';

const none: QueryResult = { rows: [], rowCount: 0 };
// A scripted connection: `answer` returns rows for a statement, or an Error to throw.
function fakeSql(answer: (sql: string, values?: unknown[]) => QueryResult | Error | Promise<QueryResult> = () => none) {
    const log: string[] = [], released: (boolean | undefined)[] = [], listeners = new Map<string, Set<() => void>>();
    let destroyed = 0;
    const client: SqlClient & { destroy(): void; emit(event: string): void; listening(event: string): number } = {
        async query(sql: string, values?: unknown[]) { log.push(sql); const r = await answer(sql, values); if (r instanceof Error) throw r; return r; },
        release(discard?: boolean) { released.push(discard); },
        destroy() { destroyed++; },
        on(event, listener) { (listeners.get(event) ?? listeners.set(event, new Set()).get(event)!).add(listener); },
        removeListener(event, listener) { listeners.get(event)?.delete(listener); },
        emit(event) { for (const l of [...listeners.get(event) ?? []]) l(); },
        listening(event) { return listeners.get(event)?.size ?? 0; }
    };
    const pool = { query: client.query, connect: async () => client, end: async () => { } } as SqlPool & MySqlPool;
    return { pool, client, log, released, get destroyed() { return destroyed; } };
}
const held = (sql: string) => sql.includes('pg_locks');

// --- PostgreSQL TLS (DB_SSL / DB_SSL_CA) ---
test('PostgreSQL pool enables keepalive and leaves TLS off unless DB_SSL is set', () => {
    const o = poolOptions('postgres://u:p@db.example:5432/app');
    assert.equal(o.keepAlive, true);
    assert.equal(o.ssl, undefined);
});
test('PostgreSQL DB_SSL verifies the chain against DB_SSL_CA and the identity against the URL host', () => {
    const ssl = poolOptions('postgres://u:p@db.example:5432/app', { ca: 'PEM-CA' }).ssl as { ca?: string; rejectUnauthorized: boolean; checkServerIdentity(host: string, cert: PeerCertificate): Error | undefined };
    assert.equal(ssl.ca, 'PEM-CA');
    assert.equal(ssl.rejectUnauthorized, true);
    const cert = (name: string) => ({ subject: { CN: name }, subjectaltname: `DNS:${name}` }) as unknown as PeerCertificate;
    // The host argument pg passes is ignored: the URL host is what must match.
    assert.equal(ssl.checkServerIdentity('attacker.example', cert('db.example')), undefined);
    assert.ok(ssl.checkServerIdentity('db.example', cert('attacker.example')) instanceof Error);
    const ip = poolOptions('postgres://u:p@127.0.0.1:5432/app', {}).ssl as typeof ssl;
    assert.equal('ca' in ip, false); assert.equal(ip.rejectUnauthorized, true);
    assert.equal(ip.checkServerIdentity('x', { subject: {}, subjectaltname: 'IP Address:127.0.0.1' } as unknown as PeerCertificate), undefined);
    assert.ok(ip.checkServerIdentity('127.0.0.1', { subject: {}, subjectaltname: 'IP Address:127.0.0.2' } as unknown as PeerCertificate) instanceof Error);
});
test('PostgreSQL DB_SSL refuses URL TLS parameters that could weaken or disable it', () => {
    for (const query of ['sslmode=disable', 'sslmode=no-verify', 'ssl=0', 'sslrootcert=/tmp/x', 'sslnegotiation=postgres'])
        assert.throws(() => poolOptions(`postgres://u:p@db.example/app?${query}`, { ca: 'PEM-CA' }), /postgres_url_ssl_options_conflict/);
    // Without DB_SSL the URL keeps working as before.
    assert.equal(poolOptions('postgres://u:p@db.example/app?sslmode=require').ssl, undefined);
});
test('openDatabase passes DB_SSL settings to the PostgreSQL pool', async () => {
    const { pool, kind } = await openDatabase('postgresql://u:p@127.0.0.1:1/app', undefined, { ca: 'PEM-CA' });
    try {
        assert.equal(kind, 'postgres');
        const ssl = (pool as unknown as { options: { ssl: { ca: string; rejectUnauthorized: boolean }; keepAlive: boolean } }).options;
        assert.equal(ssl.ssl.ca, 'PEM-CA'); assert.equal(ssl.ssl.rejectUnauthorized, true); assert.equal(ssl.keepAlive, true);
    } finally { await pool.end(); }
});
// A fake server that records the client's first protocol message, then answers 'N' to a TLS request.
async function firstMessage(tls?: { ca?: string }) {
    let first: Buffer | undefined;
    const sockets = new Set<Socket>();
    const server = createServer(s => { sockets.add(s); s.once('data', d => { first = d; if (d.readUInt32BE(4) === 80877103) s.write('N'); else s.destroy(); }); });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const pool = await openPool(`postgres://u:p@127.0.0.1:${port}/app`, tls);
    try { return { error: await pool.query('SELECT 1').then(() => null, (e: Error) => e), code: first?.readUInt32BE(4) }; }
    finally { await pool.end(); for (const s of sockets) s.destroy(); await new Promise(r => server.close(r)); }
}
test('PostgreSQL with DB_SSL asks for TLS first and never falls back to plaintext', async () => {
    const secure = await firstMessage({ ca: 'PEM-CA' });
    assert.equal(secure.code, 80877103);
    assert.match(String(secure.error?.message), /does not support SSL/);
    const plain = await firstMessage();
    assert.equal(plain.code, 196608);
});

// --- PostgreSQL leader election ---
test('PostgreSQL standby returns its connection to the pool', async () => {
    const f = fakeSql(sql => sql.includes('pg_try_advisory_lock') ? { rows: [{ locked: false }], rowCount: 1 } : none);
    assert.equal(await new PostgresStore(f.pool).acquireLeader(), null);
    assert.deepEqual(f.released, [undefined]);
});
test('PostgreSQL leader discards the lock connection when crash recovery fails', async () => {
    const f = fakeSql(sql => sql.includes('pg_try_advisory_lock') ? { rows: [{ locked: true }], rowCount: 1 } : sql.startsWith('UPDATE action_ledger') ? new Error('recovery_failed') : none);
    let lost = 0;
    await assert.rejects(new PostgresStore(f.pool).acquireLeader(() => { lost++; }), /recovery_failed/);
    // Discarding ends the session, which frees the advisory lock for another replica.
    assert.deepEqual(f.released, [true]); assert.equal(lost, 0);
    f.client.emit('error'); assert.equal(lost, 0); assert.deepEqual(f.released, [true]);
});
test('PostgreSQL leader release unlocks and pools the connection, or discards it when unlock fails', async () => {
    const ok = fakeSql(sql => sql.includes('pg_try_advisory_lock') ? { rows: [{ locked: true }], rowCount: 1 } : none);
    const release = await new PostgresStore(ok.pool).acquireLeader();
    assert.ok(release); await release(); await release();
    assert.deepEqual(ok.released, [false]); assert.equal(ok.client.listening('error'), 0);
    assert.equal(ok.log.filter(s => s.includes('pg_advisory_unlock')).length, 1);
    const bad = fakeSql(sql => sql.includes('pg_try_advisory_lock') ? { rows: [{ locked: true }], rowCount: 1 } : sql.includes('pg_advisory_unlock') ? new Error('connection_lost') : none);
    const failing = await new PostgresStore(bad.pool).acquireLeader();
    await assert.rejects(failing!(), /connection_lost/);
    assert.deepEqual(bad.released, [true]);
});
test('PostgreSQL leader heartbeat keeps a healthy lock and reports a lost one once', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let owned = true, lost = 0;
    const f = fakeSql(sql => sql.includes('pg_try_advisory_lock') ? { rows: [{ locked: true }], rowCount: 1 } : held(sql) ? (owned ? { rows: [{}], rowCount: 1 } : none) : none);
    const release = await new PostgresStore(f.pool).acquireLeader(() => { lost++; });
    assert.ok(release);
    for (let i = 0; i < 3; i++) { t.mock.timers.tick(5000); await new Promise(r => setImmediate(r)); }
    assert.equal(f.log.filter(held).length, 3); assert.equal(lost, 0); assert.deepEqual(f.released, []);
    owned = false;
    t.mock.timers.tick(5000); await new Promise(r => setImmediate(r));
    assert.equal(lost, 1); assert.deepEqual(f.released, [true]);
    t.mock.timers.tick(20000); await new Promise(r => setImmediate(r));
    f.client.emit('end');
    await release();
    assert.equal(lost, 1); assert.equal(f.log.filter(held).length, 4); assert.deepEqual(f.released, [true]);
    assert.equal(f.log.some(s => s.includes('pg_advisory_unlock')), false);
});
test('PostgreSQL leader treats an unanswered or failed heartbeat and connection errors as loss', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const locked = (heartbeat: () => QueryResult | Error | Promise<QueryResult>) => fakeSql(sql => sql.includes('pg_try_advisory_lock') ? { rows: [{ locked: true }], rowCount: 1 } : held(sql) ? heartbeat() : none);
    for (const [name, f] of [['silent', locked(() => new Promise<QueryResult>(() => { }))], ['error', locked(() => new Error('reset'))]] as const) {
        let lost = 0;
        assert.ok(await new PostgresStore(f.pool).acquireLeader(() => { lost++; }));
        t.mock.timers.tick(5000); await new Promise(r => setImmediate(r));
        if (name === 'silent') { assert.equal(lost, 0); t.mock.timers.tick(10000); await new Promise(r => setImmediate(r)); }
        assert.equal(lost, 1, name); assert.deepEqual(f.released, [true], name);
    }
    const f = locked(() => ({ rows: [{}], rowCount: 1 }));
    let lost = 0;
    assert.ok(await new PostgresStore(f.pool).acquireLeader(() => { lost++; }));
    f.client.emit('error'); f.client.emit('error');
    assert.equal(lost, 1); assert.deepEqual(f.released, [true]);
});

// --- MySQL standby ---
test('MySQL standby reuses a clean connection and discards one whose lock result is uncertain', async () => {
    for (const [locked, released, destroyed] of [['0', [undefined], 0], [0, [undefined], 0], [null, [], 1]] as const) {
        const f = fakeSql(sql => sql.includes('GET_LOCK') ? { rows: [{ locked }], rowCount: 1 } : none);
        assert.equal(await new MySqlStore(f.pool).acquireLeader(), null);
        assert.deepEqual(f.released, released, String(locked)); assert.equal(f.destroyed, destroyed, String(locked));
    }
});

// --- Migrations ---
function migratingPostgres(existing: string[]) {
    const versions = new Set(existing);
    let table = existing.length > 0;
    return fakeSql((sql, values) => {
        if (sql.includes('to_regclass')) return { rows: [{ t: table ? 'schema_migrations' : null }], rowCount: 1 };
        if (sql.startsWith('SELECT version FROM schema_migrations')) return versions.has(String(values?.[0])) ? { rows: [{ version: values?.[0] }], rowCount: 1 } : none;
        if (sql.includes('CREATE TABLE IF NOT EXISTS schema_migrations')) table = true;
        const receipt = /INSERT INTO schema_migrations\(version\) VALUES ?\('(\d{3})'\)/.exec(sql);
        if (receipt) versions.add(receipt[1]!);
        return none;
    });
}
test('PostgreSQL migration reports the versions it applied, from any working directory', async () => {
    const cwd = process.cwd();
    process.chdir(tmpdir());
    try {
        const fresh = migratingPostgres([]);
        assert.deepEqual((await migrateDatabase(fresh.pool, 'postgres')).applied, ['001', '002', '003', '004']);
        assert.equal(fresh.released.length, 1); assert.ok(!fresh.released[0], 'returned to the pool, not discarded');
        const partial = migratingPostgres(['001', '002']);
        assert.deepEqual((await migrateDatabase(partial.pool, 'postgres')).applied, ['003', '004']);
        assert.deepEqual((await migrateDatabase(partial.pool, 'postgres')).applied, []);
        assert.equal(partial.log.filter(s => s === 'COMMIT').length, 2);
    } finally { process.chdir(cwd); }
});
test('assertMigrated requires every migration, naming the first one missing', async () => {
    for (const kind of ['postgres', 'mysql'] as const) {
        const present = (versions: string[]) => fakeSql((_, values) => ({ rows: versions.filter(v => values?.includes(v)).map(version => ({ version })), rowCount: versions.length }));
        await assertMigrated(present([...MIGRATIONS]).pool, kind);
        await assert.rejects(assertMigrated(present(['001', '003', '004']).pool, kind), /migration_002_required/);
        await assert.rejects(assertMigrated(present(['001', '002', '003']).pool, kind), /migration_004_required/);
        const f = present([...MIGRATIONS]); await assertMigrated(f.pool, kind);
        assert.match(f.log[0]!, kind === 'mysql' ? /IN \(\?,\?,\?,\?\)/ : /IN \(\$1,\$2,\$3,\$4\)/);
    }
});

// --- Store parity details ---
test('durable rows record updated_at with millisecond precision on both databases', async () => {
    for (const mysql of [true, false]) {
        const f = fakeSql(sql => sql.includes('FOR UPDATE') ? { rows: [{ id: 'x', guild_id: null, kind: 'rate', due: 0, data: {} }], rowCount: 1 } : none);
        await new SqlDurable(f.pool, mysql).change('x', { id: 'x', guild: null, kind: 'rate', due: 0, data: {} }, r => { r.due = 5; });
        assert.match(f.log.find(s => s.startsWith('UPDATE durable_work'))!, /updated_at=CURRENT_TIMESTAMP\(3\) /);
    }
});
test('analytics report groups only by allowlisted columns and sorts unpriced (NULL) currency last on both databases', async () => {
    for (const kind of ['postgres', 'mysql'] as const) {
        const log: string[] = [];
        const raw = async (sql: string) => { log.push(sql); return sql.includes('usage_legacy') ? { rows: [{ calls: '0', tokens: '0' }], rowCount: 1 } : sql.includes('usage_tracking') ? { rows: [{ started_at: '2020-01-01T00:00:00.000Z' }], rowCount: 1 } : none; };
        const analytics = new SqlAnalytics({} as Store, raw, kind);
        const q: AnalyticsQuery = { start: '2026-12-01', end: '2026-12-02', group: 'model', limit: 50 };
        await analytics.report(G, q);
        assert.match(log[0]!, /GROUP BY model,currency ORDER BY model,CASE WHEN currency IS NULL THEN 1 ELSE 0 END,currency/);
        await analytics.report(G, { ...q, group: 'summary' });
        assert.match(log[3]!, /'all' AS bucket_key[\s\S]*GROUP BY currency ORDER BY CASE WHEN currency IS NULL THEN 1 ELSE 0 END,currency/);
        log.length = 0;
        for (const group of ['id', 'model;DELETE FROM guilds', 'toString', '__proto__'])
            await assert.rejects(analytics.report(G, { ...q, group } as unknown as AnalyticsQuery), /invalid_group/);
        assert.deepEqual(log, []);
    }
});
