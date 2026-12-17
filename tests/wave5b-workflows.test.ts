import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setButtonErrorHandler } from '../activity/src/dom.js';
import { costsPage, presetCostRangeDates, validateCostRange } from '../activity/src/pages/costs.js';
import {
    clampScanAnalyticsRange,
    historicalPage,
    parseScanDate,
    scanControlState,
} from '../activity/src/pages/historical.js';
import { libraryPage } from '../activity/src/pages/library.js';
import { logRowSummary, logsPage } from '../activity/src/pages/logs.js';
import { packsPage } from '../activity/src/pages/packs.js';
import {
    permissionsPage,
    roleEditRestriction,
    sortRoles,
} from '../activity/src/pages/permissions.js';
import {
    availableRuleActions,
    calibrationTrialStatus,
    editRule,
    parseSupportingPredicates,
    rulesPage,
} from '../activity/src/pages/rules.js';
import { settingsPage } from '../activity/src/pages/settings.js';
import { resetAppState, state, type RuleView } from '../activity/src/state.js';
import { CONTENT_PRESETS } from '../shared/content.js';
import {
    CAPABILITIES,
    DEFAULT_SETTINGS,
    type Authority,
    type Calibration,
    type ReferenceImage,
    type RoleGrant,
} from '../shared/domain.js';
import type { HistoricalScan } from '../shared/historical.js';
import { PACK_FORMAT, PACK_LIMITS, type Definition, type Pack } from '../shared/packs.js';
import { TEXT_STARTERS } from '../shared/text-starters.js';

const GUILD_ID = '100000000000000001';
const USER_ID = '100000000000000010';
const CH_TEXT_1 = '100000000000000021';
const CH_TEXT_2 = '100000000000000022';
const CH_CAT = '100000000000000023';
const CH_VOICE = '100000000000000024';
const CH_FORUM = '100000000000000025';
const ROLE_HIGH = '100000000000000031';
const ROLE_MID = '100000000000000032';
const ROLE_LOW = '100000000000000033';

class MockTextNode {
    parentNode: MockElement | null = null;
    constructor(public textContent: string) {}
    get isConnected(): boolean {
        return this.parentNode?.isConnected ?? false;
    }
    remove(): void {
        this.parentNode?.removeChild(this);
    }
}

type MockChild = MockElement | MockTextNode;

class MockEvent {
    defaultPrevented = false;
    constructor(public type: string, init?: { cancelable?: boolean }) {
        void init;
    }
    preventDefault(): void {
        this.defaultPrevented = true;
    }
}

class MockElement {
    tagName: string;
    childNodes: MockChild[] = [];
    parentNode: MockElement | null = null;
    attributes = new Map<string, string>();
    dataset: Record<string, string> = {};
    listeners = new Map<string, Set<(event: any) => void>>();
    className = '';
    id = '';
    hidden = false;
    disabled = false;
    checked = false;
    multiple = false;
    selected = false;
    required = false;
    open = false;
    type = '';
    name = '';
    placeholder = '';
    min = '';
    max = '';
    step = '';
    accept = '';
    autocomplete = '';
    src = '';
    alt = '';
    files: File[] | null = null;
    label = '';
    private _value = '';
    onclick: ((e?: any) => void) | null = null;
    onchange: ((e?: any) => void) | null = null;
    oninput: ((e?: any) => void) | null = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    classList = {
        add: (...names: string[]) => {
            const set = new Set(this.className.split(/\s+/).filter(Boolean));
            for (const n of names) set.add(n);
            this.className = [...set].join(' ');
        },
        remove: (...names: string[]) => {
            const set = new Set(this.className.split(/\s+/).filter(Boolean));
            for (const n of names) set.delete(n);
            this.className = [...set].join(' ');
        },
        toggle: (name: string, force?: boolean) => {
            const has = this.classList.contains(name);
            const next = force ?? !has;
            if (next) this.classList.add(name);
            else this.classList.remove(name);
            return next;
        },
        contains: (name: string) => this.className.split(/\s+/).includes(name),
    };

    constructor(
        tag: string,
        private readonly doc: MockDocument,
    ) {
        this.tagName = tag.toUpperCase();
    }

    get value(): string {
        if (this.tagName === 'SELECT') {
            const opts = this.options;
            if (this._value && opts.some(o => o.value === this._value)) {
                return this._value;
            }
            const sel = opts.find(o => o.selected);
            return sel?.value ?? opts[0]?.value ?? this._value;
        }
        return this._value;
    }

    set value(v: string) {
        this._value = String(v);
        if (this.tagName === 'SELECT') {
            for (const o of this.options) {
                o.selected = o.value === this._value;
            }
        }
    }

    get options(): MockElement[] {
        return this.querySelectorAll('option');
    }

    get selectedOptions(): MockElement[] {
        return this.options.filter(o => o.selected);
    }

    get children(): MockElement[] {
        return this.childNodes.filter((n): n is MockElement => n instanceof MockElement);
    }

    get parentElement(): MockElement | null {
        return this.parentNode;
    }

    get isConnected(): boolean {
        let cur: MockElement | null = this;
        while (cur) {
            if (cur === this.doc.body) {
                return true;
            }
            cur = cur.parentNode;
        }
        return false;
    }

    get textContent(): string {
        return this.childNodes.map(c => c.textContent).join('');
    }

    set textContent(v: string) {
        for (const c of this.childNodes) {
            c.parentNode = null;
        }
        this.childNodes = v ? [new MockTextNode(String(v))] : [];
        this.doc.notifyMutations();
    }

    setAttribute(key: string, value: string): void {
        if (key === 'id') this.id = value;
        if (key === 'class') this.className = value;
        if (key === 'type') this.type = value;
        this.attributes.set(key, String(value));
    }

    getAttribute(key: string): string | null {
        if (key === 'id' && this.id) return this.id;
        if (key === 'class' && this.className) return this.className;
        if (key === 'type' && this.type) return this.type;
        return this.attributes.get(key) ?? null;
    }

    hasAttribute(key: string): boolean {
        return this.attributes.has(key);
    }

    removeAttribute(key: string): void {
        if (key === 'id') this.id = '';
        if (key === 'class') this.className = '';
        if (key === 'type') this.type = '';
        this.attributes.delete(key);
    }

    focus(): void {
        this.doc.activeElement = this;
    }

    append(...nodes: (MockChild | string)[]): void {
        for (const raw of nodes) {
            const node = typeof raw === 'string' ? new MockTextNode(raw) : raw;
            if (node.parentNode) {
                node.parentNode.removeChild(node);
            }
            node.parentNode = this;
            this.childNodes.push(node);
        }
        this.doc.notifyMutations();
    }

    prepend(...nodes: (MockChild | string)[]): void {
        const list = nodes.map(raw => (typeof raw === 'string' ? new MockTextNode(raw) : raw));
        for (const node of list) {
            if (node.parentNode) {
                node.parentNode.removeChild(node);
            }
            node.parentNode = this;
        }
        this.childNodes.unshift(...list);
        this.doc.notifyMutations();
    }

    removeChild(node: MockChild): void {
        const idx = this.childNodes.indexOf(node);
        if (idx >= 0) {
            this.childNodes.splice(idx, 1);
            node.parentNode = null;
            this.doc.notifyMutations();
        }
    }

    remove(): void {
        this.parentNode?.removeChild(this);
    }

    replaceChildren(...nodes: (MockChild | string)[]): void {
        for (const c of this.childNodes) {
            c.parentNode = null;
        }
        this.childNodes = [];
        this.append(...nodes);
        this.doc.notifyMutations();
    }

    contains(node: MockChild | null): boolean {
        let cur: MockChild | null = node;
        while (cur) {
            if (cur === this) return true;
            cur = cur.parentNode;
        }
        return false;
    }

    addEventListener(type: string, fn: (event: any) => void): void {
        if (!this.listeners.has(type)) {
            this.listeners.set(type, new Set());
        }
        this.listeners.get(type)!.add(fn);
    }

    removeEventListener(type: string, fn: (event: any) => void): void {
        this.listeners.get(type)?.delete(fn);
    }

    dispatchEvent(event: MockEvent): boolean {
        if (event.type === 'click') this.onclick?.(event);
        if (event.type === 'change') this.onchange?.(event);
        if (event.type === 'input') this.oninput?.(event);
        for (const fn of [...(this.listeners.get(event.type) ?? [])]) {
            fn(event);
        }
        return !event.defaultPrevented;
    }

