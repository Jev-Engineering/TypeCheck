import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AppError, DEFAULT_SETTINGS, type Action, type ImageMessage } from '../shared/domain.js';
import { DiscordRest, type DiscordChannel, type DiscordGuild, type DiscordMember } from '../server/discord.js';

// Real DiscordRest methods against a stubbed fetch: no worker or HTTP test reaches these code paths.
const G = '100000000000000001', OTHER_GUILD = '100000000000000002';
const BOT = '200000000000000001', USER = '200000000000000002', OWNER = '200000000000000003';
const BOT_ROLE = '300000000000000001', LOW_ROLE = '300000000000000002', HIGH_ROLE = '300000000000000003', ADMIN_ROLE = '300000000000000004', EXEMPT_ROLE = '300000000000000005';
const CHANNEL = '400000000000000001', PARENT = '400000000000000002', THREAD = '400000000000000003', DM_CHANNEL = '400000000000000004';
const MESSAGE = '500000000000000001', ATTACHMENT = '600000000000000001';
const API = 'https://discord.com/api/v10';
const P = { ADMIN: 8n, KICK: 2n, BAN: 4n, VIEW: 1024n, SEND: 2048n, MANAGE_MESSAGES: 8192n, MODERATE: 1n << 40n };

interface Call { method: string; url: string; headers: Record<string, string>; body: string | null }
type Reply = unknown | Response | ((call: Call) => unknown | Response);

/** Routes "METHOD URL" (URL relative to the v10 API unless absolute) to canned JSON replies. */
function discord(routes: Record<string, Reply>, fallback?: (call: Call) => Reply | undefined) {
    const calls: Call[] = [];
    const http = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const call: Call = { method: init?.method ?? 'GET', url: String(input), headers: { ...(init?.headers as Record<string, string> | undefined) }, body: init?.body == null ? null : String(init.body) };
        calls.push(call);
        assert.equal(init?.redirect, 'error', 'Discord requests never follow redirects');
        assert.ok(init?.signal, 'Discord requests carry a timeout signal');
        const key = `${call.method} ${call.url.startsWith(API) ? call.url.slice(API.length) : call.url}`;
        let reply = key in routes ? routes[key] : fallback?.(call);
        if (reply === undefined) return Response.json({ message: 'Unknown', code: 0 }, { status: 404 });
        if (typeof reply === 'function') reply = (reply as (c: Call) => unknown)(call);
        if (reply instanceof Response) return reply;
        return reply === null ? new Response(null, { status: 204 }) : Response.json(reply);
    }) as typeof fetch;
    const rest = new DiscordRest('test-bot-token', 'client-id-1', 'client-secret-1', http);
    rest.botId = BOT;
    return { rest, calls, routes };
}

const role = (id: string, position: number, permissions: bigint) => ({ id, name: id, position, permissions: String(permissions) });
function guild(botPermissions: bigint, extra: { owner?: string } = {}): DiscordGuild {
    return {
        id: G, name: 'Test guild', owner_id: extra.owner ?? OWNER,
        roles: [role(G, 0, 0n), role(BOT_ROLE, 5, botPermissions), role(LOW_ROLE, 2, P.VIEW | P.SEND), role(HIGH_ROLE, 8, P.VIEW | P.SEND), role(ADMIN_ROLE, 1, P.ADMIN), role(EXEMPT_ROLE, 1, 0n)],
    };
}
const member = (id: string, roles: string[]): DiscordMember => ({ user: { id }, roles });
const channel = (id: string, overrides: Partial<DiscordChannel> = {}): DiscordChannel => ({ id, guild_id: G, type: 0, name: 'general', permission_overwrites: [], ...overrides } as DiscordChannel);
const message = (overrides: Partial<ImageMessage> = {}): ImageMessage => ({ guildId: G, channelId: CHANNEL, messageId: MESSAGE, userId: USER, bot: false, webhook: false, attachments: [], ...overrides });

function moderationRoutes(botPermissions: bigint, target: DiscordMember = member(USER, [LOW_ROLE]), options: { channel?: DiscordChannel; owner?: string } = {}) {
    return {
        [`GET /guilds/${G}`]: guild(botPermissions, { owner: options.owner }),
        [`GET /guilds/${G}/members/${BOT}`]: member(BOT, [BOT_ROLE]),
        [`GET /guilds/${G}/members/${USER}`]: target,
        [`GET /channels/${CHANNEL}`]: options.channel ?? channel(CHANNEL),
    } as Record<string, Reply>;
}
const code = (expected: string, status = 403) => (error: unknown) => {
    assert.ok(error instanceof AppError, String(error));
    assert.equal(error.code, expected);
    assert.equal(error.status, status);
    return true;
};

