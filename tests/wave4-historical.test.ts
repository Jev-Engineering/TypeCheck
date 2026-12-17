import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Historical, deterministicUuidV4, snowflakeAt } from '../server/historical.js';
import { DiscordRest } from '../server/discord.js';
import { createHttp } from '../server/http.js';
import { NORMALIZATION_HASH_VERSION } from '../server/images.js';
import { AppError, baseRecord, uuid, type Evaluation, type ImageMessage, type ModerationEvent, type Rule } from '../shared/domain.js';
import { CONTENT_PRESETS } from '../shared/content.js';
import { TEXT_STARTERS } from '../shared/text-starters.js';
import { fixture, rule, message, G, ADMIN, BOT, CHANNEL, USER } from './helpers.js';

const ORIGIN = 'http://localhost:3000';
const baseInput = { channels: 'all', exclusions: [], budgets: { messages: 10000, images: 10000, requests: 100 } };

async function setup(t: TestContext, exact = true) {
    const f = await fixture(t);
    f.discord.members.set(BOT, { guildId: G, userId: BOT, owner: false, administrator: false, roles: [] });
    await f.store.put('rules', rule(f.ref, { action: 'review' }), 0);
    if (exact) {
        f.ref.hashVersion = NORMALIZATION_HASH_VERSION;
        f.ref.revision++;
        await f.store.put('images', f.ref, 1);
    }
    const historyCalls: { before: string; limit?: number }[] = [];
    const discord = Object.assign(f.discord, {
        history: async (_g: string, _c: string, before: string, limit = 100) => {
            historyCalls.push({ before, limit });
            const n = Math.max(1, Math.min(100, Math.floor(limit)));
            return [...f.discord.messages.values()]
                .filter(m => BigInt(m.messageId) < BigInt(before))
                .sort((a, b) => (BigInt(a.messageId) > BigInt(b.messageId) ? -1 : 1))
                .slice(0, n);
        },
    });
    const history = new Historical(f.services, async () => f.image);
    return { ...f, discord, history, historyCalls };
}

async function tick(f: { store: Awaited<ReturnType<typeof setup>>['store']; services: Awaited<ReturnType<typeof setup>>['services']; image: Awaited<ReturnType<typeof setup>>['image'] }) {
    for (const row of f.store.durable.rows.values()) {
        if (row.kind === 'scan' && ['running', 'throttled'].includes(row.data.status)) {
            row.due = 0;
            row.data.nextAttempt = 0;
        }
    }
    return new Historical(f.services, async () => f.image).step();
}

async function drain(f: { store: Awaited<ReturnType<typeof setup>>['store']; services: Awaited<ReturnType<typeof setup>>['services']; image: Awaited<ReturnType<typeof setup>>['image'] }, max = 500) {
    let steps = 0;
    for (let i = 0; i < max; i++) {
        if (!await tick(f)) break;
        steps++;
    }
    return steps;
}

test('deterministicUuidV4 always produces valid RFC 4122 UUIDv4 and historical review events succeed via POST /api/g/:guild/events/:id/review', async t => {
    const seen = new Set<string>();
    for (let i = 0; i < 500; i++) {
        const id = deterministicUuidV4(`result:seed-${i}`);
        assert.equal(uuid(id), true, `expected valid UUIDv4 for seed ${i}: ${id}`);
        assert.equal(id[14], '4', `version nibble must be 4: ${id}`);
        assert.match(id[19]!, /^[89ab]$/, `variant nibble must be RFC 4122 [89ab]: ${id}`);
        assert.equal(id, deterministicUuidV4(`result:seed-${i}`), 'must be deterministic');
        seen.add(id);
    }
    assert.equal(seen.size, 500);

    // End-to-end: generate 20 historical scan review events and resolve EVERY one through the real HTTP endpoint.
    const f = await setup(t, true);
    for (let i = 1; i <= 20; i++) {
        const m = message(i);
        f.discord.messages.set(m.messageId, m);
    }
    const scan = await f.history.start(G, ADMIN, baseInput);
    await drain(f);
    const done = await f.history.get(G, scan.id);
    assert.equal(done.status, 'completed_with_gaps');
    assert.equal(done.counters.images, 20);

    const evaluations = await f.store.all<Evaluation>('evaluations', G);
    const events = await f.store.all<ModerationEvent>('events', G);
    assert.equal(evaluations.length, 20);
    assert.equal(events.length, 20);
    for (const ev of evaluations) assert.equal(uuid(ev.id), true, `evaluation ID must be UUIDv4: ${ev.id}`);
    for (const ev of events) {
        assert.equal(uuid(ev.id), true, `event ID must be UUIDv4: ${ev.id}`);
        assert.equal(ev.reviewStatus, 'open');
    }

    const config = { port: 3000, production: false, publicOrigin: ORIGIN, clientId: G, clientSecret: 'fake-secret', botToken: 'fake-token', databaseUrl: 'not-used', masterKey: 'not-used', objectDir: 'not-used', model: 'jev-1.14.0', apiOnly: true };
    const server = createHttp(f.services, config, process.cwd());
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    t.after(() => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }));

    const req = async (path: string, method = 'GET', body?: unknown, token?: string) => {
        const res = await fetch(base + path, {
            method,
            headers: {
                Origin: ORIGIN,
                ...(token ? { Authorization: `Bearer ${token}` } : {}),
                ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: res.status, data: await res.json() as any };
    };
    const start = await req('/api/auth/start', 'POST', {});
    const login = await req('/api/auth/exchange', 'POST', { code: 'admin-code', nonce: start.data.nonce, guildId: G });
    assert.equal(login.status, 200);
    const token = login.data.sessionToken as string;

    for (let i = 0; i < events.length; i++) {
        const ev = events[i]!;
        const status = i % 2 === 0 ? 'confirmed' : 'dismissed';
        const reviewed = await req(`/api/g/${G}/events/${ev.id}/review`, 'POST', { status, revision: ev.revision }, token);
        assert.equal(reviewed.status, 200, `event ${ev.id} review should return 200, got ${reviewed.status}`);
        assert.equal(reviewed.data.reviewStatus, status);
    }
});

