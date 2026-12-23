import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PostgresStore, type SqlPool } from '../server/postgres.js';

// The image build copies only server, shared, activity and tests, so these files are absent there. CI's npm test has them.
const scripts = new URL('../../scripts/', import.meta.url);
const skip = existsSync(new URL('pg-test-guard.mjs', scripts)) ? false : 'scripts/ is not part of the image build';

type Env = Record<string, string | undefined>;
type Resolver = (host: string, options: { all: true }) => Promise<{ address: string }[]>;
interface Target { host: string; port: number; database: string; url: string; }
interface Rows { rows: Record<string, unknown>[]; }
interface FakePool { connect(): Promise<{ query(sql: string): Promise<Rows>; release(error?: unknown): void }>; end(): Promise<void>; }
type Guard = (open: (url: string) => Promise<FakePool>, env: Env, options: { resolver?: Resolver; waitMs?: number; wholeDatabase?: boolean }) => Promise<Target & { pool: FakePool }>;

const load = async <T>(name: string) => await import(new URL(name, scripts).href) as T;
const targets = () => load<{
    parseTarget(env: Env, engine: string): Target;
    resolveTarget(env: Env, engine: string, resolver?: Resolver): Promise<Target>;
    engineOf(raw?: string): string;
}>('pg-test-target.mjs');

const PG = 'postgresql://guard:s3cret-pw@localhost:5432/guard_test';
const MYSQL = 'mysql://guard:s3cret-pw@127.0.0.1:3306/guard_test';
const allow = (url: string, extra: Env = {}): Env => ({ ALLOW_DATABASE_TESTS: 'true', TEST_DATABASE_URL: url, ...extra });
const loopback: Resolver = async () => [{ address: '::1' }, { address: '127.0.0.1' }];

/** Matches a refusal by reason and checks that it gives away nothing from the URL. */
const refusal = (reason: string) => (error: unknown) => {
    const { message, reasons } = error as Error & { reasons?: string[] };
    assert.ok(reasons?.includes(reason), `expected ${reason}, got ${message}`);
    assert.ok(!message.includes('s3cret-pw'));
    return true;
};

test('database guard accepts every address the current runners use and pins localhost to loopback', { skip }, async () => {
    const { resolveTarget } = await targets();
    for (const [engine, url, expected] of [
        // ci.yml, tests job (npm run test:postgres and test-auth-persistence.mjs).
        ['postgres', 'postgresql://guard:test-only-password@localhost:5432/guard_test', 'postgresql://guard:test-only-password@127.0.0.1:5432/guard_test'],
        // ci.yml, mysql job.
        ['mysql', 'mysql://guard:test-only-password@127.0.0.1:3306/guard_test', 'mysql://guard:test-only-password@127.0.0.1:3306/guard_test'],
        // scripts/test-compose.mjs and scripts/test-pack-databases.mjs publish random ports.
        ['postgres', 'postgresql://guard:isolated-test-only-password@127.0.0.1:49153/guard', 'postgresql://guard:isolated-test-only-password@127.0.0.1:49153/guard'],
        ['postgres', 'postgresql://postgres:pack-test-only@127.0.0.1:49154/pack_test', 'postgresql://postgres:pack-test-only@127.0.0.1:49154/pack_test'],
    ] as const) {
        assert.equal((await resolveTarget(allow(url), engine, loopback)).url, expected);
    }
    const ipv6 = await resolveTarget(allow(PG), 'postgres', async () => [{ address: '::1' }]);
    assert.equal(ipv6.url, 'postgresql://guard:s3cret-pw@[::1]:5432/guard_test');
});