test('initialize reads the bot identity with a Bot token and rejects a malformed id', async () => {
    const { rest, calls, routes } = discord({ 'GET /users/@me': { id: BOT, username: 'typecheck' } });
    rest.botId = '';
    await rest.initialize();
    assert.equal(rest.botId, BOT);
    assert.equal(calls[0]!.headers.Authorization, 'Bot test-bot-token');
    routes['GET /users/@me'] = { id: 'not-a-snowflake' };
    await assert.rejects(rest.initialize(), code('discord_identity_invalid', 400));
    assert.equal(rest.botId, BOT, 'a failed identity check keeps the previous bot id');
});

test('exchange trades the OAuth code for a token and resolves the user with that bearer token', async () => {
    const { rest, calls, routes } = discord({
        'POST https://discord.com/api/oauth2/token': { access_token: 'user-access-token', token_type: 'Bearer', refresh_token: 'discarded' },
        'GET /users/@me': { id: USER },
    });
    assert.deepEqual(await rest.exchange('oauth-code', 'https://example.invalid/callback'), { accessToken: 'user-access-token', userId: USER });
    assert.equal(calls.length, 2);
    const token = calls[0]!;
    assert.equal(token.headers['Content-Type'], 'application/x-www-form-urlencoded');
    assert.equal(token.headers.Authorization, undefined, 'the token exchange never sends the bot token');
    const form = new URLSearchParams(token.body!);
    assert.equal(form.get('client_id'), 'client-id-1');
    assert.equal(form.get('client_secret'), 'client-secret-1');
    assert.equal(form.get('grant_type'), 'authorization_code');
    assert.equal(form.get('code'), 'oauth-code');
    assert.equal(form.get('redirect_uri'), 'https://example.invalid/callback');
    assert.equal(calls[1]!.headers.Authorization, 'Bearer user-access-token');

    await rest.exchange('oauth-code');
    assert.equal(new URLSearchParams(calls[2]!.body!).has('redirect_uri'), false, 'redirect_uri is only sent when the client used one');

    const before = calls.length;
    await assert.rejects(rest.exchange(''), code('invalid_oauth_code', 400));
    await assert.rejects(rest.exchange('x'.repeat(2049)), code('invalid_oauth_code', 400));
    assert.equal(calls.length, before, 'invalid codes are refused before any Discord call');

    routes['POST https://discord.com/api/oauth2/token'] = { error: 'invalid_grant' };
    await assert.rejects(rest.exchange('oauth-code'), code('oauth_exchange_failed', 401));
    routes['POST https://discord.com/api/oauth2/token'] = Response.json({ error: 'invalid_grant' }, { status: 401 });
    await assert.rejects(rest.exchange('oauth-code'), code('discord_http_401', 401));
    routes['POST https://discord.com/api/oauth2/token'] = () => Response.json({ access_token: 'user-access-token' });
    routes['GET /users/@me'] = { id: 'bad' };
    await assert.rejects(rest.exchange('oauth-code'), code('oauth_identity_invalid', 401));
});

test('preflight refuses self-moderation, cross-guild channels and channels the bot cannot see', async () => {
    const { rest, calls, routes } = discord(moderationRoutes(P.VIEW | P.MANAGE_MESSAGES));
    await assert.rejects(rest.preflight(message({ userId: BOT }), 'delete', DEFAULT_SETTINGS), code('self_moderation_suppressed'));
    assert.equal(calls.length, 0, 'self-moderation is refused before any Discord call');
    routes[`GET /channels/${CHANNEL}`] = channel(CHANNEL, { guild_id: OTHER_GUILD });
    await assert.rejects(rest.preflight(message(), 'delete', DEFAULT_SETTINGS), code('channel_guild_mismatch'));
    routes[`GET /channels/${CHANNEL}`] = channel(CHANNEL, { permission_overwrites: [{ id: BOT_ROLE, type: 0, allow: '0', deny: String(P.VIEW) }] });
    await assert.rejects(rest.preflight(message(), 'delete', DEFAULT_SETTINGS), code('bot_cannot_view_channel'));
});

