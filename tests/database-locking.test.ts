import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, stat, utimes } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import sharp from 'sharp';
import { DEFAULT_SETTINGS, baseRecord } from '../shared/domain.js';
import { PostgresStore, type SqlClient, type SqlPool, type QueryResult } from '../server/postgres.js';
import { MySqlStore } from '../server/mysql.js';
import { SqlDurable } from '../server/durable.js';
import { wrapMySqlPool, type MySqlPool, type RawMySqlConnection, type RawMySqlPool } from '../server/mysql-pool.js';
import { guildLock } from '../server/store.js';
import { DiscordRest } from '../server/discord.js';
import { JevClient } from '../server/jev.js';
import { normalize, discardUnreferenced } from '../server/images.js';
import { seedStarterReferences } from '../server/starter-references.js';
import { fixture, G, G2, PNG } from './helpers.js';

// A scripted SQL connection: `answer` returns rows for a statement or throws.
function fakeSql(answer: (sql: string) => QueryResult | Error = () => ({ rows: [], rowCount: 0 })) {
    const log: string[] = [], released: (boolean | undefined)[] = [];
    let destroyed = 0;
    const client: SqlClient & { destroy(): void } = {
        async query(sql: string) { log.push(sql.split(' ').slice(0, 2).join(' ')); const r = answer(sql); if (r instanceof Error) throw r; return r; },
        release(discard?: boolean) { released.push(discard); },
        destroy() { destroyed++; }
    };
    const pool: SqlPool & MySqlPool = { ...client, connect: async () => client, end: async () => { } } as SqlPool & MySqlPool;
    return { pool, log, released, get destroyed() { return destroyed; } };
}
const settingsRow = { rows: [{ settings: DEFAULT_SETTINGS, revision: 3 }], rowCount: 1 };
const none = { rows: [], rowCount: 0 };

for (const [name, make] of [['PostgreSQL', (p: SqlPool) => new PostgresStore(p)], ['MySQL', (p: SqlPool) => new MySqlStore(p as MySqlPool)]] as const) {
    test(`${name} getSettings reads without a locking write and inserts only for a new guild`, async () => {
        const existing = fakeSql(sql => sql.startsWith('SELECT settings') ? settingsRow : none);
        assert.equal((await make(existing.pool).getSettings(G)).revision, 3);
        assert.deepEqual(existing.log, ['SELECT settings,revision']);
        let inserted = false;
        const fresh = fakeSql(sql => sql.startsWith('INSERT') ? (inserted = true, { rows: [], rowCount: 1 }) : sql.startsWith('SELECT settings') && inserted ? settingsRow : none);
        assert.equal((await make(fresh.pool).getSettings(G)).revision, 3);
        assert.deepEqual(fresh.log, ['SELECT settings,revision', 'INSERT INTO', 'SELECT settings,revision']);
    });
    test(`${name} withGuild keeps the original error and discards a connection whose ROLLBACK failed`, async () => {
        const f = fakeSql(sql => sql === 'ROLLBACK' ? new Error('connection_lost') : sql.startsWith('SELECT') ? { rows: [{ id: G }], rowCount: 1 } : none);
        let lock: string | undefined;
        await assert.rejects(make(f.pool).withGuild(G, async () => { lock = guildLock.getStore(); throw new Error('original_failure'); }), /original_failure/);
        assert.equal(lock, G);
        assert.deepEqual(f.released, [true]);
        const ok = fakeSql(sql => sql.startsWith('SELECT') ? { rows: [{ id: G }], rowCount: 1 } : none);
        await assert.rejects(make(ok.pool).withGuild(G, async () => { throw new Error('original_failure'); }), /original_failure/);
        assert.deepEqual(ok.released, [false]);
        assert.equal(guildLock.getStore(), undefined);
    });
}
test('MySQL withGuild locks the guild row before any plain read and never upserts an existing guild', async () => {
    const f = fakeSql(sql => sql.startsWith('SELECT settings') ? settingsRow : sql.startsWith('SELECT') ? { rows: [{ id: G }], rowCount: 1 } : none);
    await new MySqlStore(f.pool).withGuild(G, async tx => { await tx.getSettings(G); });
    assert.deepEqual(f.log, ['SELECT 1', 'BEGIN', 'SELECT id', 'SELECT settings,revision', 'COMMIT']);
    let exists = false;
    const fresh = fakeSql(sql => sql.startsWith('INSERT') ? (exists = true, { rows: [], rowCount: 1 }) : sql.startsWith('SELECT') && exists ? { rows: [{ id: G }], rowCount: 1 } : none);
    await new MySqlStore(fresh.pool).withGuild(G, async () => { });
    assert.deepEqual(fresh.log, ['SELECT 1', 'INSERT INTO', 'BEGIN', 'SELECT id', 'COMMIT']);
});
test('durable row transactions keep the original error when ROLLBACK fails', async () => {
    const f = fakeSql(sql => sql === 'ROLLBACK' ? new Error('connection_lost') : sql.startsWith('SELECT') ? { rows: [{ id: 'x', guild_id: null, kind: 'rate', due: 0, data: {} }], rowCount: 1 } : none);
    await assert.rejects(new SqlDurable(f.pool, true).change('x', { id: 'x', guild: null, kind: 'rate', due: 0, data: {} }, () => { throw new Error('update_failed'); }), /update_failed/);
    assert.deepEqual(f.released, [true]);
});

