import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { api, blobRequest, revokeSession, setUnauthorizedHandler } from '../activity/src/api.js';
import {
    activityAuth,
    HttpError,
    isAbortError,
    serializeConnection,
    SessionSupersededError,
} from '../activity/src/connection.js';
import {
    acquireReadySdk,
    authenticateSession,
    handleUnauthorized,
    render,
    resetShellForTests,
    start,
} from '../activity/src/main.js';
import { confirmAction, modal } from '../activity/src/modal.js';
import { renderBrowserSetup, setupPage } from '../activity/src/pages/setup.js';
import {
    beginSessionAttempt,
    endSessionState,
    isCurrentAttempt,
    publishSession,
    resetAppState,
    sessionGeneration,
    state,
    type SDK,
} from '../activity/src/state.js';
import { CAPABILITIES, DEFAULT_SETTINGS, type Authority } from '../shared/domain.js';

// Every race below is driven by promises the test settles itself. Nothing depends on elapsed time.
interface Gate<T> {
    promise: Promise<T>;
    resolve(value: T): void;
    reject(error: unknown): void;
}

function gate<T>(): Gate<T> {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((yes, no) => {
        resolve = yes;
        reject = no;
    });
    return { promise, resolve, reject };
}

async function settle(): Promise<void> {
    for (let i = 0; i < 20; i++) {
        await new Promise<void>(resolve => setImmediate(resolve));
    }
}

async function until(what: string, ready: () => boolean): Promise<void> {
    for (let i = 0; i < 200; i++) {
        if (ready()) {
            return;
        }
        await new Promise<void>(resolve => setTimeout(resolve, 0));
    }
    assert.fail(`never happened: ${what}`);
}

// ---------------------------------------------------------------------------
// A small DOM stand-in. focus() follows the browser rule: a disabled or detached element does not take focus.
// ---------------------------------------------------------------------------

let page: FakePage | null = null;

class FakeNode {
    parentNode: FakeElement | null = null;
    get parentElement(): FakeElement | null {
        return this.parentNode;
    }
    get isConnected(): boolean {
        let node: FakeNode | null = this;
        while (node && node !== page?.body) {
            node = node.parentNode;
        }
        return node !== null && page !== null;
    }
    get nextSibling(): FakeNode | null {
        const siblings = this.parentNode?.childNodes ?? [];
        return siblings[siblings.indexOf(this) + 1] ?? null;
    }
    get textContent(): string {
        return '';
    }
    remove(): void {
        const parent = this.parentNode;
        if (!parent) {
            return;
        }
        parent.childNodes.splice(parent.childNodes.indexOf(this), 1);
        this.parentNode = null;
        if (page && !page.activeElement.isConnected) {
            page.activeElement = page.body;
        }
    }
    replaceWith(node: FakeNode): void {
        this.parentNode?.insertBefore(node, this);
        this.remove();
    }
}

class FakeText extends FakeNode {
    constructor(readonly data: string) {
        super();
    }
    override get textContent(): string {
        return this.data;
    }
}

class FakeEvent {
    defaultPrevented = false;
    isComposing = false;
    constructor(readonly type: string, readonly key = '') {}
    preventDefault(): void {
        this.defaultPrevented = true;
    }
}

