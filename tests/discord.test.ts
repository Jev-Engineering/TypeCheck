import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
    channelPermissions,
    DiscordRest,
    encodeAuditLogReason,
    guildPermissions,
    parseDiscordMessage,
    type DiscordChannel,
    type DiscordGuild,
    type DiscordMember,
} from '../server/discord.js';
import { MemoryDurable } from '../server/durable.js';
import { Deferred, MAX_THROTTLE_DELAY_MS, scopeHash, Throttle } from '../server/throttle.js';
import { AppError, DEFAULT_SETTINGS, type Action, type ImageMessage, type Settings } from '../shared/domain.js';

const G = '100000000000000001';
const G2 = '100000000000000002';
const BOT = '100000000000000003';
const USER = '100000000000000004';
const OWNER = '100000000000000009';
const CHANNEL = '100000000000000020';
const PARENT = '100000000000000021';
const THREAD = '100000000000000022';
const MSG = '100000000000000030';
const ATT = '100000000000000040';
const CLIENT_ID = '100000000000000099';

const P = {
    KICK: 2n,
    BAN: 4n,
    ADMIN: 8n,
    MANAGE_GUILD: 32n,
    VIEW: 1024n,
    SEND: 2048n,
    MANAGE_MESSAGES: 8192n,
    READ_HISTORY: 65536n,
    MANAGE_THREADS: 1n << 34n,
    SEND_IN_THREADS: 1n << 38n,
    MODERATE: 1n << 40n,
};

interface RecordedCall {
    url: string;
    path: string;
    method: string;
    headers: Record<string, string>;
    body: string | null;
}

function makeMessage(overrides: Partial<ImageMessage> = {}): ImageMessage {
    return {
        guildId: G,
        channelId: CHANNEL,
        messageId: MSG,
        userId: USER,
        bot: false,
        webhook: false,
        attachments: [],
        ...overrides,
    };
}

function makeSettings(overrides: Partial<Settings> = {}): Settings {
    return { ...DEFAULT_SETTINGS, ...overrides };
}

function normalizeHeaders(raw?: HeadersInit): Record<string, string> {
    const out: Record<string, string> = {};
    if (!raw) return out;
    const h = new Headers(raw);
    h.forEach((value, key) => {
        out[key.toLowerCase()] = value;
    });
    return out;
}

function createMockRest(
    handler: (call: RecordedCall) => Response | Promise<Response>,
    token = 'synthetic-bot-token',
): { rest: DiscordRest; calls: RecordedCall[] } {
    const calls: RecordedCall[] = [];
    const http = (async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        const parsed = new URL(url);
        const call: RecordedCall = {
            url,
            path: parsed.pathname.replace(/^\/api\/v10/, '') + parsed.search,
            method: (init?.method ?? 'GET').toUpperCase(),
            headers: normalizeHeaders(init?.headers),
            body:
                init?.body === undefined || init?.body === null
                    ? null
                    : typeof init.body === 'string'
                        ? init.body
                        : init.body instanceof URLSearchParams
                            ? init.body.toString()
                            : String(init.body),
        };
        calls.push(call);
        return await handler(call);
    }) as typeof fetch;
    const rest = new DiscordRest(token, CLIENT_ID, 'synthetic-client-secret', http);
    rest.botId = BOT;
    return { rest, calls };
}

function makeGuild(roles: DiscordGuild['roles'] = []): DiscordGuild {
    return {
        id: G,
        name: 'Test Guild',
        owner_id: OWNER,
        roles: [
            { id: G, name: '@everyone', position: 0, permissions: String(P.VIEW | P.SEND | P.READ_HISTORY) },
            ...roles,
        ],
    };
}

// ---------------------------------------------------------------------------
// 1. Permission calculation helpers
// ---------------------------------------------------------------------------

test('guildPermissions and channelPermissions honor owner, admin, @everyone, role union, and user overwrites', () => {
    const roleA = '100000000000000101';
    const roleB = '100000000000000102';
    const adminRole = '100000000000000103';
    const guild = makeGuild([
        { id: roleA, name: 'RoleA', position: 1, permissions: String(P.SEND) },
        { id: roleB, name: 'RoleB', position: 2, permissions: String(P.MANAGE_MESSAGES) },
        { id: adminRole, name: 'Admin', position: 5, permissions: String(P.ADMIN) },
    ]);

    const ownerMember: DiscordMember = { user: { id: OWNER }, roles: [] };
    assert.equal(guildPermissions(guild, ownerMember), ~0n);

    const adminMember: DiscordMember = { user: { id: USER }, roles: [adminRole] };
    const deniedChannel: DiscordChannel = {
        id: CHANNEL,
        type: 0,
        guild_id: G,
        permission_overwrites: [
            { id: G, type: 0, allow: '0', deny: String(P.VIEW | P.SEND) },
            { id: USER, type: 1, allow: '0', deny: String(P.VIEW | P.SEND) },
        ],
    };
    assert.equal(channelPermissions(guild, adminMember, deniedChannel), ~0n);

    // Role allow overrides role deny when combined across multiple roles; user overwrite wins last.
    const member: DiscordMember = { user: { id: USER }, roles: [roleA, roleB] };
    const layeredChannel: DiscordChannel = {
        id: CHANNEL,
        type: 0,
        guild_id: G,
        permission_overwrites: [
            { id: G, type: 0, allow: '0', deny: String(P.VIEW | P.SEND | P.MANAGE_MESSAGES) },
            { id: roleA, type: 0, allow: String(P.VIEW), deny: String(P.SEND) },
            { id: roleB, type: 0, allow: String(P.SEND), deny: '0' },
            { id: USER, type: 1, allow: String(P.READ_HISTORY), deny: String(P.SEND) },
        ],
    };
    const perms = channelPermissions(guild, member, layeredChannel);
    assert.notEqual(perms & P.VIEW, 0n);
    assert.equal(perms & P.SEND, 0n);
    assert.notEqual(perms & P.READ_HISTORY, 0n);
    assert.equal(perms & P.MANAGE_MESSAGES, 0n);
});

// ---------------------------------------------------------------------------
// 2. OAuth initialize(), exchange(), PKCE browser exchange, oauthIdentity()
// ---------------------------------------------------------------------------