function rawMySql() {
    const sockets: { connection: { stream: object }; log: string[]; released: number; destroyed: number }[] = [];
    let next = 0, fail: string | null = null;
    const raw: RawMySqlPool = {
        async getConnection(): Promise<RawMySqlConnection> {
            const s = sockets[next] ?? (sockets[next] = { connection: { stream: {} }, log: [], released: 0, destroyed: 0 });
            return {
                connection: s.connection,
                async query({ sql }) {
                    s.log.push(sql.split(' ')[0]!);
                    if (fail && sql.startsWith(fail)) throw Object.assign(new Error('timeout'), { code: 'PROTOCOL_SEQUENCE_TIMEOUT' });
                    return [sql.startsWith('SELECT VERSION') ? [{ version: '8.0.36' }] : sql.startsWith('SET') ? { affectedRows: 0 } : [{ n: 1 }], []];
                },
                release() { s.released++; }, destroy() { s.destroyed++; }, on() { }, removeListener() { }
            };
        },
        async end() { }, on() { }
    };
    return { raw, sockets, use(i: number) { next = i; }, failOn(prefix: string | null) { fail = prefix; } };
}
test('MySQL pool initializes each physical connection once and never releases a destroyed one', async () => {
    const r = rawMySql(), pool = wrapMySqlPool(r.raw, '127.0.0.1');
    for (let i = 0; i < 3; i++) await pool.query('SELECT 1');
    assert.deepEqual(r.sockets[0]!.log, ['SET', 'SELECT', 'SELECT', 'SELECT', 'SELECT']);
    assert.equal(r.sockets[0]!.released, 3);
    r.use(1); await pool.query('SELECT 1');
    assert.deepEqual(r.sockets[1]!.log, ['SET', 'SELECT', 'SELECT']);
    r.failOn('UPDATE');
    await assert.rejects(pool.query('UPDATE jobs SET status=1'), /timeout/);
    assert.equal(r.sockets[1]!.destroyed, 1); assert.equal(r.sockets[1]!.released, 1);
    r.failOn(null); r.use(2);
    const c = await pool.connect();
    c.release?.(true); c.release?.(); c.destroy();
    assert.equal(r.sockets[2]!.destroyed, 1); assert.equal(r.sockets[2]!.released, 0);
    r.use(3); r.failOn('SET');
    await assert.rejects(pool.connect(), /timeout/);
    r.failOn(null);
    await pool.query('SELECT 1');
    assert.deepEqual(r.sockets[3]!.log, ['SET', 'SET', 'SELECT', 'SELECT']);
});

