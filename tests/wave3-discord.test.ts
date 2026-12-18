import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryDurable } from '../server/durable.js';
import { Throttle, Deferred, retryAt, scopeHash, MAX_THROTTLE_DELAY_MS } from '../server/throttle.js';
import { DiscordRest, encodeAuditLogReason, type DiscordChannel, type DiscordGuild, type DiscordMember } from '../server/discord.js';
import { AppError, DEFAULT_SETTINGS, type Settings } from '../shared/domain.js';
import { G, G2, BOT, USER, CHANNEL, ROLE, message } from './helpers.js';

const P_VIEW = 1024n;
const P_SEND = 2048n;
const P_MANAGE_MESSAGES = 8192n;
const P_READ_HISTORY = 65536n;
const P_MANAGE_THREADS = 1n << 34n;
const P_SEND_IN_THREADS = 1n << 38n;
const P_KICK = 2n;
const P_BAN = 4n;
const P_ADMIN = 8n;
const P_MODERATE = 1n << 40n;

const OWNER = '100000000000000009';
const PARENT_CHANNEL = '100000000000000025';
const THREAD_CHANNEL = '100000000000000026';

function settingsWith(overrides: Partial<Settings> = {}): Settings {
    return { ...DEFAULT_SETTINGS, ...overrides };
}

function makeRest(routes: Record<string, Response | (() => Response | Promise<Response>)>): DiscordRest {
    const http = (async (input: string | URL) => {
        const path = new URL(String(input)).pathname.replace(/^\/api\/v10/, '');
        const handler = routes[path];
        if (!handler) return Response.json({ message: 'Not Found' }, { status: 404 });
        return typeof handler === 'function' ? await handler() : handler.clone();
    }) as typeof fetch;
    const rest = new DiscordRest('synthetic-bot-token', G, 'synthetic-secret', http);
    rest.botId = BOT;
    return rest;
}

test('#77 MAX_THROTTLE_DELAY_MS is 1 hour and retryAt caps all header/body/date/fallback sources', () => {
    assert.equal(MAX_THROTTLE_DELAY_MS, 60 * 60000);
    const now = 1_700_000_000_000;

    // Numeric Retry-After beyond 1 hour caps cleanly
    assert.equal(retryAt(new Headers({ 'retry-after': '86400' }), undefined, now), now + MAX_THROTTLE_DELAY_MS);
    assert.equal(retryAt(new Headers({ 'retry-after': '1e308' }), undefined, now), now + MAX_THROTTLE_DELAY_MS);
    assert.equal(retryAt(new Headers({ 'retry-after': 'Infinity' }), undefined, now), now + 1000);
    assert.equal(retryAt(new Headers({ 'retry-after': '-50' }), undefined, now), now + 1000);

    // retry-after-ms and bodySeconds beyond 1 hour cap cleanly
    assert.equal(retryAt(new Headers({ 'retry-after-ms': String(MAX_THROTTLE_DELAY_MS * 10) }), undefined, now), now + MAX_THROTTLE_DELAY_MS);
    assert.equal(retryAt(new Headers(), 7200, now), now + MAX_THROTTLE_DELAY_MS);
    assert.equal(retryAt(new Headers(), Infinity, now), now + 1000);
    assert.equal(retryAt(new Headers(), NaN, now), now + 1000);

    // HTTP-date within 1h is preserved; far-future HTTP-date is capped
    const in20Min = now + 20 * 60000;
    assert.equal(retryAt(new Headers({ 'retry-after': new Date(in20Min).toUTCString() }), undefined, now), in20Min);
    assert.equal(retryAt(new Headers({ 'retry-after': 'Wed, 01 Jan 2031 00:00:00 GMT' }), undefined, 0), MAX_THROTTLE_DELAY_MS);

    // Invalid/oversized fallback is bounded
    assert.equal(retryAt(new Headers(), undefined, now, MAX_THROTTLE_DELAY_MS * 5), now + MAX_THROTTLE_DELAY_MS);
    assert.equal(retryAt(new Headers(), undefined, now, NaN), now + 1000);
});