test('initialize fetches /users/@me with Bot auth and rejects invalid bot identity', async () => {
    const { rest, calls } = createMockRest(call => {
        if (call.path === '/users/@me') return Response.json({ id: BOT });
        return Response.json({}, { status: 404 });
    });
    rest.botId = '';
    await rest.initialize();
    assert.equal(rest.botId, BOT);
    assert.equal(calls[0]!.headers.authorization, 'Bot synthetic-bot-token');

    const bad = createMockRest(() => Response.json({ id: 'not-a-snowflake' }));
    await assert.rejects(bad.rest.initialize(), (e: unknown) => e instanceof AppError && e.code === 'discord_identity_invalid');
});

test('exchange supports Activity OAuth and browser PKCE OAuth with redirect_uri & code_verifier', async () => {
    const { rest, calls } = createMockRest(call => {
        if (call.url === 'https://discord.com/api/oauth2/token') {
            return Response.json({ access_token: 'tok-abc', refresh_token: 'ignored-refresh' });
        }
        if (call.path === '/users/@me') {
            assert.equal(call.headers.authorization, 'Bearer tok-abc');
            return Response.json({ id: USER });
        }
        return Response.json({}, { status: 404 });
    });

    const activityAuth = await rest.exchange('activity-code-123');
    assert.deepEqual(activityAuth, { accessToken: 'tok-abc', userId: USER });
    const activityForm = new URLSearchParams(calls[0]!.body ?? '');
    assert.equal(activityForm.get('client_id'), CLIENT_ID);
    assert.equal(activityForm.get('client_secret'), 'synthetic-client-secret');
    assert.equal(activityForm.get('grant_type'), 'authorization_code');
    assert.equal(activityForm.get('code'), 'activity-code-123');
    assert.equal(activityForm.get('redirect_uri'), null);
    assert.equal(activityForm.get('code_verifier'), null);

    const verifier = 'A'.repeat(43) + '-._~9';
    const browserAuth = await rest.exchange('browser-code-456', 'https://app.example/api/auth/browser/callback', verifier);
    assert.deepEqual(browserAuth, { accessToken: 'tok-abc', userId: USER });
    const browserForm = new URLSearchParams(calls[2]!.body ?? '');
    assert.equal(browserForm.get('redirect_uri'), 'https://app.example/api/auth/browser/callback');
    assert.equal(browserForm.get('code_verifier'), verifier);
});

test('exchange validates inputs and maps 400/401/403/5xx/network/malformed responses', async () => {
    const { rest } = createMockRest(() => Response.json({}));
    await assert.rejects(rest.exchange(''), (e: unknown) => e instanceof AppError && e.code === 'invalid_oauth_code');
    await assert.rejects(rest.exchange('a'.repeat(2049)), (e: unknown) => e instanceof AppError && e.code === 'invalid_oauth_code');
    await assert.rejects(rest.exchange('valid-code', undefined, 'short'), (e: unknown) => e instanceof AppError && e.code === 'invalid_oauth_code_verifier');
    await assert.rejects(rest.exchange('valid-code', undefined, 'a'.repeat(129)), (e: unknown) => e instanceof AppError && e.code === 'invalid_oauth_code_verifier');
    await assert.rejects(rest.exchange('valid-code', undefined, 'A'.repeat(43) + '+bad'), (e: unknown) => e instanceof AppError && e.code === 'invalid_oauth_code_verifier');

    // Missing access_token
    const missingTok = createMockRest(() => Response.json({ token_type: 'Bearer' }));
    await assert.rejects(missingTok.rest.exchange('code'), (e: unknown) => e instanceof AppError && e.code === 'oauth_exchange_failed' && e.status === 401);

    // Invalid /users/@me identity
    const badIdentity = createMockRest(call =>
        call.url.includes('/oauth2/token') ? Response.json({ access_token: 'tok' }) : Response.json({ id: 'invalid' }),
    );
    await assert.rejects(badIdentity.rest.exchange('code'), (e: unknown) => e instanceof AppError && e.code === 'oauth_identity_invalid' && e.status === 401);

    // HTTP error mapping: 401 -> 401, 403 -> 403, 400 -> 502, 503 -> 502
    for (const [httpStatus, expectedStatus] of [[401, 401], [403, 403], [400, 502], [500, 502], [503, 502]] as const) {
        const errRest = createMockRest(() => new Response('error body', { status: httpStatus }));
        await assert.rejects(
            errRest.rest.exchange('code'),
            (e: unknown) => e instanceof AppError && e.code === `discord_http_${httpStatus}` && e.status === expectedStatus,
        );
    }

    // Invalid JSON on 200
    const badJson = createMockRest(() => new Response('not-json', { status: 200 }));
    await assert.rejects(badJson.rest.exchange('code'), (e: unknown) => e instanceof AppError && e.code === 'discord_response_invalid' && e.status === 502);

    // Network failure
    const netFail = createMockRest(() => { throw new TypeError('socket hang up'); });
    await assert.rejects(netFail.rest.exchange('code'), (e: unknown) => e instanceof AppError && e.code === 'discord_network_unknown_outcome' && e.status === 503);
});

test('oauthIdentity validates application id, identify scope, snowflake user id, and expiry', async () => {
    const future = new Date(Date.now() + 60_000).toISOString();
    const past = new Date(Date.now() - 60_000).toISOString();

    const valid = createMockRest(call => {
        assert.equal(call.path, '/oauth2/@me');
        assert.equal(call.headers.authorization, 'Bearer access-123');
        return Response.json({ application: { id: CLIENT_ID }, scopes: ['identify'], user: { id: USER }, expires: future });
    });
    assert.equal(await valid.rest.oauthIdentity('access-123'), USER);

    const invalidCases = [
        { application: { id: '999999999999999999' }, scopes: ['identify'], user: { id: USER }, expires: future },
        { application: { id: CLIENT_ID }, scopes: ['guilds'], user: { id: USER }, expires: future },
        { application: { id: CLIENT_ID }, scopes: ['identify'], user: { id: 'bad' }, expires: future },
        { application: { id: CLIENT_ID }, scopes: ['identify'], user: { id: USER }, expires: past },
    ];
    for (const payload of invalidCases) {
        const mock = createMockRest(() => Response.json(payload));
        await assert.rejects(mock.rest.oauthIdentity('tok'), (e: unknown) => e instanceof AppError && e.code === 'oauth_identity_invalid' && e.status === 401);
    }
});

// ---------------------------------------------------------------------------
// 3. metadata(), memberInfo(), assertCanReadMessage(), assertCanNotify()
// ---------------------------------------------------------------------------

