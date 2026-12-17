import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Gateway, type GatewayOptions } from '../server/gateway.js';
import type { DiscordRest } from '../server/discord.js';
import { AppError, type ImageMessage } from '../shared/domain.js';

class MockSocket extends EventTarget {
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    static instances: MockSocket[] = [];
    static onCreate?: (ws: MockSocket) => void;

    readonly url: string;
    readyState = MockSocket.OPEN;
    sent: any[] = [];
    closeCalls: { code?: number; reason?: string }[] = [];
    halfOpen = false;

    constructor(url: string) {
        super();
        this.url = url;
        MockSocket.instances.push(this);
        MockSocket.onCreate?.(this);
    }

    send(s: string) {
        this.sent.push(JSON.parse(s));
    }

    close(code?: number, reason?: string) {
        this.closeCalls.push({ code, reason });
        if (this.readyState === MockSocket.CLOSED) return;
        if (this.halfOpen) {
            this.readyState = MockSocket.CLOSING;
            return;
        }
        this.readyState = MockSocket.CLOSED;
        const e = new Event('close');
        Object.assign(e, { code: code ?? 1000, reason: reason ?? '' });
        this.dispatchEvent(e);
    }

    emitClose(code: number, reason = '') {
        if (this.readyState === MockSocket.CLOSED) return;
        this.readyState = MockSocket.CLOSED;
        const e = new Event('close');
        Object.assign(e, { code, reason });
        this.dispatchEvent(e);
    }

    emitError() {
        this.dispatchEvent(new Event('error'));
    }

    receive(payload: unknown) {
        const e = new Event('message');
        Object.assign(e, { data: JSON.stringify(payload) });
        this.dispatchEvent(e);
    }

    receiveRaw(data: unknown) {
        const e = new Event('message');
        Object.assign(e, { data });
        this.dispatchEvent(e);
    }
}

const delay = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

function installMockWebSocket(t: any) {
    const original = globalThis.WebSocket;
    MockSocket.instances = [];
    MockSocket.onCreate = undefined;
    (globalThis as any).WebSocket = MockSocket;
    t.after(() => {
        MockSocket.onCreate = undefined;
        MockSocket.instances = [];
        (globalThis as any).WebSocket = original;
    });
}

function makeRest(overrides: Partial<Record<string, any>> = {}): DiscordRest & {
    gatewayCalls: number;
    currentMessageCalls: { channel: string; message: string }[];
} {
    const rest: any = {
        online: false,
        botId: '100000000000000003',
        gatewayCalls: 0,
        currentMessageCalls: [] as { channel: string; message: string }[],
        async request(path: string) {
            if (path === '/gateway/bot') {
                rest.gatewayCalls++;
                return {
                    url: 'wss://gateway.discord.gg',
                    session_start_limit: { remaining: 1000, reset_after: 10000 },
                };
            }
            throw new Error(`unexpected path: ${path}`);
        },
        async currentMessage(channel: string, message: string): Promise<ImageMessage> {
            rest.currentMessageCalls.push({ channel, message });
            return {
                guildId: '100000000000000001',
                channelId: channel,
                messageId: message,
                userId: '100000000000000005',
                bot: false,
                webhook: false,
                content: 'refetched',
                attachments: [],
            };
        },
        ...overrides,
    };
    return rest;
}

function createDirectGateway(
    t: any,
    restOverrides: Partial<Record<string, any>> = {},
    shouldFetchPartial?: (guildId: string, channelId: string) => Promise<boolean>,
    options?: GatewayOptions,
    onMessage?: (m: ImageMessage) => Promise<void>,
) {
    installMockWebSocket(t);
    const rest = makeRest(restOverrides);
    const messages: ImageMessage[] = [];
    const errors: string[] = [];
    const gateway = new Gateway(
        rest,
        'test-token',
        onMessage ?? (async m => { messages.push(m); }),
        code => errors.push(code),
        shouldFetchPartial,
        options,
    );
    const done = (gateway as unknown as { connect(url: string): Promise<void> }).connect('wss://gateway.discord.gg');
    const socket = MockSocket.instances.at(-1)!;
    t.after(async () => {
        gateway.stop();
        await done.catch(() => {});
    });
    return { gateway, socket, rest, messages, errors, done };
}

