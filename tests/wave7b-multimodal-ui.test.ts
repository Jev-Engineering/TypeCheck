import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fail } from '../activity/src/api.js';
import { setButtonErrorHandler } from '../activity/src/dom.js';
import {
    buildSanitizedTestEmbed,
    editRule,
    renderEmbedPreviewCard,
    renderMultimodalTestResult,
    ruleSupportsExemplars,
    rulesPage,
} from '../activity/src/pages/rules.js';
import { settingsPage } from '../activity/src/pages/settings.js';
import { resetAppState, state, type Metadata, type RuleView } from '../activity/src/state.js';
import { CONTENT_PRESETS } from '../shared/content.js';
import {
    CAPABILITIES,
    DEFAULT_SETTINGS,
    type Authority,
    type ReferenceImage,
} from '../shared/domain.js';
import { MULTIMODAL_LIMITS } from '../shared/multimodal.js';
import { CHOICE_STARTERS, SCORE_STARTERS } from '../shared/primitives.js';
import { TEXT_STARTERS } from '../shared/text-starters.js';

const GUILD_ID = '100000000000000001';
const USER_ID = '100000000000000010';
const CH_GENERAL = '100000000000000021';
const CH_TRIAGE = '100000000000000022';
const CH_CAT = '100000000000000024';
const ROLE_MOD = '100000000000000031';
const RULE_ID_1 = '00000000-0000-4000-8000-000000000501';
const RULE_ID_2 = '00000000-0000-4000-8000-000000000502';
const RULE_ID_3 = '00000000-0000-4000-8000-000000000503';
const IMG_ID_1 = '00000000-0000-4000-8000-000000000601';
const IMG_ID_2 = '00000000-0000-4000-8000-000000000602';
const IMG_ID_3 = '00000000-0000-4000-8000-000000000603';
const IMG_ID_4 = '00000000-0000-4000-8000-000000000604';
const IMG_ID_5 = '00000000-0000-4000-8000-000000000605';

const SAMPLE_META: Metadata = {
    name: 'Wave 7b Test Guild',
    roles: [{ id: ROLE_MOD, name: 'Moderator', permissions: '0', position: 2 }],
    channels: [
        { id: CH_CAT, name: 'Moderation', type: 4, parent_id: null, position: 0 },
        { id: CH_GENERAL, name: 'general', type: 0, parent_id: CH_CAT, position: 1 },
        { id: CH_TRIAGE, name: 'triage', type: 0, parent_id: CH_CAT, position: 2 },
    ],
};

function makeRefImage(id: string, name: string): ReferenceImage {
    return {
        id,
        guildId: GUILD_ID,
        revision: 1,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        name,
        groupId: null,
        enabled: true,
        objectKey: `obj-${id}`,
        sha256: 'a'.repeat(64),
        hashVersion: 'norm-v1',
        bytes: 512,
        width: 128,
        height: 128,
        createdBy: USER_ID,
    };
}

const SAMPLE_IMAGES: ReferenceImage[] = [
    makeRefImage(IMG_ID_1, 'Fake Nitro Gift'),
    makeRefImage(IMG_ID_2, 'Legit Discord Blog'),
    makeRefImage(IMG_ID_3, 'QR Wallet Drain'),
    makeRefImage(IMG_ID_4, 'Safe Support Ticket'),
    makeRefImage(IMG_ID_5, 'Extra Reference'),
];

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
    namespaceURI: string | null;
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
    maxLength = 0;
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
        contains: (name: string) => this.className.split(/\s+/).includes(name),
    };

    constructor(
        tag: string,
        private readonly doc: MockDocument,
        namespaceURI: string | null = 'http://www.w3.org/1999/xhtml',
    ) {
        this.namespaceURI = namespaceURI;
        this.tagName =
            namespaceURI === 'http://www.w3.org/2000/svg' ? tag : tag.toUpperCase();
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
    }

    setAttribute(key: string, value: string): void {
        if (key === 'id') this.id = value;
        if (key === 'class') this.className = value;
        if (key === 'type') this.type = value;
        if (key === 'hidden') this.hidden = true;
        this.attributes.set(key, String(value));
    }

    getAttribute(key: string): string | null {
        if (key === 'id' && this.id) return this.id;
        if (key === 'class' && this.className) return this.className;
        if (key === 'type' && this.type) return this.type;
        if (key === 'min' && this.min) return this.min;
        if (key === 'max' && this.max) return this.max;
        if (key === 'value' && this._value) return this._value;
        return this.attributes.get(key) ?? null;
    }

    hasAttribute(key: string): boolean {
        return this.attributes.has(key);
    }

    removeAttribute(key: string): void {
        if (key === 'id') this.id = '';
        if (key === 'class') this.className = '';
        if (key === 'type') this.type = '';
        if (key === 'hidden') this.hidden = false;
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
    }

    removeChild(node: MockChild): void {
        const idx = this.childNodes.indexOf(node);
        if (idx >= 0) {
            this.childNodes.splice(idx, 1);
            node.parentNode = null;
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
            const form = formId ? this.doc.querySelector(`#${formId}`) : this.closestForm();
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
            if (tag && this.tagName.toLowerCase() !== tag.toLowerCase()) return false;
            return this.hasAttribute(attrName) || (attrName === 'open' && this.open);
        }
        return this.tagName.toLowerCase() === selector.toLowerCase();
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
    constructor() {
        this.body = new MockElement('body', this);
    }
    createElement(tag: string): MockElement {
        return new MockElement(tag, this);
    }
    createElementNS(namespaceURI: string, tag: string): MockElement {
        return new MockElement(tag, this, namespaceURI);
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
}

async function flushMicrotasks(ticks = 14): Promise<void> {
    for (let i = 0; i < ticks; i++) {
        await Promise.resolve();
    }
    await new Promise(resolve => setTimeout(resolve, 10));
    for (let i = 0; i < ticks; i++) {
        await Promise.resolve();
    }
}

function makeAuthority(overrides: Partial<Authority> = {}): Authority {
    return {
        guildId: GUILD_ID,
        userId: USER_ID,
        owner: true,
        administrator: true,
        manageGuild: true,
        roles: [],
        capabilities: [...CAPABILITIES],
        ...overrides,
    };
}

function setupMockEnv(
    t: TestContext,
    fetchHandler: (url: string, init?: RequestInit) => Promise<Response> | Response,
) {
    const doc = new MockDocument();
    const origDocument = (globalThis as any).document;
    const origNode = (globalThis as any).Node;
    const origEvent = (globalThis as any).Event;
    const origFetch = globalThis.fetch;
    const origFileReader = (globalThis as any).FileReader;

    let fileReadCount = 0;
    const buttonErrors: unknown[] = [];

    (globalThis as any).document = doc;
    (globalThis as any).Node = MockElement;
    (globalThis as any).Event = MockEvent;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
        fetchHandler(String(input), init)) as typeof fetch;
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

    resetAppState(state);
    state.guild = GUILD_ID;
    state.session = 'wave7b-ui-session';
    state.meta = structuredClone(SAMPLE_META);
    state.settings = { value: { ...DEFAULT_SETTINGS }, revision: 1 };
    const status = doc.createElement('div');
    doc.body.append(status);
    state.status = status as unknown as HTMLDivElement;

    setButtonErrorHandler(error => {
        buttonErrors.push(error);
        fail(error);
    });

    t.after(() => {
        setButtonErrorHandler(fail);
        resetAppState(state);
        (globalThis as any).document = origDocument;
        (globalThis as any).Node = origNode;
        (globalThis as any).Event = origEvent;
        globalThis.fetch = origFetch;
        (globalThis as any).FileReader = origFileReader;
    });

    return {
        doc,
        buttonErrors,
        getFileReadCount: () => fileReadCount,
        mountRoot: () => {
            const root = doc.createElement('div');
            doc.body.append(root);
            return root;
        },
    };
}