test('#77 Throttle.delay rejects non-finite timestamps with 60s fallback, caps at 1h, and heals poisoned rows', async () => {
    let clock = 1_700_000_000_000;
    const durable = new MemoryDurable();
    const throttle = new Throttle(durable, () => clock);

    for (const bad of [NaN, Infinity, -Infinity]) {
        const key = `bad-${String(bad)}`;
        await throttle.delay(key, bad);
        const row = await durable.get('rate:' + key);
        assert.equal(row?.due, clock + 60000);
        assert.notEqual(row?.due, 8640000000000000);
    }

    // Attempting to write 8640000000000000 or >1h caps to now + MAX_THROTTLE_DELAY_MS
    await throttle.delay('capped', 8640000000000000);
    assert.equal((await durable.get('rate:capped'))?.due, clock + MAX_THROTTLE_DELAY_MS);

    // Pre-existing legacy poisoned rows (year 275,760) are healed immediately so check(), enter(), pace(), and delay() recover!
    durable.rows.set('rate:legacy-check', { id: 'rate:legacy-check', guild: null, kind: 'rate', due: 8640000000000000, data: {} });
    await throttle.check('legacy-check');
    assert.equal((await durable.get('rate:legacy-check'))?.due, 0);

    durable.rows.set('rate:legacy-enter', { id: 'rate:legacy-enter', guild: null, kind: 'rate', due: 8640000000000000, data: {} });
    const releaseLegacy = await throttle.enter('legacy-enter', 40, 10000);
    assert.equal((await durable.get('rate:legacy-enter'))?.due, clock + 40);
    await releaseLegacy();

    durable.rows.set('rate:legacy-pace', { id: 'rate:legacy-pace', guild: null, kind: 'rate', due: 8640000000000000, data: {} });
    await throttle.pace('legacy-pace', 40);
    assert.equal((await durable.get('rate:legacy-pace'))?.due, clock + 40);

    durable.rows.set('rate:legacy-delay', { id: 'rate:legacy-delay', guild: null, kind: 'rate', due: 8640000000000000, data: {} });
    await throttle.delay('legacy-delay', clock + 5000);
    assert.equal((await durable.get('rate:legacy-delay'))?.due, clock + 5000);

    // Valid bounded 1h cooldown still defers in both check() and enter()
    await throttle.delay('valid-1h', clock + MAX_THROTTLE_DELAY_MS);
    await assert.rejects(
        throttle.check('valid-1h'),
        (e: unknown) => e instanceof Deferred && e.until === clock + MAX_THROTTLE_DELAY_MS
    );
    await assert.rejects(
        throttle.enter('valid-1h', 40, 10000),
        (e: unknown) => e instanceof Deferred && e.until === clock + MAX_THROTTLE_DELAY_MS
    );
    // And a DiscordRest client recovers immediately from a pre-existing legacy poisoned global row
    const legacyGlobalKey = 'discord:' + scopeHash('legacy-discord-token');
    durable.rows.set('rate:' + legacyGlobalKey, { id: 'rate:' + legacyGlobalKey, guild: null, kind: 'rate', due: 8640000000000000, data: {} });
    const legacyRest = new DiscordRest('legacy-discord-token', G, 'secret', (async () => Response.json({ id: BOT })) as typeof fetch);
    legacyRest.throttle = throttle;
    await legacyRest.initialize();
    assert.equal(legacyRest.botId, BOT);
    assert.equal((await durable.get('rate:' + legacyGlobalKey))?.due, 0);
});

test('#77 Throttle.clear resets due and failure backoff count immediately', async () => {
    let clock = 1_700_000_000_000;
    const durable = new MemoryDurable();
    const throttle = new Throttle(durable, () => clock);

    await throttle.delay('cred:1', clock + 60000);
    await throttle.backoff('cred:1');
    await throttle.backoff('cred:1');
    await throttle.backoff('cred:1');
    assert.equal((await durable.get('rate:cred:1'))?.data.failures, 3);
    await assert.rejects(throttle.check('cred:1'), Deferred);

    await throttle.clear('cred:1');
    const cleared = await durable.get('rate:cred:1');
    assert.equal(cleared?.due, 0);
    assert.equal(cleared?.data.failures, 0);
    await throttle.check('cred:1'); // does not throw
    const firstBackoff = await throttle.backoff('cred:1');
    assert.ok(firstBackoff >= 500 && firstBackoff < 750, `expected first failure backoff 500..749, got ${firstBackoff}`);
});

test('#77 Throttle.pace reserves atomic token-bucket slots without holding a DB lease and defers >2s backlog without amplification', async () => {
    let clock = 1_700_000_000_000;
    const durable = new MemoryDurable();
    const throttle = new Throttle(durable, () => clock);

    // First call takes immediate slot and advances due by spacingMs with no exclusive lease
    await throttle.pace('discord:pace', 40);
    const afterFirst = await durable.get('rate:discord:pace');
    assert.equal(afterFirst?.due, clock + 40);
    assert.equal(afterFirst?.data.lease, undefined);

    // Second call with small future wait (<= 2000ms) reserves next slot and sleeps briefly
    const start = Date.now();
    await throttle.pace('discord:pace', 40);
    const elapsed = Date.now() - start;
    assert.ok(elapsed >= 25, `expected pace to sleep ~40ms, slept ${elapsed}ms`);
    assert.equal((await durable.get('rate:discord:pace'))?.due, clock + 80);

    // When backlog exceeds 2000ms, pace() throws Deferred without pushing due further out
    durable.rows.set('rate:discord:backlog', { id: 'rate:discord:backlog', guild: null, kind: 'rate', due: clock + 2500, data: {} });
    await assert.rejects(
        throttle.pace('discord:backlog', 40),
        (e: unknown) => e instanceof Deferred && e.until === clock + 2500
    );
    assert.equal((await durable.get('rate:discord:backlog'))?.due, clock + 2500);

    // Existing enter() mutual exclusion remains intact
    const release = await throttle.enter('scan-start:' + G, 0, 10000);
    await assert.rejects(throttle.enter('scan-start:' + G, 0, 10000), Deferred);
    await release();
    const release2 = await throttle.enter('scan-start:' + G, 0, 10000);
    await release2();
});