test('departed message author is evaluated without pausing scan, honors @everyone exemption, and actor leaving still pauses', async t => {
    const f = await setup(t, true);
    const departedUser2 = '100000000000000099';
    f.discord.members.delete(USER);
    const m1 = message(1);
    const m2 = { ...message(2), userId: departedUser2 };
    f.discord.messages.set(m1.messageId, m1);
    f.discord.messages.set(m2.messageId, m2);

    const scan = await f.history.start(G, ADMIN, baseInput);
    await drain(f);
    const done = await f.history.get(G, scan.id);
    assert.equal(done.status, 'completed_with_gaps');
    assert.equal(done.counters.images, 2);
    assert.equal(done.counters.failed, 0);
    assert.equal((await f.store.all('events', G)).length, 2);

    // @everyone (guildId) in exemptRoles must still exempt departed message authors without pausing scan.
    const f2 = await setup(t, true);
    f2.discord.members.delete(USER);
    const s = await f2.store.getSettings(G);
    await f2.store.putSettings(G, { ...s.value, exemptRoles: [G] }, s.revision);
    f2.discord.messages.set(m1.messageId, m1);
    const scan2 = await f2.history.start(G, ADMIN, baseInput);
    await drain(f2);
    const done2 = await f2.history.get(G, scan2.id);
    assert.equal(done2.status, 'completed_with_gaps');
    assert.equal(done2.counters.skipped, 1);
    assert.equal(done2.failures[0]!.reason, 'protected_or_exempt_member');
    assert.equal((await f2.store.all('events', G)).length, 0);

    // Non-not_a_guild_member errors from author memberInfo (e.g. discord_http_503) must NOT be swallowed as departed.
    const f3 = await setup(t, true);
    f3.discord.messages.set(m1.messageId, m1);
    const origMemberInfo = f3.discord.memberInfo.bind(f3.discord);
    let userLookupAttempts = 0;
    f3.discord.memberInfo = async (guild: string, user: string) => {
        if (user === USER && userLookupAttempts++ === 0) throw new AppError('discord_http_503', 502);
        return origMemberInfo(guild, user);
    };
    const scan3 = await f3.history.start(G, ADMIN, baseInput);
    await tick(f3); // fetch page
    await tick(f3); // hits 503 on memberInfo -> throttled
    assert.equal((await f3.history.get(G, scan3.id)).status, 'throttled');
    await drain(f3);
    assert.equal((await f3.history.get(G, scan3.id)).status, 'completed_with_gaps');
    assert.equal(userLookupAttempts, 2);
    assert.equal((await f3.store.all('events', G)).length, 1);

    // Scan actor losing guild membership MUST still pause the scan.
    const f4 = await setup(t, false);
    f4.discord.messages.set(m1.messageId, m1);
    const scan4 = await f4.history.start(G, ADMIN, baseInput);
    await tick(f4); // fetch page
    f4.discord.members.delete(ADMIN);
    await tick(f4);
    const paused = await f4.history.get(G, scan4.id);
    assert.equal(paused.status, 'paused');
    assert.equal(paused.reason, 'not_a_guild_member');
    assert.equal(f4.control.calls, 0);
});