class FakeElement extends FakeNode {
    readonly tagName: string;
    readonly childNodes: FakeNode[] = [];
    readonly dataset: Record<string, string> = {};
    readonly attributes = new Map<string, string>();
    readonly listeners = new Map<string, ((event: FakeEvent) => void)[]>();
    className = '';
    value = '';
    type = '';
    placeholder = '';
    name = '';
    autocomplete = '';
    checked = false;
    disabled = false;
    hidden = false;
    inert = false;
    readOnly = false;
    open = false;
    constructor(tag: string) {
        super();
        this.tagName = tag.toUpperCase();
    }
    get id(): string {
        return this.attributes.get('id') ?? '';
    }
    get firstChild(): FakeNode | null {
        return this.childNodes[0] ?? null;
    }
    override get textContent(): string {
        return this.childNodes.map(node => node.textContent).join('');
    }
    override set textContent(value: string) {
        this.replaceChildren(new FakeText(value));
    }
    setAttribute(name: string, value: string): void {
        this.attributes.set(name, value);
        if (name === 'readonly') {
            this.readOnly = true;
        } else if (name === 'hidden') {
            this.hidden = true;
        }
    }
    getAttribute(name: string): string | null {
        return this.attributes.get(name) ?? null;
    }
    removeAttribute(name: string): void {
        this.attributes.delete(name);
    }
    insertBefore(node: FakeNode, before: FakeNode | null): void {
        node.remove();
        node.parentNode = this;
        this.childNodes.splice(before ? this.childNodes.indexOf(before) : this.childNodes.length, 0, node);
    }
    append(...nodes: (FakeNode | string)[]): void {
        for (const node of nodes) {
            this.insertBefore(typeof node === 'string' ? new FakeText(node) : node, null);
        }
    }
    prepend(...nodes: FakeNode[]): void {
        for (const node of nodes.reverse()) {
            this.insertBefore(node, this.firstChild);
        }
    }
    replaceChildren(...nodes: (FakeNode | string)[]): void {
        for (const node of [...this.childNodes]) {
            node.remove();
        }
        this.append(...nodes);
    }
    addEventListener(type: string, listener: (event: FakeEvent) => void): void {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
    }
    dispatchEvent(event: FakeEvent): void {
        for (const listener of this.listeners.get(event.type) ?? []) {
            listener(event);
        }
    }
    click(): void {
        if (!this.disabled) {
            this.dispatchEvent(new FakeEvent('click'));
        }
    }
    focus(): void {
        if (page && this.isConnected && !this.disabled) {
            page.activeElement = this;
        }
    }
    // As in a browser: close() gives focus back by itself where it can, and the close event comes in a later task.
    private focusedBefore: FakeElement | null = null;
    showModal(): void {
        this.open = true;
        this.focusedBefore = page?.activeElement ?? null;
    }
    close(): void {
        if (this.open) {
            this.open = false;
            this.focusedBefore?.focus();
            setTimeout(() => this.dispatchEvent(new FakeEvent('close')), 0);
        }
    }
    matches(selector: string): boolean {
        return selector.split(',').some(part => {
            const match = /^([a-z]*)(?:#([\w-]+))?(?:\.([\w-]+))?(?:\[([\w-]+)(?:="([^"]*)")?\])?$/.exec(part.trim());
            assert.ok(match, `unsupported selector ${part}`);
            const [, tag, id, cls, attr, value] = match;
            return (!tag || this.tagName === tag.toUpperCase())
                && (!id || this.id === id)
                && (!cls || this.className.split(' ').includes(cls))
                && (!attr
                    || (attr === 'open' ? this.open : value === undefined ? this.attributes.has(attr) : this.getAttribute(attr) === value));
        });
    }
    querySelectorAll(selector: string): FakeElement[] {
        return this.childNodes
            .filter((node): node is FakeElement => node instanceof FakeElement)
            .flatMap(node => [...(node.matches(selector) ? [node] : []), ...node.querySelectorAll(selector)]);
    }
    querySelector(selector: string): FakeElement | null {
        return this.querySelectorAll(selector)[0] ?? null;
    }
}

class FakePage {
    readonly body = new FakeElement('body');
    activeElement: FakeElement = this.body;
    createElement(tag: string): FakeElement {
        return new FakeElement(tag);
    }
    createTextNode(text: string): FakeText {
        return new FakeText(text);
    }
    querySelector(selector: string): FakeElement | null {
        return this.body.querySelector(selector);
    }
    querySelectorAll(selector: string): FakeElement[] {
        return this.body.querySelectorAll(selector);
    }
}

function installPage(t: TestContext, pathname = '/', search = ''): { doc: FakePage; app: FakeElement } {
    const globals = globalThis as unknown as Record<string, unknown>;
    const previous = ['document', 'Node', 'location', 'fetch'].map(key => [key, globals[key]] as const);
    const doc = new FakePage();
    page = doc;
    const app = new FakeElement('div');
    app.setAttribute('id', 'app');
    doc.body.append(app);
    Object.assign(globals, {
        document: doc,
        Node: FakeNode,
        location: { pathname, search, href: `https://typecheck.example${pathname}${search}`, assign: () => {} },
    });
    state.agentSetup?.stop();
    resetAppState();
    resetShellForTests();
    authenticateSession.clear();
    setUnauthorizedHandler(handleUnauthorized);
    state.app = app as unknown as HTMLDivElement;
    t.after(() => {
        state.agentSetup?.stop();
        resetAppState();
        resetShellForTests();
        authenticateSession.clear();
        page = null;
        for (const [key, value] of previous) {
            if (value === undefined) {
                delete globals[key];
            } else {
                globals[key] = value;
            }
        }
    });
    return { doc, app };
}

const GUILD = '100000000000000001';

function person(userId: string): Authority {
    return {
        guildId: GUILD,
        userId,
        owner: false,
        administrator: true,
        manageGuild: true,
        roles: [],
        capabilities: [...CAPABILITIES],
    };
}

const EARLIER = person('100000000000000010');
const NEWER = person('100000000000000020');

type Answer = Response | Promise<Response>;

// An offline TypeCheck server: each route answers from a function the test can replace, and every logout is recorded
// with the token it was sent with.
function server(overrides: Record<string, (token: string) => Answer> = {}) {
    const ended: string[] = [];
    const calls: string[] = [];
    const routes: Record<string, (token: string) => Answer> = {
        '/api/config': () => Response.json({ clientId: '123', dashboardUrl: '/setup' }),
        '/api/auth/start': () => Response.json({ nonce: 'nonce' }),
        '/api/auth/logout': () => Response.json({ ok: true }),
        me: () => Response.json(state.authority ?? EARLIER),
        meta: () => Response.json({ name: 'Test server', roles: [], channels: [] }),
        settings: () => Response.json({ value: { ...DEFAULT_SETTINGS }, revision: 1 }),
        grants: () => Response.json([]),
        ...overrides,
    };
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = String(input).replace(`/api/g/${GUILD}/`, '').split('?')[0]!;
        const token = String((init?.headers as Record<string, string>)?.Authorization ?? '').replace('Bearer ', '');
        calls.push(path);
        if (path === '/api/auth/logout') {
            ended.push(token);
        }
        return (routes[path] ?? (() => Response.json({ error: 'route_not_found' }, { status: 404 })))(token);
    }) as typeof fetch;
    return { ended, calls, routes };
}

const issued = (sessionToken: string, authority = EARLIER, accessToken: string | undefined = `oauth-${sessionToken}`) =>
    Response.json({ sessionToken, accessToken, authority });
const expired = () => Response.json({ error: 'session_expired' }, { status: 401 });

async function installSdk(): Promise<SDK> {
    const sdk: SDK = {
        guildId: GUILD,
        ready: async () => {},
        commands: {
            authorize: async () => ({ code: 'code' }),
            authenticate: async () => {},
            openExternalLink: async () => {},
        },
    };
    await acquireReadySdk('123', () => sdk);
    return sdk;
}

const press = (app: FakeElement, label: string) => {
    const found = app.querySelectorAll('button').filter(button => button.textContent === label);
    assert.equal(found.length, 1, `one "${label}" button`);
    found[0]!.click();
};

// An open dashboard whose Discord token is held, so that an expired session renews silently.
async function openDashboard(t: TestContext, overrides: Record<string, (token: string) => Answer> = {}) {
    const { doc, app } = installPage(t);
    const remote = server({ '/api/auth/exchange': () => issued('session-1'), ...overrides });
    await installSdk();
    await start(false);
    press(app, 'Connect in Discord');
    await until('the first sign-in', () => state.session === 'session-1' && state.agentSetup !== undefined);
    state.page = 'Permissions';
    await render();
    return { doc, app, ...remote };
}

const superseded = (error: unknown) => error instanceof SessionSupersededError && isAbortError(error);

// ---------------------------------------------------------------------------
// activityAuth: the attempt itself
// ---------------------------------------------------------------------------

type Stage = 'start' | 'authorize' | 'exchange' | 'authenticate' | 'renew';

function authFlow() {
    const reached: string[] = [];
    const discarded: string[] = [];
    let held: { stage: Stage; gate: Gate<void> } | null = null;
    let count = 0;
    const pass = async (stage: Stage) => {
        reached.push(stage);
        if (held?.stage === stage) {
            const waiting = held.gate;
            held = null;
            await waiting.promise;
        }
    };
    const connect = activityAuth({
        start: async () => { await pass('start'); return 'nonce'; },
        authorize: async () => { await pass('authorize'); return 'code'; },
        exchange: async () => { const id = ++count; await pass('exchange'); return { session: `s${id}`, access: `a${id}` }; },
        renew: async access => { const id = ++count; await pass('renew'); return { session: `s${id}-from-${access}`, access: '' }; },
        authenticate: async () => pass('authenticate'),
        accessToken: auth => auth.access,
        discard: auth => { discarded.push(auth.session); },
    });
    const hold = (stage: Stage) => {
        const waiting = gate<void>();
        held = { stage, gate: waiting };
        return waiting;
    };
    return { connect, reached, discarded, hold };
}

