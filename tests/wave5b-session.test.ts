import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test } from 'node:test';
import {
    api,
    blobRequest,
    fail,
    getRenderAbortSignal,
    HttpError,
    message,
    setRenderAbortSignal,
    setUnauthorizedHandler,
} from '../activity/src/api.js';
import {
    activityAuth,
    isAuthRevocationError,
    validateAuthorizeUrl,
} from '../activity/src/connection.js';
import {
    acquireReadySdk,
    authenticateSession,
    cancelActiveRender,
    handleUnauthorized,
    render,
    resetShellForTests,
    syncEnforcementBadge,
    waitForSdkReady,
} from '../activity/src/main.js';
import { registerTools, setupPanel, type BrowserTool } from '../activity/src/onboarding.js';
import { renderBrowserSetup, setupPage } from '../activity/src/pages/setup.js';
import {
    clearAgentSetup,
    legalUrl,
    onSettingsChange,
    resetAppState,
    state,
    type SDK,
} from '../activity/src/state.js';
import { CAPABILITIES, DEFAULT_SETTINGS, type Authority } from '../shared/domain.js';
import type { SetupPlan } from '../shared/onboarding.js';

// Self-contained minimal DOM shim for exercising browser UI modules directly in Node tests.
class MockNode {
    parentNode: MockElement | null = null;
    childNodes: MockNode[] = [];

    get isConnected(): boolean {
        let cur: MockNode | null = this;
        while (cur) {
            if (cur === activeMockDoc?.body) {
                return true;
            }
            cur = cur.parentNode;
        }
        return false;
    }

    get firstChild(): MockNode | null {
        return this.childNodes[0] ?? null;
    }

    get nextSibling(): MockNode | null {
        if (!this.parentNode) {
            return null;
        }
        const idx = this.parentNode.childNodes.indexOf(this);
        return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
    }

    remove(): void {
        if (!this.parentNode) {
            return;
        }
        const idx = this.parentNode.childNodes.indexOf(this);
        if (idx >= 0) {
            this.parentNode.childNodes.splice(idx, 1);
        }
        if (activeMockDoc && isDescendantOrSelf(this, activeMockDoc.activeElement)) {
            activeMockDoc.activeElement = activeMockDoc.body;
        }
        this.parentNode = null;
    }

    replaceWith(...nodes: (MockNode | string)[]): void {
        const parent = this.parentNode;
        if (!parent) {
            return;
        }
        const idx = parent.childNodes.indexOf(this);
        if (idx < 0) {
            return;
        }
        if (activeMockDoc && isDescendantOrSelf(this, activeMockDoc.activeElement)) {
            activeMockDoc.activeElement = activeMockDoc.body;
        }
        this.parentNode = null;
        const wrapped = nodes.map(n => (typeof n === 'string' ? new MockText(n) : n));
        for (const n of wrapped) {
            n.remove();
            n.parentNode = parent;
        }
        parent.childNodes.splice(idx, 1, ...wrapped);
    }
}

class MockText extends MockNode {
    constructor(public data: string) {
        super();
    }
    get textContent(): string {
        return this.data;
    }
    set textContent(v: string) {
        this.data = v;
    }
}

class MockElement extends MockNode {
    tagName: string;
    attributes = new Map<string, string>();
    listeners = new Map<string, Array<(e: any) => void>>();
    dataset: Record<string, string> = {};
    hidden = false;
    disabled = false;
    value = '';
    checked = false;
    multiple = false;
    selected = false;
    placeholder = '';
    name = '';
    min = '';
    max = '';
    step = '';
    accept = '';
    autocomplete = '';
    required = false;
    href = '';
    target = '';
    rel = '';
    onclick: ((e?: any) => any) | null = null;
    onchange: ((e?: any) => any) | null = null;
    oninput: ((e?: any) => any) | null = null;

    constructor(tag: string) {
        super();
        this.tagName = tag.toUpperCase();
    }

    get type(): string {
        return this.attributes.get('type') ?? '';
    }
    set type(v: string) {
        this.attributes.set('type', String(v));
    }

    get className(): string {
        return this.attributes.get('class') ?? '';
    }
    set className(v: string) {
        this.attributes.set('class', v);
    }

    get id(): string {
        return this.attributes.get('id') ?? '';
    }
    set id(v: string) {
        this.attributes.set('id', v);
    }

    get textContent(): string {
        return this.childNodes
            .map(c => (c instanceof MockText ? c.data : (c as MockElement).textContent))
            .join('');
    }
    set textContent(v: string) {
        this.replaceChildren();
        if (v) {
            this.append(new MockText(v));
        }
    }

    get children(): MockElement[] {
        return this.childNodes.filter((c): c is MockElement => c instanceof MockElement);
    }

    get options(): MockElement[] {
        return this.querySelectorAll('option');
    }

    get selectedOptions(): MockElement[] {
        return this.options.filter(o => o.selected);
    }

    setAttribute(key: string, value: string): void {
        this.attributes.set(key, String(value));
        if (key === 'href') {
            this.href = String(value);
        } else if (key === 'target') {
            this.target = String(value);
        } else if (key === 'rel') {
            this.rel = String(value);
        }
    }

    getAttribute(key: string): string | null {
        return this.attributes.get(key) ?? null;
    }

    removeAttribute(key: string): void {
        this.attributes.delete(key);
    }

    hasAttribute(key: string): boolean {
        return this.attributes.has(key);
    }

    append(...nodes: (MockNode | string)[]): void {
        for (const raw of nodes) {
            const node = typeof raw === 'string' ? new MockText(raw) : raw;
            node.remove();
            node.parentNode = this;
            this.childNodes.push(node);
        }
    }

    prepend(...nodes: (MockNode | string)[]): void {
        const wrapped = nodes.map(raw => (typeof raw === 'string' ? new MockText(raw) : raw));
        for (const node of wrapped) {
            node.remove();
            node.parentNode = this;
        }
        this.childNodes.unshift(...wrapped);
    }

    insertBefore(node: MockNode, ref: MockNode | null): MockNode {
        node.remove();
        node.parentNode = this;
        if (!ref) {
            this.childNodes.push(node);
            return node;
        }
        const idx = this.childNodes.indexOf(ref);
        if (idx < 0) {
            this.childNodes.push(node);
        } else {
            this.childNodes.splice(idx, 0, node);
        }
        return node;
    }

    replaceChildren(...nodes: (MockNode | string)[]): void {
        for (const child of [...this.childNodes]) {
            child.remove();
        }
        this.append(...nodes);
    }