test('DiscordRest.history clamps limit to 1..100, defaults to 100, and rejects oversized responses', async () => {
    const requestedUrls: string[] = [];
    let responseCount = 1;
    const rawMsg = (i: number) => ({
        id: String(100000000000000500n - BigInt(i)),
        author: { id: USER, bot: false },
        attachments: [],
    });
    const http = (async (url: unknown) => {
        requestedUrls.push(String(url));
        return Response.json(Array.from({ length: responseCount }, (_, i) => rawMsg(i)));
    }) as typeof fetch;

    const rest = new DiscordRest('test-token', 'client-id', 'client-secret', http);
    const before = '100000000000000999';

    responseCount = 100;
    const defaultPage = await rest.history(G, CHANNEL, before);
    assert.equal(defaultPage.length, 100);
    assert.ok(requestedUrls.at(-1)!.endsWith(`/channels/${CHANNEL}/messages?limit=100&before=${before}`));

    responseCount = 25;
    const customPage = await rest.history(G, CHANNEL, before, 25);
    assert.equal(customPage.length, 25);
    assert.ok(requestedUrls.at(-1)!.endsWith(`/channels/${CHANNEL}/messages?limit=25&before=${before}`));

    responseCount = 1;
    await rest.history(G, CHANNEL, before, 0);
    assert.ok(requestedUrls.at(-1)!.endsWith(`?limit=1&before=${before}`));
    await rest.history(G, CHANNEL, before, -10);
    assert.ok(requestedUrls.at(-1)!.endsWith(`?limit=1&before=${before}`));
    await rest.history(G, CHANNEL, before, 500);
    assert.ok(requestedUrls.at(-1)!.endsWith(`?limit=100&before=${before}`));
    await rest.history(G, CHANNEL, before, Number.NaN);
    assert.ok(requestedUrls.at(-1)!.endsWith(`?limit=100&before=${before}`));
    await rest.history(G, CHANNEL, before, 12.9);
    assert.ok(requestedUrls.at(-1)!.endsWith(`?limit=12&before=${before}`));

    // Oversized page (> clamped limit) must fail with invalid_history_page (502).
    responseCount = 11;
    await assert.rejects(
        rest.history(G, CHANNEL, before, 10),
        (e: unknown) => e instanceof AppError && e.code === 'invalid_history_page' && e.status === 502,
    );
});

