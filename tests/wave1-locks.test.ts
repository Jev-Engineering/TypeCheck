import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { wrapMySqlPool, type RawMySqlConnection, type RawMySqlPool } from '../server/mysql-pool.js';
import { SqlDurable } from '../server/durable.js';
import { seedStarterReferences } from '../server/starter-references.js';
import { Packs } from '../server/packs.js';
import { starterPack } from '../server/pack-starters.js';
import { normalize } from '../server/images.js';
import type { SqlClient, SqlPool, QueryResult } from '../server/postgres.js';
import type { ReferenceImage } from '../shared/domain.js';
import { fixture, G, G2, ADMIN } from './helpers.js';

type Fixture = Awaited<ReturnType<typeof fixture>>;
const objectFiles = (f: Fixture, guild: string) => readdir(join(f.objects.root, guild)).then(files => files.sort(), () => [] as string[]);
// Ages every object of the guild that is not in `young` past the collector's grace period, then
// runs the collector with the committed references, as hourly maintenance does.
async function collectAfterGrace(f: Fixture, guild: string, young: string[] = []) {
    const old = new Date(Date.now() - 25 * 3600 * 1000);
    for (const file of await objectFiles(f, guild))
        if (!young.includes(file)) await utimes(join(f.objects.root, guild, file), old, old);
    await f.objects.collect(guild, new Set((await f.store.all<ReferenceImage>('images', guild)).map(i => i.objectKey)));
    return objectFiles(f, guild);
}

interface MockUnderlying {
    id: string;
    rawConnection: { stream: { authorized: boolean; certCalls: number; getPeerCertificate(detailed: true): any } };
    stream: { authorized: boolean; certCalls: number; getPeerCertificate(detailed: true): any };
    queries: { sql: string; values: unknown[]; timeout: number }[];
    releaseCount: number;
    destroyCount: number;
    onQuery?: (opts: { sql: string; values: unknown[]; timeout: number }) => Promise<[any, any?]>;
}

function makeUnderlying(id: string, hostname = 'db.example.test', authorized = true): MockUnderlying {
    const stream = {
        authorized,
        certCalls: 0,
        getPeerCertificate() {
            stream.certCalls++;
            return { subject: { CN: hostname }, subjectaltname: `DNS:${hostname}` };
        }
    };
    return {
        id,
        rawConnection: { stream },
        stream,
        queries: [],
        releaseCount: 0,
        destroyCount: 0
    };
}

function makeFakeRawPool(slots: MockUnderlying[]): RawMySqlPool {
    const free = [...slots];
    let nextIdx = 0;
    return {
        async getConnection(): Promise<RawMySqlConnection> {
            const u = free.shift() ?? slots[nextIdx++ % slots.length]!;
            // Match mysql2/promise: each getConnection() returns a fresh PromisePoolConnection
            // wrapping the persistent underlying PoolConnection object in `.connection`.
            return {
                connection: u.rawConnection,
                async query(opts) {
                    u.queries.push(opts);
                    if (u.onQuery) return u.onQuery(opts);
                    if (opts.sql === 'SELECT VERSION() AS version') return [[{ version: '8.0.36' }]];
                    if (opts.sql.startsWith('SET ')) return [{ affectedRows: 0 }];
                    return [[{ ok: 1, data: '{"a":1}' }]];
                },
                release() {
                    u.releaseCount++;
                    if (!free.includes(u)) free.push(u);
                },
                destroy() {
                    u.destroyCount++;
                },
                on() { return this; },
                removeListener() { return this; }
            };
        },
        async end() { },
        on() { return this; }
    };
}

