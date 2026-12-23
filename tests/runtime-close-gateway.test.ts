import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { DiscordRest } from '../server/discord.js';
import { Gateway, type GatewayCounters, type GatewayLoss, type GatewayOptions } from '../server/gateway.js';
import { Leadership } from '../server/leadership.js';
import { createShutdown, formatGatewayLoss } from '../server/main.js';
import { AppError, type ImageMessage } from '../shared/domain.js';

const G = '100000000000000001';
const CHANNEL = '100000000000000002';
const BOT = '100000000000000003';
const USER = '100000000000000005';
const TOKEN = 'synthetic-bot-token';

class Socket extends EventTarget {
    static OPEN = 1;
    static CLOSED = 3;
    static instances: Socket[] = [];
    static failNext = false;

    readyState = Socket.OPEN;
    sent: { op: number; d: any }[] = [];
    // A close() from our side is then left unanswered.
    halfOpen = false;

    constructor(readonly url: string) {
        super();
        if (Socket.failNext) {
            Socket.failNext = false;
            throw new Error('connect failed');
        }
        Socket.instances.push(this);
    }

    send(s: string) {
        this.sent.push(JSON.parse(s));
    }

    close(code = 1000) {
        if (this.halfOpen) return;
        this.serverClose(code);
    }

    serverClose(code: number) {
        if (this.readyState === Socket.CLOSED) return;
        this.readyState = Socket.CLOSED;
        this.dispatchEvent(Object.assign(new Event('close'), { code }));
    }

    receive(payload: unknown) {
        this.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(payload) }));
    }

    hello() {
        this.receive({ op: 10, d: { heartbeat_interval: 60_000 } });
    }

    ready(sessionId: unknown = 'session') {
        this.receive({ op: 0, s: 1, t: 'READY', d: { session_id: sessionId, resume_gateway_url: 'wss://resume.discord.gg' } });
    }

    message(n: number, overrides: Record<string, unknown> = {}) {
        this.receive({ op: 0, s: n + 1, t: 'MESSAGE_CREATE', d: {
            guild_id: G,
            channel_id: CHANNEL,
            id: String(100000000000000200n + BigInt(n)),
            author: { id: USER },
            content: `private text ${n}`,
            attachments: [],
            ...overrides,
        } });
    }

    // Has no author or attachments, so it is looked up before ingestion.
    partial(n: number) {
        this.receive({ op: 0, s: n + 1, t: 'MESSAGE_UPDATE', d: { guild_id: G, channel_id: CHANNEL, id: String(100000000000000200n + BigInt(n)) } });
    }
}

async function until(condition: () => boolean): Promise<void> {
    const deadline = Date.now() + 10_000;
    while (!condition()) {
        if (Date.now() > deadline) throw new Error('timed out waiting for a gateway condition');
        await new Promise<void>(r => setImmediate(r));
    }
}
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise<void>(r => setImmediate(r)); };

interface Setup {
    // Ingestion waits until g.release() or the end of the test. run() waits for it after stop().
    hold?: boolean;
    onMessage?: (m: ImageMessage) => Promise<void>;
    shouldFetchPartial?: (guild: string, channel: string) => Promise<boolean>;
    currentMessage?: () => Promise<ImageMessage>;
    options?: GatewayOptions;
    sink?: boolean;
}

