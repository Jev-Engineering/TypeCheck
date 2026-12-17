import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fail } from '../activity/src/api.js';
import { setButtonErrorHandler } from '../activity/src/dom.js';
import { logsPage, renderLogMatchEvidence } from '../activity/src/pages/logs.js';
import {
    editRule,
    extractMatchBoxes,
    renderBoxCoordinates,
    renderBoxOverlay,
    renderConfidenceMeter,
    renderProbabilityBars,
    rulesPage,
} from '../activity/src/pages/rules.js';
import { settingsPage } from '../activity/src/pages/settings.js';
import { resetAppState, state, type Metadata, type RuleView } from '../activity/src/state.js';
import { CONTENT_PRESETS } from '../shared/content.js';
import {
    CAPABILITIES,
    DEFAULT_SETTINGS,
    type Authority,
    type Match,
} from '../shared/domain.js';
import { CHOICE_STARTERS, SCORE_STARTERS } from '../shared/primitives.js';
import { TEXT_STARTERS } from '../shared/text-starters.js';

const GUILD_ID = '100000000000000001';
const USER_ID = '100000000000000010';
const CH_GENERAL = '100000000000000021';
const CH_TRIAGE = '100000000000000022';
const CH_MODLOG = '100000000000000023';
const CH_CAT = '100000000000000024';
const ROLE_MOD = '100000000000000031';
const RULE_ID_1 = '00000000-0000-4000-8000-000000000101';
const RULE_ID_2 = '00000000-0000-4000-8000-000000000102';
const RULE_ID_3 = '00000000-0000-4000-8000-000000000103';
const RULE_ID_4 = '00000000-0000-4000-8000-000000000104';
const REF_ID_1 = '00000000-0000-4000-8000-000000000201';

const SAMPLE_META: Metadata = {
    name: 'Wave 7a Test Guild',
    roles: [{ id: ROLE_MOD, name: 'Moderator', permissions: '0', position: 2 }],
    channels: [
        { id: CH_CAT, name: 'Moderation', type: 4, parent_id: null, position: 0 },
        { id: CH_GENERAL, name: 'general', type: 0, parent_id: CH_CAT, position: 1 },
        { id: CH_TRIAGE, name: 'fraud-triage', type: 0, parent_id: CH_CAT, position: 2 },
        { id: CH_MODLOG, name: 'mod-log', type: 0, parent_id: CH_CAT, position: 3 },
    ],
};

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

async function flushMicrotasks(ticks = 12): Promise<void> {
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
    state.session = 'wave7a-session';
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
        name: 'Sample Rule',
        type: 'individual',
        referenceId: REF_ID_1,
        groupId: null,
        mode: 'partial',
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
        ...overrides,
    };
}

// ---------------------------------------------------------------------------
// 1. Hygiene, zero innerHTML sinks, and CSS token/class completeness
// ---------------------------------------------------------------------------