test('wrapMySqlPool initializes each underlying TCP connection once via WeakSet and skips re-init on reuse', async () => {
    const connA = makeUnderlying('A', 'db.example.test');
    const connB = makeUnderlying('B', 'db.example.test');
    const pool = wrapMySqlPool(makeFakeRawPool([connA, connB]), 'db.example.test', {});

    // First checkout on connA: runs TLS check, SET, SELECT VERSION(), and user query.
    const r1 = await pool.query('SELECT 1');
    assert.deepEqual(r1.rows[0].data, { a: 1 });
    assert.equal(connA.stream.certCalls, 1);
    assert.equal(connA.queries.filter(q => q.sql.startsWith('SET ')).length, 1);
    assert.equal(connA.queries.filter(q => q.sql === 'SELECT VERSION() AS version').length, 1);
    assert.equal(connA.queries.length, 3);

    // Hold connB (new underlying connection) and connA (already initialized) simultaneously.
    const cB = await pool.connect();
    assert.equal(connB.stream.certCalls, 1);
    assert.equal(connB.queries.filter(q => q.sql.startsWith('SET ')).length, 1);
    assert.equal(connB.queries.filter(q => q.sql === 'SELECT VERSION() AS version').length, 1);

    // Next checkout gets connA back from free list: ZERO additional TLS checks, SET, or SELECT VERSION().
    const cA = await pool.connect();
    await cA.query('SELECT 2');
    cA.release();
    cB.release();

    // Multiple subsequent pool.query() calls reuse connA and connB without ever re-running init SQL.
    for (let i = 0; i < 6; i++) await pool.query('SELECT ?', [i]);

    assert.equal(connA.stream.certCalls, 1);
    assert.equal(connB.stream.certCalls, 1);
    assert.equal(connA.queries.filter(q => q.sql.startsWith('SET ')).length, 1);
    assert.equal(connB.queries.filter(q => q.sql.startsWith('SET ')).length, 1);
    assert.equal(connA.queries.filter(q => q.sql === 'SELECT VERSION() AS version').length, 1);
    assert.equal(connB.queries.filter(q => q.sql === 'SELECT VERSION() AS version').length, 1);
});

test('wrapMySqlPool rejects bad TLS identity, destroys socket, and does not cache initialization', async () => {
    const conn = makeUnderlying('bad-tls', 'wrong.example.test', true);
    const pool = wrapMySqlPool(makeFakeRawPool([conn]), 'db.example.test', {});
    await assert.rejects(pool.connect(), /mysql_tls_identity_failed/);
    assert.equal(conn.destroyCount, 1);
    assert.equal(conn.releaseCount, 0);
    assert.equal(conn.queries.length, 0);

    // Even if the same underlying object is returned again, it is NOT marked initialized.
    await assert.rejects(pool.connect(), /mysql_tls_identity_failed/);
    assert.equal(conn.destroyCount, 2);
});

test('wrapMySqlPool accepts a resumed TLS session only after it has checked a certificate, and never for an IP address', async () => {
    const resumed = (id: string, authorized = true) => {
        const u = makeUnderlying(id, 'db.example.test', authorized);
        // What Node returns for a resumed session: no certificate.
        Object.assign(u.stream, { isSessionReused: () => true, getPeerCertificate: () => ({}) });
        return u;
    };
    const first = makeUnderlying('first'), second = resumed('second'), unauthorized = resumed('unauthorized', false);
    const pool = wrapMySqlPool(makeFakeRawPool([first, second, unauthorized]), 'db.example.test', {});
    const held = [await pool.connect(), await pool.connect()];
    assert.equal(second.destroyCount, 0);
    await assert.rejects(pool.connect(), /mysql_tls_identity_failed/);
    for (const c of held) c.release();

    const unverified = wrapMySqlPool(makeFakeRawPool([resumed('alone')]), 'db.example.test', {});
    await assert.rejects(unverified.connect(), /mysql_tls_identity_failed/);

    const byAddress = makeUnderlying('address');
    byAddress.stream.getPeerCertificate = () => ({ subject: {}, subjectaltname: 'IP Address:10.0.0.1' });
    const ipPool = wrapMySqlPool(makeFakeRawPool([byAddress, resumed('resumed-address')]), '10.0.0.1', {});
    const c = await ipPool.connect();
    await assert.rejects(ipPool.connect(), /mysql_tls_identity_failed/);
    c.release();
});