test('op: 1 immediate heartbeat resets periodic timer and does not race awaitingAck', async (t) => {
    const origRandom = Math.random;
    Math.random = () => 0.015; // initial jitter = 15ms on 1000ms interval
    t.after(() => { Math.random = origRandom; });

    const { socket, rest } = createDirectGateway(t);
    socket.receive({ op: 10, d: { heartbeat_interval: 1000 } });
    socket.receive({ op: 0, s: 42, t: 'READY', d: { session_id: 's-1', resume_gateway_url: 'wss://gateway.discord.gg' } });
    await delay(2);

    // Server demands immediate heartbeat right before the 15ms jittered beat would fire
    socket.receive({ op: 1 });
    await delay(2);
    assert.deepEqual(socket.sent.at(-1), { op: 1, d: 42 });

    // Wait well past the original 15ms jitter timer without sending op: 11 yet
    await delay(80);
    assert.equal(socket.closeCalls.length, 0, 'op: 1 must not trigger premature 4000 heartbeat_ack_missing');
    assert.equal(socket.readyState, MockSocket.OPEN);
    assert.equal(rest.online, true);

    // ACK arrives later; session remains healthy
    socket.receive({ op: 11 });
    await delay(10);
    assert.equal(socket.closeCalls.length, 0);
    assert.equal(rest.online, true);
});

test('connect/HELLO timeout closes hung socket, reports gateway_hello_timeout, and run() reconnects', async (t) => {
    installMockWebSocket(t);
    const rest = makeRest();
    const errors: string[] = [];
    const gateway = new Gateway(
        rest,
        'test-token',
        async () => {},
        code => errors.push(code),
        undefined,
        { helloTimeoutMs: 40, closeTimeoutMs: 30, backoffMs: () => 5, identifyIntervalMs: 0 },
    );

    let secondOnlineResolve!: () => void;
    const secondOnline = new Promise<void>(r => { secondOnlineResolve = r; });

    MockSocket.onCreate = ws => {
        if (MockSocket.instances.length === 1) {
            // Hang without HELLO and simulate half-open close as well
            ws.halfOpen = true;
            return;
        }
        queueMicrotask(() => {
            ws.receive({ op: 10, d: { heartbeat_interval: 60000 } });
            ws.receive({ op: 0, s: 1, t: 'READY', d: { session_id: 'ok', resume_gateway_url: 'wss://gateway.discord.gg' } });
            secondOnlineResolve();
        });
    };

    const runPromise = gateway.run();
    t.after(async () => {
        gateway.stop();
        await runPromise;
    });

    await secondOnline;
    await delay(5);
    assert.ok(errors.includes('gateway_hello_timeout'));
    assert.equal(MockSocket.instances.length, 2);
    assert.deepEqual(MockSocket.instances[0]!.closeCalls[0], { code: 4000, reason: 'hello_timeout' });
    assert.equal(rest.online, true);

    gateway.stop();
    await runPromise;
});

test('protocol errors close WebSocket instead of leaving dead socket open', async (t) => {
    const cases: { name: string; send: (ws: MockSocket) => void; expectedError: string }[] = [
        {
            name: 'JSON.parse SyntaxError',
            send: ws => ws.receiveRaw('{broken-json'),
            expectedError: 'gateway_event_error',
        },
        {
            name: 'gateway_heartbeat_invalid (interval < 1000)',
            send: ws => ws.receive({ op: 10, d: { heartbeat_interval: 500 } }),
            expectedError: 'gateway_heartbeat_invalid',
        },
        {
            name: 'gateway_heartbeat_invalid (missing d)',
            send: ws => ws.receive({ op: 10 }),
            expectedError: 'gateway_heartbeat_invalid',
        },
        {
            name: 'gateway_payload_limit (> 8 MiB)',
            send: ws => ws.receiveRaw('a'.repeat(8 * 1024 * 1024 + 1)),
            expectedError: 'gateway_payload_limit',
        },
        {
            name: 'gateway_payload_invalid (non-object JSON)',
            send: ws => ws.receiveRaw('null'),
            expectedError: 'gateway_payload_invalid',
        },
    ];

    for (const c of cases) {
        await t.test(c.name, async (st) => {
            const { socket, errors, done } = createDirectGateway(st, {}, undefined, { helloTimeoutMs: 5000, closeTimeoutMs: 50 });
            c.send(socket);
            await done;
            assert.ok(errors.includes(c.expectedError), `expected ${c.expectedError}, got ${JSON.stringify(errors)}`);
            assert.equal(socket.readyState, MockSocket.CLOSED);
            assert.deepEqual(socket.closeCalls[0], { code: 4000, reason: 'gateway_protocol_error' });
        });
    }
});