test('database guard refuses unsafe URLs before opening a connection', { skip }, async () => {
    const { guardPostgres } = await load<{ guardPostgres: Guard }>('pg-test-guard.mjs');
    const base = 'postgresql://guard:s3cret-pw@';
    const cases: [string, string][] = [
        // Hosts: remote, lists, encodings, short forms, look-alikes and sockets.
        [`${base}db.example.com:5432/guard_test`, 'host_not_loopback'],
        [`${base}127.0.0.1,db.example.com:5432/guard_test`, 'host_not_loopback'],
        [`${base}127.0.0.1:5432,db.example.com:5432/guard_test`, 'malformed_url'],
        [`${base}%31%32%37.0.0.1:5432/guard_test`, 'host_not_loopback'],
        [`${base}127.0.0.1.example.com:5432/guard_test`, 'host_not_loopback'],
        [`${base}localhost.:5432/guard_test`, 'host_not_loopback'],
        [`${base}127.1:5432/guard_test`, 'host_not_loopback'],
        [`${base}0.0.0.0:5432/guard_test`, 'host_not_loopback'],
        [`${base}[::ffff:10.0.0.1]:5432/guard_test`, 'host_not_loopback'],
        [`${base}%2Fvar%2Frun%2Fpostgresql:5432/guard_test`, 'host_not_loopback'],
        ['postgresql:///guard_test', 'host_not_loopback'],
        ['socket:/var/run/postgresql?db=guard_test', 'unsupported_scheme'],
        // Parameters that a driver would let replace the visible address or session.
        [`${base}localhost:5432/guard_test?host=db.example.com`, 'url_parameters_not_allowed'],
        [`${base}localhost:5432/guard_test?host=/var/run/postgresql`, 'url_parameters_not_allowed'],
        [`${base}localhost:5432/guard_test?options=-csearch_path%3Dlive`, 'url_parameters_not_allowed'],
        [`${base}localhost:5432/guard_test?`, 'url_parameters_not_allowed'],
        [`${base}localhost:5432/guard_test#x`, 'url_parameters_not_allowed'],
        // Database names: exact text only.
        ...['guard_test2', 'guard_test_prod', 'my_guard_test', 'Guard_Test', 'guard%5Ftest', 'guard_test/', 'guard_test%00', 'guard-test', 'cost_test', 'postgres', '']
            .map((name): [string, string] => [`${base}localhost:5432/${name}`, 'database_name_not_disposable']),
        // The name of a real Compose deployment passes only with the fixture login on another port.
        ['postgresql://guard:s3cret-pw@127.0.0.1:49153/guard', 'database_name_not_disposable'],
        ['postgresql://other:isolated-test-only-password@127.0.0.1:49153/guard', 'database_name_not_disposable'],
        ['postgresql://guard:isolated-test-only-password@127.0.0.1:5432/guard', 'database_name_not_disposable'],
        // Parts that a driver would otherwise fill in from its environment.
        [`${base}localhost/guard_test`, 'explicit_port_required'],
        ['postgresql://localhost:5432/guard_test', 'explicit_user_required'],
        [`${base}local\thost:5432/guard_test`, 'malformed_url'],
        [`${base}localhost:5432\\@db.example.com/guard_test`, 'malformed_url'],
        ['postgresql://guard:s3cret-pw%@localhost:5432/guard_test', 'malformed_url'],
        [MYSQL, 'unsupported_scheme'],
        ['', 'test_database_url_required'],
    ];
    const open = async () => { throw new Error('a connection was opened'); };
    for (const [url, reason] of cases) {
        await assert.rejects(guardPostgres(open, allow(url), { resolver: loopback }), refusal(reason), url);
    }
    for (const flag of [undefined, '', '1', 'TRUE', 'yes']) {
        await assert.rejects(guardPostgres(open, { ...allow(PG), ALLOW_DATABASE_TESTS: flag }, { resolver: loopback }), refusal('allow_database_tests_required'));
    }
    for (const addresses of [['10.0.0.5'], ['127.0.0.1', '10.0.0.5'], ['128.0.0.1'], []]) {
        const resolver: Resolver = async () => addresses.map(address => ({ address }));
        await assert.rejects(guardPostgres(open, allow(PG), { resolver }), refusal('localhost_not_loopback'));
    }
});

test('database guard refuses PG* variables that redirect or contradict the URL', { skip }, async () => {
    const { parseTarget, engineOf } = await targets();
    for (const [name, value] of Object.entries({
        PGHOSTADDR: '10.0.0.5', PGSERVICE: 'live', PGSERVICEFILE: '/tmp/pg_service.conf', PGOPTIONS: '-c search_path=live',
        PGHOST: 'db.example.com', PGPORT: '6432', PGUSER: 'owner', PGDATABASE: 'live',
    })) {
        assert.throws(() => parseTarget(allow(PG, { [name]: value }), 'postgres'), refusal(`environment_override_${name}`));
        assert.equal(parseTarget(allow(MYSQL, { [name]: value }), 'mysql').database, 'guard_test');
    }
    const same = { PGHOST: 'localhost', PGPORT: '5432', PGUSER: 'guard', PGDATABASE: 'guard_test', PGOPTIONS: '' };
    assert.equal(parseTarget(allow(PG, same), 'postgres').database, 'guard_test');
    assert.equal(engineOf(PG), 'postgres');
    assert.equal(engineOf(MYSQL), 'mysql');
    assert.throws(() => engineOf('https://localhost/guard_test'), refusal('unsupported_scheme'));
    assert.throws(() => engineOf(undefined), refusal('test_database_url_required'));
});

