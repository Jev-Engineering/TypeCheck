import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { DiscordRest } from '../server/discord.js';
import { Gateway, type GatewayOptions } from '../server/gateway.js';
import { AppError, type ImageMessage } from '../shared/domain.js';

const G = '100000000000000001';
const CHANNEL = '100000000000000002';
const BOT = '100000000000000003';
const MSG = '100000000000000004';
const USER = '100000000000000005';
const ATT = '100000000000000006';

class Socket extends EventTarget {
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    static latest: Socket;
    static instances: Socket[] = [];
    static onCreate?: (ws: Socket) => void;

    readonly url: string;
    readyState = Socket.OPEN;
    sent: any[] = [];
    closeCalls: { code?: number; reason?: string }[] = [];

    constructor(url: string) {
        super();
        this.url = url;
        Socket.latest = this;
        Socket.instances.push(this);
        Socket.onCreate?.(this);
    }

    send(s: string) {
        this.sent.push(JSON.parse(s));
    }

    close(code = 1000, reason = '') {
        this.closeCalls.push({ code, reason });
        if (this.readyState === Socket.CLOSED) return;
        this.readyState = Socket.CLOSED;
        const e = new Event('close');
        Object.assign(e, { code, reason });
        this.dispatchEvent(e);
    }

    emitClose(code: number, reason = '') {
        if (this.readyState === Socket.CLOSED) return;
        this.readyState = Socket.CLOSED;
        const e = new Event('close');
        Object.assign(e, { code, reason });
        this.dispatchEvent(e);
    }

    receive(p: unknown) {
        const e = new Event('message');
        Object.assign(e, { data: JSON.stringify(p) });
        this.dispatchEvent(e);
    }

    receiveRaw(data: string) {
        const e = new Event('message');
        Object.assign(e, { data });
        this.dispatchEvent(e);
    }
}

const tick = () => new Promise(r => setTimeout(r, 5));
const flush = () => new Promise<void>(r => setImmediate(r));

async function waitFor(predicate: () => boolean, limitMs = 1500): Promise<void> {
    const start = Date.now();
    while (!predicate()) {
        if (Date.now() - start > limitMs) {
            throw new Error('Timed out waiting for gateway test condition');
        }
        await flush();
    }
}

function installSocket(t: TestContext) {
    const original = globalThis.WebSocket;
    Socket.instances = [];
    Socket.onCreate = undefined;
    (globalThis as any).WebSocket = Socket;
    t.after(() => {
        Socket.onCreate = undefined;
        Socket.instances = [];
        (globalThis as any).WebSocket = original;
    });
}

function makeRest(overrides: Partial<Record<string, any>> = {}): DiscordRest & {
    gatewayCalls: number;
    currentMessageCalls: { channel: string; message: string }[];
} {
    const rest: any = {
        online: false,
        botId: BOT,
        gatewayCalls: 0,
        currentMessageCalls: [] as { channel: string; message: string }[],
        async request(path: string) {
            if (path === '/gateway/bot') {
                rest.gatewayCalls++;
                return {
                    url: 'wss://gateway.discord.gg',
                    session_start_limit: { remaining: 1000, reset_after: 1000 },
                };
            }
            throw new Error(`unexpected path: ${path}`);
        },
        async currentMessage(channel: string, message: string): Promise<ImageMessage> {
            rest.currentMessageCalls.push({ channel, message });
            return {
                guildId: G,
                channelId: channel,
                messageId: message,
                userId: USER,
                bot: false,
                webhook: false,
                content: 'refetched partial update',
                attachments: [],
            };
        },
        ...overrides,
    };
    return rest;
}

const FAST_OPTIONS: GatewayOptions = {
    helloTimeoutMs: 500,
    closeTimeoutMs: 100,
    identifyIntervalMs: 0,
    invalidSessionDelayMs: () => 0,
    backoffMs: () => 0,
};

async function harness(t: TestContext) {
    installSocket(t);
    const rest = { online: false, botId: BOT } as DiscordRest;
    const messages: ImageMessage[] = [];
    const errors: string[] = [];
    const gateway = new Gateway(rest, 'test-token', async m => { messages.push(m); }, e => errors.push(e), undefined, FAST_OPTIONS);
    const done = (gateway as unknown as { connect(url: string): Promise<void> }).connect('wss://gateway.discord.gg');
    const socket = Socket.latest;
    t.after(async () => {
        gateway.stop();
        await done;
    });
    socket.receive({ op: 10, d: { heartbeat_interval: 60000 } });
    await tick();
    return { gateway, socket, rest, messages, errors };
}