function start(t: TestContext, setup: Setup = {}) {
    const original = globalThis.WebSocket;
    Socket.instances = [];
    Socket.failNext = false;
    (globalThis as { WebSocket: unknown }).WebSocket = Socket;
    const rest = {
        online: false,
        botId: BOT,
        request: async () => ({ url: 'wss://gateway.discord.gg', session_start_limit: { remaining: 1000, reset_after: 1000 } }),
        currentMessage: setup.currentMessage ?? (async () => { throw new AppError('unexpected_lookup'); }),
    } as unknown as DiscordRest;
    const errors: string[] = [];
    const losses: GatewayLoss[] = [];
    let release!: () => void;
    const held = new Promise<void>(r => { release = r; });
    const gateway = new Gateway(rest, TOKEN, setup.onMessage ?? (async () => { if (setup.hold) await held; }), code => { errors.push(code); }, setup.shouldFetchPartial, {
        identifyIntervalMs: 0,
        invalidSessionDelayMs: () => 0,
        backoffMs: () => 0,
        ...(setup.sink === false ? {} : { onLoss: (loss: GatewayLoss) => { losses.push(loss); } }),
        ...setup.options,
    });
    const running = gateway.run();
    t.after(async () => {
        gateway.stop();
        release();
        await running;
        (globalThis as { WebSocket: unknown }).WebSocket = original;
    });
    const socket = async (n: number) => {
        await until(() => Socket.instances.length >= n);
        return Socket.instances[n - 1]!;
    };
    const online = async () => {
        const ws = await socket(1);
        ws.hello();
        await until(() => ws.sent.length > 0);
        ws.ready();
        return ws;
    };
    return { gateway, running, errors, losses, socket, online, release };
}

const NO_EVENTS: GatewayCounters = { received: 0, delivered: 0, ignored: 0, failed: 0, dropped: 0, discarded: 0, sessionsLost: 0 };
const accounted = (c: Readonly<GatewayCounters>) => c.delivered + c.ignored + c.failed + c.dropped + c.discarded;

test('overflow is reported once per window and guild with exact counts', async t => {
    const g = start(t, { hold: true, options: { maxConcurrentEvents: 1, maxQueuedEvents: 1, lossWindowMs: 150 } });
    const ws = await g.online();
    const other = '100000000000000009';
    for (let n = 0; n < 5; n++) ws.message(n);
    ws.message(5, { guild_id: other });
    assert.deepEqual(g.losses, [], 'no line per dropped event');
    assert.equal(g.gateway.counters.dropped, 4);

    await until(() => g.losses.length === 2);
    assert.deepEqual(g.losses, [
        { code: 'gateway_events_dropped', count: 3, guild: G },
        { code: 'gateway_events_dropped', count: 1, guild: other },
    ]);

    // A later drop opens a new window that starts from zero.
    ws.message(6);
    await until(() => g.losses.length === 3);
    assert.deepEqual(g.losses[2], { code: 'gateway_events_dropped', count: 1, guild: G });

    g.release();
    await until(() => g.gateway.counters.delivered === 2);
    assert.deepEqual(g.gateway.counters, { ...NO_EVENTS, received: 7, delivered: 2, dropped: 5 });
    g.gateway.stop();
    assert.equal(g.losses.length, 3);
    assert.deepEqual(g.errors, [], 'a drop reported to the loss sink is not reported a second time as an error');
});

test('guilds past the cap and malformed guild IDs share one count without a guild', async t => {
    const g = start(t, {
        hold: true,
        options: { maxConcurrentEvents: 1, maxQueuedEvents: 0, lossWindowMs: 60_000, maxLossGuilds: 2 },
    });
    const ws = await g.online();
    const [a, b, c] = ['100000000000000011', '100000000000000012', '100000000000000013'];
    ws.message(0);
    for (const [n, guild] of ['not a guild <@1>', a, a, b, c, b, c].entries()) ws.message(n + 1, { guild_id: guild });
    g.gateway.stop();
    assert.deepEqual(g.losses, [
        { code: 'gateway_events_dropped', count: 3 },
        { code: 'gateway_events_dropped', count: 2, guild: a },
        { code: 'gateway_events_dropped', count: 2, guild: b },
    ]);
    assert.equal(g.gateway.counters.dropped, 7);
});

test('without a loss sink every dropped event still calls onError, and the other losses are only counted', async t => {
    const g = start(t, { sink: false, hold: true, options: { maxConcurrentEvents: 1, maxQueuedEvents: 1 } });
    const ws = await g.online();
    for (let n = 0; n < 4; n++) ws.message(n);
    assert.deepEqual(g.errors, ['gateway_event_queue_full', 'gateway_event_queue_full']);
    ws.receive({ op: 9, d: false });
    g.gateway.stop();
    assert.equal(g.errors.length, 2);
    assert.deepEqual(g.gateway.counters, { ...NO_EVENTS, received: 4, dropped: 2, discarded: 1, sessionsLost: 1 });
});