const TABLES = ['guilds', 'jobs', 'action_ledger', 'durable_work', 'auth_nonces', 'sessions', 'seen_attachments', 'image_evaluations',
    'moderation_events', 'audit_events', 'calibration_trials', 'usage_attempts', 'usage_legacy', 'usage_daily'];
/** A scripted PostgreSQL server: fit by default, with any answer replaced by `state`, one entry per inspection. */
function fakePostgres(...states: { session?: Record<string, unknown>; tables?: Record<string, unknown>[]; found?: string[]; fail?: boolean }[]) {
    const log: string[] = [], released: unknown[] = [];
    let ended = 0, inspection = -1;
    const pool: FakePool = {
        end: async () => { ended++; },
        connect: async () => {
            inspection++;
            const state = states[Math.min(inspection, states.length - 1)] ?? {};
            return {
                release: error => { released.push(error); },
                query: async sql => {
                    log.push(sql);
                    if (state.fail && sql.includes('pg_stat_activity')) throw new Error('statement timeout');
                    if (sql.includes('pg_stat_activity')) {
                        return { rows: [{ database: 'guard_test', schema: 'public', replica: false, sessions: 0, prepared: 0, locks: 0, ...state.session }] };
                    }
                    if (sql.includes('pg_class')) return { rows: state.tables ?? TABLES.map(name => ({ schema: 'public', name })) };
                    const table = /FROM public\.(\w+)/.exec(sql)?.[1];
                    const kind = sql.includes('WHERE TRUE') ? table : `${table}:filtered`;
                    return { rows: table ? [{ found: (state.found ?? []).includes(kind!) }] : [] };
                },
            };
        },
    };
    return { pool, log, released, ended: () => ended };
}

test('PostgreSQL guard approves only an idle, empty, isolated database and never writes', { skip }, async () => {
    const { guardPostgres } = await load<{ guardPostgres: Guard }>('pg-test-guard.mjs');
    const options = { resolver: loopback, waitMs: 0 };
    const readOnly = (log: string[]) => {
        assert.equal(log[0], 'BEGIN TRANSACTION READ ONLY');
        for (const sql of log) assert.match(sql, /^(BEGIN TRANSACTION READ ONLY|SELECT\b[\s\S]*|ROLLBACK)$/);
    };

    const fit = fakePostgres({});
    let opened = '';
    const approved = await guardPostgres(async url => { opened = url; return fit.pool; }, allow(PG), options);
    assert.equal(opened, 'postgresql://guard:s3cret-pw@127.0.0.1:5432/guard_test');
    assert.equal(approved.url, opened);
    assert.equal(approved.pool, fit.pool);
    assert.equal(fit.ended(), 0);
    readOnly(fit.log);

    // A database that was never migrated has none of the tables, so none of them is read.
    const blank = fakePostgres({ tables: [] });
    await guardPostgres(async () => blank.pool, allow(PG), options);
    assert.ok(!blank.log.some(sql => sql.includes('FROM public.')));

    for (const [state, reason] of [
        [{ session: { database: 'live' } }, 'connected_to_another_database'],
        [{ session: { schema: 'tenant' } }, 'unexpected_schema'],
        [{ tables: [{ schema: 'tenant', name: 'guilds' }] }, 'unexpected_schema'],
        [{ session: { replica: true } }, 'server_is_a_replica'],
        [{ session: { prepared: 1 } }, 'prepared_transactions_present'],
        [{ session: { sessions: 1 } }, 'other_sessions_active'],
        [{ session: { sessions: undefined } }, 'other_sessions_active'],
        [{ session: { locks: 1 } }, 'typecheck_lock_held'],
        [{ found: ['guilds'] }, 'guilds_present'],
        [{ found: ['jobs:filtered'] }, 'jobs_in_flight'],
        [{ found: ['action_ledger:filtered'] }, 'actions_in_flight'],
        [{ found: ['durable_work:filtered'] }, 'application_gateway_present'],
    ] as const) {
        const fake = fakePostgres(state as Parameters<typeof fakePostgres>[0]);
        await assert.rejects(guardPostgres(async () => fake.pool, allow(PG), options), refusal(reason));
        assert.equal(fake.ended(), 1, reason);
        readOnly(fake.log);
    }

    // An inspection that fails is not an approval, and its open transaction is not returned to the pool.
    const broken = fakePostgres({ fail: true });
    await assert.rejects(guardPostgres(async () => broken.pool, allow(PG), options), /statement timeout/);
    assert.deepEqual(broken.released, [true]);
    assert.equal(broken.ended(), 1);
});

