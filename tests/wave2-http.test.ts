import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { connect as netConnect, type AddressInfo } from 'node:net';
import { AppError, baseRecord, type Authority, type ModerationEvent, type RoleGrant, type Rule } from '../shared/domain.js';
import { TEXT_STARTERS } from '../shared/text-starters.js';
import { createHttp, createRateLimiter, drainHttp, extractClientIp } from '../server/http.js';
import { databaseConfig, loadConfig, type Config } from '../server/config.js';
import { DiscordRest } from '../server/discord.js';
import { Onboarding } from '../server/onboarding.js';
import { Packs } from '../server/packs.js';
import { Historical } from '../server/historical.js';
import { digest } from '../server/security.js';
import { ADMIN, BOT, CHANNEL, fixture, G, G2, MOD, PNG, ROLE, rule, message } from './helpers.js';

const ORIGIN = 'http://localhost:3000';
const PROD_ORIGIN = 'https://typecheck.example';
const G_NEW = '100000000000000099';
const throwsCode = (f: () => unknown, code: string) => assert.throws(f, (e: unknown) => e instanceof AppError && e.code === code);

async function setupHttp(
    t: TestContext,
    overrides: Partial<Config> = {},
    options: { readiness?: () => Promise<boolean>; root?: string } = {},
) {
    const f = await fixture(t);
    const production = overrides.production ?? false;
    const publicOrigin = overrides.publicOrigin ?? (production ? PROD_ORIGIN : ORIGIN);
    const config: Config = {
        port: 0,
        production,
        publicOrigin,
        clientId: G,
        clientSecret: 'fake-secret',
        botToken: 'fake-token',
        databaseUrl: 'not-used',
        masterKey: randomBytes(32).toString('base64'),
        objectDir: f.objects.root,
        model: 'jev-1.14.0',
        apiOnly: !production,
        trustProxyHops: 0,
        ...overrides,
    };
    const server = createHttp(f.services, config, options.root ?? process.cwd(), options.readiness);
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    t.after(async () => {
        await drainHttp(server);
        await new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); });
    });
    const request = async (
        path: string,
        method = 'GET',
        body?: unknown,
        session?: string,
        extraHeaders: Record<string, string> = {},
        origin = publicOrigin,
    ) => {
        const headers: Record<string, string> = {
            ...(origin ? { Origin: origin } : {}),
            ...(session ? { Authorization: `Bearer ${session}` } : {}),
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
            ...extraHeaders,
        };
        const response = await fetch(base + path, {
            method,
            headers,
            body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
            redirect: 'manual',
        });
        const raw = await response.text();
        let data: any;
        try { data = JSON.parse(raw); } catch { data = raw; }
        return { status: response.status, data, raw, headers: response.headers };
    };
    const login = async (code = 'admin-code', guildId = G) => {
        const start = await request('/api/auth/start', 'POST', {});
        return request('/api/auth/exchange', 'POST', { code, nonce: start.data.nonce, guildId });
    };
    const grant = async (capabilities: RoleGrant['capabilities'], roleId = ROLE) => {
        const existing = (await f.store.all<RoleGrant>('grants', G)).find(g => g.roleId === roleId);
        const rec: RoleGrant = { ...(existing ?? baseRecord(G, randomUUID())), revision: (existing?.revision ?? 0) + 1, roleId, capabilities };
        await f.store.put('grants', rec, existing?.revision ?? 0);
        return rec;
    };
    return { ...f, config, server, port, base, request, login, grant };
}

// ============================================================================
// #71: OAuth & Cookie Lifecycle, First-Login FK Ordering, PKCE, One-Time Boot
// ============================================================================