test('stop() counts queued and not yet ingested events as discarded, once, and leaves ingested ones alone', async t => {
    let failLookup!: (e: Error) => void;
    const lookup = new Promise<ImageMessage>((_resolve, reject) => { failLookup = reject; });
    const g = start(t, {
        hold: true,
        currentMessage: () => lookup,
        options: { maxConcurrentEvents: 2, maxQueuedEvents: 2, lossWindowMs: 60_000 },
    });
    const ws = await g.online();
    ws.message(0); // handed to ingestion
    ws.partial(1); // still being looked up
    ws.message(2); // queued
    ws.message(3); // queued
    ws.message(4); // dropped
    await settle();
    assert.deepEqual(g.losses, []);

    g.gateway.stop();
    assert.deepEqual(g.losses, [
        { code: 'gateway_events_dropped', count: 1, guild: G },
        { code: 'gateway_events_discarded', count: 3 },
    ]);
    assert.deepEqual(g.gateway.counters, { ...NO_EVENTS, received: 5, dropped: 1, discarded: 3 });

    // Late outcomes: the ingested event completes, the discarded lookup is not counted or reported again.
    failLookup(new AppError('discord_http_500', 502));
    g.release();
    await until(() => g.gateway.counters.delivered === 1);
    await settle();
    g.gateway.stop();
    ws.message(5);
    assert.deepEqual(g.gateway.counters, { ...NO_EVENTS, received: 5, delivered: 1, dropped: 1, discarded: 3 });
    assert.equal(accounted(g.gateway.counters), 5);
    assert.equal(g.losses.length, 2);
    assert.deepEqual(g.errors, []);
});

test('every handled event ends in exactly one counter', async t => {
    const g = start(t, {
        onMessage: async m => { if (m.messageId.endsWith('1')) throw new Error('database password=hunter2'); },
        shouldFetchPartial: async () => false,
    });
    const ws = await g.online();
    ws.message(0);
    ws.message(1); // ingestion fails
    ws.message(2, { author: undefined }); // incomplete
    ws.message(3, { author: { id: BOT, bot: true } }); // own message
    ws.partial(4); // unmonitored channel
    ws.receive({ op: 0, s: 9, t: 'MESSAGE_DELETE', d: { guild_id: G, channel_id: CHANNEL, id: USER } }); // not a message event
    await until(() => accounted(g.gateway.counters) === 5);
    assert.deepEqual(g.gateway.counters, { ...NO_EVENTS, received: 5, delivered: 1, ignored: 2, failed: 2 });
    assert.deepEqual([...g.errors].sort(), ['gateway_event_error', 'incomplete_discord_message']);
    assert.deepEqual(g.losses, []);
});