test('preflight delete needs Manage Messages in the channel and never looks up the author', async () => {
    const { rest, calls, routes } = discord(moderationRoutes(P.VIEW));
    await assert.rejects(rest.preflight(message(), 'delete', DEFAULT_SETTINGS), code('bot_missing_manage_messages'));
    routes[`GET /channels/${CHANNEL}`] = channel(CHANNEL, { permission_overwrites: [{ id: BOT, type: 1, allow: String(P.MANAGE_MESSAGES), deny: '0' }] });
    calls.length = 0;
    // Deleting works for webhook posts and protected authors: only the message is touched.
    await rest.preflight(message({ webhook: true, userId: OWNER }), 'delete', DEFAULT_SETTINGS);
    assert.ok(!calls.some(c => c.url.includes(`/members/${OWNER}`)), 'delete preflight does not read the author');
    // An administrator bot ignores channel overwrites.
    routes[`GET /guilds/${G}`] = guild(P.ADMIN);
    routes[`GET /channels/${CHANNEL}`] = channel(CHANNEL, { permission_overwrites: [{ id: G, type: 0, allow: '0', deny: String(P.VIEW | P.MANAGE_MESSAGES) }] });
    await rest.preflight(message(), 'delete', DEFAULT_SETTINGS);
});

test('preflight checks a thread message against its parent channel', async () => {
    const routes = moderationRoutes(P.VIEW | P.MANAGE_MESSAGES);
    routes[`GET /channels/${THREAD}`] = channel(THREAD, { type: 11, parent_id: PARENT, permission_overwrites: undefined });
    routes[`GET /channels/${PARENT}`] = channel(PARENT, { permission_overwrites: [{ id: BOT_ROLE, type: 0, allow: '0', deny: String(P.MANAGE_MESSAGES) }] });
    const { rest, calls } = discord(routes);
    await assert.rejects(rest.preflight(message({ channelId: THREAD }), 'delete', DEFAULT_SETTINGS), code('bot_missing_manage_messages'));
    assert.ok(calls.some(c => c.url === `${API}/channels/${PARENT}`));
    routes[`GET /channels/${PARENT}`] = channel(PARENT);
    await rest.preflight(message({ channelId: THREAD }), 'delete', DEFAULT_SETTINGS);
});

test('member sanctions refuse webhooks, the owner, administrators and exempt roles', async () => {
    const permissions = P.VIEW | P.SEND | P.MODERATE | P.KICK | P.BAN;
    for (const action of ['warn', 'timeout', 'kick', 'ban'] as Action[]) {
        const { rest, routes } = discord(moderationRoutes(permissions));
        await assert.rejects(rest.preflight(message({ webhook: true }), action, DEFAULT_SETTINGS), code('webhook_has_no_member_sanction'), action);
        routes[`GET /guilds/${G}`] = guild(permissions, { owner: USER });
        routes[`GET /guilds/${G}/members/${USER}`] = member(USER, []);
        await assert.rejects(rest.preflight(message(), action, DEFAULT_SETTINGS), code('protected_member'), action);
        routes[`GET /guilds/${G}`] = guild(permissions);
        routes[`GET /guilds/${G}/members/${USER}`] = member(USER, [ADMIN_ROLE]);
        await assert.rejects(rest.preflight(message(), action, DEFAULT_SETTINGS), code('protected_member'), action);
        routes[`GET /guilds/${G}/members/${USER}`] = member(USER, [LOW_ROLE, EXEMPT_ROLE]);
        await assert.rejects(rest.preflight(message(), action, { ...DEFAULT_SETTINGS, exemptRoles: [EXEMPT_ROLE] }), code('exempt_role'), action);
        await rest.preflight(message(), action, { ...DEFAULT_SETTINGS, exemptRoles: [HIGH_ROLE] });
    }
});

test('the guild owner is protected by the message author id even when the member record carries no user', async () => {
    // guildPermissions only recognizes the owner through member.user.id; the owner_id check on the author covers a member without it.
    const permissions = P.VIEW | P.SEND | P.MODERATE | P.KICK | P.BAN;
    for (const action of ['warn', 'timeout', 'kick', 'ban'] as Action[]) {
        const { rest } = discord(moderationRoutes(permissions, { roles: [LOW_ROLE] }, { owner: USER }));
        await assert.rejects(rest.preflight(message(), action, DEFAULT_SETTINGS), code('protected_member'), action);
    }
});

