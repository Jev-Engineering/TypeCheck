import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Gateway, watchesChannel, type GatewayDetail, type GatewayLimits } from '../server/gateway.js';
import { AppError } from '../shared/domain.js';
import type { DiscordRest } from '../server/discord.js';
import type { ImageMessage } from '../shared/domain.js';
class Socket extends EventTarget {
    static OPEN = 1;
    static latest: Socket;
    readyState = 1;
    sent: any[] = [];
    closeCode: number | undefined;
    constructor(readonly url: string) { super(); Socket.latest = this; }
    send(s: string) { this.sent.push(JSON.parse(s)); }
    close(code = 1000) { if (this.readyState === 3)
        return; this.readyState = 3; this.closeCode = code; const e = new Event('close'); Object.assign(e, { code }); this.dispatchEvent(e); }
    receive(p: unknown) { this.receiveRaw(JSON.stringify(p)); }
    receiveRaw(data: string) { const e = new Event('message'); Object.assign(e, { data }); this.dispatchEvent(e); }
}
const tick = () => new Promise(r => setTimeout(r, 5));
interface Options { rest?: object; eligible?: (guild: string, channel: string) => Promise<boolean>; limits?: Partial<GatewayLimits>; onMessage?: (m: ImageMessage) => Promise<void>; }
async function harness(t: any, opts: Options = {}) {
    const original = globalThis.WebSocket;
    (globalThis as any).WebSocket = Socket;
    const rest = { online: false, botId: '100000000000000003', ...opts.rest } as DiscordRest;
    const messages: ImageMessage[] = [];
    const errors: string[] = [];
    const reports: [string, GatewayDetail?][] = [];
    const gateway = new Gateway(rest, 'test-token', async (m) => { messages.push(m); await opts.onMessage?.(m); }, (e, d) => { errors.push(e); reports.push(d ? [e, d] : [e]); }, opts.eligible, opts.limits);
    const done = (gateway as unknown as {
        connect(url: string): Promise<void>;
    }).connect('wss://gateway.discord.gg');
    const socket = Socket.latest;
    t.after(async () => { gateway.stop(); await done; (globalThis as any).WebSocket = original; });
    socket.receive({ op: 10, d: { heartbeat_interval: 60000 } });
    await tick();
    return { gateway, socket, rest, messages, errors, reports };
}
test('Gateway HELLO requests guild messages and privileged message content', async (t) => { const { socket } = await harness(t); assert.equal(socket.sent[0].op, 2); assert.equal(socket.sent[0].d.intents, 1 | 512 | 32768); });
test('Gateway READY reports online and server heartbeat carries last sequence', async (t) => { const { socket, rest } = await harness(t); socket.receive({ op: 0, s: 17, t: 'READY', d: { session_id: 'test', resume_gateway_url: 'wss://gateway.discord.gg' } }); socket.receive({ op: 1 }); await tick(); assert.equal(rest.online, true); assert.deepEqual(socket.sent.at(-1), { op: 1, d: 17 }); });
test('Gateway rejects incomplete messages without inventing safe text', async (t) => { const { socket, messages } = await harness(t); socket.receive({ op: 0, s: 18, t: 'MESSAGE_CREATE', d: { guild_id: '100000000000000001', attachments: [], content: 'not inspected' } }); await tick(); assert.equal(messages.length, 0); });
test('Gateway passes transient content and image metadata to privacy-preserving ingestion', async (t) => { const { socket, messages } = await harness(t); socket.receive({ op: 0, s: 19, t: 'MESSAGE_CREATE', d: { guild_id: '100000000000000001', channel_id: '100000000000000002', id: '100000000000000004', author: { id: '100000000000000005', bot: false }, content: 'not retained', attachments: [{ id: '100000000000000006', url: 'https://cdn.discordapp.com/attachments/100000000000000002/100000000000000006/test.png', size: 100, content_type: 'image/png', filename: 'test.png' }] } }); await tick(); assert.equal(messages.length, 1); assert.equal(messages[0]!.content, 'not retained'); assert.equal(messages[0]!.attachments.length, 1); });

test('Gateway forwards complete text-only creates and edits; deletes do not enqueue evidence',async t=>{const {socket,messages}=await harness(t);const d={guild_id:'100000000000000001',channel_id:'100000000000000002',id:'100000000000000004',author:{id:'100000000000000005'},content:'native text',attachments:[]};socket.receive({op:0,t:'MESSAGE_CREATE',d});socket.receive({op:0,t:'MESSAGE_UPDATE',d:{...d,content:'edited text'}});socket.receive({op:0,t:'MESSAGE_DELETE',d});await tick();assert.deepEqual(messages.map(m=>m.content),['native text','edited text']);});