test('#77 x-ratelimit-remaining=0 with missing/non-numeric reset headers falls back to now+1000 instead of NaN lockout', async () => {
    let clock = 1_700_000_000_000;
    const durable = new MemoryDurable();
    let calls = 0;
    const http = (async () => {
        calls++;
        return Response.json({ ok: true }, {
            headers: {
                'x-ratelimit-bucket': 'b-nan',
                'x-ratelimit-remaining': '0',
                'x-ratelimit-reset-after': '0',
                'x-ratelimit-reset': 'not-a-timestamp'
            }
        });
    }) as typeof fetch;

    const rest = new DiscordRest('token-nan', G, 'secret', http);
    rest.throttle = new Throttle(durable, () => clock);

    await rest.request('/channels/123456/messages');
    const bucketKey = `discord:${scopeHash('token-nan')}:b-nan:channels/123456`;
    const row = await durable.get('rate:' + bucketKey);
    assert.equal(row?.due, clock + 1000);
    assert.notEqual(row?.due, 8640000000000000);

    // Deferred before +1000ms, recovers once clock advances past +1000ms
    await assert.rejects(rest.request('/channels/123456/messages'), Deferred);
    assert.equal(calls, 1);

    clock += 1500;
    await rest.request('/channels/123456/messages');
    assert.equal(calls, 2);

    // Also verify valid x-ratelimit-reset fallback when reset-after is invalid, and 1h cap on huge reset-after
    const http2 = (async () => Response.json({ ok: true }, {
        headers: {
            'x-ratelimit-bucket': 'b-abs',
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset-after': 'abc',
            'x-ratelimit-reset': String((clock + 5000) / 1000)
        }
    })) as typeof fetch;
    const rest2 = new DiscordRest('token-abs', G, 'secret', http2);
    rest2.throttle = new Throttle(durable, () => clock);
    await rest2.request('/channels/123456/messages');
    assert.equal((await durable.get(`rate:discord:${scopeHash('token-abs')}:b-abs:channels/123456`))?.due, clock + 5000);

    const http3 = (async () => Response.json({ ok: true }, {
        headers: {
            'x-ratelimit-bucket': 'b-huge',
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset-after': '1e308'
        }
    })) as typeof fetch;
    const rest3 = new DiscordRest('token-huge', G, 'secret', http3);
    rest3.throttle = new Throttle(durable, () => clock);
    await rest3.request('/channels/123456/messages');
    assert.equal((await durable.get(`rate:discord:${scopeHash('token-huge')}:b-huge:channels/123456`))?.due, clock + MAX_THROTTLE_DELAY_MS);
});

test('#77 HTTP 401 writes bounded 60s cooldown (not year-275760), recovers on expiry or clear(), and OAuth 401 does not lock bot', async () => {
    let clock = 1_700_000_000_000;
    const durable = new MemoryDurable();
    let status = 401;
    let body = '<html>Unauthorized proxy</html>';
    let calls = 0;
    const http = (async () => {
        calls++;
        return new Response(body, { status, headers: { 'content-type': status === 401 ? 'text/html' : 'application/json' } });
    }) as typeof fetch;

    const rest = new DiscordRest('bot-401-token', G, 'secret', http);
    const throttle = new Throttle(durable, () => clock);
    rest.throttle = throttle;

    const globalKey = 'discord:' + scopeHash('bot-401-token');
    await assert.rejects(
        rest.request('/guilds/' + G),
        (e: unknown) => e instanceof AppError && e.code === 'discord_http_401' && e.status === 401
    );
    const row = await durable.get('rate:' + globalKey);
    assert.equal(row?.due, clock + 60000);
    assert.notEqual(row?.due, 8640000000000000);

    // Blocked during cooldown
    await assert.rejects(rest.request('/guilds/' + G), Deferred);
    assert.equal(calls, 1);

    // Immediate recovery via throttle.clear()
    await throttle.clear(globalKey);
    status = 200;
    body = JSON.stringify({ id: G });
    assert.deepEqual(await rest.request('/guilds/' + G), { id: G });
    assert.equal(calls, 2);

    // Also recovers automatically after 60s without clear()
    status = 401;
    body = '{"message":"401: Unauthorized"}';
    await assert.rejects(rest.request('/guilds/' + G), (e: unknown) => e instanceof AppError && e.code === 'discord_http_401');
    clock += 60001;
    status = 200;
    body = JSON.stringify({ id: G });
    assert.deepEqual(await rest.request('/guilds/' + G), { id: G });

    // OAuth 401 does not lock the bot token
    const oauthRest = new DiscordRest('bot-oauth-token', G, 'secret', (async () => new Response('unauthorized', { status: 401 })) as typeof fetch);
    oauthRest.throttle = throttle;
    await assert.rejects(oauthRest.oauthIdentity('bad-user-token'), (e: unknown) => e instanceof AppError && e.code === 'discord_http_401');
    assert.equal(await durable.get('rate:discord:' + scopeHash('bot-oauth-token')), null);
});

