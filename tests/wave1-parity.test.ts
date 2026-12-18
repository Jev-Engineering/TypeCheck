import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
    baseRecord,
    DEFAULT_SETTINGS,
    type Audit,
    type Evaluation,
    type ModerationEvent,
    type ReferenceImage,
    type Rule,
} from '../shared/domain.js';
import { analyticsQuery } from '../shared/analytics.js';
import { openDatabase, assertMigrated, migrateDatabase, resolveDbDir, EXPECTED_MIGRATIONS } from '../server/database.js';
import { pgPoolConfig, openPool, PostgresStore, type QueryResult, type SqlClient, type SqlPool } from '../server/postgres.js';
import { MySqlStore } from '../server/mysql.js';
import type { MySqlClient, MySqlPool } from '../server/mysql-pool.js';
import type { ActionRecord } from '../server/store.js';
import { purposeSqlExpr } from '../server/usage-sql.js';
import { MemoryStore } from './memory.js';

const G = '100000000000000001';
const PG_SSL_REQUEST = Buffer.from([0x00, 0x00, 0x00, 0x08, 0x04, 0xd2, 0x16, 0x2f]);

class MockClient extends EventEmitter implements MySqlClient {
    queries: { sql: string; values?: unknown[]; options?: { timeoutMs?: number } }[] = [];
    released: (Error | boolean | undefined)[] = [];
    destroyed = 0;
    constructor(private handler: (sql: string, values?: unknown[], client?: MockClient, options?: { timeoutMs?: number }) => Promise<QueryResult> | QueryResult) {
        super();
    }
    async query(sql: string, values?: unknown[], options?: { timeoutMs?: number }): Promise<QueryResult> {
        this.queries.push({ sql, values, options });
        return await this.handler(sql, values, this, options);
    }
    release(err?: Error | boolean) {
        this.released.push(err);
    }
    destroy() {
        this.destroyed++;
    }
}

function makePool(
    handler: (sql: string, values?: unknown[], client?: MockClient, options?: { timeoutMs?: number }) => Promise<QueryResult> | QueryResult,
    clients: MockClient[] = [],
): { pool: MySqlPool; clients: MockClient[]; poolQueries: { sql: string; values?: unknown[]; options?: { timeoutMs?: number } }[] } {
    const poolQueries: { sql: string; values?: unknown[]; options?: { timeoutMs?: number } }[] = [];
    const pool: MySqlPool = {
        async query(sql: string, values?: unknown[], options?: { timeoutMs?: number }) {
            poolQueries.push({ sql, values, options });
            return await handler(sql, values, undefined, options);
        },
        async connect() {
            const c = new MockClient(handler);
            clients.push(c);
            return c;
        },
        async end() {},
    };
    return { pool, clients, poolQueries };
}

test('PostgreSQL pool config enables keepAlive, enforces strict TLS, and prevents URL sslmode/ssl clobbering', async () => {
    const plain = pgPoolConfig('postgresql://u:p@127.0.0.1:5432/db');
    assert.equal(plain.keepAlive, true);
    assert.equal(plain.ssl, undefined);

    const sslDefault = pgPoolConfig('postgresql://u:p@127.0.0.1:5432/db', {});
    assert.equal(sslDefault.keepAlive, true);
    assert.deepEqual(sslDefault.ssl, { rejectUnauthorized: true });

    const sslCa = pgPoolConfig('postgresql://u:p@127.0.0.1:5432/db', { ca: 'CUSTOM-CA-PEM' });
    assert.equal(sslCa.keepAlive, true);
    assert.deepEqual(sslCa.ssl, { ca: 'CUSTOM-CA-PEM', rejectUnauthorized: true });

    // Verify directly against installed pg.Client that URL SSL params cannot drop CA or weaken TLS
    const pgDriver = 'pg';
    const { Client } = await import(pgDriver);
    const requireCfg = pgPoolConfig('postgresql://u:p@127.0.0.1:5432/db?sslmode=require&application_name=typecheck&sslrootcert=/tmp/other.pem', { ca: 'CUSTOM-CA-PEM' });
    assert.ok(!requireCfg.connectionString.includes('sslmode'));
    assert.ok(!requireCfg.connectionString.includes('sslrootcert'));
    assert.ok(requireCfg.connectionString.includes('application_name=typecheck'));
    const requireClient = new Client(requireCfg);
    assert.deepEqual(requireClient.ssl, { ca: 'CUSTOM-CA-PEM', rejectUnauthorized: true });

    const compatVerifyFull = new Client(
        pgPoolConfig('postgresql://u:p@127.0.0.1:5432/db?uselibpqcompat=true&sslmode=verify-full', { ca: 'CUSTOM-CA-PEM' }),
    );
    assert.deepEqual(compatVerifyFull.ssl, { ca: 'CUSTOM-CA-PEM', rejectUnauthorized: true });

    // Downgrade URL params must fail closed when tls is configured
    for (const downgrade of [
        '?sslmode=disable',
        '?sslmode=allow',
        '?sslmode=prefer',
        '?sslmode=no-verify',
        '?SSLMODE=DISABLE',
        '?ssl=false',
        '?ssl=0',
        '?ssl=no-verify',
        '?uselibpqcompat=true',
        '?uselibpqcompat=true&sslmode=require',
        '?sslmode=verify-full&sslmode=disable',
    ]) {
        assert.throws(
            () => pgPoolConfig(`postgresql://u:p@127.0.0.1:5432/db${downgrade}`, { ca: 'CUSTOM-CA-PEM' }),
            /postgres_tls_downgrade_not_allowed/,
            `expected fail-closed error for ${downgrade}`,
        );
    }
});