test('a session Discord will not replay is reported once with its reason', async t => {
    await t.test('Invalid Session (d: false)', async st => {
        const g = start(st);
        const ws = await g.online();
        ws.receive({ op: 9, d: false });
        assert.deepEqual(g.losses, [{ code: 'gateway_session_lost', reason: 'invalidated' }]);
        const next = await g.socket(2);
        next.hello();
        await until(() => next.sent.length > 0);
        assert.equal(next.sent[0]!.op, 2, 'identifies again');
        assert.equal(g.losses.length, 1);

        // The next session is a new gap when it is lost too.
        next.ready('second');
        next.close(4009);
        assert.deepEqual(g.losses[1], { code: 'gateway_session_lost', reason: 'closed', close: 4009 });
        assert.equal(g.gateway.counters.sessionsLost, 2);
    });
    for (const code of [4007, 4009]) {
        await t.test(`close code ${code}`, async st => {
            const g = start(st);
            (await g.online()).close(code);
            assert.deepEqual(g.losses, [{ code: 'gateway_session_lost', reason: 'closed', close: code }]);
        });
    }
    await t.test('resume closed before RESUMED', async st => {
        const g = start(st);
        (await g.online()).close(1006);
        assert.deepEqual(g.losses, [], 'a disconnect alone may still be replayed');
        const resuming = await g.socket(2);
        resuming.hello();
        assert.equal(resuming.sent[0]!.op, 6);
        resuming.close(4000);
        assert.deepEqual(g.losses, [{ code: 'gateway_session_lost', reason: 'resume_failed', close: 4000 }]);
        const fresh = await g.socket(3);
        fresh.close(1006); // before READY: no session yet, so no second gap
        await g.socket(4);
        assert.equal(g.losses.length, 1);
    });
    await t.test('resume answered with Invalid Session', async st => {
        const g = start(st);
        (await g.online()).close(1006);
        const resuming = await g.socket(2);
        resuming.hello();
        resuming.receive({ op: 9, d: false });
        await g.socket(3);
        assert.deepEqual(g.losses, [{ code: 'gateway_session_lost', reason: 'invalidated' }]);
    });
    await t.test('resume socket cannot be opened', async st => {
        const g = start(st);
        const ws = await g.online();
        Socket.failNext = true;
        ws.close(1006);
        await g.socket(2);
        assert.deepEqual(g.losses, [{ code: 'gateway_session_lost', reason: 'resume_failed' }]);
        assert.deepEqual(g.errors, ['gateway_connection_failed']);
    });
    await t.test('READY without a session ID', async st => {
        const g = start(st);
        const ws = await g.socket(1);
        ws.hello();
        ws.ready(null);
        assert.deepEqual(g.losses, [], 'nothing is missed while connected');
        ws.close(1006);
        assert.deepEqual(g.losses, [{ code: 'gateway_session_lost', reason: 'not_resumable', close: 1006 }]);
    });
});

test('nothing is reported as a lost session when nothing was lost or another report already covers it', async t => {
    await t.test('successful resume', async st => {
        const g = start(st);
        (await g.online()).receive({ op: 7 });
        const resumed = await g.socket(2);
        resumed.hello();
        resumed.receive({ op: 0, s: 2, t: 'RESUMED', d: {} });
        resumed.receive({ op: 9, d: true });
        await g.socket(3);
        assert.deepEqual(g.losses, []);
        assert.equal(g.gateway.counters.sessionsLost, 0);
    });
    await t.test('session refused before READY', async st => {
        const g = start(st);
        const ws = await g.socket(1);
        ws.hello();
        ws.receive({ op: 9, d: false });
        (await g.socket(2)).close(4009);
        await g.socket(3);
        assert.deepEqual(g.losses, []);
    });
    await t.test('fatal close code, also while resuming', async st => {
        for (const resuming of [false, true]) {
            await st.test(resuming ? 'resuming' : 'online', async inner => {
                const g = start(inner);
                const ws = await g.online();
                if (resuming) {
                    ws.close(1006);
                    (await g.socket(2)).close(4004);
                } else {
                    ws.close(4004);
                }
                await g.running;
                assert.deepEqual(g.errors, ['gateway_fatal_4004']);
                assert.deepEqual(g.losses, []);
            });
        }
    });
    await t.test('stop()', async st => {
        const g = start(st);
        await g.online();
        g.gateway.stop();
        await g.running;
        assert.deepEqual(g.losses, []);
        assert.deepEqual(g.errors, []);
    });
    await t.test('Discord ends the session while stop() is waiting for the socket', async st => {
        const g = start(st);
        const ws = await g.online();
        ws.halfOpen = true;
        g.gateway.stop();
        ws.serverClose(4009);
        await g.running;
        assert.deepEqual(g.losses, []);
        assert.equal(g.gateway.counters.sessionsLost, 0);
    });
});

test('queued events survive a reconnect and are not counted as lost', async t => {
    const g = start(t, { hold: true, options: { maxConcurrentEvents: 1, maxQueuedEvents: 2 } });
    const ws = await g.online();
    for (let n = 0; n < 3; n++) ws.message(n);
    ws.close(4009);
    await g.socket(2);
    g.release();
    await until(() => g.gateway.counters.delivered === 3);
    assert.deepEqual(g.gateway.counters, { ...NO_EVENTS, received: 3, delivered: 3, sessionsLost: 1 });
});

