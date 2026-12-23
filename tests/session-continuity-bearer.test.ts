import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { createHttp, drainHttp } from '../server/http.js';
import { BEARER_FAIL_LIMIT } from '../server/routes/context.js';
import { digest, token } from '../server/security.js';
import { Deferred } from '../server/throttle.js';
import { ADMIN, fixture, G } from './helpers.js';

const ORIGIN = 'https://typecheck.example';
const ISSUED = /^[A-Za-z0-9_-]{43}$/;

async function setup(t: TestContext) {
    const f = await fixture(t);
    const server = createHttp(f.services, {
        port: 0,
        production: false,
        publicOrigin: ORIGIN,
        clientId: G,
        clientSecret: 'fake-secret',
        botToken: 'fake-token',
        databaseUrl: 'not-used',
        masterKey: randomBytes(32).toString('base64'),
        objectDir: f.objects.root,
        model: 'jev-1.14.0',
        apiOnly: true,
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
        await drainHttp(server);
        await new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); });
    });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const request = async (path: string, method = 'GET', body?: unknown, bearer?: string) => {
        const response = await fetch(base + path, {
            method,
            headers: {
                Origin: ORIGIN,
                ...(bearer !== undefined ? { Authorization: `Bearer ${bearer}` } : {}),
                ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: response.status, headers: response.headers, data: await response.json() as any };
    };
    const nonce = async () => (await request('/api/auth/start', 'POST', {})).data.nonce as string;
    const login = async () => (await request('/api/auth/exchange', 'POST', { code: 'admin-code', nonce: await nonce(), guildId: G })).data.sessionToken as string;
    const renew = async () => (await request('/api/auth/renew', 'POST', { accessToken: 'fake-oauth-token', nonce: await nonce(), guildId: G })).data.sessionToken as string;
    const me = (bearer?: string) => request(`/api/g/${G}/me`, 'GET', undefined, bearer);
    let lookups = 0;
    const lookup = f.store.session.bind(f.store);
    f.store.session = async hash => { lookups++; return lookup(hash); };
    return { ...f, request, login, renew, me, lookups: () => lookups };
}

// Everything here is sent as a header value, so it has to be one that fetch() lets through.
function malformed(valid: string): string[] {
    return [
        `${valid}A`,
        `${valid}${valid}`,
        `${valid.slice(0, 42)}+`,
        `${valid.slice(0, 42)}/`,
        `${valid.slice(0, 42)}=`,
        `${valid.slice(0, 42)}.`,
        `${valid.slice(0, 20)} ${valid.slice(21)}`,
        ` ${valid}`,
        `${valid.slice(0, 42)}\u00e9`,
        `${valid},${valid}`,
        'not a token',
        'eyJhbGciOiJIUzI1NiJ9.e30.c2ln',
    ];
}

test('every issued session token has the format the bearer guard is written for', async t => {
    const f = await setup(t);
    for (let i = 0; i < 200; i++) {
        assert.match(token(), ISSUED);
    }
    for (const issued of [await f.login(), await f.renew()]) {
        assert.match(issued, ISSUED);
        assert.equal((await f.me(issued)).status, 200);
    }
});

test('a malformed bearer token is answered like an unknown session, without a lookup', async t => {
    const f = await setup(t);
    const valid = await f.login();
    const unknown = await f.me(token());
    assert.deepEqual([unknown.status, unknown.data.error], [401, 'session_expired']);
    assert.equal(f.lookups(), 1);
    for (const bearer of malformed(valid)) {
        const answer = await f.me(bearer);
        assert.equal(answer.status, unknown.status, bearer);
        assert.deepEqual({ ...answer.data, requestId: '' }, { ...unknown.data, requestId: '' }, bearer);
    }
    assert.equal(f.lookups(), 1);
    // Logout goes through the same door.
    assert.equal((await f.request('/api/auth/logout', 'POST', {}, `${valid}A`)).status, 401);
    assert.equal(f.lookups(), 1);
    assert.equal((await f.me(valid)).status, 200);
    // No bearer value, or one of absurd length, keeps its own answer.
    assert.equal((await f.me()).data.error, 'authentication_required');
    assert.equal((await f.me('A'.repeat(200))).data.error, 'authentication_required');
});

test('malformed tokens do not use up the failure budget that a shared address has for real lookups', async t => {
    const f = await setup(t);
    const elsewhere = token();
    await f.store.createSession(digest(elsewhere), { userId: ADMIN, guildId: G, expiresAt: Date.now() + 60_000 });
    for (let i = 0; i < BEARER_FAIL_LIMIT + 5; i++) {
        assert.equal((await f.me(`junk.${i}`)).status, 401);
    }
    assert.equal(f.lookups(), 0);
    // A session issued by another replica is not known here yet and still gets its lookup.
    assert.equal((await f.me(elsewhere)).status, 200);

    // Well-formed guesses keep the Wave 2 contract: 60 lookups, then 429 before the database, known sessions unaffected.
    const before = f.lookups();
    for (let i = 0; i < BEARER_FAIL_LIMIT; i++) {
        assert.equal((await f.me(token())).status, 401);
    }
    assert.equal(f.lookups(), before + BEARER_FAIL_LIMIT);
    assert.equal((await f.me(token())).status, 429);
    assert.equal((await f.me('junk.again')).status, 429, 'still the same answer as an unknown session');
    assert.equal(f.lookups(), before + BEARER_FAIL_LIMIT);
    assert.equal((await f.me(elsewhere)).status, 200);
});

test('a stored session whose token is shorter than the issued format keeps working', async t => {
    const f = await setup(t);
    await f.store.createSession(digest('external-replica-token'), { userId: ADMIN, guildId: G, expiresAt: Date.now() + 60_000 });
    assert.equal((await f.me('external-replica-token')).status, 200);
});

test('a store that is unavailable stays a 503 for a possible session and is not consulted for a malformed one', async t => {
    const f = await setup(t);
    const valid = await f.login();
    f.store.session = async () => { throw new Deferred(Date.now() + 5000, 'database_unavailable'); };
    const deferred = await f.me(valid);
    assert.equal(deferred.status, 503);
    assert.ok(Number(deferred.headers.get('retry-after')) >= 1);
    assert.equal((await f.me(token())).status, 503);
    assert.equal((await f.me(`${valid}A`)).status, 401);
});

test('ending a stale session with its own token leaves the newer session of the same user signed in', async t => {
    const f = await setup(t);
    const stale = await f.login();
    const newer = await f.renew();
    assert.equal((await f.request('/api/auth/logout', 'POST', {}, stale)).status, 200);
    assert.equal((await f.me(stale)).status, 401);
    assert.equal((await f.me(newer)).status, 200);
    // Asking twice, or for a session that is already gone, changes nothing for the newer one either.
    assert.equal((await f.request('/api/auth/logout', 'POST', {}, stale)).status, 401);
    assert.equal((await f.me(newer)).status, 200);
});