    addEventListener(type: string, fn: (e: any) => void): void {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
    }

    dispatchEvent(event: { type: string; defaultPrevented?: boolean; preventDefault?: () => void }): boolean {
        const ev = {
            ...event,
            defaultPrevented: false,
            preventDefault() {
                this.defaultPrevented = true;
            },
        };
        if (ev.type === 'click' && this.onclick) {
            this.onclick(ev);
        }
        for (const fn of this.listeners.get(ev.type) ?? []) {
            fn(ev);
        }
        return !ev.defaultPrevented;
    }

    click(): void {
        if (this.disabled) {
            return;
        }
        this.dispatchEvent({ type: 'click' });
    }

    focus(): void {
        if (activeMockDoc && !this.disabled && this.isConnected) {
            activeMockDoc.activeElement = this;
        }
    }

    matches(selector: string): boolean {
        if (selector.startsWith('.')) {
            const classes = this.className.split(/\s+/).filter(Boolean);
            return selector
                .slice(1)
                .split('.')
                .every(c => classes.includes(c));
        }
        if (selector.startsWith('#')) {
            return this.id === selector.slice(1);
        }
        const attrMatch = /^([a-z0-9-]+)?\[([a-z0-9-]+)(?:="([^"]*)")?\]$/i.exec(selector);
        if (attrMatch) {
            const [, tag, attr, val] = attrMatch;
            if (tag && this.tagName !== tag.toUpperCase()) {
                return false;
            }
            if (val === undefined) {
                return this.hasAttribute(attr!);
            }
            return this.getAttribute(attr!) === val;
        }
        return this.tagName === selector.toUpperCase();
    }

    querySelector(selector: string): MockElement | null {
        return this.querySelectorAll(selector)[0] ?? null;
    }

    querySelectorAll(selector: string): MockElement[] {
        const out: MockElement[] = [];
        const walk = (node: MockElement) => {
            for (const child of node.children) {
                if (child.matches(selector)) {
                    out.push(child);
                }
                walk(child);
            }
        };
        walk(this);
        return out;
    }
}

function isDescendantOrSelf(root: MockNode, target: MockNode | null): boolean {
    let cur: MockNode | null = target;
    while (cur) {
        if (cur === root) {
            return true;
        }
        cur = cur.parentNode;
    }
    return false;
}

interface MockDocument {
    body: MockElement;
    activeElement: MockElement | null;
    modelContext?: unknown;
    createElement(tag: string): MockElement;
    createTextNode(text: string): MockText;
    querySelector(selector: string): MockElement | null;
    querySelectorAll(selector: string): MockElement[];
}

let activeMockDoc: MockDocument | null = null;

function installMockDom(pathname = '/', search = '') {
    const body = new MockElement('body');
    const app = new MockElement('div');
    app.id = 'app';
    body.append(app);
    const doc: MockDocument = {
        body,
        activeElement: body,
        createElement: (tag: string) => new MockElement(tag),
        createTextNode: (text: string) => new MockText(text),
        querySelector: (selector: string) => body.querySelector(selector),
        querySelectorAll: (selector: string) => body.querySelectorAll(selector),
    };
    activeMockDoc = doc;

    const origDocument = (globalThis as any).document;
    const origNode = (globalThis as any).Node;
    const origLocation = (globalThis as any).location;
    const origFetch = globalThis.fetch;

    (globalThis as any).document = doc;
    (globalThis as any).Node = MockNode;
    (globalThis as any).location = {
        pathname,
        search,
        href: `https://typecheck.example${pathname}${search}`,
        origin: 'https://typecheck.example',
        assign: () => {},
    };

    const restore = () => {
        clearAgentSetup();
        resetShellForTests();
        setUnauthorizedHandler(handleUnauthorized);
        setRenderAbortSignal(undefined);
        resetAppState();
        authenticateSession.clear();
        activeMockDoc = null;
        if (origDocument === undefined) {
            delete (globalThis as any).document;
        } else {
            (globalThis as any).document = origDocument;
        }
        if (origNode === undefined) {
            delete (globalThis as any).Node;
        } else {
            (globalThis as any).Node = origNode;
        }
        if (origLocation === undefined) {
            delete (globalThis as any).location;
        } else {
            (globalThis as any).location = origLocation;
        }
        globalThis.fetch = origFetch;
    };

    return { doc, app: app as unknown as HTMLDivElement, restore };
}

const MANAGER: Authority = {
    guildId: '100000000000000001',
    userId: '100000000000000010',
    owner: false,
    administrator: true,
    manageGuild: true,
    roles: [],
    capabilities: [...CAPABILITIES],
};

function samplePlan(status: SetupPlan['status'] = 'proposed'): SetupPlan {
    return {
        id: '11111111-1111-4111-8111-111111111111',
        guildId: MANAGER.guildId,
        actor: MANAGER.userId,
        expiresAt: Date.now() + 600_000,
        before: {
            value: { ...DEFAULT_SETTINGS, channels: ['100000000000000020'] },
            revision: 3,
        },
        existingRules: [],
        after: { ...DEFAULT_SETTINGS, channels: ['100000000000000020', '100000000000000021'], enforcement: false },
        additions: [],
        skipped: [],
        warnings: [],
        digest: 'a'.repeat(64),
        status,
        receipt:
            status === 'applied'
                ? {
                      planId: '11111111-1111-4111-8111-111111111111',
                      digest: 'a'.repeat(64),
                      actor: MANAGER.userId,
                      guildId: MANAGER.guildId,
                      at: '2026-12-16T00:00:00.000Z',
                      ruleIds: [],
                      settingsRevision: 4,
                      enforcement: false,
                      recovery: 'ok',
                  }
                : null,
    };
}

test('activityAuth.clear() clears in-memory accessToken and forces full OAuth on reconnect', async () => {
    const calls: string[] = [];
    let nonce = 0;
    const auth = activityAuth({
        start: async () => `nonce-${++nonce}`,
        authorize: async n => {
            calls.push(`authorize:${n}`);
            return `code-${n}`;
        },
        exchange: async (code, n) => {
            calls.push(`exchange:${code}:${n}`);
            return { sessionToken: `s-${n}`, accessToken: `oauth-${n}` };
        },
        renew: async (token, n) => {
            calls.push(`renew:${token}:${n}`);
            return { sessionToken: `renewed-${n}`, accessToken: '' };
        },
        authenticate: async () => {
            calls.push('authenticate');
        },
        accessToken: r => r.accessToken,
    });

    await auth();
    assert.equal((await auth()).sessionToken, 'renewed-nonce-2');
    auth.clear();
    const afterLogout = await auth();
    assert.equal(afterLogout.sessionToken, 's-nonce-3');
    assert.equal(calls.filter(c => c.startsWith('authorize:')).length, 2);
    assert.equal(calls.filter(c => c.startsWith('renew:')).length, 1);
});