// ---------------------------------------------------------------------------
// Baseline direct protocol tests
// ---------------------------------------------------------------------------

test('Gateway HELLO requests guild messages and privileged message content', async t => {
    const { socket } = await harness(t);
    assert.equal(socket.sent[0].op, 2);
    assert.equal(socket.sent[0].d.intents, 1 | 512 | 32768);
});

test('Gateway READY reports online and server heartbeat carries last sequence', async t => {
    const { socket, rest } = await harness(t);
    socket.receive({ op: 0, s: 17, t: 'READY', d: { session_id: 'test', resume_gateway_url: 'wss://gateway.discord.gg' } });
    socket.receive({ op: 1 });
    await tick();
    assert.equal(rest.online, true);
    assert.deepEqual(socket.sent.at(-1), { op: 1, d: 17 });
});

test('Gateway rejects incomplete messages without inventing safe text', async t => {
    const { socket, messages } = await harness(t);
    socket.receive({ op: 0, s: 18, t: 'MESSAGE_CREATE', d: { guild_id: G, attachments: [], content: 'not inspected' } });
    await tick();
    assert.equal(messages.length, 0);
});

test('Gateway passes transient content and image metadata to privacy-preserving ingestion', async t => {
    const { socket, messages } = await harness(t);
    socket.receive({
        op: 0,
        s: 19,
        t: 'MESSAGE_CREATE',
        d: {
            guild_id: G,
            channel_id: CHANNEL,
            id: MSG,
            author: { id: USER, bot: false },
            content: 'not retained',
            attachments: [{ id: ATT, url: `https://cdn.discordapp.com/attachments/${CHANNEL}/${ATT}/test.png`, size: 100, content_type: 'image/png', filename: 'test.png' }],
        },
    });
    await tick();
    assert.equal(messages.length, 1);
    assert.equal(messages[0]!.content, 'not retained');
    assert.equal(messages[0]!.attachments.length, 1);
});

test('Gateway forwards complete text-only creates and edits; deletes do not enqueue evidence', async t => {
    const { socket, messages } = await harness(t);
    const d = { guild_id: G, channel_id: CHANNEL, id: MSG, author: { id: USER }, content: 'native text', attachments: [] };
    socket.receive({ op: 0, t: 'MESSAGE_CREATE', d });
    socket.receive({ op: 0, t: 'MESSAGE_UPDATE', d: { ...d, content: 'edited text' } });
    socket.receive({ op: 0, t: 'MESSAGE_DELETE', d });
    await tick();
    assert.deepEqual(messages.map(m => m.content), ['native text', 'edited text']);
});

// ---------------------------------------------------------------------------
// End-to-end Gateway.run() lifecycle tests
// ---------------------------------------------------------------------------