test('Historical.step batches up to 100 messages, fast-skips 0-attachment messages, collapses permission chains, and keeps durable_work ID-only', async t => {
    // 1) 100 zero-attachment messages in a channel should take ONLY 2 history calls (1 page + 1 empty) and 2 permission chains (not 200!).
    const f = await setup(t, true);
    let readPermCalls = 0;
    let adminMemberCalls = 0;
    const origRead = f.discord.assertCanReadMessage.bind(f.discord);
    const origMember = f.discord.memberInfo.bind(f.discord);
    f.discord.assertCanReadMessage = async (g, u, c) => {
        readPermCalls++;
        return origRead(g, u, c);
    };
    f.discord.memberInfo = async (g, u) => {
        if (u === ADMIN) adminMemberCalls++;
        return origMember(g, u);
    };

    for (let i = 1; i <= 100; i++) {
        const m: ImageMessage = {
            ...message(i),
            content: 'secret-raw-posting-text-never-stored-' + i,
            attachments: [],
        };
        f.discord.messages.set(m.messageId, m);
    }

    const scan = await f.history.start(G, ADMIN, baseInput);
    readPermCalls = 0;
    adminMemberCalls = 0;
    const steps = await drain(f);
    const done = await f.history.get(G, scan.id);
    assert.equal(done.status, 'completed_with_gaps');
    assert.equal(done.counters.messages, 100);
    assert.equal(done.counters.images, 0);
    assert.equal(f.historyCalls.length, 2, '100 0-attachment messages should only make 2 history calls (1 full page + 1 empty page)');
    assert.equal(f.historyCalls[0]!.limit, 100);
    assert.equal(steps, 3, '1 page fetch + 1 empty page + 1 scan completion turn');
    assert.equal(readPermCalls, 4, 'only 2 turns * 2 read checks (actor + bot), not 17 REST calls per message');

    // 2) Single image message evaluation turn runs only 2 permission chains (turn start + pre-persist), not 4-5.
    const f2 = await setup(t, false);
    const imgMsg: ImageMessage = {
        ...message(1),
        content: 'never-persist-this-caption',
    };
    f2.discord.messages.set(imgMsg.messageId, imgMsg);
    const scan2 = await f2.history.start(G, ADMIN, baseInput);
    await tick(f2); // fetch page -> sets pending

    // Verify durable row never persists signed CDN URLs or raw posting text.
    const rawDurable = JSON.stringify(f2.store.durable.rows.get('scan:' + scan2.id));
    assert.ok(!rawDurable.includes('cdn.discordapp.com'), 'durable_work must never store signed attachment URLs');
    assert.ok(!rawDurable.includes('never-persist-this-caption'), 'durable_work must never store raw message text');

    let evalReadChecks = 0;
    let evalActorChecks = 0;
    const origRead2 = f2.discord.assertCanReadMessage.bind(f2.discord);
    const origMember2 = f2.discord.memberInfo.bind(f2.discord);
    f2.discord.assertCanReadMessage = async (g, u, c) => {
        evalReadChecks++;
        return origRead2(g, u, c);
    };
    f2.discord.memberInfo = async (g, u) => {
        if (u === ADMIN) evalActorChecks++;
        return origMember2(g, u);
    };

    await tick(f2); // evaluate the single attachment via Jev
    assert.equal(f2.control.calls, 1);
    // 2 permission chains: 1 at turn start (current) + 1 pre-persist (admin + 2x assertCanReadMessage)
    // Note: FakeDiscord.assertCanReadMessage calls this.memberInfo internally, so count assertCanReadMessage pairs directly.
    assert.equal(evalReadChecks, 4, 'expected 2 permission chains (actor+bot at turn start, actor+bot pre-persist)');
    assert.equal(evalActorChecks, 4, 'expected 2 admin() + 2 actor read-checks in FakeDiscord');

    // 3) Mixed page: 80 zero-attachment + 20 image messages interleaved in one page of 100, plus pause/resume mid-queue & from boundary.
    const f3 = await setup(t, true);
    const fromTime = Date.parse('2021-01-01T00:00:00.000Z');
    const toTime = Date.parse('2021-01-02T00:00:00.000Z');
    // Put 1 message older than `from` to verify tail.complete boundary!
    const tooOld = { ...message(1), messageId: snowflakeAt(fromTime - 1000) };
    f3.discord.messages.set(tooOld.messageId, tooOld);
    for (let i = 0; i < 60; i++) {
        const ts = fromTime + (i + 1) * 1000;
        const isImg = i % 12 === 5; // 5 image messages interleaved among 55 text-only messages
        const m: ImageMessage = {
            ...message(100 + i),
            messageId: snowflakeAt(ts),
            content: 'raw-text-' + i,
            attachments: isImg ? message(100 + i).attachments : [],
        };
        f3.discord.messages.set(m.messageId, m);
    }
    const scan3 = await f3.history.start(G, ADMIN, {
        ...baseInput,
        from: new Date(fromTime).toISOString(),
        to: new Date(toTime).toISOString(),
    });
    await tick(f3); // fetch single page of 61 (60 in range + 1 past from)
    assert.equal(f3.historyCalls.length, 1);
    const durableMid = JSON.stringify(f3.store.durable.rows.get('scan:' + scan3.id));
    assert.ok(!durableMid.includes('cdn.discordapp.com'));
    assert.ok(!durableMid.includes('raw-text-'));
    // Public view must not leak internal queue/tail fields.
    const pubMid = await f3.history.get(G, scan3.id) as any;
    assert.equal(pubMid.queue, undefined);
    assert.equal(pubMid.tail, undefined);

    // Pause and resume mid-queue to ensure cursor and counts survive cleanly.
    await tick(f3); // evaluate 1st image
    await f3.history.control(G, ADMIN, scan3.id, 'pause');
    assert.equal(await tick(f3), false);
    await f3.history.control(G, ADMIN, scan3.id, 'resume');
    await drain(f3);

    const done3 = await f3.history.get(G, scan3.id);
    assert.equal(done3.status, 'completed_with_gaps');
    assert.equal(done3.counters.messages, 60);
    assert.equal(done3.counters.images, 5);
    assert.equal((await f3.store.all('events', G)).length, 5);
    assert.equal(f3.historyCalls.length, 1, 'entire 60-message channel + from boundary should finish in a single history() call');
});

test('batched history honors budgets.messages and MAX_QUEUED_ATTACHMENTS without gaps or duplicates', async t => {
    // 1) budgets.messages = 3 stops cleanly even when mock ignores limit and returns 10 messages.
    const f = await setup(t, true);
    const tenMsgs: ImageMessage[] = [];
    for (let i = 10; i >= 1; i--) {
        const m: ImageMessage = { ...message(i), attachments: i === 8 ? message(i).attachments : [] };
        f.discord.messages.set(m.messageId, m);
        tenMsgs.push(m);
    }
    Object.assign(f.discord, {
        history: async (_g: string, _c: string, before: string) => tenMsgs.filter(m => BigInt(m.messageId) < BigInt(before)),
    });
    const scan = await f.history.start(G, ADMIN, { ...baseInput, budgets: { messages: 3, images: 100, requests: 100 } });
    await drain(f);
    const paused = await f.history.get(G, scan.id);
    assert.equal(paused.status, 'budget_paused');
    assert.equal(paused.counters.messages, 3);
    assert.equal(paused.counters.images, 1);

    // 2) Many attachments per message (5 messages * 80 attachments = 400 > 250 cap) processes all with zero drops/dups.
    const f2 = await setup(t, true);
    for (let i = 1; i <= 5; i++) {
        const atts = Array.from({ length: 80 }, (_, k) => ({
            id: String(100000000000001000n + BigInt(i * 100 + k)),
            url: `https://cdn.discordapp.com/attachments/${CHANNEL}/${i}_${k}/fixture.png`,
            size: 68,
            contentType: 'image/png',
            filename: 'fixture.png',
        }));
        const m: ImageMessage = { ...message(i), attachments: atts };
        f2.discord.messages.set(m.messageId, m);
    }
    const scan2 = await f2.history.start(G, ADMIN, baseInput);
    await tick(f2);
    const durableBytes = JSON.stringify(f2.store.durable.rows.get('scan:' + scan2.id)).length;
    assert.ok(durableBytes < 12000, `durable_work row should stay bounded under MAX_QUEUED_ATTACHMENTS, got ${durableBytes} bytes`);
    await drain(f2, 1000);
    const done2 = await f2.history.get(G, scan2.id);
    assert.equal(done2.status, 'completed_with_gaps');
    assert.equal(done2.counters.messages, 5);
    assert.equal(done2.counters.images, 400);
});