const ids = { guild: '100000000000000001', channel: '100000000000000002', message: '100000000000000004', author: '100000000000000005' };
const complete = (n: number) => ({ op: 0, t: 'MESSAGE_CREATE', d: { guild_id: ids.guild, channel_id: ids.channel, id: String(100000000000000100n + BigInt(n)), author: { id: ids.author }, content: 'text ' + n, attachments: [] } });
const flush = () => new Promise(r => setImmediate(r));
const heartbeats = (s: Socket) => s.sent.filter(p => p.op === 1).length;
// Deterministic clock: setTimeout is mocked and jitter is fixed at half the range.
function clocked(t: any, opts: { limits?: Partial<GatewayLimits>; socket?: typeof Socket } = {}) {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.mock.method(Math, 'random', () => 0.5);
    const original = globalThis.WebSocket;
    (globalThis as any).WebSocket = opts.socket ?? Socket;
    const errors: string[] = [];
    const reports: [string, GatewayDetail?][] = [];
    const gateway = new Gateway({ online: false, botId: ids.author } as DiscordRest, 'test-token', async () => { }, (e, d) => { errors.push(e); reports.push(d ? [e, d] : [e]); }, undefined, opts.limits);
    const done = (gateway as unknown as { connect(url: string): Promise<void> }).connect('wss://gateway.discord.gg');
    const socket = Socket.latest;
    t.after(async () => { gateway.stop(); t.mock.timers.tick(60000); await done; (globalThis as any).WebSocket = original; });
    return { gateway, socket, errors, reports, done };
}
test('Gateway server heartbeat request restarts the cycle instead of racing the scheduled beat', async t => {
    const { socket } = clocked(t);
    socket.receive({ op: 10, d: { heartbeat_interval: 1000 } });
    t.mock.timers.tick(500);
    assert.equal(heartbeats(socket), 1);
    socket.receive({ op: 11 });
    t.mock.timers.tick(900);
    socket.receive({ op: 1 });
    assert.equal(heartbeats(socket), 2);
    // The beat scheduled before the server's request would have fired here and seen an unacknowledged heartbeat.
    t.mock.timers.tick(100);
    assert.equal(socket.readyState, 1);
    socket.receive({ op: 11 });
    t.mock.timers.tick(900);
    assert.equal(heartbeats(socket), 3);
    assert.equal(socket.readyState, 1);
});
test('Gateway closes a zombie connection when a heartbeat goes unacknowledged', async t => {
    const { socket, done } = clocked(t);
    socket.receive({ op: 10, d: { heartbeat_interval: 1000 } });
    t.mock.timers.tick(500);
    t.mock.timers.tick(1000);
    assert.equal(socket.closeCode, 4000);
    await done;
});
test('Gateway gives up on a connection that never sends HELLO', async t => {
    const { socket, errors, done } = clocked(t);
    t.mock.timers.tick(19999);
    assert.equal(socket.readyState, 1);
    t.mock.timers.tick(1);
    assert.equal(socket.closeCode, 4000);
    assert.deepEqual(errors, ['gateway_hello_timeout']);
    await done;
});
class HalfOpen extends Socket { close(code = 1000) { this.closeCode = code; } }
test('Gateway settles even when a half-open socket never reports its close', async t => {
    const { socket, errors, done } = clocked(t, { socket: HalfOpen });
    socket.receive({ op: 10, d: { heartbeat_interval: 1000 } });
    t.mock.timers.tick(500);
    t.mock.timers.tick(1000);
    assert.equal(socket.closeCode, 4000);
    let settled = false;
    void done.then(() => { settled = true; });
    await flush();
    assert.equal(settled, false);
    t.mock.timers.tick(5000);
    await done;
    assert.deepEqual(errors, ['gateway_close_timeout']);
});
test('Gateway closes the socket on protocol errors instead of leaving it open', async t => {
    for (const [frame, code] of [['not json', 'gateway_payload_invalid'], ['null', 'gateway_payload_invalid'], [JSON.stringify({ op: 10, d: { heartbeat_interval: 5 } }), 'gateway_heartbeat_invalid'], ['"' + 'x'.repeat(8 * 1024 * 1024) + '"', 'gateway_payload_limit']] as const) {
        await t.test(code, async (t: any) => {
            const { socket, errors, done } = clocked(t);
            socket.receiveRaw(frame);
            assert.equal(socket.closeCode, 4000);
            assert.deepEqual(errors, [code]);
            await done;
        });
    }
});
test('Gateway treats sharding and API-version close codes as fatal', async () => {
    const original = globalThis.WebSocket;
    (globalThis as any).WebSocket = Socket;
    try {
        for (const code of [4004, 4010, 4011, 4012, 4013, 4014]) {
            const gateway = new Gateway({ online: false, botId: ids.author } as DiscordRest, 'test-token', async () => { }, () => { });
            const done = (gateway as unknown as { connect(url: string): Promise<void> }).connect('wss://gateway.discord.gg');
            Socket.latest.close(code);
            await assert.rejects(done, (e: unknown) => e instanceof AppError && e.code === `gateway_fatal_${code}`);
        }
    }
    finally { (globalThis as any).WebSocket = original; }
});
test('Gateway answers a heartbeat request that arrives before HELLO', async t => {
    const { socket } = clocked(t);
    socket.receive({ op: 1 });
    assert.deepEqual(socket.sent, [{ op: 1, d: null }]);
});