test('openDatabase wires TLS into PostgreSQL pool and refuses plaintext fallback when server declines SSL', async t => {
    const received: Buffer[] = [];
    const server = createServer(socket => {
        socket.once('data', chunk => {
            received.push(chunk);
            if (chunk.equals(PG_SSL_REQUEST)) {
                socket.write('N');
            } else {
                socket.destroy();
            }
        });
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    t.after(() => new Promise<void>(r => server.close(() => r())));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const url = `postgresql://user:pass@127.0.0.1:${addr.port}/db`;

    const { pool, kind } = await openDatabase(url, undefined, { ca: 'SYNTHETIC-CA' });
    t.after(() => pool.end());
    assert.equal(kind, 'postgres');
    await assert.rejects(() => pool.query('SELECT 1'), /does not support SSL/i);
    assert.equal(received.length, 1);
    assert.ok(received[0]!.equals(PG_SSL_REQUEST), 'expected PostgreSQL SSLRequest wire handshake when tls is configured');

    const plainPool = await openPool(url);
    t.after(() => plainPool.end());
    await assert.rejects(() => plainPool.query('SELECT 1'));
    assert.equal(received.length, 2);
    assert.ok(!received[1]!.equals(PG_SSL_REQUEST), 'expected non-SSL startup packet when tls is omitted');
});

test('PostgresStore.acquireLeader releases cleanly when standby and prevents advisory lock leaks on recovery error', async () => {
    // 1. Standby (lock not acquired) -> clean release, not destroyed
    {
        const { pool, clients } = makePool(sql => {
            if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: false }], rowCount: 1 };
            return { rows: [], rowCount: 0 };
        });
        const store = new PostgresStore(pool);
        assert.equal(await store.acquireLeader(), null);
        assert.equal(clients.length, 1);
        assert.deepEqual(clients[0]!.released, [undefined]);
    }

    // 2. Post-lock UPDATE jobs failure -> removes listeners, unlocks, destroys connection (release(true)), rethrows original error
    {
        let unlockCalled = false;
        const { pool, clients } = makePool(sql => {
            if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }], rowCount: 1 };
            if (sql.includes('UPDATE jobs')) throw new Error('jobs_update_boom');
            if (sql.includes('pg_advisory_unlock')) {
                unlockCalled = true;
                return { rows: [{ pg_advisory_unlock: true }], rowCount: 1 };
            }
            return { rows: [], rowCount: 0 };
        });
        const store = new PostgresStore(pool);
        let lostCalls = 0;
        await assert.rejects(() => store.acquireLeader(() => { lostCalls++; }), /jobs_update_boom/);
        assert.equal(lostCalls, 0);
        assert.equal(unlockCalled, true);
        assert.equal(clients[0]!.listenerCount('error'), 0);
        assert.equal(clients[0]!.listenerCount('end'), 0);
        assert.deepEqual(clients[0]!.released, [true]);
    }

    // 3. Post-lock failure when pg_advisory_unlock ALSO throws -> still destroys connection & preserves original error
    {
        const { pool, clients } = makePool(sql => {
            if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }], rowCount: 1 };
            if (sql.includes('UPDATE action_ledger')) throw new Error('ledger_update_boom');
            if (sql.includes('pg_advisory_unlock')) throw new Error('unlock_dead_socket');
            return { rows: [], rowCount: 0 };
        });
        const store = new PostgresStore(pool);
        await assert.rejects(() => store.acquireLeader(), /ledger_update_boom/);
        assert.deepEqual(clients[0]!.released, [true]);
    }
});

test('PostgresStore.acquireLeader heartbeat verifies pg_locks ownership and release always cleans up in try/finally', async () => {
    // 1. Heartbeat detects lost lock via pg_locks and invokes onLost once + destroys connection
    {
        let owned = true;
        let heartbeats = 0;
        const { pool, clients } = makePool(sql => {
            if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }], rowCount: 1 };
            if (sql.includes('FROM pg_locks')) {
                heartbeats++;
                return { rows: [{ owned }], rowCount: 1 };
            }
            return { rows: [], rowCount: 0 };
        });
        const store = new PostgresStore(pool);
        let lostCount = 0;
        const release = await store.acquireLeader(() => { lostCount++; }, 15);
        assert.ok(release);
        await new Promise(r => setTimeout(r, 40));
        assert.ok(heartbeats >= 1);
        assert.equal(lostCount, 0);

        owned = false;
        for (let i = 0; i < 40 && lostCount === 0; i++) await new Promise(r => setTimeout(r, 10));
        assert.equal(lostCount, 1);
        assert.deepEqual(clients[0]!.released, [true]);
        // Calling release after loss is a safe idempotent no-op
        await release();
        assert.equal(clients[0]!.released.length, 1);
    }

    // 2. Heartbeat query error invokes onLost once + destroys connection
    {
        const { pool, clients } = makePool(sql => {
            if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }], rowCount: 1 };
            if (sql.includes('FROM pg_locks')) throw new Error('socket_reset');
            return { rows: [], rowCount: 0 };
        });
        const store = new PostgresStore(pool);
        let lostCount = 0;
        const release = await store.acquireLeader(() => { lostCount++; }, 15);
        assert.ok(release);
        for (let i = 0; i < 40 && lostCount === 0; i++) await new Promise(r => setTimeout(r, 10));
        assert.equal(lostCount, 1);
        assert.deepEqual(clients[0]!.released, [true]);
        await release();
    }

    // 3. Release closure runs clearInterval and c.release(true) even when pg_advisory_unlock throws
    {
        let heartbeatsAfterRelease = 0;
        let releasedNow = false;
        const { pool, clients } = makePool(sql => {
            if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }], rowCount: 1 };
            if (sql.includes('FROM pg_locks')) {
                if (releasedNow) heartbeatsAfterRelease++;
                return { rows: [{ owned: true }], rowCount: 1 };
            }
            if (sql.includes('pg_advisory_unlock')) throw new Error('unlock_failed');
            return { rows: [], rowCount: 0 };
        });
        const store = new PostgresStore(pool);
        const release = await store.acquireLeader(() => {}, 15);
        assert.ok(release);
        releasedNow = true;
        await assert.rejects(() => release(), /unlock_failed/);
        assert.deepEqual(clients[0]!.released, [true]);
        assert.equal(clients[0]!.listenerCount('error'), 0);
        await new Promise(r => setTimeout(r, 40));
        assert.equal(heartbeatsAfterRelease, 0);
    }
});