test('a cancelled sign-in stops at the stage it is in and ends only a session it was already issued', async () => {
    const expectations: [Stage, string[]][] = [
        ['start', []],
        ['authorize', []],
        ['exchange', ['s1']],
        ['authenticate', ['s1']],
    ];
    for (const [stage, discarded] of expectations) {
        for (const outcome of ['resolves', 'rejects'] as const) {
            const f = authFlow();
            const held = f.hold(stage);
            const cancelled = f.connect();
            cancelled.catch(() => {});
            await until(stage, () => f.reached.at(-1) === stage);
            f.connect.clear();
            if (outcome === 'resolves') {
                held.resolve();
            } else {
                held.reject(new HttpError('discord_http_503', 503));
            }
            await assert.rejects(cancelled, superseded, `${stage} ${outcome}`);
            assert.equal(f.reached.at(-1), stage, 'no later stage runs');
            const issuedOne = outcome === 'resolves' || stage === 'authenticate';
            assert.deepEqual(f.discarded, issuedOne ? discarded : [], `${stage} ${outcome}`);
            // Its Discord token was not kept: the next connect signs in from the beginning.
            f.reached.length = 0;
            await f.connect();
            assert.deepEqual(f.reached, ['start', 'authorize', 'exchange', 'authenticate']);
        }
    }
});

test('a cancelled renewal neither publishes nor falls back to a new sign-in', async () => {
    for (const [stage, outcome, discarded] of [
        ['start', 'resolves', []],
        ['renew', 'resolves', ['s2-from-a1']],
        ['renew', 'rejects', []],
    ] as const) {
        const f = authFlow();
        await f.connect();
        f.reached.length = 0;
        const held = f.hold(stage);
        const cancelled = f.connect();
        cancelled.catch(() => {});
        await until(stage, () => f.reached.at(-1) === stage);
        f.connect.clear();
        if (outcome === 'resolves') {
            held.resolve();
        } else {
            // A 401 normally means "sign in again". After a logout it must not.
            held.reject(new HttpError('discord_http_401', 401));
        }
        await assert.rejects(cancelled, superseded);
        assert.equal(f.reached.at(-1), stage);
        assert.deepEqual(f.discarded, discarded);
    }
});

test('clear() in the same turn as connect() cancels it before it does anything', async () => {
    const f = authFlow();
    const cancelled = f.connect();
    f.connect.clear();
    await assert.rejects(cancelled, superseded);
    assert.deepEqual(f.reached, []);
    assert.deepEqual(f.discarded, []);
});

test('a connect after clear() runs its own attempt, and the older one cannot replace its Discord token', async () => {
    const f = authFlow();
    const held = f.hold('exchange');
    const older = f.connect();
    older.catch(() => {});
    await until('exchange', () => f.reached.at(-1) === 'exchange');
    f.connect.clear();
    const newer = f.connect();
    assert.notEqual(older, newer);
    assert.equal((await newer).session, 's2');
    held.resolve();
    await assert.rejects(older, superseded);
    assert.deepEqual(f.discarded, ['s1']);
    // The held token is the newer one's.
    assert.equal((await f.connect()).session, 's3-from-a2');
});

test('serializeConnection shares a run within a scope and keeps a newer run when an older one finishes', async () => {
    let scope = 0;
    const gates = [gate<string>(), gate<string>()];
    const run = serializeConnection((value: number) => gates[value]!.promise, () => scope);
    const first = run();
    assert.equal(run(), first);
    scope = 1;
    const second = run();
    assert.notEqual(second, first);
    gates[0]!.resolve('older');
    assert.equal(await first, 'older');
    assert.equal(run(), second, 'the older run must not clear the newer pending one');
    gates[1]!.resolve('newer');
    assert.equal(await second, 'newer');
});

// ---------------------------------------------------------------------------
// The one publication point in state.ts
// ---------------------------------------------------------------------------

test('publishSession refuses an attempt that a logout or a newer session overtook', t => {
    installPage(t);
    const before = beginSessionAttempt();
    assert.equal(publishSession(before, { sessionToken: 'one', authority: EARLIER }), true);
    // Two callers of one attempt publish the same session.
    assert.equal(publishSession(before, { sessionToken: 'one', authority: EARLIER }), true);
    // A different session arrived meanwhile, without a logout in between.
    assert.equal(publishSession(before, { sessionToken: 'late', authority: NEWER }), false);
    assert.equal(state.session, 'one');
    assert.equal(state.authority, EARLIER);

    const renewal = beginSessionAttempt();
    const generation = sessionGeneration();
    assert.equal(endSessionState(), 'one');
    assert.equal(sessionGeneration(), generation + 1);
    assert.equal(isCurrentAttempt(renewal), false);
    assert.equal(publishSession(renewal, { sessionToken: 'two', authority: EARLIER }), false);
    assert.deepEqual([state.session, state.authority, state.settings], ['', null, null]);
});

// ---------------------------------------------------------------------------
// Sign-in, renewal and restore against the real pages
// ---------------------------------------------------------------------------

test('a logout during a renewal keeps the user signed out and ends the renewed session', async t => {
    const renewal = gate<Response>();
    const f = await openDashboard(t, {
        rules: token => (token === 'session-1' ? expired() : Response.json([])),
        '/api/auth/renew': () => renewal.promise,
    });
    const request = api('rules');
    request.catch(() => {});
    await until('the renewal', () => f.calls.includes('/api/auth/renew'));

    const config = gate<Response>();
    f.routes['/api/config'] = () => config.promise;
    press(f.app, 'Log out / reconnect');
    await until('the end of the session', () => state.session === '');
    assert.equal(state.agentSetup, undefined);
    assert.equal(f.app.querySelector('.login'), null, 'signed out before the sign-in screen is even loaded');
    config.resolve(Response.json({ clientId: '123', dashboardUrl: '/setup' }));
    await until('the sign-in screen', () => f.app.querySelector('.login') !== null);

    renewal.resolve(issued('session-2'));
    await assert.rejects(request, superseded);
    await settle();
    assert.deepEqual([state.session, state.authority, state.settings], ['', null, null]);
    assert.equal(state.agentSetup, undefined, 'browser tools are not registered again');
    assert.deepEqual(f.ended, ['session-1', 'session-2']);
    assert.ok(f.app.querySelector('.login'));
    assert.equal(state.status?.hidden, true, 'no error on the sign-in screen');
    assert.equal(f.calls.filter(path => path === 'rules').length, 1, 'the old request is not repeated');
});

