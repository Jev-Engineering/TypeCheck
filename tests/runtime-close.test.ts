import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { Agent, createServer, get, type RequestListener, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { createShutdown, type ShutdownResources } from '../server/main.js';
import { AppError } from '../shared/domain.js';

const delay = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>(r => { resolve = r; });
    return { promise, resolve };
}

async function listen(t: TestContext, handler: RequestListener): Promise<{ server: Server; port: number }> {
    const server = createServer(handler);
    // Longer than any test: a connection may only go away because shutdown closed it.
    server.keepAliveTimeout = 60_000;
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    t.after(() => { server.closeAllConnections(); server.close(); });
    return { server, port: (server.address() as AddressInfo).port };
}

// One request over a keep-alive agent; resolves with the status, or with the error code when cut off.
function request(t: TestContext, port: number, path: string): Promise<number | string> {
    const agent = new Agent({ keepAlive: true });
    t.after(() => agent.destroy());
    return new Promise(resolve => {
        const req = get({ host: '127.0.0.1', port, path, agent }, res => {
            res.resume();
            res.once('end', () => resolve(res.statusCode ?? 0));
            res.once('error', e => resolve((e as { code?: string }).code ?? 'error'));
        });
        req.once('error', e => resolve((e as { code?: string }).code ?? 'error'));
    });
}

function recorder(overrides: Partial<ShutdownResources> & Pick<ShutdownResources, 'http'>) {
    const order: string[] = [];
    const errors: string[] = [];
    const exits: number[] = [];
    const resources: ShutdownResources = {
        drainTasks: async () => { order.push('drainTasks'); },
        activeMaintenance: async () => { order.push('maintenance'); },
        clearMaintenance: () => { order.push('clearMaintenance'); },
        leadership: { stop: async () => { order.push('leadership.stop'); } },
        pool: { end: async () => { order.push('pool.end'); } },
        onError: (context, e) => { errors.push(`${context}:${e instanceof AppError ? e.code : (e as Error).message}`); },
        exit: code => { exits.push(code); },
        ...overrides,
    };
    return { order, errors, exits, shutdown: createShutdown(resources) };
}

const FULL_ORDER = ['clearMaintenance', 'drainTasks', 'maintenance', 'leadership.stop', 'pool.end'];

test('shutdown closes an idle keep-alive connection without waiting for the grace period', async t => {
    const { server, port } = await listen(t, (_req, res) => { res.end('ok'); });
    assert.equal(await request(t, port, '/'), 200);
    const r = recorder({ http: server, requestGraceMs: 20_000 });
    const started = Date.now();
    assert.equal(await r.shutdown(), 0);
    assert.ok(Date.now() - started < 10_000, 'an idle connection must not hold shutdown until the grace period ends');
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.exits, [0]);
    assert.deepEqual(r.order, FULL_ORDER);
});

test('shutdown lets an active request finish, then closes its keep-alive connection as idle', async t => {
    const arrived = deferred();
    const finish = deferred();
    const { server, port } = await listen(t, (_req, res) => {
        arrived.resolve();
        void finish.promise.then(() => res.end('done'));
    });
    const response = request(t, port, '/slow');
    await arrived.promise;
    const r = recorder({ http: server, requestGraceMs: 20_000 });
    const started = Date.now();
    const done = r.shutdown();
    await delay(50);
    assert.deepEqual(r.order, ['clearMaintenance'], 'nothing else may stop while the request is running');
    finish.resolve();
    assert.equal(await response, 200);
    assert.equal(await done, 0);
    assert.ok(Date.now() - started < 10_000, 'the connection left idle by the response must be closed, not waited for');
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.order, FULL_ORDER);
});