test('metadata returns guild name, roles, and channels', async () => {
    const guild = makeGuild([{ id: '100000000000000101', name: 'Mod', position: 2, permissions: String(P.MANAGE_GUILD) }]);
    const channels: DiscordChannel[] = [{ id: CHANNEL, name: 'general', type: 0, guild_id: G }];
    const { rest } = createMockRest(call => {
        if (call.path === `/guilds/${G}`) return Response.json(guild);
        if (call.path === `/guilds/${G}/channels`) return Response.json(channels);
        return Response.json({}, { status: 404 });
    });
    const meta = await rest.metadata(G);
    assert.equal(meta.name, 'Test Guild');
    assert.equal(meta.roles.length, 2);
    assert.equal(meta.channels.length, 1);
});

test('memberInfo maps owner, admin, timed-out manager, 404 bot_not_in_server/not_a_guild_member, and mismatch', async () => {
    const mgrRole = '100000000000000101';
    const adminRole = '100000000000000102';
    const guild = makeGuild([
        { id: mgrRole, name: 'Manager', position: 2, permissions: String(P.MANAGE_GUILD) },
        { id: adminRole, name: 'Admin', position: 3, permissions: String(P.ADMIN | P.MANAGE_GUILD) },
    ]);

    const future = new Date(Date.now() + 60_000).toISOString();
    const past = new Date(Date.now() - 60_000).toISOString();

    // Active timeout suppresses manageGuild for non-admin, but NOT for admin
    const timedOutMgr = createMockRest(call => {
        if (call.path === `/guilds/${G}`) return Response.json(guild);
        if (call.path === `/guilds/${G}/members/${USER}`) return Response.json({ user: { id: USER }, roles: [mgrRole], communication_disabled_until: future });
        return Response.json({}, { status: 404 });
    });
    const infoTimedOut = await timedOutMgr.rest.memberInfo(G, USER);
    assert.equal(infoTimedOut.manageGuild, false);
    assert.equal(infoTimedOut.administrator, false);

    // Expired timeout restores manageGuild
    const expiredTimeoutMgr = createMockRest(call => {
        if (call.path === `/guilds/${G}`) return Response.json(guild);
        if (call.path === `/guilds/${G}/members/${USER}`) return Response.json({ user: { id: USER }, roles: [mgrRole], communication_disabled_until: past });
        return Response.json({}, { status: 404 });
    });
    assert.equal((await expiredTimeoutMgr.rest.memberInfo(G, USER)).manageGuild, true);

    // Admin retains manageGuild even if timed out; owner has all
    const timedOutAdmin = createMockRest(call => {
        if (call.path === `/guilds/${G}`) return Response.json(guild);
        if (call.path === `/guilds/${G}/members/${USER}`) return Response.json({ user: { id: USER }, roles: [adminRole], communication_disabled_until: future });
        if (call.path === `/guilds/${G}/members/${OWNER}`) return Response.json({ user: { id: OWNER }, roles: [] });
        return Response.json({}, { status: 404 });
    });
    assert.equal((await timedOutAdmin.rest.memberInfo(G, USER)).manageGuild, true);
    const ownerInfo = await timedOutAdmin.rest.memberInfo(G, OWNER);
    assert.equal(ownerInfo.owner, true);
    assert.equal(ownerInfo.administrator, true);
    assert.equal(ownerInfo.manageGuild, true);

    // 404 guild -> bot_not_in_server (409)
    const noGuild = createMockRest(() => Response.json({}, { status: 404 }));
    await assert.rejects(noGuild.rest.memberInfo(G, USER), (e: unknown) => e instanceof AppError && e.code === 'bot_not_in_server' && e.status === 409);

    // 404 member -> not_a_guild_member (403)
    const noMember = createMockRest(call => call.path === `/guilds/${G}` ? Response.json(guild) : Response.json({}, { status: 404 }));
    await assert.rejects(noMember.rest.memberInfo(G, USER), (e: unknown) => e instanceof AppError && e.code === 'not_a_guild_member' && e.status === 403);

    // 500 propagates without remapping to 409/403
    const serverErr = createMockRest(() => Response.json({}, { status: 500 }));
    await assert.rejects(serverErr.rest.memberInfo(G, USER), (e: unknown) => e instanceof AppError && e.code === 'discord_http_500' && e.status === 502);

    // Mismatched member id -> discord_membership_mismatch (403)
    const mismatch = createMockRest(call =>
        call.path === `/guilds/${G}` ? Response.json(guild) : Response.json({ user: { id: OWNER }, roles: [] }),
    );
    await assert.rejects(mismatch.rest.memberInfo(G, USER), (e: unknown) => e instanceof AppError && e.code === 'discord_membership_mismatch' && e.status === 403);
});