test('half-open heartbeat_ack_missing close timeout settles connect() and triggers run() reconnect', async (t) => {
    const origRandom = Math.random;
    Math.random = () => 0.01; // first beat at 10ms, second (missing ACK) at 1010ms
    t.after(() => { Math.random = origRandom; });

    installMockWebSocket(t);
    const rest = makeRest();
    const gateway = new Gateway(
        rest,
        'test-token',
        async () => {},
        () => {},
        undefined,
        { helloTimeoutMs: 5000, closeTimeoutMs: 40, backoffMs: () => 5, identifyIntervalMs: 0 },
    );

    let reconnectedResolve!: () => void;
    const reconnected = new Promise<void>(r => { reconnectedResolve = r; });

    MockSocket.onCreate = ws => {
        if (MockSocket.instances.length === 1) {
            ws.halfOpen = true;
            queueMicrotask(() => {
                ws.receive({ op: 10, d: { heartbeat_interval: 1000 } });
                ws.receive({ op: 0, s: 5, t: 'READY', d: { session_id: 'sess-1', resume_gateway_url: 'wss://resume.discord.gg' } });
            });
            return;
        }
        queueMicrotask(() => {
            ws.receive({ op: 10, d: { heartbeat_interval: 60000 } });
            ws.receive({ op: 0, t: 'RESUMED', d: {} });
            reconnectedResolve();
        });
    };

    const runPromise = gateway.run();
    t.after(async () => {
        gateway.stop();
        await runPromise;
    });

    await reconnected;
    await delay(5);
    assert.equal(MockSocket.instances.length, 2);
    assert.deepEqual(MockSocket.instances[0]!.closeCalls[0], { code: 4000, reason: 'heartbeat_ack_missing' });
    assert.equal(MockSocket.instances[0]!.readyState, MockSocket.CLOSING);
    assert.equal(MockSocket.instances[1]!.sent[0].op, 6); // RESUME after healthy session dropped
    assert.equal(rest.online, true);

    gateway.stop();
    await runPromise;
});

test('stop() on half-open socket finishes within closeTimeoutMs instead of hanging', async (t) => {
    installMockWebSocket(t);
    const rest = makeRest();
    const gateway = new Gateway(
        rest,
        'test-token',
        async () => {},
        () => {},
        undefined,
        { closeTimeoutMs: 40, backoffMs: () => 5, identifyIntervalMs: 0 },
    );

    let readyResolve!: () => void;
    const ready = new Promise<void>(r => { readyResolve = r; });

    MockSocket.onCreate = ws => {
        ws.halfOpen = true;
        queueMicrotask(() => {
            ws.receive({ op: 10, d: { heartbeat_interval: 60000 } });
            ws.receive({ op: 0, s: 1, t: 'READY', d: { session_id: 's', resume_gateway_url: 'wss://gateway.discord.gg' } });
            readyResolve();
        });
    };

    const runPromise = gateway.run();
    await ready;
    await delay(5);

    const start = Date.now();
    gateway.stop();
    await runPromise;
    const elapsed = Date.now() - start;

    assert.ok(elapsed < 500, `stop() took too long on half-open socket: ${elapsed}ms`);
    assert.equal(rest.online, false);
    assert.deepEqual(MockSocket.instances[0]!.closeCalls[0], { code: 1000, reason: undefined });
});