test('Wave 7a UI modules have zero innerHTML sinks and style.css defines all primitive/overlay classes cleanly', async () => {
    for (const rel of [
        'activity/src/pages/settings.ts',
        'activity/src/pages/rules.ts',
        'activity/src/pages/logs.ts',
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
        '.confidence-meter',
        '.prob-bars',
        '.prob-bar-fill',
        '.box-overlay-stage',
        '.box-overlay-svg',
        '.box-overlay-rect',
        '.primitive-rows',
        '.primitive-row',
        '.box-coords',
        '.log-match-card',
    ]) {
        assert.ok(css.includes(selector), `style.css missing selector ${selector}`);
    }
    assert.match(css, /@media \(max-width:700px\)\{[^}]*\.primitive-row-grid\{grid-template-columns:1fr\}/);
    assert.match(
        css,
        /\.box-overlay-stage\{[^}]*align-self:flex-start;[^}]*width:fit-content;/,
        'box-overlay-stage must shrink-wrap the preview image inside flex .form-stack containers',
    );
    assert.match(
        css,
        /\.box-coord-item>span:not\(\.badge\)\{color:var\(--text\)\}/,
        'box-coord-item span color must not override .badge contrast in dark mode',
    );
    assert.doesNotMatch(
        css,
        /\.box-coord-item span\{/,
        'unscoped .box-coord-item span rule breaks .badge dark-mode readability',
    );
    assert.match(
        css,
        /\.test-result>span:last-child\{/,
        'test-result summary span rule must be direct-child scoped so nested badges keep contrast',
    );
});

// ---------------------------------------------------------------------------
// 2. Settings opt-in toggles & model capability gating (#110, #111, #112, #113)
// ---------------------------------------------------------------------------

test('settingsPage renders admin-only Wave 7a opt-in toggles, model-gates box localization, validates confidenceGate, and hides from non-admins', async t => {
    const requests: { url: string; method: string; body: any }[] = [];
    const env = setupMockEnv(t, (url, init) => {
        const method = init?.method ?? 'GET';
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        requests.push({ url, method, body });
        if (url.endsWith('/settings') && method === 'GET') {
            return Response.json({
                value: { ...DEFAULT_SETTINGS, channels: [CH_GENERAL], model: 'jev-1.16.0' },
                revision: 2,
            });
        }
        if (url.endsWith('/settings') && method === 'PUT') {
            return Response.json({ value: body.value, revision: 3 });
        }
        if (url.endsWith('/meta')) {
            return Response.json(SAMPLE_META);
        }
        if (url.endsWith('/credentials')) {
            return Response.json({ configured: true, status: 'valid', validatedAt: '2026-12-16T00:00:00.000Z', lastError: null, revision: 1 });
        }
        return Response.json({});
    });

    // Non-admin with channels.configure must NOT see any Wave 7a primitive controls
    state.authority = makeAuthority({
        owner: false,
        administrator: false,
        manageGuild: false,
        capabilities: ['channels.configure'],
    });
    const nonAdminRoot = env.mountRoot();
    await settingsPage(asHtml(nonAdminRoot), async () => {});
    assert.ok(!nonAdminRoot.textContent.includes('Enable ordered severity rubric (score) rules'));
    assert.ok(!nonAdminRoot.textContent.includes('Enable multi-class taxonomy (choice) rules'));
    assert.ok(!nonAdminRoot.textContent.includes('Enable diagnostic bounding-box localization (box)'));
    assert.ok(!nonAdminRoot.textContent.includes('Default confidence gate'));
    nonAdminRoot.remove();

    // Admin sees all 4 opt-in controls inside the main Settings <form>, defaulting off/empty
    state.authority = makeAuthority();
    const root = env.mountRoot();
    let rerenders = 0;
    await settingsPage(asHtml(root), async () => {
        rerenders++;
    });

    const settingsForm = root.querySelectorAll('form')[0]!;
    assert.ok(settingsForm);
    const inputs = settingsForm.querySelectorAll('input');
    const scoreBox = inputs.find(i => i.name === 'scoreRulesEnabled')!;
    const choiceBox = inputs.find(i => i.name === 'choiceRulesEnabled')!;
    const boxBox = inputs.find(i => i.name === 'boxLocalizationEnabled')!;
    const gateInput = inputs.find(i => i.name === 'confidenceGate')!;
    const modelSel = settingsForm.querySelectorAll('select').find(s => s.name === 'model')!;

    assert.ok(scoreBox && choiceBox && boxBox && gateInput && modelSel);
    assert.equal(scoreBox.checked, false);
    assert.equal(choiceBox.checked, false);
    assert.equal(boxBox.checked, false);
    assert.equal(boxBox.disabled, false);
    assert.equal(gateInput.value, '');

    // Switching model to jev-1.13.0 disables & unchecks boxLocalizationEnabled with clear warning
    boxBox.checked = true;
    modelSel.value = 'jev-1.13.0';
    modelSel.dispatchEvent(new MockEvent('change'));
    assert.equal(boxBox.disabled, true);
    assert.equal(boxBox.checked, false);
    assert.match(settingsForm.textContent, /BOX UNSUPPORTED/);

    // Switching back to jev-1.16.0 re-enables boxLocalizationEnabled
    modelSel.value = 'jev-1.16.0';
    modelSel.dispatchEvent(new MockEvent('change'));
    assert.equal(boxBox.disabled, false);

    // Invalid confidenceGate fails closed without issuing PUT /settings
    gateInput.value = '0.01';
    settingsForm.dispatchEvent(new MockEvent('submit', { cancelable: true }));
    await flushMicrotasks();
    assert.equal(requests.filter(r => r.method === 'PUT').length, 0);
    assert.equal(env.buttonErrors.length, 1);
    env.buttonErrors.length = 0;

    // Valid opt-in save submits all 4 Wave 7a settings fields cleanly
    scoreBox.checked = true;
    choiceBox.checked = true;
    boxBox.checked = true;
    gateInput.value = '0.72';
    settingsForm.dispatchEvent(new MockEvent('submit', { cancelable: true }));
    await flushMicrotasks();

    assert.equal(env.buttonErrors.length, 0);
    assert.equal(rerenders, 1);
    const put = requests.find(r => r.url.endsWith('/settings') && r.method === 'PUT')!;
    assert.ok(put);
    assert.equal(put.body.value.scoreRulesEnabled, true);
    assert.equal(put.body.value.choiceRulesEnabled, true);
    assert.equal(put.body.value.boxLocalizationEnabled, true);
    assert.equal(put.body.value.confidenceGate, 0.72);
});

// ---------------------------------------------------------------------------
// 3. Score & Choice editors, starters, capability filtering, localize & gate
// ---------------------------------------------------------------------------

test('openRuleEditor supports score rubric starter, dynamic 2-10 levels, severe secondVerification lock, and capability filtering', async t => {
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
        if (url.endsWith('/rules') && method === 'POST') {
            return Response.json({ id: RULE_ID_1, ...body.rule });
        }
        return Response.json({});
    });

    // Non-admin without timeouts.configure cannot create text-modality score or select timeout in rubric levels
    state.authority = makeAuthority({
        owner: false,
        administrator: false,
        manageGuild: false,
        capabilities: ['rules.create', 'rules.edit', 'actions.change'],
    });
    await assert.rejects(
        editRule(
            async () => {},
            baseRule({
                type: 'score',
                referenceId: null,
                mode: 'exact',
                score: SCORE_STARTERS[0]!.definition, // text modality
            }),
        ),
        /server_management_required/,
    );
    await editRule(async () => {});
    let dialog = env.doc.querySelector('dialog[open]')!;
    const modTypeSel = dialog.querySelectorAll('select').find(s => s.name === 'ruleType')!;
    modTypeSel.value = 'score';
    modTypeSel.dispatchEvent(new MockEvent('change'));
    const modScoreModality = dialog.querySelectorAll('select').find(s => s.name === 'scoreModality')!;
    assert.ok(!modScoreModality.options.some(o => o.value === 'text'));
    const modLevelAction = dialog.querySelectorAll('select').find(s => s.name === 'score-level-action-1')!;
    assert.ok(!modLevelAction.options.some(o => o.value === 'timeout'));
    dialog.close();

    // Admin creates a score rubric from starter, adds a level, sets kick on top level, sets confidenceGate, saves
    state.authority = makeAuthority();
    let rendered = 0;
    await editRule(async () => {
        rendered++;
    });
    dialog = env.doc.querySelector('dialog[open]')!;
    const typeSel = dialog.querySelectorAll('select').find(s => s.name === 'ruleType')!;
    typeSel.value = 'score';
    typeSel.dispatchEvent(new MockEvent('change'));

    const starterSel = dialog.querySelectorAll('select').find(s => s.name === 'scoreStarter')!;
    starterSel.value = 'scam_phishing_risk_text';
    const loadStarterBtn = dialog.querySelectorAll('button').find(b => b.textContent === 'Load selected rubric starter')!;
    loadStarterBtn.click();
    await flushMicrotasks();

    assert.equal(dialog.querySelectorAll('.primitive-row').length, 4);

    // Add a 5th severity level (score 4) and assign kick -> forces secondVerification checked & disabled
    const addBtn = dialog.querySelectorAll('button').find(b => b.textContent === 'Add severity level')!;
    addBtn.click();
    await flushMicrotasks();
    assert.equal(dialog.querySelectorAll('.primitive-row').length, 5);

    const desc4 = dialog.querySelectorAll('textarea').find(el => el.name === 'score-level-desc-4')!;
    desc4.value = 'Repeated coordinated account takeover attempt.';
    desc4.dispatchEvent(new MockEvent('input'));

    const action4 = dialog.querySelectorAll('select').find(s => s.name === 'score-level-action-4')!;
    action4.value = 'kick';
    action4.dispatchEvent(new MockEvent('change'));

    const verifyBox = dialog
        .querySelectorAll('input')
        .find(i => i.type === 'checkbox' && i.parentNode?.textContent.includes('Require a second Jev check'))!;
    assert.equal(verifyBox.checked, true);
    assert.equal(verifyBox.disabled, true);

    const gateInput = dialog.querySelectorAll('input').find(i => i.name === 'confidenceGate')!;
    gateInput.value = '0.8';

    dialog.querySelector('form')!.dispatchEvent(new MockEvent('submit', { cancelable: true }));
    await flushMicrotasks();

    assert.equal(env.buttonErrors.length, 0);
    assert.equal(rendered, 1);
    const post = requests.find(r => r.url.endsWith('/rules') && r.method === 'POST')!;
    assert.ok(post);
    assert.equal(post.body.rule.type, 'score');
    assert.equal(post.body.rule.score.modality, 'text');
    assert.equal(post.body.rule.score.levels.length, 5);
    assert.deepEqual(
        post.body.rule.score.levels.map((l: any) => l.score),
        [0, 1, 2, 3, 4],
    );
    assert.equal(post.body.rule.score.levels[4].action, 'kick');
    assert.equal(post.body.rule.secondVerification, true);
    assert.equal(post.body.rule.confidenceGate, 0.8);
});