test('#71 first-time browser OAuth on empty guild enforces FK ordering, PKCE S256, multi Set-Cookie, and one-time boot code', async t => {
    const f = await setupHttp(t, {}, { root: 'missing-starter-root' });
    // Register ADMIN as manager of brand-new guild G_NEW that has NO row in store.guilds() yet.
    f.discord.members.set(ADMIN, { guildId: G_NEW, userId: ADMIN, owner: false, administrator: true, roles: [] });
    assert.ok(!(await f.store.guilds()).includes(G_NEW), 'G_NEW must not exist in guilds table before first login');

    const events: string[] = [];
    const origAuthority = f.services.authority.bind(f.services);
    f.services.authority = async (guild, user) => {
        events.push(`authority:${guild}`);
        return origAuthority(guild, user);
    };
    const origGetSettings = f.store.getSettings.bind(f.store);
    f.store.getSettings = async (guild) => {
        events.push(`getSettings:${guild}`);
        return origGetSettings(guild);
    };
    const origCreateSession = f.store.createSession.bind(f.store);
    f.store.createSession = async (hash, s) => {
        events.push(`createSession:${s.guildId}`);
        // Enforce SQL FK: sessions.guild_id REFERENCES guilds(id)
        assert.ok((await f.store.guilds()).includes(s.guildId), 'FK violation: guilds row missing before createSession');
        return origCreateSession(hash, s);
    };
    const origAudit = f.services.audit.bind(f.services);
    f.services.audit = async (guild, actor, event, target, detail, store) => {
        events.push(`audit:${guild}:${event}`);
        assert.ok((await f.store.guilds()).includes(guild), 'FK violation: guilds row missing before audit');
        return origAudit(guild, actor, event, target, detail, store);
    };
    const origChange = f.store.durable.change.bind(f.store.durable);
    f.store.durable.change = async (id, initial, update) => {
        if (initial.kind === 'browser_boot' && initial.guild) {
            events.push(`boot_store:${initial.guild}`);
            assert.ok((await f.store.guilds()).includes(initial.guild), 'FK violation: guilds row missing before durable_work insert');
        }
        return origChange(id, initial, update);
    };
    const origAll = f.store.all.bind(f.store);
    f.store.all = async (kind, guild) => {
        if (kind === 'images' && guild === G_NEW) events.push(`seed_probe:${guild}`);
        return origAll(kind, guild);
    };

    let capturedVerifier: string | undefined;
    let capturedRedirect: string | undefined;
    const origExchange = f.discord.exchange.bind(f.discord);
    f.discord.exchange = async (code: string, redirectUri?: string, codeVerifier?: string) => {
        capturedRedirect = redirectUri;
        capturedVerifier = codeVerifier;
        return origExchange(code);
    };

    // 1. Start browser OAuth -> verifies PKCE S256 challenge
    const start = await f.request('/api/auth/browser/start', 'POST', { guildId: G_NEW });
    assert.equal(start.status, 200);
    const authorize = new URL(start.data.authorizeUrl);
    assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
    const codeChallenge = authorize.searchParams.get('code_challenge');
    assert.ok(codeChallenge && /^[A-Za-z0-9_-]{43}$/.test(codeChallenge));
    const startCookieHeader = start.headers.get('set-cookie')!;
    assert.ok(startCookieHeader.startsWith('tc_oauth='));
    assert.ok(startCookieHeader.includes('Path=/api/auth/browser'));
    assert.ok(!startCookieHeader.includes('Secure'));
    const oauthPair = startCookieHeader.split(';')[0]!;

    // 2. Callback with no-space Cookie delimiter (`foo=bar;tc_oauth=...`) -> verifies `/;\s*/` parsing
    const state = authorize.searchParams.get('state')!;
    const cbRes = await fetch(`${f.base}/api/auth/browser/callback?code=admin-code&state=${state}`, {
        redirect: 'manual',
        headers: { Cookie: `noise=1;${oauthPair}` },
    });
    assert.equal(cbRes.status, 303);
    assert.equal(cbRes.headers.get('location'), '/setup');

    // Verify PKCE verifier passed to Discord exchange matches S256 challenge
    assert.equal(capturedRedirect, `${ORIGIN}/api/auth/browser/callback`);
    assert.ok(capturedVerifier && capturedVerifier.length >= 43);
    assert.equal(createHash('sha256').update(capturedVerifier).digest('base64url'), codeChallenge);

    // Verify exact ordering: authority -> getSettings -> createSession -> audit -> boot_store -> seed (after commits)
    const idxAuth = events.indexOf(`authority:${G_NEW}`);
    const idxSettings = events.indexOf(`getSettings:${G_NEW}`);
    const idxSession = events.indexOf(`createSession:${G_NEW}`);
    const idxAudit = events.indexOf(`audit:${G_NEW}:session.browser_created`);
    const idxBoot = events.indexOf(`boot_store:${G_NEW}`);
    assert.ok(idxAuth >= 0 && idxAuth < idxSettings && idxSettings < idxSession && idxSession < idxAudit && idxAudit < idxBoot, `unexpected order: ${events.join(' -> ')}`);
    const idxSeed = events.indexOf(`seed_probe:${G_NEW}`);
    if (idxSeed >= 0) assert.ok(idxBoot < idxSeed, `seed started before commit: ${events.join(' -> ')}`);

    // Verify multiple Set-Cookie headers: tc_boot set (Max-Age=60) AND tc_oauth expired (Max-Age=0)
    const setCookies = cbRes.headers.getSetCookie();
    assert.equal(setCookies.length, 2);
    const bootCookieLine = setCookies.find(c => c.startsWith('tc_boot='));
    const expiredOauthLine = setCookies.find(c => c.startsWith('tc_oauth='));
    assert.ok(bootCookieLine && bootCookieLine.includes('Max-Age=60') && bootCookieLine.includes('HttpOnly'));
    assert.ok(expiredOauthLine && expiredOauthLine.startsWith('tc_oauth=;') && expiredOauthLine.includes('Max-Age=0'));

    const bootPair = bootCookieLine.split(';')[0]!;
    const bootCode = bootPair.slice('tc_boot='.length);
    assert.ok(bootCode.length > 0);

    // Boot code is NOT a usable Bearer session token!
    assert.equal((await f.request(`/api/g/${G_NEW}/me`, 'GET', undefined, bootCode)).status, 401);

    // Durable boot record must not store plaintext sessionToken
    const bootRow = await f.store.durable.get('boot:' + digest(bootCode));
    assert.ok(bootRow);
    assert.equal(bootRow.data.used, false);
    assert.equal(typeof bootRow.data.token?.ciphertext, 'string');

    // 3. Exchange boot code for session after 20s elapsed -> verifies remaining expiresIn & one-time consumption
    const realNow = Date.now;
    Date.now = () => realNow() + 20_000;
    let sessionData: any;
    try {
        const [first, second] = await Promise.all([
            fetch(`${f.base}/api/auth/browser/session`, { method: 'POST', headers: { Origin: ORIGIN, Cookie: `x=1;${bootPair}` } }),
            fetch(`${f.base}/api/auth/browser/session`, { method: 'POST', headers: { Origin: ORIGIN, Cookie: `x=1;${bootPair}` } }),
        ]);
        const statuses = [first.status, second.status].sort((a, b) => a - b);
        assert.deepEqual(statuses, [200, 401], 'concurrent boot replay must succeed strictly once');
        const winner = first.status === 200 ? first : second;
        sessionData = await winner.json();
        assert.ok(winner.headers.get('set-cookie')!.includes('tc_boot=;') && winner.headers.get('set-cookie')!.includes('Max-Age=0'));
    } finally {
        Date.now = realNow;
    }

    assert.equal(sessionData.guildId, G_NEW);
    assert.notEqual(sessionData.sessionToken, bootCode);
    assert.ok(sessionData.expiresIn <= 880 && sessionData.expiresIn >= 875, `expected remaining TTL ~880s, got ${sessionData.expiresIn}`);
    assert.ok(!JSON.stringify(bootRow).includes(sessionData.sessionToken), 'durable boot record must not leak plaintext sessionToken');

    // Sequential replay of consumed boot code is also rejected and row token is scrubbed
    const replay = await fetch(`${f.base}/api/auth/browser/session`, { method: 'POST', headers: { Origin: ORIGIN, Cookie: bootPair } });
    assert.equal(replay.status, 401);
    const scrubbedRow = await f.store.durable.get('boot:' + digest(bootCode));
    assert.equal(scrubbedRow?.data?.used, true);
    assert.equal(scrubbedRow?.data?.token, undefined);

    // Returned sessionToken works for authenticated guild API calls
    assert.equal((await f.request(`/api/g/${G_NEW}/me`, 'GET', undefined, sessionData.sessionToken)).status, 200);
});