test('assertCanReadMessage handles text channels, public threads, private thread 404->403, and Manage Threads bypass', async () => {
    const manageThreadsRole = '100000000000000105';
    const guild = makeGuild([{ id: manageThreadsRole, name: 'ThreadMgr', position: 2, permissions: String(P.MANAGE_THREADS) }]);

    // 1. Standard channel pass & missing READ_HISTORY failure
    const deniedHistChannel: DiscordChannel = {
        id: CHANNEL,
        type: 0,
        guild_id: G,
        permission_overwrites: [{ id: G, type: 0, allow: '0', deny: String(P.READ_HISTORY) }],
    };
    const stdRest = createMockRest(call => {
        if (call.path === `/guilds/${G}`) return Response.json(guild);
        if (call.path === `/guilds/${G}/members/${USER}`) return Response.json({ user: { id: USER }, roles: [] });
        if (call.path === `/channels/${CHANNEL}`) return Response.json(deniedHistChannel);
        return Response.json({}, { status: 404 });
    });
    await assert.rejects(
        stdRest.rest.assertCanReadMessage(G, USER, CHANNEL),
        (e: unknown) => e instanceof AppError && e.code === 'message_read_permission_required' && e.status === 403,
    );

    // 2. Private thread (type 12): 404 on thread-members maps to 403; 200 membership passes; non-404 propagates; MANAGE_THREADS bypasses lookup
    let threadMemberResponse: () => Response = () => Response.json({}, { status: 404 });
    let userRoles: string[] = [];
    let threadMemberCalls = 0;
    const privRest = createMockRest(call => {
        if (call.path === `/guilds/${G}`) return Response.json(guild);
        if (call.path === `/guilds/${G}/members/${USER}`) return Response.json({ user: { id: USER }, roles: userRoles });
        if (call.path === `/channels/${THREAD}`) return Response.json({ id: THREAD, type: 12, guild_id: G, parent_id: PARENT });
        if (call.path === `/channels/${PARENT}`) return Response.json({ id: PARENT, type: 0, guild_id: G });
        if (call.path === `/channels/${THREAD}/thread-members/${USER}`) {
            threadMemberCalls++;
            return threadMemberResponse();
        }
        return Response.json({}, { status: 404 });
    });

    await assert.rejects(
        privRest.rest.assertCanReadMessage(G, USER, THREAD),
        (e: unknown) => e instanceof AppError && e.code === 'message_read_permission_required' && e.status === 403,
    );
    assert.equal(threadMemberCalls, 1);

    // Non-404 error from thread-members propagates
    threadMemberResponse = () => Response.json({}, { status: 500 });
    await assert.rejects(
        privRest.rest.assertCanReadMessage(G, USER, THREAD),
        (e: unknown) => e instanceof AppError && e.code === 'discord_http_500' && e.status === 502,
    );

    // Valid thread membership succeeds
    threadMemberResponse = () => Response.json({ user_id: USER });
    await privRest.rest.assertCanReadMessage(G, USER, THREAD);

    // Mismatched thread membership user_id rejects
    threadMemberResponse = () => Response.json({ user_id: OWNER });
    await assert.rejects(
        privRest.rest.assertCanReadMessage(G, USER, THREAD),
        (e: unknown) => e instanceof AppError && e.code === 'message_read_permission_required' && e.status === 403,
    );

    // MANAGE_THREADS bypasses thread-members endpoint entirely
    const callsBeforeBypass = threadMemberCalls;
    userRoles = [manageThreadsRole];
    await privRest.rest.assertCanReadMessage(G, USER, THREAD);
    assert.equal(threadMemberCalls, callsBeforeBypass);

    // 3. Thread missing parent_id -> message_channel_invalid; wrong guild -> channel_guild_mismatch
    const brokenThread = createMockRest(call => {
        if (call.path === `/guilds/${G}`) return Response.json(guild);
        if (call.path === `/guilds/${G}/members/${USER}`) return Response.json({ user: { id: USER }, roles: [] });
        if (call.path === `/channels/${THREAD}`) return Response.json({ id: THREAD, type: 11, guild_id: G });
        return Response.json({}, { status: 404 });
    });
    await assert.rejects(
        brokenThread.rest.assertCanReadMessage(G, USER, THREAD),
        (e: unknown) => e instanceof AppError && e.code === 'message_channel_invalid' && e.status === 403,
    );

    const crossGuildParent = createMockRest(call => {
        if (call.path === `/guilds/${G}`) return Response.json(guild);
        if (call.path === `/guilds/${G}/members/${USER}`) return Response.json({ user: { id: USER }, roles: [] });
        if (call.path === `/channels/${THREAD}`) return Response.json({ id: THREAD, type: 11, guild_id: G, parent_id: PARENT });
        if (call.path === `/channels/${PARENT}`) return Response.json({ id: PARENT, type: 0, guild_id: G2 });
        return Response.json({}, { status: 404 });
    });
    await assert.rejects(
        crossGuildParent.rest.assertCanReadMessage(G, USER, THREAD),
        (e: unknown) => e instanceof AppError && e.code === 'channel_guild_mismatch' && e.status === 403,
    );
});

test('assertCanNotify enforces SEND for channels and SEND_MESSAGES_IN_THREADS on parent for threads', async () => {
    const sendOnlyRole = '100000000000000110';
    const threadSendRole = '100000000000000111';
    const guild: DiscordGuild = {
        id: G,
        name: 'Notify Guild',
        owner_id: OWNER,
        roles: [
            { id: G, name: '@everyone', position: 0, permissions: String(P.VIEW) },
            { id: sendOnlyRole, name: 'SendOnly', position: 1, permissions: String(P.SEND) },
            { id: threadSendRole, name: 'ThreadSend', position: 2, permissions: String(P.SEND_IN_THREADS) },
        ],
    };

    let botRoles: string[] = [sendOnlyRole];
    const { rest } = createMockRest(call => {
        if (call.path === `/guilds/${G}`) return Response.json(guild);
        if (call.path === `/guilds/${G}/members/${BOT}`) return Response.json({ user: { id: BOT }, roles: botRoles });
        if (call.path === `/channels/${CHANNEL}`) return Response.json({ id: CHANNEL, type: 0, guild_id: G });
        if (call.path === `/channels/${THREAD}`) return Response.json({ id: THREAD, type: 11, guild_id: G, parent_id: PARENT });
        if (call.path === `/channels/${PARENT}`) return Response.json({ id: PARENT, type: 0, guild_id: G });
        return Response.json({}, { status: 404 });
    });

    // Regular channel passes with SEND, thread fails without SEND_IN_THREADS
    await rest.assertCanNotify(G, CHANNEL);
    await assert.rejects(
        rest.assertCanNotify(G, THREAD),
        (e: unknown) => e instanceof AppError && e.code === 'bot_missing_send_messages' && e.status === 403,
    );

    // Thread passes with SEND_IN_THREADS even without regular SEND; regular channel fails
    botRoles = [threadSendRole];
    await rest.assertCanNotify(G, THREAD);
    await assert.rejects(
        rest.assertCanNotify(G, CHANNEL),
        (e: unknown) => e instanceof AppError && e.code === 'bot_missing_send_messages' && e.status === 403,
    );
});

// ---------------------------------------------------------------------------
// 4. currentMessage(), history(), parseDiscordMessage() with embeds & repliedTo
// ---------------------------------------------------------------------------