    click(): void {
        if (this.disabled) {
            return;
        }
        this.dispatchEvent(new MockEvent('click'));
        if (this.tagName === 'BUTTON' && this.type === 'submit' && !this.disabled) {
            const formId = this.getAttribute('form');
            const form = formId
                ? this.doc.querySelector(`#${formId}`)
                : this.closestForm();
            form?.dispatchEvent(new MockEvent('submit', { cancelable: true }));
        }
    }

    private closestForm(): MockElement | null {
        let cur: MockElement | null = this.parentNode;
        while (cur) {
            if (cur.tagName === 'FORM') return cur;
            cur = cur.parentNode;
        }
        return null;
    }

    showModal(): void {
        this.open = true;
        this.attributes.set('open', '');
    }

    close(): void {
        if (!this.open) return;
        this.open = false;
        this.attributes.delete('open');
        this.dispatchEvent(new MockEvent('close'));
    }

    matches(selector: string): boolean {
        if (selector === 'dialog[open]') {
            return this.tagName === 'DIALOG' && this.open;
        }
        if (selector.startsWith('#')) {
            return this.id === selector.slice(1);
        }
        if (selector.startsWith('.')) {
            return this.classList.contains(selector.slice(1));
        }
        if (selector.includes('[')) {
            const [tag, attrPart] = selector.split('[');
            const attrName = attrPart!.replace(']', '');
            if (tag && this.tagName !== tag.toUpperCase()) return false;
            return this.hasAttribute(attrName) || (attrName === 'open' && this.open);
        }
        return this.tagName === selector.toUpperCase();
    }

    querySelectorAll(selector: string): MockElement[] {
        const out: MockElement[] = [];
        const walk = (el: MockElement) => {
            for (const child of el.children) {
                if (child.matches(selector)) {
                    out.push(child);
                }
                walk(child);
            }
        };
        walk(this);
        return out;
    }

    querySelector(selector: string): MockElement | null {
        return this.querySelectorAll(selector)[0] ?? null;
    }
}

class MockDocument {
    body: MockElement;
    activeElement: MockElement | null = null;
    mutationObservers = new Set<{ callback: () => void }>();

    constructor() {
        this.body = new MockElement('body', this);
    }

    createElement(tag: string): MockElement {
        return new MockElement(tag, this);
    }

    createTextNode(text: string): MockTextNode {
        return new MockTextNode(text);
    }

    querySelector(selector: string): MockElement | null {
        return this.body.querySelector(selector);
    }

    querySelectorAll(selector: string): MockElement[] {
        return this.body.querySelectorAll(selector);
    }

    notifyMutations(): void {
        for (const obs of [...this.mutationObservers]) {
            obs.callback();
        }
    }
}

async function flushMicrotasks(ticks = 10): Promise<void> {
    for (let i = 0; i < ticks; i++) {
        await Promise.resolve();
    }
    await new Promise(resolve => setTimeout(resolve, 10));
    for (let i = 0; i < ticks; i++) {
        await Promise.resolve();
    }
}

function setupMockEnv(
    t: TestContext,
    fetchHandler: (url: string, init?: RequestInit) => Promise<Response> | Response,
    options: { withIntersectionObserver?: boolean } = {},
) {
    const doc = new MockDocument();
    const origDocument = (globalThis as any).document;
    const origNode = (globalThis as any).Node;
    const origEvent = (globalThis as any).Event;
    const origFetch = globalThis.fetch;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const origIntersectionObserver = (globalThis as any).IntersectionObserver;
    const origMutationObserver = (globalThis as any).MutationObserver;
    const origFileReader = (globalThis as any).FileReader;

    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    let urlCounter = 0;
    let fileReadCount = 0;
    const observedElements = new Set<MockElement>();
    const ioCallbacks: ((entries: { target: MockElement; isIntersecting: boolean }[]) => void)[] =
        [];
    const buttonErrors: unknown[] = [];

    (globalThis as any).document = doc;
    (globalThis as any).Node = MockElement;
    (globalThis as any).Event = MockEvent;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
        fetchHandler(String(input), init)) as typeof fetch;

    URL.createObjectURL = () => {
        const u = `blob:mock-${++urlCounter}`;
        createdUrls.push(u);
        return u;
    };
    URL.revokeObjectURL = (u: string) => {
        revokedUrls.push(u);
    };

    (globalThis as any).MutationObserver = class {
        private entry: { callback: () => void };
        constructor(cb: () => void) {
            this.entry = { callback: cb };
        }
        observe() {
            doc.mutationObservers.add(this.entry);
        }
        disconnect() {
            doc.mutationObservers.delete(this.entry);
        }
    };

    if (options.withIntersectionObserver !== false) {
        (globalThis as any).IntersectionObserver = class {
            constructor(
                private cb: (entries: { target: MockElement; isIntersecting: boolean }[]) => void,
            ) {
                ioCallbacks.push(cb);
            }
            observe(el: MockElement) {
                observedElements.add(el);
            }
            unobserve(el: MockElement) {
                observedElements.delete(el);
            }
            disconnect() {
                observedElements.clear();
            }
        };
    } else {
        delete (globalThis as any).IntersectionObserver;
    }

    (globalThis as any).FileReader = class {
        result: string | null = null;
        onload: (() => void) | null = null;
        onerror: ((e: unknown) => void) | null = null;
        readAsDataURL(file: Blob) {
            fileReadCount++;
            void file.arrayBuffer().then(buf => {
                this.result = `data:${file.type || 'image/png'};base64,${Buffer.from(buf).toString('base64')}`;
                this.onload?.();
            });
        }
    };

    resetAppState();
    state.guild = GUILD_ID;
    state.session = 'test-session';
    const statusEl = doc.createElement('div');
    statusEl.hidden = true;
    doc.body.append(statusEl);
    state.status = statusEl as unknown as HTMLDivElement;

    setButtonErrorHandler(error => {
        buttonErrors.push(error);
    });

    t.after(() => {
        resetAppState();
        (globalThis as any).document = origDocument;
        (globalThis as any).Node = origNode;
        (globalThis as any).Event = origEvent;
        globalThis.fetch = origFetch;
        URL.createObjectURL = origCreateObjectURL;
        URL.revokeObjectURL = origRevokeObjectURL;
        (globalThis as any).IntersectionObserver = origIntersectionObserver;
        (globalThis as any).MutationObserver = origMutationObserver;
        (globalThis as any).FileReader = origFileReader;
    });

    const mountRoot = () => {
        const root = doc.createElement('main');
        doc.body.append(root);
        return root;
    };

    return {
        doc,
        mountRoot,
        createdUrls,
        revokedUrls,
        observedElements,
        triggerIntersect(target: MockElement) {
            for (const cb of [...ioCallbacks]) {
                cb([{ target, isIntersecting: true }]);
            }
        },
        getFileReadCount: () => fileReadCount,
        buttonErrors,
    };
}

function asHtml(el: MockElement): HTMLElement {
    return el as unknown as HTMLElement;
}

function makeAuthority(overrides: Partial<Authority> = {}): Authority {
    return {
        guildId: GUILD_ID,
        userId: USER_ID,
        owner: false,
        administrator: true,
        manageGuild: true,
        roles: [ROLE_MID],
        capabilities: [...CAPABILITIES],
        ...overrides,
    };
}

const SAMPLE_META = {
    name: 'Test Guild',
    channels: [
        { id: CH_FORUM, name: 'forum-chan', type: 15, parent_id: null, position: 0 },
        { id: CH_VOICE, name: 'voice-chan', type: 2, parent_id: CH_CAT, position: 0 },
        { id: CH_TEXT_2, name: 'second-text', type: 0, parent_id: CH_CAT, position: 2 },
        { id: CH_CAT, name: 'Alpha Category', type: 4, parent_id: null, position: 1 },
        { id: CH_TEXT_1, name: 'first-text', type: 5, parent_id: CH_CAT, position: 1 },
    ],
    roles: [
        { id: GUILD_ID, name: '@everyone', permissions: '0', position: 0 },
        { id: ROLE_LOW, name: 'Helper', permissions: '0', position: 1 },
        { id: ROLE_HIGH, name: 'Lead Mod', permissions: '0', position: 10 },
        { id: ROLE_MID, name: 'Moderator', permissions: '0', position: 5 },
    ],
};

function emptyReport() {
    return {
        partial: false,
        buckets: [],
        trackingStart: '2026-01-01T00:00:00.000Z',
        legacy: { calls: '0', inputTokens: '0' },
        start: '2026-12-10',
        end: '2026-12-17',
    };
}

// ---------------------------------------------------------------------------
// 1. Settings page
// ---------------------------------------------------------------------------