test('discord_http_5xx retries transiently without failing channel, while 3 consecutive 5xx or 403 fail channel', async t => {
    // 1) Transient 502 then 503 on discord.history recovers on 3rd attempt cleanly.
    const f = await setup(t, true);
    const m = message(1);
    f.discord.messages.set(m.messageId, m);
    const origHistory = f.discord.history!;
    let attempts = 0;
    f.discord.history = async (g, c, before, limit) => {
        attempts++;
        if (attempts === 1) throw new AppError('discord_http_502', 502);
        if (attempts === 2) throw new AppError('discord_http_503', 502);
        return origHistory(g, c, before, limit);
    };
    const scan = await f.history.start(G, ADMIN, baseInput);
    await tick(f);
    assert.equal((await f.history.get(G, scan.id)).status, 'throttled');
    assert.equal((await f.history.get(G, scan.id)).channels[0]!.status, 'pending');
    await tick(f);
    assert.equal((await f.history.get(G, scan.id)).status, 'throttled');
    assert.equal((await f.history.get(G, scan.id)).channels[0]!.status, 'pending');
    await drain(f);
    const done = await f.history.get(G, scan.id);
    assert.equal(done.status, 'completed_with_gaps');
    assert.equal(done.channels[0]!.status, 'complete');
    assert.equal(done.counters.failed, 0);
    assert.equal(done.counters.images, 1);

    // 2) Transient 504 on currentMessage during attachment evaluation recovers cleanly.
    const f2 = await setup(t, true);
    f2.discord.messages.set(m.messageId, m);
    const origCurrent = f2.discord.currentMessage.bind(f2.discord);
    let cmAttempts = 0;
    f2.discord.currentMessage = async (c, id) => {
        if (cmAttempts++ === 0) throw new AppError('discord_http_504', 502);
        return origCurrent(c, id);
    };
    const scan2 = await f2.history.start(G, ADMIN, baseInput);
    await tick(f2); // fetch
    await tick(f2); // 504 -> throttled
    assert.equal((await f2.history.get(G, scan2.id)).status, 'throttled');
    await drain(f2);
    assert.equal((await f2.history.get(G, scan2.id)).status, 'completed_with_gaps');
    assert.equal((await f2.history.get(G, scan2.id)).counters.failed, 0);
    assert.equal((await f2.store.all('events', G)).length, 1);

    // 3) 3 consecutive 503s exhaust retry budget and fail the channel cleanly.
    const f3 = await setup(t, true);
    f3.discord.history = async () => { throw new AppError('discord_http_503', 502); };
    const scan3 = await f3.history.start(G, ADMIN, baseInput);
    await drain(f3, 10);
    const failed3 = await f3.history.get(G, scan3.id);
    assert.equal(failed3.status, 'failed');
    assert.equal(failed3.channels[0]!.status, 'failed');
    assert.equal(failed3.channels[0]!.reason, 'discord_http_503');

    // 4) Non-transient 403 fails the channel immediately on attempt 1 (no retry).
    const f4 = await setup(t, true);
    let calls403 = 0;
    f4.discord.history = async () => { calls403++; throw new AppError('discord_http_403', 403); };
    const scan4 = await f4.history.start(G, ADMIN, baseInput);
    await tick(f4);
    assert.equal(calls403, 1);
    assert.equal((await f4.history.get(G, scan4.id)).channels[0]!.status, 'failed');
});