test('a loss sink that throws neither stops the reconnect loop nor breaks stop()', async t => {
    const g = start(t, {
        hold: true,
        options: { maxConcurrentEvents: 1, onLoss: () => { throw new Error('sink failed'); } },
    });
    const ws = await g.online();
    ws.message(0);
    ws.message(1);
    ws.close(4009);
    await g.socket(2);
    g.gateway.stop();
    g.release();
    await g.running;
    assert.deepEqual(g.errors, ['gateway_loss_report_failed', 'gateway_loss_report_failed']);
});

test('no message text, token, or channel, message or member ID reaches a report, counter or log line', async t => {
    const g = start(t, {
        onMessage: async () => { throw new Error(`insert failed for ${USER}: private text`); },
        options: { maxConcurrentEvents: 1, maxQueuedEvents: 1, lossWindowMs: 60_000 },
    });
    const ws = await g.online();
    for (let n = 0; n < 6; n++) ws.message(n, { guild_id: n % 2 ? G : `private text ${TOKEN}` });
    await settle();
    ws.message(7);
    ws.message(8);
    ws.receive({ op: 9, d: false });
    g.gateway.stop();
    assert.deepEqual([...new Set(g.losses.map(l => l.code))].sort(), ['gateway_events_discarded', 'gateway_events_dropped', 'gateway_session_lost']);
    const seen = [...g.errors, JSON.stringify(g.losses), JSON.stringify(g.gateway.counters), ...g.losses.map(formatGatewayLoss)].join('\n');
    for (const secret of ['private text', TOKEN, USER, CHANNEL, '1000000000000002', 'insert failed'])
        assert.equal(seen.includes(secret), false, `leaked: ${secret}`);
});

test('formatGatewayLoss prints known fields only, behind the prefix that keeps them in hosted logs', () => {
    const parse = (loss: GatewayLoss) => {
        const line = formatGatewayLoss(loss);
        assert.ok(line.startsWith('TYPECHECK_EVENT_V1 {'));
        return JSON.parse(line.slice('TYPECHECK_EVENT_V1 '.length)) as unknown;
    };
    assert.deepEqual(parse({ code: 'gateway_events_dropped', count: 5, guild: G }), { event: 'gateway_loss', code: 'gateway_events_dropped', count: 5, guild: G });
    assert.deepEqual(parse({ code: 'gateway_events_discarded', count: 2 }), { event: 'gateway_loss', code: 'gateway_events_discarded', count: 2 });
    assert.deepEqual(parse({ code: 'gateway_session_lost', reason: 'closed', close: 4009 }), { event: 'gateway_loss', code: 'gateway_session_lost', reason: 'closed', close: 4009 });
    const extra = { code: 'gateway_events_dropped', count: 1, guild: 'private text', content: 'private text', token: TOKEN } as GatewayLoss;
    assert.deepEqual(parse(extra), { event: 'gateway_loss', code: 'gateway_events_dropped', count: 1 });
});

// Resolves to false when the promise is still pending after everything already queued has run.
async function finished(promise: Promise<unknown>): Promise<boolean> {
    let done = false;
    void promise.then(() => { done = true; });
    await settle();
    return done;
}

