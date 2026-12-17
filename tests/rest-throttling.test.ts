import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AppError, DEFAULT_SETTINGS, exemptMember } from '../shared/domain.js';
import { MemoryDurable } from '../server/durable.js';
import { Throttle, Deferred, retryAt, boundedUntil, MAX_DEFER_MS, UNKNOWN_DEFER_MS, scopeHash } from '../server/throttle.js';
import { DiscordRest, DISCORD_AUTH_COOLDOWN_MS, auditLogReason, highestRole, outranks, type DiscordGuild } from '../server/discord.js';
import { JevClient, JEV_AUTH_COOLDOWN_MS } from '../server/jev.js';
import { Services } from '../server/services.js';
import { fixture, message, G, BOT, CHANNEL, ROLE, USER, MOD, API_KEY } from './helpers.js';

const LEGACY_FOREVER = 8640000000000000;
const THREAD = '100000000000000041', OTHER_ROLE = '100000000000000032';
const gate = () => { let open!: () => void; const wait = new Promise<void>(r => { open = r; }); return { wait, open }; };

test('provider waits are bounded: huge, non-finite and legacy values never lock a key for ever', async () => {
    const now = 1_000_000;
    assert.equal(retryAt(new Headers({ 'retry-after': '1e20' }), undefined, now), now + MAX_DEFER_MS);
    assert.equal(retryAt(new Headers({ 'retry-after-ms': '1e30' }), 1e20, now), now + MAX_DEFER_MS);
    assert.equal(boundedUntil(NaN, now), now + UNKNOWN_DEFER_MS);
    assert.equal(boundedUntil(Infinity, now), now + UNKNOWN_DEFER_MS);
    const durable = new MemoryDurable(), throttle = new Throttle(durable, () => now);
    await throttle.delay('nan', NaN);
    assert.equal((await durable.get('rate:nan'))!.due, now + UNKNOWN_DEFER_MS);
    await throttle.delay('huge', LEGACY_FOREVER);
    assert.equal((await durable.get('rate:huge'))!.due, now + MAX_DEFER_MS);
    // Rows written by earlier releases with the never-expiring sentinel are released.
    for (const key of ['legacy-check', 'legacy-enter', 'legacy-pace'])
        await durable.change('rate:' + key, { id: 'rate:' + key, guild: null, kind: 'rate', due: LEGACY_FOREVER, data: {} }, () => { });
    await throttle.check('legacy-check');
    await (await throttle.enter('legacy-enter', 0))();
    assert.equal(await throttle.pace('legacy-pace', 40, 1000), 0);
    // Other out-of-range rows are clamped to the maximum wait, once.
    await durable.change('rate:skewed', { id: 'rate:skewed', guild: null, kind: 'rate', due: now + 10 * MAX_DEFER_MS, data: {} }, () => { });
    await assert.rejects(throttle.check('skewed'), (e: unknown) => e instanceof Deferred && e.until === now + MAX_DEFER_MS);
    assert.equal((await durable.get('rate:skewed'))!.due, now + MAX_DEFER_MS);
    await throttle.clear('huge');
    await throttle.check('huge');
});

test('pacing reserves start slots without a lease and defers only beyond the wait budget', async () => {
    const now = 5_000, durable = new MemoryDurable(), a = new Throttle(durable, () => now), b = new Throttle(durable, () => now);
    assert.equal(await a.pace('admission', 1000, 1500), 0);
    assert.equal(await b.pace('admission', 1000, 1500), 1000);
    await assert.rejects(a.pace('admission', 1000, 1500), (e: unknown) => e instanceof Deferred && e.until === now + 2000);
    // A deferred caller did not consume a slot.
    assert.equal((await durable.get('rate:admission'))!.due, now + 2000);
});

test('Discord: another replica is not refused while a request is in flight', async () => {
    const durable = new MemoryDurable(), slow = gate();
    let calls = 0;
    const http = (async (url: string | URL) => { calls++; if (String(url).endsWith('/slow')) await slow.wait; return Response.json({ id: G }); }) as typeof fetch;
    const first = new DiscordRest('test-token', 'id', 'secret', http), second = new DiscordRest('test-token', 'id', 'secret', http);
    first.throttle = new Throttle(durable); second.throttle = new Throttle(durable);
    const pending = first.request('/guilds/' + G + '/slow');
    await new Promise(r => setTimeout(r, 20));
    assert.deepEqual(await second.request('/guilds/' + G), { id: G });
    slow.open();
    assert.deepEqual(await pending, { id: G });
    assert.equal(calls, 2);
});