test('activityAuth.clear() during an in-flight OAuth exchange prevents caching stale token', async () => {
    let releaseExchange!: () => void;
    const exchangeGate = new Promise<void>(r => {
        releaseExchange = r;
    });
    const calls: string[] = [];
    let nonce = 0;
    const auth = activityAuth({
        start: async () => `nonce-${++nonce}`,
        authorize: async n => {
            calls.push(`authorize:${n}`);
            return `code-${n}`;
        },
        exchange: async (_code, n) => {
            await exchangeGate;
            return { sessionToken: `s-${n}`, accessToken: 'stale-token' };
        },
        renew: async token => {
            calls.push(`renew:${token}`);
            return { sessionToken: 'bad-renew', accessToken: '' };
        },
        authenticate: async () => {},
        accessToken: r => r.accessToken,
    });

    const first = auth();
    // Wait for exchange to be in flight, then log out.
    await new Promise(r => setTimeout(r, 10));
    auth.clear();
    releaseExchange();
    await first;

    // Next connect must NOT reuse 'stale-token' for renew.
    await auth();
    assert.equal(calls.filter(c => c.startsWith('renew:')).length, 0);
    assert.equal(calls.filter(c => c.startsWith('authorize:')).length, 2);
});

test('validateAuthorizeUrl restricts redirects to https://discord.com authorize paths', () => {
    const ok1 = validateAuthorizeUrl(
        'https://discord.com/oauth2/authorize?client_id=123&response_type=code',
    );
    assert.match(ok1, /^https:\/\/discord\.com\/oauth2\/authorize\?/);
    const ok2 = validateAuthorizeUrl('https://discord.com/api/oauth2/authorize?client_id=123');
    assert.match(ok2, /^https:\/\/discord\.com\/api\/oauth2\/authorize\?/);

    for (const bad of [
        '',
        null,
        undefined,
        123,
        'http://discord.com/oauth2/authorize?client_id=123',
        'https://evil.example/oauth2/authorize?client_id=123',
        'https://discord.com.evil.example/oauth2/authorize?client_id=123',
        'https://evil@discord.com/oauth2/authorize?client_id=123',
        'https://discord.com/invite/something',
        'javascript:alert(1)',
        '/oauth2/authorize?client_id=123',
        '//discord.com/oauth2/authorize?client_id=123',
    ]) {
        assert.throws(() => validateAuthorizeUrl(bad), /Invalid Discord authorization URL/);
    }
});

test('isAuthRevocationError narrows 403 teardown strictly to auth/session revocation codes', () => {
    assert.equal(isAuthRevocationError(new HttpError('session_expired', 401)), true);
    assert.equal(isAuthRevocationError(new HttpError('server_management_required', 403)), true);
    assert.equal(isAuthRevocationError(new HttpError('no_delegated_access', 403)), true);
    assert.equal(isAuthRevocationError(new HttpError('not_a_guild_member', 403)), true);
    assert.equal(isAuthRevocationError(new HttpError('cross_guild_access_denied', 403)), true);
    assert.equal(isAuthRevocationError(new HttpError('browser_origin_required', 403)), true);

    for (const nonRevocation of [
        new HttpError('deployment_acceptance_required', 403),
        new HttpError('message_wrong_guild', 403),
        new HttpError('bot_missing_send_messages', 403),
        new HttpError('forbidden', 403),
        new HttpError('plan_binding_mismatch', 403),
        new HttpError('cannot_edit_own_or_everyone_grant', 403),
        new HttpError('request_rate_limit', 429),
        new HttpError('internal_error', 500),
        new TypeError('Failed to fetch'),
    ]) {
        assert.equal(isAuthRevocationError(nonRevocation), false);
    }
});

