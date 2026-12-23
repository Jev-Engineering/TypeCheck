import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { fail } from '../activity/src/api.js';
import { setButtonErrorHandler } from '../activity/src/dom.js';
import { calibrationTrialStatus, editRule, rulesPage } from '../activity/src/pages/rules.js';
import { resetAppState, state } from '../activity/src/state.js';
import { CONTENT_PRESETS } from '../shared/content.js';
import { CAPABILITIES, DEFAULT_SETTINGS } from '../shared/domain.js';
import { SCORE_STARTERS } from '../shared/primitives.js';
import { TEXT_STARTERS } from '../shared/text-starters.js';

const G = '100000000000000001';
const USER = '200000000000000002';
const RULE = '00000000-0000-4000-8000-000000000020';
const FP = 'a'.repeat(64);

class MockText {
    parentNode: MockElement | null = null;
    constructor(public textContent: string) {}
    get isConnected(): boolean {
        return this.parentNode?.isConnected ?? false;
    }
    remove(): void {
        this.parentNode?.detach(this);
    }
}

class MockEvent {
    defaultPrevented = false;
    constructor(public type: string) {}
    preventDefault(): void {
        this.defaultPrevented = true;
    }
}

/** The small part of the DOM the rules page uses. */
class MockElement {
    [property: string]: any;
    childNodes: (MockElement | MockText)[] = [];
    parentNode: MockElement | null = null;
    attributes = new Map<string, string>();
    dataset: Record<string, string> = {};
    style: Record<string, string> = {};
    listeners = new Map<string, ((event: MockEvent) => void)[]>();
    className = '';
    id = '';
    type = '';
    hidden = false;
    disabled = false;
    checked = false;
    selected = false;
    open = false;
    files: File[] | null = null;
    private raw = '';
    readonly classList = {
        add: (name: string) => this.classList.toggle(name, true),
        remove: (name: string) => this.classList.toggle(name, false),
        contains: (name: string) => this.className.split(/\s+/).includes(name),
        toggle: (name: string, force?: boolean) => {
            const next = force ?? !this.classList.contains(name);
            const names = this.className.split(/\s+/).filter(n => n && n !== name);
            this.className = (next ? [...names, name] : names).join(' ');
            return next;
        },
    };