test('Gateway.run() completes HELLO -> IDENTIFY -> READY -> heartbeat ACK loop and detects zombie missed ACK', async t => {
    installSocket(t);
    const origRandom = Math.random;
    Math.random = () => 0.5;
    t.after(() => { Math.random = origRandom; });
    t.mock.timers.enable({ apis: ['setTimeout'] });

    const rest = makeRest();
    const errors: string[] = [];
    const gw = new Gateway(rest, 'bot-tok', async () => {}, e => errors.push(e), undefined, {
        ...FAST_OPTIONS,
        helloTimeoutMs: 5000,
        backoffMs: () => 50,
    });

    const runPromise = gw.run();
    t.after(async () => {
        gw.stop();
        t.mock.timers.runAll();
        await runPromise;
    });

    await waitFor(() => Socket.instances.length === 1);
    const ws1 = Socket.instances[0]!;
    assert.equal(ws1.url, 'wss://gateway.discord.gg/?v=10&encoding=json');

    // HELLO -> IDENTIFY -> READY
    ws1.receive({ op: 10, d: { heartbeat_interval: 1000 } });
    await waitFor(() => ws1.sent.some(m => m.op === 2));
    assert.equal(ws1.sent[0].op, 2);
    assert.equal(ws1.sent[0].d.token, 'bot-tok');

    ws1.receive({
        op: 0,
        s: 42,
        t: 'READY',
        d: { session_id: 'sess-1', resume_gateway_url: 'wss://gateway-us-east1.discord.gg' },
    });
    await flush();
    assert.equal(rest.online, true);

    // First heartbeat fires at jitter 0.5 * 1000 = 500ms; ACK keeps socket open
    t.mock.timers.tick(500);
    await flush();
    assert.deepEqual(ws1.sent.at(-1), { op: 1, d: 42 });
    ws1.receive({ op: 11 });
    await flush();
    assert.equal(ws1.readyState, Socket.OPEN);

    // Server-initiated op: 1 responds immediately and resets the 1000ms timer (no stale premature disconnect)
    t.mock.timers.tick(900);
    ws1.receive({ op: 1 });
    await flush();
    assert.deepEqual(ws1.sent.at(-1), { op: 1, d: 42 });
    // 500ms after server op: 1 (1400ms since first beat) the old timer must NOT have fired!
    t.mock.timers.tick(500);
    await flush();
    assert.equal(ws1.readyState, Socket.OPEN);
    // Acknowledge server-requested heartbeat
    ws1.receive({ op: 11 });
    await flush();

    // Next scheduled heartbeat goes out at +500ms (1000ms after server op: 1), then NO ACK -> zombie close at +1000ms
    t.mock.timers.tick(500);
    await flush();
    assert.equal(ws1.sent.filter(m => m.op === 1).length, 3);
    assert.equal(ws1.readyState, Socket.OPEN);

    t.mock.timers.tick(1000);
    await flush();
    assert.equal(ws1.readyState, Socket.CLOSED);
    assert.deepEqual(ws1.closeCalls.at(-1), { code: 4000, reason: 'heartbeat_ack_missing' });
    assert.equal(rest.online, false);

    // Reconnect fires after 50ms backoff using validated resume_gateway_url and sends RESUME (op 6)
    t.mock.timers.tick(50);
    await waitFor(() => Socket.instances.length === 2);
    const ws2 = Socket.instances[1]!;
    assert.equal(ws2.url, 'wss://gateway-us-east1.discord.gg/?v=10&encoding=json');
    ws2.receive({ op: 10, d: { heartbeat_interval: 1000 } });
    await waitFor(() => ws2.sent.some(m => m.op === 6));
    assert.deepEqual(ws2.sent[0], { op: 6, d: { token: 'bot-tok', session_id: 'sess-1', seq: 42 } });

    ws2.receive({ op: 0, s: 43, t: 'RESUMED', d: {} });
    await flush();
    assert.equal(rest.online, true);

    gw.stop();
    await runPromise;
    assert.equal(rest.online, false);
    assert.deepEqual(errors, []);
});