test('#71 unauthorized /api/auth/exchange, /api/auth/renew, and /api/auth/browser/callback never inject phantom guild rows', async t => {
    const f = await setupHttp(t);
    assert.ok(!(await f.store.guilds()).includes(G_NEW));

    let getSettingsCalledForNew = false;
    const origGetSettings = f.store.getSettings.bind(f.store);
    f.store.getSettings = async (guild) => {
        if (guild === G_NEW) getSettingsCalledForNew = true;
        return origGetSettings(guild);
    };

    // 1. Unauthorized /api/auth/exchange (moderator not in G_NEW)
    const n1 = (await f.request('/api/auth/start', 'POST', {})).data.nonce;
    assert.equal((await f.request('/api/auth/exchange', 'POST', { code: 'moderator-code', nonce: n1, guildId: G_NEW })).status, 403);

    // 2. Unauthorized /api/auth/renew (ADMIN not in G_NEW)
    const n2 = (await f.request('/api/auth/start', 'POST', {})).data.nonce;
    assert.equal((await f.request('/api/auth/renew', 'POST', { accessToken: 'fake-oauth-token', nonce: n2, guildId: G_NEW })).status, 403);

    // 3. Unauthorized /api/auth/browser/callback (moderator in G_NEW without Manage Server)
    f.discord.members.set(MOD, { guildId: G_NEW, userId: MOD, owner: false, administrator: false, roles: [] });
    const start = await f.request('/api/auth/browser/start', 'POST', { guildId: G_NEW });
    const state = new URL(start.data.authorizeUrl).searchParams.get('state')!;
    const oauthCookie = start.headers.get('set-cookie')!.split(';')[0]!;
    const cb = await fetch(`${f.base}/api/auth/browser/callback?code=moderator-code&state=${state}`, { redirect: 'manual', headers: { Cookie: oauthCookie } });
    assert.equal(cb.status, 403);

    assert.equal(getSettingsCalledForNew, false, 'store.getSettings must not be called for unauthorized guilds');
    assert.ok(!(await f.store.guilds()).includes(G_NEW), 'phantom guild row must not be created');

    // 4. Authorized /api/auth/exchange and /api/auth/renew on G_NEW call authority -> getSettings -> createSession -> audit
    f.discord.members.set(ADMIN, { guildId: G_NEW, userId: ADMIN, owner: false, administrator: true, roles: [] });
    const seq: string[] = [];
    const origAuthority = f.services.authority.bind(f.services);
    f.services.authority = async (g, u) => { seq.push(`authority:${g}`); return origAuthority(g, u); };
    f.store.getSettings = async (g) => { seq.push(`getSettings:${g}`); return origGetSettings(g); };
    const origCreateSession = f.store.createSession.bind(f.store);
    f.store.createSession = async (h, s) => {
        seq.push(`createSession:${s.guildId}`);
        assert.ok((await f.store.guilds()).includes(s.guildId), 'FK violation before createSession');
        return origCreateSession(h, s);
    };
    const origAudit = f.services.audit.bind(f.services);
    f.services.audit = async (g, actor, ev, target, detail, st) => {
        seq.push(`audit:${g}:${ev}`);
        return origAudit(g, actor, ev, target, detail, st);
    };
    const n3 = (await f.request('/api/auth/start', 'POST', {})).data.nonce;
    const renewOk = await f.request('/api/auth/renew', 'POST', { accessToken: 'fake-oauth-token', nonce: n3, guildId: G_NEW });
    assert.equal(renewOk.status, 200);
    assert.deepEqual(seq.slice(0, 4), [`authority:${G_NEW}`, `getSettings:${G_NEW}`, `createSession:${G_NEW}`, `audit:${G_NEW}:session.created`]);
});

test('#71 production browser OAuth uses __Host- cookies with Path=/ and Secure', async t => {
    const f = await setupHttp(t, { production: true, publicOrigin: PROD_ORIGIN });
    const start = await f.request('/api/auth/browser/start', 'POST', { guildId: G });
    assert.equal(start.status, 200);
    const startCookie = start.headers.get('set-cookie')!;
    assert.ok(startCookie.startsWith('__Host-tc_oauth='));
    assert.ok(startCookie.includes('Path=/;'));
    assert.ok(startCookie.includes('Secure'));
    assert.ok(!startCookie.includes('Domain='));

    const state = new URL(start.data.authorizeUrl).searchParams.get('state')!;
    const oauthPair = startCookie.split(';')[0]!;

    // Unprefixed tc_oauth is rejected in production
    const badCb = await fetch(`${f.base}/api/auth/browser/callback?code=admin-code&state=${state}`, {
        redirect: 'manual',
        headers: { Cookie: oauthPair.replace('__Host-', '') },
    });
    assert.equal(badCb.status, 401);

    // Proper __Host-tc_oauth succeeds and returns __Host-tc_boot + expired __Host-tc_oauth
    const cb = await fetch(`${f.base}/api/auth/browser/callback?code=admin-code&state=${state}`, {
        redirect: 'manual',
        headers: { Cookie: oauthPair },
    });
    assert.equal(cb.status, 303);
    const setCookies = cb.headers.getSetCookie();
    const bootLine = setCookies.find(c => c.startsWith('__Host-tc_boot='));
    const clearOauthLine = setCookies.find(c => c.startsWith('__Host-tc_oauth=;'));
    assert.ok(bootLine && bootLine.includes('Path=/; Secure') && bootLine.includes('Max-Age=60'));
    assert.ok(clearOauthLine && clearOauthLine.includes('Path=/; Secure') && clearOauthLine.includes('Max-Age=0'));

    const bootPair = bootLine.split(';')[0]!;
    // Unprefixed tc_boot rejected in production
    const badBoot = await fetch(`${f.base}/api/auth/browser/session`, {
        method: 'POST',
        headers: { Origin: PROD_ORIGIN, Cookie: bootPair.replace('__Host-', '') },
    });
    assert.equal(badBoot.status, 401);

    const boot = await fetch(`${f.base}/api/auth/browser/session`, {
        method: 'POST',
        headers: { Origin: PROD_ORIGIN, Cookie: bootPair },
    });
    assert.equal(boot.status, 200);
    assert.ok(boot.headers.get('set-cookie')!.startsWith('__Host-tc_boot=;') && boot.headers.get('set-cookie')!.includes('Max-Age=0'));
});

test('#71 DiscordRest.exchange forwards PKCE code_verifier when provided and validates format', async () => {
    const bodies: URLSearchParams[] = [];
    const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
        if (String(url).includes('/oauth2/token')) {
            bodies.push(init?.body as URLSearchParams);
            return Response.json({ access_token: 'tok' });
        }
        return Response.json({ id: ADMIN });
    }) as typeof fetch;
    const rest = new DiscordRest('bot', G, 'secret', fakeFetch);
    const verifier = randomBytes(32).toString('base64url');
    await rest.exchange('oauth-code', 'https://typecheck.example/api/auth/browser/callback', verifier);
    assert.equal(bodies[0]!.get('code_verifier'), verifier);
    assert.equal(bodies[0]!.get('redirect_uri'), 'https://typecheck.example/api/auth/browser/callback');

    await rest.exchange('oauth-code');
    assert.equal(bodies[1]!.get('code_verifier'), null);

    await assert.rejects(rest.exchange('oauth-code', undefined, 'short'), (e: unknown) => e instanceof AppError && e.code === 'invalid_oauth_code_verifier');
    await assert.rejects(rest.exchange('oauth-code', undefined, 'a'.repeat(43) + '!'), (e: unknown) => e instanceof AppError && e.code === 'invalid_oauth_code_verifier');
});

// ============================================================================
// #72: Text-Rule Mutation Authorization (PUT & DELETE)
// ============================================================================