test('MySqlStore.acquireLeader releases healthy connection on GET_LOCK=0 and destroys on NULL or error', async () => {
    for (const lockedValue of [0, '0'] as const) {
        const { pool, clients } = makePool(sql => {
            if (sql.includes('GET_LOCK')) return { rows: [{ locked: lockedValue }], rowCount: 1 };
            return { rows: [], rowCount: 0 };
        });
        const store = new MySqlStore(pool);
        assert.equal(await store.acquireLeader(), null);
        assert.equal(clients[0]!.released.length, 1, `expected release() for locked=${JSON.stringify(lockedValue)}`);
        assert.equal(clients[0]!.destroyed, 0, `expected NO destroy() for locked=${JSON.stringify(lockedValue)}`);
    }

    // NULL from GET_LOCK indicates error -> must destroy, not release
    {
        const { pool, clients } = makePool(sql => {
            if (sql.includes('GET_LOCK')) return { rows: [{ locked: null }], rowCount: 1 };
            return { rows: [], rowCount: 0 };
        });
        const store = new MySqlStore(pool);
        assert.equal(await store.acquireLeader(), null);
        assert.equal(clients[0]!.released.length, 0);
        assert.equal(clients[0]!.destroyed, 1);
    }

    // Query exception -> must destroy and rethrow
    {
        const { pool, clients } = makePool(sql => {
            if (sql.includes('GET_LOCK')) throw new Error('connection_lost');
            return { rows: [], rowCount: 0 };
        });
        const store = new MySqlStore(pool);
        await assert.rejects(() => store.acquireLeader(), /connection_lost/);
        assert.equal(clients[0]!.released.length, 0);
        assert.equal(clients[0]!.destroyed, 1);
    }
});