test('api() narrows 403 teardown, retries 401 via renewal, syncs settings, and attaches render AbortSignal to guild GETs only', async () => {
    const env = installMockDom('/');
    try {
        state.guild = MANAGER.guildId;
        state.session = 'tok-1';
        state.authority = MANAGER;

        let stopCount = 0;
        const attachAgentSetup = () => {
            state.agentSetup = {
                mount() {},
                stop() {
                    stopCount++;
                },
            };
        };
        attachAgentSetup();

        const observedSignals: Array<{ url: string; method: string; signal?: AbortSignal | null }> = [];
        let responseFactory: (url: string, init?: RequestInit) => Response = () => Response.json({});
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            observedSignals.push({
                url: String(input),
                method: init?.method ?? 'GET',
                signal: init?.signal,
            });
            return responseFactory(String(input), init);
        }) as typeof fetch;

        // 1. Non-revocation 403 must NOT tear down Agent setup
        for (const code of [
            'deployment_acceptance_required',
            'message_wrong_guild',
            'bot_missing_send_messages',
        ]) {
            responseFactory = () => Response.json({ error: code }, { status: 403 });
            await assert.rejects(api('settings', 'PUT', {}), (e: unknown) => {
                assert.ok(e instanceof HttpError);
                assert.equal(e.status, 403);
                assert.equal(e.message, code);
                return true;
            });
            assert.equal(stopCount, 0);
            assert.ok(state.agentSetup);
        }

        // 2. Explicit auth-revocation 403 MUST tear down Agent setup
        responseFactory = () =>
            Response.json({ error: 'server_management_required' }, { status: 403 });
        await assert.rejects(api('onboarding/context'), /server_management_required/);
        assert.equal(stopCount, 1);
        assert.equal(state.agentSetup, undefined);

        // 3. Render-scoped AbortSignal attaches to guild GETs only (not POST/global/cancelOnRender:false)
        const renderCtrl = new AbortController();
        setRenderAbortSignal(renderCtrl.signal);
        assert.equal(getRenderAbortSignal(), renderCtrl.signal);
        observedSignals.length = 0;
        responseFactory = () => Response.json({ ok: true });
        await api('rules');
        await api('rules', 'POST', {});
        await api('/api/config', 'GET', undefined, true);
        await api('me', 'GET', undefined, false, { cancelOnRender: false });
        assert.equal(observedSignals[0]!.signal, renderCtrl.signal);
        assert.equal(observedSignals[1]!.signal, undefined);
        assert.equal(observedSignals[2]!.signal, undefined);
        assert.equal(observedSignals[3]!.signal, undefined);
        setRenderAbortSignal(undefined);

        // 4. Transparent 401 renewal retries ONCE with new Bearer token
        let renewals = 0;
        const authHeaders: string[] = [];
        setUnauthorizedHandler(async () => {
            renewals++;
            state.session = 'tok-renewed';
            return true;
        });
        responseFactory = (_url, init) => {
            const auth = (init?.headers as Record<string, string>)?.Authorization ?? '';
            authHeaders.push(auth);
            if (auth === 'Bearer tok-1') {
                return Response.json({ error: 'session_expired' }, { status: 401 });
            }
            return Response.json({ ok: 'recovered' });
        };
        const recovered = await api('me');
        assert.deepEqual(recovered, { ok: 'recovered' });
        assert.equal(renewals, 1);
        assert.deepEqual(authHeaders, ['Bearer tok-1', 'Bearer tok-renewed']);

        // 5. Settings auto-sync fires listener on dashboard, PUT settings, pause, and onboarding/apply
        const seenEnforcement: Array<boolean | undefined> = [];
        const off = onSettingsChange(() => {
            seenEnforcement.push(state.settings?.value.enforcement);
        });
        try {
            responseFactory = () =>
                Response.json({
                    settings: { value: { ...DEFAULT_SETTINGS, enforcement: true }, revision: 2 },
                });
            await api('dashboard');
            assert.equal(state.settings?.value.enforcement, true);

            responseFactory = () => Response.json({ paused: true });
            await api('pause', 'POST', {});
            assert.equal(state.settings?.value.enforcement, false);

            responseFactory = () =>
                Response.json({ value: { ...DEFAULT_SETTINGS, enforcement: true }, revision: 3 });
            await api('settings', 'PUT', {});
            assert.equal(state.settings?.value.enforcement, true);

            responseFactory = () => Response.json(samplePlan('applied'));
            await api('onboarding/apply', 'POST', {});
            assert.equal(state.settings?.value.enforcement, false);
            assert.equal(state.settings?.revision, 4);

            assert.deepEqual(seenEnforcement, [true, false, true, false]);
        } finally {
            off();
        }
    } finally {
        env.restore();
    }
});

test('blobRequest() parses errors via apiResponse/HttpError, narrows 403 teardown, and retries on 401 renewal', async () => {
    const env = installMockDom('/');
    try {
        state.guild = MANAGER.guildId;
        state.session = 'tok-1';
        let stopped = 0;
        state.agentSetup = {
            mount() {},
            stop() {
                stopped++;
            },
        };

        let factory: (init?: RequestInit) => Response;
        globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) =>
            factory(init)) as typeof fetch;

        // 429 preserves exact error code and requestId (not masked as 'Cannot retrieve file')
        factory = () =>
            Response.json(
                { error: 'request_rate_limit', requestId: 'req-429' },
                { status: 429 },
            );
        await assert.rejects(blobRequest('events/export'), (e: unknown) => {
            assert.ok(e instanceof HttpError);
            assert.equal(e.status, 429);
            assert.equal(e.message, 'request_rate_limit');
            assert.equal(e.reference, 'req-429');
            return true;
        });
        assert.equal(stopped, 0);

        // Non-JSON 502 preserves cf-ray reference and status
        factory = () =>
            new Response('<html>gateway error</html>', {
                status: 502,
                headers: { 'cf-ray': 'ray-xyz' },
            });
        await assert.rejects(blobRequest('images/1/content'), (e: unknown) => {
            assert.ok(e instanceof HttpError);
            assert.equal(e.status, 502);
            assert.equal(e.reference, 'ray-xyz');
            assert.match(e.message, /unreadable response/);
            return true;
        });

        // Non-revocation 403 does not stop Agent setup
        factory = () => Response.json({ error: 'forbidden' }, { status: 403 });
        await assert.rejects(blobRequest('images/1/content'), /forbidden/);
        assert.equal(stopped, 0);

        // 401 transparently renews and retries once to return Blob
        setUnauthorizedHandler(async () => {
            state.session = 'tok-2';
            return true;
        });
        factory = init => {
            const auth = (init?.headers as Record<string, string>)?.Authorization;
            if (auth === 'Bearer tok-1') {
                return Response.json({ error: 'session_expired' }, { status: 401 });
            }
            return new Response('col1,col2\n1,2\n', {
                status: 200,
                headers: { 'content-type': 'text/csv' },
            });
        };
        const blob = await blobRequest('events/export');
        assert.equal(await blob.text(), 'col1,col2\n1,2\n');
    } finally {
        env.restore();
    }
});