test('Gateway.run() validates resume_gateway_url, handles RECONNECT (op 7), and resets on INVALID_SESSION (op 9)', async t => {
    installSocket(t);
    const rest = makeRest();
    const errors: string[] = [];
    const gw = new Gateway(rest, 'bot-tok', async () => {}, e => errors.push(e), undefined, FAST_OPTIONS);

    const runPromise = gw.run();
    t.after(async () => {
        gw.stop();
        await runPromise;
    });

    // Connection 1: READY with an untrusted resume_gateway_url (must be ignored!)
    await waitFor(() => Socket.instances.length === 1);
    const ws1 = Socket.instances[0]!;
    ws1.receive({ op: 10, d: { heartbeat_interval: 60000 } });
    await waitFor(() => ws1.sent.some(m => m.op === 2));
    ws1.receive({
        op: 0,
        s: 7,
        t: 'READY',
        d: { session_id: 'sess-a', resume_gateway_url: 'wss://evil.example.com' },
    });
    await flush();
    assert.equal(rest.online, true);

    // Server sends RECONNECT (op 7) -> closes and reconnects with RESUME to safe /gateway/bot URL (not evil.example.com)
    ws1.receive({ op: 7 });
    await waitFor(() => Socket.instances.length === 2);
    const ws2 = Socket.instances[1]!;
    assert.equal(ws2.url, 'wss://gateway.discord.gg/?v=10&encoding=json');
    ws2.receive({ op: 10, d: { heartbeat_interval: 60000 } });
    await waitFor(() => ws2.sent.some(m => m.op === 6));
    assert.deepEqual(ws2.sent[0], { op: 6, d: { token: 'bot-tok', session_id: 'sess-a', seq: 7 } });

    // Server sends INVALID_SESSION (op 9, d: true) -> preserves session for another RESUME
    ws2.receive({ op: 0, s: 8, t: 'RESUMED', d: {} });
    await flush();
    ws2.receive({ op: 9, d: true });
    await waitFor(() => Socket.instances.length === 3);
    const ws3 = Socket.instances[2]!;
    ws3.receive({ op: 10, d: { heartbeat_interval: 60000 } });
    await waitFor(() => ws3.sent.some(m => m.op === 6));
    assert.deepEqual(ws3.sent[0], { op: 6, d: { token: 'bot-tok', session_id: 'sess-a', seq: 8 } });

    // Server sends INVALID_SESSION (op 9, d: false) -> clears session so connection 4 sends fresh IDENTIFY (op 2)
    ws3.receive({ op: 9, d: false });
    await waitFor(() => Socket.instances.length === 4);
    const ws4 = Socket.instances[3]!;
    ws4.receive({ op: 10, d: { heartbeat_interval: 60000 } });
    await waitFor(() => ws4.sent.some(m => m.op === 2));
    assert.equal(ws4.sent[0].op, 2);

    gw.stop();
    await runPromise;
    assert.deepEqual(errors, []);
});

test('Gateway.run() terminates cleanly on every fatal close code and discord_http_401 without reconnect loops', async t => {
    installSocket(t);

    for (const code of [4004, 4010, 4011, 4012, 4013, 4014]) {
        Socket.instances = [];
        const rest = makeRest();
        const errors: string[] = [];
        const gw = new Gateway(rest, 'bad-tok', async () => {}, e => errors.push(e), undefined, FAST_OPTIONS);
        Socket.onCreate = ws => {
            queueMicrotask(() => ws.emitClose(code, 'fatal'));
        };
        await gw.run();
        assert.equal(Socket.instances.length, 1, `code ${code} must not reconnect`);
        assert.deepEqual(errors, [`gateway_fatal_${code}`]);
        assert.equal(rest.online, false);
    }

    // discord_http_401 from /gateway/bot terminates immediately without opening WebSocket
    Socket.instances = [];
    const unauthRest = makeRest({
        async request() {
            unauthRest.gatewayCalls++;
            throw new AppError('discord_http_401', 401);
        },
    });
    const unauthErrors: string[] = [];
    const unauthGw = new Gateway(unauthRest, 'revoked-tok', async () => {}, e => unauthErrors.push(e), undefined, FAST_OPTIONS);
    await unauthGw.run();
    assert.equal(unauthRest.gatewayCalls, 1);
    assert.equal(Socket.instances.length, 0);
    assert.deepEqual(unauthErrors, ['discord_http_401']);
    assert.equal(unauthRest.online, false);
});