test('openRuleEditor supports choice taxonomy starter, per-category reviewChannelId via channelSelect, and localize model gate', async t => {
    const requests: { url: string; method: string; body: any }[] = [];
    const env = setupMockEnv(t, (url, init) => {
        const method = init?.method ?? 'GET';
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        requests.push({ url, method, body });
        if (url.endsWith('/match-thresholds')) {
            return Response.json(DEFAULT_SETTINGS.thresholds);
        }
        if (url.endsWith('/images')) {
            return Response.json([{ id: REF_ID_1, name: 'Scam Banner' }]);
        }
        if (url.endsWith('/groups')) {
            return Response.json([]);
        }
        if (url.endsWith('/rules') && method === 'POST') {
            return Response.json({ id: RULE_ID_2, ...body.rule });
        }
        return Response.json({});
    });

    state.authority = makeAuthority();
    await editRule(async () => {});
    let dialog = env.doc.querySelector('dialog[open]')!;
    const typeSel = dialog.querySelectorAll('select').find(s => s.name === 'ruleType')!;
    typeSel.value = 'choice';
    typeSel.dispatchEvent(new MockEvent('change'));

    const starterSel = dialog.querySelectorAll('select').find(s => s.name === 'choiceStarter')!;
    starterSel.value = 'image_threat_taxonomy';
    const loadBtn = dialog.querySelectorAll('button').find(b => b.textContent === 'Load selected taxonomy starter')!;
    loadBtn.click();
    await flushMicrotasks();

    assert.equal(dialog.querySelectorAll('.primitive-row').length, CHOICE_STARTERS[1]!.definition.categories.length);

    // Assign #fraud-triage as per-category review destination for scam_or_phishing (index 2)
    const chSel = dialog.querySelectorAll('select').find(s => s.name === 'choice-cat-channel-2')!;
    assert.ok(chSel.options.some(o => o.value === CH_TRIAGE));
    chSel.value = CH_TRIAGE;
    chSel.dispatchEvent(new MockEvent('change'));

    dialog.querySelector('form')!.dispatchEvent(new MockEvent('submit', { cancelable: true }));
    await flushMicrotasks();

    assert.equal(env.buttonErrors.length, 0);
    const choicePost = requests.find(r => r.url.endsWith('/rules') && r.method === 'POST')!;
    assert.ok(choicePost);
    assert.equal(choicePost.body.rule.type, 'choice');
    assert.equal(choicePost.body.rule.choice.modality, 'image');
    assert.equal(choicePost.body.rule.choice.categories[2].reviewChannelId, CH_TRIAGE);
    assert.equal(choicePost.body.rule.confidenceGate, undefined, 'Empty confidence gate must be omitted');

    // Verify localize toggle on partial-mode reference rule + model gating on jev-1.13.0
    state.settings = { value: { ...DEFAULT_SETTINGS, model: 'jev-1.13.0' }, revision: 1 };
    await editRule(async () => {});
    dialog = env.doc.querySelector('dialog[open]')!;
    const modeSel13 = dialog.querySelectorAll('select').find(s => s.name === 'ruleMode')!;
    modeSel13.value = 'partial';
    modeSel13.dispatchEvent(new MockEvent('change'));
    const locBox13 = dialog.querySelectorAll('input').find(i => i.name === 'localize')!;
    assert.equal(locBox13.disabled, true, 'jev-1.13.0 must disable localize checkbox');
    assert.match(dialog.textContent, /MODEL GATE/);
    dialog.close();

    // On jev-1.16.0, localize is enabled on partial-mode reference rule and saved cleanly
    state.settings = { value: { ...DEFAULT_SETTINGS, model: 'jev-1.16.0' }, revision: 1 };
    await editRule(async () => {});
    dialog = env.doc.querySelector('dialog[open]')!;
    const nameInput = dialog.querySelectorAll('input').find(i => i.type === 'text')!;
    nameInput.value = 'Partial Collage With Box';
    const modeSel16 = dialog.querySelectorAll('select').find(s => s.name === 'ruleMode')!;
    modeSel16.value = 'partial';
    modeSel16.dispatchEvent(new MockEvent('change'));
    const locBox16 = dialog.querySelectorAll('input').find(i => i.name === 'localize')!;
    assert.equal(locBox16.disabled, false);
    locBox16.checked = true;

    dialog.querySelector('form')!.dispatchEvent(new MockEvent('submit', { cancelable: true }));
    await flushMicrotasks();

    assert.equal(env.buttonErrors.length, 0);
    const locPost = requests.filter(r => r.url.endsWith('/rules') && r.method === 'POST')[1]!;
    assert.equal(locPost.body.rule.mode, 'partial');
    assert.equal(locPost.body.rule.localize, true);
});

// ---------------------------------------------------------------------------
// 4. Visualizations: confidence meters, probability bars, and SVG box overlays
// ---------------------------------------------------------------------------