test('run() waits after stop() for events ingestion already has, and counts them before it resolves', async t => {
    await t.test('delivered and failed', async st => {
        const pending: { resolve: () => void; reject: (e: Error) => void }[] = [];
        const g = start(st, { onMessage: () => new Promise<void>((resolve, reject) => { pending.push({ resolve, reject }); }) });
        const ws = await g.online();
        ws.message(0);
        ws.message(1);
        g.gateway.stop();
        assert.equal(await finished(g.running), false);
        pending[0]!.resolve();
        assert.equal(await finished(g.running), false, 'one of two events is still being written');
        pending[1]!.reject(new AppError('database_unavailable', 503));
        await g.running;
        assert.deepEqual(g.gateway.counters, { ...NO_EVENTS, received: 2, delivered: 1, failed: 1 });
        assert.deepEqual(g.errors, ['database_unavailable']);
        assert.deepEqual(g.losses, []);
    });
    await t.test('stopped between two connections', async st => {
        const g = start(st, { hold: true, options: { backoffMs: () => 60_000 } });
        const ws = await g.online();
        ws.message(0);
        ws.close(1006);
        await settle();
        g.gateway.stop();
        assert.equal(await finished(g.running), false);
        g.release();
        await g.running;
        assert.equal(g.gateway.counters.delivered, 1);
    });
});

test('run() does not wait after stop() for events that never reached ingestion', async t => {
    const g = start(t, {
        currentMessage: () => new Promise<ImageMessage>(() => {}),
        options: { maxConcurrentEvents: 1 },
    });
    const ws = await g.online();
    ws.partial(0); // its lookup never answers
    ws.message(1); // queued behind it
    g.gateway.stop();
    await g.running;
    assert.deepEqual(g.losses, [{ code: 'gateway_events_discarded', count: 2 }]);
});

test('a fatal close returns from run() at once, so losing the controller is not delayed by ingestion', async t => {
    const g = start(t, { hold: true });
    const ws = await g.online();
    ws.message(0);
    ws.close(4004);
    await g.running;
    assert.deepEqual(g.errors, ['gateway_fatal_4004']);
    assert.equal(g.gateway.counters.delivered, 0);
});

// The real Gateway, Leadership and createShutdown() around a store that notices writes after it was closed.
async function shutdownWithIngestion(t: TestContext, hardStopMs: number) {
    const order: string[] = [];
    let open = true;
    let release!: () => void;
    const slowQuery = new Promise<void>(r => { release = r; });
    const write = (name: string) => { order.push(open ? name : `${name} after pool.end`); };
    const g = start(t, { onMessage: async () => {
        write('ingest: settings read');
        await slowQuery;
        write('ingest: job written');
    } });
    const leadership = new Leadership(
        { acquireLeader: async () => async () => { order.push('leadership released'); } },
        () => [{ run: () => g.running, stop: () => g.gateway.stop() }],
        code => { order.push(`fatal ${code}`); },
        () => {},
    );
    await leadership.start();
    const ws = await g.online();
    ws.message(0);
    const exits: number[] = [];
    let exited!: () => void;
    const exit = new Promise<void>(r => { exited = r; });
    const shutdown = createShutdown({
        http: { close: cb => cb() },
        clearMaintenance: () => {},
        leadership,
        pool: { end: async () => { open = false; order.push('pool.end'); } },
        onError: context => { order.push(context); },
        exit: code => { exits.push(code); exited(); },
        hardStopMs,
    });
    return { g, order, exits, exit, release, done: shutdown() };
}

test('shutdown keeps leadership and the database until a delayed ingest has written its job', async t => {
    const s = await shutdownWithIngestion(t, 20_000);
    assert.equal(await finished(s.done), false);
    assert.deepEqual(s.order, ['ingest: settings read'], 'nothing may be released while the ingest is running');
    s.release();
    assert.equal(await s.done, 0);
    assert.deepEqual(s.order, ['ingest: settings read', 'ingest: job written', 'leadership released', 'pool.end']);
    assert.deepEqual(s.exits, [0]);
    assert.equal(s.g.gateway.counters.delivered, 1);
});

test('the hard stop ends a shutdown whose ingest never finishes, without closing the database under it', async t => {
    const s = await shutdownWithIngestion(t, 50);
    const alive = setTimeout(() => {}, 20_000); // the hard stop timer alone does not keep a process running
    await s.exit;
    clearTimeout(alive);
    assert.deepEqual(s.exits, [1]);
    assert.deepEqual(s.order, ['ingest: settings read']);
    s.release(); // only so that this test process can finish; a real one has exited
    await s.done;
});