test('setupPanel tolerates transient GET /me poll errors, recovers cleanly, stops idempotently, and avoids double-render / tab hijack', async () => {
    const env = installMockDom('/setup');
    try {
        const meta = {
            channels: [{ id: '100000000000000020', name: 'general', type: 0, parent_id: null, position: 0 }],
            roles: [{ id: '100000000000000030', name: 'Mods', position: 1, permissions: '0' }],
        };
        const plan = samplePlan('proposed');

        let meCalls = 0;
        let meMode: 'ok' | 'network' | '503' | 'revoked' | 'non_manager' = 'ok';
        let onPlanCalls = 0;
        let reconnectCalls = 0;
        const tools = new Map<string, BrowserTool>();
        env.doc.modelContext = {
            async registerTool(tool: BrowserTool, { signal }: { signal: AbortSignal }) {
                tools.set(tool.name, tool);
                signal.addEventListener('abort', () => tools.delete(tool.name));
            },
        };

        const panelApi = async (path: string, _method?: string, _body?: unknown) => {
            if (path === 'me') {
                meCalls++;
                if (meMode === 'network') {
                    throw new TypeError('Failed to fetch');
                }
                if (meMode === '503') {
                    throw new HttpError('upstream_unavailable', 503);
                }
                if (meMode === 'revoked') {
                    throw new HttpError('server_management_required', 403);
                }
                if (meMode === 'non_manager') {
                    return { ...MANAGER, administrator: false, manageGuild: false, owner: false };
                }
                return MANAGER;
            }
            if (path === 'onboarding/plans') {
                return plan;
            }
            if (path === 'onboarding/plan') {
                return plan;
            }
            if (path === 'onboarding/accept') {
                return samplePlan('accepted');
            }
            if (path === 'meta') {
                return meta;
            }
            return {};
        };

        const panel = setupPanel(
            panelApi,
            () => {
                onPlanCalls++;
            },
            '/setup',
            undefined,
            undefined,
            {
                initialMetadata: meta,
                pollIntervalMs: 25,
                expiryMs: 60_000,
                onReconnect: async () => {
                    reconnectCalls++;
                },
            },
        );

        // Wait for async tool registration
        await new Promise(r => setTimeout(r, 15));
        assert.equal(tools.size, 8);

        // While NOT mounted, read-only inspect_plan must NOT hijack tab (onPlanCalls stays 0)
        await tools.get('typecheck_inspect_plan')!.execute({
            planId: plan.id,
            digest: plan.digest,
        });
        assert.equal(onPlanCalls, 0);

        // While NOT mounted, mutating typecheck_plan DOES request tab focus
        await tools.get('typecheck_plan')!.execute({
            presets: ['scam_phishing'],
            channels: ['100000000000000020'],
            excludedChannels: [],
            exemptRoles: [],
            logChannel: null,
            customizations: {},
        });
        assert.equal(onPlanCalls, 1);

        // Mount on /setup — verify no double-render, no redundant /setup self-link, and symmetric diff
        const host = env.doc.createElement('section');
        env.doc.body.append(host);
        let replaceCount = 0;
        const origReplace = host.replaceChildren.bind(host);
        host.replaceChildren = (...nodes: any[]) => {
            replaceCount++;
            origReplace(...nodes);
        };
        panel.mount(host as unknown as HTMLElement);
        assert.equal(replaceCount, 1);

        // Redundant 'Open browser dashboard' self-link is hidden on /setup
        assert.equal(
            host.querySelectorAll('a').some(a => a.textContent === 'Open browser dashboard'),
            false,
        );

        // Symmetric diff: Before and After both show unwrapped Settings (no "revision" wrapper in Before)
        const diffPre = host.querySelector('.setup-diff')!.querySelectorAll('pre');
        assert.equal(diffPre.length, 2);
        const beforeParsed = JSON.parse(diffPre[0]!.textContent);
        const afterParsed = JSON.parse(diffPre[1]!.textContent);
        assert.equal('value' in beforeParsed, false);
        assert.equal('revision' in beforeParsed, false);
        assert.deepEqual(beforeParsed.channels, ['100000000000000020']);
        assert.deepEqual(afterParsed.channels, ['100000000000000020', '100000000000000021']);

        // Clicking Accept without checkbox shows a single role="alert" error and NEVER stacks duplicates
        const acceptBtn = host
            .querySelectorAll('button')
            .find(b => b.textContent === 'Accept reviewed plan')!;
        acceptBtn.click();
        await new Promise(r => setTimeout(r, 10));
        acceptBtn.click();
        await new Promise(r => setTimeout(r, 10));
        const alerts = host
            .querySelectorAll('.setup-action-error')
            .filter(el => !el.hidden);
        assert.equal(alerts.length, 1);
        assert.equal(alerts[0]!.getAttribute('role'), 'alert');
        assert.match(alerts[0]!.textContent, /Review and check acceptance first/);

        // Clicking Preview when already mounted draws once and does NOT invoke onPlan() double-render
        const previewBtn = host
            .querySelectorAll('button')
            .find(b => b.textContent === 'Preview configuration')!;
        const beforeClicks = replaceCount;
        previewBtn.click();
        await new Promise(r => setTimeout(r, 10));
        assert.equal(replaceCount, beforeClicks + 1);
        assert.equal(onPlanCalls, 1);

        // Transient poll failures (network + 503) do NOT stop panel, show degraded banner, and recover!
        meMode = 'network';
        await new Promise(r => setTimeout(r, 40));
        assert.equal(panel.isActive(), true);
        assert.equal(tools.size, 8);
        const pollBanner = host.querySelector('.setup-poll-status')!;
        assert.equal(pollBanner.hidden, false);
        assert.match(pollBanner.textContent, /Temporary connection issue/);

        meMode = '503';
        await new Promise(r => setTimeout(r, 40));
        assert.equal(panel.isActive(), true);

        meMode = 'ok';
        await new Promise(r => setTimeout(r, 40));
        assert.equal(panel.isActive(), true);
        assert.match(pollBanner.textContent, /Connection restored/);
        assert.ok(meCalls >= 3);

        // Auth-revocation 403 on poll DOES stop panel idempotently and unregisters WebMCP tools
        meMode = 'revoked';
        await new Promise(r => setTimeout(r, 40));
        assert.equal(panel.isActive(), false);
        assert.equal(tools.size, 0);

        // Calling stop() repeatedly is idempotent — exactly one error alert and one reconnect button
        panel.stop();
        panel.stop();
        const stoppedAlerts = host.querySelectorAll('[role="alert"]');
        assert.equal(stoppedAlerts.length, 1);
        const reconnectBtn = host
            .querySelectorAll('button')
            .find(b => b.textContent === 'Reconnect Agent setup')!;
        assert.ok(reconnectBtn);
        reconnectBtn.click();
        await new Promise(r => setTimeout(r, 10));
        assert.equal(reconnectCalls, 1);

        // Mounting a stopped panel into a fresh section renders recovery UI instead of a blank section
        const fresh = env.doc.createElement('section');
        env.doc.body.append(fresh);
        panel.mount(fresh as unknown as HTMLElement);
        assert.equal(fresh.querySelectorAll('[role="alert"]').length, 1);
        assert.ok(
            fresh.querySelectorAll('button').some(b => b.textContent === 'Reconnect Agent setup'),
        );
    } finally {
        env.restore();
    }
});