    readonly tagName: string;
    constructor(tag: string, private readonly doc: MockDocument) {
        this.tagName = tag.toUpperCase();
    }
    get children(): MockElement[] {
        return this.childNodes.filter((n): n is MockElement => n instanceof MockElement);
    }
    get isConnected(): boolean {
        return this === this.doc.body || (this.parentNode?.isConnected ?? false);
    }
    get textContent(): string {
        return this.childNodes.map(c => c.textContent).join('');
    }
    set textContent(value: string) {
        this.replaceChildren(value);
    }
    get options(): MockElement[] {
        return this.querySelectorAll('option');
    }
    get selectedOptions(): MockElement[] {
        return this.options.filter(o => o.selected);
    }
    get value(): string {
        if (this.tagName !== 'SELECT') return this.raw;
        const options = this.options;
        return (options.find(o => o.selected) ?? options[0])?.value ?? '';
    }
    set value(value: string) {
        this.raw = String(value);
        for (const option of this.tagName === 'SELECT' ? this.options : []) option.selected = option.value === this.raw;
    }
    setAttribute(name: string, value: string): void {
        if (name === 'class') this.className = value;
        else if (name === 'id' || name === 'type' || name === 'value') this[name] = value;
        this.attributes.set(name, String(value));
    }
    getAttribute(name: string): string | null {
        return this.attributes.get(name) ?? null;
    }
    hasAttribute(name: string): boolean {
        return this.attributes.has(name);
    }
    removeAttribute(name: string): void {
        this.attributes.delete(name);
    }
    detach(node: MockElement | MockText): void {
        this.childNodes = this.childNodes.filter(n => n !== node);
        node.parentNode = null;
    }
    private adopt(nodes: (MockElement | MockText | string)[]): (MockElement | MockText)[] {
        return nodes.map(raw => {
            const node = typeof raw === 'string' ? new MockText(raw) : raw;
            node.parentNode?.detach(node);
            node.parentNode = this;
            return node;
        });
    }
    append(...nodes: (MockElement | MockText | string)[]): void {
        this.childNodes.push(...this.adopt(nodes));
    }
    prepend(...nodes: (MockElement | MockText | string)[]): void {
        this.childNodes.unshift(...this.adopt(nodes));
    }
    replaceChildren(...nodes: (MockElement | MockText | string)[]): void {
        for (const child of [...this.childNodes]) this.detach(child);
        this.append(...nodes);
    }
    remove(): void {
        this.parentNode?.detach(this);
    }
    contains(node: MockElement | null): boolean {
        for (let cur = node; cur; cur = cur.parentNode) if (cur === this) return true;
        return false;
    }
    focus(): void {
        this.doc.activeElement = this;
    }
    addEventListener(type: string, listener: (event: MockEvent) => void): void {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
    }
    removeEventListener(type: string, listener: (event: MockEvent) => void): void {
        this.listeners.set(type, (this.listeners.get(type) ?? []).filter(l => l !== listener));
    }
    dispatchEvent(event: MockEvent): boolean {
        this[`on${event.type}`]?.(event);
        for (const listener of this.listeners.get(event.type) ?? []) listener(event);
        return !event.defaultPrevented;
    }
    click(): void {
        if (!this.disabled) this.dispatchEvent(new MockEvent('click'));
    }
    showModal(): void {
        this.open = true;
    }
    close(): void {
        if (!this.open) return;
        this.open = false;
        this.dispatchEvent(new MockEvent('close'));
    }
    matches(selector: string): boolean {
        if (selector === 'dialog[open]') return this.tagName === 'DIALOG' && this.open;
        if (selector.startsWith('#')) return this.id === selector.slice(1);
        if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
        return this.tagName === selector.toUpperCase();
    }
    querySelectorAll(selector: string): MockElement[] {
        return this.children.flatMap(c => [...(c.matches(selector) ? [c] : []), ...c.querySelectorAll(selector)]);
    }
    querySelector(selector: string): MockElement | null {
        return this.querySelectorAll(selector)[0] ?? null;
    }
}

class MockDocument {
    activeElement: MockElement | null = null;
    readonly body: MockElement = new MockElement('body', this);
    createElement = (tag: string) => new MockElement(tag, this);
    createElementNS = (_: string, tag: string) => new MockElement(tag, this);
    createTextNode = (value: string) => new MockText(value);
    querySelector = (selector: string) => this.body.querySelector(selector);
    querySelectorAll = (selector: string) => this.body.querySelectorAll(selector);
}

interface Call {
    path: string;
    method: string;
    body: any;
}

type Handler = (call: Call) => unknown;

async function settle(): Promise<void> {
    for (let i = 0; i < 3; i++) await new Promise(resolve => setTimeout(resolve, 2));
}

