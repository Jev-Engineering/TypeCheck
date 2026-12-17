import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { activityAuth, HttpError } from '../activity/src/connection.js';
import { discordAuthorizeUrl, isAbort, isAuthFailure, isTransient, latest, logoutEpoch, retryTransient } from '../activity/src/session.js';
import { setupPanel, type BrowserTool } from '../activity/src/onboarding.js';

test('only 401s and authority-revoking 403s count as authentication failures', () => {
    assert.equal(isAuthFailure(new HttpError('session_expired', 401)), true);
    assert.equal(isAuthFailure(new HttpError('session_changed', 401)), true);
    for (const code of ['server_management_required', 'no_delegated_access', 'cross_guild_access_denied', 'not_a_guild_member', 'forbidden'])
        assert.equal(isAuthFailure(new HttpError(code, 403)), true, code);
    for (const code of ['deployment_acceptance_required', 'message_wrong_guild', 'bot_missing_send_messages', 'protected_member', 'discord_http_403'])
        assert.equal(isAuthFailure(new HttpError(code, 403)), false, code);
    assert.equal(isAuthFailure(new HttpError('rate_limited', 429)), false);
    assert.equal(isAuthFailure(new Error('session_expired')), false);
});

test('network errors, rate limits and server errors are transient; client errors are not', () => {
    assert.equal(isTransient(new TypeError('Failed to fetch')), true);
    for (const status of [429, 500, 502, 503]) assert.equal(isTransient(new HttpError('x', status)), true, String(status));
    for (const status of [400, 401, 403, 404, 409]) assert.equal(isTransient(new HttpError('x', status)), false, String(status));
    assert.equal(isTransient(new Error('invalid')), false);
    assert.equal(isAbort(new DOMException('stop', 'AbortError')), true);
    assert.equal(isAbort(new Error('stop')), false);
});

test('a newer load aborts and supersedes the previous one', () => {
    const next = latest();
    const first = next();
    assert.equal(first.current(), true);
    const second = next();
    assert.equal(first.signal.aborted, true);
    assert.equal(first.current(), false);
    assert.equal(second.current(), true);
    assert.equal(second.signal.aborted, false);
});

test('transient failures are retried with the same session; permission failures are not', async () => {
    const noDelay = async () => {};
    let calls = 0;
    assert.equal(await retryTransient(async () => { if (++calls < 3) throw new HttpError('internal_error', 503); return 'meta'; }, 3, noDelay), 'meta');
    assert.equal(calls, 3);
    calls = 0;
    await assert.rejects(retryTransient(async () => { calls++; throw new HttpError('session_expired', 401); }, 3, noDelay), /session_expired/);
    assert.equal(calls, 1);
    calls = 0;
    await assert.rejects(retryTransient(async () => { calls++; throw new TypeError('Failed to fetch'); }, 3, noDelay), TypeError);
    assert.equal(calls, 3);
});

test('browser sign-in redirects only to Discord OAuth', () => {
    const valid = 'https://discord.com/oauth2/authorize?client_id=1&response_type=code&scope=identify&state=abc';
    assert.equal(discordAuthorizeUrl(valid), valid);
    for (const bad of ['http://discord.com/oauth2/authorize', 'https://discord.com.example.net/oauth2/authorize', 'https://discord.com@example.net/oauth2/authorize', 'https://example.net/oauth2/authorize', 'https://discord.com/login', 'javascript:alert(1)', 'not a url', undefined])
        assert.throws(() => discordAuthorizeUrl(bad), /invalid_authorize_url/, String(bad));
});