test('prepare() rejects text-only or disabled-mode rules and accepts enabled image/content rules', async t => {
    const f = await fixture(t);
    f.discord.members.set(BOT, { guildId: G, userId: BOT, owner: false, administrator: false, roles: [] });
    Object.assign(f.discord, { history: async () => [] });
    const history = new Historical(f.services, async () => f.image);

    // 1) Only enabled text rule (even with textModerationEnabled: true) -> rejected with no_active_rules.
    let s = await f.store.getSettings(G);
    await f.store.putSettings(G, { ...s.value, textModerationEnabled: true }, s.revision);
    const textRule: Rule = {
        ...baseRecord(G, '11111111-1111-4111-8111-111111111101'),
        name: 'Text scam rule',
        type: 'text',
        referenceId: null,
        groupId: null,
        mode: 'exact',
        threshold: 0.9,
        action: 'review',
        timeoutSeconds: 600,
        deleteMessage: false,
        priority: 10,
        enabled: true,
        automatic: false,
        secondVerification: false,
        reason: 'Text rule only',
        approval: null,
        text: TEXT_STARTERS[0]!.definition,
    };
    await f.store.put('rules', textRule, 0);
    await assert.rejects(history.prepare(G, ADMIN, baseInput), /no_active_rules/);

    // 2) Add enabled any_image rule while anyImageEnabled is false -> still rejected.
    const anyImgRule: Rule = {
        ...rule(f.ref, { type: 'any_image', referenceId: null, action: 'review', enabled: true }),
        id: '11111111-1111-4111-8111-111111111102',
    };
    await f.store.put('rules', anyImgRule, 0);
    await assert.rejects(history.prepare(G, ADMIN, baseInput), /no_active_rules/);

    // 3) Enable anyImageEnabled -> accepted!
    s = await f.store.getSettings(G);
    await f.store.putSettings(G, { ...s.value, anyImageEnabled: true }, s.revision);
    const okAnyImg = await history.prepare(G, ADMIN, baseInput);
    assert.equal(okAnyImg.status, 'running');

    // Disable anyImageEnabled again and remove anyImgRule; test semantic-only rule.
    s = await f.store.getSettings(G);
    await f.store.putSettings(G, { ...s.value, anyImageEnabled: false, semanticEnabled: false }, s.revision);
    await f.store.remove('rules', G, anyImgRule.id, 1);

    const semRule: Rule = {
        ...rule(f.ref, { mode: 'semantic', action: 'review', enabled: true }),
        id: '11111111-1111-4111-8111-111111111103',
    };
    await f.store.put('rules', semRule, 0);
    await assert.rejects(history.prepare(G, ADMIN, baseInput), /no_active_rules/);

    s = await f.store.getSettings(G);
    await f.store.putSettings(G, { ...s.value, semanticEnabled: true }, s.revision);
    const okSem = await history.prepare(G, ADMIN, baseInput);
    assert.equal(okSem.status, 'running');

    // Disable semanticEnabled and remove semRule; test enabled content rule -> accepted!
    s = await f.store.getSettings(G);
    await f.store.putSettings(G, { ...s.value, semanticEnabled: false }, s.revision);
    await f.store.remove('rules', G, semRule.id, 1);

    const contentRule: Rule = {
        ...baseRecord(G, '11111111-1111-4111-8111-111111111104'),
        name: 'Content scam rule',
        type: 'content',
        referenceId: null,
        groupId: null,
        mode: 'exact',
        threshold: 0.9,
        action: 'review',
        timeoutSeconds: 600,
        deleteMessage: false,
        priority: 5,
        enabled: true,
        automatic: false,
        secondVerification: false,
        reason: 'Content rule',
        approval: null,
        content: CONTENT_PRESETS[0]!.definition,
    };
    await f.store.put('rules', contentRule, 0);
    const okContent = await history.prepare(G, ADMIN, baseInput);
    assert.equal(okContent.status, 'running');
});