test('/setup mounts status notice, validates authorizeUrl origin, submits on form Enter, includes legal links, and preserves session on transient meta/settings error', async () => {
    const env = installMockDom('/setup', '?guild=100000000000000001');
    try {
        const navigated: string[] = [];
        let bootCalls = 0;
        let metaAttempts = 0;
        let startAuthorizeUrl = 'https://evil.example/oauth2/authorize?client_id=1';
        let renderCalls = 0;

        globalThis.fetch = (async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url === '/api/auth/browser/session') {
                bootCalls++;
                return Response.json({ error: 'browser_login_required' }, { status: 401 });
            }
            if (url === '/api/auth/browser/start') {
                return Response.json({ authorizeUrl: startAuthorizeUrl });
            }
            if (url.endsWith('/meta')) {
                metaAttempts++;
                if (metaAttempts === 1) {
                    return Response.json({ error: 'upstream_timeout' }, { status: 503 });
                }
                return Response.json({ name: 'Test Guild', roles: [], channels: [] });
            }
            if (url.endsWith('/settings')) {
                return Response.json({ value: DEFAULT_SETTINGS, revision: 1 });
            }
            return Response.json({});
        }) as typeof fetch;

        const fakeRender = async () => {
            renderCalls++;
        };

        await renderBrowserSetup(env.app, fakeRender, {
            navigate: url => navigated.push(url),
        });

        // 1. Mounted connected status element, <form>, and legal links
        assert.ok(state.status);
        assert.equal(state.status.isConnected, true);
        const form = (env.app as unknown as MockElement).querySelector('form')!;
        assert.ok(form);
        const submitBtn = form.querySelector('button[type="submit"]')!;
        assert.equal(submitBtn.textContent, 'Sign in with Discord');
        const legalHrefs = (env.app as unknown as MockElement)
            .querySelector('.legal-links')!
            .querySelectorAll('a')
            .map(a => a.getAttribute('href'));
        assert.deepEqual(legalHrefs, ['/terms', '/privacy']);

        // 2. Malicious authorizeUrl is rejected via form submit, displayed in status notice without wiping form
        form.dispatchEvent({ type: 'submit' });
        await new Promise(r => setTimeout(r, 15));
        assert.equal(navigated.length, 0);
        assert.equal(state.status.hidden, false);
        assert.equal(state.status.getAttribute('role'), 'alert');
        assert.match(state.status.textContent ?? '', /Invalid Discord authorization URL/);
        assert.ok((env.app as unknown as MockElement).querySelector('form'));

        // 3. Valid https://discord.com authorizeUrl navigates cleanly
        startAuthorizeUrl = 'https://discord.com/oauth2/authorize?client_id=123&state=abc';
        form.dispatchEvent({ type: 'submit' });
        await new Promise(r => setTimeout(r, 15));
        assert.deepEqual(navigated, [startAuthorizeUrl]);

        // 4. Transient meta failure after /api/auth/browser/session preserves acquired session & recovers via Retry without re-calling browser/session!
        bootCalls = 0;
        metaAttempts = 0;
        globalThis.fetch = (async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url === '/api/auth/browser/session') {
                bootCalls++;
                return Response.json({
                    guildId: MANAGER.guildId,
                    sessionToken: 'browser-session-1',
                    authority: MANAGER,
                });
            }
            if (url.endsWith('/meta')) {
                metaAttempts++;
                if (metaAttempts === 1) {
                    return Response.json({ error: 'upstream_timeout' }, { status: 503 });
                }
                return Response.json({ name: 'Recovered Guild', roles: [], channels: [] });
            }
            if (url.endsWith('/settings')) {
                return Response.json({ value: DEFAULT_SETTINGS, revision: 1 });
            }
            return Response.json({});
        }) as typeof fetch;

        await renderBrowserSetup(env.app, fakeRender, { navigate: url => navigated.push(url) });
        assert.equal(bootCalls, 1);
        assert.equal(state.session, 'browser-session-1');
        assert.equal(state.guild, MANAGER.guildId);
        assert.equal(renderCalls, 0);
        const retryBtn = (env.app as unknown as MockElement)
            .querySelectorAll('button')
            .find(b => b.textContent === 'Retry loading dashboard')!;
        assert.ok(retryBtn);

        retryBtn.click();
        await new Promise(r => setTimeout(r, 20));
        assert.equal(bootCalls, 1, 'Retry must reuse preserved session instead of re-calling browser/session');
        assert.equal(metaAttempts, 2);
        assert.equal(renderCalls, 1);
        assert.equal(state.meta.name, 'Recovered Guild');

        // 5. setupPage renders recovery notice + button when state.agentSetup was cleared
        clearAgentSetup();
        const sectionHost = env.doc.createElement('div');
        env.doc.body.append(sectionHost);
        setupPage(sectionHost as unknown as HTMLElement);
        assert.equal(sectionHost.querySelectorAll('[role="alert"]').length, 1);
        assert.ok(
            sectionHost
                .querySelectorAll('button')
                .some(b => b.textContent === 'Reconnect Agent setup'),
        );
    } finally {
        env.restore();
    }
});