test('database.ts resolves db dir independently of cwd, tracks PG applied[] & inTx rollback, and verifies 001-005', async t => {
    // 1. resolveDbDir() is invariant under process.chdir
    const origCwd = process.cwd();
    const initialDir = resolveDbDir();
    const otherCwd = await mkdtemp(join(tmpdir(), 'db-cwd-'));
    t.after(async () => {
        process.chdir(origCwd);
        await rm(otherCwd, { recursive: true, force: true });
    });
    process.chdir(otherCwd);
    assert.equal(resolveDbDir(), initialDir);
    process.chdir(origCwd);

    // Prepare synthetic 001-005 migration files for both PG and MySQL
    const tempDb = await mkdtemp(join(tmpdir(), 'db-mig-'));
    t.after(() => rm(tempDb, { recursive: true, force: true }));
    await mkdir(join(tempDb, 'mysql'), { recursive: true });
    const files = [
        ['001_initial.sql', 'CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY); CREATE TABLE t1 (id int);'],
        ['002_usage.sql', 'CREATE TABLE t2 (id int);'],
        ['003_historical.sql', 'CREATE TABLE t3 (id int);'],
        ['004_packs.sql', 'CREATE TABLE t4 (id int);'],
        ['005_indexes_and_precision.sql', '-- expand-only indexes\nCREATE INDEX idx_t1 ON t1(id);\n-- trailing comment'],
    ] as const;
    for (const [name, content] of files) {
        await writeFile(join(tempDb, name), content);
        await writeFile(join(tempDb, 'mysql', name), content);
    }

    // 2. PostgreSQL migrateDatabase populates applied[] for missing versions only
    {
        const present = new Set<string>(['001', '002', '003', '004']);
        const { pool, clients } = makePool((sql, values) => {
            if (sql.startsWith('SELECT version FROM schema_migrations WHERE version=$1')) {
                const v = String(values?.[0]);
                return { rows: present.has(v) ? [{ version: v }] : [], rowCount: present.has(v) ? 1 : 0 };
            }
            if (sql.includes('idx_t1')) present.add('005');
            return { rows: [], rowCount: 0 };
        });
        const first = await migrateDatabase(pool, 'postgres', undefined, tempDb);
        assert.deepEqual(first.applied, ['005']);
        assert.deepEqual(clients[0]!.released, [undefined]);
        const second = await migrateDatabase(pool, 'postgres', undefined, tempDb);
        assert.deepEqual(second.applied, []);
    }

    // 3. PostgreSQL migrateDatabase fresh DB applies all 001..005
    {
        const present = new Set<string>();
        const { pool } = makePool((sql, values) => {
            if (sql.startsWith('SELECT version FROM schema_migrations WHERE version=$1')) {
                const v = String(values?.[0]);
                return { rows: present.has(v) ? [{ version: v }] : [], rowCount: present.has(v) ? 1 : 0 };
            }
            return { rows: [], rowCount: 0 };
        });
        const res = await migrateDatabase(pool, 'postgres', undefined, tempDb);
        assert.deepEqual(res.applied, [...EXPECTED_MIGRATIONS]);
    }

    // 4. Missing migration file does NOT issue ROLLBACK (inTx is false, pool not even touched)
    {
        const emptyDir = await mkdtemp(join(tmpdir(), 'db-empty-'));
        t.after(() => rm(emptyDir, { recursive: true, force: true }));
        const { pool, clients } = makePool(() => ({ rows: [], rowCount: 0 }));
        await assert.rejects(() => migrateDatabase(pool, 'postgres', undefined, emptyDir), /ENOENT/);
        assert.equal(clients.length, 0);
    }

    // 5. PostgreSQL migration failure inside tx with failing ROLLBACK evicts connection and preserves original error
    {
        const rollbackErr = new Error('rollback_socket_broken');
        const { pool, clients } = makePool(sql => {
            if (sql.startsWith('SELECT version FROM schema_migrations')) return { rows: [], rowCount: 0 };
            if (sql.includes('CREATE TABLE t1')) throw new Error('ddl_failed');
            if (sql === 'ROLLBACK') throw rollbackErr;
            return { rows: [], rowCount: 0 };
        });
        await assert.rejects(() => migrateDatabase(pool, 'postgres', undefined, tempDb), /ddl_failed/);
        assert.equal(clients[0]!.released.length, 1);
        assert.equal(clients[0]!.released[0], rollbackErr);
    }

    // 6. MySQL migrateDatabase runs beforeChange once when 005 is pending, passes 300s timeout, and ignores comment-only chunks
    {
        const present = new Set<string>(['001', '002', '003', '004']);
        const executed: { sql: string; timeoutMs?: number }[] = [];
        const { pool, clients } = makePool((sql, values, _c, options) => {
            executed.push({ sql, timeoutMs: options?.timeoutMs });
            if (sql.includes('GET_LOCK')) return { rows: [{ locked: 1 }], rowCount: 1 };
            if (sql.startsWith('SELECT version FROM schema_migrations WHERE version=?')) {
                const v = String(values?.[0]);
                return { rows: present.has(v) ? [{ version: v }] : [], rowCount: present.has(v) ? 1 : 0 };
            }
            if (sql.includes('idx_t1')) present.add('005');
            return { rows: [], rowCount: 0 };
        });
        let backupRuns = 0;
        const res = await migrateDatabase(pool, 'mysql', async () => { backupRuns++; return { ok: true }; }, tempDb);
        assert.deepEqual(res.applied, ['005']);
        assert.deepEqual(res.before, { ok: true });
        assert.equal(backupRuns, 1);
        assert.ok(!executed.some(e => e.sql.startsWith('-- trailing')), 'comment-only chunk must not be executed as SQL');
        const idxExec = executed.find(e => e.sql.includes('idx_t1'));
        assert.equal(idxExec?.timeoutMs, 300000);
        assert.equal(clients[0]!.destroyed, 1);
    }

    // 6b. MySQL partial 005 retry ignores ER_DUP_KEYNAME (1061) on non-unique CREATE INDEX but still fails on other errors
    {
        await writeFile(
            join(tempDb, 'mysql', '005_indexes_and_precision.sql'),
            "-- expand-only indexes\nCREATE INDEX idx_first ON t1(id);\nCREATE INDEX idx_second ON t2(id);\nINSERT INTO schema_migrations(version) VALUES('005');",
        );
        const present = new Set<string>(['001', '002', '003', '004']);
        const createdIndexes = new Set<string>();
        let failSecondOnce = true;
        const { pool } = makePool((sql, values) => {
            if (sql.includes('GET_LOCK')) return { rows: [{ locked: 1 }], rowCount: 1 };
            if (sql.startsWith('SELECT version FROM schema_migrations WHERE version=?')) {
                const v = String(values?.[0]);
                return { rows: present.has(v) ? [{ version: v }] : [], rowCount: present.has(v) ? 1 : 0 };
            }
            if (sql.includes('CREATE INDEX idx_first')) {
                if (createdIndexes.has('idx_first')) {
                    throw Object.assign(new Error('Duplicate key name'), { code: 'ER_DUP_KEYNAME', errno: 1061 });
                }
                createdIndexes.add('idx_first');
            }
            if (sql.includes('CREATE INDEX idx_second')) {
                if (failSecondOnce) {
                    failSecondOnce = false;
                    throw new Error('transient_ddl_failure');
                }
                createdIndexes.add('idx_second');
            }
            if (sql.includes("VALUES('005')")) present.add('005');
            return { rows: [], rowCount: 0 };
        });
        await assert.rejects(() => migrateDatabase(pool, 'mysql', undefined, tempDb), /transient_ddl_failure/);
        assert.equal(createdIndexes.has('idx_first'), true);
        assert.equal(present.has('005'), false);

        // Retry succeeds cleanly despite ER_DUP_KEYNAME on already-created idx_first
        const retried = await migrateDatabase(pool, 'mysql', undefined, tempDb);
        assert.deepEqual(retried.applied, ['005']);
        assert.equal(createdIndexes.has('idx_second'), true);
        assert.equal(present.has('005'), true);

        // Non-index statements (or CREATE UNIQUE INDEX) must NOT swallow ER_DUP_KEYNAME
        await writeFile(
            join(tempDb, 'mysql', '005_indexes_and_precision.sql'),
            'CREATE UNIQUE INDEX idx_unique ON t1(id);',
        );
        present.delete('005');
        const { pool: uniquePool } = makePool((sql, values) => {
            if (sql.includes('GET_LOCK')) return { rows: [{ locked: 1 }], rowCount: 1 };
            if (sql.startsWith('SELECT version FROM schema_migrations WHERE version=?')) {
                const v = String(values?.[0]);
                return { rows: present.has(v) ? [{ version: v }] : [], rowCount: present.has(v) ? 1 : 0 };
            }
            if (sql.includes('CREATE UNIQUE INDEX')) {
                throw Object.assign(new Error('Duplicate key name'), { code: 'ER_DUP_KEYNAME', errno: 1061 });
            }
            return { rows: [], rowCount: 0 };
        });
        await assert.rejects(() => migrateDatabase(uniquePool, 'mysql', undefined, tempDb), /Duplicate key name/);
    }

    // 7. assertMigrated checks ALL expected versions 001..005
    {
        const present = new Set<string>(['001', '002', '003', '004']);
        const { pool } = makePool(() => ({ rows: [...present].map(version => ({ version })), rowCount: present.size }));
        await assert.rejects(() => assertMigrated(pool, 'postgres'), /migration_005_required/);
        present.add('005');
        await assertMigrated(pool, 'postgres');
        await assertMigrated(pool, 'mysql');
        present.delete('002');
        await assert.rejects(() => assertMigrated(pool, 'mysql'), /migration_002_required/);
    }
});

