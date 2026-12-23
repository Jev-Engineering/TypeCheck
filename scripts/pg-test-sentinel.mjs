/**
 * No-mutation regression: runs the real suite files against the approved database while it is deliberately unfit, and
 * compares every stored row before and after. The bait covers each step that acts on the whole database.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { baseRecord } from '../dist/shared/domain.js';

const SUITES = ['test-postgres.mjs', 'test-auth-persistence.mjs', 'test-postgres-tls.mjs'];

function runSuite(name, url) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [fileURLToPath(new URL(name, import.meta.url))], {
            env: { ...process.env, TEST_DATABASE_URL: url, ALLOW_DATABASE_TESTS: 'true', DATABASE_GUARD_PROBE: '1' },
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 60000,
        });
        let output = '';
        child.stdout.on('data', chunk => { output += chunk; });
        child.stderr.on('data', chunk => { output += chunk; });
        child.once('error', reject);
        child.once('close', code => resolve({ code, output }));
    });
}

/** Every row of every table with its physical version, plus the relations: any insert, update, delete or DDL shows. */
async function snapshot(pool) {
    const relations = (await pool.query("SELECT relname,relkind::text AS kind FROM pg_class WHERE relnamespace='public'::regnamespace ORDER BY relname")).rows;
    const rows = {};
    for (const { relname } of relations.filter(relation => relation.kind === 'r')) {
        rows[relname] = (await pool.query(`SELECT ctid::text AS place,xmin::text AS version,to_jsonb(t) AS content FROM public.${relname} t ORDER BY ctid`)).rows;
    }
    return { relations, rows };
}

async function assertRefused(pool, url, name, expected, { exact = false } = {}) {
    const before = await snapshot(pool);
    const { code, output } = await runSuite(name, url);
    const reasons = /database_test_refused: ([^.]+)\./.exec(output)?.[1].split(', ') ?? [];
    assert.notEqual(code, 0, `${name} must fail on an unfit database`);
    for (const reason of expected) assert.ok(reasons.includes(reason), `${name} must report ${reason}, reported ${reasons.join(', ') || 'no refusal'}`);
    if (exact) assert.deepEqual([...reasons].sort(), [...expected].sort(), `${name} must refuse for this reason alone`);
    const { password } = new URL(url);
    assert.ok(!password || !output.includes(password), `${name} must not print the database password`);
    assert.deepEqual(await snapshot(pool), before, `${name} changed the database although it refused to run`);
}

/**
 * Rows without a guild, one kind at a time, so each refusal stands on its own. The only other reason is this process,
 * which stays connected. maintenance() then runs here to show that the old rows really were its to delete.
 */
async function sharedRowsRefuse({ pool, store, url }) {
    const addNonce = async (id, age) => {
        await store.createNonce(id, 'https://sentinel.invalid');
        if (age) await pool.query("UPDATE auth_nonces SET expires_at=now()-interval '1 day' WHERE hash=$1", [id]);
    };
    const addWork = async (id, age) => {
        await store.durable.change(id, { id, guild: null, kind: 'delay', due: age ? 0 : Date.now() + 3600000, data: {} }, () => {});
        if (age) await pool.query("UPDATE durable_work SET updated_at=now()-interval '8 days' WHERE id=$1", [id]);
    };
    for (const { table, key, add, old } of [
        { table: 'auth_nonces', key: 'hash', add: addNonce, old: true },
        { table: 'auth_nonces', key: 'hash', add: addNonce, old: false },
        { table: 'durable_work', key: 'id', add: addWork, old: true },
        { table: 'durable_work', key: 'id', add: addWork, old: false },
    ]) {
        const id = `sentinel-${randomUUID()}`;
        const remaining = async () => (await pool.query(`SELECT 1 FROM ${table} WHERE ${key}=$1`, [id])).rowCount;
        try {
            await add(id, old);
            assert.equal((await pool.query('SELECT 1 FROM guilds')).rowCount, 0);
            await assertRefused(pool, url, SUITES[0], [`${table}_rows_present`, 'other_sessions_active'], { exact: true });
            assert.equal(await remaining(), 1);
            await store.maintenance();
            assert.equal(await remaining(), old ? 0 : 1);
        } finally {
            await pool.query(`DELETE FROM ${table} WHERE ${key}=$1`, [id]);
        }
    }
}

export async function refusedRunsChangeNothing({ pool, store, url }) {
    const guild = `${Date.now()}31`;
    const message = { guildId: guild, channelId: '123456789', userId: '345678912', bot: false, webhook: false, attachments: [] };
    const receipt = (await pool.query("SELECT version,applied_at FROM schema_migrations WHERE version='005'")).rows[0];
    const nonce = randomUUID();
    assert.ok(receipt);
    try {
        // Bait for claim() and leader recovery: one queued job, one processing job and one attempting action.
        await store.getSettings(guild);
        assert.equal(await store.enqueue({ ...message, messageId: '700000001' }), true);
        assert.ok(await store.claim());
        assert.equal(await store.enqueue({ ...message, messageId: '700000002' }), true);
        assert.equal(await store.beginAction({ guildId: guild, messageId: '700000001', slot: 'user', action: 'timeout', status: 'attempting', detail: '' }), true);
        // Bait for maintenance(): an expired nonce, an expired session and an audit record past retention.
        await store.createNonce(nonce, 'https://sentinel.invalid');
        await pool.query("UPDATE auth_nonces SET expires_at=now()-interval '1 day' WHERE hash=$1", [nonce]);
        await store.createSession(randomUUID(), { guildId: guild, userId: '345678912', expiresAt: Date.now() - 60000 });
        await store.put('audit', baseRecord(guild, randomUUID()), 0);
        await pool.query("UPDATE audit_events SET updated_at=now()-interval '366 days' WHERE guild_id=$1", [guild]);
        // Bait for migrateDatabase(): a missing receipt that any migration run would write again.
        await pool.query("DELETE FROM schema_migrations WHERE version='005'");
        for (const name of SUITES) {
            await assertRefused(pool, url, name, ['guilds_present', 'jobs_in_flight', 'actions_in_flight', 'other_sessions_active']);
        }
    } finally {
        await pool.query('INSERT INTO schema_migrations(version,applied_at) VALUES($1,$2) ON CONFLICT DO NOTHING', [receipt.version, receipt.applied_at]);
        await pool.query('DELETE FROM auth_nonces WHERE hash=$1', [nonce]);
        await pool.query('DELETE FROM guilds WHERE id=$1', [guild]);
    }
    await sharedRowsRefuse({ pool, store, url });
    // An empty database is still refused while another process is connected or leads it.
    const release = await store.acquireLeader();
    assert.ok(release);
    try {
        await assertRefused(pool, url, SUITES[0], ['other_sessions_active', 'typecheck_lock_held']);
    } finally {
        await release();
    }
}