test('PostgreSQL guard refuses every row that maintenance could delete, each on its own and without any guild', { skip }, async () => {
    const { guardPostgres, WHOLE_DATABASE } = await load<{ guardPostgres: Guard; WHOLE_DATABASE: { table: string; where: string }[] }>('pg-test-guard.mjs');
    const reasonsFor = async (found: string[], wholeDatabase?: boolean) => {
        const fake = fakePostgres({ found });
        try {
            await guardPostgres(async () => fake.pool, allow(PG), { resolver: loopback, waitMs: 0, wholeDatabase });
            return [];
        } catch (error) {
            assert.equal(fake.ended(), 1);
            return (error as { reasons: string[] }).reasons;
        }
    };

    // The statements come from the store itself, so a table added to maintenance(), election or claim() fails here.
    const statements: string[] = [];
    const answer = async (sql: string) => { statements.push(sql); return { rows: sql.includes('pg_try_advisory_lock') ? [{ locked: true }] : [], rowCount: 0 }; };
    const pool: SqlPool = { query: answer, connect: async () => ({ query: answer, release: () => {} }), end: async () => {} };
    const store = new PostgresStore(pool);
    await store.maintenance();
    const pruned = new Set(statements.flatMap(sql => [...sql.matchAll(/DELETE FROM (\w+)/g)].map(match => match[1]!)));
    await (await store.acquireLeader())!();
    await store.claim();
    const touched = new Set(statements.flatMap(sql => [...sql.matchAll(/(?:DELETE FROM|UPDATE) (\w+)/g)].map(match => match[1]!)).filter(name => name !== 'SKIP'));
    assert.ok(pruned.has('auth_nonces') && pruned.has('durable_work') && pruned.size >= 13);

    for (const table of new Set([...pruned, ...touched])) {
        assert.ok(WHOLE_DATABASE.some(check => check.table === table && check.where === 'TRUE'), `the guard must check every row of ${table}`);
        assert.deepEqual(await reasonsFor([table]), [`${table}_rows_present`]);
    }

    // The sign-in suite never runs maintenance, so shared rows from earlier suites do not stop it. Guilds and live work do.
    assert.deepEqual(await reasonsFor(['auth_nonces', 'durable_work'], false), []);
    assert.deepEqual(await reasonsFor(['guilds', 'jobs:filtered'], false), ['guilds_present', 'jobs_in_flight']);
});

test('PostgreSQL guard waits only for sessions that are closing', { skip }, async () => {
    const { guardPostgres } = await load<{ guardPostgres: Guard }>('pg-test-guard.mjs');
    const closing = fakePostgres({ session: { sessions: 2 } }, { session: { locks: 1 } }, {});
    await guardPostgres(async () => closing.pool, allow(PG), { resolver: loopback, waitMs: 10000 });
    assert.equal(closing.log.filter(sql => sql === 'BEGIN TRANSACTION READ ONLY').length, 3);

    const occupied = fakePostgres({ session: { sessions: 1 }, found: ['guilds'] }, {});
    await assert.rejects(guardPostgres(async () => occupied.pool, allow(PG), { resolver: loopback, waitMs: 10000 }), refusal('guilds_present'));
    assert.equal(occupied.log.filter(sql => sql === 'BEGIN TRANSACTION READ ONLY').length, 1);

    const probe = fakePostgres({});
    await assert.rejects(
        guardPostgres(async () => probe.pool, allow(PG, { DATABASE_GUARD_PROBE: '1' }), { resolver: loopback, waitMs: 0 }),
        refusal('probe_was_approved'),
    );
});