test('SELECT-first getSettings() issues only SELECT when guild exists and INSERT + re-SELECT only when missing', async () => {
    // PostgreSQL: existing row -> 1 SELECT, 0 INSERT
    {
        const { pool, poolQueries } = makePool(sql => {
            if (sql.startsWith('SELECT settings,revision')) {
                return { rows: [{ settings: DEFAULT_SETTINGS, revision: 3 }], rowCount: 1 };
            }
            throw new Error(`unexpected query: ${sql}`);
        });
        const store = new PostgresStore(pool);
        const s = await store.getSettings(G);
        assert.equal(s.revision, 3);
        assert.equal(poolQueries.length, 1);
        assert.ok(poolQueries[0]!.sql.startsWith('SELECT settings,revision FROM guilds WHERE id=$1'));
    }

    // MySQL: existing row -> 1 SELECT, 0 INSERT
    {
        const { pool, poolQueries } = makePool(sql => {
            if (sql.startsWith('SELECT settings,revision')) {
                return { rows: [{ settings: DEFAULT_SETTINGS, revision: 5 }], rowCount: 1 };
            }
            throw new Error(`unexpected query: ${sql}`);
        });
        const store = new MySqlStore(pool);
        const s = await store.getSettings(G);
        assert.equal(s.revision, 5);
        assert.equal(poolQueries.length, 1);
        assert.ok(poolQueries[0]!.sql.startsWith('SELECT settings,revision FROM guilds WHERE id=?'));
    }

    // Missing guild -> SELECT, INSERT, re-SELECT (both PG and MySQL)
    for (const kind of ['postgres', 'mysql'] as const) {
        let inserted = false;
        const { pool, poolQueries } = makePool(sql => {
            if (sql.startsWith('SELECT settings,revision')) {
                return inserted
                    ? { rows: [{ settings: DEFAULT_SETTINGS, revision: 1 }], rowCount: 1 }
                    : { rows: [], rowCount: 0 };
            }
            if (sql.startsWith('INSERT INTO guilds')) {
                inserted = true;
                return { rows: [], rowCount: 1 };
            }
            throw new Error(`unexpected query: ${sql}`);
        });
        const store = kind === 'postgres' ? new PostgresStore(pool) : new MySqlStore(pool);
        const s = await store.getSettings(G);
        assert.equal(s.revision, 1);
        assert.equal(poolQueries.length, 3);
        assert.ok(poolQueries[0]!.sql.startsWith('SELECT'));
        assert.ok(poolQueries[1]!.sql.startsWith('INSERT INTO guilds'));
        assert.ok(poolQueries[2]!.sql.startsWith('SELECT'));
    }

    // MySQL inside tx uses FOR SHARE on fallback re-select to avoid stale InnoDB REPEATABLE READ snapshot
    {
        let inserted = false;
        const txQueries: string[] = [];
        const conn: SqlClient = {
            async query(sql) {
                txQueries.push(sql);
                if (sql.startsWith('INSERT INTO guilds')) { inserted = true; return { rows: [], rowCount: 1 }; }
                if (sql.startsWith('SELECT settings,revision')) {
                    return inserted ? { rows: [{ settings: DEFAULT_SETTINGS, revision: 1 }], rowCount: 1 } : { rows: [], rowCount: 0 };
                }
                return { rows: [], rowCount: 0 };
            },
        };
        const { pool } = makePool(() => ({ rows: [], rowCount: 0 }));
        const store = new MySqlStore(pool, conn);
        await store.getSettings(G);
        assert.ok(txQueries[2]!.includes('FOR SHARE'));
    }
});