test('#72 non-manager with rules.edit/rules.delete cannot overwrite, convert, or delete text rules', async t => {
    const f = await setupHttp(t);
    const adminToken = (await f.login('admin-code')).data.sessionToken;
    const textRule = rule(f.ref, { type: 'text', referenceId: null, automatic: false, text: TEXT_STARTERS[0]!.definition });
    const imgRule = rule(f.ref, { type: 'individual' });
    await f.store.put('rules', textRule, 0);
    await f.store.put('rules', imgRule, 0);

    await f.grant(['rules.view', 'rules.create', 'rules.edit', 'rules.delete', 'actions.change']);
    const modToken = (await f.login('moderator-code')).data.sessionToken;

    // 1. Moderator cannot overwrite existing text rule into an individual rule
    const { id: _id1, guildId: _g1, revision: _r1, createdAt: _c1, updatedAt: _u1, approval: _a1, ...imgInput } = imgRule;
    const overwriteAttempt = await f.request(`/api/g/${G}/rules/${textRule.id}`, 'PUT', { rule: imgInput, revision: textRule.revision }, modToken);
    assert.equal(overwriteAttempt.status, 403);
    assert.equal(overwriteAttempt.data.error, 'server_management_required');

    // 2. Moderator cannot convert an existing individual rule into a text rule
    const { id: _id2, guildId: _g2, revision: _r2, createdAt: _c2, updatedAt: _u2, approval: _a2, ...textInput } = textRule;
    const convertAttempt = await f.request(`/api/g/${G}/rules/${imgRule.id}`, 'PUT', { rule: textInput, revision: imgRule.revision }, modToken);
    assert.equal(convertAttempt.status, 403);
    assert.equal(convertAttempt.data.error, 'server_management_required');

    // 3. Moderator cannot delete an existing text rule
    const deleteTextAttempt = await f.request(`/api/g/${G}/rules/${textRule.id}`, 'DELETE', { revision: textRule.revision }, modToken);
    assert.equal(deleteTextAttempt.status, 403);
    assert.equal(deleteTextAttempt.data.error, 'server_management_required');
    assert.ok(await f.store.get('rules', G, textRule.id), 'text rule must remain intact');

    // 4. DELETE non-existent rule returns 404 rule_not_found
    const missingDelete = await f.request(`/api/g/${G}/rules/${randomUUID()}`, 'DELETE', { revision: 1 }, modToken);
    assert.equal(missingDelete.status, 404);
    assert.equal(missingDelete.data.error, 'rule_not_found');

    // 5. Moderator CAN still delete a non-text rule
    const deleteImgOk = await f.request(`/api/g/${G}/rules/${imgRule.id}`, 'DELETE', { revision: imgRule.revision }, modToken);
    assert.equal(deleteImgOk.status, 200);
    assert.equal(await f.store.get('rules', G, imgRule.id), null);

    // 6. Manager CAN edit and delete text rule
    const adminEdit = await f.request(`/api/g/${G}/rules/${textRule.id}`, 'PUT', { rule: { ...textInput, name: 'Manager edited' }, revision: textRule.revision }, adminToken);
    assert.equal(adminEdit.status, 200);
    const adminDelete = await f.request(`/api/g/${G}/rules/${textRule.id}`, 'DELETE', { revision: adminEdit.data.revision }, adminToken);
    assert.equal(adminDelete.status, 200);
    assert.equal(await f.store.get('rules', G, textRule.id), null);
});

// ============================================================================
// #73: Proxy IP Extraction, Pre-Auth Rate Limits, O(1) Bounded Limiter
// ============================================================================

test('#73 extractClientIp trusts rightmost untrusted hop and ignores spoofed leftmost entries', () => {
    const req = (xff?: string, remoteAddress = '10.0.0.1') => ({
        headers: xff === undefined ? {} : { 'x-forwarded-for': xff },
        socket: { remoteAddress } as any,
    });
    assert.equal(extractClientIp(req('203.0.113.5'), 0), '10.0.0.1');
    assert.equal(extractClientIp(req('198.51.100.1, 203.0.113.5'), 1), '203.0.113.5');
    assert.equal(extractClientIp(req('198.51.100.1, 203.0.113.5, 10.0.0.9'), 2), '203.0.113.5');
    assert.equal(extractClientIp(req('203.0.113.5'), 2), '10.0.0.1');
    assert.equal(extractClientIp(req('not-an-ip'), 1), '10.0.0.1');
    assert.equal(extractClientIp(req('2001:db8::42'), 1), '2001:db8::42');
    assert.equal(extractClientIp(req(undefined), 1), '10.0.0.1');
});

test('#73 createRateLimiter enforces O(1) FIFO eviction bound at 10,000 keys and prunes expired buckets', () => {
    const limiter = createRateLimiter(10_000, 60_000);
    const started = Date.now();
    for (let i = 0; i < 15_000; i++) limiter.check(`k:${i}`, 5);
    const elapsed = Date.now() - started;
    assert.equal(limiter.size, 10_000);
    assert.ok(elapsed < 1000, `15k inserts should stay O(1) fast, took ${elapsed}ms`);

    // Most recent key is still tracked (already at count 1; 4 more succeed, 5th hits 429)
    for (let i = 0; i < 4; i++) limiter.check('k:14999', 5);
    throwsCode(() => limiter.check('k:14999', 5), 'request_rate_limit');

    // Oldest key k:0 was evicted so its counter reset
    limiter.check('k:0', 1);
    assert.equal(limiter.size, 10_000);

    // Expired bucket resets when window passes
    const realNow = Date.now;
    Date.now = () => realNow() + 61_000;
    try {
        limiter.check('k:14999', 1);
    } finally {
        Date.now = realNow;
    }
});