test('currentMessage includes transient content, embeds, and same-guild repliedTo while rejecting cross-guild replies', async () => {
    const rawMsg = {
        id: MSG,
        channel_id: CHANNEL,
        author: { id: USER, bot: false },
        content: 'check this out',
        edited_timestamp: '2026-10-01T00:00:00.000Z',
        attachments: [
            { id: ATT, url: 'https://cdn.discordapp.com/a.png', size: 123, content_type: 'image/png', filename: 'a.png' },
            { id: 'bad-id', url: 'https://cdn.discordapp.com/b.png', size: 50, filename: 'b.png' },
        ],
        embeds: [
            { title: 'Free Nitro', description: 'Claim now', url: 'https://evil.example' },
        ],
        message_reference: { type: 0, guild_id: G, channel_id: CHANNEL, message_id: '100000000000000031' },
        referenced_message: {
            id: '100000000000000031',
            guild_id: G,
            channel_id: CHANNEL,
            author: { id: '100000000000000008', bot: false },
            content: 'parent message text',
        },
    };
    const { rest } = createMockRest(call => {
        if (call.path === `/channels/${CHANNEL}/messages/${MSG}`) return Response.json(rawMsg);
        if (call.path === `/channels/${CHANNEL}`) return Response.json({ id: CHANNEL, type: 0, guild_id: G });
        return Response.json({}, { status: 404 });
    });

    const parsed = await rest.currentMessage(CHANNEL, MSG);
    assert.equal(parsed.guildId, G);
    assert.equal(parsed.content, 'check this out');
    assert.equal(parsed.editedAt, '2026-10-01T00:00:00.000Z');
    assert.equal(parsed.attachments.length, 1);
    assert.equal(parsed.attachments[0]!.id, ATT);
    assert.equal(parsed.embeds?.length, 1);
    assert.ok(parsed.embedDigest);
    assert.equal(parsed.repliedTo?.content, 'parent message text');
    assert.ok(parsed.replyDigest);

    // Same-guild via omitted guild_id + matching channel_id on message_reference is accepted
    const sameChannelRef = parseDiscordMessage({
        ...rawMsg,
        guild_id: G,
        message_reference: { channel_id: CHANNEL, message_id: '100000000000000031' },
        referenced_message: { id: '100000000000000031', channel_id: CHANNEL, author: { id: '100000000000000008' }, content: 'same channel reply' },
    }, true);
    assert.equal(sameChannelRef.repliedTo?.content, 'same channel reply');

    // Cross-guild, forwarded (type: 1), mismatched message_id, sameGuild: false, and unproven refs are rejected
    const refAuthor = { id: '100000000000000008' };
    const rejectedRefs = [
        { message_reference: { type: 0, guild_id: G2, channel_id: CHANNEL, message_id: '100000000000000031' }, referenced_message: { id: '100000000000000031', author: refAuthor, content: 'x' } },
        { message_reference: { type: 1, guild_id: G, channel_id: CHANNEL, message_id: '100000000000000031' }, referenced_message: { id: '100000000000000031', guild_id: G, author: refAuthor, content: 'forwarded' } },
        { message_reference: { type: 0, guild_id: G, channel_id: CHANNEL, message_id: '100000000000000099' }, referenced_message: { id: '100000000000000031', guild_id: G, author: refAuthor, content: 'id mismatch' } },
        { message_reference: { type: 0, guild_id: G, channel_id: CHANNEL }, referenced_message: { id: '100000000000000031', guild_id: G2, author: refAuthor, content: 'cross guild refMsg' } },
        { message_reference: { type: 0, guild_id: G, channel_id: CHANNEL }, referenced_message: { id: '100000000000000031', sameGuild: false, author: refAuthor, content: 'explicit false' } },
        { message_reference: null, referenced_message: { id: '100000000000000031', author: refAuthor, content: 'unproven origin' } },
    ];
    for (const override of rejectedRefs) {
        const res = parseDiscordMessage({ ...rawMsg, guild_id: G, ...override }, true);
        assert.equal(res.repliedTo, undefined);
        assert.equal(res.replyDigest, undefined);
    }
});

test('history clamps limit, omits raw context, and validates response array bounds', async () => {
    const rawRow = {
        id: MSG,
        author: { id: USER },
        content: 'must not appear in history parse',
        attachments: [],
        embeds: [{ title: 'T' }],
    };
    const { rest, calls } = createMockRest(call => {
        if (call.path.includes('before=overflow')) return Response.json([rawRow, rawRow]);
        if (call.path.includes('before=notarray')) return Response.json({ bad: true });
        return Response.json([rawRow]);
    });

    const page = await rest.history(G, CHANNEL, '999999999999999999', 250);
    assert.equal(calls[0]!.path, `/channels/${CHANNEL}/messages?limit=100&before=999999999999999999`);
    assert.equal(page.length, 1);
    assert.equal(page[0]!.content, undefined);
    assert.equal(page[0]!.embeds, undefined);
    assert.ok(page[0]!.embedDigest);

    await rest.history(G, CHANNEL, '999999999999999999', 0);
    assert.equal(calls[1]!.path, `/channels/${CHANNEL}/messages?limit=1&before=999999999999999999`);

    await rest.history(G, CHANNEL, '999999999999999999', Number.NaN);
    assert.equal(calls[2]!.path, `/channels/${CHANNEL}/messages?limit=100&before=999999999999999999`);

    await assert.rejects(
        rest.history(G, CHANNEL, 'overflow', 1),
        (e: unknown) => e instanceof AppError && e.code === 'invalid_history_page' && e.status === 502,
    );
    await assert.rejects(
        rest.history(G, CHANNEL, 'notarray', 10),
        (e: unknown) => e instanceof AppError && e.code === 'invalid_history_page' && e.status === 502,
    );
});

// ---------------------------------------------------------------------------
// 5. preflight() across every action, hierarchy tie-breaker, threads, departed author
// ---------------------------------------------------------------------------