test('a logout during a sign-in keeps the user signed out and ends the exchanged session', async t => {
    const exchange = gate<Response>();
    const { app } = installPage(t);
    const f = server({ '/api/auth/exchange': () => exchange.promise });
    await installSdk();
    await start(false);
    press(app, 'Connect in Discord');
    await until('the exchange', () => f.calls.includes('/api/auth/exchange'));

    authenticateSession.clear();
    endSessionState();
    exchange.resolve(issued('session-1'));
    await settle();
    assert.deepEqual([state.session, state.authority], ['', null]);
    assert.deepEqual(f.ended, ['session-1']);
    assert.ok(!f.calls.includes('meta'), 'the cancelled sign-in goes no further');
});

test('a logout while the Discord SDK is still connecting starts no sign-in afterwards', async t => {
    const { app } = installPage(t);
    const f = server({ '/api/auth/exchange': () => issued('session-1') });
    const sdk = await installSdk();
    await start(false);
    const handshake = gate<void>();
    sdk.ready = () => handshake.promise;
    press(app, 'Connect in Discord');
    await settle();
    authenticateSession.clear();
    endSessionState();
    handshake.resolve();
    await settle();
    assert.equal(state.session, '');
    assert.ok(!f.calls.includes('/api/auth/start'));
});

for (const [name, answer] of [
    ['succeeds', () => issued('session-late')],
    ['is refused', () => Response.json({ error: 'no_delegated_access' }, { status: 403 })],
    ['finds the Discord token expired', () => Response.json({ error: 'discord_http_401' }, { status: 401 })],
    ['fails on the server', () => Response.json({ error: 'internal_error' }, { status: 503 })],
] as const) {
    test(`a new login stays in place when an earlier renewal ${name}`, async t => {
        const renewal = gate<Response>();
        const f = await openDashboard(t, {
            rules: token => (token === 'session-1' ? expired() : Response.json([])),
            '/api/auth/renew': () => renewal.promise,
        });
        const request = api('rules');
        request.catch(() => {});
        await until('the renewal', () => f.calls.includes('/api/auth/renew'));
        press(f.app, 'Log out / reconnect');
        await until('the sign-in screen', () => f.app.querySelector('.login') !== null);

        f.routes['/api/auth/exchange'] = () => issued('session-2', NEWER);
        press(f.app, 'Connect in Discord');
        await until('the new login', () => state.session === 'session-2' && state.agentSetup !== undefined);
        const panel = state.agentSetup;
        const exchanges = f.calls.filter(path => path === '/api/auth/exchange').length;

        renewal.resolve(answer());
        await assert.rejects(request, superseded);
        await settle();
        assert.equal(state.session, 'session-2');
        assert.equal(state.authority?.userId, NEWER.userId);
        assert.equal(state.agentSetup, panel);
        assert.ok(state.settings);
        assert.equal(f.app.querySelector('.login'), null);
        assert.equal(f.calls.filter(path => path === '/api/auth/exchange').length, exchanges, 'no further sign-in');
        assert.deepEqual(f.ended, name === 'succeeds' ? ['session-1', 'session-late'] : ['session-1']);
    });
}

test('a new login stays in place when an earlier exchange completes', async t => {
    const earlier = gate<Response>();
    const { app } = installPage(t);
    const f = server({ '/api/auth/exchange': () => earlier.promise });
    await installSdk();
    await start(false);
    press(app, 'Connect in Discord');
    await until('the exchange', () => f.calls.includes('/api/auth/exchange'));
    authenticateSession.clear();
    endSessionState();
    await start(false);

    f.routes['/api/auth/exchange'] = () => issued('session-2', NEWER);
    press(app, 'Connect in Discord');
    await until('the new login', () => state.session === 'session-2' && state.agentSetup !== undefined);
    earlier.resolve(issued('session-1'));
    await settle();
    assert.equal(state.session, 'session-2');
    assert.equal(state.authority?.userId, NEWER.userId);
    assert.deepEqual(f.ended, ['session-1']);

    // The Discord token held for the next renewal is the new login's as well.
    let renewedWith = '';
    f.routes['/api/auth/renew'] = () => issued('session-3', NEWER, undefined);
    const plain = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === '/api/auth/renew') {
            renewedWith = JSON.parse(String(init?.body)).accessToken;
        }
        return plain(input, init);
    }) as typeof fetch;
    assert.equal(await handleUnauthorized(), true);
    assert.equal(renewedWith, 'oauth-session-2');
    assert.equal(state.session, 'session-3');
});

test('a sign-in overtaken after it was published does not fill in metadata, settings or browser tools', async t => {
    for (const held of ['meta', 'settings']) {
        const answer = gate<Response>();
        const { app } = installPage(t);
        const f = server({ '/api/auth/exchange': () => issued('session-1'), [held]: () => answer.promise });
        await installSdk();
        await start(false);
        press(app, 'Connect in Discord');
        await until(held, () => f.calls.includes(held));
        assert.equal(state.session, 'session-1');
        const metadata = state.meta;
        authenticateSession.clear();
        revokeSession(endSessionState());
        answer.resolve(
            held === 'meta'
                ? Response.json({ name: 'Late', roles: [], channels: [] })
                : Response.json({ value: { ...DEFAULT_SETTINGS, enforcement: true }, revision: 9 }),
        );
        await settle();
        assert.equal(state.meta, metadata);
        assert.equal(state.settings, null);
        assert.equal(state.agentSetup, undefined);
        assert.equal(app.querySelector('.shell'), null);
        assert.deepEqual(f.ended, ['session-1']);
    }
});