test('#73 proxy-aware auth rate limiting isolates distinct clients, coalesces/caches /api/ready without 429, and protects valid sessions from shared-IP fake Bearer floods', async t => {
    let readinessCalls = 0;
    let readyAvailable = true;
    const f = await setupHttp(t, { trustProxyHops: 1 }, {
        readiness: async () => {
            readinessCalls++;
            await new Promise(resolve => setTimeout(resolve, 15));
            return readyAvailable;
        },
    });

    // 1. Client A spoofing leftmost XFF still shares rightmost untrusted IP bucket (203.0.113.10)
    for (let i = 0; i < 20; i++) {
        const res = await f.request('/api/auth/start', 'POST', {}, undefined, { 'X-Forwarded-For': `198.51.100.${i}, 203.0.113.10` });
        assert.equal(res.status, 200);
    }
    const blockedA = await f.request('/api/auth/start', 'POST', {}, undefined, { 'X-Forwarded-For': '198.51.100.99, 203.0.113.10' });
    assert.equal(blockedA.status, 429);
    // Client B (203.0.113.20) behind same reverse proxy is NOT affected
    const allowedB = await f.request('/api/auth/start', 'POST', {}, undefined, { 'X-Forwarded-For': '203.0.113.20' });
    assert.equal(allowedB.status, 200);

    // 2. GET /api/ready flood NEVER returns 429; coalesces concurrent calls and caches ~1s
    const concurrentReady = await Promise.all(
        Array.from({ length: 20 }, () => f.request('/api/ready', 'GET', undefined, undefined, { 'X-Forwarded-For': '203.0.113.30' })),
    );
    for (const r of concurrentReady) assert.equal(r.status, 200);
    for (let i = 0; i < 80; i++) {
        const res = await f.request('/api/ready', 'GET', undefined, undefined, { 'X-Forwarded-For': '203.0.113.30' });
        assert.equal(res.status, 200);
    }
    assert.equal(readinessCalls, 1, '100 concurrent+sequential /api/ready requests within 1s must coalesce/cache to 1 DB probe without 429');

    // After 1s TTL expires, /api/ready re-probes and caches failure without 429
    const realNow = Date.now;
    readyAvailable = false;
    Date.now = () => realNow() + 1100;
    try {
        for (let i = 0; i < 20; i++) {
            const res = await f.request('/api/ready', 'GET', undefined, undefined, { 'X-Forwarded-For': '203.0.113.30' });
            assert.equal(res.status, 503);
        }
        assert.equal(readinessCalls, 2);
    } finally {
        Date.now = realNow;
    }

    // 3. POST /api/auth/browser/session rate-limited before durable lookup
    let durableGets = 0;
    const origDurableGet = f.store.durable.get.bind(f.store.durable);
    f.store.durable.get = async (id) => { durableGets++; return origDurableGet(id); };
    for (let i = 0; i < 20; i++) {
        const res = await f.request('/api/auth/browser/session', 'POST', undefined, undefined, { 'X-Forwarded-For': '203.0.113.40', Cookie: `tc_boot=fake-${i}` });
        assert.equal(res.status, 401);
    }
    assert.equal(durableGets, 20);
    const bootBlocked = await f.request('/api/auth/browser/session', 'POST', undefined, undefined, { 'X-Forwarded-For': '203.0.113.40', Cookie: 'tc_boot=fake-21' });
    assert.equal(bootBlocked.status, 429);
    assert.equal(durableGets, 20, 'rate-limited /api/auth/browser/session must not hit durable store');

    // 4. Shared-IP fake Bearer flood blocks fake tokens before SQL while valid sessions (incl. POST /pause) keep working and revoked sessions still fail!
    const shared = await setupHttp(t, { trustProxyHops: 0 });
    const loginToken = (await shared.login()).data.sessionToken as string;
    // Also seed a session directly in store (simulating another replica) and validate it once
    const externalToken = 'external-replica-valid-token';
    await shared.store.createSession(digest(externalToken), { userId: ADMIN, guildId: G, expiresAt: Date.now() + 15 * 60000 });
    assert.equal((await shared.request(`/api/g/${G}/me`, 'GET', undefined, externalToken)).status, 200);

    let sessionLookups = 0;
    const origSession = shared.store.session.bind(shared.store);
    shared.store.session = async (hash) => { sessionLookups++; return origSession(hash); };

    // Valid requests never consume bearer-fail budget
    for (let i = 0; i < 10; i++) {
        assert.equal((await shared.request(`/api/g/${G}/me`, 'GET', undefined, loginToken)).status, 200);
    }
    sessionLookups = 0;

    // 60 fake tokens exhaust bearer-fail:<ip>
    for (let i = 0; i < 60; i++) {
        const res = await shared.request(`/api/g/${G}/me`, 'GET', undefined, `fake-token-${i}`);
        assert.equal(res.status, 401);
    }
    assert.equal(sessionLookups, 60);

    // 61st fake token is rejected with 429 BEFORE calling store.session()
    const bearerBlocked = await shared.request(`/api/g/${G}/me`, 'GET', undefined, 'fake-token-61');
    assert.equal(bearerBlocked.status, 429);
    assert.equal(sessionLookups, 60, 'rate-limited fake Bearer flood must not call store.session()');

    // Valid sessions from the SAME shared proxy IP still succeed (including POST /pause kill switch!)
    assert.equal((await shared.request(`/api/g/${G}/me`, 'GET', undefined, loginToken)).status, 200);
    assert.equal((await shared.request(`/api/g/${G}/pause`, 'POST', {}, loginToken)).status, 200);
    assert.equal((await shared.request(`/api/g/${G}/me`, 'GET', undefined, externalToken)).status, 200);

    // Revoked previously-known session STILL runs SQL lookup and fails with 401, then gets evicted & blocked on retry
    await shared.store.deleteSession(digest(externalToken));
    const lookupsBeforeRevoke = sessionLookups;
    const revokedOnce = await shared.request(`/api/g/${G}/me`, 'GET', undefined, externalToken);
    assert.equal(revokedOnce.status, 401);
    assert.equal(sessionLookups, lookupsBeforeRevoke + 1, 'revoked cached session must still be checked against SQL');
    const revokedAgain = await shared.request(`/api/g/${G}/me`, 'GET', undefined, externalToken);
    assert.equal(revokedAgain.status, 429);
    assert.equal(sessionLookups, lookupsBeforeRevoke + 1, 'evicted revoked session must be blocked before SQL on retry');
});

// ============================================================================
// #73: Tight Per-Route Body Limits & Post-Parse JSON Depth Check
// ============================================================================

test('#73 enforces tight per-route body limits and rejects deeply nested JSON (>64)', async t => {
    const f = await setupHttp(t);
    const token = (await f.login()).data.sessionToken;

    // Auth route rejects >16 KB body with 413
    const over16k = JSON.stringify({ guildId: G, extra: 'a'.repeat(17 * 1024) });
    assert.equal((await f.request('/api/auth/browser/start', 'POST', over16k)).status, 413);
    assert.equal((await f.request('/api/auth/exchange', 'POST', over16k)).status, 413);

    // Control route (credentials/groups/grants) rejects >16 KB body with 413
    assert.equal((await f.request(`/api/g/${G}/groups`, 'POST', JSON.stringify({ name: 'a'.repeat(17 * 1024) }), token)).status, 413);

    // General JSON route (settings/rules/packs export) rejects >64 KB body with 413
    assert.equal((await f.request(`/api/g/${G}/settings`, 'PUT', JSON.stringify({ pad: 'a'.repeat(65 * 1024) }), token)).status, 413);
    assert.equal((await f.request(`/api/g/${G}/rules`, 'POST', JSON.stringify({ pad: 'a'.repeat(65 * 1024) }), token)).status, 413);
    assert.equal((await f.request(`/api/g/${G}/packs/export`, 'POST', JSON.stringify({ name: 'a'.repeat(65 * 1024) }), token)).status, 413);
    assert.equal((await f.request(`/api/g/${G}/packs/definitions/${randomUUID()}`, 'PUT', JSON.stringify({ name: 'a'.repeat(65 * 1024) }), token)).status, 413);

    // Image route and pack preview accept payloads >64 KB (rejecting schema with 400, NOT 413)
    const imgOver64k = await f.request(`/api/g/${G}/images`, 'POST', JSON.stringify({ name: 'big', groupId: null, enabled: true, base64: 'AAAA'.repeat(20_000) }), token);
    assert.equal(imgOver64k.status, 400);
    const packOver64k = await f.request(`/api/g/${G}/packs/preview`, 'POST', JSON.stringify({ pack: { pad: 'a'.repeat(100_000) } }), token);
    assert.equal(packOver64k.status, 400);

    // JSON depth > 64 rejected with 400 json_depth_limit; depth 64 passes depth check
    const nested = (depth: number) => '{"a":'.repeat(depth) + '1' + '}'.repeat(depth);
    const tooDeep = await f.request(`/api/g/${G}/settings`, 'PUT', nested(65), token);
    assert.equal(tooDeep.status, 400);
    assert.equal(tooDeep.data.error, 'json_depth_limit');

    const okDepth = await f.request(`/api/g/${G}/settings`, 'PUT', nested(64), token);
    assert.equal(okDepth.status, 400);
    assert.notEqual(okDepth.data.error, 'json_depth_limit');
});