test('preflight covers delete, warn, timeout, kick, ban, review, thread parent, exempt @everyone, departed author, and role hierarchy', async () => {
    const botRoleHigh = '100000000000000200'; // lower snowflake ID -> wins position tie!
    const targetRoleTie = '100000000000000201'; // higher snowflake ID -> loses position tie!
    const targetRoleHigher = '100000000000000202';
    const adminRole = '100000000000000203';
    const exemptRole = '100000000000000204';

    let botRoles: string[] = [botRoleHigh];
    let botPerms = P.VIEW | P.SEND | P.SEND_IN_THREADS | P.MANAGE_MESSAGES | P.MODERATE | P.KICK | P.BAN;
    let targetResponse: () => Response = () => Response.json({ user: { id: USER }, roles: [] });
    let channelObj: DiscordChannel = { id: CHANNEL, type: 0, guild_id: G };
    let parentObj: DiscordChannel = { id: PARENT, type: 0, guild_id: G };
    let guildOwner = OWNER;

    const { rest } = createMockRest(call => {
        if (call.path === `/guilds/${G}`) {
            return Response.json({
                id: G,
                name: 'Preflight Guild',
                owner_id: guildOwner,
                roles: [
                    { id: G, name: '@everyone', position: 0, permissions: '0' },
                    { id: botRoleHigh, name: 'BotMod', position: 5, permissions: String(botPerms) },
                    { id: targetRoleTie, name: 'TieRole', position: 5, permissions: '0' },
                    { id: targetRoleHigher, name: 'Higher', position: 6, permissions: '0' },
                    { id: adminRole, name: 'Admin', position: 1, permissions: String(P.ADMIN) },
                    { id: exemptRole, name: 'Exempt', position: 1, permissions: '0' },
                ],
            } satisfies DiscordGuild);
        }
        if (call.path === `/guilds/${G}/members/${BOT}`) return Response.json({ user: { id: BOT }, roles: botRoles });
        if (call.path === `/guilds/${G}/members/${USER}`) return targetResponse();
        if (call.path === `/guilds/${G}/members/${OWNER}`) return Response.json({ user: { id: OWNER }, roles: [] });
        if (call.path === `/channels/${CHANNEL}`) return Response.json(channelObj);
        if (call.path === `/channels/${THREAD}`) return Response.json({ id: THREAD, type: 11, guild_id: G, parent_id: PARENT });
        if (call.path === `/channels/${PARENT}`) return Response.json(parentObj);
        return Response.json({}, { status: 404 });
    });

    // Self-moderation suppressed
    await assert.rejects(
        rest.preflight(makeMessage({ userId: BOT }), 'delete', makeSettings()),
        (e: unknown) => e instanceof AppError && e.code === 'self_moderation_suppressed' && e.status === 403,
    );

    // Channel wrong guild
    channelObj = { id: CHANNEL, type: 0, guild_id: G2 };
    await assert.rejects(
        rest.preflight(makeMessage(), 'delete', makeSettings()),
        (e: unknown) => e instanceof AppError && e.code === 'channel_guild_mismatch' && e.status === 403,
    );
    channelObj = { id: CHANNEL, type: 0, guild_id: G };

    // Missing VIEW
    botPerms = 0n;
    await assert.rejects(
        rest.preflight(makeMessage(), 'delete', makeSettings()),
        (e: unknown) => e instanceof AppError && e.code === 'bot_cannot_view_channel' && e.status === 403,
    );

    // Delete requires MANAGE_MESSAGES, works on webhooks too
    botPerms = P.VIEW;
    await assert.rejects(
        rest.preflight(makeMessage(), 'delete', makeSettings()),
        (e: unknown) => e instanceof AppError && e.code === 'bot_missing_manage_messages' && e.status === 403,
    );
    botPerms = P.VIEW | P.MANAGE_MESSAGES;
    await rest.preflight(makeMessage({ webhook: true }), 'delete', makeSettings());

    // Webhook rejected for non-delete
    await assert.rejects(
        rest.preflight(makeMessage({ webhook: true }), 'warn', makeSettings()),
        (e: unknown) => e instanceof AppError && e.code === 'webhook_has_no_member_sanction' && e.status === 403,
    );

    // Protected members: guild owner & admin
    await assert.rejects(
        rest.preflight(makeMessage({ userId: OWNER }), 'warn', makeSettings()),
        (e: unknown) => e instanceof AppError && e.code === 'protected_member' && e.status === 403,
    );
    targetResponse = () => Response.json({ user: { id: USER }, roles: [adminRole] });
    await assert.rejects(
        rest.preflight(makeMessage(), 'timeout', makeSettings()),
        (e: unknown) => e instanceof AppError && e.code === 'protected_member' && e.status === 403,
    );

    // Exempt explicit role and @everyone (guildId) exemption
    targetResponse = () => Response.json({ user: { id: USER }, roles: [exemptRole] });
    await assert.rejects(
        rest.preflight(makeMessage(), 'warn', makeSettings({ exemptRoles: [exemptRole] })),
        (e: unknown) => e instanceof AppError && e.code === 'exempt_role' && e.status === 403,
    );
    targetResponse = () => Response.json({ user: { id: USER }, roles: [] });
    await assert.rejects(
        rest.preflight(makeMessage(), 'warn', makeSettings({ exemptRoles: [G] })),
        (e: unknown) => e instanceof AppError && e.code === 'exempt_role' && e.status === 403,
    );

    // Warn on channel vs thread (SEND vs SEND_IN_THREADS)
    botPerms = P.VIEW | P.SEND;
    await rest.preflight(makeMessage(), 'warn', makeSettings());
    await assert.rejects(
        rest.preflight(makeMessage({ channelId: THREAD }), 'warn', makeSettings()),
        (e: unknown) => e instanceof AppError && e.code === 'bot_missing_send_messages' && e.status === 403,
    );
    botPerms = P.VIEW | P.SEND_IN_THREADS;
    await rest.preflight(makeMessage({ channelId: THREAD }), 'warn', makeSettings());
    await assert.rejects(
        rest.preflight(makeMessage(), 'warn', makeSettings()),
        (e: unknown) => e instanceof AppError && e.code === 'bot_missing_send_messages' && e.status === 403,
    );

    // Timeout / kick / ban missing permission -> bot_missing_moderation_permission
    botPerms = P.VIEW;
    for (const action of ['timeout', 'kick', 'ban', 'review'] as Action[]) {
        await assert.rejects(
            rest.preflight(makeMessage(), action, makeSettings()),
            (e: unknown) => e instanceof AppError && e.code === 'bot_missing_moderation_permission' && e.status === 403,
        );
    }

    // Timeout / kick / ban pass with respective permissions & role hierarchy
    botPerms = P.VIEW | P.MODERATE | P.KICK | P.BAN;
    // Equal position tie-breaker: botRoleHigh (...200) < targetRoleTie (...201) -> bot outranks target!
    targetResponse = () => Response.json({ user: { id: USER }, roles: [targetRoleTie] });
    await rest.preflight(makeMessage(), 'timeout', makeSettings());
    await rest.preflight(makeMessage(), 'kick', makeSettings());
    await rest.preflight(makeMessage(), 'ban', makeSettings());

    // Equal highest role -> role_hierarchy_protected
    targetResponse = () => Response.json({ user: { id: USER }, roles: [botRoleHigh] });
    await assert.rejects(
        rest.preflight(makeMessage(), 'kick', makeSettings()),
        (e: unknown) => e instanceof AppError && e.code === 'role_hierarchy_protected' && e.status === 403,
    );

    // Target has higher position -> role_hierarchy_protected
    targetResponse = () => Response.json({ user: { id: USER }, roles: [targetRoleHigher] });
    await assert.rejects(
        rest.preflight(makeMessage(), 'ban', makeSettings()),
        (e: unknown) => e instanceof AppError && e.code === 'role_hierarchy_protected' && e.status === 403,
    );

    // Bot is guild owner -> outranks even higher target role (and review passes with admin/owner)
    guildOwner = BOT;
    await rest.preflight(makeMessage(), 'ban', makeSettings());
    await rest.preflight(makeMessage(), 'review', makeSettings());
    guildOwner = OWNER;

    // Departed author (404): warn/timeout/kick rejected with member_left_guild; ban allowed unless @everyone exempt
    targetResponse = () => Response.json({}, { status: 404 });
    for (const action of ['warn', 'timeout', 'kick'] as Action[]) {
        await assert.rejects(
            rest.preflight(makeMessage(), action, makeSettings()),
            (e: unknown) => e instanceof AppError && e.code === 'member_left_guild' && e.status === 403,
        );
    }
    await rest.preflight(makeMessage(), 'ban', makeSettings());
    await assert.rejects(
        rest.preflight(makeMessage(), 'ban', makeSettings({ exemptRoles: [G] })),
        (e: unknown) => e instanceof AppError && e.code === 'exempt_role' && e.status === 403,
    );

    // Non-404 member lookup failure propagates cleanly
    targetResponse = () => Response.json({}, { status: 503 });
    await assert.rejects(
        rest.preflight(makeMessage(), 'ban', makeSettings()),
        (e: unknown) => e instanceof AppError && e.code === 'discord_http_503' && e.status === 502,
    );
});