function asHtml(el: MockElement): HTMLElement {
    return el as unknown as HTMLElement;
}

function baseRule(overrides: Partial<RuleView> = {}): RuleView {
    return {
        id: RULE_ID_1,
        guildId: GUILD_ID,
        revision: 1,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-10T00:00:00.000Z',
        name: 'Sample Multimodal Rule',
        type: 'content',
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
        content: { ...CONTENT_PRESETS[0]!.definition, contextSource: 'image_only' },
        ...overrides,
    };
}

// ---------------------------------------------------------------------------
// 1. Static hygiene, zero innerHTML sinks, and Wave 7b CSS completeness
// ---------------------------------------------------------------------------

test('Wave 7b UI modules contain zero innerHTML sinks and style.css defines all multimodal/exemplar/cost classes cleanly', async () => {
    for (const rel of [
        'activity/src/pages/settings.ts',
        'activity/src/pages/rules.ts',
    ]) {
        const src = await readFile(resolve(process.cwd(), rel), 'utf8');
        assert.doesNotMatch(
            src,
            /\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/,
            `${rel} must never use unsafe HTML sinks`,
        );
    }

    const css = await readFile(resolve(process.cwd(), 'activity/style.css'), 'utf8');
    const defs = new Set([...css.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map(m => m[1]!));
    const refs = new Set([...css.matchAll(/var\(\s*(--[a-z0-9-]+)/gi)].map(m => m[1]!));
    const undefinedVars = [...refs].filter(r => !defs.has(r));
    assert.deepEqual(undefinedVars, [], 'style.css must have zero undefined CSS custom properties');

    for (const selector of [
        '.exemplar-rows',
        '.exemplar-row',
        '.multimodal-fields',
        '.embed-preview-card',
        '.cost-warning-note',
        '.multimodal-preview-grid',
    ]) {
        assert.ok(css.includes(selector), `style.css missing Wave 7b selector ${selector}`);
    }
    assert.match(
        css,
        /@media \(max-width:700px\)\{\s*\.exemplar-row,\.multimodal-fields,\.embed-preview-card,\.cost-warning-note\{padding:10px\}\s*\.multimodal-preview-grid\{grid-template-columns:1fr\}\s*\}/,
        'Wave 7b containers and multimodal-preview-grid must include <=700px responsive rules',
    );
    assert.doesNotMatch(
        css,
        /\.cost-warning-note span\{/,
        'cost-warning-note must not use an unscoped span color rule that breaks .badge contrast',
    );
});

// ---------------------------------------------------------------------------
// 2. Settings opt-in toggles, non-admin hiding & 262K model-gate/cost warning
// ---------------------------------------------------------------------------

test('settingsPage renders admin-only Wave 7b opt-in toggles, 262K model gating & cost guardrail, and persists all 5 fields on PUT /settings', async t => {
    const requests: { url: string; method: string; body: any }[] = [];
    const env = setupMockEnv(t, (url, init) => {
        const method = init?.method ?? 'GET';
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        requests.push({ url, method, body });
        if (url.endsWith('/settings') && method === 'GET') {
            return Response.json({
                value: { ...DEFAULT_SETTINGS, channels: [CH_GENERAL], model: 'jev-1.16.0' },
                revision: 4,
            });
        }
        if (url.endsWith('/settings') && method === 'PUT') {
            return Response.json({ value: body.value, revision: 5 });
        }
        if (url.endsWith('/meta')) {
            return Response.json(SAMPLE_META);
        }
        if (url.endsWith('/credentials')) {
            return Response.json({
                configured: true,
                status: 'valid',
                validatedAt: '2026-12-16T00:00:00.000Z',
                lastError: null,
                revision: 1,
            });
        }
        return Response.json({});
    });

    // Non-admin with channels.configure must NOT see any Wave 7b controls or cost guardrail
    state.authority = makeAuthority({
        owner: false,
        administrator: false,
        manageGuild: false,
        capabilities: ['channels.configure'],
    });
    const nonAdminRoot = env.mountRoot();
    await settingsPage(asHtml(nonAdminRoot), async () => {});
    for (const label of [
        'Inspect Discord embeds transiently',
        'Evaluate whole message in one multimodal state',
        'Include same-guild replied-to message context',
        'Enable curated guild exemplar images in criteria',
        'Enable 262K long-context danger zone (jev-1.16.0+)',
    ]) {
        assert.ok(
            !nonAdminRoot.textContent.includes(label),
            `Non-admin channels.configure view must hide "${label}"`,
        );
    }
    assert.equal(nonAdminRoot.querySelector('.cost-warning-note'), null);
    nonAdminRoot.remove();

    // Admin sees all 5 opt-in checkboxes defaulting off inside primary Settings <form>
    state.authority = makeAuthority();
    const root = env.mountRoot();
    let rerenders = 0;
    await settingsPage(asHtml(root), async () => {
        rerenders++;
    });

    const forms = root.querySelectorAll('form');
    assert.equal(forms.length, 2, 'Admin settings and credentials must remain 2 <form> elements');
    const settingsForm = forms[0]!;
    const inputs = settingsForm.querySelectorAll('input');
    const embedBox = inputs.find(i => i.name === 'embedModerationEnabled')!;
    const multiBox = inputs.find(i => i.name === 'multimodalStateEnabled')!;
    const replyBox = inputs.find(i => i.name === 'replyContextEnabled')!;
    const exBox = inputs.find(i => i.name === 'exemplarsEnabled')!;
    const longBox = inputs.find(i => i.name === 'longContextEnabled')!;
    const modelSel = settingsForm.querySelectorAll('select').find(s => s.name === 'model')!;
    const costWarn = settingsForm.querySelector('.cost-warning-note')!;

    assert.ok(embedBox && multiBox && replyBox && exBox && longBox && modelSel && costWarn);
    assert.equal(embedBox.checked, false);
    assert.equal(multiBox.checked, false);
    assert.equal(replyBox.checked, false);
    assert.equal(exBox.checked, false);
    assert.equal(longBox.checked, false);
    assert.equal(longBox.disabled, false);

    // Explicit cost guardrail notice warns about 131K-262K 2x+ input tokens per call
    assert.match(costWarn.textContent, /COST GUARDRAIL/);
    assert.match(costWarn.textContent, /131K.262K/);
    assert.match(costWarn.textContent, /2x\+/);
    assert.match(settingsForm.textContent, /never persisted/i);
    assert.match(settingsForm.textContent, /Speaker attribution/i);

    // Enabling 262K updates guardrail badge; switching to jev-1.14.0 or jev-1.13.0 auto-disables & unchecks with 262K UNSUPPORTED
    longBox.checked = true;
    longBox.dispatchEvent(new MockEvent('change'));
    assert.match(costWarn.textContent, /262K DANGER ZONE ACTIVE/);

    for (const legacyModel of ['jev-1.14.0', 'jev-1.13.0'] as const) {
        longBox.checked = true;
        modelSel.value = legacyModel;
        modelSel.dispatchEvent(new MockEvent('change'));
        assert.equal(longBox.disabled, true, `${legacyModel} must disable longContextEnabled`);
        assert.equal(longBox.checked, false, `${legacyModel} must uncheck longContextEnabled`);
        assert.match(settingsForm.textContent, /262K UNSUPPORTED/);
        assert.match(costWarn.textContent, /COST GUARDRAIL/);
    }

    // Switching back to jev-1.16.0 re-enables longContextEnabled and clears 262K UNSUPPORTED
    modelSel.value = 'jev-1.16.0';
    modelSel.dispatchEvent(new MockEvent('change'));
    assert.equal(longBox.disabled, false);
    assert.doesNotMatch(settingsForm.textContent, /262K UNSUPPORTED/);

    // Opt in to all 5 controls and submit <form>
    embedBox.checked = true;
    multiBox.checked = true;
    replyBox.checked = true;
    exBox.checked = true;
    longBox.checked = true;
    longBox.dispatchEvent(new MockEvent('change'));

    settingsForm.dispatchEvent(new MockEvent('submit', { cancelable: true }));
    await flushMicrotasks();

    assert.equal(env.buttonErrors.length, 0);
    assert.equal(rerenders, 1);
    const put = requests.find(r => r.url.endsWith('/settings') && r.method === 'PUT')!;
    assert.ok(put);
    assert.equal(put.body.value.embedModerationEnabled, true);
    assert.equal(put.body.value.multimodalStateEnabled, true);
    assert.equal(put.body.value.replyContextEnabled, true);
    assert.equal(put.body.value.exemplarsEnabled, true);
    assert.equal(put.body.value.longContextEnabled, true);

    // Fail-closed save: switching to jev-1.14.0 and saving always sends longContextEnabled: false
    modelSel.value = 'jev-1.14.0';
    modelSel.dispatchEvent(new MockEvent('change'));
    longBox.checked = true; // simulate programmatic tampering while disabled
    settingsForm.dispatchEvent(new MockEvent('submit', { cancelable: true }));
    await flushMicrotasks();

    assert.equal(env.buttonErrors.length, 0);
    const put14 = requests.filter(r => r.url.endsWith('/settings') && r.method === 'PUT')[1]!;
    assert.ok(put14);
    assert.equal(put14.body.value.model, 'jev-1.14.0');
    assert.equal(put14.body.value.longContextEnabled, false);
});

// ---------------------------------------------------------------------------
// 3. Rules Exemplar Picker (max 4, omits empty, saves exemplars) & table badge
// ---------------------------------------------------------------------------

test('openRuleEditor hides exemplars for any_image & text, omits empty exemplars, enforces max 4, and saves curated exemplars', async t => {
    assert.equal(ruleSupportsExemplars('content'), true);
    assert.equal(ruleSupportsExemplars('score'), true);
    assert.equal(ruleSupportsExemplars('choice'), true);
    assert.equal(ruleSupportsExemplars('individual'), true);
    assert.equal(ruleSupportsExemplars('group'), true);
    assert.equal(ruleSupportsExemplars('any_match'), true);
    assert.equal(ruleSupportsExemplars('any_image'), false);
    assert.equal(ruleSupportsExemplars('text'), false);

    const requests: { url: string; method: string; body: any }[] = [];
    const env = setupMockEnv(t, (url, init) => {
        const method = init?.method ?? 'GET';
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        requests.push({ url, method, body });
        if (url.endsWith('/match-thresholds')) {
            return Response.json(DEFAULT_SETTINGS.thresholds);
        }
        if (url.endsWith('/images')) {
            return Response.json(SAMPLE_IMAGES);
        }
        if (url.endsWith('/groups')) {
            return Response.json([]);
        }
        if (url.endsWith('/rules') && method === 'POST') {
            return Response.json({ id: RULE_ID_1, ...body.rule });
        }
        if (url.endsWith(`/rules/${RULE_ID_1}`) && method === 'PUT') {
            return Response.json({ id: RULE_ID_1, revision: 2, ...body.rule });
        }
        return Response.json({});
    });

    state.authority = makeAuthority();

    // Case A: Saving a content rule with 0 exemplars MUST omit `exemplars` for zero fingerprint drift
    await editRule(async () => {});
    let dialog = env.doc.querySelector('dialog[open]')!;
    const nameA = dialog.querySelectorAll('input').find(i => i.type === 'text')!;
    nameA.value = 'No Exemplar Content Rule';
    const typeA = dialog.querySelectorAll('select').find(s => s.name === 'ruleType')!;
    typeA.value = 'content';
    typeA.dispatchEvent(new MockEvent('change'));

    // Switching to any_image & text hides exemplar section and locks Add button
    const addBtnA = dialog.querySelectorAll('button').find(b => b.textContent === 'Add exemplar image')!;
    assert.equal(addBtnA.disabled, false);
    for (const unsupported of ['any_image', 'text'] as const) {
        typeA.value = unsupported;
        typeA.dispatchEvent(new MockEvent('change'));
        assert.equal(addBtnA.disabled, true, `${unsupported} must disable exemplar addition`);
        assert.equal(dialog.querySelectorAll('.exemplar-row').length, 0);
    }
    typeA.value = 'content';
    typeA.dispatchEvent(new MockEvent('change'));
    assert.equal(addBtnA.disabled, false);

    dialog.querySelector('form')!.dispatchEvent(new MockEvent('submit', { cancelable: true }));
    await flushMicrotasks();

    assert.equal(env.buttonErrors.length, 0);
    const postEmpty = requests.filter(r => r.url.endsWith('/rules') && r.method === 'POST')[0]!;
    assert.ok(postEmpty);
    assert.equal(
        Object.hasOwn(postEmpty.body.rule, 'exemplars'),
        false,
        'Empty exemplars must be omitted from POST /rules payload for zero fingerprint drift',
    );

    // Case B: Adding up to 4 curated exemplars (max 4 enforced), negative label, notes, and saving
    await editRule(async () => {});
    dialog = env.doc.querySelector('dialog[open]')!;
    const nameB = dialog.querySelectorAll('input').find(i => i.type === 'text')!;
    nameB.value = 'Scam QR With Exemplars';
    const typeB = dialog.querySelectorAll('select').find(s => s.name === 'ruleType')!;
    typeB.value = 'content';
    typeB.dispatchEvent(new MockEvent('change'));

    const addBtnB = dialog.querySelectorAll('button').find(b => b.textContent === 'Add exemplar image')!;
    for (let i = 0; i < MULTIMODAL_LIMITS.maxExemplars; i++) {
        addBtnB.click();
        await flushMicrotasks();
    }
    assert.equal(dialog.querySelectorAll('.exemplar-row').length, MULTIMODAL_LIMITS.maxExemplars);
    assert.equal(addBtnB.disabled, true, 'Add exemplar button must lock once max 4 reached');
    assert.equal(addBtnB.dataset.locked, 'true');

    // Duplicate detection warning if row 1 picks same image as row 0
    const imgSel1 = dialog.querySelectorAll('select').find(s => s.name === 'exemplar-image-1')!;
    imgSel1.value = IMG_ID_1;
    imgSel1.dispatchEvent(new MockEvent('change'));
    assert.match(dialog.textContent, /DUPLICATE EXEMPLAR/);

    // Fix duplicate and remove 2 rows so we submit 2 clean exemplars (1 positive with note, 1 negative without note)
    imgSel1.value = IMG_ID_2;
    imgSel1.dispatchEvent(new MockEvent('change'));
    assert.doesNotMatch(dialog.textContent, /DUPLICATE EXEMPLAR/);

    const labelSel1 = dialog.querySelectorAll('select').find(s => s.name === 'exemplar-label-1')!;
    labelSel1.value = 'negative';
    labelSel1.dispatchEvent(new MockEvent('change'));

    const noteInput0 = dialog.querySelectorAll('input').find(i => i.name === 'exemplar-note-0')!;
    noteInput0.value = 'Fake Nitro gift claim card with phishing QR';
    noteInput0.dispatchEvent(new MockEvent('input'));

    // Remove exemplar rows 3 and 2
    let removeBtns = dialog
        .querySelector('.exemplar-rows')!
        .querySelectorAll('button')
        .filter(b => b.textContent === 'Remove');
    assert.equal(removeBtns.length, 4);
    removeBtns[3]!.click();
    await flushMicrotasks();
    removeBtns = dialog
        .querySelector('.exemplar-rows')!
        .querySelectorAll('button')
        .filter(b => b.textContent === 'Remove');
    removeBtns[2]!.click();
    await flushMicrotasks();

    assert.equal(dialog.querySelectorAll('.exemplar-row').length, 2);
    assert.equal(addBtnB.disabled, false, 'Removing an exemplar row must unlock Add button');

    dialog.querySelector('form')!.dispatchEvent(new MockEvent('submit', { cancelable: true }));
    await flushMicrotasks();

    assert.equal(env.buttonErrors.length, 0);
    const postWithExemplars = requests.filter(r => r.url.endsWith('/rules') && r.method === 'POST')[1]!;
    assert.ok(postWithExemplars);
    assert.deepEqual(postWithExemplars.body.rule.exemplars, [
        {
            imageId: IMG_ID_1,
            label: 'positive',
            note: 'Fake Nitro gift claim card with phishing QR',
        },
        {
            imageId: IMG_ID_2,
            label: 'negative',
        },
    ]);

    // Case C: Editing an existing rule pre-populates exemplars and removing all omits `exemplars` on PUT
    await editRule(
        async () => {},
        baseRule({
            id: RULE_ID_1,
            revision: 3,
            exemplars: [{ imageId: IMG_ID_1, label: 'positive', note: 'Saved note' }],
        }),
    );
    dialog = env.doc.querySelector('dialog[open]')!;
    assert.equal(dialog.querySelectorAll('.exemplar-row').length, 1);
    const savedNote = dialog.querySelectorAll('input').find(i => i.name === 'exemplar-note-0')!;
    assert.equal(savedNote.value, 'Saved note');
    const rmExisting = dialog
        .querySelector('.exemplar-rows')!
        .querySelectorAll('button')
        .find(b => b.textContent === 'Remove')!;
    rmExisting.click();
    await flushMicrotasks();
    assert.equal(dialog.querySelectorAll('.exemplar-row').length, 0);

    dialog.querySelector('form')!.dispatchEvent(new MockEvent('submit', { cancelable: true }));
    await flushMicrotasks();

    assert.equal(env.buttonErrors.length, 0);
    const putCleared = requests.find(
        r => r.url.endsWith(`/rules/${RULE_ID_1}`) && r.method === 'PUT',
    )!;
    assert.ok(putCleared);
    assert.equal(putCleared.body.revision, 3);
    assert.equal(
        Object.hasOwn(putCleared.body.rule, 'exemplars'),
        false,
        'Clearing all exemplars on edit must omit exemplars from PUT payload',
    );
});

test('rulesPage renders exemplar count badge in rules table only when rule has exemplars', async t => {
    const ruleWithExemplars = baseRule({
        id: RULE_ID_1,
        name: 'Exemplar-Backed Content',
        exemplars: [
            { imageId: IMG_ID_1, label: 'positive', note: 'Phishing card' },
            { imageId: IMG_ID_2, label: 'negative' },
        ],
    });
    const ruleSingleExemplar = baseRule({
        id: RULE_ID_2,
        name: 'Single Exemplar Score',
        type: 'score',
        content: undefined,
        score: SCORE_STARTERS[0]!.definition,
        exemplars: [{ imageId: IMG_ID_3, label: 'positive' }],
    });
    const ruleWithoutExemplars = baseRule({
        id: RULE_ID_3,
        name: 'Plain Content Rule',
    });

    const env = setupMockEnv(t, url => {
        if (url.endsWith('/rules')) {
            return Response.json([ruleWithExemplars, ruleSingleExemplar, ruleWithoutExemplars]);
        }
        return Response.json({});
    });

    state.authority = makeAuthority();
    const root = env.mountRoot();
    await rulesPage(asHtml(root), async () => {});

    const exemplarBadges = root
        .querySelectorAll('.exemplar-badge-row')
        .map(el => el.textContent.trim());
    assert.deepEqual(exemplarBadges, ['2 EXEMPLARS', '1 EXEMPLAR']);
});

// ---------------------------------------------------------------------------
// 4. Multimodal whole-message rule test modal (#114 & #116)
// ---------------------------------------------------------------------------

test('testRule supports Whole-message multimodal test with multiple images, sanitized embeds, repliedTo, and unified result rendering', async t => {
    const contentRule = baseRule({
        id: RULE_ID_1,
        name: 'Cross-Modal Scam Content',
        type: 'content',
        localize: true,
        content: { ...CONTENT_PRESETS[0]!.definition, contextSource: 'image_only' },
    });
    const choiceRule = baseRule({
        id: RULE_ID_2,
        name: 'Multimodal Choice Taxonomy',
        type: 'choice',
        content: undefined,
        choice: CHOICE_STARTERS[1]!.definition,
    });

    const requests: { url: string; method: string; body: any }[] = [];
    const env = setupMockEnv(t, (url, init) => {
        const method = init?.method ?? 'GET';
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        requests.push({ url, method, body });
        if (url.endsWith('/rules')) {
            return Response.json([contentRule, choiceRule]);
        }
        if (url.endsWith('/images')) {
            return Response.json(SAMPLE_IMAGES.slice(0, 2));
        }
        if (url.includes('/calibration')) {
            return Response.json([]);
        }
        if (url.endsWith(`/rules/${RULE_ID_1}/test`) && method === 'POST') {
            return Response.json({
                multimodal: true,
                attachmentCount: 2,
                predicted: true,
                status: 'detected',
                probability: 0.96,
                ruleThreshold: 0.7,
                actionFloor: 0.7,
                effectiveThreshold: 0.7,
                thresholdApplies: true,
                meetsThreshold: true,
                inputTokens: 2450,
                fingerprint: 'fp-multimodal-1',
                policyOutcome: { action: 'review', reason: 'detected', wouldExecute: false },
                decision: { ruleId: RULE_ID_1, action: 'review', deleteMessage: false, execute: false, reason: 'detected' },
                evaluation: { inputTokens: 2450, matches: [] },
                matches: [
                    {
                        ruleId: RULE_ID_1,
                        referenceId: null,
                        provenance: 'content',
                        probability: 0.96,
                        verified: false,
                        model: 'jev-1.16.0',
                        attachmentId: 'submitted_1',
                        policyFingerprint: 'fp-multimodal-1',
                        boxes: [
                            {
                                top: 0.1,
                                left: 0.2,
                                bottom: 0.5,
                                right: 0.7,
                                confidence: 0.94,
                                label: 'Phishing QR',
                            },
                        ],
                        content: {
                            status: 'detected',
                            depictedProbability: 0.96,
                            promotionProbability: 0.93,
                            readability: 'readable',
                            readabilityConfidence: 0.91,
                            readabilityProbabilities: { readable: 0.95, partially_readable: 0.05 },
                            context: 'solicitation',
                            contextConfidence: 0.89,
                            contextProbabilities: { solicitation: 0.92, warning: 0.08 },
                            blockedReasons: [],
                            promptVersion: 'multimodal-content-v1',
                            definition: contentRule.content,
                            signals: {},
                        },
                    },
                ],
                executed: false,
            });
        }
        if (url.endsWith(`/rules/${RULE_ID_2}/test`) && method === 'POST') {
            return Response.json({
                multimodal: true,
                attachmentCount: 2,
                predicted: true,
                status: 'detected',
                probability: 0.88,
                inputTokens: 1840,
                policyOutcome: { action: 'review', reason: 'detected', wouldExecute: false },
                decision: { ruleId: RULE_ID_2, action: 'review', deleteMessage: false, execute: false, reason: 'detected' },
                matches: [
                    {
                        ruleId: RULE_ID_2,
                        referenceId: null,
                        provenance: 'choice',
                        probability: 0.88,
                        verified: false,
                        model: 'jev-1.16.0',
                        attachmentId: 'submitted_0',
                        choice: {
                            version: 'jev-choice-v1',
                            modality: 'image',
                            choice: 'scam_or_phishing',
                            confidence: 0.87,
                            probabilities: { scam_or_phishing: 0.88, benign: 0.07, impersonation: 0.05 },
                            selectedCategory: choiceRule.choice!.categories[2]!,
                            eligible: true,
                            status: 'detected',
                            blockedReasons: [],
                        },
                    },
                ],
                executed: false,
            });
        }
        return Response.json({});
    });

    state.authority = makeAuthority();
    const root = env.mountRoot();
    await rulesPage(asHtml(root), async () => {});

    const testBtns = root.querySelectorAll('button').filter(b => b.textContent === 'Test');
    assert.equal(testBtns.length, 2);

    // 1. Open image_only content rule test -> initially 0 textareas (preserves Wave 5b invariant)
    testBtns[0]!.click();
    await flushMicrotasks();
    let dialog = env.doc.querySelector('dialog[open]')!;
    assert.equal(
        dialog.querySelectorAll('textarea').length,
        0,
        'Unchecked multimodal toggle must not mount extra textareas on image_only rule',
    );

    // Enable Whole-message multimodal test
    const multiToggle = dialog.querySelectorAll('input').find(i => i.name === 'multimodal')!;
    assert.ok(multiToggle);
    multiToggle.checked = true;
    multiToggle.dispatchEvent(new MockEvent('change'));

    const captionBox = dialog.querySelectorAll('textarea').find(el => el.name === 'postingContext')!;
    const replyBox = dialog.querySelectorAll('textarea').find(el => el.name === 'repliedToContent')!;
    const embedTitle = dialog.querySelectorAll('input').find(el => el.name === 'embedTitle')!;
    const embedUrl = dialog.querySelectorAll('input').find(el => el.name === 'embedUrl')!;
    const embedDesc = dialog.querySelectorAll('textarea').find(el => el.name === 'embedDescription')!;
    const embedFooter = dialog.querySelectorAll('input').find(el => el.name === 'embedFooter')!;
    assert.ok(captionBox && replyBox && embedTitle && embedUrl && embedDesc && embedFooter);

    // Client-side sanitizeEmbed() rejects non-http(s) URL like javascript:alert(1)
    embedTitle.value = '  Free   Nitro\u0000Claim  ';
    embedUrl.value = 'javascript:alert(1)';
    embedUrl.dispatchEvent(new MockEvent('input'));
    const previewCard = dialog.querySelector('.embed-preview-card')!;
    assert.ok(previewCard);
    assert.match(previewCard.textContent, /Free Nitro Claim/);
    assert.match(previewCard.textContent, /Non-http\(s\) or malformed embed URL was removed/);
    assert.doesNotMatch(previewCard.textContent, /javascript:/);

    // Provide valid https URL + description + footer + caption + repliedTo
    embedUrl.value = 'https://verify.example/gift';
    embedDesc.value = 'Scan the QR in the second screenshot to claim.';
    embedFooter.value = 'Automated Support';
    embedUrl.dispatchEvent(new MockEvent('input'));
    assert.match(dialog.querySelector('.embed-preview-card')!.textContent, /https:\/\/verify\.example\/gift/);

    captionBox.value = 'Check out both screenshots below!';
    replyBox.value = 'Wait, is this giveaway actually legit?';

    const fileInput = dialog.querySelectorAll('input').find(i => i.type === 'file')!;
    // Rejects > 4 attachments cleanly
    fileInput.files = [1, 2, 3, 4, 5].map(
        n => new File([new Uint8Array([n])], `img${n}.png`, { type: 'image/png' }),
    );
    dialog.querySelector('form')!.dispatchEvent(new MockEvent('submit', { cancelable: true }));
    await flushMicrotasks();
    assert.equal(env.buttonErrors.length, 1);
    assert.match(String(env.buttonErrors[0]), /up to 4 images/i);
    env.buttonErrors.length = 0;

    // Submit 2 images in ONE unified multimodal POST /rules/:id/test
    const readsBefore = env.getFileReadCount();
    fileInput.files = [
        new File([new Uint8Array([1, 2, 3])], 'part1.png', { type: 'image/png' }),
        new File([new Uint8Array([4, 5, 6])], 'part2.png', { type: 'image/png' }),
    ];
    const expectedSel = dialog
        .querySelectorAll('select')
        .find(s => s.options.some(o => o.value === 'match'))!;
    expectedSel.value = 'match';

    dialog.querySelector('form')!.dispatchEvent(new MockEvent('submit', { cancelable: true }));
    await flushMicrotasks(24);

    assert.equal(env.buttonErrors.length, 0);
    assert.equal(env.getFileReadCount() - readsBefore, 2, 'Each uploaded image must be read once');

    const post = requests.find(r => r.url.endsWith(`/rules/${RULE_ID_1}/test`) && r.method === 'POST')!;
    assert.ok(post);
    assert.equal(post.body.multimodal, true);
    assert.equal(Array.isArray(post.body.images), true);
    assert.equal(post.body.images.length, 2);
    assert.equal(post.body.postingContext, 'Check out both screenshots below!');
    assert.deepEqual(post.body.embeds, [
        {
            title: 'Free Nitro Claim',
            description: 'Scan the QR in the second screenshot to claim.',
            url: 'https://verify.example/gift',
            footerText: 'Automated Support',
        },
    ]);
    assert.deepEqual(post.body.repliedTo, {
        content: 'Wait, is this giveaway actually legit?',
    });
    assert.equal(post.body.expected, true);

    // Unified multimodal result shows MULTIMODAL STATE badge, total tokens, SVG box overlay, meters, bars
    assert.match(dialog.textContent, /MULTIMODAL STATE/);
    assert.match(dialog.textContent, /Total input tokens: 2450/);
    assert.match(dialog.textContent, new RegExp(`Matched rule: ${RULE_ID_1}`));
    assert.ok(dialog.querySelector('svg'), 'Expected SVG box overlay on multimodal preview');
    assert.equal(dialog.querySelector('svg')!.querySelector('text')!.textContent, 'Phishing QR 94.0%');
    assert.ok(dialog.querySelectorAll('meter').length >= 2);
    assert.ok(dialog.querySelectorAll('.prob-bar-row').length >= 4);

    // Transient inputs are cleared after submission
    assert.equal(embedTitle.value, '');
    assert.equal(replyBox.value, '');
    assert.equal(captionBox.value, '');
    dialog.close();

    // 2. Choice rule with library source + multimodal: true sends ONE request with imageIds[]
    testBtns[1]!.click();
    await flushMicrotasks();
    dialog = env.doc.querySelector('dialog[open]')!;
    const sourceSel = dialog
        .querySelectorAll('select')
        .find(s => s.options.some(o => o.value === 'library'))!;
    sourceSel.value = 'library';
    sourceSel.dispatchEvent(new MockEvent('change'));

    const libSelect = dialog.querySelectorAll('select').find(s => s.multiple)!;
    for (const opt of libSelect.options) {
        opt.selected = true;
    }

    const choiceMultiToggle = dialog.querySelectorAll('input').find(i => i.name === 'multimodal')!;
    choiceMultiToggle.checked = true;
    choiceMultiToggle.dispatchEvent(new MockEvent('change'));

    const choiceEmbedTitle = dialog.querySelectorAll('input').find(el => el.name === 'embedTitle')!;
    choiceEmbedTitle.value = 'Urgent Account Alert';

    dialog.querySelector('form')!.dispatchEvent(new MockEvent('submit', { cancelable: true }));
    await flushMicrotasks();

    assert.equal(env.buttonErrors.length, 0);
    const choicePost = requests.find(
        r => r.url.endsWith(`/rules/${RULE_ID_2}/test`) && r.method === 'POST',
    )!;
    assert.ok(choicePost);
    assert.equal(choicePost.body.multimodal, true);
    assert.deepEqual(choicePost.body.imageIds, [IMG_ID_1, IMG_ID_2]);
    assert.deepEqual(choicePost.body.embeds, [{ title: 'Urgent Account Alert' }]);
    assert.match(dialog.textContent, /MULTIMODAL STATE/);
    assert.match(dialog.textContent, /1840/);
    assert.match(dialog.textContent, /SCAM_OR_PHISHING/i);
    assert.equal(dialog.querySelectorAll('.prob-bar-row').length, 3);
    dialog.close();
});

// ---------------------------------------------------------------------------
// 5. Text-modality rule test UI with optional transient embeds & repliedTo
// ---------------------------------------------------------------------------

test('testTextRule supports optional transient embeds and repliedTo snippet, omits when empty, and clears after test', async t => {
    const textRule = baseRule({
        id: RULE_ID_1,
        name: 'Text Phishing Rule',
        type: 'text',
        content: undefined,
        text: { ...TEXT_STARTERS[0]!.definition, configured: true },
    });

    const requests: { url: string; method: string; body: any }[] = [];
    const env = setupMockEnv(t, (url, init) => {
        const method = init?.method ?? 'GET';
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        requests.push({ url, method, body });
        if (url.endsWith('/rules')) {
            return Response.json([textRule]);
        }
        if (url.includes('/calibration')) {
            return Response.json([]);
        }
        if (url.endsWith(`/rules/${RULE_ID_1}/test`) && method === 'POST') {
            return Response.json({
                status: 'detected',
                predicted: true,
                probability: 0.93,
                ruleThreshold: 0.9,
                actionFloor: 0.7,
                effectiveThreshold: 0.9,
                verification: null,
                expected: true,
                inputTokens: 112,
                policyOutcome: { action: 'review', reason: 'detected', wouldExecute: false },
                matches: [
                    {
                        ruleId: RULE_ID_1,
                        referenceId: null,
                        provenance: 'text',
                        probability: 0.93,
                        verified: false,
                        model: 'jev-1.16.0',
                        attachmentId: 'text',
                        text: {
                            context: 'solicitation',
                            contextConfidence: 0.9,
                            contextProbabilities: { solicitation: 0.91, warning: 0.09 },
                            sampleSha256: 'd'.repeat(64),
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
    const root = env.mountRoot();
    await rulesPage(asHtml(root), async () => {});

    root.querySelectorAll('button').find(b => b.textContent === 'Test')!.click();
    await flushMicrotasks();

    const dialog = env.doc.querySelector('dialog[open]')!;
    assert.match(dialog.textContent, /never stored/i);

    // First textarea remains the primary Complete message text control
    const primaryText = dialog.querySelector('textarea')!;
    const replyBox = dialog.querySelectorAll('textarea').find(el => el.name === 'repliedToContent')!;
    const embedTitle = dialog.querySelectorAll('input').find(el => el.name === 'embedTitle')!;
    const embedDesc = dialog.querySelectorAll('textarea').find(el => el.name === 'embedDescription')!;
    const embedUrl = dialog.querySelectorAll('input').find(el => el.name === 'embedUrl')!;
    const embedFooter = dialog.querySelectorAll('input').find(el => el.name === 'embedFooter')!;
    assert.notEqual(primaryText, replyBox);

    // 1. Submit with empty transient context -> omits embeds & repliedTo
    primaryText.value = 'Plain message with no embed or reply';
    dialog.querySelector('form')!.dispatchEvent(new MockEvent('submit', { cancelable: true }));
    await flushMicrotasks();

    assert.equal(env.buttonErrors.length, 0);
    const req1 = requests.filter(r => r.url.endsWith(`/rules/${RULE_ID_1}/test`))[0]!;
    assert.deepEqual(req1.body, { text: 'Plain message with no embed or reply' });

    // 2. Submit with transient embed + repliedTo snippet -> sanitized & sent, then cleared
    primaryText.value = 'Click the card below right now!';
    replyBox.value = 'Anyone have the official link?';
    embedTitle.value = 'Official Claim Portal';
    embedDesc.value = 'Connect wallet to receive bonus.';
    embedUrl.value = 'https://phish.example/claim';
    embedFooter.value = 'Support Bot';

    dialog.querySelector('form')!.dispatchEvent(new MockEvent('submit', { cancelable: true }));
    await flushMicrotasks();

    assert.equal(env.buttonErrors.length, 0);
    const req2 = requests.filter(r => r.url.endsWith(`/rules/${RULE_ID_1}/test`))[1]!;
    assert.equal(req2.body.text, 'Click the card below right now!');
    assert.deepEqual(req2.body.embeds, [
        {
            title: 'Official Claim Portal',
            description: 'Connect wallet to receive bonus.',
            url: 'https://phish.example/claim',
            footerText: 'Support Bot',
        },
    ]);
    assert.deepEqual(req2.body.repliedTo, { content: 'Anyone have the official link?' });

    assert.equal(primaryText.value, '');
    assert.equal(replyBox.value, '');
    assert.equal(embedTitle.value, '');
    assert.equal(embedDesc.value, '');
    assert.equal(embedUrl.value, '');
    assert.equal(embedFooter.value, '');
    assert.match(dialog.textContent, /Transient context included: embed \+ replied-to snippet/);
    dialog.close();
});

// ---------------------------------------------------------------------------
// 6. Direct helper unit checks (buildSanitizedTestEmbed, renderEmbedPreviewCard, renderMultimodalTestResult)
// ---------------------------------------------------------------------------

test('buildSanitizedTestEmbed, renderEmbedPreviewCard, and renderMultimodalTestResult handle edge cases cleanly with zero innerHTML', t => {
    const env = setupMockEnv(t, () => Response.json({}));
    void env;

    assert.equal(buildSanitizedTestEmbed({ title: '   ', url: 'javascript:void(0)' }), null);
    assert.deepEqual(
        buildSanitizedTestEmbed({
            title: '  Alert\u0007Title ',
            description: 'Line 1\r\nLine 2',
            url: 'https://example.org/path',
            footerText: 'Footer',
        }),
        {
            title: 'Alert Title',
            description: 'Line 1\nLine 2',
            url: 'https://example.org/path',
            footerText: 'Footer',
        },
    );

    assert.equal(renderEmbedPreviewCard(null, false), null);
    const strippedCard = renderEmbedPreviewCard(null, true) as unknown as MockElement;
    assert.ok(strippedCard.classList.contains('embed-preview-card'));
    assert.match(strippedCard.textContent, /Non-http\(s\)/);

    const card = renderMultimodalTestResult(
        {
            multimodal: true,
            inputTokens: 999,
            decision: { ruleId: RULE_ID_3, action: 'delete', reason: 'detected' },
            matches: [],
        },
        {
            rule: baseRule({ id: RULE_ID_3 }),
            imageCount: 1,
            hasCaption: true,
        },
    ) as unknown as MockElement;
    assert.match(card.textContent, /MULTIMODAL STATE/);
    assert.match(card.textContent, /Total input tokens: 999/);
    assert.match(card.textContent, new RegExp(RULE_ID_3));
});