test('historical ModerationEvent uses resolvePolicy() priority/type/ID ordering while remaining review-only', async t => {
    // 1) Higher numeric priority wins even when inserted AFTER lower priority rule.
    const f = await fixture(t);
    f.discord.members.set(BOT, { guildId: G, userId: BOT, owner: false, administrator: false, roles: [] });
    f.ref.hashVersion = NORMALIZATION_HASH_VERSION;
    f.ref.revision++;
    await f.store.put('images', f.ref, 1);
    const lowRule: Rule = {
        ...rule(f.ref, { type: 'any_match', referenceId: null, priority: 1, action: 'warn', name: 'Low priority' }),
        id: '11111111-1111-4111-8111-111111111110',
    };
    const highRule: Rule = {
        ...rule(f.ref, { type: 'individual', referenceId: f.ref.id, priority: 50, action: 'ban', secondVerification: true, name: 'High priority' }),
        id: '22222222-2222-4222-8222-222222222220',
    };
    // Insert lowRule FIRST so naive detected[0] would have picked lowRule.
    await f.store.put('rules', lowRule, 0);
    await f.store.put('rules', highRule, 0);
    Object.assign(f.discord, {
        history: async (_g: string, _c: string, before: string) => [...f.discord.messages.values()].filter(m => BigInt(m.messageId) < BigInt(before)),
    });
    const m = message(1);
    f.discord.messages.set(m.messageId, m);
    const history = new Historical(f.services, async () => f.image);
    const scan = await history.start(G, ADMIN, baseInput);
    await drain(f);
    assert.equal((await history.get(G, scan.id)).status, 'completed_with_gaps');
    const events = await f.store.all<ModerationEvent>('events', G);
    assert.equal(events.length, 1);
    assert.equal(events[0]!.ruleId, highRule.id, 'higher priority rule must win via resolvePolicy()');
    assert.equal(events[0]!.intended, 'review');
    assert.equal(events[0]!.actual, 'suppressed');
    assert.equal(events[0]!.reason, 'historical_review_only');
    assert.equal(events[0]!.reviewStatus, 'open');
    assert.equal(f.discord.performed.length, 0);

    // 2) Equal priority: type precedence (individual beats any_image even when any_image is inserted first).
    const f2 = await fixture(t);
    f2.discord.members.set(BOT, { guildId: G, userId: BOT, owner: false, administrator: false, roles: [] });
    f2.ref.hashVersion = NORMALIZATION_HASH_VERSION;
    f2.ref.revision++;
    await f2.store.put('images', f2.ref, 1);
    const s2 = await f2.store.getSettings(G);
    await f2.store.putSettings(G, { ...s2.value, anyImageEnabled: true }, s2.revision);
    const anyImageRule: Rule = {
        ...rule(f2.ref, { type: 'any_image', referenceId: null, priority: 5, action: 'review', name: 'Any image' }),
        id: '00000000-0000-4000-8000-000000000001',
    };
    const indivRule: Rule = {
        ...rule(f2.ref, { type: 'individual', referenceId: f2.ref.id, priority: 5, action: 'review', name: 'Individual' }),
        id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
    };
    await f2.store.put('rules', anyImageRule, 0);
    await f2.store.put('rules', indivRule, 0);
    Object.assign(f2.discord, {
        history: async (_g: string, _c: string, before: string) => [...f2.discord.messages.values()].filter(m => BigInt(m.messageId) < BigInt(before)),
    });
    f2.discord.messages.set(m.messageId, m);
    const h2 = new Historical(f2.services, async () => f2.image);
    await h2.start(G, ADMIN, baseInput);
    await drain(f2);
    const events2 = await f2.store.all<ModerationEvent>('events', G);
    assert.equal(events2.length, 1);
    assert.equal(events2[0]!.ruleId, indivRule.id, 'individual rule type must beat any_image on equal priority');

    // 3) Equal priority and equal type: deterministic lexicographical rule.id ordering.
    const f3 = await fixture(t);
    f3.discord.members.set(BOT, { guildId: G, userId: BOT, owner: false, administrator: false, roles: [] });
    f3.ref.hashVersion = NORMALIZATION_HASH_VERSION;
    f3.ref.revision++;
    await f3.store.put('images', f3.ref, 1);
    const higherId: Rule = {
        ...rule(f3.ref, { priority: 5, action: 'review', name: 'Z rule' }),
        id: '99999999-9999-4999-8999-999999999999',
    };
    const lowerId: Rule = {
        ...rule(f3.ref, { priority: 5, action: 'review', name: 'A rule' }),
        id: '11111111-1111-4111-8111-111111111111',
    };
    await f3.store.put('rules', higherId, 0);
    await f3.store.put('rules', lowerId, 0);
    Object.assign(f3.discord, {
        history: async (_g: string, _c: string, before: string) => [...f3.discord.messages.values()].filter(m => BigInt(m.messageId) < BigInt(before)),
    });
    f3.discord.messages.set(m.messageId, m);
    const h3 = new Historical(f3.services, async () => f3.image);
    await h3.start(G, ADMIN, baseInput);
    await drain(f3);
    const events3 = await f3.store.all<ModerationEvent>('events', G);
    assert.equal(events3.length, 1);
    assert.equal(events3[0]!.ruleId, lowerId.id, 'lower rule ID must deterministically win ties');

    // 4) Non-matching probability produces 0 events; uncertain:'ignore' suppresses uncertain band; uncertain:'review' opens review.
    const f4 = await setup(t, false);
    f4.control.probability = 0.8; // below rule threshold 0.99, above default review threshold 0.70
    const s4 = await f4.store.getSettings(G);
    await f4.store.putSettings(G, { ...s4.value, uncertain: 'ignore' }, s4.revision);
    f4.discord.messages.set(m.messageId, m);
    const scan4 = await f4.history.start(G, ADMIN, baseInput);
    await drain(f4);
    assert.equal((await f4.history.get(G, scan4.id)).counters.matches, 0);
    assert.equal((await f4.store.all('events', G)).length, 0);

    const f5 = await setup(t, false);
    f5.control.probability = 0.8; // uncertain band with default uncertain:'review'
    f5.discord.messages.set(m.messageId, m);
    const scan5 = await f5.history.start(G, ADMIN, baseInput);
    await drain(f5);
    assert.equal((await f5.history.get(G, scan5.id)).counters.matches, 1);
    const events5 = await f5.store.all<ModerationEvent>('events', G);
    assert.equal(events5.length, 1);
    assert.equal(events5[0]!.intended, 'review');
    assert.equal(events5[0]!.actual, 'suppressed');
    assert.equal(events5[0]!.reason, 'historical_review_only');
    assert.equal(events5[0]!.reviewStatus, 'open');
});