test('warn needs Send Messages but not moderation permissions or a higher role', async () => {
    const { rest, routes } = discord(moderationRoutes(P.VIEW, member(USER, [HIGH_ROLE])));
    await assert.rejects(rest.preflight(message(), 'warn', DEFAULT_SETTINGS), code('bot_missing_send_messages'));
    routes[`GET /guilds/${G}`] = guild(P.VIEW | P.SEND);
    await rest.preflight(message(), 'warn', DEFAULT_SETTINGS);
    routes[`GET /channels/${CHANNEL}`] = channel(CHANNEL, { permission_overwrites: [{ id: G, type: 0, allow: '0', deny: String(P.SEND) }] });
    await assert.rejects(rest.preflight(message(), 'warn', DEFAULT_SETTINGS), code('bot_missing_send_messages'));
});

test('timeout, kick and ban each need their own permission, which Administrator implies', async () => {
    const need: Record<string, bigint> = { timeout: P.MODERATE, kick: P.KICK, ban: P.BAN };
    for (const [action, permission] of Object.entries(need)) {
        const others = Object.values(need).filter(p => p !== permission).reduce((a, b) => a | b, 0n);
        const { rest, routes } = discord(moderationRoutes(P.VIEW | others));
        await assert.rejects(rest.preflight(message(), action as Action, DEFAULT_SETTINGS), code('bot_missing_moderation_permission'), action);
        routes[`GET /guilds/${G}`] = guild(P.VIEW | permission);
        await rest.preflight(message(), action as Action, DEFAULT_SETTINGS);
        routes[`GET /guilds/${G}`] = guild(P.ADMIN);
        await rest.preflight(message(), action as Action, DEFAULT_SETTINGS);
    }
});

test('member sanctions need the bot role above the target, even for an administrator bot', async () => {
    const { rest, routes } = discord(moderationRoutes(P.ADMIN, member(USER, [HIGH_ROLE])));
    for (const action of ['timeout', 'kick', 'ban'] as Action[])
        await assert.rejects(rest.preflight(message(), action, DEFAULT_SETTINGS), code('role_hierarchy_protected'), action);
    routes[`GET /guilds/${G}/members/${USER}`] = member(USER, [LOW_ROLE, HIGH_ROLE]);
    await assert.rejects(rest.preflight(message(), 'ban', DEFAULT_SETTINGS), code('role_hierarchy_protected'), 'the highest of several roles counts');
    routes[`GET /guilds/${G}/members/${USER}`] = member(USER, []);
    await rest.preflight(message(), 'ban', DEFAULT_SETTINGS);
    const everyoneKicks = guild(0n);
    everyoneKicks.roles[0] = role(G, 0, P.VIEW | P.KICK);
    routes[`GET /guilds/${G}`] = everyoneKicks;
    routes[`GET /guilds/${G}/members/${BOT}`] = member(BOT, []);
    routes[`GET /guilds/${G}/members/${USER}`] = member(USER, [EXEMPT_ROLE]);
    await assert.rejects(rest.preflight(message(), 'kick', DEFAULT_SETTINGS), code('role_hierarchy_protected'), 'a bot without roles cannot sanction a member who has one');
});