test('#77 non-JSON Cloudflare 429 HTML bodies delay bucket and throw Deferred instead of 502 discord_response_invalid', async () => {
    let clock = 1_700_000_000_000;
    const durable = new MemoryDurable();
    let calls = 0;

    const cfRouteRest = new DiscordRest('cf-route-token', G, 'secret', (async () => {
        calls++;
        return new Response('<html><title>1015 Rate Limited</title><body>Error 1015</body></html>', {
            status: 429,
            headers: { 'content-type': 'text/html', 'retry-after': '45' }
        });
    }) as typeof fetch);
    cfRouteRest.throttle = new Throttle(durable, () => clock);

    await assert.rejects(
        cfRouteRest.request('/channels/123456/messages'),
        (e: unknown) => e instanceof Deferred && e.code === 'discord_rate_limit_deferred' && e.status === 503 && e.until === clock + 45000
    );
    // Subsequent call to same route is deferred by durable throttle without hitting HTTP
    await assert.rejects(cfRouteRest.request('/channels/123456/messages'), Deferred);
    assert.equal(calls, 1);

    // Cloudflare global 429 HTML (via x-ratelimit-scope: global) blocks unrelated routes
    let globalCalls = 0;
    const cfGlobalRest = new DiscordRest('cf-global-token', G, 'secret', (async () => {
        globalCalls++;
        return new Response('<html>Global 429</html>', {
            status: 429,
            headers: { 'content-type': 'text/html', 'retry-after': '20', 'x-ratelimit-scope': 'global' }
        });
    }) as typeof fetch);
    cfGlobalRest.throttle = new Throttle(durable, () => clock);

    await assert.rejects(
        cfGlobalRest.request('/channels/123456/messages'),
        (e: unknown) => e instanceof Deferred && e.until === clock + 20000
    );
    await assert.rejects(cfGlobalRest.request('/guilds/999999'), Deferred);
    assert.equal(globalCalls, 1);

    // 200 OK with malformed JSON still throws 502 discord_response_invalid
    const badJsonRest = new DiscordRest('bad-json-token', G, 'secret', (async () => new Response('<html>not json</html>', { status: 200 })) as typeof fetch);
    await assert.rejects(
        badJsonRest.request('/guilds/' + G),
        (e: unknown) => e instanceof AppError && e.code === 'discord_response_invalid' && e.status === 502
    );
});

test('#77 multi-replica DiscordRest pacing allows concurrent in-flight HTTPS requests without 503 storms', async () => {
    const durable = new MemoryDurable();
    let inFlight = 0;
    let maxInFlight = 0;
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>(r => { releaseFirst = r; });
    let firstEntered!: () => void;
    const waitFirstEntered = new Promise<void>(r => { firstEntered = r; });

    const makeHttp = (slow: boolean) => (async (url: string | URL) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
            if (slow) {
                firstEntered();
                await firstBlocked;
            }
            return Response.json({ url: String(url) });
        } finally {
            inFlight--;
        }
    }) as typeof fetch;

    const replicaA = new DiscordRest('shared-bot-token', G, 'secret', makeHttp(true));
    const replicaB = new DiscordRest('shared-bot-token', G, 'secret', makeHttp(false));
    replicaA.throttle = new Throttle(durable);
    replicaB.throttle = new Throttle(durable);

    // Replica A starts a slow HTTPS call (held open); Replica B issues 3 requests while A is in-flight
    const reqA = replicaA.request('/guilds/111111');
    await waitFirstEntered;
    const resB = await Promise.all([
        replicaB.request('/guilds/222222'),
        replicaB.request('/guilds/333333'),
        replicaB.request('/channels/444444/messages')
    ]);
    assert.equal(resB.length, 3);
    assert.ok(maxInFlight >= 2, `expected concurrent HTTPS calls across replicas, got maxInFlight=${maxInFlight}`);

    releaseFirst();
    const resA = await reqA;
    assert.ok(String(resA.url).endsWith('/guilds/111111'));
});