test('invalid resume_gateway_url in READY is ignored and reconnect uses /gateway/bot url', async (t) => {
    installMockWebSocket(t);
    const rest = makeRest();
    const errors: string[] = [];
    const gateway = new Gateway(
        rest,
        'test-token',
        async () => {},
        code => errors.push(code),
        undefined,
        { backoffMs: () => 5, identifyIntervalMs: 0 },
    );

    let secondResolve!: () => void;
    const secondReady = new Promise<void>(r => { secondResolve = r; });

    MockSocket.onCreate = ws => {
        if (MockSocket.instances.length === 1) {
            queueMicrotask(() => {
                ws.receive({ op: 10, d: { heartbeat_interval: 60000 } });
                ws.receive({ op: 0, s: 10, t: 'READY', d: { session_id: 's-valid', resume_gateway_url: 'wss://evil-discord.gg' } });
                setTimeout(() => ws.emitClose(1006), 5);
            });
            return;
        }
        queueMicrotask(() => {
            ws.receive({ op: 10, d: { heartbeat_interval: 60000 } });
            ws.receive({ op: 0, t: 'RESUMED', d: {} });
            secondResolve();
        });
    };

    const runPromise = gateway.run();
    t.after(async () => {
        gateway.stop();
        await runPromise;
    });

    await secondReady;
    await delay(5);
    assert.equal(errors.length, 0);
    assert.equal(MockSocket.instances.length, 2);
    assert.equal(MockSocket.instances[1]!.url, 'wss://gateway.discord.gg/?v=10&encoding=json');
    assert.equal(MockSocket.instances[1]!.sent[0].op, 6);

    gateway.stop();
    await runPromise;
});

test('dead resumeURL clears sessionId/sequence/resumeURL after failed resume and falls back to fresh IDENTIFY', async (t) => {
    installMockWebSocket(t);
    const rest = makeRest();
    const errors: string[] = [];
    const gateway = new Gateway(
        rest,
        'test-token',
        async () => {},
        code => errors.push(code),
        undefined,
        { backoffMs: () => 5, identifyIntervalMs: 0 },
    );

    let thirdOnlineResolve!: () => void;
    const thirdOnline = new Promise<void>(r => { thirdOnlineResolve = r; });

    MockSocket.onCreate = ws => {
        const idx = MockSocket.instances.length;
        if (idx === 1) {
            queueMicrotask(() => {
                ws.receive({ op: 10, d: { heartbeat_interval: 60000 } });
                ws.receive({ op: 0, s: 9, t: 'READY', d: { session_id: 'sess-dead', resume_gateway_url: 'wss://resume-dead.discord.gg' } });
                setTimeout(() => ws.emitClose(1006), 5);
            });
        } else if (idx === 2) {
            // Resume host is dead and closes before RESUMED
            queueMicrotask(() => {
                ws.emitError();
                ws.emitClose(1006);
            });
        } else if (idx === 3) {
            queueMicrotask(() => {
                ws.receive({ op: 10, d: { heartbeat_interval: 60000 } });
                setTimeout(() => {
                    ws.receive({ op: 0, s: 1, t: 'READY', d: { session_id: 'sess-fresh', resume_gateway_url: 'wss://resume-fresh.discord.gg' } });
                    thirdOnlineResolve();
                }, 5);
            });
        }
    };

    const runPromise = gateway.run();
    t.after(async () => {
        gateway.stop();
        await runPromise;
    });

    await thirdOnline;
    await delay(5);

    assert.equal(MockSocket.instances.length, 3);
    assert.equal(MockSocket.instances[0]!.url, 'wss://gateway.discord.gg/?v=10&encoding=json');
    assert.equal(MockSocket.instances[0]!.sent[0].op, 2); // initial IDENTIFY
    assert.equal(MockSocket.instances[1]!.url, 'wss://resume-dead.discord.gg/?v=10&encoding=json'); // attempted dead resumeURL
    assert.equal(MockSocket.instances[2]!.url, 'wss://gateway.discord.gg/?v=10&encoding=json'); // fell back to /gateway/bot
    assert.equal(MockSocket.instances[2]!.sent[0].op, 2); // fresh IDENTIFY, not RESUME
    assert.equal(rest.online, true);

    gateway.stop();
    await runPromise;
});