test('a browser dashboard restore that was overtaken is ended and not published', async t => {
    for (const newer of ['', 'session-new']) {
        const restore = gate<Response>();
        const { app } = installPage(t, '/setup');
        const f = server({ '/api/auth/browser/session': () => restore.promise });
        const setup = renderBrowserSetup(app as unknown as HTMLDivElement, render);
        await until('the restore', () => f.calls.includes('/api/auth/browser/session'));
        endSessionState();
        if (newer) {
            state.guild = GUILD;
            assert.equal(publishSession(beginSessionAttempt(), { sessionToken: newer, authority: NEWER }), true);
        }
        restore.resolve(Response.json({ sessionToken: 'session-restored', guildId: '100000000000000099', authority: EARLIER }));
        await setup;
        await settle();
        assert.equal(state.session, newer);
        assert.equal(state.authority?.userId, newer ? NEWER.userId : undefined);
        assert.notEqual(state.guild, '100000000000000099');
        assert.deepEqual(f.ended, ['session-restored']);
        assert.equal(state.status?.hidden, true);
    }
});

test('a browser dashboard restore still signs in when nothing overtakes it', async t => {
    const { app } = installPage(t, '/setup');
    const f = server({
        '/api/auth/browser/session': () => Response.json({ sessionToken: 'session-restored', guildId: GUILD, authority: EARLIER }),
    });
    await renderBrowserSetup(app as unknown as HTMLDivElement, render);
    assert.equal(state.session, 'session-restored');
    assert.equal(state.page, 'Agent setup');
    assert.ok(state.agentSetup);
    assert.deepEqual(f.ended, []);
});

test('answers for an ended session change nothing in the session that followed', async t => {
    const answers = {
        dashboard: gate<Response>(),
        images: gate<Response>(),
        groups: gate<Response>(),
        'events/export': gate<Response>(),
        me: gate<Response>(),
    };
    installPage(t);
    const f = server(Object.fromEntries(Object.entries(answers).map(([path, answer]) => [path, () => answer.promise])));
    state.guild = GUILD;
    publishSession(beginSessionAttempt(), { sessionToken: 'session-1', authority: EARLIER });
    const late = [api('dashboard'), api('images'), api('groups'), blobRequest('events/export'), api('me')];
    late.forEach(request => request.catch(() => {}));

    endSessionState();
    publishSession(beginSessionAttempt(), { sessionToken: 'session-2', authority: NEWER });
    let stopped = 0;
    state.agentSetup = { mount() {}, stop() { stopped++; } };
    answers.dashboard.resolve(Response.json({ settings: { value: { ...DEFAULT_SETTINGS, enforcement: true }, revision: 7 } }));
    answers.images.resolve(expired());
    answers.groups.resolve(Response.json({ error: 'server_management_required' }, { status: 403 }));
    answers['events/export'].resolve(expired());
    answers.me.reject(new TypeError('Failed to fetch'));
    for (const request of late) {
        await assert.rejects(request, superseded);
    }
    assert.equal(state.session, 'session-2');
    assert.equal(state.authority, NEWER);
    assert.equal(state.settings, null);
    assert.equal(stopped, 0);
    assert.ok(!f.calls.includes('/api/auth/start'), 'no renewal is started for the ended session');
});

test('a late rejection of a renewed session leaves the renewed one and its browser tools alone', async t => {
    installPage(t);
    const revoked = gate<Response>();
    server({ rules: () => revoked.promise });
    state.guild = GUILD;
    state.session = 'session-1';
    let stopped = 0;
    state.agentSetup = { mount() {}, stop() { stopped++; } };
    const request = api('rules');
    request.catch(() => {});
    // The same sign-in goes on under a renewed token, so this is not a new generation.
    state.session = 'session-2';
    revoked.resolve(Response.json({ error: 'server_management_required' }, { status: 403 }));
    await assert.rejects(request, /server_management_required/);
    assert.equal(state.session, 'session-2');
    assert.equal(stopped, 0);
});

test('a failed renewal does not end a newer session published while it ran', async t => {
    const renewal = gate<Response>();
    const f = await openDashboard(t, {
        rules: token => (token === 'session-1' ? expired() : Response.json(['answered'])),
        '/api/auth/renew': () => renewal.promise,
    });
    const request = api('rules');
    await until('the renewal', () => f.calls.includes('/api/auth/renew'));
    assert.equal(publishSession(beginSessionAttempt(), { sessionToken: 'session-2', authority: NEWER }), true);
    renewal.resolve(Response.json({ error: 'internal_error' }, { status: 503 }));
    assert.deepEqual(await request, ['answered']);
    assert.equal(state.session, 'session-2');
    assert.equal(state.authority, NEWER);
    assert.deepEqual(f.ended, []);
});

test('a revocation that hangs, fails or throws neither blocks sign-out nor touches the next session', async t => {
    const failures: [string, () => Answer][] = [
        ['hangs', () => new Promise<Response>(() => {})],
        ['is offline', () => Promise.reject(new TypeError('Failed to fetch'))],
        ['is refused', () => expired()],
        ['throws', () => { throw new Error('fetch is unavailable'); }],
    ];
    const unhandled: unknown[] = [];
    const record = (error: unknown) => unhandled.push(error);
    process.on('unhandledRejection', record);
    t.after(() => { process.off('unhandledRejection', record); });
    for (const [name, answer] of failures) {
        const renewal = gate<Response>();
        const f = await openDashboard(t, {
            rules: token => (token === 'session-1' ? expired() : Response.json([])),
            '/api/auth/renew': () => renewal.promise,
            '/api/auth/exchange': () => issued('session-1', EARLIER),
            '/api/auth/logout': answer,
        });
        const request = api('rules');
        request.catch(() => {});
        await until('the renewal', () => f.calls.includes('/api/auth/renew'));
        press(f.app, 'Log out / reconnect');
        await until(`sign-in screen when it ${name}`, () => f.app.querySelector('.login') !== null);
        f.routes['/api/auth/exchange'] = () => issued('session-2', NEWER);
        press(f.app, 'Connect in Discord');
        await until('the new login', () => state.session === 'session-2' && state.agentSetup !== undefined);
        renewal.resolve(issued(`session-late-${name}`));
        await settle();
        assert.equal(state.session, 'session-2', name);
        assert.equal(f.app.querySelector('.login'), null, name);
        assert.ok(!f.ended.includes('session-2'), name);
        assert.equal(f.ended.at(-1), `session-late-${name}`);
    }
    assert.deepEqual(unhandled, []);
});

test('revokeSession never ends the current session and asks once per token', async t => {
    installPage(t);
    const f = server();
    state.session = 'session-current';
    revokeSession('session-current');
    revokeSession('');
    revokeSession(undefined);
    revokeSession('session-once');
    revokeSession('session-once');
    await settle();
    assert.deepEqual(f.ended, ['session-once']);
    assert.equal(state.session, 'session-current');
});