test('#77 per-bucket local queues avoid head-of-line blocking across buckets, serialize same bucket, and enforce 64-request cap', async () => {
    const durable = new MemoryDurable();
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>(r => { releaseSlow = r; });
    let slowStarted!: () => void;
    const waitSlowStarted = new Promise<void>(r => { slowStarted = r; });
    const events: string[] = [];

    const http = (async (input: string | URL) => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith('/channels/100/messages')) {
            events.push('slow-start');
            slowStarted();
            await slowGate;
            events.push('slow-end');
            return Response.json({ channel: '100' }, {
                headers: { 'x-ratelimit-bucket': 'bucket-slow', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset-after': '60' }
            });
        }
        events.push('fast:' + path);
        return Response.json({ fast: path });
    }) as typeof fetch;

    const rest = new DiscordRest('queue-test-token', G, 'secret', http);
    rest.throttle = new Throttle(durable);

    // Start slow call on channel 100 and a second call queued on the SAME route (channel 100)
    const slow1 = rest.request('/channels/100/messages');
    await waitSlowStarted;
    const slow2 = rest.request('/channels/100/messages');

    // Unrelated bucket (channel 200) completes immediately while channel 100 is still blocked!
    const fast = await rest.request('/channels/200/messages');
    assert.deepEqual(fast, { fast: '/api/v10/channels/200/messages' });
    assert.ok(!events.includes('slow-end'), 'fast bucket should finish before slow bucket ends');

    releaseSlow();
    await slow1;
    // Second request on channel 100 was serialized behind slow1 and sees remaining=0 -> Deferred without hitting HTTP!
    await assert.rejects(slow2, Deferred);
    assert.equal(events.filter(e => e === 'slow-start').length, 1);

    // Verify 64-request cap
    let releaseCap!: () => void;
    const capGate = new Promise<void>(r => { releaseCap = r; });
    const capRest = new DiscordRest('cap-token', G, 'secret', (async () => {
        await capGate;
        return Response.json({ ok: true });
    }) as typeof fetch);

    const pending: Promise<unknown>[] = [];
    for (let i = 0; i < 64; i++) pending.push(capRest.request(`/channels/${1000 + i}/messages`));
    await assert.rejects(
        capRest.request('/channels/9999/messages'),
        (e: unknown) => e instanceof AppError && e.code === 'discord_queue_full' && e.status === 503
    );
    releaseCap();
    await Promise.all(pending);
    // Queue count returns cleanly to 0
    assert.deepEqual(await capRest.request('/channels/9999/messages'), { ok: true });
});

test('#77 private-thread membership 404 maps to 403 message_read_permission_required (while 500 stays 502)', async () => {
    let threadMemberStatus = 404;
    let memberPerms = String(P_VIEW | P_READ_HISTORY);
    const rest = makeRest({
        [`/guilds/${G}`]: () => Response.json({ id: G, name: 'Test', owner_id: OWNER, roles: [{ id: G, name: '@everyone', position: 0, permissions: memberPerms }] }),
        [`/guilds/${G}/members/${USER}`]: () => Response.json({ user: { id: USER }, roles: [] }),
        [`/channels/${THREAD_CHANNEL}`]: () => Response.json({ id: THREAD_CHANNEL, guild_id: G, type: 12, parent_id: PARENT_CHANNEL }),
        [`/channels/${PARENT_CHANNEL}`]: () => Response.json({ id: PARENT_CHANNEL, guild_id: G, type: 0 }),
        [`/channels/${THREAD_CHANNEL}/thread-members/${USER}`]: () => threadMemberStatus === 200
            ? Response.json({ user_id: USER })
            : Response.json({ message: 'Unknown Member' }, { status: threadMemberStatus })
    });

    // 404 -> 403 message_read_permission_required
    await assert.rejects(
        rest.assertCanReadMessage(G, USER, THREAD_CHANNEL),
        (e: unknown) => e instanceof AppError && e.code === 'message_read_permission_required' && e.status === 403
    );

    // 500 -> stays 502 discord_http_500 (not misclassified as 403)
    threadMemberStatus = 500;
    await assert.rejects(
        rest.assertCanReadMessage(G, USER, THREAD_CHANNEL),
        (e: unknown) => e instanceof AppError && e.code === 'discord_http_500' && e.status === 502
    );

    // MANAGE_THREADS bypasses membership check even if endpoint would 500
    memberPerms = String(P_VIEW | P_READ_HISTORY | P_MANAGE_THREADS);
    await rest.assertCanReadMessage(G, USER, THREAD_CHANNEL);
});