test('settingsPage hides admin-only text/context toggles for non-admin channels.configure users and submits via <form>', async t => {
    const requests: { url: string; method: string; body: any }[] = [];
    const env = setupMockEnv(t, (url, init) => {
        const method = init?.method ?? 'GET';
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        requests.push({ url, method, body });
        if (url.endsWith('/settings')) {
            return Response.json({ value: { ...DEFAULT_SETTINGS, channels: [CH_TEXT_1] }, revision: 3 });
        }
        if (url.endsWith('/meta')) {
            return Response.json(SAMPLE_META);
        }
        if (url.endsWith('/channels') && method === 'PUT') {
            return Response.json({
                value: { ...DEFAULT_SETTINGS, channels: body.channels, excludedChannels: body.excludedChannels },
                revision: 4,
            });
        }
        return Response.json({});
    });

    state.authority = makeAuthority({
        administrator: false,
        manageGuild: false,
        owner: false,
        capabilities: ['channels.configure'],
    });

    let rendered = 0;
    const root = env.mountRoot();
    await settingsPage(asHtml(root), async () => {
        rendered++;
    });

    assert.ok(!root.textContent.includes('Enable native message-text analysis'));
    assert.ok(!root.textContent.includes('Allow posting-message text as labeled context'));
    assert.ok(root.textContent.includes('Channel configuration'));

    const form = root.querySelector('form')!;
    assert.ok(form, 'Channel configuration should be wrapped in a <form>');
    form.dispatchEvent(new MockEvent('submit', { cancelable: true }));
    await flushMicrotasks();

    assert.equal(env.buttonErrors.length, 0);
    assert.equal(rendered, 1);
    const put = requests.find(r => r.url.endsWith('/channels') && r.method === 'PUT');
    assert.ok(put);
    assert.equal(put.body.revision, 3);
    assert.equal(state.settings?.revision, 4);
    assert.ok(state.status!.textContent.includes('Channel configuration saved.'));
});

test('settingsPage groups admin-only toggles inside Save settings <form> and wraps credential form', async t => {
    const requests: { url: string; method: string; body: any }[] = [];
    const env = setupMockEnv(t, (url, init) => {
        const method = init?.method ?? 'GET';
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        requests.push({ url, method, body });
        if (url.endsWith('/settings') && method === 'GET') {
            return Response.json({ value: { ...DEFAULT_SETTINGS, channels: [CH_TEXT_1] }, revision: 5 });
        }
        if (url.endsWith('/settings') && method === 'PUT') {
            return Response.json({ value: body.value, revision: 6 });
        }
        if (url.endsWith('/meta')) {
            return Response.json(SAMPLE_META);
        }
        if (url.endsWith('/credentials') && method === 'GET') {
            return Response.json({ configured: false, status: 'missing', validatedAt: null, lastError: null, revision: 0 });
        }
        return Response.json({});
    });

    state.authority = makeAuthority();
    let rendered = 0;
    const root = env.mountRoot();
    await settingsPage(asHtml(root), async () => {
        rendered++;
    });

    const forms = root.querySelectorAll('form');
    assert.equal(forms.length, 2, 'Admin settings and API credentials should both use <form>');
    assert.ok(forms[0]!.textContent.includes('Enable native message-text analysis'));
    assert.ok(forms[0]!.textContent.includes('Allow posting-message text as labeled context'));
    assert.ok(forms[0]!.textContent.includes('Save settings'));

    const checkboxes = forms[0]!.querySelectorAll('input').filter(i => i.type === 'checkbox');
    const textToggle = checkboxes.find(c =>
        c.parentNode?.textContent.includes('Enable native message-text analysis'),
    )!;
    assert.ok(textToggle);
    textToggle.checked = true;

    forms[0]!.dispatchEvent(new MockEvent('submit', { cancelable: true }));
    await flushMicrotasks();

    assert.equal(env.buttonErrors.length, 0);
    assert.equal(rendered, 1);
    const put = requests.find(r => r.url.endsWith('/settings') && r.method === 'PUT');
    assert.ok(put);
    assert.equal(put.body.value.textModerationEnabled, true);
    assert.equal(state.settings?.revision, 6);
});

// ---------------------------------------------------------------------------
// 2. Rules & tests
// ---------------------------------------------------------------------------

test('parseSupportingPredicates skips blank/trailing lines and rejects lines missing "|"', () => {
    assert.deepEqual(
        parseSupportingPredicates('  sig_one | Is it a scam? \n\n  \r\n sig_two | Has | pipe? \n\n'),
        [
            { id: 'sig_one', question: 'Is it a scam?' },
            { id: 'sig_two', question: 'Has | pipe?' },
        ],
    );
    assert.deepEqual(parseSupportingPredicates('   \n\n  '), []);
    assert.throws(
        () => parseSupportingPredicates('sig_one | Valid?\nbad line without pipe\n'),
        /line 2.*identifier \| yes\/no question/,
    );
    assert.throws(() => parseSupportingPredicates('sig_only |   '), /line 1.*requires both/);
    assert.throws(() => parseSupportingPredicates(' | missing id'), /line 1.*requires both/);
});

test('availableRuleActions gates timeout on timeouts.configure and kick/ban on respective capabilities', () => {
    const withoutTimeout = availableRuleActions(undefined, cap => cap === 'actions.change');
    assert.ok(!withoutTimeout.includes('timeout'));
    assert.ok(!withoutTimeout.includes('kick'));
    assert.ok(!withoutTimeout.includes('ban'));
    assert.ok(withoutTimeout.includes('review'));

    const withTimeout = availableRuleActions(
        undefined,
        cap => cap === 'actions.change' || cap === 'timeouts.configure',
    );
    assert.ok(withTimeout.includes('timeout'));

    const keepingOldTimeout = availableRuleActions(
        { action: 'timeout' },
        cap => cap === 'actions.change',
    );
    assert.ok(keepingOldTimeout.includes('timeout'));

    const noActionChange = availableRuleActions({ action: 'warn' }, () => false);
    assert.deepEqual(noActionChange, ['warn']);
});

test('editRule unifies text rules in-place (preserving edit mode), enforces guards, and blocks non-admins from text rules', async t => {
    const requests: { url: string; method: string; body: any }[] = [];
    const env = setupMockEnv(t, (url, init) => {
        const method = init?.method ?? 'GET';
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        requests.push({ url, method, body });
        if (url.endsWith('/match-thresholds')) {
            return Response.json(DEFAULT_SETTINGS.thresholds);
        }
        if (url.endsWith('/images') || url.endsWith('/groups')) {
            return Response.json([]);
        }
        return Response.json({ id: '00000000-0000-4000-8000-000000000099' });
    });

    const existingRule: RuleView = {
        id: '00000000-0000-4000-8000-000000000010',
        guildId: GUILD_ID,
        revision: 7,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-10T00:00:00.000Z',
        name: 'Existing Rule',
        type: 'any_match',
        referenceId: null,
        groupId: null,
        mode: 'exact',
        threshold: 0.7,
        action: 'review',
        timeoutSeconds: 600,
        deleteMessage: false,
        priority: 0,
        enabled: false,
        automatic: false,
        secondVerification: false,
        reason: 'Policy violation',
        approval: null,
    };

    // Non-admin without timeouts.configure cannot see text type or timeout action
    state.authority = makeAuthority({
        administrator: false,
        manageGuild: false,
        owner: false,
        capabilities: ['rules.edit', 'actions.change'],
    });
    await assert.rejects(
        editRule(async () => {}, { ...existingRule, type: 'text', text: TEXT_STARTERS[0]!.definition }),
        /server_management_required/,
    );
    await editRule(async () => {}, existingRule);
    let dialog = env.doc.querySelector('dialog[open]')!;
    const nonAdminSelects = dialog.querySelectorAll('select');
    const nonAdminType = nonAdminSelects.find(s => s.options.some(o => o.value === 'individual'))!;
    assert.ok(!nonAdminType.options.some(o => o.value === 'text'));
    const nonAdminAction = nonAdminSelects.find(s => s.options.some(o => o.value === 'review'))!;
    assert.ok(!nonAdminAction.options.some(o => o.value === 'timeout'));
    dialog.close();

    // Admin switching an existing rule to Native message text stays in Edit mode (PUT with old.id + revision)
    state.authority = makeAuthority();
    let rendered = 0;
    await editRule(async () => {
        rendered++;
    }, existingRule);
    dialog = env.doc.querySelector('dialog[open]')!;
    const selects = dialog.querySelectorAll('select');
    const typeSelect = selects.find(s => s.options.some(o => o.value === 'text'))!;
    const actionSelect = selects.find(s => s.options.some(o => o.value === 'kick'))!;
    const checkboxes = dialog.querySelectorAll('input').filter(i => i.type === 'checkbox');
    const deleteBox = checkboxes.find(c =>
        c.parentNode?.textContent.includes('Also delete the message'),
    )!;
    const verifyBox = checkboxes.find(c =>
        c.parentNode?.textContent.includes('Require a second Jev check'),
    )!;

    typeSelect.value = 'text';
    typeSelect.dispatchEvent(new MockEvent('change'));
    assert.equal(dialog.open, true, 'Switching to text should stay in the same Edit dialog');
    assert.equal(deleteBox.disabled, true, 'review action locks deleteMessage off for text rules too');

    actionSelect.value = 'kick';
    actionSelect.dispatchEvent(new MockEvent('change'));
    assert.equal(verifyBox.checked, true, 'kick locks secondVerification on for text rules too');
    assert.equal(verifyBox.disabled, true);

    const form = dialog.querySelector('form')!;
    form.dispatchEvent(new MockEvent('submit', { cancelable: true }));
    await flushMicrotasks();

    assert.equal(env.buttonErrors.length, 0);
    assert.equal(rendered, 1);
    const put = requests.find(r => r.method === 'PUT' && r.url.endsWith(`/rules/${existingRule.id}`));
    assert.ok(put, 'Switching When to text while editing must PUT to existing rule ID, not POST');
    assert.equal(put.body.revision, 7);
    assert.equal(put.body.rule.type, 'text');
    assert.equal(put.body.rule.action, 'kick');
    assert.equal(put.body.rule.secondVerification, true);
});