test('a sign-in screen that was still loading does not replace a dashboard that opened meanwhile', async t => {
    const config = gate<Response>();
    const f = await openDashboard(t);
    f.routes['/api/config'] = () => config.promise;
    press(f.app, 'Log out / reconnect');
    await until('the end of the session', () => state.session === '');
    assert.equal(publishSession(beginSessionAttempt(), { sessionToken: 'session-2', authority: NEWER }), true);
    await render();
    config.resolve(Response.json({ clientId: '123', dashboardUrl: '/setup' }));
    await settle();
    assert.equal(state.session, 'session-2');
    assert.equal(f.app.querySelector('.login'), null);
    assert.ok(f.app.querySelector('.shell'));
});

// Discord opens the Activity with a frame_id, and start() then connects by itself. On /setup it restores the session.
const AUTOMATIC = [
    { name: 'the Activity', pathname: '/', search: '?frame_id=1', step: '/api/auth/start' },
    { name: '/setup', pathname: '/setup', search: '', step: '/api/auth/browser/session' },
];

for (const { name, pathname, search, step } of AUTOMATIC) {
    test(`a start of ${name} that waited through a logout neither signs in nor draws a screen`, async t => {
        for (const outcome of ['answers', 'fails']) {
            const { app } = installPage(t, pathname, search);
            const config = gate<Response>();
            const f = server({ '/api/config': () => config.promise, [step]: () => expired() });
            await installSdk();
            const waiting = start();
            waiting.catch(() => {});
            // There is no session yet, so only the generation can tell that a logout came in between.
            assert.equal(state.session, '');
            endSessionState();
            app.replaceChildren('the screen after the logout');
            if (outcome === 'answers') {
                config.resolve(Response.json({ clientId: '123', dashboardUrl: '/late', preview: true }));
                await waiting;
            } else {
                config.reject(new TypeError('Failed to fetch'));
                await assert.rejects(waiting, superseded);
            }
            await settle();
            assert.ok(!f.calls.includes(step), outcome);
            assert.equal(app.textContent, 'the screen after the logout');
            assert.equal(state.preview, false);
            assert.equal(state.browserDashboardUrl, '/setup');
        }
    });

    test(`a start of ${name} that a newer start overtook leaves everything to the newer one`, async t => {
        const { app } = installPage(t, pathname, search);
        const config = gate<Response>();
        const f = server({ '/api/config': () => config.promise, [step]: () => expired() });
        await installSdk();
        const older = start();
        f.routes['/api/config'] = () => Response.json({ clientId: '123', dashboardUrl: '/setup' });
        await start(false);
        const screen = app.querySelector('.login');
        assert.ok(screen);
        config.resolve(Response.json({ clientId: '123', dashboardUrl: '/setup' }));
        await older;
        await settle();
        assert.equal(app.querySelector('.login'), screen);
        assert.ok(!f.calls.includes(step));
    });
}

// The sign-in screen is up, a second start() waits for its configuration, and the user presses Connect meanwhile.
async function connectDuringStart(t: TestContext) {
    const { app } = installPage(t, '/', '?frame_id=1');
    const exchange = gate<Response>();
    const config = gate<Response>();
    const f = server({ '/api/auth/exchange': () => exchange.promise });
    await installSdk();
    await start(false);
    const screen = app.querySelector('.login');
    f.routes['/api/config'] = () => config.promise;
    const waiting = start();
    press(app, 'Connect in Discord');
    await until('the exchange', () => f.calls.includes('/api/auth/exchange'));
    const answerConfig = async () => {
        f.routes['/api/config'] = () => Response.json({ clientId: '123', dashboardUrl: '/setup' });
        config.resolve(Response.json({ clientId: '123', dashboardUrl: '/setup' }));
        await waiting;
        await settle();
    };
    const exchanges = () => f.calls.filter(path => path === '/api/auth/exchange').length;
    return { app, f, screen, exchange, answerConfig, exchanges };
}

test('a delayed start leaves the screen to a newer sign-in that is underway', async t => {
    const { app, f, screen, exchange, answerConfig, exchanges } = await connectDuringStart(t);
    await answerConfig();
    assert.equal(app.querySelector('.login'), screen, 'the screen is not drawn over the running sign-in');
    assert.equal(exchanges(), 1);
    exchange.resolve(issued('session-1'));
    await until('the dashboard', () => app.querySelector('.shell') !== null);
    assert.equal(state.session, 'session-1');
    assert.deepEqual(f.ended, []);
});

test('a sign-in that fails after a start gave way to it still ends on the sign-in screen, without a retry', async t => {
    const { app, screen, exchange, answerConfig, exchanges } = await connectDuringStart(t);
    await answerConfig();
    exchange.resolve(Response.json({ error: 'internal_error' }, { status: 503 }));
    await until('a new sign-in screen', () => app.querySelector('.login') !== screen);
    await settle();
    assert.match(state.status?.textContent ?? '', /could not complete sign-in/);
    assert.equal(state.status?.isConnected, true);
    assert.equal(exchanges(), 1);
});

test('a delayed start does not connect by itself after the user tried and failed', async t => {
    const { app, screen, exchange, answerConfig, exchanges } = await connectDuringStart(t);
    exchange.resolve(Response.json({ error: 'internal_error' }, { status: 503 }));
    await settle();
    await answerConfig();
    assert.notEqual(app.querySelector('.login'), screen);
    assert.equal(exchanges(), 1);
});

test('a session that is lost while an earlier loss is still loading its screen still ends on the sign-in screen', async t => {
    const config = gate<Response>();
    const f = await openDashboard(t, {
        '/api/auth/renew': () => Response.json({ error: 'no_delegated_access' }, { status: 403 }),
    });
    f.routes['/api/config'] = () => config.promise;
    const first = handleUnauthorized();
    await until('the end of the session', () => state.session === '');
    publishSession(beginSessionAttempt(), { sessionToken: 'session-2', authority: NEWER });
    f.routes['/api/auth/exchange'] = () => Response.json({ error: 'no_delegated_access' }, { status: 403 });
    f.routes['/api/config'] = () => Response.json({ clientId: '123', dashboardUrl: '/setup' });
    assert.equal(await handleUnauthorized(), false);
    config.resolve(Response.json({ clientId: '123', dashboardUrl: '/setup' }));
    assert.equal(await first, false);
    assert.equal(state.session, '');
    assert.ok(f.app.querySelector('.login'));
});

// ---------------------------------------------------------------------------
// pages/setup.ts
// ---------------------------------------------------------------------------