test('main.ts render() preserves focus across tabs, sets aria-current, adds skip/legal links, cancels stale GETs, and refreshes enforcement badge', async () => {
    const env = installMockDom('/');
    try {
        const openedExternal: string[] = [];
        const mockSdk: SDK = {
            guildId: MANAGER.guildId,
            ready: async () => {},
            commands: {
                authorize: async () => ({ code: 'code' }),
                authenticate: async () => {},
                openExternalLink: async ({ url }) => {
                    openedExternal.push(url);
                },
            },
        };
        state.app = env.app;
        state.guild = MANAGER.guildId;
        state.session = 'session-tok';
        state.authority = MANAGER;
        state.sdk = mockSdk;
        state.browserDashboardUrl = 'https://typecheck.example/setup';
        state.meta = { name: 'Alpha Server', roles: [], channels: [] };
        state.settings = { value: { ...DEFAULT_SETTINGS, enforcement: false }, revision: 1 };
        state.page = 'Overview';

        let slowDashboardResolve!: (res: Response) => void;
        let dashboardSignal: AbortSignal | null | undefined;
        let dashboardAborted = false;

        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            if (url.endsWith('/me')) {
                return Response.json(MANAGER);
            }
            if (url.endsWith('/dashboard')) {
                dashboardSignal = init?.signal;
                dashboardSignal?.addEventListener('abort', () => {
                    dashboardAborted = true;
                });
                return new Promise<Response>((resolve, reject) => {
                    slowDashboardResolve = resolve;
                    init?.signal?.addEventListener('abort', () => {
                        reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
                    });
                });
            }
            if (url.endsWith('/analytics/summary')) {
                return Response.json({
                    currency: 'USD',
                    totals: { calls: 0, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 },
                    byModality: [],
                    byRule: [],
                    daily: [],
                    pricing: [],
                });
            }
            if (url.endsWith('/grants')) {
                return Response.json([]);
            }
            if (url.endsWith('/meta')) {
                return Response.json(state.meta);
            }
            return Response.json({});
        }) as typeof fetch;

        // Start slow Overview render, then immediately switch to Permissions tab!
        const firstRender = render();
        await new Promise(r => setTimeout(r, 10));

        const root = env.app as unknown as MockElement;
        const skipLink = root.querySelector('.skip-link')!;
        assert.equal(skipLink.getAttribute('href'), '#main-content');
        const firstMain = root.querySelector('main')!;
        assert.equal(firstMain.id, 'main-content');

        // Focus Permissions nav button and switch tabs
        const navButtons = root.querySelector('nav')!.querySelectorAll('button');
        const overviewBtn = navButtons.find(b => b.textContent === 'Overview')!;
        const permissionsBtn = navButtons.find(b => b.textContent === 'Permissions')!;
        assert.equal(overviewBtn.getAttribute('aria-current'), 'page');
        assert.equal(permissionsBtn.getAttribute('aria-current'), null);

        permissionsBtn.focus();
        assert.equal(env.doc.activeElement, permissionsBtn);
        state.page = 'Permissions';
        const secondRender = render();
        await Promise.all([firstRender, secondRender]);

        // First render's slow dashboard GET was aborted and its <main> disconnected
        assert.equal(dashboardAborted, true);
        assert.equal(firstMain.isConnected, false);

        // Focus stayed on the exact same Permissions nav button, and aria-current moved cleanly!
        assert.equal(env.doc.activeElement, permissionsBtn);
        assert.equal(permissionsBtn.getAttribute('aria-current'), 'page');
        assert.equal(overviewBtn.getAttribute('aria-current'), null);
        assert.equal(root.querySelector('h1')!.textContent, 'Permissions');

        // Sidebar footer legal links open via openExternalLink in Discord Activity mode
        const footerLinks = root.querySelector('.sidebar-footer')!.querySelectorAll('a');
        assert.deepEqual(
            footerLinks.map(a => a.textContent),
            ['Terms of Service', 'Privacy Policy'],
        );
        footerLinks[0]!.click();
        footerLinks[1]!.click();
        assert.deepEqual(openedExternal, [
            'https://typecheck.example/terms',
            'https://typecheck.example/privacy',
        ]);
        assert.equal(
            legalUrl('/privacy', 'https://typecheck.example/setup'),
            'https://typecheck.example/privacy',
        );

        // Topbar enforcement badge auto-updates whenever settings update
        const badgeEl = root.querySelector('.topbar')!.querySelector('.badge')!;
        assert.equal(badgeEl.textContent, 'MONITOR ONLY');
        globalThis.fetch = (async () =>
            Response.json({
                value: { ...DEFAULT_SETTINGS, enforcement: true },
                revision: 2,
            })) as typeof fetch;
        await api('settings', 'PUT', {});
        assert.equal(badgeEl.textContent, 'ENFORCEMENT ON');
        assert.equal(badgeEl.className, 'badge green');

        globalThis.fetch = (async () => Response.json({ paused: true })) as typeof fetch;
        await api('pause', 'POST', {});
        assert.equal(badgeEl.textContent, 'MONITOR ONLY');
        assert.equal(badgeEl.className, 'badge amber');
        syncEnforcementBadge();
        assert.equal(badgeEl.textContent, 'MONITOR ONLY');

        // Make sure unused resolver reference doesn't warn
        assert.equal(typeof slowDashboardResolve, 'function');
        cancelActiveRender();
    } finally {
        env.restore();
    }
});

test('waitForSdkReady clears its timeout timer and acquireReadySdk allows safe retry after failure', async () => {
    const env = installMockDom('/');
    try {
        // Fast resolution clears timer without hanging
        const started = Date.now();
        await waitForSdkReady({ ready: async () => {} }, 10_000);
        assert.ok(Date.now() - started < 500);

        // Timeout rejects cleanly
        await assert.rejects(
            waitForSdkReady({ ready: () => new Promise(() => {}) }, 20),
            /Open this application as a Discord Activity/,
        );

        // Failed SDK instance is NOT cached; next retry constructs a fresh instance and succeeds
        let constructions = 0;
        const makeSdk = (id: string): SDK => {
            const attempt = ++constructions;
            return {
                guildId: `${id}-guild`,
                ready: async () => {
                    if (attempt === 1) {
                        throw new Error('sdk_init_failed');
                    }
                },
                commands: {
                    authorize: async () => ({ code: 'c' }),
                    authenticate: async () => {},
                    openExternalLink: async () => {},
                },
            };
        };

        await assert.rejects(acquireReadySdk('client-1', makeSdk, 50), /sdk_init_failed/);
        assert.equal(state.sdk, null);
        const readySdk = await acquireReadySdk('client-1', makeSdk, 50);
        assert.equal(constructions, 2);
        assert.equal(state.sdk, readySdk);
        assert.equal(readySdk.guildId, 'client-1-guild');
    } finally {
        env.restore();
    }
});