test('wrapMySqlPool guards release() after destroy(), handles PROTOCOL_SEQUENCE_TIMEOUT cleanly, and honors timeoutMs', async () => {
    const conn = makeUnderlying('timeout');
    const pool = wrapMySqlPool(makeFakeRawPool([conn]), 'db.example.test');

    // Warm up initialization on conn.
    await pool.query('SELECT 1');
    assert.equal(conn.releaseCount, 1);
    assert.equal(conn.destroyCount, 0);

    // Check default timeout, migrate lock timeout, and explicit timeoutMs override.
    await pool.query('SELECT 2');
    await pool.query("SELECT GET_LOCK('typecheck:migrate',60) AS locked");
    await pool.query('SELECT 3', [], { timeoutMs: 300000 });
    const recent = conn.queries.slice(-3);
    assert.equal(recent[0]!.timeout, 30000);
    assert.equal(recent[1]!.timeout, 65000);
    assert.equal(recent[2]!.timeout, 300000);
    await assert.rejects(pool.query('SELECT 4', [], { timeoutMs: 0 }), /invalid_query_timeout/);

    // Explicit destroy() followed by release() and second destroy() must never call raw release() or double-destroy.
    const c1 = await pool.connect();
    const releasesBefore = conn.releaseCount;
    const destroysBefore = conn.destroyCount;
    c1.destroy();
    c1.release();
    c1.destroy();
    assert.equal(conn.destroyCount, destroysBefore + 1);
    assert.equal(conn.releaseCount, releasesBefore);

    // release(err) evicts via destroy() instead of returning dirty socket to pool.
    const connErr = makeUnderlying('release-err');
    const poolErr = wrapMySqlPool(makeFakeRawPool([connErr]), 'db.example.test');
    const cErr = await poolErr.connect();
    cErr.release(new Error('dirty_tx'));
    cErr.release();
    assert.equal(connErr.destroyCount, 1);
    assert.equal(connErr.releaseCount, 0);

    // PROTOCOL_SEQUENCE_TIMEOUT inside pool.query() calls destroy() once and pool.query's finally release() is a no-op.
    const connTimeout = makeUnderlying('seq-timeout');
    const poolTimeout = wrapMySqlPool(makeFakeRawPool([connTimeout]), 'db.example.test');
    await poolTimeout.query('SELECT 1');
    const relAfterWarmup = connTimeout.releaseCount;
    connTimeout.onQuery = async () => {
        const err = Object.assign(new Error('Query inactivity timeout'), { code: 'PROTOCOL_SEQUENCE_TIMEOUT' });
        throw err;
    };
    await assert.rejects(poolTimeout.query('SELECT SLEEP(60)'), /Query inactivity timeout/);
    assert.equal(connTimeout.destroyCount, 1);
    assert.equal(connTimeout.releaseCount, relAfterWarmup);
});

test('SqlDurable uses NOW(3) on MySQL and CURRENT_TIMESTAMP on Postgres', async () => {
    for (const [isMysql, expectedExpr] of [[true, 'updated_at=NOW(3)'], [false, 'updated_at=CURRENT_TIMESTAMP']] as const) {
        const executed: string[] = [];
        let released = 0;
        const client: SqlClient = {
            async query(sql): Promise<QueryResult> {
                executed.push(sql);
                if (sql.includes('FOR UPDATE'))
                    return { rows: [{ id: 'k', guild_id: null, kind: 'delay', due: 100, data: '{}' }], rowCount: 1 };
                return { rows: [], rowCount: 1 };
            },
            release() { released++; }
        };
        const pool: SqlPool = {
            query: client.query,
            async connect() { return client; },
            async end() { }
        };
        const durable = new SqlDurable(pool, isMysql);
        const res = await durable.change('k', { id: 'k', guild: null, kind: 'delay', due: 100, data: {} }, r => {
            r.due = 200;
            return 'ok';
        });
        assert.equal(res, 'ok');
        assert.equal(released, 1);
        const updateSql = executed.find(s => s.startsWith('UPDATE durable_work'));
        assert.ok(updateSql?.includes(expectedExpr), `expected ${expectedExpr} in ${updateSql}`);
    }
});