test('testRule hides Posting context for image_only, avoids Noul label, reads upload once, and reloads/labels stale vs current calibration', async t => {
    const ruleId = '00000000-0000-4000-8000-000000000020';
    let calCalls = 0;
    const trials: Calibration[] = [
        {
            id: '00000000-0000-4000-8000-000000000101',
            guildId: GUILD_ID,
            revision: 1,
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-01T00:00:00.000Z',
            ruleId,
            fingerprint: 'fp-old',
            model: 'jev-1.14.0',
            expected: true,
            predicted: true,
            probability: 0.92,
            provenance: 'jev',
            sampleSha256: 'aaaaaaaaaaaa1111',
            actor: USER_ID,
        },
    ];
    const contentRule: RuleView = {
        id: ruleId,
        guildId: GUILD_ID,
        revision: 2,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-10T00:00:00.000Z',
        name: 'Image Content Rule',
        type: 'content',
        content: { ...CONTENT_PRESETS[0]!.definition, contextSource: 'image_only' },
        referenceId: null,
        groupId: null,
        mode: 'exact',
        threshold: 0.7,
        action: 'review',
        timeoutSeconds: 600,
        deleteMessage: false,
        priority: 0,
        enabled: true,
        automatic: false,
        secondVerification: false,
        reason: 'Policy',
        approval: null,
        approvalCurrent: false,
    };

    const env = setupMockEnv(t, (url, init) => {
        const method = init?.method ?? 'GET';
        if (url.endsWith('/rules')) {
            return Response.json([contentRule]);
        }
        if (url.endsWith('/images')) {
            return Response.json([]);
        }
        if (url.endsWith(`/rules/${ruleId}/calibration`)) {
            calCalls++;
            return Response.json(trials);
        }
        if (url.endsWith(`/rules/${ruleId}/test`) && method === 'POST') {
            trials.push({
                id: '00000000-0000-4000-8000-000000000102',
                guildId: GUILD_ID,
                revision: 1,
                createdAt: '2026-12-16T12:00:00.000Z',
                updatedAt: '2026-12-16T12:00:00.000Z',
                ruleId,
                fingerprint: 'fp-current',
                model: 'jev-1.14.0',
                expected: true,
                predicted: true,
                probability: 0.95,
                provenance: 'jev',
                sampleSha256: 'bbbbbbbbbbbb2222',
                actor: USER_ID,
            });
            return Response.json({
                fingerprint: 'fp-current',
                probability: 0.95,
                ruleThreshold: 0.7,
                actionFloor: 0.7,
                effectiveThreshold: 0.7,
                thresholdApplies: true,
                meetsThreshold: true,
                predicted: true,
                inputTokens: 120,
                hashComparisons: 0,
                matches: [
                    {
                        model: 'jev-1.14.0',
                        content: {
                            status: 'detected',
                            depictedProbability: 0.95,
                            readability: 'readable',
                            context: 'solicitation',
                            promotionProbability: 0.91,
                            blockedReasons: [],
                            promptVersion: 'image-content-v1',
                            definition: contentRule.content,
                            signals: {},
                        },
                    },
                ],
                policyOutcome: { action: 'review', reason: 'detected' },
            });
        }
        return Response.json({});
    });

    state.authority = makeAuthority();
    state.settings = { value: { ...DEFAULT_SETTINGS }, revision: 1 };

    const root = env.mountRoot();
    await rulesPage(asHtml(root), async () => {});

    const testBtn = root.querySelectorAll('button').find(b => b.textContent === 'Test')!;
    testBtn.click();
    await flushMicrotasks();

    const dialog = env.doc.querySelector('dialog[open]')!;
    assert.ok(dialog);
    assert.equal(
        dialog.querySelectorAll('textarea').length,
        0,
        'image_only content rule must not render a Posting context textarea',
    );
    assert.ok(dialog.textContent.includes('STALE'), 'Old trial prior to update should be labeled STALE');

    const fileInput = dialog.querySelectorAll('input').find(i => i.type === 'file')!;
    const mockFile = new File([new Uint8Array([1, 2, 3, 4])], 'sample.png', { type: 'image/png' });
    fileInput.files = [mockFile];

    const form = dialog.querySelector('form')!;
    form.dispatchEvent(new MockEvent('submit', { cancelable: true }));
    await flushMicrotasks(20);

    assert.equal(env.buttonErrors.length, 0);
    assert.equal(env.getFileReadCount(), 1, 'Uploaded test file must only be read ONCE via FileReader');
    assert.ok(!dialog.textContent.includes('Noul probability'));
    assert.ok(dialog.textContent.includes('Model probability 0.95'));
    assert.equal(calCalls, 2, 'Calibration history must reload after running tests');
    assert.ok(dialog.textContent.includes('CURRENT'), 'New matching trial should be labeled CURRENT');
    assert.ok(dialog.textContent.includes('STALE'), 'Previous fingerprint trial should remain STALE');

    assert.equal(
        calibrationTrialStatus(trials[0]!, { currentFingerprint: 'fp-current', currentModel: 'jev-1.14.0' }),
        'stale',
    );
    assert.equal(
        calibrationTrialStatus(trials[1]!, { currentFingerprint: 'fp-current', currentModel: 'jev-1.14.0' }),
        'current',
    );
});

// ---------------------------------------------------------------------------
// 3. Packs page
// ---------------------------------------------------------------------------