// ---------------------------------------------------------------------------
// 6. perform() & encodeAuditLogReason()
// ---------------------------------------------------------------------------

test('perform dispatches delete, warn, timeout, kick, ban with <=512-char encoded X-Audit-Log-Reason and rejects invalid actions', async () => {
    const { rest, calls } = createMockRest(() => new Response(null, { status: 204 }));
    const m = makeMessage();
    const longUnicodeReason = 'Scam link 🚀 '.repeat(80);

    await rest.perform(m, 'delete', 0, longUnicodeReason);
    assert.equal(calls[0]!.method, 'DELETE');
    assert.equal(calls[0]!.path, `/channels/${CHANNEL}/messages/${MSG}`);
    const reasonHeader = calls[0]!.headers['x-audit-log-reason']!;
    assert.ok(reasonHeader.length > 0 && reasonHeader.length <= 512);
    assert.doesNotThrow(() => decodeURIComponent(reasonHeader));

    await rest.perform(m, 'warn', 0, 'Stop spamming');
    assert.equal(calls[1]!.method, 'POST');
    assert.equal(calls[1]!.path, `/channels/${CHANNEL}/messages`);
    assert.deepEqual(JSON.parse(calls[1]!.body!), {
        content: `<@${USER}> Moderation warning: Stop spamming`,
        allowed_mentions: { parse: [], users: [USER] },
    });
    assert.equal(calls[1]!.headers['x-audit-log-reason'], undefined);

    const before = Date.now();
    await rest.perform(m, 'timeout', 600, 'Rule breach');
    assert.equal(calls[2]!.method, 'PATCH');
    assert.equal(calls[2]!.path, `/guilds/${G}/members/${USER}`);
    const timeoutBody = JSON.parse(calls[2]!.body!) as { communication_disabled_until: string };
    const untilMs = Date.parse(timeoutBody.communication_disabled_until);
    assert.ok(untilMs >= before + 599_000 && untilMs <= before + 610_000);
    assert.equal(calls[2]!.headers['x-audit-log-reason'], encodeAuditLogReason('Rule breach'));

    await assert.rejects(rest.perform(m, 'timeout', 0, 'x'), (e: unknown) => e instanceof AppError && e.code === 'invalid_timeout');
    await assert.rejects(rest.perform(m, 'timeout', 2419201, 'x'), (e: unknown) => e instanceof AppError && e.code === 'invalid_timeout');

    await rest.perform(m, 'kick', 0, 'Repeated abuse');
    assert.equal(calls[3]!.method, 'DELETE');
    assert.equal(calls[3]!.path, `/guilds/${G}/members/${USER}`);
    assert.equal(calls[3]!.headers['x-audit-log-reason'], encodeAuditLogReason('Repeated abuse'));

    await rest.perform(m, 'ban', 0, 'Severe scam');
    assert.equal(calls[4]!.method, 'PUT');
    assert.equal(calls[4]!.path, `/guilds/${G}/bans/${USER}`);
    assert.deepEqual(JSON.parse(calls[4]!.body!), { delete_message_seconds: 0 });
    assert.equal(calls[4]!.headers['x-audit-log-reason'], encodeAuditLogReason('Severe scam'));

    await assert.rejects(rest.perform(m, 'review', 0, 'x'), (e: unknown) => e instanceof AppError && e.code === 'unsupported_execution_action');
    await assert.rejects(rest.perform(m, 'none', 0, 'x'), (e: unknown) => e instanceof AppError && e.code === 'unsupported_execution_action');

    // encodeAuditLogReason strips lone surrogates and respects exact byte-encoded limit
    const withLoneSurrogate = `ok\uD800end`;
    assert.equal(encodeAuditLogReason(withLoneSurrogate), 'okend');
    assert.ok(encodeAuditLogReason('é'.repeat(200), 10).length <= 10);
});

// ---------------------------------------------------------------------------
// 7. Rate limiting, per-bucket queues, Cloudflare HTML 429, global 429, 401 cooldown
// ---------------------------------------------------------------------------

test('request serializes same-bucket calls, runs distinct buckets concurrently, and enforces path & queue limits', async () => {
    const { rest: badPathRest } = createMockRest(() => Response.json({}));
    await assert.rejects(badPathRest.request('channels/123'), (e: unknown) => e instanceof AppError && e.code === 'invalid_discord_path');
    await assert.rejects(badPathRest.request('/https://evil.example'), (e: unknown) => e instanceof AppError && e.code === 'invalid_discord_path');

    // Same route serializes; distinct route runs concurrently
    const events: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(r => { releaseFirst = r; });

    const { rest } = createMockRest(async call => {
        events.push(`start:${call.path}`);
        if (call.path === `/channels/${CHANNEL}/messages/1` && events.filter(e => e.startsWith('start:/channels/')).length === 1) {
            await firstGate;
        }
        events.push(`end:${call.path}`);
        return Response.json({ ok: true });
    });

    const p1 = rest.request(`/channels/${CHANNEL}/messages/1`);
    const p2 = rest.request(`/channels/${CHANNEL}/messages/2`); // same route template (:id)
    const p3 = rest.request(`/guilds/${G}`); // different route/bucket
    await p3;
    assert.ok(events.includes(`end:/guilds/${G}`));
    assert.ok(!events.includes(`start:/channels/${CHANNEL}/messages/2`), 'second same-bucket request must wait for first');
    releaseFirst();
    await Promise.all([p1, p2]);
    assert.ok(events.indexOf(`end:/channels/${CHANNEL}/messages/1`) < events.indexOf(`start:/channels/${CHANNEL}/messages/2`));

    // Queue full guard (MAX_QUEUED_REQUESTS = 64)
    let releaseBlocker!: () => void;
    const blocker = new Promise<void>(r => { releaseBlocker = r; });
    const { rest: fullRest } = createMockRest(async () => {
        await blocker;
        return Response.json({});
    });
    const pending = Array.from({ length: 64 }, () => fullRest.request(`/channels/${CHANNEL}`));
    await assert.rejects(
        fullRest.request(`/channels/${CHANNEL}`),
        (e: unknown) => e instanceof AppError && e.code === 'discord_queue_full' && e.status === 503,
    );
    releaseBlocker();
    await Promise.all(pending);
});