test('shutdown cuts a request that never finishes and still drains the database in order', async t => {
    const arrived = deferred();
    const { server, port } = await listen(t, () => { arrived.resolve(); });
    const response = request(t, port, '/hung');
    await arrived.promise;
    const r = recorder({ http: server, requestGraceMs: 60, hardStopMs: 20_000 });
    assert.equal(await r.shutdown(), 1);
    assert.equal(await response, 'ECONNRESET');
    assert.deepEqual(r.errors, ['shutdown_drain_failed:http_connections_cut_off']);
    assert.deepEqual(r.exits, [1], 'the drain, not the hard stop, must end the process');
    assert.deepEqual(r.order, FULL_ORDER);
    assert.equal(server.listening, false);
});

test('shutdown cuts a connection that never sent a request', async t => {
    const { server, port } = await listen(t, (_req, res) => { res.end(); });
    const accepted = new Promise<void>(r => { server.once('connection', () => r()); });
    const socket = connect(port, '127.0.0.1');
    socket.on('error', () => {});
    t.after(() => { socket.destroy(); });
    await accepted;
    const r = recorder({ http: server, requestGraceMs: 60, hardStopMs: 20_000 });
    await r.shutdown();
    assert.deepEqual(r.order, FULL_ORDER);
    assert.equal(r.exits.length, 1);
});

test('a second signal during the grace period neither restarts nor shortens the shutdown', async t => {
    const arrived = deferred();
    const finish = deferred();
    const { server, port } = await listen(t, (_req, res) => {
        arrived.resolve();
        void finish.promise.then(() => res.end('done'));
    });
    const response = request(t, port, '/slow');
    await arrived.promise;
    const r = recorder({ http: server, requestGraceMs: 20_000 });
    const first = r.shutdown();
    assert.equal(await r.shutdown(), 0);
    assert.equal(await r.shutdown(), 0);
    assert.deepEqual(r.order, ['clearMaintenance']);
    assert.deepEqual(r.exits, []);
    finish.resolve();
    assert.equal(await response, 200);
    assert.equal(await first, 0);
    assert.deepEqual(r.exits, [0]);
    assert.deepEqual(r.order, FULL_ORDER);
});

test('a failing HTTP close is reported once and background database work is still drained before the pool closes', async t => {
    const cases: [string, ShutdownResources['http'], string][] = [
        ['close reports an error', { close: cb => cb(new Error('close_failed')) }, 'close_failed'],
        ['close throws', { close: () => { throw new Error('close_threw'); } }, 'close_threw'],
        ['closeIdleConnections throws', { close: () => {}, closeIdleConnections: () => { throw new Error('idle_threw'); } }, 'idle_threw'],
        ['closeAllConnections throws', { close: () => {}, closeAllConnections: () => { throw new Error('all_threw'); } }, 'all_threw'],
        ['close never calls back, even after the cut', { close: () => {}, closeAllConnections: () => {} }, 'http_close_timeout'],
        ['the server cannot cut connections', { close: () => {} }, 'http_close_timeout'],
    ];
    for (const [name, http, expected] of cases) {
        await t.test(name, async () => {
            const r = recorder({ http, requestGraceMs: 20, hardStopMs: 20_000 });
            assert.equal(await r.shutdown(), 1);
            assert.deepEqual(r.errors, [`shutdown_drain_failed:${expected}`]);
            assert.deepEqual(r.exits, [1]);
            assert.deepEqual(r.order, FULL_ORDER);
        });
    }
});

test('a server that is already closed is a clean shutdown', async () => {
    const r = recorder({ http: { close: cb => cb(Object.assign(new Error('not running'), { code: 'ERR_SERVER_NOT_RUNNING' })) } });
    assert.equal(await r.shutdown(), 0);
    assert.deepEqual(r.errors, []);
});