test('fail() ignores AbortError and never writes into a detached status node', () => {
    const env = installMockDom('/');
    try {
        const detached = env.doc.createElement('div');
        state.app = env.app;
        state.status = detached as unknown as HTMLDivElement;

        // AbortError must not touch DOM
        fail(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        assert.equal(detached.textContent, '');
        assert.equal((env.app as unknown as MockElement).children.length, 0);

        // message() ignores detached node; fail() falls back to app instead of swallowing silently
        message('should not write detached');
        assert.equal(detached.textContent, '');
        fail(new Error('network_failure'));
        assert.equal(detached.textContent, '');
        assert.match((env.app as unknown as MockElement).textContent, /network failure/);
    } finally {
        env.restore();
    }
});

test('centralized 401 handler renews transparently in Activity mode and returns to login screen on /setup', async () => {
    // Part A: Activity mode 401 triggers authenticateSession renewal and retries original request
    const actEnv = installMockDom('/');
    try {
        setUnauthorizedHandler(handleUnauthorized);
        let authCalls = 0;
        let renewCalls = 0;
        const mockSdk: SDK = {
            guildId: MANAGER.guildId,
            ready: async () => {},
            commands: {
                authorize: async () => {
                    authCalls++;
                    return { code: 'oauth-code-1' };
                },
                authenticate: async () => {},
                openExternalLink: async () => {},
            },
        };
        state.app = actEnv.app;
        state.sdk = mockSdk;
        state.guild = MANAGER.guildId;
        state.connectionClientId = 'client-123';

        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            const auth = (init?.headers as Record<string, string>)?.Authorization ?? '';
            if (url === '/api/auth/start') {
                return Response.json({ nonce: 'n-' + Date.now() });
            }
            if (url === '/api/auth/exchange') {
                return Response.json({
                    sessionToken: 'sess-initial',
                    accessToken: 'oauth-access-1',
                    authority: MANAGER,
                });
            }
            if (url === '/api/auth/renew') {
                renewCalls++;
                return Response.json({
                    sessionToken: 'sess-renewed',
                    authority: MANAGER,
                });
            }
            if (url.endsWith('/rules')) {
                if (auth === 'Bearer sess-initial') {
                    return Response.json({ error: 'session_expired' }, { status: 401 });
                }
                return Response.json([{ id: 'r1' }]);
            }
            return Response.json({});
        }) as typeof fetch;

        // Prime authenticateSession with initial OAuth exchange
        const initial = await authenticateSession();
        state.session = initial.sessionToken;
        state.authority = initial.authority;
        assert.equal(authCalls, 1);
        assert.equal(renewCalls, 0);

        // Guild request gets 401 -> handleUnauthorized renews silently -> retries and succeeds!
        const rules = await api('rules');
        assert.deepEqual(rules, [{ id: 'r1' }]);
        assert.equal(state.session, 'sess-renewed');
        assert.equal(renewCalls, 1);
        assert.equal(authCalls, 1);
    } finally {
        actEnv.restore();
    }

    // Part B: /setup browser mode 401 clears session and returns to login screen with mounted alert
    const setupEnv = installMockDom('/setup');
    try {
        setUnauthorizedHandler(handleUnauthorized);
        state.app = setupEnv.app;
        state.guild = MANAGER.guildId;
        state.session = 'expired-browser-session';
        state.authority = MANAGER;
        state.sdk = null;
        let stopped = false;
        state.agentSetup = {
            mount() {},
            stop() {
                stopped = true;
            },
        };
        let browserSessionProbes = 0;
        globalThis.fetch = (async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url === '/api/auth/browser/session') {
                browserSessionProbes++;
                return Response.json({ error: 'browser_login_required' }, { status: 401 });
            }
            return Response.json({ error: 'session_expired' }, { status: 401 });
        }) as typeof fetch;

        await assert.rejects(api('rules'), /session_expired/);
        assert.equal(state.session, '');
        assert.equal(stopped, true);
        assert.equal(browserSessionProbes, 0, 'Should skip /api/auth/browser/session on expiry fallback');
        assert.ok(state.status);
        assert.equal(state.status.isConnected, true);
        assert.equal(state.status.hidden, false);
        assert.equal(state.status.getAttribute('role'), 'alert');
        assert.match(state.status.textContent ?? '', /session expired/i);
        assert.ok((setupEnv.app as unknown as MockElement).querySelector('form'));
    } finally {
        setupEnv.restore();
    }
});

test('Log out / reconnect button clears activityAuth token and mounts fresh connected status on /setup', async () => {
    const env = installMockDom('/setup');
    try {
        let logoutCalled = false;
        let authCalls = 0;
        let renewCalls = 0;
        state.app = env.app;
        state.guild = MANAGER.guildId;
        state.session = 'live-session';
        state.authority = MANAGER;
        state.meta = { name: 'Logout Guild', roles: [], channels: [] };
        state.settings = { value: { ...DEFAULT_SETTINGS }, revision: 1 };
        state.page = 'Permissions';
        state.sdk = {
            guildId: MANAGER.guildId,
            ready: async () => {},
            commands: {
                authorize: async () => {
                    authCalls++;
                    return { code: 'fresh-code' };
                },
                authenticate: async () => {},
                openExternalLink: async () => {},
            },
        };

        globalThis.fetch = (async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url === '/api/auth/start') {
                return Response.json({ nonce: 'n-1' });
            }
            if (url === '/api/auth/exchange') {
                return Response.json({
                    sessionToken: 's-1',
                    accessToken: 'oauth-secret',
                    authority: MANAGER,
                });
            }
            if (url === '/api/auth/renew') {
                renewCalls++;
                return Response.json({ sessionToken: 's-2', authority: MANAGER });
            }
            if (url === '/api/auth/logout') {
                logoutCalled = true;
                return Response.json({ ok: true });
            }
            if (url === '/api/config') {
                return Response.json({ clientId: '123', dashboardUrl: '/setup' });
            }
            if (url.endsWith('/me')) {
                return Response.json(MANAGER);
            }
            if (url.endsWith('/grants')) {
                return Response.json([]);
            }
            return Response.json({});
        }) as typeof fetch;

        // Acquire OAuth token into authenticateSession first
        await authenticateSession();
        assert.equal(authCalls, 1);

        await render();
        const oldStatus = state.status;
        const logoutBtn = (env.app as unknown as MockElement)
            .querySelectorAll('button')
            .find(b => b.textContent === 'Log out / reconnect')!;
        assert.ok(logoutBtn);

        logoutBtn.click();
        await new Promise(r => setTimeout(r, 25));

        assert.equal(logoutCalled, true);
        assert.equal(state.session, '');
        assert.ok(state.status);
        assert.notEqual(state.status, oldStatus);
        assert.equal(state.status.isConnected, true);

        // Next authenticateSession() MUST run full authorize (NOT renew with old accessToken)
        await authenticateSession();
        assert.equal(renewCalls, 0);
        assert.equal(authCalls, 2);
    } finally {
        env.restore();
    }
});

test('Wave 2 WebMCP security invariants remain intact and owned session files have zero innerHTML sinks', async () => {
    const controller = new AbortController();
    const registered: BrowserTool[] = [];
    await registerTools(
        {
            registerTool: async tool => {
                registered.push(tool);
            },
        },
        async path => (path === 'me' ? MANAGER : {}),
        () => {},
        controller.signal,
    );
    assert.equal(registered.length, 8);
    assert.ok(!registered.some(t => /accept$|credential|activate|http/.test(t.name)));

    const ownedFiles = [
        'activity/src/connection.ts',
        'activity/src/api.ts',
        'activity/src/state.ts',
        'activity/src/main.ts',
        'activity/src/pages/setup.ts',
        'activity/src/onboarding.ts',
    ];
    for (const rel of ownedFiles) {
        const src = await readFile(resolve(process.cwd(), rel), 'utf8');
        assert.doesNotMatch(
            src,
            /\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/,
            `Forbidden raw HTML sink found in ${rel}`,
        );
    }
});