test('packsPage resets state & Apply lock on invalid/oversized file, uses channelSelect, refreshes post-apply, and edits full definitions', async t => {
    const validPack: Pack = {
        format: PACK_FORMAT,
        id: 'sample-pack',
        version: '1.0.0',
        description: 'Test pack',
        compatibility: { app: '0.1.0', schema: '1', prompt: '1', normalization: '1', model: 'jev-1.14.0' },
        provenance: { source: 'test', redistribution: 'mit' },
        components: [],
        assets: [],
        policy: {
            settings: {},
            bindings: [{ id: 'log', kind: 'channel', purpose: 'Log channel' }],
            grants: [],
        },
        evidence: [],
    };
    const savedDef: Definition = {
        id: '00000000-0000-4000-8000-000000000030',
        guildId: GUILD_ID,
        revision: 2,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        name: 'Scam Definition',
        content: structuredClone(CONTENT_PRESETS[0]!.definition),
    };
    const requests: { url: string; method: string; body: any }[] = [];
    const env = setupMockEnv(t, (url, init) => {
        const method = init?.method ?? 'GET';
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        requests.push({ url, method, body });
        if (url.endsWith('/packs/starters')) return Response.json([]);
        if (url.endsWith('/images') || url.endsWith('/groups') || url.endsWith('/rules')) {
            return Response.json([]);
        }
        if (url.endsWith('/packs/definitions') && method === 'GET') {
            return Response.json([savedDef]);
        }
        if (url.endsWith('/packs/history')) return Response.json([]);
        if (url.endsWith('/meta')) return Response.json(SAMPLE_META);
        if (url.endsWith('/packs/preview')) {
            return Response.json({
                token: 'tok-123',
                digest: 'd'.repeat(64),
                pack: { id: validPack.id, version: validPack.version, description: validPack.description },
                components: [],
                bindings: validPack.policy!.bindings,
                warnings: [],
                evidence: [],
                intendedRules: [],
                intendedSettings: null,
                policyChanges: [],
                grants: [],
            });
        }
        if (url.endsWith('/packs/apply')) {
            return Response.json({ added: 2, replaced: 0, kept: 1 });
        }
        return Response.json({ ok: true });
    });

    state.authority = makeAuthority();
    let rendered = 0;
    const root = env.mountRoot();
    await packsPage(asHtml(root), async () => {
        rendered++;
    });

    const fileInput = root.querySelectorAll('input').find(i => i.type === 'file')!;
    const previewBtn = root.querySelectorAll('button').find(b => b.textContent === 'Validate and preview import')!;
    const applyBtn = root.querySelectorAll('button').find(b => b.textContent === 'Apply this preview')!;

    // Load valid pack -> channel binding select must filter out category/voice/forum channels!
    fileInput.files = [new File([JSON.stringify(validPack)], 'ok.json', { type: 'application/json' })];
    fileInput.dispatchEvent(new MockEvent('change'));
    await flushMicrotasks(15);

    assert.equal(fileInput.value, '', 'File input must reset after upload');
    assert.equal(applyBtn.disabled, true);
    assert.equal(applyBtn.dataset.locked, 'true', 'load() must lock Apply button');

    const mappingSelect = root
        .querySelectorAll('select')
        .find(s => s.options.some(o => o.textContent === 'Choose destination channel'))!;
    assert.ok(mappingSelect);
    const optIds = mappingSelect.options.map(o => o.value).filter(Boolean);
    assert.deepEqual(
        optIds,
        [CH_TEXT_1, CH_TEXT_2],
        'Pack channel mappings must use channelSelect (category-ordered text/announcement only)',
    );

    // Preview arms apply
    previewBtn.click();
    await flushMicrotasks();
    assert.equal(applyBtn.disabled, false);
    assert.equal(applyBtn.dataset.locked, 'false');

    // Selecting an oversized (>48 MiB) or invalid file must disarm Apply immediately!
    const fakeOversized = { size: PACK_LIMITS.bytes + 1, text: async () => '{}' } as unknown as File;
    fileInput.files = [fakeOversized];
    fileInput.dispatchEvent(new MockEvent('change'));
    await flushMicrotasks(15);

    assert.equal(applyBtn.disabled, true, 'Oversized file selection must disarm Apply immediately');
    assert.equal(applyBtn.dataset.locked, 'true');
    assert.equal(fileInput.value, '');

    // Re-load valid pack, preview, and apply -> triggers full render() refresh
    fileInput.files = [new File([JSON.stringify(validPack)], 'ok.json', { type: 'application/json' })];
    fileInput.dispatchEvent(new MockEvent('change'));
    await flushMicrotasks(15);
    previewBtn.click();
    await flushMicrotasks();
    applyBtn.click();
    await flushMicrotasks();

    assert.equal(rendered, 1, 'Applying a pack must trigger full post-apply UI/state refresh');
    assert.ok(state.status!.textContent.includes('2 added'));

    // Edit definition modal: no camelCase contextRequirements label, exposes contextSource & supporting
    const editDefBtn = root.querySelectorAll('button').find(b => b.textContent === 'Edit definition')!;
    editDefBtn.click();
    await flushMicrotasks();

    const dialog = env.doc.querySelector('dialog[open]')!;
    assert.ok(!dialog.textContent.includes('contextRequirements'));
    assert.ok(dialog.textContent.includes('Context requirements'));
    assert.ok(dialog.textContent.includes('Context source'));
    assert.ok(dialog.textContent.includes('Optional supporting predicates'));
    const defForm = dialog.querySelector('form')!;
    defForm.dispatchEvent(new MockEvent('submit', { cancelable: true }));
    await flushMicrotasks();
    assert.ok(requests.some(r => r.method === 'PUT' && r.url.includes(`/packs/definitions/${savedDef.id}`)));
});

// ---------------------------------------------------------------------------
// 4. Historical scans
// ---------------------------------------------------------------------------

test('historical helpers clamp dates, reject invalid dates without RangeError, and compute terminal control states', () => {
    assert.throws(() => parseScanDate('not-a-date', 'From date'), /must be a valid date/);
    assert.throws(() => parseScanDate('2014-01-01T00:00:00Z', 'From date'), /2015-01-01/);
    const now = Date.parse('2026-12-16T12:00:00.000Z');
    assert.throws(() => parseScanDate('2026-12-17T00:00:00Z', 'Before date', now), /future/);
    assert.equal(parseScanDate('2026-12-10T00:00:00Z', 'From date', now), '2026-12-10T00:00:00.000Z');

    // >89-day scan gets clamped inside 90-day window
    const clamped = clampScanAnalyticsRange('2026-01-01T00:00:00.000Z', now);
    assert.equal(clamped.clamped, true);
    assert.equal(clamped.start, '2026-09-19');
    assert.equal(clamped.end, '2026-12-17');
    assert.equal(clamped.fallbackEnd, '2026-12-16');

    const budgets = { messages: 100, images: 100, requests: 100 };
    const counters = { messages: 10, images: 5, matches: 0, skipped: 0, failed: 0, requests: 5, reused: 0 };
    for (const status of ['completed', 'completed_with_gaps', 'cancelled', 'failed'] as const) {
        assert.deepEqual(scanControlState({ status, budgets, counters }), {
            pause: false,
            resume: false,
            cancel: false,
        });
    }
    assert.deepEqual(scanControlState({ status: 'running', budgets, counters }), {
        pause: true,
        resume: false,
        cancel: true,
    });
    assert.deepEqual(scanControlState({ status: 'paused', budgets, counters }), {
        pause: false,
        resume: true,
        cancel: true,
    });
    assert.deepEqual(scanControlState({ status: 'budget_paused', budgets, counters }), {
        pause: false,
        resume: false,
        cancel: true,
    });
});

test('historicalPage disables terminal buttons, hides Selected channels on scope=all, and retries analytics clock skew', async t => {
    const scanId = '00000000-0000-4000-8000-000000000040';
    const terminalScan: HistoricalScan = {
        id: scanId,
        guildId: GUILD_ID,
        actor: USER_ID,
        createdAt: '2025-01-01T00:00:00.000Z',
        cutoff: '2025-01-01T01:00:00.000Z',
        from: null,
        policy: 'p',
        status: 'completed',
        reason: null,
        nextAttempt: 8640000000000000,
        channels: [],
        threadCoverage: 'Excluded',
        channelIndex: 0,
        budgets: { messages: 100, images: 100, requests: 100 },
        counters: { messages: 10, images: 2, matches: 0, skipped: 0, failed: 0, requests: 2, reused: 0 },
        failures: [],
        pending: null,
        retries: 0,
        mode: 'review_only',
    };
    const analyticsCalls: string[] = [];
    const env = setupMockEnv(t, url => {
        if (url.endsWith('/scans')) return Response.json([terminalScan]);
        if (url.endsWith('/meta')) return Response.json(SAMPLE_META);
        if (url.includes('/analytics/summary')) {
            analyticsCalls.push(url);
            if (analyticsCalls.length === 1) {
                return Response.json({ error: 'range_outside_90_day_window' }, { status: 400 });
            }
            return Response.json(emptyReport());
        }
        return Response.json({});
    });

    state.authority = makeAuthority();
    const root = env.mountRoot();
    await historicalPage(asHtml(root), async () => {});

    const selectedLabel = root
        .querySelectorAll('label')
        .find(l => l.textContent.includes('Selected channels (multiple selection)'))!;
    assert.equal(selectedLabel.hidden, true, 'Selected channels must be hidden when scope=all');
    assert.equal(selectedLabel.querySelector('select')!.disabled, true);

    for (const label of ['pause', 'resume', 'cancel']) {
        const btn = root.querySelectorAll('button').find(b => b.textContent === label)!;
        assert.equal(btn.disabled, true, `${label} must be disabled on terminal scan`);
        assert.equal(btn.dataset.locked, 'true');
    }

    const usageBtn = root.querySelectorAll('button').find(b => b.textContent === 'Scan usage and cost')!;
    usageBtn.click();
    await flushMicrotasks(15);

    assert.equal(env.buttonErrors.length, 0);
    assert.equal(analyticsCalls.length, 2, 'Clock-skew 400 should trigger fallback retry');
    const dialog = env.doc.querySelector('dialog[open]')!;
    assert.ok(dialog.textContent.includes('last 90 UTC days'));
});