// Gateway.run(): the reconnect loop around connect().
function looped(t: any, gatewayBot: () => Promise<any>, clock = false) {
    if (clock) {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        t.mock.method(Math, 'random', () => 0.5);
    }
    const original = globalThis.WebSocket;
    (globalThis as any).WebSocket = Socket;
    const sockets: Socket[] = [];
    const Tracked = class extends Socket { constructor(url: string) { super(url); sockets.push(this); } };
    (globalThis as any).WebSocket = Tracked;
    let requests = 0;
    const rest = { online: false, botId: ids.author, request: async (path: string) => { assert.equal(path, '/gateway/bot'); requests++; return gatewayBot(); } } as unknown as DiscordRest;
    const errors: string[] = [];
    const reports: [string, GatewayDetail?][] = [];
    const gateway = new Gateway(rest, 'test-token', async () => { }, (e, d) => { errors.push(e); reports.push(d ? [e, d] : [e]); });
    const running = gateway.run();
    t.after(async () => { gateway.stop(); if (clock) t.mock.timers.tick(60000); await running; (globalThis as any).WebSocket = original; });
    return { gateway, running, sockets, errors, reports, rest, requests: () => requests };
}
const bot = { url: 'wss://gateway.discord.gg' };
test('Gateway.run stops on an invalid bot token instead of looping', async t => {
    const { running, errors, requests } = looped(t, async () => { throw new AppError('discord_http_401', 401); });
    await running;
    assert.deepEqual(errors, ['discord_http_401']);
    assert.equal(requests(), 1);
});
test('Gateway.run stops on a fatal sharding close code', async t => {
    const { running, sockets, errors } = looped(t, async () => bot);
    await flush();
    sockets[0]!.close(4011);
    await running;
    assert.deepEqual(errors, ['gateway_fatal_4011']);
});
test('Gateway.stop ends a pending reconnect backoff at once', async t => {
    const { gateway, running, errors } = looped(t, async () => { throw new Error('offline'); });
    await flush();
    assert.deepEqual(errors, ['gateway_connection_failed']);
    const started = Date.now();
    gateway.stop();
    await running;
    assert.ok(Date.now() - started < 500);
});
test('Gateway.stop ends a session-start-limit wait at once', async t => {
    const { gateway, running, requests } = looped(t, async () => ({ ...bot, session_start_limit: { remaining: 0, reset_after: 3600000 } }));
    await flush();
    assert.equal(requests(), 1);
    const started = Date.now();
    gateway.stop();
    await running;
    assert.ok(Date.now() - started < 500);
});
test('Gateway.run backs off on a malformed session-start reset instead of spinning', async t => {
    const { errors, requests } = looped(t, async () => ({ ...bot, session_start_limit: { remaining: 0, reset_after: 'soon' } }));
    await new Promise(r => setTimeout(r, 50));
    assert.equal(requests(), 1);
    assert.deepEqual(errors, ['gateway_session_limit_invalid']);
});
test('Gateway.run ignores an invalid resume_gateway_url and resumes through the gateway URL', async t => {
    const { sockets, errors } = looped(t, async () => bot, true);
    await flush();
    sockets[0]!.receive({ op: 10, d: { heartbeat_interval: 60000 } });
    sockets[0]!.receive({ op: 0, s: 1, t: 'READY', d: { session_id: 'session', resume_gateway_url: 'wss://attacker.example' } });
    assert.deepEqual(errors, ['gateway_resume_url_invalid']);
    t.mock.timers.tick(1);
    sockets[0]!.close(1001);
    await flush();
    t.mock.timers.tick(31000);
    await flush();
    assert.equal(sockets.length, 2);
    assert.equal(new URL(sockets[1]!.url).hostname, 'gateway.discord.gg');
    sockets[1]!.receive({ op: 10, d: { heartbeat_interval: 60000 } });
    assert.deepEqual(sockets[1]!.sent[0], { op: 6, d: { token: 'test-token', session_id: 'session', seq: 1 } });
});
test('Gateway.run abandons a dead resume URL after repeated failures, reports it and identifies again', async t => {
    const { sockets, errors } = looped(t, async () => bot, true);
    await flush();
    sockets[0]!.receive({ op: 10, d: { heartbeat_interval: 60000 } });
    t.mock.timers.tick(1);
    sockets[0]!.receive({ op: 0, s: 1, t: 'READY', d: { session_id: 'session', resume_gateway_url: 'wss://resume.discord.gg' } });
    for (let i = 0; i < 4; i++) {
        sockets.at(-1)!.close(1006);
        await flush();
        // Only the third failed resume gives the session up, and it says so: the outage window is not replayed.
        assert.deepEqual(errors, i < 3 ? [] : ['gateway_resume_abandoned']);
        t.mock.timers.tick(31000);
        await flush();
    }
    assert.deepEqual(sockets.map(s => new URL(s.url).hostname), ['gateway.discord.gg', 'resume.discord.gg', 'resume.discord.gg', 'resume.discord.gg', 'gateway.discord.gg']);
    sockets[4]!.receive({ op: 10, d: { heartbeat_interval: 60000 } });
    // IDENTIFY keeps its 5.5 s spacing from the first session.
    t.mock.timers.tick(5500);
    await flush();
    assert.equal(sockets[4]!.sent[0].op, 2);
});