test('request handles bucket binding, remaining=0 delay capping, Cloudflare HTML 429, global 429, and 401 cooldown', async () => {
    let clock = 1_700_000_000_000;
    const durable = new MemoryDurable();
    const throttle = new Throttle(durable, () => clock);

    let mode: 'bucket' | 'cf429' | 'global429' | 'unauth' = 'bucket';
    const { rest } = createMockRest(() => {
        if (mode === 'bucket') {
            return Response.json({ ok: true }, {
                headers: {
                    'x-ratelimit-bucket': 'bkt-123',
                    'x-ratelimit-remaining': '0',
                    'x-ratelimit-reset-after': '999999', // exceeds 1h cap
                },
            });
        }
        if (mode === 'cf429') {
            return new Response('<html>Cloudflare 1015 Rate Limited</html>', {
                status: 429,
                headers: { 'content-type': 'text/html', 'retry-after': '12' },
            });
        }
        if (mode === 'global429') {
            return Response.json({ message: 'global', retry_after: 7200, global: true }, {
                status: 429,
                headers: { 'x-ratelimit-global': 'true' },
            });
        }
        return new Response('Unauthorized', { status: 401 });
    }, 'rate-test-token');
    rest.throttle = throttle;

    const globalKey = 'discord:' + scopeHash('rate-test-token');
    const routeKey = `${globalKey}:GET:/channels/${CHANNEL}/messages/:id`;

    // 1. Bucket binding + remaining=0 caps at MAX_THROTTLE_DELAY_MS
    await rest.request(`/channels/${CHANNEL}/messages/${MSG}`);
    const bound = await throttle.bucket(routeKey);
    assert.equal(bound, `${globalKey}:bkt-123:channels/${CHANNEL}`);
    const bucketRow = await durable.get('rate:' + bound!);
    assert.equal(bucketRow?.due, clock + MAX_THROTTLE_DELAY_MS);

    // Next request on same bucket immediately defers before hitting fetch
    await assert.rejects(
        rest.request(`/channels/${CHANNEL}/messages/${MSG}`),
        (e: unknown) => e instanceof Deferred && e.until === clock + MAX_THROTTLE_DELAY_MS,
    );

    // Advance clock past bucket delay
    clock += MAX_THROTTLE_DELAY_MS + 1000;

    // 2. Cloudflare non-JSON HTML 429 throws Deferred (not discord_response_invalid)
    mode = 'cf429';
    await assert.rejects(
        rest.request(`/channels/${CHANNEL}/messages/${MSG}`),
        (e: unknown) => e instanceof Deferred && e.code === 'discord_rate_limit_deferred' && e.until === clock + 12_000,
    );
    assert.equal((await durable.get('rate:' + bound!))?.due, clock + 12_000);
    clock += 15_000;

    // 3. Global JSON 429 caps at 1h and blocks global key
    mode = 'global429';
    await assert.rejects(
        rest.request(`/guilds/${G}`),
        (e: unknown) => e instanceof Deferred && e.code === 'discord_rate_limit_deferred' && e.until === clock + MAX_THROTTLE_DELAY_MS,
    );
    assert.equal((await durable.get('rate:' + globalKey))?.due, clock + MAX_THROTTLE_DELAY_MS);
    clock += MAX_THROTTLE_DELAY_MS + 1000;

    // 4. 401 sets 60s global auth cooldown
    mode = 'unauth';
    await assert.rejects(
        rest.request(`/guilds/${G}`),
        (e: unknown) => e instanceof AppError && e.code === 'discord_http_401' && e.status === 401,
    );
    assert.equal((await durable.get('rate:' + globalKey))?.due, clock + 60_000);
});

// ---------------------------------------------------------------------------
// 8. notify() & dm()
// ---------------------------------------------------------------------------

test('notify verifies channel guild ownership and truncates content to 1900 chars with disabled mentions', async () => {
    const { rest, calls } = createMockRest(call => {
        if (call.path === `/channels/${CHANNEL}`) return Response.json({ id: CHANNEL, guild_id: G });
        if (call.path === `/channels/${PARENT}`) return Response.json({ id: PARENT, guild_id: G2 });
        return Response.json({ id: MSG });
    });

    await rest.notify(G, CHANNEL, 'x'.repeat(2200));
    assert.equal(calls.length, 2);
    assert.equal(calls[1]!.method, 'POST');
    assert.equal(calls[1]!.path, `/channels/${CHANNEL}/messages`);
    const posted = JSON.parse(calls[1]!.body!) as { content: string; allowed_mentions: { parse: string[] } };
    assert.equal(posted.content.length, 1900);
    assert.deepEqual(posted.allowed_mentions, { parse: [] });

    await assert.rejects(
        rest.notify(G, PARENT, 'wrong guild'),
        (e: unknown) => e instanceof AppError && e.code === 'log_channel_wrong_guild' && e.status === 403,
    );
});

test('dm opens DM channel and sends truncated content with disabled mentions', async () => {
    const dmChannelId = '100000000000000088';
    const { rest, calls } = createMockRest(call => {
        if (call.path === '/users/@me/channels') return Response.json({ id: dmChannelId });
        if (call.path === `/channels/${dmChannelId}/messages`) return Response.json({ id: MSG });
        return Response.json({}, { status: 404 });
    });

    await rest.dm(USER, 'y'.repeat(2100));
    assert.equal(calls.length, 2);
    assert.equal(calls[0]!.method, 'POST');
    assert.deepEqual(JSON.parse(calls[0]!.body!), { recipient_id: USER });
    assert.equal(calls[1]!.method, 'POST');
    assert.equal(calls[1]!.path, `/channels/${dmChannelId}/messages`);
    const posted = JSON.parse(calls[1]!.body!) as { content: string; allowed_mentions: { parse: string[] } };
    assert.equal(posted.content.length, 1900);
    assert.deepEqual(posted.allowed_mentions, { parse: [] });
});