test('renderConfidenceMeter, renderProbabilityBars, renderBoxOverlay (exact SVG coords), and renderBoxCoordinates render safely with zero innerHTML', t => {
    const env = setupMockEnv(t, () => Response.json({}));
    void env;

    // Confidence meter + LOW CONFIDENCE -> REVIEW badge when below gate
    const lowMeter = renderConfidenceMeter('Rubric confidence', 0.42, { gate: 0.7 })!;
    assert.ok(lowMeter);
    const meterEl = (lowMeter as unknown as MockElement).querySelector('meter')!;
    assert.equal(meterEl.getAttribute('min'), '0');
    assert.equal(meterEl.getAttribute('max'), '1');
    assert.equal(meterEl.getAttribute('value'), '0.42');
    assert.match(lowMeter.textContent!, /42\.0%/);
    assert.match(lowMeter.textContent!, /LOW CONFIDENCE -> REVIEW/);

    // Probability bars sorted descending with width percentages
    const bars = renderProbabilityBars(
        'Category probabilities',
        { benign: 0.12, scam: 0.78, spam: 0.10 },
        { selectedKey: 'scam', labels: { scam: 'Scam (scam)' } },
    )!;
    const rows = (bars as unknown as MockElement).querySelectorAll('.prob-bar-row');
    assert.equal(rows.length, 3);
    assert.match(rows[0]!.textContent, /Scam \(scam\).*78\.0%/);
    assert.equal(rows[0]!.classList.contains('is-selected'), true);
    const fill0 = rows[0]!.querySelector('.prob-bar-fill')!;
    assert.equal(fill0.getAttribute('style'), 'width:78.00%');
    assert.match(rows[1]!.textContent, /benign.*12\.0%/);
    assert.match(rows[2]!.textContent, /spam.*10\.0%/);

    // SVG bounding-box overlay with createElementNS + exact 0..1000 coordinates
    const stage = renderBoxOverlay(
        'data:image/png;base64,AAAA',
        [
            {
                top: 0.1,
                left: 0.2,
                bottom: 0.5,
                right: 0.8,
                confidence: 0.912,
                label: 'QR code',
            },
        ],
        'Test preview',
    ) as unknown as MockElement;
    assert.equal(stage.classList.contains('box-overlay-stage'), true);
    const img = stage.querySelector('img')!;
    assert.equal(img.getAttribute('src'), 'data:image/png;base64,AAAA');

    const svg = stage.querySelector('svg')!;
    assert.ok(svg);
    assert.equal(svg.namespaceURI, 'http://www.w3.org/2000/svg');
    assert.equal(svg.getAttribute('viewBox'), '0 0 1000 1000');
    assert.equal(svg.getAttribute('preserveAspectRatio'), 'none');

    const rect = svg.querySelector('rect')!;
    assert.equal(rect.namespaceURI, 'http://www.w3.org/2000/svg');
    assert.equal(rect.getAttribute('x'), '200');
    assert.equal(rect.getAttribute('y'), '100');
    assert.equal(rect.getAttribute('width'), '600');
    assert.equal(rect.getAttribute('height'), '400');

    const label = svg.querySelector('text')!;
    assert.equal(label.namespaceURI, 'http://www.w3.org/2000/svg');
    assert.equal(label.textContent, 'QR code 91.2%');

    // Numeric coordinates readout
    const coords = renderBoxCoordinates(
        [{ top: 0.1, left: 0.2, bottom: 0.5, right: 0.8, confidence: 0.912, label: 'QR code' }],
        true,
    )!;
    assert.match(coords.textContent!, /top: 0\.100 · left: 0\.200 · bottom: 0\.500 · right: 0\.800/);
    assert.match(coords.textContent!, /CONF 91\.2%/);
    assert.match(coords.textContent!, /transient in-browser only/i);

    // Malformed boxes are discarded safely by extractMatchBoxes
    assert.deepEqual(
        extractMatchBoxes({
            boxes: [
                { top: 0.8, bottom: 0.2, left: 0.1, right: 0.9, confidence: 0.5 },
                { top: 0.1, bottom: 0.4, left: 0.2, right: 0.7, confidence: 0.85 },
            ],
        }),
        [{ top: 0.1, bottom: 0.4, left: 0.2, right: 0.7, confidence: 0.85 }],
    );
});

// ---------------------------------------------------------------------------
// 5. Rule Test & Compare Model end-to-end flows (score, choice, content+box, #162 fix)
// ---------------------------------------------------------------------------