test('Gateway refetches partial edits only for watched channels with valid ids', async t => {
    const fetched: string[] = [];
    const rest = { currentMessage: async (channel: string, id: string) => { fetched.push(channel); return { guildId: ids.guild, channelId: channel, messageId: id, userId: ids.author, bot: false, webhook: false, attachments: [], content: 'unfurled' }; } };
    const { socket, messages, errors } = await harness(t, { rest, eligible: async (_g, channel) => channel === ids.channel });
    socket.receive({ op: 0, t: 'MESSAGE_UPDATE', d: { guild_id: ids.guild, channel_id: '100000000000000009', id: ids.message } });
    socket.receive({ op: 0, t: 'MESSAGE_UPDATE', d: { guild_id: ids.guild, channel_id: ids.channel, id: ids.message } });
    socket.receive({ op: 0, t: 'MESSAGE_UPDATE', d: { guild_id: ids.guild, channel_id: ids.channel, id: '../../users/@me' } });
    socket.receive({ op: 0, t: 'MESSAGE_UPDATE', d: { guild_id: ids.guild, channel_id: ids.channel, id: ids.message, author: { id: '100000000000000003' } } });
    await tick();
    assert.deepEqual(fetched, [ids.channel]);
    assert.deepEqual(messages.map(m => m.content), ['unfurled']);
    assert.deepEqual(errors, ['gateway_message_invalid']);
});
test('Gateway bounds concurrent ingestion and reports overflow', async t => {
    const releases: (() => void)[] = [];
    let running = 0, peak = 0;
    const onMessage = () => new Promise<void>(r => { running++; peak = Math.max(peak, running); releases.push(() => { running--; r(); }); });
    const { socket, messages, errors, reports } = await harness(t, { onMessage, limits: { active: 2, backlog: 3, overflowMs: 20 } });
    for (let i = 0; i < 10; i++) socket.receive(complete(i));
    await tick();
    assert.equal(messages.length, 2);
    assert.deepEqual(errors, []);
    await new Promise(r => setTimeout(r, 40));
    assert.deepEqual(reports, [['gateway_ingest_overflow', { count: 5, guild: ids.guild }]]);
    while (messages.length < 5 || releases.length) { releases.shift()?.(); await tick(); }
    assert.equal(messages.length, 5);
    assert.equal(peak, 2);
});
const inGuild = (guild: string, n: number) => { const p = complete(n); return { ...p, d: { ...p.d, guild_id: guild } }; };
test('Gateway aggregates dropped events per guild with a bounded number of guilds', async t => {
    const { socket, errors, reports } = await harness(t, { onMessage: () => new Promise<void>(() => { }), limits: { active: 1, backlog: 1, overflowMs: 20, overflowGuilds: 2 } });
    const [a, b, c, d] = ['100000000000000011', '100000000000000012', '100000000000000013', '100000000000000014'];
    // One running, one queued; everything after is dropped.
    socket.receive(inGuild(a, 0));
    socket.receive(inGuild(a, 1));
    for (const [n, guild] of [a, a, a, b, b, c, d, 'not-a-guild'].entries())
        socket.receive(inGuild(guild, n + 2));
    await tick();
    assert.deepEqual(errors, []);
    await new Promise(r => setTimeout(r, 40));
    // Guilds past the cap, and ids that are not snowflakes, are counted without a guild.
    assert.deepEqual(reports, [['gateway_ingest_overflow', { count: 3, guild: a }], ['gateway_ingest_overflow', { count: 2, guild: b }], ['gateway_ingest_overflow', { count: 3 }]]);
    // A later drop starts a new window.
    socket.receive(inGuild(c, 20));
    await new Promise(r => setTimeout(r, 40));
    assert.deepEqual(reports.at(-1), ['gateway_ingest_overflow', { count: 1, guild: c }]);
    assert.equal(reports.length, 4);
});
test('Gateway.stop reports pending overflow and the queued events it discards', async t => {
    const { gateway, socket, reports } = await harness(t, { onMessage: () => new Promise<void>(() => { }), limits: { active: 1, backlog: 2 } });
    for (let i = 0; i < 5; i++) socket.receive(complete(i));
    await tick();
    assert.deepEqual(reports, []);
    gateway.stop();
    assert.deepEqual(reports, [['gateway_ingest_overflow', { count: 2, guild: ids.guild }], ['gateway_ingest_discarded', { count: 2 }]]);
    gateway.stop();
    assert.equal(reports.length, 2);
});
test('Gateway reports a session Discord invalidates without resume, not a resumable one', async t => {
    for (const [name, frames, expected] of [
        ['op 9 d:false after READY', [{ op: 9, d: false }], ['gateway_session_invalidated']],
        ['op 9 d:true after READY', [{ op: 9, d: true }], []],
    ] as const) {
        await t.test(name, async (t: any) => {
            const { socket, errors } = clocked(t);
            socket.receive({ op: 10, d: { heartbeat_interval: 60000 } });
            t.mock.timers.tick(1);
            socket.receive({ op: 0, s: 1, t: 'READY', d: { session_id: 'session', resume_gateway_url: 'wss://resume.discord.gg' } });
            for (const f of frames) socket.receive(f);
            assert.deepEqual(errors, expected);
        });
    }
    await t.test('op 9 d:false with no session', async (t: any) => {
        const { socket, errors } = clocked(t);
        socket.receive({ op: 9, d: false });
        assert.deepEqual(errors, []);
    });
});
test('Gateway reports a session reset by close codes 4007 and 4009 and identifies again', async t => {
    for (const code of [4007, 4009]) {
        await t.test(String(code), async (t: any) => {
            const { sockets, reports } = looped(t, async () => bot, true);
            await flush();
            sockets[0]!.receive({ op: 10, d: { heartbeat_interval: 60000 } });
            t.mock.timers.tick(1);
            sockets[0]!.receive({ op: 0, s: 1, t: 'READY', d: { session_id: 'session', resume_gateway_url: 'wss://resume.discord.gg' } });
            sockets[0]!.close(code);
            await flush();
            assert.deepEqual(reports, [['gateway_session_reset', { close: code }]]);
            t.mock.timers.tick(31000);
            await flush();
            assert.equal(new URL(sockets[1]!.url).hostname, 'gateway.discord.gg');
        });
    }
    await t.test('4009 before READY', async (t: any) => {
        const { sockets, errors } = looped(t, async () => bot, true);
        await flush();
        sockets[0]!.close(4009);
        await flush();
        assert.deepEqual(errors, []);
    });
});
test('Gateway control frames are handled while ingestion is saturated', async t => {
    const { socket } = await harness(t, { onMessage: () => new Promise<void>(() => { }), limits: { active: 1 } });
    socket.receive(complete(1));
    socket.receive({ op: 0, s: 30, t: 'MESSAGE_DELETE', d: {} });
    socket.receive({ op: 1 });
    assert.deepEqual(socket.sent.at(-1), { op: 1, d: 30 });
});
test('watchesChannel follows monitoring and channel exclusions', () => {
    const s = { monitoring: true, channels: [ids.channel], excludedChannels: [] as string[] };
    assert.equal(watchesChannel(s, ids.channel), true);
    assert.equal(watchesChannel(s, '100000000000000009'), false);
    assert.equal(watchesChannel({ ...s, excludedChannels: [ids.channel] }, ids.channel), false);
    assert.equal(watchesChannel({ ...s, monitoring: false }, ids.channel), false);
});