test('SqlStore transactions preserve original error and evict broken connection when ROLLBACK throws', async () => {
    // PostgreSQL withGuild
    {
        const rbErr = new Error('pg_rollback_dead');
        const { pool, clients } = makePool(sql => {
            if (sql === 'ROLLBACK') throw rbErr;
            return { rows: [], rowCount: 0 };
        });
        const store = new PostgresStore(pool);
        await assert.rejects(() => store.withGuild(G, async () => { throw new Error('work_failed'); }), /work_failed/);
        // MockClient implements destroy() so confirm Postgres client without destroy() calls release(rbErr)
        assert.equal(clients[0]!.destroyed, 1);

        // Pure PG client without destroy()
        let releasedWith: Error | boolean | undefined;
        const pgClient: SqlClient = {
            async query(sql) {
                if (sql === 'ROLLBACK') throw rbErr;
                return { rows: [], rowCount: 0 };
            },
            release(err) { releasedWith = err; },
        };
        const pgPool: SqlPool = {
            query: pgClient.query,
            connect: async () => pgClient,
            end: async () => {},
        };
        const pgStore = new PostgresStore(pgPool);
        await assert.rejects(() => pgStore.withGuild(G, async () => { throw new Error('pg_work_failed'); }), /pg_work_failed/);
        assert.equal(releasedWith, rbErr);
    }

    // MySQL withGuild and claim
    {
        const { pool, clients } = makePool(sql => {
            if (sql === 'ROLLBACK') throw new Error('mysql_rollback_dead');
            if (sql.startsWith('SELECT id FROM guilds')) return { rows: [{ id: G }], rowCount: 1 };
            return { rows: [], rowCount: 0 };
        });
        const store = new MySqlStore(pool);
        await assert.rejects(() => store.withGuild(G, async () => { throw new Error('mysql_work_failed'); }), /mysql_work_failed/);
        assert.equal(clients[0]!.destroyed, 1);
        assert.equal(clients[0]!.released.length, 0);
    }
});

test('MySqlStore.messageEvaluations uses functional index expression with explicit utf8mb4_bin collation matching migration 005', async () => {
    const { pool, poolQueries } = makePool(() => ({ rows: [], rowCount: 0 }));
    const store = new MySqlStore(pool);
    await store.messageEvaluations(G, '999999999999999999');
    assert.equal(poolQueries.length, 1);
    assert.ok(
        poolQueries[0]!.sql.includes("CAST(JSON_UNQUOTE(JSON_EXTRACT(data, '$.messageId')) AS CHAR(32)) COLLATE utf8mb4_bin=?"),
        `expected functional index expression with COLLATE utf8mb4_bin in SQL, got: ${poolQueries[0]!.sql}`,
    );
});

test('SqlStore and MemoryStore dashboardSummary compute counts and recent 10 without full-table loads', async () => {
    // MemoryStore parity test
    const mem = new MemoryStore();
    for (let i = 0; i < 3; i++) {
        const img: ReferenceImage = {
            ...baseRecord(G, randomUUID()), name: `img-${i}`, groupId: null, enabled: i < 2,
            objectKey: `k${i}`, sha256: 'a'.repeat(64), bytes: 10, width: 10, height: 10, createdBy: '1',
        };
        await mem.put('images', img, 0);
    }
    for (let i = 0; i < 2; i++) {
        const rule: Rule = {
            ...baseRecord(G, randomUUID()), name: `rule-${i}`, type: 'any_image', referenceId: null, groupId: null,
            mode: 'exact', threshold: 0.7, action: 'warn', timeoutSeconds: 60, deleteMessage: false, priority: 0,
            enabled: i === 0, automatic: false, secondVerification: false, reason: 'r', approval: null,
        };
        await mem.put('rules', rule, 0);
    }
    const ev: Evaluation = {
        ...baseRecord(G, randomUUID()), messageId: '1', channelId: '2', userId: '3', attachmentId: '4',
        matches: [], outcome: 'clean', error: null, inputTokens: 0, model: 'jev-1.14.0', test: false,
    };
    await mem.put('evaluations', ev, 0);

    for (let i = 0; i < 12; i++) {
        const ts = new Date(Date.UTC(2026, 5, 1, 0, 0, i)).toISOString();
        const event: ModerationEvent = {
            ...baseRecord(G, randomUUID()), createdAt: ts, updatedAt: ts,
            messageId: String(1000000 + i), channelId: '2', userId: '3', ruleId: null,
            intended: 'warn', actual: i % 3 === 0 ? 'warn:success' : 'suppressed', reason: 'r', matches: [], reviewStatus: null,
        };
        await mem.put('events', event, 0);
    }
    const summary = await mem.dashboardSummary(G);
    assert.deepEqual(summary.counts, {
        images: 2,
        rules: 1,
        evaluations: 1,
        events: 12,
        successful: 4,
        suppressedOrFailed: 8,
    });
    assert.equal(summary.recent.length, 10);
    assert.equal(summary.recent[0]!.messageId, '1000011');
    assert.equal(summary.recent[9]!.messageId, '1000002');

    // SqlStore (PG & MySQL) uses aggregate COUNT(*) + LIMIT 10 queries (zero full-table SELECTs)
    for (const kind of ['postgres', 'mysql'] as const) {
        const sampleEvent: ModerationEvent = {
            ...baseRecord(G, randomUUID()), messageId: '123456', channelId: '2', userId: '3', ruleId: null,
            intended: 'delete', actual: 'delete:success', reason: 'r', matches: [], reviewStatus: null,
        };
        const { pool, poolQueries } = makePool(sql => {
            if (sql.includes('COUNT(*)')) {
                return { rows: [{ images: '2', rules: '1', evaluations: '5', events: '12', successful: '4' }], rowCount: 1 };
            }
            if (sql.includes('LIMIT 10')) {
                return { rows: [{ data: sampleEvent }], rowCount: 1 };
            }
            throw new Error(`unexpected full-table query: ${sql}`);
        });
        const store = kind === 'postgres' ? new PostgresStore(pool) : new MySqlStore(pool);
        const s = await store.dashboardSummary(G);
        assert.deepEqual(s.counts, { images: 2, rules: 1, evaluations: 5, events: 12, successful: 4, suppressedOrFailed: 8 });
        assert.equal(s.recent.length, 1);
        assert.equal(poolQueries.length, 2);
        assert.ok(poolQueries[1]!.sql.includes('LIMIT 10'));
    }
});