test('a restore does not replace a session that was published without a logout in between', async t => {
    const restore = gate<Response>();
    const { app } = installPage(t, '/setup');
    const f = server({ '/api/auth/browser/session': () => restore.promise });
    const setup = renderBrowserSetup(app as unknown as HTMLDivElement, render);
    await until('the restore', () => f.calls.includes('/api/auth/browser/session'));
    state.guild = GUILD;
    const generation = sessionGeneration();
    publishSession(beginSessionAttempt(), { sessionToken: 'session-new', authority: NEWER });
    restore.resolve(Response.json({ sessionToken: 'session-restored', guildId: '100000000000000099', authority: EARLIER }));
    await setup;
    await settle();
    assert.equal(sessionGeneration(), generation);
    assert.deepEqual([state.guild, state.session, state.authority], [GUILD, 'session-new', NEWER]);
    assert.deepEqual(f.ended, ['session-restored']);
    assert.ok(!f.calls.includes('meta'), 'the refused restore loads nothing');
});

// Restores session-1 on /setup and stops while the given request is open.
async function restoreUntil(t: TestContext, held: 'meta' | 'settings') {
    const answer = gate<Response>();
    const { app } = installPage(t, '/setup');
    const f = server({
        '/api/auth/browser/session': () => Response.json({ sessionToken: 'session-1', guildId: GUILD, authority: EARLIER }),
        [held]: token => (token === 'session-1' ? answer.promise : Response.json({ error: 'unexpected' }, { status: 500 })),
    });
    const setup = renderBrowserSetup(app as unknown as HTMLDivElement, render);
    await until(held, () => f.calls.includes(held));
    assert.equal(state.session, 'session-1');
    return { app, f, answer, setup };
}

const takeOver = {
    'after a logout': () => { endSessionState(); },
    'without a logout': () => {},
};

for (const [how, before] of Object.entries(takeOver)) {
    for (const held of ['meta', 'settings'] as const) {
        test(`late ${held} of a restored session does not reach the session that followed ${how}`, async t => {
            const { app, f, answer, setup } = await restoreUntil(t, held);
            before();
            publishSession(beginSessionAttempt(), { sessionToken: 'session-2', authority: NEWER });
            const metadata = { name: 'Newer', roles: [], channels: [] };
            const settings = { value: { ...DEFAULT_SETTINGS }, revision: 5 };
            Object.assign(state, { meta: metadata, settings, page: 'Permissions' });
            answer.resolve(held === 'meta'
                ? Response.json({ name: 'Late', roles: [], channels: [] })
                : Response.json({ value: { ...DEFAULT_SETTINGS, enforcement: true }, revision: 9 }));
            await setup;
            await settle();
            assert.equal(state.meta, metadata);
            assert.equal(state.page, 'Permissions');
            assert.equal(state.agentSetup, undefined);
            assert.equal(app.querySelector('.shell'), null);
            assert.equal(state.session, 'session-2');
            assert.equal(state.settings, settings);
            assert.deepEqual(f.ended, []);
        });

        test(`a late 401 for ${held} does not clear the session that followed ${how}`, async t => {
            const { f, answer, setup } = await restoreUntil(t, held);
            let stopped = 0;
            // The takeover happens inside the 401 itself, the last moment before setup.ts sees the error.
            setUnauthorizedHandler(async () => {
                before();
                publishSession(beginSessionAttempt(), { sessionToken: 'session-2', authority: NEWER });
                state.settings = { value: { ...DEFAULT_SETTINGS }, revision: 5 };
                state.agentSetup = { mount() {}, stop() { stopped++; } };
                return false;
            });
            answer.resolve(expired());
            await setup;
            await settle();
            assert.deepEqual([state.session, state.authority, state.settings?.revision], ['session-2', NEWER, 5]);
            assert.equal(stopped, 0);
            assert.equal(state.status?.hidden, true, 'the old error is not shown');
            assert.deepEqual(f.ended, []);
        });
    }
}

test('a 401 for the restored session itself still signs out and says so', async t => {
    for (const handler of [handleUnauthorized, null]) {
        const { app, answer, setup } = await restoreUntil(t, 'meta');
        setUnauthorizedHandler(handler);
        answer.resolve(expired());
        await setup;
        assert.deepEqual([state.session, state.authority, state.settings], ['', null, null]);
        assert.equal(state.status?.isConnected, true);
        assert.match(state.status?.textContent ?? '', /session expired/i);
        assert.ok(app.querySelector('form'));
    }
});

test('Reconnect Agent setup does not hand its answer to another sign-in', async t => {
    for (const [status, body] of [[200, EARLIER], [401, { error: 'session_expired' }]] as const) {
        const answer = gate<Response>();
        const { app } = installPage(t);
        const f = server({ me: () => answer.promise });
        // Registers this page's reconnect handler, which would end the session if it ran.
        state.guild = GUILD;
        await renderBrowserSetup(app as unknown as HTMLDivElement, render, {
            skipSessionCheck: true,
            onReconnect: () => { endSessionState(); },
        });
        publishSession(beginSessionAttempt(), { sessionToken: 'session-1', authority: EARLIER });
        setUnauthorizedHandler(async () => {
            publishSession(beginSessionAttempt(), { sessionToken: 'session-2', authority: NEWER });
            return false;
        });
        const section = element('section');
        app.append(section);
        setupPage(section as unknown as HTMLElement);
        press(section, 'Reconnect Agent setup');
        await until('the check', () => f.calls.includes('me'));
        if (status === 200) {
            publishSession(beginSessionAttempt(), { sessionToken: 'session-2', authority: NEWER });
        }
        answer.resolve(Response.json(body, { status }));
        await settle();
        assert.deepEqual([state.session, state.authority], ['session-2', NEWER]);
        assert.equal(state.agentSetup, undefined);
    }
});

test('an SDK handshake that finishes late does not replace the instance a newer connect uses', async t => {
    installPage(t);
    const slow = gate<void>();
    const make = (ready: () => Promise<void>): SDK => ({
        guildId: GUILD,
        ready,
        commands: { authorize: async () => ({ code: '' }), authenticate: async () => {}, openExternalLink: async () => {} },
    });
    const older = acquireReadySdk('123', () => make(() => slow.promise));
    const current = await acquireReadySdk('123', () => make(async () => {}));
    slow.resolve();
    assert.equal(await older, current);
    assert.equal(state.sdk, current);
});

// ---------------------------------------------------------------------------
// Dialog focus
// ---------------------------------------------------------------------------