test('fatal close codes (4004, 4010, 4011, 4012, 4013, 4014) exit Gateway.run() without reconnecting', async (t) => {
    for (const code of [4004, 4010, 4011, 4012, 4013, 4014]) {
        await t.test(`fatal close code ${code}`, async (st) => {
            installMockWebSocket(st);
            const rest = makeRest();
            const errors: string[] = [];
            const gateway = new Gateway(
                rest,
                'test-token',
                async () => {},
                c => errors.push(c),
                undefined,
                { backoffMs: () => 5, identifyIntervalMs: 0 },
            );

            MockSocket.onCreate = ws => {
                queueMicrotask(() => ws.emitClose(code));
            };

            await gateway.run();
            assert.equal(MockSocket.instances.length, 1);
            assert.deepEqual(errors, [`gateway_fatal_${code}`]);
            assert.equal(rest.online, false);
        });
    }
});

test('REST discord_http_401 on /gateway/bot exits Gateway.run() immediately as fatal', async (t) => {
    installMockWebSocket(t);
    const rest = makeRest({
        async request(path: string) {
            if (path === '/gateway/bot') {
                rest.gatewayCalls++;
                throw new AppError('discord_http_401', 401);
            }
            throw new Error(`unexpected: ${path}`);
        },
    });
    const errors: string[] = [];
    const gateway = new Gateway(
        rest,
        'bad-token',
        async () => {},
        code => errors.push(code),
        undefined,
        { backoffMs: () => 5 },
    );

    await gateway.run();
    assert.equal(rest.gatewayCalls, 1);
    assert.equal(MockSocket.instances.length, 0);
    assert.deepEqual(errors, ['discord_http_401']);
    assert.equal(rest.online, false);
});

test('stop() immediately aborts pending backoff wait() and session_start_limit wait()', async (t) => {
    await t.test('aborts reconnect backoff wait', async (st) => {
        installMockWebSocket(st);
        const rest = makeRest({
            async request() {
                rest.gatewayCalls++;
                throw new AppError('discord_network_unknown_outcome', 503);
            },
        });
        const gateway = new Gateway(
            rest,
            'test-token',
            async () => {},
            () => {},
            undefined,
            { backoffMs: () => 30_000 },
        );

        const runPromise = gateway.run();
        await delay(20);
        const start = Date.now();
        gateway.stop();
        await runPromise;
        const elapsed = Date.now() - start;

        assert.ok(elapsed < 250, `stop() failed to abort backoff wait: ${elapsed}ms`);
        assert.equal(rest.gatewayCalls, 1);
    });

    await t.test('aborts 1-hour session_start_limit wait', async (st) => {
        installMockWebSocket(st);
        const rest = makeRest({
            async request() {
                rest.gatewayCalls++;
                return {
                    url: 'wss://gateway.discord.gg',
                    session_start_limit: { remaining: 0, reset_after: 3_600_000 },
                };
            },
        });
        const gateway = new Gateway(rest, 'test-token', async () => {}, () => {});

        const runPromise = gateway.run();
        await delay(20);
        const start = Date.now();
        gateway.stop();
        await runPromise;
        const elapsed = Date.now() - start;

        assert.ok(elapsed < 250, `stop() failed to abort session_start_limit wait: ${elapsed}ms`);
        assert.equal(rest.gatewayCalls, 1);
    });
});

test('invalid session_start_limit.reset_after (NaN, null, undefined, negative, Infinity) avoids 0ms tight loop', async (t) => {
    for (const badReset of [Number.NaN, null, undefined, -100, Number.POSITIVE_INFINITY, 'invalid']) {
        await t.test(`reset_after=${String(badReset)}`, async (st) => {
            installMockWebSocket(st);
            const rest = makeRest({
                async request() {
                    rest.gatewayCalls++;
                    return {
                        url: 'wss://gateway.discord.gg',
                        session_start_limit: { remaining: 0, reset_after: badReset },
                    };
                },
            });
            const gateway = new Gateway(rest, 'test-token', async () => {}, () => {});

            const runPromise = gateway.run();
            await delay(50);
            assert.equal(rest.gatewayCalls, 1, 'must not busy-loop on invalid reset_after');

            const start = Date.now();
            gateway.stop();
            await runPromise;
            assert.ok(Date.now() - start < 250, 'fallback wait must still be abortable by stop()');
        });
    }
});