// ---------------------------------------------------------------------------
// 5. Permissions page
// ---------------------------------------------------------------------------

test('permissionsPage fetches fresh meta, sorts roles by position/name with @everyone last, and enforces self-edit guardrails', async t => {
    const sorted = sortRoles(SAMPLE_META.roles, GUILD_ID);
    assert.deepEqual(
        sorted.map(r => r.id),
        [ROLE_HIGH, ROLE_MID, ROLE_LOW, GUILD_ID],
    );

    const delegator = makeAuthority({
        administrator: false,
        manageGuild: false,
        owner: false,
        roles: [ROLE_MID],
        capabilities: ['moderators.delegate', 'logs.view', 'images.view'],
    });
    assert.ok(roleEditRestriction(GUILD_ID, delegator));
    assert.ok(roleEditRestriction(ROLE_MID, delegator));
    assert.equal(roleEditRestriction(ROLE_LOW, delegator), null);
    assert.ok(
        roleEditRestriction(ROLE_HIGH, delegator, { capabilities: ['rules.delete'] }),
        'Role with out-of-scope capability must be locked for non-admin delegator',
    );

    let metaCalls = 0;
    const grants: RoleGrant[] = [
        {
            id: '00000000-0000-4000-8000-000000000050',
            guildId: GUILD_ID,
            revision: 1,
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-01T00:00:00.000Z',
            roleId: ROLE_HIGH,
            capabilities: ['rules.delete'],
        },
    ];
    const env = setupMockEnv(t, url => {
        if (url.endsWith('/grants')) return Response.json(grants);
        if (url.endsWith('/meta')) {
            metaCalls++;
            return Response.json(SAMPLE_META);
        }
        return Response.json({});
    });

    state.authority = delegator;
    state.meta = { name: 'Stale', roles: [], channels: [] };
    const root = env.mountRoot();
    await permissionsPage(asHtml(root), async () => {});

    assert.equal(metaCalls, 1, 'permissionsPage must fetch fresh guild meta');
    const roleSelect = root.querySelector('select')!;
    assert.equal(roleSelect.value, ROLE_LOW, 'Should default to first editable role');

    const saveBtn = root.querySelectorAll('button').find(b => b.textContent === 'Save role permissions')!;
    const revokeBtn = root.querySelectorAll('button').find(b => b.textContent === 'Revoke this role’s grant')!;
    assert.equal(saveBtn.disabled, false);
    assert.equal(revokeBtn.disabled, true, 'Revoke should be disabled when selected role has no grant');

    // Switch to own role -> Save & Revoke & checkboxes disabled with guardrail notice
    roleSelect.value = ROLE_MID;
    roleSelect.dispatchEvent(new MockEvent('change'));
    assert.equal(saveBtn.disabled, true);
    assert.equal(saveBtn.dataset.locked, 'true');
    assert.equal(revokeBtn.disabled, true);
    assert.ok(root.textContent.includes('your own Discord role'));
    assert.ok(
        root
            .querySelectorAll('input')
            .filter(i => i.type === 'checkbox')
            .every(c => c.disabled),
    );
});

// ---------------------------------------------------------------------------
// 6. Cost & Usage page (#83 race guard + #84 custom dates & parseRate + #85 form)
// ---------------------------------------------------------------------------

test('costsPage switches to custom on date edit, validates via parseRate(), and guards against stale async renders', async t => {
    const now = Date.parse('2026-12-16T12:00:00.000Z');
    assert.deepEqual(presetCostRangeDates('7d', now), { start: '2026-12-10', end: '2026-12-17' });
    assert.throws(
        () => validateCostRange('custom', '2026-12-15', '2026-12-10', now),
        /Start date must be earlier/,
    );
    assert.throws(
        () => validateCostRange('custom', '2025-01-01', '2026-12-17', now),
        /last 90 UTC days/,
    );

    let firstSummaryResolve: ((r: Response) => void) | null = null;
    let summaryCall = 0;
    const putPricingCalls: any[] = [];
    const env = setupMockEnv(t, (url, init) => {
        const method = init?.method ?? 'GET';
        if (url.includes('/analytics/summary')) {
            summaryCall++;
            if (summaryCall === 2) {
                return new Promise<Response>(resolve => {
                    firstSummaryResolve = resolve;
                });
            }
            const label = summaryCall === 3 ? 'NEWER_MODEL' : 'INITIAL_MODEL';
            return Response.json({
                ...emptyReport(),
                buckets: [
                    {
                        key: label,
                        currency: 'USD',
                        attempts: 1,
                        successes: 1,
                        failures: 0,
                        pending: 0,
                        uncertain: 0,
                        dispatched: 1,
                        unknownUsage: 0,
                        priced: 1,
                        covered: 1,
                        inputTokens: '100',
                        costMicros: '500',
                    },
                ],
            });
        }
        if (url.includes('/analytics/daily') || url.includes('/analytics/breakdown')) {
            return Response.json(emptyReport());
        }
        if (url.includes('/analytics/attempts')) {
            return Response.json({ items: [], next: null });
        }
        if (url.endsWith('/analytics/pricing') && method === 'GET') {
            return Response.json([]);
        }
        if (url.endsWith('/analytics/pricing') && method === 'PUT') {
            putPricingCalls.push(JSON.parse(String(init?.body)));
            return Response.json([]);
        }
        return Response.json({});
    });

    state.authority = makeAuthority();
    const root = env.mountRoot();
    // Test 1-arg signature compatibility!
    await costsPage(asHtml(root));

    const forms = root.querySelectorAll('form');
    assert.equal(forms.length, 2, 'Range controls and Server pricing must both use <form>');

    const rangeSelect = forms[0]!.querySelector('select')!;
    const dateInputs = forms[0]!.querySelectorAll('input').filter(i => i.type === 'date');
    assert.equal(rangeSelect.value, '7d');

    // Editing Start date switches Range automatically to 'custom'
    dateInputs[0]!.dispatchEvent(new MockEvent('change'));
    assert.equal(rangeSelect.value, 'custom', 'Editing Start date must auto-select custom range');

    // Trigger stale slow request #2, then verify aria-busy=true + disabled=false does not recurse
    forms[0]!.dispatchEvent(new MockEvent('submit', { cancelable: true }));
    await flushMicrotasks(2);
    const applyBtn = forms[0]!.querySelector('button')!;
    applyBtn.disabled = false;
    applyBtn.setAttribute('aria-busy', 'true');
    const callsWhileBusy = summaryCall;
    forms[0]!.dispatchEvent(new MockEvent('submit', { cancelable: true }));
    assert.equal(
        summaryCall,
        callsWhileBusy,
        'Submitting while aria-busy="true" and disabled=false must neither recurse nor dispatch a duplicate request',
    );
    // Clear aria-busy to dispatch overlapping request #3 and verify stale-render sequence guard
    applyBtn.removeAttribute('aria-busy');
    rangeSelect.value = 'today';
    forms[0]!.dispatchEvent(new MockEvent('submit', { cancelable: true }));
    await flushMicrotasks(15);

    // Resolve stale #2 AFTER #3 finished — must NOT overwrite newer view!
    firstSummaryResolve!(
        Response.json({
            ...emptyReport(),
            buckets: [
                {
                    key: 'STALE_OVERWRITE',
                    currency: 'EUR',
                    attempts: 9,
                    successes: 9,
                    failures: 0,
                    pending: 0,
                    uncertain: 0,
                    dispatched: 9,
                    unknownUsage: 0,
                    priced: 9,
                    covered: 9,
                    inputTokens: '999',
                    costMicros: '999999',
                },
            ],
        }),
    );
    await flushMicrotasks(15);
    assert.ok(!root.textContent.includes('EUR'), 'Stale response must not overwrite newer render');
    assert.ok(root.textContent.includes('USD'));

    // Pricing editor rejects invalid currency client-side via parseRate() before PUT
    const pricingInputs = forms[1]!.querySelectorAll('input');
    pricingInputs[1]!.value = 'bad'; // currency
    pricingInputs[2]!.value = '1.25'; // perMillion
    forms[1]!.dispatchEvent(new MockEvent('submit', { cancelable: true }));
    await flushMicrotasks();

    assert.equal(putPricingCalls.length, 0, 'Invalid rate must fail client-side parseRate() before API');
    assert.ok(
        env.buttonErrors.some(e => e instanceof Error && e.message === 'invalid_currency'),
    );
});

// ---------------------------------------------------------------------------
// 7. Image library (blob lifecycle, IntersectionObserver, partial failures)
// ---------------------------------------------------------------------------