const element = (tag: string, props: Partial<FakeElement> = {}, ...children: FakeElement[]) => {
    const el = Object.assign(new FakeElement(tag), props);
    el.append(...children);
    return el;
};
const openModal = (body: FakeElement) =>
    modal('Title', 'Description', body as unknown as HTMLElement, []) as unknown as FakeElement;

test('a dialog opens on its first visible writable control', t => {
    const { doc } = installPage(t);
    const target = element('textarea');
    const body = element('form', {},
        element('input', { type: 'hidden' }),
        element('input', { type: 'submit' }),
        element('input', { disabled: true }),
        element('input', { readOnly: true }),
        element('select', { hidden: true }),
        element('div', { hidden: true }, element('input')),
        element('div', { inert: true }, element('input')),
        element('fieldset', { disabled: true }, element('input')),
        Object.assign(element('input'), { checkVisibility: () => false }),
        target,
        element('input'));
    const dialog = openModal(body);
    assert.equal(doc.activeElement, target);
    dialog.close();
});

test('a dialog without a writable control opens on its close button, never on a danger button', async t => {
    const { doc } = installPage(t);
    const answer = confirmAction('Delete rule?', 'Synthetic');
    assert.equal(doc.activeElement.getAttribute('aria-label'), 'Close dialog');
    doc.activeElement.click();
    assert.equal(await answer, false);

    const dialog = openModal(element('div', {}, element('input', { readOnly: true })));
    assert.equal(doc.activeElement.getAttribute('aria-label'), 'Close dialog');
    dialog.close();
});

test('nested dialogs give focus back one level at a time', async t => {
    const { doc, app } = installPage(t);
    const opener = element('button');
    app.append(opener);
    opener.focus();
    const inner = element('button');
    const field = element('input');
    const outerDialog = openModal(element('div', {}, field, inner));
    assert.equal(doc.activeElement, field);
    inner.focus();
    const innerDialog = openModal(element('div'));
    innerDialog.dispatchEvent(new FakeEvent('keydown', 'Escape'));
    await until('the inner dialog is gone', () => !innerDialog.isConnected);
    assert.equal(doc.activeElement, inner);
    outerDialog.dispatchEvent(new FakeEvent('keydown', 'Escape'));
    await until('the outer dialog is gone', () => !outerDialog.isConnected);
    assert.equal(doc.activeElement, opener);
});

test('a close event that arrives late does not take focus from what the user is on by then', async t => {
    const { doc, app } = installPage(t);
    const opener = element('button');
    const next = element('button');
    app.append(opener, next);
    const retry = () => new Promise<void>(resolve => setTimeout(resolve, 5));

    // Focus moved to another control on the page.
    opener.focus();
    const first = openModal(element('div'));
    first.close();
    next.focus();
    assert.equal(first.isConnected, true, 'the close event is still to come');
    await until('the dialog is gone', () => !first.isConnected);
    await retry();
    assert.equal(doc.activeElement, next);

    // The sequence from the browser run: a second dialog opened and lost its opener before the first one's event.
    const content = element('main');
    content.setAttribute('id', 'main-content');
    app.append(content);
    opener.focus();
    const second = openModal(element('div'));
    second.close();
    const leaving = element('button');
    content.append(leaving);
    leaving.focus();
    const third = openModal(element('div', {}, element('input')));
    leaving.remove();
    await until('the second dialog is gone', () => !second.isConnected);
    assert.equal(doc.activeElement.tagName, 'INPUT', 'focus stays in the open dialog');
    third.close();
    await until('focus on the page content', () => doc.activeElement === content);
    assert.notEqual(doc.activeElement, opener);
});

test('an opener that is gone hands focus to the dialog underneath, else to the page content', async t => {
    const { doc, app } = installPage(t);
    const content = element('main');
    content.setAttribute('id', 'main-content');
    app.append(content);
    const opener = element('button');
    content.append(opener);
    opener.focus();
    const field = element('input');
    const inner = element('button');
    const outerDialog = openModal(element('div', {}, field, inner));
    inner.focus();
    const innerDialog = openModal(element('div'));
    inner.remove();
    innerDialog.close();
    await until('focus on the dialog underneath', () => doc.activeElement === field);
    opener.remove();
    outerDialog.close();
    await until('focus on the page content', () => doc.activeElement === content);
});

test('a button that stays busy until its dialog is answered gets focus back afterwards', async t => {
    const { doc, app } = installPage(t);
    const opener = element('button', { disabled: true });
    opener.setAttribute('aria-busy', 'true');
    app.append(opener);
    // The browser has already moved focus off the disabled button, but it is the one that opened the dialog.
    assert.equal(doc.activeElement, doc.body);
    const answer = confirmAction('Delete rule?', 'Synthetic').finally(() => {
        opener.disabled = false;
        opener.removeAttribute('aria-busy');
    });
    doc.activeElement.click();
    assert.equal(await answer, false);
    await until('focus on the opener', () => doc.activeElement === opener);

    // If the user is already somewhere else by then, focus is left there.
    const elsewhere = element('button');
    app.append(elsewhere);
    const dialog = openModal(element('div'));
    opener.disabled = true;
    dialog.close();
    await until('the dialog is gone', () => !dialog.isConnected);
    elsewhere.focus();
    opener.disabled = false;
    await new Promise<void>(resolve => setTimeout(resolve, 5));
    assert.equal(doc.activeElement, elsewhere);
});

test('when Discord never answers, the sign-in screen explains why and Try again connects', async t => {
    const { app } = installPage(t);
    server({ '/api/auth/exchange': () => issued('session-1') });
    const sdk = await installSdk();
    let requests = 0;
    sdk.commands.authorize = async () => {
        requests++;
        return requests === 1 ? new Promise<never>(() => {}) : { code: 'code' };
    };
    await start(false);
    // Only the wait for Discord uses the 15 second deadline; run that one at once.
    const realSetTimeout = globalThis.setTimeout;
    t.mock.method(globalThis, 'setTimeout', ((run: () => void, ms?: number) =>
        realSetTimeout(run, ms === 15000 ? 1 : ms)) as typeof setTimeout);
    press(app, 'Connect in Discord');
    for (let i = 0; i < 100 && !/has not answered/.test(app.textContent); i++) {
        await new Promise<void>(resolve => realSetTimeout(resolve, 2));
    }
    assert.match(app.textContent, /main Discord window/);
    press(app, 'Try again');
    await until('the session from the second request', () => state.session === 'session-1');
    assert.equal(requests, 2);
});