test('#77 preflight and assertCanNotify resolve thread parent guild_id and enforce SEND_IN_THREADS (1n << 38n)', async () => {
    for (const threadType of [10, 11, 12] as const) {
        let parentGuildId = G;
        let parentId: string | null = PARENT_CHANNEL;
        let botPerms = P_VIEW | P_SEND; // has SEND, lacks SEND_IN_THREADS!

        const rest = makeRest({
            [`/guilds/${G}`]: () => Response.json({
                id: G, name: 'Test', owner_id: OWNER,
                roles: [
                    { id: G, name: '@everyone', position: 0, permissions: '0' },
                    { id: ROLE, name: 'Bot', position: 5, permissions: String(botPerms) }
                ]
            } satisfies DiscordGuild),
            [`/guilds/${G}/members/${BOT}`]: () => Response.json({ user: { id: BOT }, roles: [ROLE] } satisfies DiscordMember),
            [`/guilds/${G}/members/${USER}`]: () => Response.json({ user: { id: USER }, roles: [] } satisfies DiscordMember),
            [`/channels/${THREAD_CHANNEL}`]: () => Response.json({ id: THREAD_CHANNEL, guild_id: G, type: threadType, parent_id: parentId } satisfies DiscordChannel),
            [`/channels/${PARENT_CHANNEL}`]: () => Response.json({ id: PARENT_CHANNEL, guild_id: parentGuildId, type: 0 } satisfies DiscordChannel)
        });

        const threadMsg = { ...message(), channelId: THREAD_CHANNEL };

        // SEND alone is NOT enough for threads
        await assert.rejects(
            rest.preflight(threadMsg, 'warn', settingsWith()),
            (e: unknown) => e instanceof AppError && e.code === 'bot_missing_send_messages' && e.status === 403
        );
        await assert.rejects(
            rest.assertCanNotify(G, THREAD_CHANNEL),
            (e: unknown) => e instanceof AppError && e.code === 'bot_missing_send_messages' && e.status === 403
        );

        // SEND_IN_THREADS (without SEND) IS sufficient for threads
        botPerms = P_VIEW | P_SEND_IN_THREADS;
        await rest.preflight(threadMsg, 'warn', settingsWith());
        await rest.assertCanNotify(G, THREAD_CHANNEL);

        // Cross-guild parent_id is rejected
        parentGuildId = G2;
        await assert.rejects(
            rest.preflight(threadMsg, 'warn', settingsWith()),
            (e: unknown) => e instanceof AppError && e.code === 'channel_guild_mismatch' && e.status === 403
        );
        await assert.rejects(
            rest.assertCanNotify(G, THREAD_CHANNEL),
            (e: unknown) => e instanceof AppError && e.code === 'channel_guild_mismatch' && e.status === 403
        );

        // Missing parent_id on thread is rejected
        parentGuildId = G;
        parentId = null;
        await assert.rejects(
            rest.preflight(threadMsg, 'warn', settingsWith()),
            (e: unknown) => e instanceof AppError && e.code === 'message_channel_invalid' && e.status === 403
        );
        await assert.rejects(
            rest.assertCanNotify(G, THREAD_CHANNEL),
            (e: unknown) => e instanceof AppError && e.code === 'message_channel_invalid' && e.status === 403
        );
    }

    // Non-thread text/announcement channels still require SEND (not SEND_IN_THREADS)
    for (const channelType of [0, 5] as const) {
        let botPerms = P_VIEW | P_SEND_IN_THREADS;
        const rest = makeRest({
            [`/guilds/${G}`]: () => Response.json({
                id: G, name: 'Test', owner_id: OWNER,
                roles: [
                    { id: G, name: '@everyone', position: 0, permissions: '0' },
                    { id: ROLE, name: 'Bot', position: 5, permissions: String(botPerms) }
                ]
            }),
            [`/guilds/${G}/members/${BOT}`]: () => Response.json({ user: { id: BOT }, roles: [ROLE] }),
            [`/guilds/${G}/members/${USER}`]: () => Response.json({ user: { id: USER }, roles: [] }),
            [`/channels/${CHANNEL}`]: () => Response.json({ id: CHANNEL, guild_id: G, type: channelType })
        });
        await assert.rejects(rest.preflight(message(), 'warn', settingsWith()), (e: unknown) => e instanceof AppError && e.code === 'bot_missing_send_messages');
        await assert.rejects(rest.assertCanNotify(G, CHANNEL), (e: unknown) => e instanceof AppError && e.code === 'bot_missing_send_messages');

        botPerms = P_VIEW | P_SEND;
        await rest.preflight(message(), 'warn', settingsWith());
        await rest.assertCanNotify(G, CHANNEL);
    }
});