test('MySQL guard for the sign-in suite is read-only and fails closed', { skip }, async () => {
    const { guardMySql } = await load<{ guardMySql: Guard }>('auth-persistence-mysql.mjs');
    const fake = (state: { db?: string; leader?: unknown; others?: unknown; found?: string[] } = {}) => {
        const log: string[] = [];
        const pool: FakePool = {
            end: async () => {},
            connect: async () => ({
                release: () => {},
                query: async sql => {
                    log.push(sql);
                    if (sql.includes('IS_USED_LOCK')) return { rows: [{ db: state.db ?? 'guard_test', leader: state.leader ?? null, migrating: null }] };
                    if (sql.includes('PROCESSLIST')) return { rows: [{ n: 'others' in state ? state.others : '0' }] };
                    if (sql.includes('information_schema.TABLES')) return { rows: TABLES.map(name => ({ name })) };
                    const table = /EXISTS\(SELECT 1 FROM (\w+)/.exec(sql)?.[1];
                    return { rows: table ? [{ found: (state.found ?? []).includes(table) ? 1 : 0 }] : [] };
                },
            }),
        };
        return { pool, log };
    };
    const options = { waitMs: 0 };
    const fit = fake();
    assert.equal((await guardMySql(async () => fit.pool, allow(MYSQL), options)).url, MYSQL);
    assert.equal(fit.log[0], 'START TRANSACTION READ ONLY');
    for (const sql of fit.log) assert.match(sql, /^(START TRANSACTION READ ONLY|SELECT\b.*|ROLLBACK)$/);
    for (const [state, reason] of [
        [{ db: 'live' }, 'connected_to_another_database'],
        [{ leader: '12' }, 'typecheck_lock_held'],
        [{ others: 1 }, 'other_sessions_active'],
        [{ others: undefined }, 'other_sessions_active'],
        [{ found: ['guilds'] }, 'guilds_present'],
        [{ found: ['jobs'] }, 'jobs_in_flight'],
    ] as const) {
        await assert.rejects(guardMySql(async () => fake(state as Parameters<typeof fake>[0]).pool, allow(MYSQL), options), refusal(reason));
    }
    const open = async () => { throw new Error('a connection was opened'); };
    await assert.rejects(guardMySql(open, allow('mysql://guard:s3cret-pw@db.example.com:3306/guard_test'), options), refusal('host_not_loopback'));
    // Only the PostgreSQL Compose runner uses the database name "guard".
    await assert.rejects(guardMySql(open, allow('mysql://guard:isolated-test-only-password@127.0.0.1:49153/guard'), options), refusal('database_name_not_disposable'));
});

test('ci.yml, Compose and pack runners still pass the guard with the variables they set', { skip }, async () => {
    const { parseTarget } = await targets();
    const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
    const ci = read('.github/workflows/ci.yml');
    const urls = [...ci.matchAll(/^\s+TEST_DATABASE_URL: (\S+\/guard_test)$/gm)].map(match => match[1]!);
    assert.deepEqual([...new Set(urls.map(url => url.split(':', 1)[0]))].sort(), ['mysql', 'postgresql']);
    for (const url of urls) assert.equal(parseTarget(allow(url), url.startsWith('mysql') ? 'mysql' : 'postgres').database, 'guard_test');

    const compose = /TEST_DATABASE_URL:`(postgresql:[^`]+)`/.exec(read('scripts/test-compose.mjs'))?.[1]?.replace('${port}', '49153');
    assert.equal(parseTarget(allow(compose ?? ''), 'postgres').database, 'guard');
    assert.match(read('scripts/test-pack-databases.mjs'), /POSTGRES_DB=pack_test/);
});

test('suite files refuse an unsafe target as commands, without printing the password', { skip }, () => {
    const run = (name: string, env: Env) => {
        const result = spawnSync(process.execPath, [fileURLToPath(new URL(name, scripts))], { env: { ...process.env, ...env }, encoding: 'utf8', timeout: 30000 });
        return { status: result.status, output: result.stdout + result.stderr };
    };
    for (const name of ['test-postgres.mjs', 'test-postgres-tls.mjs', 'test-auth-persistence.mjs']) {
        const { status, output } = run(name, allow('postgresql://guard:s3cret-pw@localhost:1/live'));
        assert.notEqual(status, 0, name);
        assert.match(output, /database_test_refused: database_name_not_disposable/, name);
        assert.ok(!output.includes('s3cret-pw'), name);
    }
    const owner = run('pg-test-owner.mjs', allow(PG));
    assert.equal(owner.status, 2);
    assert.match(owner.output, /started by scripts\/test-postgres\.mjs only/);
});
