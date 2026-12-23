/**
 * Browser sign-in against a real database: the real HTTP routes, services and SQL store with a synthetic Discord.
 * Works on newly generated guild ids and removes them. The caller must have passed the database guard.
 */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHttp, drainHttp } from '../dist/server/http.js';
import { ObjectStore } from '../dist/server/images.js';
import { digest, Vault } from '../dist/server/security.js';
import { Services } from '../dist/server/services.js';
import { AppError } from '../dist/shared/domain.js';

const ORIGIN = 'http://localhost:3000';
const REDIRECT = `${ORIGIN}/api/auth/browser/callback`;
const GUILD_TABLES = ['guilds', 'sessions', 'audit_events', 'durable_work'];

/** Passes every statement through unchanged and notes the table of each INSERT in the order the store sends them. */
function recordInserts(pool, inserts) {
    const wrap = client => ({
        ...client,
        query: (sql, values, options) => {
            const table = /^\s*INSERT\s+INTO\s+(\w+)/i.exec(sql)?.[1];
            if (table) inserts.push(table);
            return client.query(sql, values, options);
        },
    });
    return { ...wrap(pool), connect: async () => wrap(await pool.connect()) };
}

/** Cookies the browser would keep: name, value and attributes of each Set-Cookie header. */
function cookiesOf(response) {
    return new Map(response.headers.getSetCookie().map(line => {
        const [pair, ...attributes] = line.split(/;\s*/);
        const split = pair.indexOf('=');
        return [pair.slice(0, split), { pair, value: pair.slice(split + 1), attributes }];
    }));
}

