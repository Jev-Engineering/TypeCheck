import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { baseRecord, type Authority, type Group, type ModerationEvent } from '../shared/domain.js';
import { createHttp } from '../server/http.js';
import { Packs } from '../server/packs.js';
import { Historical } from '../server/historical.js';
import { Onboarding } from '../server/onboarding.js';
import { SqlDurable } from '../server/durable.js';
import { PostgresStore, type QueryResult, type SqlClient, type SqlPool } from '../server/postgres.js';
import { MySqlStore } from '../server/mysql.js';
import type { MySqlClient, MySqlPool } from '../server/mysql-pool.js';
import { fixture, rule, message, G, ADMIN, CHANNEL } from './helpers.js';
const ORIGIN = 'http://localhost:3000';

async function setup(t: TestContext) {
    const f = await fixture(t);
    const config = { port: 3000, production: false, publicOrigin: ORIGIN, clientId: G, clientSecret: 'fake-secret', botToken: 'fake-token', databaseUrl: 'not-used', masterKey: 'not-used', objectDir: 'not-used', model: 'jev-1.14.0', apiOnly: true };
    const server = createHttp(f.services, config, process.cwd());
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    t.after(() => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }));
    const request = async (path: string, method = 'GET', body?: unknown, session?: string) => {
        const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { Origin: ORIGIN, ...(session ? { Authorization: `Bearer ${session}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
        const raw = await response.text();
        let data: any;
        try { data = JSON.parse(raw); } catch { data = raw; }
        return { status: response.status, data, raw };
    };
    // Raw request: the path is sent exactly as given, and the reply is read as bytes from the socket.
    const rawRequest = (path: string, method = 'GET', session?: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = httpRequest({ host: '127.0.0.1', port, path, method, headers: session ? { Authorization: `Bearer ${session}` } : {} }, res => {
            let body = ''; res.setEncoding('utf8'); res.on('data', d => body += d); res.on('end', () => resolve({ status: res.statusCode!, body }));
        });
        req.on('error', reject); req.end();
    });
    const start = await request('/api/auth/start', 'POST', {});
    const token = (await request('/api/auth/exchange', 'POST', { code: 'admin-code', nonce: start.data.nonce, guildId: G })).data.sessionToken as string;
    let memberLookups = 0;
    const memberInfo = f.discord.memberInfo.bind(f.discord);
    f.discord.memberInfo = async (guild: string, user: string) => { memberLookups++; return memberInfo(guild, user); };
    return { ...f, request, rawRequest, token, lookups: () => { const n = memberLookups; memberLookups = 0; return n; } };
}

test('pack starter route matches exactly one id segment', async t => {
    const f = await setup(t), base = `/api/g/${G}/packs/starter/`;
    assert.equal((await f.request(base + 'image-scam-analysis', 'GET', undefined, f.token)).status, 200);
    assert.equal((await f.request(base + 'image-scam-analysis/', 'GET', undefined, f.token)).status, 200);
    const extra = await f.request(base + 'image-scam-analysis/extra', 'GET', undefined, f.token);
    assert.equal(extra.status, 404); assert.equal(extra.data.error, 'route_not_found');
    assert.equal((await f.request(`/api/g/${G}/packs/starter`, 'GET', undefined, f.token)).data.error, 'route_not_found');
    // HEAD is not routed as GET; it is refused (415 until #73 checks pack routes before the body, then 404) without a body.
    const head = await f.rawRequest(base + 'image-scam-analysis/extra', 'HEAD', f.token);
    assert.ok(head.status >= 400); assert.equal(head.body, '');
});

test('scan routes match exact paths and read a body only for preview and start', async t => {
    const f = await setup(t), base = `/api/g/${G}/scans`;
    assert.deepEqual((await f.request(base, 'GET', undefined, f.token)).data, []);
    assert.deepEqual((await f.request(base + '/', 'GET', undefined, f.token)).data, []);
    const anything = await f.request(base + '/anything', 'GET', undefined, f.token);
    assert.equal(anything.status, 404); assert.equal(anything.data.error, 'route_not_found');
    const id = randomUUID();
    // Control takes no body: without one it reaches the scan lookup instead of failing on Content-Type.
    const control = await f.request(`${base}/${id}/pause`, 'POST', undefined, f.token);
    assert.equal(control.status, 404); assert.equal(control.data.error, 'scan_not_found');
    assert.equal((await f.request(`${base}/${id}/pause/`, 'POST', undefined, f.token)).data.error, 'scan_not_found');
    for (const path of [`${base}/${id}/pause/extra`, `${base}/not-a-scan-id/pause`, `${base}/${id}`, `${base}/preview/extra`])
        assert.equal((await f.request(path, 'POST', {}, f.token)).data.error, 'route_not_found', path);
    const head = await f.rawRequest(base + '/anything', 'HEAD', f.token);
    assert.equal(head.status, 404); assert.equal(head.body, '');
});

test('rule sub-routes match exact paths', async t => {
    const f = await setup(t), r = rule(f.ref);
    await f.store.put('rules', r, 0);
    const base = `/api/g/${G}/rules/${r.id}`;
    assert.equal((await f.request(base + '/calibration', 'GET', undefined, f.token)).status, 200);
    assert.equal((await f.request(base + '/calibration/', 'GET', undefined, f.token)).status, 200);
    assert.equal((await f.request(base + '/calibration/extra', 'GET', undefined, f.token)).data.error, 'route_not_found');
    assert.equal((await f.request(base + '/test', 'POST', {}, f.token)).data.error, 'choose_one_sample_source');
    assert.equal((await f.request(base + '/test/', 'POST', {}, f.token)).data.error, 'choose_one_sample_source');
    assert.equal((await f.request(base + '/test/extra', 'POST', {}, f.token)).data.error, 'route_not_found');
    assert.notEqual((await f.request(base + '/approve', 'POST', { note: 'Reviewed.' }, f.token)).data.error, 'route_not_found');
    assert.equal((await f.request(base + '/approve/extra', 'POST', { note: 'Reviewed.' }, f.token)).data.error, 'route_not_found');
    for (const path of [base + '/calibration/extra', base + '/test/extra']) {
        const head = await f.rawRequest(path, 'HEAD', f.token);
        assert.equal(head.status, 404, path); assert.equal(head.body, '', path);
    }
});

test('event review route matches an exact path', async t => {
    const f = await setup(t);
    const e: ModerationEvent = { ...baseRecord(G, randomUUID()), messageId: '100000000000000301', channelId: CHANNEL, userId: ADMIN, ruleId: null, intended: 'review', actual: 'suppressed', reason: 'uncertain', matches: [], reviewStatus: 'open' };
    await f.store.put('events', e, 0);
    const base = `/api/g/${G}/events/${e.id}/review`;
    assert.equal((await f.request(base + '/extra', 'POST', { status: 'confirmed', revision: 1 }, f.token)).data.error, 'route_not_found');
    const head = await f.rawRequest(base + '/extra', 'HEAD', f.token);
    assert.equal(head.status, 404); assert.equal(head.body, '');
    const reviewed = await f.request(base + '/', 'POST', { status: 'confirmed', revision: 1 }, f.token);
    assert.equal(reviewed.status, 200); assert.equal(reviewed.data.reviewStatus, 'confirmed');
});

test('UUID path segments are matched in lowercase', async t => {
    const f = await setup(t);
    const group: Group = { ...baseRecord(G, randomUUID()), name: 'Lowercase' };
    await f.store.put('groups', group, 0);
    const updated = await f.request(`/api/g/${G}/groups/${group.id.toUpperCase()}`, 'PUT', { name: 'Renamed', revision: 1 }, f.token);
    assert.equal(updated.status, 200); assert.equal(updated.data.id, group.id); assert.equal(updated.data.name, 'Renamed');
    assert.equal((await f.request(`/api/g/${G}/images/${f.ref.id.toUpperCase()}/content`, 'GET', undefined, f.token)).status, 200);
});

test('an unparseable request target is a 400, and HEAD errors carry no body', async t => {
    const f = await setup(t);
    const malformed = await f.rawRequest('//');
    assert.equal(malformed.status, 400); assert.equal(JSON.parse(malformed.body).error, 'invalid_request_target');
    const head = await f.rawRequest('//', 'HEAD');
    assert.equal(head.status, 400); assert.equal(head.body, '');
    assert.equal((await f.rawRequest(`/api/g/${G}/no-such-route`, 'HEAD', f.token)).body, '');
});

test('/setup is still served after removing its unreachable static-file entry', async t => {
    const f = await setup(t);
    for (const path of ['/setup', '/']) {
        const page = await f.request(path);
        assert.equal(page.status, 200, path); assert.ok(page.raw.includes('main.js'), path);
    }
});

test('guild routes read live authority once per request', async t => {
    const f = await setup(t);
    f.lookups();
    assert.equal((await f.request(`/api/g/${G}/onboarding/context`, 'GET', undefined, f.token)).status, 200);
    assert.equal(f.lookups(), 1);
    assert.equal((await f.request(`/api/g/${G}/packs/history`, 'GET', undefined, f.token)).status, 200);
    assert.equal(f.lookups(), 1);
    assert.equal((await f.request(`/api/g/${G}/scans/${randomUUID()}/pause`, 'POST', {}, f.token)).data.error, 'scan_not_found');
    assert.equal(f.lookups(), 1);
    // Authority is still live: a revoked administrator is refused on the next request.
    f.discord.members.get(ADMIN)!.administrator = false;
    assert.equal((await f.request(`/api/g/${G}/packs/history`, 'GET', undefined, f.token)).status, 403);
});

test('a passed-in authority is reused only for the same guild and user', async t => {
    const f = await fixture(t);
    let lookups = 0;
    const memberInfo = f.discord.memberInfo.bind(f.discord);
    f.discord.memberInfo = async (guild: string, user: string) => { lookups++; return memberInfo(guild, user); };
    const verified = await f.services.authority(G, ADMIN);
    lookups = 0;
    await new Packs(f.services, verified).history(G, ADMIN);
    await new Historical(f.services, undefined, undefined, verified).admin(G, ADMIN);
    await new Onboarding(f.services).context(G, ADMIN, verified);
    assert.equal(lookups, 0);
    // A different user, or no verified authority, reads Discord as before.
    const other: Authority = { ...verified, userId: '100000000000000099' };
    await new Packs(f.services, other).history(G, ADMIN);
    await new Historical(f.services).admin(G, ADMIN);
    await new Onboarding(f.services).context(G, ADMIN);
    assert.equal(lookups, 3);
});

test('durable list never inlines a non-finite LIMIT', async () => {
    const seen: string[] = [];
    const pool = { query: async (sql: string) => { seen.push(sql); return { rows: [], rowCount: 0 }; } } as unknown as SqlPool;
    for (const limit of [NaN, Infinity, -Infinity, 0, 2.7, 500]) await new SqlDurable(pool, false).list('scan', null, 0, limit);
    assert.deepEqual(seen.map(s => /LIMIT (\S+)$/.exec(s)?.[1]), ['1', '100', '1', '1', '2', '100']);
});

// A fake connection that records statements; the job count is fixed so the cap can be exercised.
function recorder(queued: number, failRelease = false) {
    const log: string[] = [];
    const client: MySqlClient = {
        async query(sql: string): Promise<QueryResult> {
            log.push(sql);
            if (/count\(\*\)/i.test(sql)) return { rows: [{ n: queued }], rowCount: 1 };
            if (sql.includes('GET_LOCK')) return { rows: [{ locked: 1 }], rowCount: 1 };
            if (sql.includes('RELEASE_LOCK')) { if (failRelease) throw new Error('connection lost'); return { rows: [{ released: 1 }], rowCount: 1 }; }
            if (sql.startsWith('SELECT settings')) return { rows: [{ settings: {}, revision: 1 }], rowCount: 1 };
            return { rows: [], rowCount: 1 };
        },
        release() { log.push('release'); },
        destroy() { log.push('destroy'); }
    };
    const pool = { query: (sql: string, values?: unknown[]) => client.query(sql, values), connect: async () => client, end: async () => { } };
    return { log, pool };
}
// The statements after the guild-row setup, each cut to its first two words.
const queueSteps = (log: string[]) => log.filter(s => !/^(INSERT INTO guilds|SELECT settings)/.test(s)).map(s => s.split(/\s+/).slice(0, 2).join(' '));

test('Postgres enqueue checks the queue cap and inserts under one per-guild transaction lock', async () => {
    const ok = recorder(0);
    assert.equal(await new PostgresStore(ok.pool as SqlPool).enqueue(message()), true);
    assert.deepEqual(queueSteps(ok.log), ['BEGIN', 'SELECT pg_advisory_xact_lock(hashtextextended($1,1))', 'SELECT count(*)::integer', 'INSERT INTO', 'COMMIT', 'release']);
    const full = recorder(1000);
    await assert.rejects(new PostgresStore(full.pool as SqlPool).enqueue(message()), /guild_queue_limit/);
    assert.deepEqual(queueSteps(full.log), ['BEGIN', 'SELECT pg_advisory_xact_lock(hashtextextended($1,1))', 'SELECT count(*)::integer', 'ROLLBACK', 'release']);
});

test('MySQL enqueue checks the queue cap and inserts under a per-guild named lock', async () => {
    const ok = recorder(0);
    assert.equal(await new MySqlStore(ok.pool as MySqlPool).enqueue(message()), true);
    assert.deepEqual(queueSteps(ok.log), ['SELECT GET_LOCK(?,10)', 'SELECT COUNT(*)', 'INSERT INTO', 'SELECT RELEASE_LOCK(?)', 'release']);
    const full = recorder(1000);
    await assert.rejects(new MySqlStore(full.pool as MySqlPool).enqueue(message()), /guild_queue_limit/);
    assert.deepEqual(queueSteps(full.log), ['SELECT GET_LOCK(?,10)', 'SELECT COUNT(*)', 'SELECT RELEASE_LOCK(?)', 'release']);
    // A connection that may still hold the lock is destroyed, never returned to the pool.
    const lost = recorder(0, true);
    await assert.rejects(new MySqlStore(lost.pool as MySqlPool).enqueue(message()), /connection lost/);
    assert.deepEqual(queueSteps(lost.log).slice(-2), ['SELECT RELEASE_LOCK(?)', 'destroy']);
});