test('rulesPage Test modal renders score low_confidence meters, choice routed channel bars, and content SVG box overlays', async t => {
    const scoreTextRule = baseRule({
        id: RULE_ID_1,
        name: 'Scam Severity Text',
        type: 'score',
        referenceId: null,
        mode: 'exact',
        confidenceGate: 0.75,
        score: SCORE_STARTERS[1]!.definition,
    });
    const choiceImageRule = baseRule({
        id: RULE_ID_2,
        name: 'Visual Threat Taxonomy',
        type: 'choice',
        referenceId: null,
        mode: 'exact',
        choice: {
            ...CHOICE_STARTERS[1]!.definition,
            categories: CHOICE_STARTERS[1]!.definition.categories.map((c, idx) =>
                idx === 2 ? { ...c, reviewChannelId: CH_TRIAGE } : c,
            ),
        },
    });
    const contentBoxRule = baseRule({
        id: RULE_ID_3,
        name: 'QR Scam Localizer',
        type: 'content',
        referenceId: null,
        mode: 'exact',
        localize: true,
        content: { ...CONTENT_PRESETS[0]!.definition, contextSource: 'image_only' },
    });

    const env = setupMockEnv(t, (url, init) => {
        const method = init?.method ?? 'GET';
        if (url.endsWith('/rules')) {
            return Response.json([scoreTextRule, choiceImageRule, contentBoxRule]);
        }
        if (url.endsWith('/images')) {
            return Response.json([]);
        }
        if (url.includes('/calibration')) {
            return Response.json([]);
        }
        if (url.endsWith(`/rules/${RULE_ID_1}/test`) && method === 'POST') {
            return Response.json({
                status: 'low_confidence',
                predicted: false,
                probability: 0.48,
                inputTokens: 90,
                policyOutcome: { action: 'review', reason: 'low_confidence', wouldExecute: false },
                matches: [
                    {
                        ruleId: RULE_ID_1,
                        referenceId: null,
                        provenance: 'score',
                        probability: 0.48,
                        verified: false,
                        model: 'jev-1.16.0',
                        attachmentId: 'text',
                        score: {
                            version: 'jev-score-v1',
                            modality: 'text',
                            score: 2.1,
                            confidence: 0.48,
                            probabilities: { '0': 0.15, '1': 0.25, '2': 0.42, '3': 0.18 },
                            legend: { '0': 'Benign', '1': 'Suspicious', '2': 'Deceptive', '3': 'Phishing' },
                            selectedLevel: scoreTextRule.score!.levels[2]!,
                            eligible: false,
                            status: 'low_confidence',
                            blockedReasons: ['low_confidence'],
                            decision: {
                                ruleRevision: 1,
                                effectiveThreshold: 0.7,
                                confidenceGate: 0.75,
                                action: 'review',
                                priority: 0,
                                automatic: false,
                                secondVerification: false,
                                deleteMessage: false,
                                timeoutSeconds: 600,
                                approvalFingerprint: null,
                            },
                        },
                    },
                ],
            });
        }
        if (url.endsWith(`/rules/${RULE_ID_2}/test`) && method === 'POST') {
            return Response.json({
                predicted: true,
                probability: 0.89,
                ruleThreshold: 0.7,
                actionFloor: 0.7,
                effectiveThreshold: 0.75,
                thresholdApplies: true,
                meetsThreshold: true,
                inputTokens: 130,
                hashComparisons: 0,
                policyOutcome: { action: 'review', reason: 'detected', wouldExecute: false },
                matches: [
                    {
                        ruleId: RULE_ID_2,
                        referenceId: null,
                        provenance: 'choice',
                        probability: 0.89,
                        verified: false,
                        model: 'jev-1.16.0',
                        attachmentId: 'test',
                        choice: {
                            version: 'jev-choice-v1',
                            modality: 'image',
                            choice: 'scam_or_phishing',
                            confidence: 0.88,
                            probabilities: {
                                scam_or_phishing: 0.89,
                                benign: 0.06,
                                impersonation: 0.05,
                            },
                            selectedCategory: choiceImageRule.choice!.categories[2]!,
                            eligible: true,
                            status: 'detected',
                            blockedReasons: [],
                            decision: {
                                ruleRevision: 1,
                                effectiveThreshold: 0.75,
                                confidenceGate: null,
                                action: 'review',
                                reviewChannelId: CH_TRIAGE,
                                priority: 0,
                                automatic: false,
                                secondVerification: false,
                                deleteMessage: false,
                                timeoutSeconds: 3600,
                                approvalFingerprint: null,
                            },
                        },
                    },
                ],
            });
        }
        if (url.endsWith(`/rules/${RULE_ID_3}/test`) && method === 'POST') {
            return Response.json({
                predicted: true,
                probability: 0.94,
                ruleThreshold: 0.7,
                actionFloor: 0.7,
                effectiveThreshold: 0.7,
                thresholdApplies: true,
                meetsThreshold: true,
                inputTokens: 150,
                hashComparisons: 0,
                policyOutcome: { action: 'review', reason: 'detected', wouldExecute: false },
                matches: [
                    {
                        ruleId: RULE_ID_3,
                        referenceId: null,
                        provenance: 'content',
                        probability: 0.94,
                        verified: false,
                        model: 'jev-1.16.0',
                        attachmentId: 'test',
                        boxes: [
                            {
                                top: 0.15,
                                left: 0.25,
                                bottom: 0.65,
                                right: 0.75,
                                confidence: 0.93,
                                label: 'Suspicious QR',
                            },
                        ],
                        content: {
                            status: 'detected',
                            depictedProbability: 0.94,
                            promotionProbability: 0.91,
                            readability: 'readable',
                            readabilityConfidence: 0.92,
                            readabilityProbabilities: { readable: 0.95, partially_readable: 0.05 },
                            context: 'solicitation',
                            contextConfidence: 0.87,
                            contextProbabilities: { solicitation: 0.9, warning: 0.1 },
                            blockedReasons: [],
                            promptVersion: 'image-content-v1',
                            definition: contentBoxRule.content,
                            signals: {},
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

    const testButtons = root.querySelectorAll('button').filter(b => b.textContent === 'Test');
    assert.equal(testButtons.length, 3);

    // 1. Score (text) rule test -> confidence meter + LOW CONFIDENCE -> REVIEW badge + probability bars
    testButtons[0]!.click();
    await flushMicrotasks();
    let dialog = env.doc.querySelector('dialog[open]')!;
    const textarea = dialog.querySelector('textarea')!;
    textarea.value = 'Urgent investment chance DM me now';
    dialog.querySelector('form')!.dispatchEvent(new MockEvent('submit', { cancelable: true }));
    await flushMicrotasks();

    assert.equal(env.buttonErrors.length, 0);
    assert.equal(textarea.value, '', 'Transient submitted text must be cleared');
    assert.match(dialog.textContent, /LOW CONFIDENCE -> REVIEW/);
    assert.match(dialog.textContent, /48\.0%/);
    assert.ok(dialog.querySelector('meter'));
    assert.equal(dialog.querySelectorAll('.prob-bar-row').length, 4);
    dialog.close();

    // 2. Choice (image) rule test -> preview + routed channel #fraud-triage + confidence meter + probability bars
    testButtons[1]!.click();
    await flushMicrotasks();
    dialog = env.doc.querySelector('dialog[open]')!;
    let fileInput = dialog.querySelectorAll('input').find(i => i.type === 'file')!;
    fileInput.files = [new File([new Uint8Array([1, 2, 3])], 'offer.png', { type: 'image/png' })];
    dialog.querySelector('form')!.dispatchEvent(new MockEvent('submit', { cancelable: true }));
    await flushMicrotasks(20);

    assert.equal(env.buttonErrors.length, 0);
    assert.match(dialog.textContent, /#fraud-triage/);
    assert.match(dialog.textContent, /88\.0%/);
    assert.equal(dialog.querySelectorAll('.prob-bar-row').length, 3);
    dialog.close();

    // 3. Content rule with box localization -> SVG overlay + exact coords + confidence meters + single FileReader read
    const readsBefore = env.getFileReadCount();
    testButtons[2]!.click();
    await flushMicrotasks();
    dialog = env.doc.querySelector('dialog[open]')!;
    fileInput = dialog.querySelectorAll('input').find(i => i.type === 'file')!;
    fileInput.files = [new File([new Uint8Array([4, 5, 6])], 'qr.png', { type: 'image/png' })];
    dialog.querySelector('form')!.dispatchEvent(new MockEvent('submit', { cancelable: true }));
    await flushMicrotasks(20);

    assert.equal(env.buttonErrors.length, 0);
    assert.equal(env.getFileReadCount() - readsBefore, 1, 'Upload must only be read once');
    const svg = dialog.querySelector('svg')!;
    assert.ok(svg, 'Expected SVG bounding-box overlay in content rule test');
    assert.equal(svg.namespaceURI, 'http://www.w3.org/2000/svg');
    assert.equal(svg.getAttribute('viewBox'), '0 0 1000 1000');
    const rect = svg.querySelector('rect')!;
    assert.equal(rect.getAttribute('x'), '250');
    assert.equal(rect.getAttribute('y'), '150');
    assert.equal(rect.getAttribute('width'), '500');
    assert.equal(rect.getAttribute('height'), '500');
    assert.equal(svg.querySelector('text')!.textContent, 'Suspicious QR 93.0%');
    assert.match(dialog.textContent, /top: 0\.150 · left: 0\.250 · bottom: 0\.650 · right: 0\.750/);
    assert.match(dialog.textContent, /92\.0%/);
    assert.match(dialog.textContent, /87\.0%/);
    assert.ok(dialog.querySelectorAll('meter').length >= 2);
    dialog.close();
});

test('rulesPage Test modal renders SVG box overlay on partial reference rule and context confidence/probabilities on text rule', async t => {
    const partialRefRule = baseRule({
        id: RULE_ID_1,
        name: 'Partial Logo Collage',
        type: 'individual',
        referenceId: REF_ID_1,
        mode: 'partial',
        localize: true,
    });
    const textRule = baseRule({
        id: RULE_ID_2,
        name: 'Text Context Rule',
        type: 'text',
        referenceId: null,
        mode: 'exact',
        confidenceGate: 0.65,
        text: { ...TEXT_STARTERS[0]!.definition, configured: true },
    });

    const env = setupMockEnv(t, (url, init) => {
        const method = init?.method ?? 'GET';
        if (url.endsWith('/rules')) {
            return Response.json([partialRefRule, textRule]);
        }
        if (url.endsWith('/images')) {
            return Response.json([]);
        }
        if (url.includes('/calibration')) {
            return Response.json([]);
        }
        if (url.endsWith(`/rules/${RULE_ID_1}/test`) && method === 'POST') {
            return Response.json({
                predicted: true,
                probability: 0.91,
                ruleThreshold: 0.7,
                actionFloor: 0.7,
                effectiveThreshold: 0.7,
                thresholdApplies: true,
                meetsThreshold: true,
                inputTokens: 110,
                hashComparisons: 0,
                policyOutcome: { action: 'review', reason: 'detected', wouldExecute: false },
                matches: [
                    {
                        ruleId: RULE_ID_1,
                        referenceId: REF_ID_1,
                        provenance: 'jev',
                        probability: 0.91,
                        verified: false,
                        model: 'jev-1.16.0',
                        attachmentId: 'test',
                        boxes: [
                            {
                                top: 0.2,
                                left: 0.1,
                                bottom: 0.7,
                                right: 0.6,
                                confidence: 0.89,
                                label: 'Matched reference',
                            },
                        ],
                    },
                ],
            });
        }
        if (url.endsWith(`/rules/${RULE_ID_2}/test`) && method === 'POST') {
            return Response.json({
                status: 'insufficient_evidence',
                predicted: false,
                probability: 0.82,
                ruleThreshold: 0.9,
                actionFloor: 0.7,
                effectiveThreshold: 0.9,
                verification: null,
                expected: null,
                inputTokens: 70,
                policyOutcome: { action: 'review', reason: 'low_confidence', wouldExecute: false },
                matches: [
                    {
                        ruleId: RULE_ID_2,
                        referenceId: null,
                        provenance: 'text',
                        probability: 0.82,
                        verified: false,
                        model: 'jev-1.16.0',
                        attachmentId: 'text',
                        text: {
                            context: 'solicitation',
                            contextConfidence: 0.51,
                            contextProbabilities: { solicitation: 0.58, warning: 0.42 },
                            sampleSha256: 'c'.repeat(64),
                            promptVersion: 'message-text-v1',
                            blockedReasons: ['low_confidence'],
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
    const testBtns = root.querySelectorAll('button').filter(b => b.textContent === 'Test');

    // Partial reference rule upload renders SVG box overlay on transient preview
    testBtns[0]!.click();
    await flushMicrotasks();
    let dialog = env.doc.querySelector('dialog[open]')!;
    const fileInput = dialog.querySelectorAll('input').find(i => i.type === 'file')!;
    fileInput.files = [new File([new Uint8Array([9, 8, 7])], 'collage.png', { type: 'image/png' })];
    dialog.querySelector('form')!.dispatchEvent(new MockEvent('submit', { cancelable: true }));
    await flushMicrotasks(20);

    assert.equal(env.buttonErrors.length, 0);
    const svg = dialog.querySelector('svg')!;
    assert.ok(svg, 'Partial reference rule with boxes must render SVG overlay');
    assert.equal(svg.namespaceURI, 'http://www.w3.org/2000/svg');
    const rect = svg.querySelector('rect')!;
    assert.equal(rect.getAttribute('x'), '100');
    assert.equal(rect.getAttribute('y'), '200');
    assert.equal(rect.getAttribute('width'), '500');
    assert.equal(rect.getAttribute('height'), '500');
    assert.equal(svg.querySelector('text')!.textContent, 'Matched reference 89.0%');
    dialog.close();

    // Text rule test renders context confidence meter, LOW CONFIDENCE badge, and context probabilities
    testBtns[1]!.click();
    await flushMicrotasks();
    dialog = env.doc.querySelector('dialog[open]')!;
    const textarea = dialog.querySelector('textarea')!;
    textarea.value = 'Is this promo legit?';
    dialog.querySelector('form')!.dispatchEvent(new MockEvent('submit', { cancelable: true }));
    await flushMicrotasks();

    assert.equal(env.buttonErrors.length, 0);
    assert.match(dialog.textContent, /51\.0%/);
    assert.match(dialog.textContent, /LOW CONFIDENCE -> REVIEW/);
    assert.equal(dialog.querySelectorAll('.prob-bar-row').length, 2);
    dialog.close();
});

test('compareRuleModel catches targetModelSelect.onchange calibration failures via .catch(fail) and hides text-modality score/choice from non-admins', async t => {
    const localizedRule = baseRule({
        id: RULE_ID_4,
        name: 'Localized Partial Ref',
        type: 'individual',
        mode: 'partial',
        localize: true,
    });
    const textScoreRule = baseRule({
        id: RULE_ID_1,
        name: 'Text Rubric',
        type: 'score',
        referenceId: null,
        mode: 'exact',
        score: SCORE_STARTERS[0]!.definition,
    });

    let calCalls = 0;
    const env = setupMockEnv(t, url => {
        if (url.endsWith('/rules')) {
            return Response.json([localizedRule, textScoreRule]);
        }
        if (url.endsWith('/images')) {
            return Response.json([]);
        }
        if (url.includes(`/rules/${RULE_ID_4}/calibrations`)) {
            calCalls++;
            if (calCalls === 2) {
                return Response.json({ error: 'transient_network_failure' }, { status: 503 });
            }
            return Response.json([]);
        }
        return Response.json({});
    });

    // Non-admin moderator must NOT see Edit/Compare/Delete on text-modality score rule
    state.authority = makeAuthority({
        owner: false,
        administrator: false,
        manageGuild: false,
        capabilities: ['rules.view', 'rules.edit', 'rules.delete', 'matching.test'],
    });
    const modRoot = env.mountRoot();
    await rulesPage(asHtml(modRoot), async () => {});
    assert.equal(modRoot.querySelectorAll('button').filter(b => b.textContent === 'Compare model').length, 1);
    assert.equal(modRoot.querySelectorAll('button').filter(b => b.textContent === 'Edit').length, 1);
    assert.equal(modRoot.querySelectorAll('button').filter(b => b.textContent === 'Delete').length, 1);
    modRoot.remove();

    // Admin opens Compare model on localized rule, switches target model to jev-1.13.0 ->
    // sees BOX UNSUPPORTED warning and transient calibration error caught cleanly by .catch(fail)
    state.authority = makeAuthority();
    const root = env.mountRoot();
    await rulesPage(asHtml(root), async () => {});
    const compareBtn = root.querySelectorAll('button').filter(b => b.textContent === 'Compare model')[0]!;
    compareBtn.click();
    await flushMicrotasks();

    const dialog = env.doc.querySelector('dialog[open]')!;
    const targetSel = dialog.querySelectorAll('select').find(s => s.name === 'targetModel')!;
    targetSel.value = 'jev-1.13.0';
    targetSel.dispatchEvent(new MockEvent('change'));
    await flushMicrotasks();

    assert.match(dialog.textContent, /BOX UNSUPPORTED/);
    const modalError = dialog.querySelector('.modal-error');
    assert.ok(modalError, 'refreshTargetCalibrations() failure must be caught and surfaced via fail()');
    assert.match(modalError.textContent, /transient network failure/i);
    dialog.close();
});

test('compareRuleModel renders side-by-side confidence meters and probability bars for score rules', async t => {
    const scoreRule = baseRule({
        id: RULE_ID_1,
        name: 'Text Rubric Compare',
        type: 'score',
        referenceId: null,
        mode: 'exact',
        score: SCORE_STARTERS[1]!.definition,
    });

    const env = setupMockEnv(t, (url, init) => {
        const method = init?.method ?? 'GET';
        if (url.endsWith('/rules')) {
            return Response.json([scoreRule]);
        }
        if (url.includes('/calibrations')) {
            return Response.json([]);
        }
        if (url.endsWith(`/rules/${RULE_ID_1}/compare-model`) && method === 'POST') {
            return Response.json({
                ruleId: RULE_ID_1,
                currentModel: 'jev-1.14.0',
                targetModel: 'jev-1.16.0',
                current: {
                    model: 'jev-1.14.0',
                    probability: 0.62,
                    predicted: false,
                    inputTokens: 80,
                    policyOutcome: { action: 'review', reason: 'low_confidence', wouldExecute: false },
                    matches: [
                        {
                            ruleId: RULE_ID_1,
                            referenceId: null,
                            provenance: 'score',
                            probability: 0.62,
                            verified: false,
                            model: 'jev-1.14.0',
                            attachmentId: 'text',
                            score: {
                                version: 'jev-score-v1',
                                modality: 'text',
                                score: 1.8,
                                confidence: 0.55,
                                probabilities: { '0': 0.1, '1': 0.35, '2': 0.45, '3': 0.1 },
                                legend: { '0': 'Benign', '1': 'Suspicious', '2': 'Deceptive', '3': 'Phishing' },
                                selectedLevel: scoreRule.score!.levels[2]!,
                                eligible: false,
                                status: 'low_confidence',
                                blockedReasons: ['low_confidence'],
                            },
                        },
                    ],
                },
                target: {
                    model: 'jev-1.16.0',
                    probability: 0.91,
                    predicted: true,
                    inputTokens: 90,
                    policyOutcome: { action: 'review', reason: 'detected', wouldExecute: false },
                    matches: [
                        {
                            ruleId: RULE_ID_1,
                            referenceId: null,
                            provenance: 'score',
                            probability: 0.91,
                            verified: false,
                            model: 'jev-1.16.0',
                            attachmentId: 'text',
                            score: {
                                version: 'jev-score-v1',
                                modality: 'text',
                                score: 2.9,
                                confidence: 0.91,
                                probabilities: { '0': 0.02, '1': 0.05, '2': 0.23, '3': 0.7 },
                                legend: { '0': 'Benign', '1': 'Suspicious', '2': 'Deceptive', '3': 'Phishing' },
                                selectedLevel: scoreRule.score!.levels[3]!,
                                eligible: true,
                                status: 'detected',
                                blockedReasons: [],
                            },
                        },
                    ],
                },
                flipped: true,
                probabilityDelta: 0.29,
                totalInputTokens: 170,
                targetFingerprint: 'fp-score-116',
                calibrationRecorded: false,
            });
        }
        return Response.json({});
    });

    state.authority = makeAuthority();
    state.settings = { value: { ...DEFAULT_SETTINGS, model: 'jev-1.14.0' }, revision: 1 };
    const root = env.mountRoot();
    await rulesPage(asHtml(root), async () => {});

    const compareBtn = root.querySelectorAll('button').find(b => b.textContent === 'Compare model')!;
    compareBtn.click();
    await flushMicrotasks();

    const dialog = env.doc.querySelector('dialog[open]')!;
    const textarea = dialog.querySelector('textarea')!;
    textarea.value = 'Send your recovery phrase immediately';
    dialog.querySelector('form')!.dispatchEvent(new MockEvent('submit', { cancelable: true }));
    await flushMicrotasks();

    assert.equal(env.buttonErrors.length, 0);
    assert.equal(textarea.value, '');
    assert.match(dialog.textContent, /DECISION CHANGED/);
    assert.match(dialog.textContent, /55\.0%/);
    assert.match(dialog.textContent, /91\.0%/);
    assert.match(dialog.textContent, /LOW CONFIDENCE -> REVIEW/);
    assert.equal(dialog.querySelectorAll('meter').length, 2);
    assert.ok(dialog.querySelectorAll('.prob-bar-row').length >= 8);
    dialog.close();
});

// ---------------------------------------------------------------------------
// 6. Activity Logs evidence display (#110, #111, #112, #113)
// ---------------------------------------------------------------------------

test('logsPage detail modal displays score, choice (with routed channel), content/text confidence meters, and numeric box coords with zero image bytes', async t => {
    const scoreMatch: Match = {
        ruleId: RULE_ID_1,
        referenceId: null,
        provenance: 'score',
        probability: 0.84,
        verified: false,
        model: 'jev-1.16.0',
        attachmentId: 'text',
        score: {
            version: 'jev-score-v1',
            modality: 'text',
            score: 2.8,
            confidence: 0.84,
            probabilities: { '0': 0.05, '1': 0.08, '2': 0.27, '3': 0.6 },
            legend: { '0': 'Benign', '1': 'Mild', '2': 'Deceptive', '3': 'Phishing' },
            selectedLevel: SCORE_STARTERS[1]!.definition.levels[3]!,
            eligible: true,
            status: 'detected',
            blockedReasons: [],
        },
    };
    const choiceMatch: Match = {
        ruleId: RULE_ID_2,
        referenceId: null,
        provenance: 'choice',
        probability: 0.91,
        verified: false,
        model: 'jev-1.16.0',
        attachmentId: 'att-1',
        choice: {
            version: 'jev-choice-v1',
            modality: 'image',
            choice: 'scam_or_phishing',
            confidence: 0.86,
            probabilities: { scam_or_phishing: 0.91, benign: 0.05, impersonation: 0.04 },
            selectedCategory: {
                ...CHOICE_STARTERS[1]!.definition.categories[2]!,
                reviewChannelId: CH_TRIAGE,
            },
            eligible: true,
            status: 'detected',
            blockedReasons: [],
            decision: {
                ruleRevision: 2,
                effectiveThreshold: 0.75,
                confidenceGate: 0.7,
                action: 'review',
                reviewChannelId: CH_TRIAGE,
                priority: 0,
                automatic: false,
                secondVerification: false,
                deleteMessage: false,
                timeoutSeconds: 3600,
                approvalFingerprint: null,
            },
        },
    };
    const contentBoxMatch: Match = {
        ruleId: RULE_ID_3,
        referenceId: null,
        provenance: 'content',
        probability: 0.92,
        verified: false,
        model: 'jev-1.16.0',
        attachmentId: 'att-2',
        boxes: [
            {
                top: 0.12,
                left: 0.34,
                bottom: 0.56,
                right: 0.78,
                confidence: 0.89,
                label: 'Fake CTA',
            },
        ],
        content: {
            decision: {
                ruleRevision: 1,
                ruleThreshold: 0.7,
                actionFloor: 0.7,
                effectiveThreshold: 0.7,
                action: 'review',
                priority: 0,
                automatic: false,
                secondVerification: false,
                deleteMessage: false,
                timeoutSeconds: 600,
                approvalFingerprint: null,
                globalEnforcement: false,
                highImpactEnabled: false,
                contextEnabled: false,
                uncertain: 'review',
            },
            definition: CONTENT_PRESETS[0]!.definition,
            promptVersion: 'image-content-v1',
            correlationId: 'corr-1',
            contextSource: 'image_only',
            contextSha256: null,
            sampleSha256: 'a'.repeat(64),
            normalizationVersion: 'v1',
            readability: 'readable',
            readabilityConfidence: 0.91,
            readabilityProbabilities: { readable: 0.93, partially_readable: 0.07 },
            context: 'solicitation',
            contextConfidence: 0.79,
            contextProbabilities: { solicitation: 0.85, warning: 0.15 },
            depictedProbability: 0.92,
            promotionProbability: 0.88,
            signals: {},
            eligible: true,
            status: 'detected',
            blockedReasons: [],
        },
    };
    const textConfMatch: Match = {
        ruleId: RULE_ID_4,
        referenceId: null,
        provenance: 'text',
        probability: 0.82,
        verified: false,
        model: 'jev-1.16.0',
        attachmentId: 'text',
        text: {
            modality: 'text',
            promptVersion: 'message-text-v1',
            definition: TEXT_STARTERS[0]!.definition,
            sampleSha256: 'b'.repeat(64),
            correlationId: 'corr-2',
            normalizationVersion: 'utf8-exact-v1',
            decision: {
                ruleRevision: 1,
                ruleThreshold: 0.9,
                actionFloor: 0.7,
                effectiveThreshold: 0.9,
                approvalFingerprint: null,
            },
            eligible: false,
            status: 'insufficient_evidence',
            blockedReasons: ['low_confidence'],
            context: 'solicitation',
            contextConfidence: 0.41,
            contextProbabilities: { solicitation: 0.55, warning: 0.45 },
            promotionProbability: 0.6,
            sufficientProbability: 0.7,
        },
    };

    const env = setupMockEnv(t, url => {
        if (url.includes('/events?')) {
            return Response.json({
                items: [
                    {
                        id: '00000000-0000-4000-8000-000000000301',
                        revision: 1,
                        createdAt: '2026-12-16T08:00:00.000Z',
                        userId: USER_ID,
                        messageId: '999999999999999999',
                        actual: 'review',
                        reason: 'detected',
                        matches: [scoreMatch, choiceMatch, contentBoxMatch, textConfMatch],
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

    const viewBtn = root.querySelectorAll('button').find(b => b.textContent === 'View')!;
    viewBtn.click();
    await flushMicrotasks();

    const dialog = env.doc.querySelector('dialog[open]')!;
    assert.ok(dialog);
    assert.equal(dialog.querySelectorAll('img').length, 0, 'Logs detail modal must NEVER render persisted image bytes');
    assert.equal(dialog.querySelectorAll('.log-match-card').length, 4);

    // Score display
    assert.match(dialog.textContent, /L3: Direct phishing or impersonation/);
    assert.match(dialog.textContent, /84\.0%/);

    // Choice display + routed channel resolution
    assert.match(dialog.textContent, /Scam or phishing \(scam_or_phishing\)/);
    assert.match(dialog.textContent, /#fraud-triage/);
    assert.match(dialog.textContent, /86\.0%/);

    // Content & text confidence meters + low_confidence badge
    assert.match(dialog.textContent, /91\.0%/);
    assert.match(dialog.textContent, /79\.0%/);
    assert.match(dialog.textContent, /41\.0%/);
    assert.match(dialog.textContent, /LOW CONFIDENCE -> REVIEW/);
    assert.ok(dialog.querySelectorAll('meter').length >= 5);

    // Sanitized numeric box coordinates
    assert.match(dialog.textContent, /Fake CTA/);
    assert.match(dialog.textContent, /top: 0\.120 · left: 0\.340 · bottom: 0\.560 · right: 0\.780/);
    assert.match(dialog.textContent, /CONF 89\.0%/);
    assert.match(dialog.textContent, /zero raw image bytes are persisted/i);

    // Direct helper check on partial reference match with boxes
    const partialCard = renderLogMatchEvidence(
        {
            provenance: 'jev',
            probability: 0.88,
            referenceId: REF_ID_1,
            boxes: [{ top: 0.05, left: 0.1, bottom: 0.45, right: 0.5, confidence: 0.87 }],
        },
        'partial_match',
    );
    assert.match(partialCard.textContent!, /top: 0\.050 · left: 0\.100 · bottom: 0\.450 · right: 0\.500/);
    assert.match(partialCard.textContent!, /CONF 87\.0%/);
    dialog.close();
});