test('network clients refuse to run while a guild lock is held', async t => {
    const f = await fixture(t);
    let calls = 0;
    const http = (async () => { calls++; return Response.json({ id: G, name: 'x', roles: [] }); }) as typeof fetch;
    const rest = new DiscordRest('token', 'client', 'secret', http), jev = new JevClient(http, async () => { });
    await f.store.withGuild(G, async () => {
        await assert.rejects(rest.request(`/guilds/${G}`), /network_io_inside_guild_lock/);
        await assert.rejects(rest.exchange('code'), /network_io_inside_guild_lock/);
        await assert.rejects(jev.compare(PNG, PNG, { key: 'test-only-key', mode: 'exact', model: DEFAULT_SETTINGS.model, onAttempt: async () => { } } as never), /network_io_inside_guild_lock/);
    });
    assert.equal(calls, 0);
    assert.equal((await rest.request(`/guilds/${G}`)).id, G);
    assert.equal(calls, 1);
});

test('object writes report new keys and discard keeps objects that a committed image references', async t => {
    const f = await fixture(t), created = new Set<string>();
    assert.equal(await f.objects.put(G, f.image, created), f.ref.objectKey);
    assert.equal(created.size, 0);
    const image = await normalize(await sharp({ create: { width: 3, height: 3, channels: 3, background: '#304050' } }).png().toBuffer());
    const key = await f.objects.put(G, image, created);
    assert.deepEqual([...created], [key]);
    await f.objects.assertPresent(G, key);
    await discardUnreferenced(f.store, f.objects, G, [key, f.ref.objectKey]);
    assert.deepEqual(await readdir(join(f.objects.root, G)), [f.ref.objectKey.split('/')[1]]);
    await assert.rejects(f.objects.assertPresent(G, key), /image_object_changed_retry/);
    await f.objects.put(G, image, created);
    await f.store.put('images', { ...f.ref, ...baseRecord(G, randomUUID()), objectKey: key, sha256: image.sha256 }, 0);
    await discardUnreferenced(f.store, f.objects, G, [key]);
    await f.objects.assertPresent(G, key);
});

test('storing an object that already exists refreshes its mtime without reporting it as created', async t => {
    const f = await fixture(t), created = new Set<string>(), path = join(f.objects.root, f.ref.objectKey);
    const old = new Date(Date.now() - 3 * 86400000);
    await utimes(path, old, old);
    const start = Date.now();
    assert.equal(await f.objects.put(G, f.image, created), f.ref.objectKey);
    assert.equal(created.size, 0);
    assert.ok((await stat(path)).mtimeMs >= start - 1000);
    assert.deepEqual(await readdir(join(f.objects.root, G)), [f.ref.objectKey.split('/')[1]]);
    // The hourly collector, which does not hold the guild lock, must keep it now.
    await f.objects.collect(G, new Set());
    await f.objects.assertPresent(G, f.ref.objectKey);
});

test('starter seeding normalizes and writes outside the lock and discards objects when it loses the race', async t => {
    const f = await fixture(t), withGuild = f.store.withGuild.bind(f.store), put = f.objects.put.bind(f.objects), locks = new Set<string | undefined>();
    f.objects.put = async (...args) => { locks.add(guildLock.getStore()); return put(...args); };
    f.store.withGuild = async (guild, work) => {
        // Another replica finishes initializing the guild while this one prepares objects.
        if (guild === G2 && !(await f.store.all('groups', G2)).length) await f.store.put('groups', { ...baseRecord(G2, randomUUID()), name: 'Created elsewhere' }, 0);
        return withGuild(guild, work);
    };
    await seedStarterReferences(f.services, G2, process.cwd());
    assert.equal((await f.store.all('images', G2)).length, 0);
    assert.deepEqual(await readdir(join(f.objects.root, G2)), []);
    assert.deepEqual([...locks], [undefined]);
});