test('#77 role hierarchy tie-breaker uses lower numeric snowflake ID and @everyone exemption works', async () => {
    // 18-digit vs 19-digit snowflakes: numeric BigInt(early) < BigInt(late), even though string '999...' > '100...'!
    const earlyRole = '999999999999999999';
    const lateRole = '1000000000000000000';
    let botRoles = [earlyRole];
    let targetRoles = [lateRole];

    const rest = makeRest({
        [`/guilds/${G}`]: () => Response.json({
            id: G, name: 'Test', owner_id: OWNER,
            roles: [
                { id: G, name: '@everyone', position: 0, permissions: String(P_VIEW) },
                { id: earlyRole, name: 'Earlier', position: 5, permissions: String(P_MODERATE | P_KICK | P_BAN) },
                { id: lateRole, name: 'Later', position: 5, permissions: String(P_MODERATE | P_KICK | P_BAN) }
            ]
        }),
        [`/guilds/${G}/members/${BOT}`]: () => Response.json({ user: { id: BOT }, roles: botRoles }),
        [`/guilds/${G}/members/${USER}`]: () => Response.json({ user: { id: USER }, roles: targetRoles }),
        [`/channels/${CHANNEL}`]: () => Response.json({ id: CHANNEL, guild_id: G, type: 0 })
    });

    // Tied position: bot has lower snowflake ID -> bot outranks target
    await rest.preflight(message(), 'timeout', settingsWith());

    // Tied position: bot has higher snowflake ID -> target outranks bot
    botRoles = [lateRole];
    targetRoles = [earlyRole];
    await assert.rejects(
        rest.preflight(message(), 'timeout', settingsWith()),
        (e: unknown) => e instanceof AppError && e.code === 'role_hierarchy_protected' && e.status === 403
    );

    // Identical role -> equal rank, not strictly higher -> rejected
    botRoles = [earlyRole];
    targetRoles = [earlyRole];
    await assert.rejects(
        rest.preflight(message(), 'kick', settingsWith()),
        (e: unknown) => e instanceof AppError && e.code === 'role_hierarchy_protected' && e.status === 403
    );

    // Bot with both [lateRole, earlyRole] picks earlyRole as highest and outranks target with [lateRole]
    botRoles = [lateRole, earlyRole];
    targetRoles = [lateRole];
    await rest.preflight(message(), 'ban', settingsWith());

    // Bot with assigned role outranks target with only @everyone; bot with only @everyone cannot outrank @everyone
    botRoles = [lateRole];
    targetRoles = [];
    await rest.preflight(message(), 'timeout', settingsWith());

    const everyoneAdminRest = makeRest({
        [`/guilds/${G}`]: () => Response.json({
            id: G, name: 'Test', owner_id: OWNER,
            roles: [{ id: G, name: '@everyone', position: 0, permissions: String(P_VIEW | P_MODERATE) }]
        }),
        [`/guilds/${G}/members/${BOT}`]: () => Response.json({ user: { id: BOT }, roles: [] }),
        [`/guilds/${G}/members/${USER}`]: () => Response.json({ user: { id: USER }, roles: [] }),
        [`/channels/${CHANNEL}`]: () => Response.json({ id: CHANNEL, guild_id: G, type: 0 })
    });
    await assert.rejects(
        everyoneAdminRest.preflight(message(), 'timeout', settingsWith()),
        (e: unknown) => e instanceof AppError && e.code === 'role_hierarchy_protected' && e.status === 403
    );

    // @everyone exemption (guild ID in exemptRoles) applies even when target.roles is empty!
    await assert.rejects(
        rest.preflight(message(), 'timeout', settingsWith({ exemptRoles: [G] })),
        (e: unknown) => e instanceof AppError && e.code === 'exempt_role' && e.status === 403
    );
});

test('#77 preflight allows ban on departed member (404) with owner/perm/@everyone guards and rejects kick/timeout/warn with member_left_guild', async () => {
    let botPerms = P_VIEW | P_BAN | P_KICK | P_MODERATE | P_SEND | P_MANAGE_MESSAGES;
    let memberStatus = 404;

    const rest = makeRest({
        [`/guilds/${G}`]: () => Response.json({
            id: G, name: 'Test', owner_id: OWNER,
            roles: [
                { id: G, name: '@everyone', position: 0, permissions: '0' },
                { id: ROLE, name: 'Bot', position: 5, permissions: String(botPerms) }
            ]
        }),
        [`/guilds/${G}/members/${BOT}`]: () => Response.json({ user: { id: BOT }, roles: [ROLE] }),
        [`/guilds/${G}/members/${USER}`]: () => Response.json({ message: 'Unknown Member' }, { status: memberStatus }),
        [`/guilds/${G}/members/${OWNER}`]: () => Response.json({ message: 'Unknown Member' }, { status: 404 }),
        [`/channels/${CHANNEL}`]: () => Response.json({ id: CHANNEL, guild_id: G, type: 0 })
    });

    // Departed member: delete and ban succeed
    await rest.preflight(message(), 'delete', settingsWith());
    await rest.preflight(message(), 'ban', settingsWith());

    // Departed member: kick, timeout, warn cleanly report member_left_guild (403)
    for (const action of ['kick', 'timeout', 'warn'] as const) {
        await assert.rejects(
            rest.preflight(message(), action, settingsWith()),
            (e: unknown) => e instanceof AppError && e.code === 'member_left_guild' && e.status === 403
        );
    }

    // Departed member ban still enforces owner protection, @everyone exemption, and BAN permission
    await assert.rejects(
        rest.preflight({ ...message(), userId: OWNER }, 'ban', settingsWith()),
        (e: unknown) => e instanceof AppError && e.code === 'protected_member' && e.status === 403
    );
    await assert.rejects(
        rest.preflight(message(), 'ban', settingsWith({ exemptRoles: [G] })),
        (e: unknown) => e instanceof AppError && e.code === 'exempt_role' && e.status === 403
    );
    botPerms = P_VIEW | P_KICK; // no BAN, no ADMIN
    await assert.rejects(
        rest.preflight(message(), 'ban', settingsWith()),
        (e: unknown) => e instanceof AppError && e.code === 'bot_missing_moderation_permission' && e.status === 403
    );

    // Transient 500 on member lookup is not masked as member_left_guild
    botPerms = P_VIEW | P_ADMIN;
    memberStatus = 500;
    await assert.rejects(
        rest.preflight(message(), 'ban', settingsWith()),
        (e: unknown) => e instanceof AppError && e.code === 'discord_http_500' && e.status === 502
    );
});