test('Discord: requests on different routes run concurrently, the same route stays ordered', async () => {
    const slow = gate(), order: string[] = [];
    let active = 0, maxSameRoute = 0;
    const rest = new DiscordRest('test-token', 'id', 'secret', (async (url: string | URL) => {
        const path = String(url).replace('https://discord.com/api/v10', '');
        if (path.startsWith('/channels/1/')) { active++; maxSameRoute = Math.max(maxSameRoute, active); }
        if (path === '/channels/1/messages') await slow.wait;
        if (path.startsWith('/channels/1/')) active--;
        order.push(path);
        return Response.json({ path });
    }) as typeof fetch);
    const blocked = rest.request('/channels/1/messages');
    const sameRoute = rest.request('/channels/1/messages');
    assert.deepEqual(await rest.request('/guilds/' + G), { path: '/guilds/' + G });
    assert.deepEqual(order, ['/guilds/' + G]);
    slow.open();
    await Promise.all([blocked, sameRoute]);
    assert.equal(maxSameRoute, 1);
});

test('Discord: non-JSON 429 backs off, non-JSON errors keep their status, bad reset headers stay bounded', async () => {
    const durable = new MemoryDurable();
    let status = 429, headers: Record<string, string> = { 'retry-after': '7' };
    const rest = new DiscordRest('test-token', 'id', 'secret', (async () => new Response('<html>Cloudflare</html>', { status, headers: { 'content-type': 'text/html', ...headers } })) as typeof fetch);
    rest.throttle = new Throttle(durable);
    const before = Date.now();
    await assert.rejects(rest.request('/channels/1/messages'), (e: unknown) => e instanceof Deferred && e.code === 'discord_rate_limit_deferred' && e.until >= before + 7000 && e.until <= Date.now() + 7001);
    const other = new DiscordRest('other-token', 'id', 'secret', (async () => new Response('<html>bad gateway</html>', { status: 403 })) as typeof fetch);
    await assert.rejects(other.request('/channels/1/messages'), (e: unknown) => e instanceof AppError && e.code === 'discord_http_403' && e.status === 403);
    status = 200; headers = { 'x-ratelimit-bucket': 'b', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': 'soon' };
    const store = new MemoryDurable();
    const reset = new DiscordRest('reset-token', 'id', 'secret', (async () => Response.json([], { headers })) as typeof fetch);
    reset.throttle = new Throttle(store);
    await reset.request('/channels/2/messages');
    const row = [...store.rows.values()].find(r => r.id.endsWith(':b:channels/2'))!;
    assert.ok(row.due > Date.now() && row.due <= Date.now() + 1000, 'non-numeric reset falls back to a short wait');
});

test('Discord: a rejected bot token pauses briefly and recovers after the cooldown', async () => {
    const durable = new MemoryDurable();
    let status = 401, calls = 0;
    const rest = new DiscordRest('test-token', 'id', 'secret', (async () => { calls++; return status === 401 ? new Response('401: Unauthorized', { status }) : Response.json({ id: G }); }) as typeof fetch);
    rest.throttle = new Throttle(durable);
    await assert.rejects(rest.request('/guilds/' + G), (e: unknown) => e instanceof AppError && e.code === 'discord_http_401' && e.status === 401);
    await assert.rejects(rest.request('/guilds/' + G), Deferred);
    const due = (await durable.get('rate:discord:' + scopeHash('test-token')))!.due;
    assert.ok(due <= Date.now() + DISCORD_AUTH_COOLDOWN_MS && due > Date.now());
    status = 200; rest.throttle = new Throttle(durable, () => Date.now() + DISCORD_AUTH_COOLDOWN_MS + 1);
    assert.deepEqual(await rest.request('/guilds/' + G), { id: G });
    assert.equal(calls, 2);
});

test('Jev: a rejected key pauses briefly, and saving or testing the credential retries it at once', async t => {
    const previous = process.env.JEV_MIN_INTERVAL_MS; process.env.JEV_MIN_INTERVAL_MS = '0';
    t.after(() => { if (previous === undefined) delete process.env.JEV_MIN_INTERVAL_MS; else process.env.JEV_MIN_INTERVAL_MS = previous; });
    const f = await fixture(t);
    let reject = true, calls = 0;
    const http = (async (_url: unknown, init?: RequestInit) => {
        calls++;
        if (reject) return new Response('{}', { status: 401 });
        const request = JSON.parse(await ((init!.body as FormData).get('request') as Blob).text());
        return Response.json({ model: request.model, answers: { match: { type: 'noul', noul: 0.9 } }, usage: { input_tokens: 1 } });
    }) as typeof fetch;
    const throttle = new Throttle(f.store.durable), client = new JevClient(http, async () => { }, throttle);
    const services = new Services(f.store, f.objects, f.vault, client, f.discord);
    await assert.rejects(services.setCredential(G, MOD, API_KEY), /jev_authentication_failed/);
    const due = (await f.store.durable.get('rate:jev-auth:' + scopeHash(API_KEY)))!.due;
    assert.ok(due > Date.now() && due <= Date.now() + JEV_AUTH_COOLDOWN_MS);
    // Automatic work on the same key waits for the cooldown instead of hitting the provider again.
    await assert.rejects(client.compare(Buffer.from('a'), Buffer.from('b'), { key: API_KEY, model: 'm', mode: 'exact', onAttempt: async () => { } }), Deferred);
    assert.equal(calls, 1);
    reject = false;
    assert.equal((await services.testCredential(G)).status, 'valid');
    assert.equal(calls, 2);
});

const guild = (roles: DiscordGuild['roles']): DiscordGuild => ({ id: G, name: 'g', owner_id: '1', roles: [{ id: G, name: '@everyone', position: 0, permissions: String(1024 + 2048) }, ...roles] });

test('role hierarchy breaks position ties by role age, like Discord clients', () => {
    const older = { id: ROLE, name: 'a', position: 3, permissions: '0' }, newer = { id: OTHER_ROLE, name: 'b', position: 3, permissions: '0' };
    assert.equal(outranks(older, newer), true);
    assert.equal(outranks(newer, older), false);
    assert.equal(outranks(older, older), false);
    assert.equal(outranks({ id: '99', name: 'x', position: 1, permissions: '0' }, { id: '100', name: 'y', position: 1, permissions: '0' }), true);
    const g = guild([older, newer]);
    assert.equal(highestRole(g, { roles: [OTHER_ROLE, ROLE] }).id, ROLE);
    assert.equal(highestRole(g, { roles: [] }).id, G);
});

test('exempting @everyone exempts every member', () => {
    assert.equal(exemptMember({ exemptRoles: [G] }, G, []), true);
    assert.equal(exemptMember({ exemptRoles: [ROLE] }, G, [ROLE]), true);
    assert.equal(exemptMember({ exemptRoles: [ROLE] }, G, [OTHER_ROLE]), false);
});

test('preflight: thread permissions come from the parent and posting needs Send Messages in Threads', async () => {
    let parentGuild = G, parentId: string | undefined = CHANNEL, sendInThreads = false, botRole = ROLE, targetRole = OTHER_ROLE;
    const rest = new DiscordRest('test-token', 'id', 'secret');
    rest.botId = BOT;
    rest.request = async (path: string) => {
        if (path === `/guilds/${G}`) return guild([{ id: ROLE, name: 'bot', position: 2, permissions: String(1n << 40n) }, { id: OTHER_ROLE, name: 'member', position: 2, permissions: String(1n << 40n) }]);
        if (path === `/guilds/${G}/members/${BOT}`) return { user: { id: BOT }, roles: [botRole] };
        if (path === `/guilds/${G}/members/${USER}`) return { user: { id: USER }, roles: [targetRole] };
        if (path === `/channels/${THREAD}`) return { id: THREAD, guild_id: G, type: 11, parent_id: parentId };
        if (path === `/channels/${CHANNEL}`) return { id: CHANNEL, guild_id: parentGuild, type: 0, permission_overwrites: [{ id: BOT, type: 1, deny: '2048', allow: sendInThreads ? String(1n << 38n) : '0' }] };
        throw new Error('unexpected ' + path);
    };
    const m = { ...message(), channelId: THREAD }, settings = DEFAULT_SETTINGS;
    await assert.rejects(rest.preflight(m, 'warn', settings), /bot_missing_send_messages/);
    sendInThreads = true; await rest.preflight(m, 'warn', settings);
    await rest.preflight(m, 'timeout', settings);
    // Equal positions: the older role ranks higher.
    botRole = OTHER_ROLE; targetRole = ROLE;
    await assert.rejects(rest.preflight(m, 'timeout', settings), /role_hierarchy_protected/);
    botRole = ROLE; targetRole = OTHER_ROLE;
    await assert.rejects(rest.preflight(m, 'timeout', { ...settings, exemptRoles: [G] }), /exempt_role/);
    parentGuild = '100000000000000002';
    await assert.rejects(rest.preflight(m, 'delete', settings), /channel_guild_mismatch/);
    parentGuild = G; parentId = undefined;
    await assert.rejects(rest.preflight(m, 'delete', settings), /message_channel_invalid/);
});

test('log channel checks resolve a thread to its parent', async () => {
    let sendInThreads = false;
    const rest = new DiscordRest('test-token', 'id', 'secret');
    rest.botId = BOT;
    rest.request = async (path: string) => {
        if (path === `/guilds/${G}`) return guild([]);
        if (path.includes('/members/')) return { user: { id: BOT }, roles: [] };
        if (path === `/channels/${THREAD}`) return { id: THREAD, guild_id: G, type: 12, parent_id: CHANNEL };
        return { id: CHANNEL, guild_id: G, type: 0, permission_overwrites: [{ id: G, type: 0, deny: '0', allow: sendInThreads ? String(1n << 38n) : '0' }] };
    };
    await assert.rejects(rest.assertCanNotify(G, THREAD), /bot_missing_send_messages/);
    sendInThreads = true; await rest.assertCanNotify(G, THREAD);
    await rest.assertCanNotify(G, CHANNEL);
});

test('private thread membership 404 is a permission refusal, not an upstream failure', async () => {
    const rest = new DiscordRest('test-token', G, 'secret');
    rest.request = async (path: string) => {
        if (path === `/guilds/${G}`) return { id: G, owner_id: USER, roles: [{ id: G, permissions: String(1024 + 65536) }] };
        if (path.includes('/thread-members/')) throw new AppError('discord_http_404', 502);
        if (path.includes('/members/')) return { user: { id: MOD }, roles: [] };
        if (path === `/channels/${THREAD}`) return { id: THREAD, guild_id: G, type: 12, parent_id: CHANNEL };
        return { id: CHANNEL, guild_id: G, type: 0 };
    };
    await assert.rejects(rest.assertCanReadMessage(G, MOD, THREAD), (e: unknown) => e instanceof AppError && e.code === 'message_read_permission_required' && e.status === 403);
});

test('audit log reasons stay within 512 encoded characters without splitting characters', async () => {
    assert.equal(auditLogReason('spam image'), 'spam%20image');
    const emoji = auditLogReason('😀'.repeat(300));
    assert.ok(emoji.length <= 512);
    assert.equal(decodeURIComponent(emoji), '😀'.repeat(emoji.length / 12));
    assert.equal(auditLogReason('a'.repeat(600)), 'a'.repeat(512));
    assert.equal(decodeURIComponent(auditLogReason('x\uD800y')), 'x\uFFFDy');
    let sent = '';
    const rest = new DiscordRest('test-token', 'id', 'secret', (async (_url: unknown, init?: RequestInit) => { sent = (init!.headers as Record<string, string>)['X-Audit-Log-Reason']!; return new Response(null, { status: 204 }); }) as typeof fetch);
    await rest.request('/channels/1/messages/2', 'DELETE', undefined, 'é'.repeat(400));
    assert.ok(sent.length <= 512 && sent.length > 500);
});