// ============================================================================
// #73: Multi-Image POST /rules/:id/test Cap, Deadline, and Client Disconnect
// ============================================================================

test('#73 POST /rules/:id/test caps message attachments at 20, enforces shared deadline, and aborts on disconnect', async t => {
    const f = await setupHttp(t);
    const r = rule(f.ref);
    await f.store.put('rules', r, 0);
    const token = (await f.login()).data.sessionToken;

    // 1. Cap at 20 attachments even when message has 25 supported attachments
    const m = message();
    m.attachments = Array.from({ length: 25 }, (_, i) => {
        const aid = String(100000000000000500n + BigInt(i));
        return { id: aid, url: `https://cdn.discordapp.com/attachments/${CHANNEL}/${aid}/img${i}.png`, size: PNG.length, contentType: 'image/png', filename: `img${i}.png` };
    });
    f.discord.messages.set(m.messageId, m);

    let cdnFetches = 0;
    const origFetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', (async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
        if (String(url).startsWith('https://cdn.discordapp.com/')) {
            cdnFetches++;
            return new Response(new Uint8Array(PNG));
        }
        return origFetch(url, init);
    }) as typeof fetch);

    const capped = await f.request(`/api/g/${G}/rules/${r.id}/test`, 'POST', { messageUrl: `https://discord.com/channels/${G}/${CHANNEL}/${m.messageId}` }, token);
    assert.equal(capped.status, 200);
    assert.equal(capped.data.results.length, 20);
    assert.equal(cdnFetches, 20);

    // 2. Shared deadline aborts remaining images in loop
    const realNow = Date.now;
    let fakeTime = realNow();
    let testCalls = 0;
    const origTestRule = f.services.testRule.bind(f.services);
    f.services.testRule = async (...args) => {
        testCalls++;
        fakeTime += 60_000; // 2 images = 120s > 110s deadline
        return origTestRule(...args);
    };
    Date.now = () => fakeTime;
    try {
        const timedOut = await f.request(`/api/g/${G}/rules/${r.id}/test`, 'POST', { messageUrl: `https://discord.com/channels/${G}/${CHANNEL}/${m.messageId}` }, token);
        assert.equal(timedOut.status, 503);
        assert.equal(timedOut.data.error, 'evaluation_deadline_exceeded');
        assert.equal(testCalls, 2, 'must stop immediately once shared deadline expires');
    } finally {
        Date.now = realNow;
    }

    // 3. Client disconnect aborts remaining library image evaluations
    const extraRefIds: string[] = [];
    for (let i = 0; i < 4; i++) {
        const rec = { ...f.ref, ...baseRecord(G, randomUUID()), hashVersion: f.image.hashVersion };
        await f.store.put('images', rec, 0);
        extraRefIds.push(rec.id);
    }
    let disconnectTestCalls = 0;
    const ac = new AbortController();
    f.services.testRule = async (...args) => {
        disconnectTestCalls++;
        if (disconnectTestCalls === 1) {
            ac.abort();
            await new Promise(resolve => setTimeout(resolve, 60));
        }
        return origTestRule(...args);
    };
    await assert.rejects(
        origFetch(`${f.base}/api/g/${G}/rules/${r.id}/test`, {
            method: 'POST',
            headers: { Origin: ORIGIN, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ imageIds: extraRefIds }),
            signal: ac.signal,
        }),
    );
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(disconnectTestCalls, 1, 'disconnected client must abort multi-image test loop before remaining images');
});

// ============================================================================
// #73: Pinned CSP frame-ancestors
// ============================================================================

test('#73 pins CSP frame-ancestors to clientId on Activity routes and none on /setup, legal, and /api/*', async t => {
    const f = await setupHttp(t);
    const expectedActivityAncestors = `frame-ancestors https://discord.com https://*.discord.com https://${G}.discordsays.com`;

    for (const path of ['/', '/r/dev/style.css', '/fonts/vt323-400.woff2']) {
        const res = await f.request(path, 'GET', undefined, undefined, {}, '');
        assert.equal(res.status, 200, path);
        const csp = res.headers.get('content-security-policy') ?? '';
        assert.ok(csp.includes(expectedActivityAncestors), `${path}: expected pinned Activity CSP, got ${csp}`);
        assert.ok(!csp.includes('https://*.discordsays.com'), `${path}: wildcard discordsays.com must never appear`);
    }

    for (const path of ['/setup', '/r/dev/setup', '/terms', '/privacy', '/api/health', '/api/config', '/does-not-exist']) {
        const res = await f.request(path, 'GET', undefined, undefined, {}, '');
        const csp = res.headers.get('content-security-policy') ?? '';
        assert.ok(csp.includes("frame-ancestors 'none'"), `${path}: expected frame-ancestors 'none', got ${csp}`);
    }
});

// ============================================================================
// #91: Orphaned RoleGrant Deletion
// ============================================================================

test('#91 allows deleting orphaned RoleGrant after its Discord role is deleted while PUT still requires existing role', async t => {
    const f = await setupHttp(t);
    const token = (await f.login()).data.sessionToken;
    const saved = await f.grant(['dashboard.view'], ROLE);

    // Simulate Discord role deleted from guild metadata
    f.discord.metadata = async () => ({
        name: 'Test server',
        roles: [{ id: G, name: '@everyone', position: 0, permissions: '0' }],
        channels: [{ id: CHANNEL, name: 'images', type: 0, guild_id: G }],
    });

    // PUT for deleted role still returns 404 role_not_found
    const putMissing = await f.request(`/api/g/${G}/grants/${ROLE}`, 'PUT', { capabilities: ['logs.view'], revision: saved.revision }, token);
    assert.equal(putMissing.status, 404);
    assert.equal(putMissing.data.error, 'role_not_found');

    // DELETE removes orphaned grant cleanly
    const delOrphan = await f.request(`/api/g/${G}/grants/${ROLE}`, 'DELETE', { revision: saved.revision }, token);
    assert.equal(delOrphan.status, 200);
    assert.deepEqual(delOrphan.data, { ok: true });
    assert.equal((await f.store.all('grants', G)).length, 0);
});