test('MemoryStore and SqlStore keyset pagination never skips same-millisecond records or multi-slot actions', async () => {
    const mem = new MemoryStore();
    const sameTs = '2026-06-01T12:00:00.000Z';
    const olderTs = '2026-06-01T11:59:59.000Z';
    const ids = [
        '00000000-0000-4000-8000-000000000005',
        '00000000-0000-4000-8000-000000000004',
        '00000000-0000-4000-8000-000000000003',
        '00000000-0000-4000-8000-000000000002',
        '00000000-0000-4000-8000-000000000001',
    ];
    for (let i = 0; i < ids.length; i++) {
        const ts = i < 4 ? sameTs : olderTs;
        const audit: Audit = {
            id: ids[i]!, guildId: G, revision: 1, createdAt: ts, updatedAt: ts,
            actor: '1', event: i === 2 ? 'special.match' : 'normal.event', target: `t${i}`, detail: {},
        };
        await mem.put('audit', audit, 0);
    }

    // Walk all 5 records page-by-page (limit=2) using (nextBefore, nextBeforeId)
    const seen: string[] = [];
    let cursor: { before?: string; beforeId?: string } = {};
    while (true) {
        const page = await mem.pageRecords<Audit>('audit', G, { ...cursor, limit: 2 });
        assert.equal(page.totalRetained, 5);
        seen.push(...page.items.map(r => r.id));
        if (!page.nextBefore) {
            assert.equal(page.nextBeforeId, null);
            break;
        }
        assert.ok(page.nextBeforeId);
        cursor = { before: page.nextBefore, beforeId: page.nextBeforeId };
    }
    assert.deepEqual(seen, ids);

    // Search q filter retains guild totalRetained while filtering items
    const filtered = await mem.pageRecords<Audit>('audit', G, { q: 'SPECIAL.MATCH', limit: 500 });
    assert.equal(filtered.items.length, 1);
    assert.equal(filtered.items[0]!.id, ids[2]);
    assert.equal(filtered.totalRetained, 5);
    assert.equal(filtered.nextBefore, null);

    // Invalid cursor rejects cleanly
    await assert.rejects(() => mem.pageRecords('audit', G, { beforeId: ids[0] }), /invalid_cursor/);
    await assert.rejects(() => mem.pageRecords('audit', G, { before: 'not-a-date' }), /invalid_cursor/);
    await assert.rejects(() => mem.pageRecords('audit', G, { before: sameTs, beforeId: 'not-a-uuid' }), /invalid_cursor/);

    // Same-ms multi-slot actions keyset pagination
    const actionRows: ActionRecord[] = [
        { guildId: G, messageId: '200000000000000002', slot: 'user', action: 'timeout', status: 'done', detail: 'd1', createdAt: sameTs },
        { guildId: G, messageId: '200000000000000002', slot: 'log', action: 'log', status: 'done', detail: 'd2', createdAt: sameTs },
        { guildId: G, messageId: '200000000000000002', slot: 'delete', action: 'delete', status: 'done', detail: 'd3', createdAt: sameTs },
        { guildId: G, messageId: '200000000000000001', slot: 'user', action: 'warn', status: 'unknown', detail: 'findme', createdAt: sameTs },
    ];
    for (const a of actionRows) await mem.beginAction(a);

    const seenActions: string[] = [];
    let aCursor: { before?: string; beforeId?: string } = {};
    while (true) {
        const page = await mem.pageActions(G, { ...aCursor, limit: 2 });
        assert.equal(page.totalRetained, 4);
        seenActions.push(...page.items.map(a => `${a.messageId}:${a.slot}`));
        if (!page.nextBefore) break;
        aCursor = { before: page.nextBefore, beforeId: page.nextBeforeId! };
    }
    assert.deepEqual(seenActions, [
        '200000000000000002:user',
        '200000000000000002:log',
        '200000000000000002:delete',
        '200000000000000001:user',
    ]);
    assert.equal((await mem.pageActions(G, { q: 'findme' })).items.length, 1);

    // SqlStore SQL shape check for both PG and MySQL (keyset tuple, bounded limit <= 100, q filter)
    for (const kind of ['postgres', 'mysql'] as const) {
        const { pool, poolQueries } = makePool(sql => {
            if (sql.includes('COUNT(*)')) return { rows: [{ n: '42' }], rowCount: 1 };
            return { rows: [], rowCount: 0 };
        });
        const store = kind === 'postgres' ? new PostgresStore(pool) : new MySqlStore(pool);
        await store.pageRecords('events', G, { before: sameTs, beforeId: ids[0], q: 'Needle', limit: 999 });
        const recSql = poolQueries[0]!.sql;
        assert.ok(recSql.includes('LIMIT 101'), `expected bounded LIMIT 101, got ${recSql}`);
        assert.ok(recSql.includes('ORDER BY updated_at DESC,id DESC'));
        assert.ok(recSql.includes('updated_at<') && recSql.includes('AND id<'));
        assert.ok(poolQueries[0]!.values?.includes('needle'));
        if (kind === 'mysql') {
            assert.ok(poolQueries[0]!.values?.includes('2026-06-01 12:00:00.000'));
        }

        await store.pageActions(G, { before: sameTs, beforeId: '200000000000000002:user', q: 'Unknown', limit: 25 });
        const actSql = poolQueries[2]!.sql;
        assert.ok(actSql.includes('LIMIT 26'));
        assert.ok(actSql.includes('ORDER BY created_at DESC,message_id DESC,slot DESC'));
        assert.ok(actSql.includes('message_id<') && actSql.includes('slot<'));
    }
});

