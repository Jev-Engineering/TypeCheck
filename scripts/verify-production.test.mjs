import test from 'node:test';
import assert from 'node:assert/strict';
import { waitForReady, verifyProduction } from './verify-production.mjs';

const commit = 'a'.repeat(40);
const storage = 'b'.repeat(32);

function makeMockGet({ healthStatus = 'leader', readySequence = [{ status: 200, body: { status: 'ready', controller: 'leader' } }] } = {}) {
    let readyCalls = 0;
    const scope = `/r/${commit.slice(0, 12)}`;
    return async (url) => {
        if (url.endsWith('/api/health')) {
            return { status: 200, headers: new Headers({ 'cache-control': 'no-store' }), body: JSON.stringify({ status: healthStatus, release: commit, storage }) };
        }
        if (url.endsWith('/api/ready')) {
            const next = readySequence[Math.min(readyCalls++, readySequence.length - 1)];
            if (next instanceof Error) throw next;
            return {
                status: next.status,
                headers: new Headers(next.headers ?? { 'cache-control': 'no-store' }),
                body: typeof next.body === 'string' ? next.body : JSON.stringify(next.body),
            };
        }
        if (url.endsWith('/api/session')) {
            return { status: 401, headers: new Headers({ 'cache-control': 'no-store' }), body: '{"error":"unauthorized"}' };
        }
        if (url.endsWith('/')) {
            return { status: 200, headers: new Headers({ 'content-type': 'text/html', 'cache-control': 'no-store' }), body: `<script src="${scope}/activity/src/main.js"></script>` };
        }
        if (url.endsWith('.css')) {
            return { status: 200, headers: new Headers({ 'content-type': 'text/css' }), body: 'body{}' };
        }
        return { status: 200, headers: new Headers({ 'content-type': 'application/javascript' }), body: 'console.log(1);' };
    };
}

test('waitForReady catches transient network errors and succeeds on retry', async () => {
    let calls = 0;
    const ready = await waitForReady({
        origin: 'https://example.test',
        deadline: Date.now() + 5000,
        pollMs: 5,
        windowMs: 2000,
        get: async () => {
            calls++;
            if (calls === 1) throw Object.assign(new TypeError('fetch failed'), { name: 'TypeError' });
            if (calls === 2) return { status: 503, headers: new Headers({ 'cache-control': 'no-store' }), body: '{"status":"not_ready"}' };
            return { status: 200, headers: new Headers({ 'cache-control': 'no-store' }), body: '{"status":"ready","controller":"leader"}' };
        },
    });
    assert.equal(calls, 3);
    assert.equal(ready.status, 200);
    assert.equal(JSON.parse(ready.body).controller, 'leader');
});

test('waitForReady returns a safe fallback response if every attempt throws before timeout', async () => {
    const err = new Error('timed out');
    err.name = 'TimeoutError';
    const ready = await waitForReady({
        origin: 'https://example.test',
        deadline: Date.now() + 20,
        pollMs: 5,
        windowMs: 20,
        get: async () => { throw err; },
    });
    assert.equal(ready.status, 0);
    assert.equal(ready.body, 'TimeoutError');
    assert.equal(ready.headers.get('cache-control'), null);
});

test('verifyProduction recognizes controller promotion during waitForReady', async () => {
    const resetErr = new TypeError('socket hang up');
    const result = await verifyProduction({
        productionUrl: 'https://example.test',
        expected: commit,
        storage,
        timeoutSeconds: 5,
        releasePollMs: 5,
        electionWindowMs: 0,
        readyPollMs: 5,
        readyWindowMs: 2000,
        get: makeMockGet({
            healthStatus: 'standby',
            readySequence: [
                resetErr,
                { status: 503, body: { status: 'not_ready', controller: 'leader' } },
                { status: 200, body: { status: 'ready', controller: 'leader' } },
            ],
        }),
    });
    assert.equal(result.failed.length, 0, result.summary);
    assert.equal(result.controller, 'leader');
    assert.equal(result.standby, false);
    assert.equal(result.exitCode, 0);
    assert.match(result.summary, /\| published controller \| leader \| leader \|/);
});

test('verifyProduction exits 3 when controller remains standby or ready omits controller', async () => {
    for (const readyBody of [{ status: 'ready', controller: 'standby' }, { status: 'ready' }]) {
        const result = await verifyProduction({
            productionUrl: 'https://example.test',
            expected: commit,
            storage,
            timeoutSeconds: 5,
            releasePollMs: 5,
            electionWindowMs: 0,
            readyPollMs: 5,
            get: makeMockGet({ healthStatus: 'standby', readySequence: [{ status: 200, body: readyBody }] }),
        });
        assert.equal(result.failed.length, 0, result.summary);
        assert.equal(result.standby, true);
        assert.equal(result.exitCode, 3);
    }
});

test('verifyProduction fails closed if leader demotes to standby or reports invalid controller', async () => {
    for (const readyBody of [{ status: 'ready', controller: 'standby' }, { status: 'ready', controller: 'bogus' }]) {
        const result = await verifyProduction({
            productionUrl: 'https://example.test',
            expected: commit,
            storage,
            timeoutSeconds: 5,
            releasePollMs: 5,
            electionWindowMs: 0,
            readyPollMs: 5,
            get: makeMockGet({ healthStatus: 'leader', readySequence: [{ status: 200, body: readyBody }] }),
        });
        assert.equal(result.exitCode, 1, result.summary);
    }
});