export async function authPersistence({ pool, engine, Store }) {
    const mysql = engine === 'mysql';
    const label = mysql ? 'MySQL' : 'PostgreSQL';
    const bind = mysql ? '?' : '$1';
    const seed = String(Date.now());
    const [guild, outsiderGuild, memberGuild] = ['61', '62', '63'].map(suffix => seed + suffix);
    const [manager, member] = ['64', '65'].map(suffix => seed + suffix);
    const guilds = [guild, outsiderGuild, memberGuild];
    const inserts = [];
    const store = new Store(recordInserts(pool, inserts));

    const rows = async (table, id) => (await pool.query(`SELECT * FROM ${table} WHERE ${table === 'guilds' ? 'id' : 'guild_id'}=${bind}`, [id])).rows;
    const counts = async id => Object.fromEntries(await Promise.all(GUILD_TABLES.map(async table => [table, (await rows(table, id)).length])));
    const absent = Object.fromEntries(GUILD_TABLES.map(table => [table, 0]));
    const nonces = async () => Number((await pool.query('SELECT COUNT(*) AS n FROM auth_nonces')).rows[0].n);
    const noncesBefore = await nonces();

    // The constraint that made the original first sign-in fail: a session needs its guild row.
    await assert.rejects(
        store.createSession(digest(`orphan-${seed}`), { userId: manager, guildId: guild, expiresAt: Date.now() + 60000 }),
        error => mysql ? error.errno === 1452 : error.code === '23503',
    );
    assert.deepEqual(await counts(guild), absent);

    const exchanges = [];
    const discord = {
        online: false,
        botId: seed + '66',
        exchange: async (code, redirectUri, verifier) => {
            exchanges.push({ code, redirectUri, verifier });
            return { accessToken: `synthetic-access-${code}`, userId: code === 'member-code' ? member : manager };
        },
        oauthIdentity: async () => manager,
        memberInfo: async (id, user) => {
            if (id === guild && user === manager) return { guildId: id, userId: user, owner: false, administrator: true, roles: [] };
            if (id === memberGuild && user === member) return { guildId: id, userId: user, owner: false, administrator: false, roles: [] };
            throw new AppError('not_a_guild_member', 403);
        },
    };
    const root = await mkdtemp(join(tmpdir(), 'typecheck-auth-db-'));
    const config = {
        port: 0, production: false, publicOrigin: ORIGIN, clientId: '123456789012345670', clientSecret: 'synthetic-secret', botToken: 'synthetic-token',
        databaseUrl: 'not-used', masterKey: 'not-used', objectDir: root, model: 'jev-1.14.0', apiOnly: true,
    };
    const services = new Services(store, new ObjectStore(root), new Vault(randomBytes(32).toString('base64')), null, discord);
    const servers = [];

    /** A fresh server has no memory of earlier sign-ins, so what it accepts comes from the database. */
    const listen = async () => {
        // The empty root holds no starter images, so background seeding ends at the missing manifest and writes nothing.
        const server = createHttp(services, config, root);
        servers.push(server);
        await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
        const base = `http://127.0.0.1:${server.address().port}`;
        return {
            post: (path, body, cookie) => fetch(base + path, {
                method: 'POST',
                headers: { Origin: ORIGIN, 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
                body: JSON.stringify(body),
            }),
            get: (path, headers = {}) => fetch(base + path, { headers, redirect: 'manual' }),
        };
    };
    const expectStatus = async (response, status, error) => {
        const text = await response.text();
        assert.equal(response.status, status, text);
        const body = text ? JSON.parse(text) : {};
        if (error) assert.equal(body.error, error);
        return body;
    };
    const begin = async (http, id) => {
        const response = await http.post('/api/auth/browser/start', { guildId: id });
        const authorize = new URL((await expectStatus(response, 200)).authorizeUrl);
        return { authorize, cookie: cookiesOf(response).get('tc_oauth'), state: authorize.searchParams.get('state') };
    };
    const callback = (http, code, state, cookie) => http.get(`/api/auth/browser/callback?code=${code}&state=${state}`, cookie ? { Cookie: cookie } : {});

    try {
        const http = await listen();

        // Starting a sign-in stores only the one-use state.
        const start = await begin(http, guild);
        assert.equal(start.authorize.origin + start.authorize.pathname, 'https://discord.com/oauth2/authorize');
        assert.equal(start.authorize.searchParams.get('scope'), 'identify');
        assert.equal(start.authorize.searchParams.get('redirect_uri'), REDIRECT);
        assert.equal(start.authorize.searchParams.get('code_challenge_method'), 'S256');
        assert.ok(start.cookie.attributes.includes('HttpOnly') && start.cookie.attributes.includes('SameSite=Lax'));
        assert.deepEqual(await counts(guild), absent);
        assert.equal(await nonces(), noncesBefore + 1);

        // A callback from another browser is refused and does not spend the state.
        await expectStatus(await callback(http, 'manager-code', start.state), 401, 'invalid_or_expired_state');
        assert.equal(await nonces(), noncesBefore + 1);
        assert.equal(exchanges.length, 0);

        // First sign-in on an empty guild: the guild row precedes the rows that reference it.
        inserts.length = 0;
        const signedIn = await callback(http, 'manager-code', start.state, start.cookie.pair);
        await expectStatus(signedIn, 303);
        assert.equal(signedIn.headers.get('location'), '/setup');
        assert.deepEqual(inserts, GUILD_TABLES);
        assert.deepEqual(await counts(guild), { guilds: 1, sessions: 1, audit_events: 1, durable_work: 1 });
        assert.equal(exchanges.length, 1);
        assert.equal(exchanges[0].redirectUri, REDIRECT);
        assert.equal(createHash('sha256').update(exchanges[0].verifier).digest('base64url'), start.authorize.searchParams.get('code_challenge'));
        const boot = cookiesOf(signedIn).get('tc_boot');
        assert.ok(boot.attributes.includes('HttpOnly'));
        assert.ok(cookiesOf(signedIn).get('tc_oauth').attributes.includes('Max-Age=0'));

        // The state is one-use.
        await expectStatus(await callback(http, 'manager-code', start.state, start.cookie.pair), 401, 'invalid_or_expired_state');
        assert.equal(exchanges.length, 1);
        assert.deepEqual(await counts(guild), { guilds: 1, sessions: 1, audit_events: 1, durable_work: 1 });
        assert.equal(await nonces(), noncesBefore);

        // The bootstrap code is one-use even when six requests race for the same row.
        const raced = await Promise.all(Array.from({ length: 6 }, () => http.post('/api/auth/browser/session', {}, boot.pair)));
        const winners = raced.filter(response => response.status === 200);
        assert.equal(winners.length, 1);
        for (const response of raced) {
            if (response !== winners[0]) await expectStatus(response, 401, 'browser_login_required');
        }
        const session = await expectStatus(winners[0], 200);
        assert.equal(session.guildId, guild);
        assert.ok(session.expiresIn > 0 && session.expiresIn <= 900);
        await expectStatus(await http.post('/api/auth/browser/session', {}, boot.pair), 401, 'browser_login_required');

        // Only digests and an emptied bootstrap row remain.
        const storedSession = (await rows('sessions', guild))[0];
        assert.equal(storedSession.hash, digest(session.sessionToken));
        assert.equal(storedSession.user_id, manager);
        const bootRow = await store.durable.get(`boot:${digest(boot.value)}`);
        assert.equal(bootRow.guild, guild);
        assert.deepEqual(Object.keys(bootRow.data).sort(), ['createdAt', 'used']);
        assert.equal(bootRow.data.used, true);

        // /me works on a server that has never seen this session, and only for its own guild.
        const restarted = await listen();
        const bearer = { Authorization: `Bearer ${session.sessionToken}` };
        const me = await expectStatus(await restarted.get(`/api/g/${guild}/me`, bearer), 200);
        assert.equal(me.userId, manager);
        assert.equal(me.guildId, guild);
        assert.equal(me.administrator, true);
        await expectStatus(await restarted.get(`/api/g/${outsiderGuild}/me`, bearer), 403, 'cross_guild_access_denied');
        await expectStatus(await restarted.get(`/api/g/${guild}/me`), 401, 'authentication_required');
        await expectStatus(await restarted.post('/api/auth/browser/session', {}, boot.pair), 401, 'browser_login_required');

        // One audit record, tied to the person who signed in, without any secret.
        const audit = await store.all('audit', guild);
        assert.deepEqual(audit.map(({ event, actor, target, detail }) => ({ event, actor, target, detail })),
            [{ event: 'session.browser_created', actor: manager, target: 'session', detail: {} }]);
        const stored = JSON.stringify([await rows('audit_events', guild), await rows('sessions', guild), await rows('durable_work', guild)]);
        for (const secret of [session.sessionToken, boot.value, start.state, exchanges[0].verifier, 'synthetic-access']) assert.ok(!stored.includes(secret));

        // People without live access leave nothing behind: not a member, a member who cannot manage, and the Activity routes.
        inserts.length = 0;
        const denied = await listen();
        const outsider = await begin(denied, outsiderGuild);
        const outsiderReply = await callback(denied, 'manager-code', outsider.state, outsider.cookie.pair);
        assert.ok(!cookiesOf(outsiderReply).has('tc_boot'));
        await expectStatus(outsiderReply, 403, 'not_a_guild_member');
        await expectStatus(await callback(denied, 'manager-code', outsider.state, outsider.cookie.pair), 401, 'invalid_or_expired_state');
        const plain = await begin(denied, memberGuild);
        await expectStatus(await callback(denied, 'member-code', plain.state, plain.cookie.pair), 403, 'server_management_required');
        for (const [path, credential, id, error] of [
            ['/api/auth/exchange', { code: 'manager-code' }, outsiderGuild, 'not_a_guild_member'],
            ['/api/auth/renew', { accessToken: 'synthetic-access' }, outsiderGuild, 'not_a_guild_member'],
            ['/api/auth/exchange', { code: 'member-code' }, memberGuild, 'no_delegated_access'],
        ]) {
            const { nonce } = await expectStatus(await denied.post('/api/auth/start', {}), 200);
            await expectStatus(await denied.post(path, { ...credential, guildId: id, nonce }), 403, error);
        }
        assert.deepEqual(new Set(inserts), new Set(['auth_nonces']));
        assert.deepEqual(await counts(outsiderGuild), absent);
        assert.deepEqual(await counts(memberGuild), absent);
        assert.equal(await nonces(), noncesBefore);

        await Promise.all(servers.map(drainHttp));
        assert.deepEqual(await counts(guild), { guilds: 1, sessions: 1, audit_events: 1, durable_work: 1 });
        console.log(`${label} browser sign-in: first login row order, one-use state and bootstrap, /me after restart, audit and denied visitors without guild rows passed.`);
    } finally {
        for (const server of servers) {
            await drainHttp(server);
            server.closeAllConnections();
            await new Promise(resolve => server.close(resolve));
        }
        for (const id of guilds) await pool.query(`DELETE FROM guilds WHERE id=${bind}`, [id]);
        await rm(root, { recursive: true, force: true });
    }
}