function authFlow() {
    const calls: string[] = [];
    let next = 0, release: () => void = () => {}, hold = false;
    const connect = activityAuth({
        start: async () => `nonce-${++next}`,
        authorize: async nonce => { calls.push('authorize'); if (hold) await new Promise<void>(resolve => { release = resolve; }); return `code-${nonce}`; },
        exchange: async () => ({ sessionToken: 'session', accessToken: 'oauth' }),
        renew: async token => { calls.push(`renew:${token}`); return { sessionToken: 'renewed', accessToken: '' }; },
        authenticate: async () => {},
        accessToken: auth => auth.accessToken
    });
    return { connect, calls, hold: () => { hold = true; }, release: () => { hold = false; release(); } };
}

test('logout clears the held Discord token so the next connect signs in again', async () => {
    const f = authFlow();
    await f.connect(); await f.connect();
    assert.deepEqual(f.calls, ['authorize', 'renew:oauth']);
    f.connect.clear();
    await f.connect();
    assert.deepEqual(f.calls, ['authorize', 'renew:oauth', 'authorize']);
});

test('a sign-in still running at logout does not keep its Discord token', async () => {
    const f = authFlow();
    f.hold();
    const pending = f.connect();
    await new Promise(resolve => setImmediate(resolve));
    f.connect.clear();
    f.release();
    await pending;
    await f.connect();
    assert.deepEqual(f.calls, ['authorize', 'authorize']);
});

// Mirrors connectOnce: check after every await, and only then use the issued session.
function signInFlow() {
    const ended: string[] = [];
    const signIns = logoutEpoch(async token => { ended.push(token); });
    let release: () => void = () => {}, issued = 0;
    const state = { session: '', rendered: false };
    const signIn = async () => {
        const live = signIns.begin();
        await new Promise<void>(resolve => { release = resolve; });
        const token = `session-${++issued}`;
        if (!live(token)) return;
        state.session = token;
        await Promise.resolve();
        if (!live(token)) return;
        state.rendered = true;
    };
    return { signIns, ended, state, signIn, release: () => release() };
}

test('a sign-in still running at logout ends its new session instead of signing the user back in', async () => {
    const f = signInFlow();
    const pending = f.signIn();
    await new Promise(resolve => setImmediate(resolve));
    f.signIns.logout();
    f.release();
    await pending;
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.state, { session: '', rendered: false });
    assert.deepEqual(f.ended, ['session-1']);
    // A sign-in that starts after the logout works normally and ends nothing.
    const next = f.signIn();
    await new Promise(resolve => setImmediate(resolve));
    f.release();
    await next;
    assert.deepEqual(f.state, { session: 'session-2', rendered: true });
    assert.deepEqual(f.ended, ['session-1']);
});

test('a cancelled sign-in ends its session once, and a failed logout request is ignored', async () => {
    const ended: string[] = [];
    const signIns = logoutEpoch(async token => { ended.push(token); throw new TypeError('Failed to fetch'); });
    const live = signIns.begin();
    assert.equal(live('session-1'), true);
    signIns.logout();
    assert.equal(live(), false);
    assert.equal(live('session-1'), false);
    assert.equal(live('session-1'), false);
    const throwing = logoutEpoch(() => { throw new Error('sync'); }), stale = throwing.begin();
    throwing.logout();
    assert.equal(stale('session-2'), false);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(ended, ['session-1']);
});

// A minimal DOM stand-in: enough for setupPanel to build its controls in Node.
class FakeElement {
    children: unknown[] = []; textContent = ''; className = ''; disabled = false; [key: string]: any;
    constructor(readonly tag: string) {}
    append(...nodes: unknown[]) { this.children.push(...nodes); }
    prepend(...nodes: unknown[]) { this.children.unshift(...nodes); }
    replaceChildren(...nodes: unknown[]) { this.children = [...nodes]; }
    addEventListener() {}
}
const walk = (node: FakeElement): FakeElement[] => [node, ...node.children.filter((c): c is FakeElement => c instanceof FakeElement).flatMap(walk)];
const errorNotices = (node: FakeElement) => walk(node).filter(n => n.className === 'notice error' && /Session ended/.test(n.textContent));
const buttons = (node: FakeElement, label: string) => walk(node).filter(n => n.tag === 'button' && n.textContent === label);
const flush = () => new Promise(resolve => setImmediate(resolve));