test('libraryPage lazy-loads via IntersectionObserver, revokes blob URLs on search/unmount, and surfaces partial failures', async t => {
    const img1: ReferenceImage = {
        id: '00000000-0000-4000-8000-000000000061',
        guildId: GUILD_ID,
        revision: 1,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        name: 'alpha.png',
        groupId: null,
        enabled: true,
        objectKey: 'k1',
        sha256: 'a'.repeat(64),
        bytes: 100,
        width: 10,
        height: 10,
        createdBy: USER_ID,
    };
    const img2: ReferenceImage = { ...img1, id: '00000000-0000-4000-8000-000000000062', name: 'beta.png' };
    const blobRequests: string[] = [];
    let uploadCall = 0;

    const env = setupMockEnv(t, (url, init) => {
        const method = init?.method ?? 'GET';
        if (url.endsWith('/images') && method === 'GET') return Response.json([img1, img2]);
        if (url.endsWith('/groups') || url.endsWith('/rules')) return Response.json([]);
        if (url.endsWith(`/images/${img1.id}/content`)) {
            blobRequests.push(img1.id);
            return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
        }
        if (url.endsWith(`/images/${img2.id}/content`)) {
            blobRequests.push(img2.id);
            return new Response('missing', { status: 500 });
        }
        if (url.endsWith('/images') && method === 'POST') {
            uploadCall++;
            if (uploadCall === 2) {
                return Response.json({ error: 'animated_image_rejected' }, { status: 400 });
            }
            return Response.json({ id: 'new-id' }, { status: 201 });
        }
        return Response.json({});
    });

    state.authority = makeAuthority();
    let rendered = 0;
    const root = env.mountRoot();
    await libraryPage(asHtml(root), async () => {
        rendered++;
    });

    // Neither thumbnail should be fetched eagerly before IntersectionObserver triggers!
    assert.equal(blobRequests.length, 0, 'Thumbnails must not fetch before intersecting viewport');
    const imgs = root.querySelectorAll('img');
    assert.equal(imgs.length, 2);

    // Intersect both -> img1 succeeds, img2 fails -> partial failure notice shown
    env.triggerIntersect(imgs[0]!);
    env.triggerIntersect(imgs[1]!);
    await flushMicrotasks(15);

    assert.deepEqual(blobRequests, [img1.id, img2.id]);
    assert.equal(env.createdUrls.length, 1);
    assert.equal(env.revokedUrls.length, 0);
    assert.ok(root.textContent.includes('1 of 2 image previews failed to load'));

    // Search re-render must revoke active blob URLs!
    const searchInput = root.querySelectorAll('input').find(i => i.placeholder.includes('Search'))!;
    searchInput.value = 'alpha';
    searchInput.dispatchEvent(new MockEvent('input'));
    await flushMicrotasks();
    assert.deepEqual(env.revokedUrls, env.createdUrls, 'Search re-render must revoke previous blob URLs');

    // Load alpha again, then unmount root (tab switch) -> must revoke blob URL on unmount!
    const alphaImg = root.querySelectorAll('img')[0]!;
    env.triggerIntersect(alphaImg);
    await flushMicrotasks(15);
    assert.equal(env.createdUrls.length, 2);
    assert.equal(env.revokedUrls.length, 1);

    // Test partial upload failure before unmounting
    const uploadInput = root.querySelectorAll('input').find(i => i.type === 'file')!;
    uploadInput.files = [
        new File([new Uint8Array([1, 2])], 'good.png', { type: 'image/png' }),
        new File([new Uint8Array([3, 4])], 'anim.gif', { type: 'image/gif' }),
    ];
    const uploadForm = root.querySelectorAll('form')[0]!;
    uploadForm.dispatchEvent(new MockEvent('submit', { cancelable: true }));
    await flushMicrotasks(20);
    assert.equal(rendered, 1, 'Partial upload success must still refresh UI via render()');
    assert.ok(state.status!.textContent.includes('1 of 2 reference images uploaded; 1 failed'));

    // Unmount -> revokes remaining blob URL
    root.remove();
    assert.deepEqual(env.revokedUrls, env.createdUrls, 'Unmounting libraryPage must revoke all blob URLs');
});

// ---------------------------------------------------------------------------
// 8. Logs page (#83 stale-render guard + captured category + #84 actions summary & First page)
// ---------------------------------------------------------------------------

test('logsPage formats actions rows, supports First page pagination, and guards stale category switches', async t => {
    assert.deepEqual(
        logRowSummary('actions', {
            action: 'timeout',
            slot: 'user',
            messageId: '987654321098765432',
            detail: 'ok',
            status: 'completed',
        }),
        {
            primary: 'timeout · user',
            secondary: 'Message 987654321098765432 · ok',
            outcome: 'completed',
        },
    );

    let resolveSlowEvents: ((r: Response) => void) | null = null;
    const requestedUrls: string[] = [];
    const env = setupMockEnv(t, url => {
        requestedUrls.push(url);
        if (url.includes('/events?') && !url.includes('before=')) {
            if (requestedUrls.filter(u => u.includes('/events?')).length === 1) {
                return Response.json({
                    items: [
                        {
                            id: '00000000-0000-4000-8000-000000000070',
                            revision: 1,
                            createdAt: '2026-12-16T00:00:00.000Z',
                            userId: USER_ID,
                            messageId: '111111111111111111',
                            actual: 'review',
                            matches: [],
                        },
                    ],
                    nextBefore: '2026-12-15T00:00:00.000Z',
                    nextBeforeId: '00000000-0000-4000-8000-000000000070',
                    totalRetained: 2,
                });
            }
            return new Promise<Response>(resolve => {
                resolveSlowEvents = resolve;
            });
        }
        if (url.includes('/events?') && url.includes('before=')) {
            return Response.json({
                items: [],
                nextBefore: null,
                nextBeforeId: null,
                totalRetained: 2,
            });
        }
        if (url.includes('/actions?')) {
            return Response.json({
                items: [
                    {
                        createdAt: '2026-12-16T01:00:00.000Z',
                        action: 'delete',
                        slot: 'message',
                        messageId: '222222222222222222',
                        status: 'completed',
                        detail: 'deleted',
                    },
                ],
                nextBefore: null,
                nextBeforeId: null,
                totalRetained: 1,
            });
        }
        return Response.json({ items: [], nextBefore: null, nextBeforeId: null, totalRetained: 0 });
    });

    state.authority = makeAuthority();
    const root = env.mountRoot();
    await logsPage(asHtml(root));

    // Navigate to Next page -> sends before + beforeId and renders First page control even on empty trailing page
    const nextBtn = root.querySelectorAll('button').find(b => b.textContent === 'Next page')!;
    nextBtn.click();
    await flushMicrotasks();
    assert.ok(
        requestedUrls.some(
            u => u.includes('before=2026-12-15') && u.includes('beforeId=00000000-0000-4000-8000-000000000070'),
        ),
    );
    const firstBtn = root.querySelectorAll('button').find(b => b.textContent === 'First page')!;
    assert.ok(firstBtn, 'First page button must be rendered when paginated');

    // Trigger slow events request via First page, then quickly switch category to actions
    firstBtn.click();
    await flushMicrotasks(2);
    const catSelect = root.querySelector('select')!;
    catSelect.value = 'actions';
    catSelect.dispatchEvent(new MockEvent('change'));
    await flushMicrotasks();

    // Now resolve the stale events request -> must NOT overwrite the actions table!
    resolveSlowEvents!(
        Response.json({
            items: [
                {
                    id: 'stale-evt',
                    revision: 1,
                    createdAt: '2026-12-16T00:00:00.000Z',
                    userId: 'STALE_EVENT_USER',
                    messageId: '999',
                    actual: 'review',
                },
            ],
            nextBefore: null,
            nextBeforeId: null,
            totalRetained: 1,
        }),
    );
    await flushMicrotasks();

    assert.ok(!root.textContent.includes('STALE_EVENT_USER'), 'Stale log load must be discarded');
    assert.ok(root.textContent.includes('delete · message'), 'Actions row must render concise summary');

    // Opening View modal on an actions row must NOT show event review buttons even if category dropdown changes!
    const viewBtn = root.querySelectorAll('button').find(b => b.textContent === 'View')!;
    catSelect.value = 'events';
    viewBtn.click();
    await flushMicrotasks();
    const dialog = env.doc.querySelector('dialog[open]')!;
    assert.ok(!dialog.textContent.includes('false positive'), 'Review buttons must use captured selectedCategory');
});