test('partial MESSAGE_UPDATE validates snowflakes and respects shouldFetchPartial filtering', async (t) => {
    const partialChecks: { guildId: string; channelId: string }[] = [];
    const allowedChannels = new Set(['100000000000000010']);

    const { socket, rest, messages, errors } = createDirectGateway(
        t,
        {},
        async (guildId, channelId) => {
            partialChecks.push({ guildId, channelId });
            return allowedChannels.has(channelId);
        },
    );

    socket.receive({ op: 10, d: { heartbeat_interval: 60000 } });
    await delay(5);

    // 1. Partial MESSAGE_UPDATE in unmonitored channel -> skip currentMessage()
    socket.receive({
        op: 0,
        s: 1,
        t: 'MESSAGE_UPDATE',
        d: { guild_id: '100000000000000001', channel_id: '100000000000000099', id: '100000000000000101', embeds: [{ title: 'unfurl' }] },
    });

    // 2. Partial MESSAGE_UPDATE in monitored channel (missing author) -> calls currentMessage()
    socket.receive({
        op: 0,
        s: 2,
        t: 'MESSAGE_UPDATE',
        d: { guild_id: '100000000000000001', channel_id: '100000000000000010', id: '100000000000000102', embeds: [{ title: 'unfurl' }] },
    });

    // 3. Partial MESSAGE_UPDATE with invalid snowflake -> rejects before shouldFetchPartial or currentMessage
    socket.receive({
        op: 0,
        s: 3,
        t: 'MESSAGE_UPDATE',
        d: { guild_id: '100000000000000001', channel_id: '../bad', id: '100000000000000103' },
    });

    // 4. Complete MESSAGE_UPDATE (author + attachments) -> parses directly without shouldFetchPartial or currentMessage
    socket.receive({
        op: 0,
        s: 4,
        t: 'MESSAGE_UPDATE',
        d: {
            guild_id: '100000000000000001',
            channel_id: '100000000000000099',
            id: '100000000000000104',
            author: { id: '100000000000000005', bot: false },
            content: 'complete edit',
            attachments: [],
        },
    });

    // 5. Incomplete MESSAGE_CREATE (valid snowflakes, missing author) -> rejects without currentMessage
    socket.receive({
        op: 0,
        s: 5,
        t: 'MESSAGE_CREATE',
        d: { guild_id: '100000000000000001', channel_id: '100000000000000010', id: '100000000000000105', attachments: [] },
    });

    await delay(20);

    assert.deepEqual(partialChecks, [
        { guildId: '100000000000000001', channelId: '100000000000000099' },
        { guildId: '100000000000000001', channelId: '100000000000000010' },
    ]);
    assert.deepEqual(rest.currentMessageCalls, [
        { channel: '100000000000000010', message: '100000000000000102' },
    ]);
    assert.deepEqual(messages.map(m => m.messageId).sort(), ['100000000000000102', '100000000000000104']);
    assert.deepEqual(errors, ['incomplete_discord_message', 'incomplete_discord_message']);
});