test('perform sends the documented payload, method and audit reason for each action', async () => {
    const { rest, calls } = discord({
        [`DELETE /channels/${CHANNEL}/messages/${MESSAGE}`]: null,
        [`POST /channels/${CHANNEL}/messages`]: { id: '500000000000000009' },
        [`PATCH /guilds/${G}/members/${USER}`]: member(USER, []),
        [`DELETE /guilds/${G}/members/${USER}`]: null,
        [`PUT /guilds/${G}/bans/${USER}`]: null,
    });
    const reason = 'Matched rule "scam é/ü" 92%';
    const audit = encodeURIComponent(reason);
    const m = message();

    await rest.perform(m, 'delete', 0, reason);
    let call = calls.at(-1)!;
    assert.equal(call.method, 'DELETE');
    assert.equal(call.url, `${API}/channels/${CHANNEL}/messages/${MESSAGE}`);
    assert.equal(call.headers['X-Audit-Log-Reason'], audit);
    assert.equal(call.headers.Authorization, 'Bot test-bot-token');

    await rest.perform(m, 'warn', 0, reason);
    call = calls.at(-1)!;
    assert.equal(call.method, 'POST');
    assert.deepEqual(JSON.parse(call.body!), { content: `<@${USER}> Moderation warning: ${reason}`, allowed_mentions: { parse: [], users: [USER] } });
    assert.equal(call.headers['X-Audit-Log-Reason'], undefined, 'messages carry no audit reason');

    const before = Date.now();
    await rest.perform(m, 'timeout', 600, reason);
    call = calls.at(-1)!;
    assert.equal(call.method, 'PATCH');
    assert.equal(call.headers['X-Audit-Log-Reason'], audit);
    const until = Date.parse(JSON.parse(call.body!).communication_disabled_until);
    assert.ok(until >= before + 600_000 && until <= Date.now() + 600_000, 'timeout ends the requested seconds from now');

    await rest.perform(m, 'kick', 0, reason);
    call = calls.at(-1)!;
    assert.equal(call.method, 'DELETE');
    assert.equal(call.url, `${API}/guilds/${G}/members/${USER}`);
    assert.equal(call.body, null);
    assert.equal(call.headers['X-Audit-Log-Reason'], audit);

    await rest.perform(m, 'ban', 0, reason);
    call = calls.at(-1)!;
    assert.equal(call.method, 'PUT');
    assert.deepEqual(JSON.parse(call.body!), { delete_message_seconds: 0 });
    assert.equal(call.headers['X-Audit-Log-Reason'], audit);

    const count = calls.length;
    await assert.rejects(rest.perform(m, 'timeout', 0, reason), code('invalid_timeout', 400));
    await assert.rejects(rest.perform(m, 'timeout', 2419201, reason), code('invalid_timeout', 400));
    await assert.rejects(rest.perform(m, 'review', 0, reason), code('unsupported_execution_action', 400));
    await assert.rejects(rest.perform(m, 'none', 0, reason), code('unsupported_execution_action', 400));
    assert.equal(calls.length, count, 'refused actions make no Discord call');
    await rest.perform(m, 'timeout', 2419200, reason);
});

test('perform surfaces Discord failures without retrying', async () => {
    const { rest, calls, routes } = discord({ [`PUT /guilds/${G}/bans/${USER}`]: Response.json({ message: 'Missing Permissions', code: 50013 }, { status: 403 }) });
    await assert.rejects(rest.perform(message(), 'ban', 0, 'r'), code('discord_http_403', 403));
    routes[`PUT /guilds/${G}/bans/${USER}`] = Response.json({ message: 'boom' }, { status: 500 });
    await assert.rejects(rest.perform(message(), 'ban', 0, 'r'), code('discord_http_500', 502));
    assert.equal(calls.length, 2);
    const failing = new DiscordRest('t', 'c', 's', (async () => { throw new TypeError('fetch failed'); }) as typeof fetch);
    await assert.rejects(failing.perform(message(), 'kick', 0, 'r'), code('discord_network_unknown_outcome', 503));
});

test('assertCanNotify needs the log channel in the guild and View plus Send for the bot', async () => {
    const { rest, routes } = discord({
        [`GET /guilds/${G}`]: guild(P.VIEW | P.SEND),
        [`GET /guilds/${G}/members/${BOT}`]: member(BOT, [BOT_ROLE]),
        [`GET /channels/${CHANNEL}`]: channel(CHANNEL),
    });
    await rest.assertCanNotify(G, CHANNEL);
    routes[`GET /channels/${CHANNEL}`] = channel(CHANNEL, { guild_id: OTHER_GUILD });
    await assert.rejects(rest.assertCanNotify(G, CHANNEL), code('channel_guild_mismatch'));
    routes[`GET /channels/${CHANNEL}`] = channel(CHANNEL, { permission_overwrites: [{ id: BOT, type: 1, allow: '0', deny: String(P.SEND) }] });
    await assert.rejects(rest.assertCanNotify(G, CHANNEL), code('bot_missing_send_messages'));
    routes[`GET /channels/${CHANNEL}`] = channel(CHANNEL, { permission_overwrites: [{ id: G, type: 0, allow: '0', deny: String(P.VIEW) }] });
    await assert.rejects(rest.assertCanNotify(G, CHANNEL), code('bot_missing_send_messages'));
});