function panelFixture(t: TestContext) {
    t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
    const tools = new Map<string, BrowserTool>();
    const g = globalThis as { document?: unknown };
    const previous = g.document;
    g.document = { createElement: (tag: string) => new FakeElement(tag), modelContext: { registerTool: async (tool: BrowserTool) => { tools.set(tool.name, tool); } } };
    t.after(() => { g.document = previous; });
    let me: () => Promise<unknown> = async () => ({ administrator: true });
    let ruleTest: () => Promise<unknown> = async () => ({ ok: true });
    const api = async (path: string) => {
        if (path === 'me') return me();
        if (path === 'meta') throw new TypeError('Failed to fetch');
        if (path.startsWith('rules/')) return ruleTest();
        return {};
    };
    let reconnects = 0;
    const panel = setupPanel(api, undefined, '/setup', undefined, async () => { reconnects++; });
    const target = new FakeElement('section');
    panel.mount(target as unknown as HTMLElement);
    return {
        panel, target, tools,
        me: (run: () => Promise<unknown>) => { me = run; },
        ruleTest: (run: () => Promise<unknown>) => { ruleTest = run; },
        poll: async () => { t.mock.timers.tick(30000); await flush(); await flush(); },
        reconnects: () => reconnects
    };
}

test('transient GET /me poll failures keep Agent setup active', async t => {
    const f = panelFixture(t);
    for (const error of [new TypeError('Failed to fetch'), new HttpError('internal_error', 503), new HttpError('rate_limited', 429)]) {
        f.me(async () => { throw error; });
        await f.poll();
        assert.equal(f.panel.active, true, error.message);
    }
    assert.equal(errorNotices(f.target).length, 0);
    f.panel.stop();
});

test('a request-specific 403 from an agent tool leaves Agent setup and its tools in place', async t => {
    const f = panelFixture(t);
    await flush();
    const ruleTool = f.tools.get('typecheck_test_rule')!;
    for (const code of ['message_wrong_guild', 'bot_missing_send_messages', 'deployment_acceptance_required']) {
        f.ruleTest(async () => { throw new HttpError(code, 403); });
        await assert.rejects(ruleTool.execute({ ruleId: '00000000-0000-4000-8000-000000000001', text: 'sample', providerUseAccepted: true }), new RegExp(code));
        assert.equal(f.panel.active, true, code);
    }
    f.panel.stop();
});

test('a revoked authority stops Agent setup once and shows one notice with a Reconnect control', async t => {
    const f = panelFixture(t);
    f.me(async () => { throw new HttpError('server_management_required', 403); });
    await f.poll();
    assert.equal(f.panel.active, false);
    f.panel.stop();
    f.panel.stop();
    assert.equal(errorNotices(f.target).length, 1);
    const reconnect = buttons(f.target, 'Reconnect');
    assert.equal(reconnect.length, 1);
    await reconnect[0]!.onclick();
    assert.equal(f.reconnects(), 1);
    // Opening the tab again after the panel stopped shows the same recovery state, not an empty section.
    const reopened = new FakeElement('section');
    f.panel.mount(reopened as unknown as HTMLElement);
    assert.equal(errorNotices(reopened).length, 1);
    assert.equal(buttons(reopened, 'Reconnect').length, 1);
});

test('an expired session (401) stops Agent setup', async t => {
    const f = panelFixture(t);
    f.me(async () => { throw new HttpError('session_expired', 401); });
    await f.poll();
    assert.equal(f.panel.active, false);
});

test('a poll that finds the user no longer manages the server stops Agent setup', async t => {
    const f = panelFixture(t);
    f.me(async () => ({ administrator: false, owner: false }));
    await f.poll();
    assert.equal(f.panel.active, false);
});