test('a hung request cut during a backup does not interrupt the backup or close its pool early', async t => {
    const arrived = deferred();
    const { server, port } = await listen(t, () => { arrived.resolve(); });
    const response = request(t, port, '/hung');
    await arrived.promise;

    const events: string[] = [];
    let poolEnded = false;
    const query = async (chunk: number) => {
        assert.equal(poolEnded, false, 'the pool was closed while the backup was still reading from it');
        await delay(20);
        events.push(`chunk ${chunk}`);
    };
    const started = deferred();
    const cut = response.then(outcome => { events.push(`request ${outcome}`); });
    const backup = (async () => {
        await query(1);
        started.resolve();
        await cut; // keep reading until after the request has been cut
        await query(2);
        await query(3);
        events.push('backup complete');
    })();
    await started.promise;

    const r = recorder({
        http: server,
        requestGraceMs: 60,
        hardStopMs: 20_000,
        activeMaintenance: () => backup,
        leadership: { stop: async () => { events.push('leadership.stop'); } },
        pool: { end: async () => { poolEnded = true; events.push('pool.end'); } },
    });
    assert.equal(await r.shutdown(), 1);
    assert.deepEqual(events, ['chunk 1', 'request ECONNRESET', 'chunk 2', 'chunk 3', 'backup complete', 'leadership.stop', 'pool.end']);
    assert.deepEqual(r.exits, [1]);
});

test('every drain step runs and is reported on its own when another one fails', async () => {
    const boom = (message: string) => async () => { throw new Error(message); };
    const ended: string[] = [];
    const r = recorder({
        http: { close: cb => cb() },
        drainTasks: boom('drain'),
        activeMaintenance: boom('maintenance'),
        leadership: { stop: boom('leadership') },
        pool: { end: async () => { ended.push('pool.end'); } },
    });
    assert.equal(await r.shutdown(), 1);
    assert.deepEqual(r.errors, [
        'shutdown_drain_failed:drain',
        'shutdown_drain_failed:maintenance',
        'shutdown_leadership_failed:leadership',
    ]);
    assert.deepEqual(ended, ['pool.end']);
    assert.deepEqual(r.exits, [1]);
});

// The child installs the same signal wiring as main() around real sockets. It raises the signal itself,
// because Windows cannot deliver SIGTERM to another process's handler.
function runChild(options: { graceMs: number; hardStopMs: number; poolHangs: boolean }) {
    const main = new URL('../server/main.js', import.meta.url).href;
    const script = `
        import { createServer, get } from 'node:http';
        import { createShutdown } from ${JSON.stringify(main)};
        const server = createServer(() => {
            process.emit('SIGTERM');
            process.emit('SIGTERM');
        });
        const keepAlive = setInterval(() => {}, 1000);
        const shutdown = createShutdown({
            http: server,
            clearMaintenance: () => {},
            leadership: { stop: async () => { console.log('leadership.stop'); } },
            pool: { end: () => { console.log('pool.end'); return ${options.poolHangs ? 'new Promise(() => {})' : 'Promise.resolve()'}; } },
            exit: code => process.exit(code),
            requestGraceMs: ${options.graceMs},
            hardStopMs: ${options.hardStopMs},
        });
        process.on('SIGTERM', () => { void shutdown(); });
        server.listen(0, '127.0.0.1', () => {
            get({ host: '127.0.0.1', port: server.address().port }).on('error', () => {});
        });
    `;
    return new Promise<{ code: number | null; signal: string | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', chunk => { stdout += chunk; });
        child.stderr.on('data', chunk => { stderr += chunk; });
        child.once('error', reject);
        child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
    });
}

test('a real process with a hung request ends by itself after the drain, and by the hard stop when the pool hangs', async () => {
    const [drained, stopped] = await Promise.all([
        runChild({ graceMs: 100, hardStopMs: 20_000, poolHangs: false }),
        runChild({ graceMs: 100, hardStopMs: 1500, poolHangs: true }),
    ]);
    for (const result of [drained, stopped]) {
        assert.equal(result.signal, null, 'the process must end without being killed');
        assert.equal(result.code, 1);
        assert.equal(result.stdout.trim().replaceAll('\r', ''), 'leadership.stop\npool.end');
        assert.match(result.stderr, /"code":"http_connections_cut_off"/);
        assert.match(result.stderr, /"context":"shutdown_drain_failed"/);
    }
});