// ============================================================================
// #92: Route Tightening, Content-Type, Malformed URL, HEAD Errors, UUID Case, Authority Forwarding
// ============================================================================

test('#92 tightens route lengths, /packs matching before jsonBody, /scans control without JSON body, Content-Type normalization, HEAD errors, malformed URLs, and UUID lowercase normalization', async t => {
    const f = await setupHttp(t);
    const token = (await f.login()).data.sessionToken;
    const r = rule(f.ref);
    await f.store.put('rules', r, 0);
    const ev: ModerationEvent = { ...baseRecord(G, randomUUID()), messageId: '100000000000000301', channelId: CHANNEL, userId: MOD, ruleId: r.id, intended: 'review', actual: 'suppressed', reason: 'test', matches: [], reviewStatus: 'open' };
    await f.store.put('events', ev, 0);

    // 1. Trailing path segments must return 404
    const trailing: Array<[string, string, unknown?]> = [
        [`/api/g/${G}/rules/${r.id}/test/extra`, 'POST', { base64: PNG.toString('base64') }],
        [`/api/g/${G}/rules/${r.id}/calibration/extra`, 'GET'],
        [`/api/g/${G}/rules/${r.id}/approve/extra`, 'POST', { note: 'x'.repeat(25) }],
        [`/api/g/${G}/events/${ev.id}/review/extra`, 'POST', { status: 'confirmed', revision: 1 }],
        [`/api/g/${G}/packs/starter/image-scam-analysis/extra`, 'GET'],
        [`/api/g/${G}/packs/definitions/${randomUUID()}/extra`, 'PUT', { revision: 1, name: 'x', content: {} }],
        [`/api/g/${G}/scans/anything`, 'GET'],
        [`/api/g/${G}/scans/not-a-uuid/pause`, 'POST'],
        [`/api/g/${G}/scans/${randomUUID()}/pause/extra`, 'POST'],
    ];
    for (const [path, method, body] of trailing) {
        const res = await f.request(path, method, body, token);
        assert.equal(res.status, 404, `${method} ${path} should return 404, got ${res.status}`);
        assert.equal(res.data.error, 'route_not_found');
    }

    // 2. Unmatched /packs/* returns 404 (not 415) even without JSON Content-Type
    assert.equal((await f.request(`/api/g/${G}/packs/unknown`, 'GET', undefined, token)).status, 404);
    assert.equal((await f.request(`/api/g/${G}/packs/unknown`, 'POST', undefined, token)).status, 404);

    // 3. POST /scans/:id/:action works without Content-Type or JSON body (and with uppercase UUID)
    f.discord.members.set(BOT, { guildId: G, userId: BOT, owner: false, administrator: false, roles: [] });
    Object.assign(f.discord, { history: async () => [] });
    const scanPayload = { channels: 'all', exclusions: [], budgets: { messages: 10, images: 10, requests: 10 } };
    const started = await f.request(`/api/g/${G}/scans`, 'POST', scanPayload, token);
    assert.equal(started.status, 200);
    const paused = await fetch(`${f.base}/api/g/${G}/scans/${started.data.id.toUpperCase()}/pause`, {
        method: 'POST',
        headers: { Origin: ORIGIN, Authorization: `Bearer ${token}` },
    });
    assert.equal(paused.status, 200);
    assert.equal((await paused.json() as any).status, 'paused');

    // 4. Content-Type normalization (mixed case + whitespace around semicolon)
    const ctRes = await fetch(`${f.base}/api/g/${G}/groups`, {
        method: 'POST',
        headers: { Origin: ORIGIN, Authorization: `Bearer ${token}`, 'Content-Type': ' Application/JSON ; charset=utf-8' },
        body: JSON.stringify({ name: 'Normalized CT' }),
    });
    assert.equal(ctRes.status, 201);

    // 5. Uppercase UUID path normalization at HTTP boundary
    assert.equal((await f.request(`/api/g/${G}/images/${f.ref.id.toUpperCase()}/content`, 'GET', undefined, token)).status, 200);
    assert.equal((await f.request(`/api/g/${G}/rules/${r.id.toUpperCase()}/calibration`, 'GET', undefined, token)).status, 200);
    assert.equal((await f.request(`/api/g/${G}/events/${ev.id.toUpperCase()}/review`, 'POST', { status: 'confirmed', revision: ev.revision }, token)).status, 200);

    // 6. HEAD error responses suppress JSON body (RFC 9110)
    const head404 = await f.request('/does-not-exist', 'HEAD', undefined, undefined, {}, '');
    assert.equal(head404.status, 404);
    assert.equal(head404.raw, '');
    const head401 = await f.request(`/api/g/${G}/me`, 'HEAD');
    assert.equal(head401.status, 401);
    assert.equal(head401.raw, '');

    // 7. Malformed req.url returns 400 invalid_request_url (not 500)
    const rawResponse = await new Promise<string>((resolve, reject) => {
        const sock = netConnect(f.port, '127.0.0.1', () => {
            sock.write('GET http://[ HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
        });
        let buf = '';
        sock.setEncoding('utf8');
        sock.on('data', chunk => { buf += chunk; });
        sock.on('end', () => resolve(buf));
        sock.on('error', reject);
    });
    assert.ok(rawResponse.startsWith('HTTP/1.1 400 '), `expected HTTP 400, got: ${rawResponse.split('\r\n')[0]}`);
    assert.ok(rawResponse.includes('"invalid_request_url"'));
});

test('#92 forwards pre-verified Authority into Onboarding, Packs, and Historical methods per Frozen Contract #46', async t => {
    const f = await setupHttp(t);
    await f.store.put('rules', rule(f.ref), 0);
    f.discord.members.set(BOT, { guildId: G, userId: BOT, owner: false, administrator: false, roles: [] });
    Object.assign(f.discord, { history: async () => [] });
    const token = (await f.login()).data.sessionToken;

    const seen = new Map<string, unknown[]>();
    const spy = <T extends object>(proto: T, method: keyof T, label: string, argIndex: number) => {
        const orig = proto[method] as (...args: unknown[]) => unknown;
        t.mock.method(proto, method as any, function (this: T, ...args: unknown[]) {
            const list = seen.get(label) ?? [];
            list.push(args[argIndex]);
            seen.set(label, list);
            return orig.apply(this, args);
        });
    };
    spy(Onboarding.prototype, 'context', 'onboarding.context', 2);
    spy(Onboarding.prototype, 'inventory', 'onboarding.inventory', 3);
    spy(Onboarding.prototype, 'plan', 'onboarding.plan', 4);
    spy(Onboarding.prototype, 'transition', 'onboarding.transition', 5);
    spy(Packs.prototype, 'history', 'packs.history', 2);
    spy(Packs.prototype, 'preview', 'packs.preview', 4);
    spy(Packs.prototype, 'apply', 'packs.apply', 5);
    spy(Historical.prototype, 'prepare', 'historical.prepare', 3);
    spy(Historical.prototype, 'start', 'historical.start', 3);
    spy(Historical.prototype, 'control', 'historical.control', 4);

    assert.equal((await f.request(`/api/g/${G}/onboarding/context`, 'GET', undefined, token)).status, 200);
    assert.equal((await f.request(`/api/g/${G}/onboarding/inventory`, 'GET', undefined, token)).status, 200);
    const planned = await f.request(`/api/g/${G}/onboarding/plans`, 'POST', { presets: ['scam_phishing'], channels: [CHANNEL], excludedChannels: [], exemptRoles: [], logChannel: CHANNEL, customizations: {} }, token);
    assert.equal(planned.status, 200);
    assert.equal((await f.request(`/api/g/${G}/onboarding/accept`, 'POST', { planId: planned.data.id, digest: planned.data.digest }, token)).status, 200);

    assert.equal((await f.request(`/api/g/${G}/packs/history`, 'GET', undefined, token)).status, 200);
    const pack = (await f.request(`/api/g/${G}/packs/starter/image-scam-analysis`, 'GET', undefined, token)).data;
    const preview = await f.request(`/api/g/${G}/packs/preview`, 'POST', { pack, options: {} }, token);
    assert.equal(preview.status, 200);
    assert.equal((await f.request(`/api/g/${G}/packs/apply`, 'POST', { pack, options: {}, token: preview.data.token }, token)).status, 200);

    const scanInput = { channels: 'all', exclusions: [], budgets: { messages: 10, images: 10, requests: 10 } };
    assert.equal((await f.request(`/api/g/${G}/scans/preview`, 'POST', scanInput, token)).status, 200);
    const scan = await f.request(`/api/g/${G}/scans`, 'POST', scanInput, token);
    assert.equal(scan.status, 200);
    assert.equal((await f.request(`/api/g/${G}/scans/${scan.data.id}/pause`, 'POST', undefined, token)).status, 200);

    for (const label of [
        'onboarding.context', 'onboarding.inventory', 'onboarding.plan', 'onboarding.transition',
        'packs.history', 'packs.preview', 'packs.apply',
        'historical.prepare', 'historical.start', 'historical.control',
    ]) {
        const auth = seen.get(label)?.[0] as Authority | undefined;
        assert.ok(auth, `${label} must receive verified Authority`);
        assert.equal(auth.userId, ADMIN, `${label} authority.userId`);
        assert.equal(auth.guildId, G, `${label} authority.guildId`);
        assert.equal(auth.administrator, true, `${label} authority.administrator`);
    }
});

// ============================================================================
// #93 & #73: server/config.ts PUBLIC_ORIGIN, DB_HOST IPv6, TRUST_PROXY_HOPS
// ============================================================================

test('#93 & #73 loadConfig validates PUBLIC_ORIGIN schemes/syntax and TRUST_PROXY_HOPS', () => {
    const baseEnv: NodeJS.ProcessEnv = {
        NODE_ENV: 'development',
        PUBLIC_ORIGIN: 'http://localhost:3000',
        DISCORD_CLIENT_ID: G,
        DISCORD_CLIENT_SECRET: 'sec',
        DISCORD_BOT_TOKEN: 'bot',
        DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
        CREDENTIAL_MASTER_KEY: randomBytes(32).toString('base64'),
    };
    const cfg = loadConfig(baseEnv);
    assert.equal(cfg.publicOrigin, 'http://localhost:3000');
    assert.equal(cfg.trustProxyHops, 0);

    // Invalid URLs and non-HTTP(S) schemes rejected with AppError('invalid_public_origin') even outside production
    for (const bad of ['not-a-url', 'file:///etc/passwd', 'javascript:alert(1)', 'ftp://example.com', 'data:text/html,hi', 'https://user:pass@example.com']) {
        throwsCode(() => loadConfig({ ...baseEnv, PUBLIC_ORIGIN: bad }), 'invalid_public_origin');
    }
    // Production rejects http:// with production_requires_https and accepts https://
    throwsCode(() => loadConfig({ ...baseEnv, NODE_ENV: 'production', PUBLIC_ORIGIN: 'http://localhost:3000' }), 'production_requires_https');
    assert.equal(loadConfig({ ...baseEnv, NODE_ENV: 'production', PUBLIC_ORIGIN: 'https://typecheck.example/extra' }).publicOrigin, 'https://typecheck.example');

    // TRUST_PROXY_HOPS validated as integer 0..10
    assert.equal(loadConfig({ ...baseEnv, TRUST_PROXY_HOPS: '0' }).trustProxyHops, 0);
    assert.equal(loadConfig({ ...baseEnv, TRUST_PROXY_HOPS: '2' }).trustProxyHops, 2);
    assert.equal(loadConfig({ ...baseEnv, TRUST_PROXY_HOPS: '10' }).trustProxyHops, 10);
    for (const bad of ['-1', '11', '1.5', 'abc', ' 1']) {
        throwsCode(() => loadConfig({ ...baseEnv, TRUST_PROXY_HOPS: bad }), 'invalid_TRUST_PROXY_HOPS');
    }
});

test('#93 databaseConfig accepts IPv6 DB_HOST literals, brackets them in mysql:// URL, and rejects invalid hosts', () => {
    const baseDb: NodeJS.ProcessEnv = { DB_USER: 'app', DB_PASSWORD: 'pw', DB_NAME: 'tc', DB_PORT: '3306' };
    for (const [host, expectedHost] of [
        ['::1', '[::1]'],
        ['[::1]', '[::1]'],
        ['2001:db8::1', '[2001:db8::1]'],
        ['[2001:db8::1]', '[2001:db8::1]'],
        ['::ffff:127.0.0.1', '[::ffff:127.0.0.1]'],
        ['db.internal', 'db.internal'],
        ['127.0.0.1', '127.0.0.1'],
    ] as const) {
        const { url } = databaseConfig({ ...baseDb, DB_HOST: host });
        assert.equal(url, `mysql://app:pw@${expectedHost}:3306/tc`);
        const parsed = new URL(url);
        assert.equal(parsed.protocol, 'mysql:');
        assert.equal(parsed.port, '3306');
    }

    for (const badHost of [':::', '[localhost]', '[127.0.0.1]', '[::1]/evil', 'db host', 'db@evil']) {
        throwsCode(() => databaseConfig({ ...baseDb, DB_HOST: badHost }), 'invalid_DB_HOST');
    }
});