test('Gateway filters partial MESSAGE_UPDATE refetches, bounds concurrent event queue, and supports clean abortable stop()', async t => {
    installSocket(t);
    const rest = makeRest();
    const received: ImageMessage[] = [];
    const errors: string[] = [];
    const allowedChannels = new Set([CHANNEL]);

    let releaseHandler!: () => void;
    let holdFirst = true;
    const firstHold = new Promise<void>(r => { releaseHandler = r; });

    const gw = new Gateway(
        rest,
        'bot-tok',
        async m => {
            if (holdFirst && m.messageId === '200000000000000001') {
                await firstHold;
            }
            received.push(m);
        },
        e => errors.push(e),
        async (_guildId, channelId) => allowedChannels.has(channelId),
        {
            ...FAST_OPTIONS,
            maxConcurrentEvents: 1,
            maxQueuedEvents: 1,
            backoffMs: () => 60_000, // huge backoff to prove stop() aborts immediately
        },
    );

    const runPromise = gw.run();
    t.after(async () => {
        gw.stop();
        await runPromise;
    });

    await waitFor(() => Socket.instances.length === 1);
    const ws = Socket.instances[0]!;
    ws.receive({ op: 10, d: { heartbeat_interval: 60000 } });
    await waitFor(() => ws.sent.some(m => m.op === 2));
    ws.receive({ op: 0, s: 1, t: 'READY', d: { session_id: 's1', resume_gateway_url: 'wss://gateway.discord.gg' } });
    await flush();

    // 1. Partial MESSAGE_UPDATE in unmonitored channel is skipped without calling currentMessage()
    ws.receive({
        op: 0,
        s: 2,
        t: 'MESSAGE_UPDATE',
        d: { guild_id: G, channel_id: '100000000000000099', id: MSG, embeds: [{ title: 'ignored' }] },
    });
    await tick();
    assert.equal(rest.currentMessageCalls.length, 0);

    // 2. Partial embed-only MESSAGE_UPDATE (content omitted) in monitored channel calls currentMessage()
    ws.receive({
        op: 0,
        s: 3,
        t: 'MESSAGE_UPDATE',
        d: { guild_id: G, channel_id: CHANNEL, id: MSG, author: { id: USER }, attachments: [], embeds: [{ title: 'unfurl' }] },
    });
    await waitFor(() => received.length === 1);
    assert.equal(rest.currentMessageCalls.length, 1);
    assert.equal(received[0]!.content, 'refetched partial update');

    // 3. Bot's own messages are ignored
    ws.receive({
        op: 0,
        s: 4,
        t: 'MESSAGE_CREATE',
        d: { guild_id: G, channel_id: CHANNEL, id: '100000000000000090', author: { id: BOT, bot: true }, content: 'self', attachments: [] },
    });
    await tick();
    assert.equal(received.length, 1);

    // 4. Bounded concurrency (maxConcurrentEvents=1, maxQueuedEvents=1): 3rd event overflows cleanly
    for (const id of ['200000000000000001', '200000000000000002', '200000000000000003']) {
        ws.receive({
            op: 0,
            t: 'MESSAGE_CREATE',
            d: { guild_id: G, channel_id: CHANNEL, id, author: { id: USER }, content: id, attachments: [] },
        });
    }
    await waitFor(() => errors.includes('gateway_event_queue_full'));
    assert.equal(errors.filter(e => e === 'gateway_event_queue_full').length, 1);
    holdFirst = false;
    releaseHandler();
    await waitFor(() => received.length === 3);
    assert.deepEqual(received.slice(1).map(m => m.messageId), ['200000000000000001', '200000000000000002']);

    // 5. Force disconnect into 60s backoff, then stop() aborts the wait immediately
    ws.emitClose(1006, 'dropped');
    await tick();
    const stopStarted = Date.now();
    gw.stop();
    await runPromise;
    assert.ok(Date.now() - stopStarted < 500, 'stop() must cancel pending backoff timer immediately');
});

test('Gateway handles HELLO timeout and malformed protocol frames by reporting error and closing', async t => {
    installSocket(t);
    const rest = makeRest();
    const errors: string[] = [];
    const gw = new Gateway(rest, 'bot-tok', async () => {}, e => errors.push(e), undefined, {
        ...FAST_OPTIONS,
        helloTimeoutMs: 25,
    });

    const runPromise = gw.run();
    t.after(async () => {
        gw.stop();
        await runPromise;
    });

    // Connection 1 never receives HELLO -> helloTimeoutMs triggers gateway_hello_timeout
    await waitFor(() => errors.includes('gateway_hello_timeout'));
    assert.equal(Socket.instances[0]!.readyState, Socket.CLOSED);

    // Connection 2 receives invalid heartbeat_interval -> gateway_heartbeat_invalid & closes
    await waitFor(() => Socket.instances.length >= 2);
    Socket.instances[1]!.receive({ op: 10, d: { heartbeat_interval: 100 } });
    await waitFor(() => errors.includes('gateway_heartbeat_invalid'));

    // Connection 3 receives invalid JSON -> gateway_event_error & closes
    await waitFor(() => Socket.instances.length >= 3);
    Socket.instances[2]!.receiveRaw('{not-json');
    await waitFor(() => errors.includes('gateway_event_error'));

    gw.stop();
    await runPromise;
});
