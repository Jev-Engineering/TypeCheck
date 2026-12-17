import test from 'node:test';
import assert from 'node:assert/strict';
import { waitForReady, controllerState } from './verify-production.mjs';

const reply = (status, body) => ({ status, headers: new Headers({ 'cache-control': 'no-store' }), body: JSON.stringify(body) });
const noPause = async () => {};

test('a transient network error while polling readiness is retried, not a failed release', async () => {
    const replies = [new TypeError('fetch failed'), reply(503, { status: 'not_ready', controller: 'leader' }), reply(200, { status: 'ready', controller: 'leader' })];
    let reads = 0;
    const ready = await waitForReady(async () => { const r = replies[reads++]; if (r instanceof Error) throw r; return r; }, Date.now() + 60000, noPause);
    assert.equal(reads, 3);
    assert.equal(ready.status, 200);
});

test('readiness that never arrives returns the last failure for reporting', async () => {
    let reads = 0;
    const ready = await waitForReady(async () => { reads++; throw Object.assign(new Error('reset'), { name: 'AbortError' }); }, Date.now() - 1, noPause);
    assert.equal(reads, 1);
    assert.equal(ready.status, 0);
    assert.equal(ready.body, 'AbortError');
    assert.equal(ready.headers.get('cache-control'), null);
});

test('a standby process promoted to leader while readiness is polled counts as leader', () => {
    assert.equal(controllerState({ status: 'standby' }, reply(200, { status: 'ready', controller: 'leader' })), 'leader');
    assert.equal(controllerState({ status: 'standby' }, reply(200, { status: 'ready', controller: 'standby' })), 'standby');
    // A leader that is not ready yet, or a failed read, proves nothing about promotion.
    assert.equal(controllerState({ status: 'standby' }, reply(503, { status: 'not_ready', controller: 'leader' })), 'standby');
    assert.equal(controllerState({ status: 'standby' }, { status: 0, headers: new Headers(), body: 'AbortError' }), 'standby');
    // A leader stays leader; its own readiness check reports any later loss.
    assert.equal(controllerState({ status: 'leader' }, reply(200, { status: 'ready', controller: 'standby' })), 'leader');
    assert.equal(controllerState(undefined, undefined), undefined);
});