test('partial MESSAGE_UPDATE without shouldFetchPartial refetches and filters bot self-messages', async (t) => {
    let call = 0;
    const { socket, rest, messages, errors } = createDirectGateway(t, {
        async currentMessage(channel: string, message: string): Promise<ImageMessage> {
            call++;
            rest.currentMessageCalls.push({ channel, message });
            return {
                guildId: '100000000000000001',
                channelId: channel,
                messageId: message,
                userId: call === 1 ? rest.botId : '100000000000000005',
                bot: call === 1,
                webhook: false,
                content: 'refetched',
                attachments: [],
            };
        },
    });

    socket.receive({ op: 10, d: { heartbeat_interval: 60000 } });
    await delay(5);

    // Bot's own message (suppressed)
    socket.receive({
        op: 0,
        s: 1,
        t: 'MESSAGE_UPDATE',
        d: { guild_id: '100000000000000001', channel_id: '100000000000000010', id: '100000000000000301' },
    });
    // Human user's message (forwarded)
    socket.receive({
        op: 0,
        s: 2,
        t: 'MESSAGE_UPDATE',
        d: { guild_id: '100000000000000001', channel_id: '100000000000000010', id: '100000000000000302', author: { id: '100000000000000005' } },
    });

    await delay(20);
    assert.equal(rest.currentMessageCalls.length, 2);
    assert.deepEqual(messages.map(m => m.messageId), ['100000000000000302']);
    assert.equal(errors.length, 0);
});

test('shouldFetchPartial error fails safe without calling currentMessage or closing WebSocket', async (t) => {
    const { socket, rest, messages, errors } = createDirectGateway(
        t,
        {},
        async () => { throw new AppError('settings_unavailable', 503); },
    );

    socket.receive({ op: 10, d: { heartbeat_interval: 60000 } });
    await delay(5);

    socket.receive({
        op: 0,
        s: 1,
        t: 'MESSAGE_UPDATE',
        d: { guild_id: '100000000000000001', channel_id: '100000000000000010', id: '100000000000000401' },
    });

    await delay(15);
    assert.equal(rest.currentMessageCalls.length, 0);
    assert.equal(messages.length, 0);
    assert.deepEqual(errors, ['settings_unavailable']);
    assert.equal(socket.readyState, MockSocket.OPEN);
});

test('resume closing with 4000 before RESUMED clears session, while successful RESUMED preserves session', async (t) => {
    installMockWebSocket(t);
    const rest = makeRest();
    const gateway = new Gateway(
        rest,
        'test-token',
        async () => {},
        () => {},
        undefined,
        { backoffMs: () => 5, identifyIntervalMs: 0 },
    );

    let fourthReadyResolve!: () => void;
    const fourthReady = new Promise<void>(r => { fourthReadyResolve = r; });

    MockSocket.onCreate = ws => {
        const idx = MockSocket.instances.length;
        if (idx === 1) {
            queueMicrotask(() => {
                ws.receive({ op: 10, d: { heartbeat_interval: 60000 } });
                ws.receive({ op: 0, s: 7, t: 'READY', d: { session_id: 'sess-1', resume_gateway_url: 'wss://resume-1.discord.gg' } });
                setTimeout(() => ws.emitClose(1006), 5);
            });
        } else if (idx === 2) {
            // Successful RESUMED preserves session across next disconnect
            queueMicrotask(() => {
                ws.receive({ op: 10, d: { heartbeat_interval: 60000 } });
                ws.receive({ op: 0, s: 8, t: 'RESUMED', d: {} });
                setTimeout(() => ws.emitClose(1006), 5);
            });
        } else if (idx === 3) {
            // Resume fails after HELLO before RESUMED -> must clear session
            queueMicrotask(() => {
                ws.receive({ op: 10, d: { heartbeat_interval: 60000 } });
                setTimeout(() => ws.emitClose(4000), 5);
            });
        } else if (idx === 4) {
            queueMicrotask(() => {
                ws.receive({ op: 10, d: { heartbeat_interval: 60000 } });
                setTimeout(() => {
                    ws.receive({ op: 0, s: 1, t: 'READY', d: { session_id: 'sess-2', resume_gateway_url: 'wss://resume-2.discord.gg' } });
                    fourthReadyResolve();
                }, 5);
            });
        }
    };

    const runPromise = gateway.run();
    t.after(async () => {
        gateway.stop();
        await runPromise;
    });

    await fourthReady;
    await delay(5);

    assert.equal(MockSocket.instances.length, 4);
    assert.equal(MockSocket.instances[1]!.url, 'wss://resume-1.discord.gg/?v=10&encoding=json');
    assert.equal(MockSocket.instances[1]!.sent[0].op, 6);
    assert.equal(MockSocket.instances[2]!.url, 'wss://resume-1.discord.gg/?v=10&encoding=json');
    assert.equal(MockSocket.instances[2]!.sent[0].op, 6);
    assert.equal(MockSocket.instances[3]!.url, 'wss://gateway.discord.gg/?v=10&encoding=json');
    assert.equal(MockSocket.instances[3]!.sent[0].op, 2);

    gateway.stop();
    await runPromise;
});