async function openRules(t: TestContext, rules: unknown[], handler: Handler = () => ({})) {
    const doc = new MockDocument(), calls: Call[] = [];
    const replaced: Record<string, unknown> = {
        document: doc,
        Node: MockElement,
        Event: MockEvent,
        MutationObserver: class {
            observe(): void {}
            disconnect(): void {}
        },
        fetch: async (input: unknown, init?: RequestInit) => {
            const url = new URL(String(input), 'https://typecheck.test');
            const call = { path: url.pathname.replace(/^.*\/api\/g\/\d+\//, '') + url.search, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined };
            calls.push(call);
            if (call.path === 'rules') return Response.json(rules);
            if (call.path === 'images' || call.path === 'groups') return Response.json([]);
            const result = await handler(call);
            return result instanceof Response ? result : Response.json(result);
        },
    };
    const original = Object.keys(replaced).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
    for (const [key, value] of Object.entries(replaced)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
    t.after(() => {
        resetAppState();
        setButtonErrorHandler(fail);
        for (const [key, descriptor] of original) {
            if (descriptor) Object.defineProperty(globalThis, key, descriptor);
            else delete (globalThis as Record<string, unknown>)[key];
        }
    });
    resetAppState();
    setButtonErrorHandler(fail);
    state.guild = G;
    state.session = 'test-session';
    state.authority = { guildId: G, userId: USER, owner: false, administrator: true, manageGuild: true, roles: [], capabilities: [...CAPABILITIES] };
    state.settings = { value: { ...DEFAULT_SETTINGS, model: 'jev-1.14.0', textModerationEnabled: true, scoreRulesEnabled: true, choiceRulesEnabled: true }, revision: 1 };
    const root = doc.createElement('main'), status = doc.createElement('div');
    doc.body.append(root, status);
    state.status = status as unknown as HTMLDivElement;
    await rulesPage(root as unknown as HTMLElement, async () => {});
    return {
        root,
        calls,
        doc,
        async press(label: string, within: MockElement = root) {
            const target = within.querySelectorAll('button').find(b => b.textContent === label);
            assert.ok(target, `button ${label}`);
            target.click();
            await settle();
        },
        dialog(): MockElement {
            const open = doc.querySelector('dialog[open]');
            assert.ok(open, 'an open dialog');
            return open;
        },
    };
}

function savedRule(overrides: Record<string, unknown> = {}) {
    return {
        id: RULE, guildId: G, revision: 2, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-10T00:00:00.000Z', name: 'Scam text', type: 'text',
        text: TEXT_STARTERS[0]!.definition, referenceId: null, groupId: null, mode: 'exact', threshold: 0.9, action: 'review', timeoutSeconds: 600, deleteMessage: false,
        priority: 0, enabled: true, automatic: false, secondVerification: false, reason: 'Policy', approval: null, approvalCurrent: false, configurationIssue: null, ...overrides,
    };
}

function sample(id: number, createdAt: string, eligibility?: Record<string, unknown>, fingerprint = FP) {
    return {
        id: `00000000-0000-4000-8000-00000000010${id}`, guildId: G, revision: 1, createdAt, updatedAt: createdAt, ruleId: RULE, fingerprint, model: 'jev-1.14.0', expected: true,
        predicted: true, probability: 0.95, provenance: 'jev', sampleSha256: String(id).repeat(64), actor: USER, ...(eligibility ? { eligibility } : {}),
    };
}

const verdict = (current: boolean, counted: boolean, reason: string | null, model = 'jev-1.14.0') => ({ current, counted, reason, model, activeModel: model === 'jev-1.14.0' });

function rowOf(dialog: MockElement, id: number): string {
    const row = dialog.querySelectorAll('tr').find(r => r.textContent.includes(String(id).repeat(12)));
    assert.ok(row, `row for sample ${id}`);
    return row.textContent;
}

test('#146 UI: history labels come from the server verdict, not from dates or the newest row', async t => {
    const trials = [
        // Newest, but the server says it belongs to another configuration.
        sample(1, '2026-12-20T00:00:00.000Z', verdict(false, false, 'different_configuration'), 'b'.repeat(64)),
        // Older than the rule's last edit (an approval also edits the rule), yet still counted.
        sample(2, '2026-12-02T00:00:00.000Z', verdict(true, true, null)),
        sample(3, '2026-12-03T00:00:00.000Z', verdict(true, false, 'exact_hash_match')),
    ];
    const page = await openRules(t, [savedRule()], ({ path }) => (path === `rules/${RULE}/calibration` ? trials : {}));
    await page.press('Test');
    const dialog = page.dialog();
    assert.match(rowOf(dialog, 1), /STALE/);
    assert.match(rowOf(dialog, 2), /CURRENT/);
    assert.match(rowOf(dialog, 3), /NOT COUNTED.*exact hash match/i);
    assert.doesNotMatch(rowOf(dialog, 3), /CURRENT/);
});

test('#146 UI: without a server verdict a sample is current only for a fingerprint the server returned', () => {
    const newest = sample(1, '2026-12-20T00:00:00.000Z');
    assert.equal(calibrationTrialStatus(newest as any, { currentModel: 'jev-1.14.0' }), 'stale');
    assert.equal(calibrationTrialStatus(newest as any, { currentFingerprint: FP, currentModel: 'jev-1.14.0' }), 'current');
    assert.equal(calibrationTrialStatus(newest as any, { currentFingerprint: FP, currentModel: 'jev-1.16.0' }), 'stale');
    // The verdict wins over a fingerprint the page still holds from an earlier response.
    const stale = sample(1, '2026-12-20T00:00:00.000Z', verdict(false, false, 'different_configuration'));
    assert.equal(calibrationTrialStatus(stale as any, { currentFingerprint: FP, currentModel: 'jev-1.14.0' }), 'stale');
});

test('#146 UI: samples for a candidate model are never shown as plain CURRENT', async t => {
    const page = await openRules(t, [savedRule()], ({ path }) =>
        path.startsWith(`rules/${RULE}/calibrations?`) ? [sample(1, '2026-12-20T00:00:00.000Z', verdict(true, true, null, 'jev-1.16.0'))] : {});
    await page.press('Compare model');
    assert.match(rowOf(page.dialog(), 1), /CURRENT FOR jev-1\.16\.0/);
});

function eligibility(overrides: Record<string, unknown> = {}) {
    return {
        ruleId: RULE, ruleRevision: 2, fingerprint: FP, model: 'jev-1.14.0', activeModel: true, approvalCurrent: false, configurationIssue: null, blocker: null, eligible: true, permitted: true,
        approvable: true, readiness: { positives: 5, negatives: 20, requiredPositives: 5, requiredNegatives: 20, conflictingSamples: 0, falsePositives: 0, ready: true }, trials: [], ...overrides,
    };
}

test('#146 UI: approval shows the server eligibility and binds to the reviewed fingerprint', async t => {
    const page = await openRules(t, [savedRule()], ({ path }) => (path.includes('calibration?view=eligibility') ? eligibility() : {}));
    await page.press('Approve');
    const dialog = page.dialog();
    assert.match(dialog.textContent, /5\/5 positive, 20\/20 negative/);
    dialog.querySelector('textarea')!.value = 'Reviewed representative examples and risk.';
    dialog.querySelectorAll('input').find(i => i.type === 'checkbox')!.checked = true;
    await page.press('Approve current configuration', dialog);
    const approvals = page.calls.filter(c => c.method === 'POST');
    assert.deepEqual(approvals, [{ path: `rules/${RULE}/approve`, method: 'POST', body: { note: 'Reviewed representative examples and risk.', fingerprint: FP } }]);
});

test('#146 UI: approval is unavailable when the server reports a blocker, no permission or nothing at all', async t => {
    const cases: [string, unknown, RegExp][] = [
        ['blocked', eligibility({ blocker: 'more_labeled_examples_required', eligible: false, approvable: false }), /more labeled examples required/i],
        ['not permitted', eligibility({ permitted: false, approvable: false }), /not permitted/i],
        ['older response', [sample(1, '2026-12-20T00:00:00.000Z')], /did not report/i],
    ];
    for (const [name, response, shown] of cases) {
        await t.test(name, async t => {
            const page = await openRules(t, [savedRule()], ({ path }) => (path.includes('calibration?view=eligibility') ? response : {}));
            await page.press('Approve');
            const dialog = page.dialog();
            assert.match(dialog.textContent, shown);
            const approve = dialog.querySelectorAll('button').find(b => b.textContent === 'Approve current configuration')!;
            assert.equal(approve.disabled, true);
            // Submitting the form another way must not send the approval either.
            dialog.querySelectorAll('input').find(i => i.type === 'checkbox')!.checked = true;
            dialog.querySelector('form')!.dispatchEvent(new MockEvent('submit'));
            approve.dispatchEvent(new MockEvent('click'));
            await settle();
            assert.equal(page.calls.filter(c => c.method === 'POST').length, 0);
        });
    }
});

test('#128 UI: a 503 evaluation deadline tells the moderator to retry with fewer samples; other errors are unchanged', async t => {
    const cases: [string, number, string, boolean][] = [
        ['deadline', 503, 'evaluation_deadline_exceeded', true],
        ['other 503', 503, 'evaluation_failed', false],
        ['rate limit', 429, 'request_rate_limit', false],
    ];
    for (const [name, status, error, guided] of cases) {
        for (const label of ['Test', 'Compare model']) {
            await t.test(`${name}: ${label}`, async t => {
                const page = await openRules(t, [savedRule()], ({ path, method }) =>
                    method === 'POST' ? Response.json({ error }, { status }) : path.includes('calibration') ? [] : {});
                await page.press(label);
                const dialog = page.dialog();
                dialog.querySelectorAll('textarea')[0]!.value = 'Sample message';
                dialog.querySelector('form')!.dispatchEvent(new MockEvent('submit'));
                await settle();
                assert.equal(page.calls.filter(c => c.method === 'POST').length, 1, 'the page never retries a paid call by itself');
                assert.equal(/Retry with fewer samples/.test(dialog.textContent), guided, dialog.textContent.slice(0, 300));
                assert.match(dialog.textContent, new RegExp(error.replaceAll('_', '[_ ]'), 'i'));
            });
        }
    }
});

const BROKEN: [string, Record<string, unknown>][] = [
    ['text null', { type: 'text', text: null, configurationIssue: 'object_required' }],
    ['score levels null', { type: 'score', score: { ...SCORE_STARTERS[0]!.definition, levels: null }, configurationIssue: 'invalid_score_levels' }],
    ['choice missing', { type: 'choice', choice: undefined, configurationIssue: 'object_required' }],
    ['content signals null', { type: 'content', content: { ...CONTENT_PRESETS[0]!.definition, supporting: null }, configurationIssue: 'content_supporting_limit' }],
    ['switches stored as text', { enabled: 'false', automatic: 'false', deleteMessage: 'false', secondVerification: 'false', configurationIssue: 'invalid_boolean' }],
    ['exemplar null', { type: 'content', content: CONTENT_PRESETS[0]!.definition, exemplars: [null], configurationIssue: 'object_required' }],
];

test('#129 UI: one unusable rule keeps the list working, is marked, and only offers repair or removal', async t => {
    const healthy = savedRule({ id: '00000000-0000-4000-8000-000000000021', name: 'Healthy rule', approvalCurrent: true });
    for (const [name, overrides] of BROKEN) {
        await t.test(name, async t => {
            const page = await openRules(t, [savedRule({ name: 'Broken rule', approvalCurrent: true, ...overrides }), healthy]);
            const rows = page.root.querySelectorAll('tr');
            const broken = rows.find(r => r.textContent.includes('Broken rule'))!, good = rows.find(r => r.textContent.includes('Healthy rule'))!;
            assert.match(broken.textContent, /INVALID.*not evaluated or enforced/);
            assert.doesNotMatch(broken.textContent, /CURRENT/);
            assert.match(good.textContent, /CURRENT/);
            const labels = (row: MockElement) => row.querySelectorAll('button').map(b => b.textContent);
            assert.ok(['Test', 'Compare model', 'Approve'].every(l => !labels(broken).includes(l) && labels(good).includes(l)));
            assert.ok(labels(broken).includes('Edit') && labels(broken).includes('Delete'));
        });
    }
    const page = await openRules(t, [savedRule({ configurationIssue: 'text_policy_configuration_required' })]);
    assert.match(page.root.textContent, /CONFIGURATION REQUIRED/);
});

test('#129 UI: the editor opens for an unusable saved rule and warns that starter values are shown', async t => {
    for (const [name, overrides] of BROKEN) {
        await t.test(name, async t => {
            const page = await openRules(t, [savedRule(overrides)]);
            await editRule(async () => {}, savedRule(overrides) as any);
            await settle();
            assert.match(page.dialog().textContent, /cannot be read, so starter values are shown/);
        });
    }
    // "false" is truthy; none of these switches may open turned on, except the extra check.
    const switches = savedRule({ enabled: 'false', automatic: 'false', deleteMessage: 'false', secondVerification: 'false' });
    const broken = await openRules(t, [switches]);
    await editRule(async () => {}, switches as any);
    await settle();
    const checked = (label: string) => broken.dialog().querySelectorAll('label').find(l => l.textContent.includes(label))!.querySelector('input')!.checked;
    assert.deepEqual(['Rule enabled', 'Allow automatic enforcement', 'Also delete the message', 'Require a second Jev check'].map(checked), [false, false, false, true]);

    const page = await openRules(t, [savedRule()]);
    await editRule(async () => {}, savedRule() as any);
    await settle();
    assert.doesNotMatch(page.dialog().textContent, /cannot be read/);
});