test('SqlDurable preserves original error when ROLLBACK fails and destroys MySQL / evicts PG dirty connection', async () => {
    // 1. MySQL client with destroy(): ROLLBACK failure must not mask original error, and destroy() runs instead of release().
    {
        let destroyed = 0, released = 0;
        const origErr = new Error('innodb_lock_wait_timeout');
        const rollbackErr = new Error('connection_closed_during_rollback');
        const client: SqlClient & { destroy(): void } = {
            async query(sql): Promise<QueryResult> {
                if (sql === 'ROLLBACK') throw rollbackErr;
                if (sql.includes('FOR UPDATE')) throw origErr;
                return { rows: [], rowCount: 1 };
            },
            destroy() { destroyed++; },
            release() { released++; }
        };
        const pool: SqlPool = { query: client.query, async connect() { return client; }, async end() { } };
        const durable = new SqlDurable(pool, true);
        await assert.rejects(
            durable.change('k', { id: 'k', guild: null, kind: 'delay', due: 100, data: {} }, () => {}),
            err => err === origErr
        );
        assert.equal(destroyed, 1);
        assert.equal(released, 0);
    }

    // 2. Postgres client without destroy(): ROLLBACK failure preserves original error and passes rollbackErr to release(err).
    {
        const releaseArgs: unknown[] = [];
        const origErr = new Error('serialization_failure');
        const rollbackErr = new Error('pg_socket_terminated');
        const client = {
            async query(sql: string): Promise<QueryResult> {
                if (sql === 'ROLLBACK') throw rollbackErr;
                if (sql.includes('UPDATE durable_work')) throw origErr;
                if (sql.includes('FOR UPDATE'))
                    return { rows: [{ id: 'k', guild_id: null, kind: 'delay', due: 100, data: '{}' }], rowCount: 1 };
                return { rows: [], rowCount: 1 };
            },
            release(err?: unknown) { releaseArgs.push(err); }
        };
        const pool: SqlPool = { query: client.query, async connect() { return client; }, async end() { } };
        const durable = new SqlDurable(pool, false);
        await assert.rejects(
            durable.change('k', { id: 'k', guild: null, kind: 'delay', due: 100, data: {} }, () => {}),
            err => err === origErr
        );
        assert.deepEqual(releaseArgs, [rollbackErr]);
    }

    // 3. Clean ROLLBACK succeeds: original error preserved and release() called without error arg.
    {
        let destroyed = 0;
        const releaseArgs: unknown[] = [];
        const origErr = new Error('domain_update_aborted');
        const client = {
            async query(sql: string): Promise<QueryResult> {
                if (sql.includes('FOR UPDATE'))
                    return { rows: [{ id: 'k', guild_id: null, kind: 'delay', due: 100, data: '{}' }], rowCount: 1 };
                return { rows: [], rowCount: 1 };
            },
            destroy() { destroyed++; },
            release(err?: unknown) { releaseArgs.push(err); }
        };
        const pool: SqlPool = { query: client.query, async connect() { return client; }, async end() { } };
        const durable = new SqlDurable(pool, true);
        await assert.rejects(
            durable.change('k', { id: 'k', guild: null, kind: 'delay', due: 100, data: {} }, () => { throw origErr; }),
            err => err === origErr
        );
        assert.equal(destroyed, 0);
        assert.deepEqual(releaseArgs, [undefined]);
    }
});

test('seedStarterReferences normalizes and writes objects outside withGuild and leaves them to the collector on rollback', async t => {
    const f = await fixture(t);
    let insideWithGuild = false;
    let putsInside = 0, putsOutside = 0, withGuildCalls = 0;

    const origWithGuild = f.store.withGuild.bind(f.store);
    f.store.withGuild = async (guild, work) => {
        withGuildCalls++;
        insideWithGuild = true;
        try { return await origWithGuild(guild, work); }
        finally { insideWithGuild = false; }
    };
    const origPut = f.objects.put.bind(f.objects);
    f.objects.put = async (guild, image) => {
        if (insideWithGuild) putsInside++;
        else putsOutside++;
        return origPut(guild, image);
    };

    // 1. Non-pristine guild G does zero object puts and never enters withGuild.
    await seedStarterReferences(f.services, G, process.cwd());
    assert.equal(putsOutside, 0);
    assert.equal(putsInside, 0);
    assert.equal(withGuildCalls, 0);

    // 2. A failed DB transaction unlinks nothing: another writer may share any of these files. The collector
    // removes them once they have stayed unreferenced for 24 hours, and keeps younger ones.
    const manifest = JSON.parse(await readFile(join(process.cwd(), 'data/scams/manifest.json'), 'utf8')) as {
        images: { file: string }[];
    };
    const preExistingImg = await normalize(await readFile(join(process.cwd(), 'data/scams', manifest.images[0]!.file)));
    const preExistingKey = await origPut(G2, preExistingImg);
    const preExistingFilename = preExistingKey.split('/')[1]!;

    const origAudit = f.services.audit.bind(f.services);
    f.services.audit = async (...args) => {
        if (args[2] === 'starter_references.created') throw new Error('injected_starter_tx_failure');
        return origAudit(...args);
    };

    await assert.rejects(seedStarterReferences(f.services, G2, process.cwd()), /injected_starter_tx_failure/);
    assert.equal(putsOutside, 33);
    assert.equal(putsInside, 0);
    assert.equal(withGuildCalls, 1);
    assert.equal((await f.store.all('images', G2)).length, 0);
    assert.equal((await objectFiles(f, G2)).length, 33);
    assert.deepEqual(await collectAfterGrace(f, G2, [preExistingFilename]), [preExistingFilename]);

    // 3. Successful retry writes all 33 objects outside withGuild and commits cleanly.
    f.services.audit = origAudit;
    putsOutside = 0;
    putsInside = 0;
    await seedStarterReferences(f.services, G2, process.cwd());
    assert.equal(putsOutside, 33);
    assert.equal(putsInside, 0);
    assert.equal((await f.store.all('images', G2)).length, 33);
    assert.equal((await readdir(join(f.objects.root, G2))).length, 33);
});