test('#77 X-Audit-Log-Reason encodes and truncates cleanly to <=512 chars without splitting %XX or surrogate pairs', async () => {
    // Boundary tests around spaces (%20 = 3 chars)
    assert.equal(encodeAuditLogReason('a'.repeat(509) + ' '), 'a'.repeat(509) + '%20');
    assert.equal(encodeAuditLogReason('a'.repeat(510) + ' '), 'a'.repeat(510));
    assert.equal(encodeAuditLogReason('a'.repeat(511) + ' '), 'a'.repeat(511));
    assert.equal(encodeAuditLogReason('a'.repeat(600)).length, 512);

    // 4-byte emoji surrogate pair (%F0%9F%9A%A8 = 12 chars): 42 * 12 = 504 <= 512
    const emojiReason = '🚨'.repeat(80);
    const encodedEmoji = encodeAuditLogReason(emojiReason);
    assert.equal(encodedEmoji.length, 504);
    assert.equal(decodeURIComponent(encodedEmoji), '🚨'.repeat(42));
    assert.ok(!/%[0-9A-Fa-f]?$/.test(encodedEmoji));

    // Mixed ASCII + emoji right at 512 boundary (500 + 12 = 512 fits; 501 + 12 = 513 drops emoji cleanly)
    assert.equal(encodeAuditLogReason('a'.repeat(500) + '🚨').length, 512);
    assert.equal(encodeAuditLogReason('a'.repeat(501) + '🚨'), 'a'.repeat(501));

    // Multi-byte UTF-8 (3-byte CJK = 9 encoded chars) never truncates mid-UTF-8 sequence
    const cjkEncoded = encodeAuditLogReason('违规内容'.repeat(30));
    assert.ok(cjkEncoded.length <= 512);
    assert.equal(cjkEncoded.length % 9, 0);
    assert.equal(decodeURIComponent(cjkEncoded), '违规内容'.repeat(30).slice(0, cjkEncoded.length / 9));

    // Unpaired lone surrogates do not throw URIError
    const loneEncoded = encodeAuditLogReason('prefix\uD83Dsuffix');
    assert.equal(decodeURIComponent(loneEncoded), 'prefixsuffix');

    // End-to-end wire header check via DiscordRest.perform()
    let sentHeader: string | undefined;
    const rest = new DiscordRest('audit-token', G, 'secret', (async (_url, init) => {
        sentHeader = (init?.headers as Record<string, string>)['X-Audit-Log-Reason'];
        return new Response(null, { status: 204 });
    }) as typeof fetch);

    await rest.perform(message(), 'delete', 0, 'Moderation 🚨 '.repeat(60));
    assert.ok(sentHeader && sentHeader.length > 0 && sentHeader.length <= 512);
    assert.doesNotThrow(() => decodeURIComponent(sentHeader!));
    assert.ok(!/%[0-9A-Fa-f]?$/.test(sentHeader!));
});

test('#77 DiscordRest.exchange keeps Wave 2 PKCE code_verifier support intact', async () => {
    const calls: { url: string; body: string }[] = [];
    const rest = new DiscordRest('bot', G, 'secret', (async (url, init) => {
        calls.push({ url: String(url), body: String(init?.body ?? '') });
        if (String(url).includes('/oauth2/token')) return Response.json({ access_token: 'tok' });
        return Response.json({ id: USER });
    }) as typeof fetch);

    const verifier = 'A'.repeat(64);
    const out = await rest.exchange('oauth-code', 'https://example.test/cb', verifier);
    assert.deepEqual(out, { accessToken: 'tok', userId: USER });
    assert.equal(new URLSearchParams(calls[0]!.body).get('code_verifier'), verifier);
    await assert.rejects(rest.exchange('oauth-code', undefined, 'too-short'), (e: unknown) => e instanceof AppError && e.code === 'invalid_oauth_code_verifier');
});