test('multi-channel failure clears channel queue without leaking into next channel, and pre-persist safety checks still block revoked/edited evidence', async t => {
    // 1) Multi-channel queue isolation when channel 1 fails mid-queue with 403.
    const channel2 = '100000000000000022';
    const f = await setup(t, true);
    f.discord.metadata = async () => ({
        name: 'Test server',
        roles: [{ id: G, name: '@everyone', position: 0, permissions: '0' }],
        channels: [
            { id: CHANNEL, name: 'ch1', type: 0, guild_id: G },
            { id: channel2, name: 'ch2', type: 0, guild_id: G },
        ],
    });
    const c1m1: ImageMessage = { ...message(1), channelId: CHANNEL };
    const c1m2: ImageMessage = { ...message(2), channelId: CHANNEL };
    const c2m1: ImageMessage = { ...message(3), channelId: channel2 };
    f.discord.messages.set(c1m1.messageId, c1m1);
    f.discord.messages.set(c1m2.messageId, c1m2);
    f.discord.messages.set(c2m1.messageId, c2m1);
    f.discord.history = async (_g, c, before, limit = 100) =>
        [...f.discord.messages.values()]
            .filter(m => m.channelId === c && BigInt(m.messageId) < BigInt(before))
            .sort((a, b) => (BigInt(a.messageId) > BigInt(b.messageId) ? -1 : 1))
            .slice(0, limit);
    let failCh1 = false;
    const origRead = f.discord.assertCanReadMessage.bind(f.discord);
    f.discord.assertCanReadMessage = async (g, u, c) => {
        if (failCh1 && c === CHANNEL) throw new AppError('discord_http_403', 403);
        return origRead(g, u, c);
    };
    const scan = await f.history.start(G, ADMIN, baseInput);
    await tick(f); // fetches c1m2 (pending) + c1m1 (queued)
    failCh1 = true;
    await drain(f);
    const done = await f.history.get(G, scan.id);
    assert.equal(done.status, 'completed_with_gaps');
    assert.equal(done.channels[0]!.status, 'failed');
    assert.equal(done.channels[1]!.status, 'complete');
    const events = await f.store.all<ModerationEvent>('events', G);
    assert.equal(events.length, 1);
    assert.equal(events[0]!.channelId, channel2);
    assert.equal(events[0]!.messageId, c2m1.messageId);

    // 2) Actor losing admin permission DURING evaluation blocks evidence persistence and pauses scan.
    const f2 = await setup(t, false);
    const m = message(1);
    f2.discord.messages.set(m.messageId, m);
    const origCompare = f2.services.jev.compare.bind(f2.services.jev);
    f2.services.jev.compare = async (...args) => {
        const res = await origCompare(...args);
        f2.discord.members.get(ADMIN)!.administrator = false;
        return res;
    };
    const scan2 = await f2.history.start(G, ADMIN, baseInput);
    await tick(f2); // fetch
    await tick(f2); // evaluate -> pre-persist admin() rejects -> pauses
    const paused2 = await f2.history.get(G, scan2.id);
    assert.equal(paused2.status, 'paused');
    assert.equal(paused2.reason, 'server_management_required');
    assert.equal((await f2.store.all('evaluations', G)).length, 0);
    assert.equal((await f2.store.all('events', G)).length, 0);

    // 3) Source message edited DURING evaluation blocks evidence persistence.
    const f3 = await setup(t, false);
    const m3 = message(1);
    f3.discord.messages.set(m3.messageId, m3);
    const origCompare3 = f3.services.jev.compare.bind(f3.services.jev);
    f3.services.jev.compare = async (...args) => {
        const res = await origCompare3(...args);
        f3.discord.messages.get(m3.messageId)!.editedAt = new Date().toISOString();
        return res;
    };
    const scan3 = await f3.history.start(G, ADMIN, baseInput);
    await drain(f3);
    const done3 = await f3.history.get(G, scan3.id);
    assert.equal(done3.counters.failed, 1);
    assert.equal(done3.failures[0]!.reason, 'source_message_changed_during_evaluation');
    assert.equal((await f3.store.all('evaluations', G)).length, 0);
    assert.equal((await f3.store.all('events', G)).length, 0);
});