test('seedStarterReferences leaves its objects to the collector if guild becomes non-pristine before withGuild', async t => {
    const f = await fixture(t);
    const origWithGuild = f.store.withGuild.bind(f.store);
    let flipped = false;
    f.store.withGuild = async (guild, work) => {
        if (!flipped && guild === G2) {
            flipped = true;
            // Simulate concurrent admin settings update before withGuild runs (0 images committed).
            const s = await f.store.getSettings(G2);
            await f.store.putSettings(G2, { ...s.value, processBots: true }, s.revision);
        }
        return origWithGuild(guild, work);
    };
    await seedStarterReferences(f.services, G2, process.cwd());
    assert.equal((await f.store.all('images', G2)).length, 0);
    assert.equal((await objectFiles(f, G2)).length, 33);
    assert.deepEqual(await collectAfterGrace(f, G2), []);
});

test('Packs.apply writes objects outside withGuild and leaves no lasting orphan on rollback', async t => {
    const f = await fixture(t);
    const packs = new Packs(f.services);
    const basePack = await starterPack(process.cwd(), 'combined-scam-setup');
    const twoImageComponents = basePack.components.filter(c => c.kind === 'images').slice(0, 2);
    const assetIds = new Set(twoImageComponents.map(c => c.value.asset));
    const twoImagePack = structuredClone(basePack);
    twoImagePack.components = twoImagePack.components.filter(c =>
        (c.kind !== 'images' || twoImageComponents.some(x => x.id === c.id)) &&
        (c.kind !== 'rules' || c.value.type !== 'group')
    );
    twoImagePack.assets = twoImagePack.assets.filter(a => assetIds.has(a.id));

    let insideWithGuild = false;
    let putsInside = 0, putsOutside = 0;
    const origWithGuild = f.store.withGuild.bind(f.store);
    f.store.withGuild = async (guild, work) => {
        insideWithGuild = true;
        try { return await origWithGuild(guild, work); }
        finally { insideWithGuild = false; }
    };
    const origPut = f.objects.put.bind(f.objects);
    f.objects.put = async (guild, image) => {
        if (insideWithGuild) putsInside++;
        else putsOutside++;
        return origPut(guild, image);
    };

    const existingFile = f.ref.objectKey.split('/')[1]!;
    const dir = join(f.objects.root, G);

    // 1. Pre-write asset #1 to disk so only asset #2 is newly created; fail inside withGuild.
    const asset1Bytes = Buffer.from(twoImagePack.assets[0]!.base64, 'base64');
    const asset1Norm = await normalize(asset1Bytes);
    const preExistingKey = await origPut(G, asset1Norm);
    const preExistingFile = preExistingKey.split('/')[1]!;

    const preview = await packs.preview(G, ADMIN, twoImagePack);
    const origAudit = f.services.audit.bind(f.services);
    f.services.audit = async (...args) => {
        if (args[2] === 'pack.imported') throw new Error('injected_pack_tx_failure');
        return origAudit(...args);
    };

    await assert.rejects(packs.apply(G, ADMIN, twoImagePack, {}, preview.token), /injected_pack_tx_failure/);
    assert.equal(putsOutside, 2);
    assert.equal(putsInside, 0);
    const files = await readdir(dir);
    // The referenced f.ref and the pre-existing file (asset #1) are preserved. The new file (asset #2) may
    // stay for the collector, because a concurrent import or upload can share it.
    assert.ok([existingFile, preExistingFile].every(file => files.includes(file)));
    assert.deepEqual(await collectAfterGrace(f, G, [preExistingFile]), [existingFile, preExistingFile].sort());

    // 2. Partial failure during objects.put (2nd put throws) leaves no lasting orphan and never enters withGuild.
    await f.objects.remove(G, preExistingKey);
    const preview2 = await packs.preview(G, ADMIN, twoImagePack);
    let withGuildEntered = false;
    f.store.withGuild = async (guild, work) => {
        withGuildEntered = true;
        return origWithGuild(guild, work);
    };
    let putAttempts = 0;
    f.objects.put = async (guild, image) => {
        if (++putAttempts === 2) throw new Error('disk_full_second_image');
        return origPut(guild, image);
    };
    await assert.rejects(packs.apply(G, ADMIN, twoImagePack, {}, preview2.token), /disk_full_second_image/);
    assert.equal(withGuildEntered, false);
    assert.deepEqual(await collectAfterGrace(f, G), [existingFile]);

    // 2b. Stale token rejects before writing any object files or entering withGuild.
    putAttempts = 0;
    await assert.rejects(packs.apply(G, ADMIN, twoImagePack, { restoreDeleted: true }, preview2.token), /pack_preview_stale_retry/);
    assert.equal(putAttempts, 0);
    assert.equal(withGuildEntered, false);
    assert.deepEqual(await readdir(dir), [existingFile]);

    // 3. Successful apply writes outside withGuild and commits all records cleanly.
    f.services.audit = origAudit;
    putsOutside = 0;
    putsInside = 0;
    f.store.withGuild = async (guild, work) => {
        insideWithGuild = true;
        try { return await origWithGuild(guild, work); }
        finally { insideWithGuild = false; }
    };
    f.objects.put = async (guild, image) => {
        if (insideWithGuild) putsInside++;
        else putsOutside++;
        return origPut(guild, image);
    };
    const preview3 = await packs.preview(G, ADMIN, twoImagePack);
    const applied = await packs.apply(G, ADMIN, twoImagePack, {}, preview3.token);
    assert.ok(applied.added >= 2);
    assert.equal(putsOutside, 2);
    assert.equal(putsInside, 0);
    assert.equal((await f.store.all<ReferenceImage>('images', G)).length, 3);
    assert.equal((await readdir(dir)).length, 3);
});