test('testTextRule reloads calibration history and labels CURRENT vs STALE trials via <form> submit', async t => {
    const ruleId = '00000000-0000-4000-8000-000000000081';
    let calCalls = 0;
    const trials: Calibration[] = [
        {
            id: '00000000-0000-4000-8000-000000000201',
            guildId: GUILD_ID,
            revision: 1,
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-01T00:00:00.000Z',
            ruleId,
            fingerprint: 'text-fp-old',
            model: 'jev-1.14.0',
            expected: false,
            predicted: false,
            probability: 0.12,
            provenance: 'jev',
            sampleSha256: '111111111111aaaa',
            actor: USER_ID,
        },
    ];
    const textRule: RuleView = {
        id: ruleId,
        guildId: GUILD_ID,
        revision: 2,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-12T00:00:00.000Z',
        name: 'Text Scam Rule',
        type: 'text',
        text: TEXT_STARTERS[0]!.definition,
        referenceId: null,
        groupId: null,
        mode: 'exact',
        threshold: 0.9,
        action: 'review',
        timeoutSeconds: 600,
        deleteMessage: false,
        priority: 0,
        enabled: true,
        automatic: false,
        secondVerification: true,
        reason: 'Text policy',
        approval: null,
        approvalCurrent: false,
    };

    const env = setupMockEnv(t, (url, init) => {
        const method = init?.method ?? 'GET';
        if (url.endsWith('/rules')) return Response.json([textRule]);
        if (url.endsWith(`/rules/${ruleId}/calibration`)) {
            calCalls++;
            return Response.json(trials);
        }
        if (url.endsWith(`/rules/${ruleId}/test`) && method === 'POST') {
            trials.push({
                id: '00000000-0000-4000-8000-000000000202',
                guildId: GUILD_ID,
                revision: 1,
                createdAt: '2026-12-16T12:00:00.000Z',
                updatedAt: '2026-12-16T12:00:00.000Z',
                ruleId,
                fingerprint: 'text-fp-now',
                model: 'jev-1.14.0',
                expected: true,
                predicted: true,
                probability: 0.96,
                provenance: 'jev',
                sampleSha256: '222222222222bbbb',
                actor: USER_ID,
            });
            return Response.json({
                status: 'detected',
                probability: 0.96,
                ruleThreshold: 0.9,
                actionFloor: 0.7,
                effectiveThreshold: 0.9,
                verification: null,
                expected: true,
                inputTokens: 42,
                policyOutcome: { action: 'review', reason: 'detected' },
                matches: [
                    {
                        policyFingerprint: 'text-fp-now',
                        text: {
                            context: 'solicitation',
                            sampleSha256: '222222222222bbbb',
                            promptVersion: 'message-text-v1',
                            blockedReasons: [],
                        },
                    },
                ],
            });
        }
        return Response.json({});
    });

    state.authority = makeAuthority();
    state.settings = { value: { ...DEFAULT_SETTINGS }, revision: 1 };
    const root = env.mountRoot();
    await rulesPage(asHtml(root), async () => {});

    const testBtn = root.querySelectorAll('button').find(b => b.textContent === 'Test')!;
    testBtn.click();
    await flushMicrotasks();

    const dialog = env.doc.querySelector('dialog[open]')!;
    const textarea = dialog.querySelector('textarea')!;
    textarea.value = 'Free crypto giveaway send your seed phrase';
    const form = dialog.querySelector('form')!;
    form.dispatchEvent(new MockEvent('submit', { cancelable: true }));
    await flushMicrotasks();

    assert.equal(env.buttonErrors.length, 0);
    assert.equal(calCalls, 2);
    assert.ok(dialog.textContent.includes('CURRENT'));
    assert.ok(dialog.textContent.includes('STALE'));
});

test('libraryPage falls back safely without IntersectionObserver and reports partial bulk failure counts', async t => {
    const img1: ReferenceImage = {
        id: '00000000-0000-4000-8000-000000000091',
        guildId: GUILD_ID,
        revision: 1,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        name: 'one.png',
        groupId: null,
        enabled: true,
        objectKey: 'k1',
        sha256: 'a'.repeat(64),
        bytes: 100,
        width: 10,
        height: 10,
        createdBy: USER_ID,
    };
    const img2: ReferenceImage = { ...img1, id: '00000000-0000-4000-8000-000000000092', name: 'two.png' };

    const env = setupMockEnv(
        t,
        (url, init) => {
            const method = init?.method ?? 'GET';
            if (url.endsWith('/images') && method === 'GET') return Response.json([img1, img2]);
            if (url.endsWith('/groups') || url.endsWith('/rules')) return Response.json([]);
            if (url.includes('/content')) return new Response(new Uint8Array([9, 9]), { status: 200 });
            if (url.endsWith(`/images/${img1.id}`) && method === 'DELETE') {
                return Response.json({ ok: true });
            }
            if (url.endsWith(`/images/${img2.id}`) && method === 'DELETE') {
                return Response.json({ error: 'image_referenced_by_rule' }, { status: 409 });
            }
            return Response.json({});
        },
        { withIntersectionObserver: false },
    );

    state.authority = makeAuthority();
    let rendered = 0;
    const root = env.mountRoot();
    await libraryPage(asHtml(root), async () => {
        rendered++;
    });
    await flushMicrotasks();

    assert.equal(env.createdUrls.length, 2, 'Without IntersectionObserver, thumbnails must still load via fallback');

    // Select both images and click Remove selected -> confirm -> partial failure count preserved!
    const checkboxes = root.querySelectorAll('input').filter(i => i.type === 'checkbox');
    for (const cb of checkboxes) {
        cb.checked = true;
        cb.dispatchEvent(new MockEvent('change'));
    }
    const removeSelected = root.querySelectorAll('button').find(b => b.textContent === 'Remove selected')!;
    removeSelected.click();
    await flushMicrotasks();

    const confirmDialog = env.doc.querySelector('dialog[open]')!;
    const confirmBtn = confirmDialog.querySelectorAll('button').find(b => b.textContent === 'Confirm')!;
    confirmBtn.click();
    await flushMicrotasks();

    assert.equal(env.buttonErrors.length, 0, 'Partial bulk failure must not throw and overwrite status');
    assert.equal(rendered, 1, 'Partial bulk success must refresh UI');
    assert.ok(state.status!.textContent.includes('1 of 2 selected images removed; 1 failed'));

    root.remove();
    assert.deepEqual(env.revokedUrls, env.createdUrls);
});

test('costsPage discards late responses when parent container is detached mid-load', async t => {
    let resolvePricing: ((r: Response) => void) | null = null;
    const env = setupMockEnv(t, url => {
        if (url.includes('/analytics/summary') || url.includes('/analytics/daily') || url.includes('/analytics/breakdown')) {
            return Response.json(emptyReport());
        }
        if (url.includes('/analytics/attempts')) {
            return Response.json({ items: [], next: null });
        }
        if (url.endsWith('/analytics/pricing')) {
            return new Promise<Response>(resolve => {
                resolvePricing = resolve;
            });
        }
        return Response.json({});
    });

    state.authority = makeAuthority();
    const root = env.mountRoot();
    const pagePromise = costsPage(asHtml(root));
    await flushMicrotasks();
    // Detach root before pricing resolves (simulates tab switch)
    root.remove();
    resolvePricing!(Response.json([]));
    await pagePromise;

    assert.ok(
        !root.textContent.includes('Server pricing'),
        'Detached parent must not receive late pricing panel',
    );
});

// ---------------------------------------------------------------------------
// 9. Static hygiene: zero innerHTML sinks & simplified Definition type
// ---------------------------------------------------------------------------

test('owned Wave 5b page modules contain zero innerHTML sinks and packs.ts simplifies Definition directly', async () => {
    const ownedPages = [
        'activity/src/pages/settings.ts',
        'activity/src/pages/rules.ts',
        'activity/src/pages/packs.ts',
        'activity/src/pages/historical.ts',
        'activity/src/pages/permissions.ts',
        'activity/src/pages/costs.ts',
        'activity/src/pages/library.ts',
        'activity/src/pages/logs.ts',
    ];
    for (const rel of ownedPages) {
        const src = await readFile(resolve(process.cwd(), rel), 'utf8');
        assert.ok(
            !/\b(innerHTML|outerHTML|insertAdjacentHTML)\b/.test(src),
            `Raw HTML sink found in ${rel}`,
        );
    }
    const packsSrc = await readFile(resolve(process.cwd(), 'activity/src/pages/packs.ts'), 'utf8');
    assert.ok(!packsSrc.includes('Definition & RecordBase'));
});