test('stop() aborts pending IDENTIFY pacing wait inside connect()', async (t) => {
    installMockWebSocket(t);
    const rest = makeRest();
    const gateway = new Gateway(
        rest,
        'test-token',
        async () => {},
        () => {},
        undefined,
        { backoffMs: () => 5, identifyIntervalMs: 10_000 },
    );

    let secondOpenResolve!: () => void;
    const secondOpen = new Promise<void>(r => { secondOpenResolve = r; });

    MockSocket.onCreate = ws => {
        if (MockSocket.instances.length === 1) {
            queueMicrotask(() => {
                ws.receive({ op: 10, d: { heartbeat_interval: 60000 } });
                // Close with 4009 before READY so sessionId stays null and next connect must wait 10s to IDENTIFY
                setTimeout(() => ws.emitClose(4009), 5);
            });
            return;
        }
        queueMicrotask(() => {
            ws.receive({ op: 10, d: { heartbeat_interval: 60000 } });
            secondOpenResolve();
        });
    };

    const runPromise = gateway.run();
    await secondOpen;
    await delay(15);

    // Socket #2 should be waiting on identifyIntervalMs (10s), so op: 2 not sent yet
    assert.equal(MockSocket.instances[1]!.sent.length, 0);

    const start = Date.now();
    gateway.stop();
    await runPromise;
    assert.ok(Date.now() - start < 250, 'stop() must immediately abort IDENTIFY pacing wait');
    assert.equal(MockSocket.instances[1]!.sent.length, 0, 'must not send IDENTIFY after stop()');
});

test('bounded event concurrency caps in-flight handlers, drains queue, reports overflow, and never blocks heartbeats', async (t) => {
    let inFlight = 0;
    let maxInFlight = 0;
    const processed: string[] = [];
    const releases: (() => void)[] = [];

    const { socket, errors } = createDirectGateway(
        t,
        {},
        undefined,
        { maxConcurrentEvents: 3, maxQueuedEvents: 4 },
        async m => {
            inFlight++;
            maxInFlight = Math.max(maxInFlight, inFlight);
            await new Promise<void>(resolve => releases.push(resolve));
            processed.push(m.messageId);
            inFlight--;
        },
    );

    socket.receive({ op: 10, d: { heartbeat_interval: 60000 } });
    socket.receive({ op: 0, s: 1, t: 'READY', d: { session_id: 's', resume_gateway_url: 'wss://gateway.discord.gg' } });
    await delay(5);

    // Burst 10 events: 3 active + 4 queued + 3 overflowed
    for (let i = 1; i <= 10; i++) {
        socket.receive({
            op: 0,
            s: i + 1,
            t: 'MESSAGE_CREATE',
            d: {
                guild_id: '100000000000000001',
                channel_id: '100000000000000002',
                id: String(100000000000000200 + i),
                author: { id: '100000000000000005', bot: false },
                content: `msg-${i}`,
                attachments: [],
            },
        });
    }

    await delay(10);
    assert.equal(inFlight, 3);
    assert.equal(maxInFlight, 3);
    assert.equal(errors.filter(e => e === 'gateway_event_queue_full').length, 3);

    // Heartbeat op: 1 must still respond immediately while event pool & queue are saturated
    socket.receive({ op: 1 });
    await delay(5);
    assert.deepEqual(socket.sent.at(-1), { op: 1, d: 11 });

    // Drain all 7 accepted events (3 active + 4 queued)
    while (releases.length > 0 || inFlight > 0) {
        const next = releases.shift();
        if (next) next();
        await delay(5);
    }

    assert.equal(inFlight, 0);
    assert.equal(maxInFlight, 3);
    assert.equal(processed.length, 7);
});