test('seedStarterReferences preserves newly written objects when store.all() fails during rollback cleanup', async t => {
    const f = await fixture(t);
    const origAll = f.store.all.bind(f.store);
    let failStoreAll = false;
    f.store.all = (async (kind, guild) => {
        if (failStoreAll && kind === 'images' && guild === G2)
            throw new Error('db_unreachable_after_commit_drop');
        return origAll(kind, guild);
    }) as typeof f.store.all;
    f.store.withGuild = async () => {
        failStoreAll = true;
        throw new Error('ambiguous_commit_network_drop');
    };

    await assert.rejects(seedStarterReferences(f.services, G2, process.cwd()), /ambiguous_commit_network_drop/);
    // All 33 newly written objects must remain intact on disk because live DB references could not be confirmed.
    assert.equal((await readdir(join(f.objects.root, G2))).length, 33);
});

test('Packs.apply preserves newly written objects when store.all() fails during rollback cleanup', async t => {
    const f = await fixture(t);
    const packs = new Packs(f.services);
    const basePack = await starterPack(process.cwd(), 'combined-scam-setup');
    const firstImage = basePack.components.find(c => c.kind === 'images')!;
    const singleImagePack = structuredClone(basePack);
    singleImagePack.components = singleImagePack.components.filter(c =>
        (c.kind !== 'images' || c.id === firstImage.id) &&
        (c.kind !== 'rules' || c.value.type !== 'group')
    );
    singleImagePack.assets = singleImagePack.assets.filter(a => a.id === firstImage.value.asset);

    const preview = await packs.preview(G, ADMIN, singleImagePack);
    const origAll = f.store.all.bind(f.store);
    let failStoreAll = false;
    f.store.all = (async (kind, guild) => {
        if (failStoreAll && kind === 'images' && guild === G)
            throw new Error('db_unreachable_after_commit_drop');
        return origAll(kind, guild);
    }) as typeof f.store.all;
    f.store.withGuild = async () => {
        failStoreAll = true;
        throw new Error('ambiguous_commit_network_drop');
    };

    await assert.rejects(packs.apply(G, ADMIN, singleImagePack, {}, preview.token), /ambiguous_commit_network_drop/);
    // Both f.ref and the newly written pack image must remain on disk because live DB references could not be confirmed.
    assert.equal((await readdir(join(f.objects.root, G))).length, 2);
});