test('maintenance() protects non-terminal scans and prunes expired seen_attachments and action_ledger', async () => {
    // 1. SQL generation verification for both Postgres and MySQL
    for (const kind of ['postgres', 'mysql'] as const) {
        const queries: string[] = [];
        const { pool } = makePool(sql => {
            queries.push(sql);
            return { rows: [], rowCount: 0 };
        });
        const store = kind === 'postgres' ? new PostgresStore(pool) : new MySqlStore(pool);
        await store.maintenance();

        const durableGuildDelete = queries.find(q => q.includes('DELETE') && q.includes('durable_work') && q.includes('guilds'));
        assert.ok(durableGuildDelete, `expected guild durable_work cleanup query for ${kind}`);
        assert.ok(durableGuildDelete.includes("d.kind<>'scan'"));
        for (const terminal of ['completed', 'completed_with_gaps', 'cancelled', 'failed']) {
            assert.ok(durableGuildDelete.includes(`'${terminal}'`));
        }

        const actionDelete = queries.find(q => q.includes('DELETE') && q.includes('action_ledger'));
        assert.ok(actionDelete, `expected action_ledger cleanup query for ${kind}`);
        assert.ok(actionDelete.includes('created_at'));

        const seenDelete = queries.find(q => q.includes('DELETE') && q.includes('seen_attachments'));
        assert.ok(seenDelete, `expected seen_attachments cleanup query for ${kind}`);
        assert.ok(seenDelete.includes('4194304'), 'expected Discord snowflake bit-shift cutoff for seen_attachments');
        assert.ok(seenDelete.includes('NOT EXISTS') && seenDelete.includes('jobs'));
    }

    // 2. Behavioral verification on MemoryStore
    const mem = new MemoryStore();
    const s = await mem.getSettings(G);
    await mem.putSettings(G, { ...s.value, logRetentionDays: 1 }, s.revision);

    const oldMs = Date.now() - 3 * 86400000;
    const freshMs = Date.now() - 60_000;
    const oldIso = new Date(oldMs).toISOString();
    const freshIso = new Date(freshMs).toISOString();
    const toSnowflake = (ms: number) => ((BigInt(ms) - 1420070400000n) << 22n).toString();

    const oldMsg = toSnowflake(oldMs);
    const freshMsg = toSnowflake(freshMs);
    await mem.markSeen(G, oldMsg, '1001');
    await mem.markSeen(G, freshMsg, '1002');
    await mem.beginAction({ guildId: G, messageId: oldMsg, slot: 'user', action: 'warn', status: 'done', detail: '', createdAt: oldIso });
    await mem.beginAction({ guildId: G, messageId: freshMsg, slot: 'user', action: 'warn', status: 'done', detail: '', createdAt: freshIso });

    for (const status of ['running', 'paused', 'throttled', 'budget_paused', 'completed', 'cancelled', 'failed'] as const) {
        mem.durable.rows.set(`scan:${status}`, {
            id: `scan:${status}`,
            guild: G,
            kind: 'scan',
            due: oldMs,
            data: { status, createdAt: oldIso },
        });
    }

    await mem.maintenance();

    assert.equal(await mem.seen(G, oldMsg, '1001'), false);
    assert.equal(await mem.seen(G, freshMsg, '1002'), true);
    assert.deepEqual((await mem.actions(G)).map(a => a.messageId), [freshMsg]);

    for (const active of ['running', 'paused', 'throttled', 'budget_paused']) {
        assert.ok(mem.durable.rows.has(`scan:${active}`), `active scan status '${active}' must be preserved`);
    }
    for (const terminal of ['completed', 'cancelled', 'failed']) {
        assert.equal(mem.durable.rows.has(`scan:${terminal}`), false, `expired terminal scan '${terminal}' must be pruned`);
    }
});

test('SqlAnalytics.report enforces runtime q.group allowlist and normalizes NULL currency ordering', async () => {
    const baseQuery = analyticsQuery(new URLSearchParams());

    for (const kind of ['postgres', 'mysql'] as const) {
        const queries: string[] = [];
        const { pool } = makePool(sql => {
            queries.push(sql);
            if (sql.includes('usage_legacy')) return { rows: [{ calls: '0', tokens: '0' }], rowCount: 1 };
            if (sql.includes('usage_tracking')) return { rows: [{ started_at: '2026-01-01T00:00:00.000Z' }], rowCount: 1 };
            return { rows: [], rowCount: 0 };
        });
        const store = kind === 'postgres' ? new PostgresStore(pool) : new MySqlStore(pool);

        // Reject arbitrary SQL injection and prototype keys BEFORE issuing any DB query
        for (const badGroup of ['day; DROP TABLE guilds', 'toString', '__proto__', 'constructor', 'valueOf']) {
            const beforeCount = queries.length;
            await assert.rejects(
                () => store.analytics.report(G, { ...baseQuery, group: badGroup as any }),
                /invalid_group/,
            );
            assert.equal(queries.length, beforeCount, `invalid group '${badGroup}' must not execute SQL`);
        }

        // Verify normalized ORDER BY ..., currency IS NULL, currency for every allowed group
        for (const group of ['summary', 'day', 'model', 'purpose', 'verification', 'outcome'] as const) {
            queries.length = 0;
            await store.analytics.report(G, { ...baseQuery, group });
            const reportSql = queries[0]!;
            const expectedOrder = group === 'summary'
                ? 'ORDER BY currency IS NULL,currency'
                : `ORDER BY ${group === 'purpose' ? purposeSqlExpr(kind) : group},currency IS NULL,currency`;
            assert.ok(reportSql.includes(expectedOrder), `expected '${expectedOrder}' in ${kind} SQL: ${reportSql}`);
        }
    }
});