test('history and currentMessage parse Discord messages into tenant-scoped image messages', async () => {
    const raw = { id: MESSAGE, channel_id: CHANNEL, author: { id: USER }, content: 'look at this', edited_timestamp: null, attachments: [{ id: ATTACHMENT, url: 'https://cdn.discordapp.com/x.png', size: 10, content_type: 'image/png', filename: 'x.png' }, { id: 'bad', url: 'x', size: 1, filename: 'y' }] };
    let history: unknown = [raw];
    const historyCalls: Call[] = [];
    const { rest, routes } = discord({
        [`GET /channels/${CHANNEL}/messages/${MESSAGE}`]: { ...raw, webhook_id: '700000000000000001' },
        [`GET /channels/${CHANNEL}`]: channel(CHANNEL),
    }, call => {
        if (call.method !== 'GET' || !call.url.startsWith(`${API}/channels/${CHANNEL}/messages?`)) return undefined;
        historyCalls.push(call);
        return history;
    });
    // history pages newest-first before a message id; the page size is left to the implementation.
    const page = await rest.history(G, CHANNEL, MESSAGE);
    const url = new URL(historyCalls[0]!.url);
    assert.equal(url.searchParams.get('before'), MESSAGE);
    assert.ok(Number(url.searchParams.get('limit')) >= 1 && Number(url.searchParams.get('limit')) <= 100);
    assert.equal(page.length, 1);
    assert.deepEqual(page[0], { editedAt: null, guildId: G, channelId: CHANNEL, messageId: MESSAGE, userId: USER, bot: false, webhook: false, attachments: [{ id: ATTACHMENT, url: 'https://cdn.discordapp.com/x.png', size: 10, contentType: 'image/png', filename: 'x.png' }] }, 'history omits message content and drops malformed attachments');
    history = { messages: [] };
    await assert.rejects(rest.history(G, CHANNEL, MESSAGE), code('invalid_history_page', 502));
    history = [];
    assert.deepEqual(await rest.history(G, CHANNEL, MESSAGE), []);

    const current = await rest.currentMessage(CHANNEL, MESSAGE);
    assert.equal(current.guildId, G, 'the guild comes from the channel, not the message payload');
    assert.equal(current.content, 'look at this');
    assert.equal(current.webhook, true);
    routes[`GET /channels/${CHANNEL}`] = channel(CHANNEL, { guild_id: undefined });
    await assert.rejects(rest.currentMessage(CHANNEL, MESSAGE), code('incomplete_discord_message', 400));
});

test('notify posts only to a log channel in the same guild, truncated and without pings', async () => {
    const { rest, calls, routes } = discord({
        [`GET /channels/${CHANNEL}`]: channel(CHANNEL),
        [`POST /channels/${CHANNEL}/messages`]: { id: '500000000000000009' },
    });
    await rest.notify(G, CHANNEL, '@everyone ' + 'x'.repeat(3000));
    const post = calls.at(-1)!;
    assert.equal(post.method, 'POST');
    const body = JSON.parse(post.body!);
    assert.equal(body.content.length, 1900);
    assert.deepEqual(body.allowed_mentions, { parse: [] });
    routes[`GET /channels/${CHANNEL}`] = channel(CHANNEL, { guild_id: OTHER_GUILD });
    const count = calls.length;
    await assert.rejects(rest.notify(G, CHANNEL, 'hello'), code('log_channel_wrong_guild'));
    assert.equal(calls.length, count + 1, 'nothing is posted to another guild\'s channel');
});

test('dm opens a DM channel for the user and posts a truncated message without pings', async () => {
    const { rest, calls, routes } = discord({
        'POST /users/@me/channels': { id: DM_CHANNEL, type: 1 },
        [`POST /channels/${DM_CHANNEL}/messages`]: { id: '500000000000000009' },
    });
    await rest.dm(USER, 'y'.repeat(2500));
    assert.deepEqual(calls.map(c => `${c.method} ${c.url}`), [`POST ${API}/users/@me/channels`, `POST ${API}/channels/${DM_CHANNEL}/messages`]);
    assert.deepEqual(JSON.parse(calls[0]!.body!), { recipient_id: USER });
    assert.deepEqual(JSON.parse(calls[1]!.body!), { content: 'y'.repeat(1900), allowed_mentions: { parse: [] } });
    routes['POST /users/@me/channels'] = Response.json({ message: 'Cannot send messages to this user', code: 50007 }, { status: 403 });
    await assert.rejects(rest.dm(USER, 'hello'), code('discord_http_403', 403));
    assert.equal(calls.length, 3, 'no message is posted when the DM channel cannot be opened');
});
