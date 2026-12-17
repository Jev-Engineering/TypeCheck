import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { fail } from '../activity/src/api.js';
import { button, h, setButtonErrorHandler } from '../activity/src/dom.js';
import { confirmAction, modal } from '../activity/src/modal.js';
import { eventTable, overviewPage } from '../activity/src/pages/overview.js';
import { resetAppState, state } from '../activity/src/state.js';
import { DEFAULT_SETTINGS, type ModerationEvent } from '../shared/domain.js';

interface RGB {
    r: number;
    g: number;
    b: number;
    a: number;
}

class MockNode {
    parentNode: MockElement | null = null;
    readonly childNodes: MockNode[] = [];

    get isConnected(): boolean {
        let cur: MockNode | null = this;
        while (cur) {
            if (cur === currentDocument?.body) {
                return true;
            }
            cur = cur.parentNode;
        }
        return false;
    }

    remove(): void {
        if (!this.parentNode) {
            return;
        }
        const idx = this.parentNode.childNodes.indexOf(this);
        if (idx >= 0) {
            this.parentNode.childNodes.splice(idx, 1);
        }
        this.parentNode = null;
    }

    get textContent(): string {
        return '';
    }
}

class MockText extends MockNode {
    data: string;
    constructor(data: string) {
        super();
        this.data = data;
    }
    override get textContent(): string {
        return this.data;
    }
}

class MockEvent {
    type: string;
    key: string;
    defaultPrevented = false;
    isComposing = false;
    constructor(type: string, init: { key?: string; isComposing?: boolean } = {}) {
        this.type = type;
        this.key = init.key ?? '';
        this.isComposing = init.isComposing ?? false;
    }
    preventDefault(): void {
        this.defaultPrevented = true;
    }
}

class MockElement extends MockNode {
    readonly tagName: string;
    className = '';
    value = '';
    checked = false;
    disabled = false;
    multiple = false;
    selected = false;
    type = '';
    placeholder = '';
    name = '';
    min = '';
    max = '';
    step = '';
    accept = '';
    autocomplete = '';
    required = false;
    hidden = false;
    open = false;
    dataset: Record<string, string> = {};
    private readonly attrs = new Map<string, string>();
    private readonly listeners = new Map<string, ((event: MockEvent) => void)[]>();
    focusCount = 0;

    constructor(tag: string) {
        super();
        this.tagName = tag.toUpperCase();
    }

    get id(): string {
        return this.attrs.get('id') ?? '';
    }

    set id(val: string) {
        this.attrs.set('id', val);
    }

    override get textContent(): string {
        return this.childNodes.map(c => c.textContent).join('');
    }

    set textContent(val: string) {
        this.replaceChildren(new MockText(val));
    }

    setAttribute(name: string, value: string): void {
        if (name === 'class') {
            this.className = value;
            return;
        }
        this.attrs.set(name, value);
    }

    getAttribute(name: string): string | null {
        if (name === 'class') {
            return this.className || null;
        }
        return this.attrs.get(name) ?? null;
    }

    removeAttribute(name: string): void {
        this.attrs.delete(name);
    }

    hasAttribute(name: string): boolean {
        return this.attrs.has(name);
    }

    append(...nodes: (MockNode | string)[]): void {
        for (const item of nodes) {
            const node = typeof item === 'string' ? new MockText(item) : item;
            node.remove();
            node.parentNode = this;
            this.childNodes.push(node);
        }
    }

    prepend(...nodes: (MockNode | string)[]): void {
        const list = nodes.map(item => (typeof item === 'string' ? new MockText(item) : item));
        for (const node of list) {
            node.remove();
            node.parentNode = this;
        }
        this.childNodes.unshift(...list);
    }

    replaceChildren(...nodes: (MockNode | string)[]): void {
        for (const child of [...this.childNodes]) {
            child.parentNode = null;
        }
        this.childNodes.length = 0;
        this.append(...nodes);
    }

    addEventListener(type: string, listener: (event: MockEvent) => void): void {
        const list = this.listeners.get(type) ?? [];
        list.push(listener);
        this.listeners.set(type, list);
    }

    dispatchEvent(event: MockEvent): boolean {
        const list = this.listeners.get(event.type) ?? [];
        for (const listener of [...list]) {
            listener(event);
        }
        return !event.defaultPrevented;
    }

    click(): void {
        this.dispatchEvent(new MockEvent('click'));
    }

    focus(): void {
        this.focusCount++;
        if (currentDocument) {
            currentDocument.activeElement = this;
        }
    }

    showModal(): void {
        this.open = true;
    }

    close(): void {
        if (!this.open) {
            return;
        }
        this.open = false;
        this.dispatchEvent(new MockEvent('close'));
    }

    matches(selector: string): boolean {
        if (selector.startsWith('#')) {
            return this.id === selector.slice(1);
        }
        if (selector.startsWith('.')) {
            const cls = selector.slice(1);
            return this.className.split(/\s+/).includes(cls);
        }
        if (selector === 'dialog[open]') {
            return this.tagName === 'DIALOG' && this.open;
        }
        return this.tagName === selector.toUpperCase();
    }

    querySelectorAll(selector: string): MockElement[] {
        const out: MockElement[] = [];
        const walk = (node: MockElement) => {
            for (const child of node.childNodes) {
                if (child instanceof MockElement) {
                    if (child.matches(selector)) {
                        out.push(child);
                    }
                    walk(child);
                }
            }
        };
        walk(this);
        return out;
    }

    querySelector(selector: string): MockElement | null {
        return this.querySelectorAll(selector)[0] ?? null;
    }
}

interface MockDocument {
    body: MockElement;
    activeElement: MockElement | null;
    createElement(tag: string): MockElement;
    createTextNode(text: string): MockText;
    querySelector(selector: string): MockElement | null;
    querySelectorAll(selector: string): MockElement[];
    getElementById(id: string): MockElement | null;
}

let currentDocument: MockDocument | null = null;

function installMockDom(t: { after: (fn: () => void) => void }): MockDocument {
    const prevDocument = globalThis.document;
    const prevNode = globalThis.Node;
    const body = new MockElement('body');
    const doc: MockDocument = {
        body,
        activeElement: null,
        createElement: tag => new MockElement(tag),
        createTextNode: text => new MockText(text),
        querySelector: selector => body.querySelector(selector),
        querySelectorAll: selector => body.querySelectorAll(selector),
        getElementById: id => body.querySelector(`#${id}`),
    };
    currentDocument = doc;
    (globalThis as unknown as { document: MockDocument }).document = doc;
    (globalThis as unknown as { Node: typeof MockNode }).Node = MockNode;
    t.after(() => {
        currentDocument = null;
        (globalThis as unknown as { document: typeof prevDocument }).document = prevDocument;
        (globalThis as unknown as { Node: typeof prevNode }).Node = prevNode;
    });
    return doc;
}

function parseColor(raw: string): RGB {
    const value = raw.trim();
    const hex = /^#([0-9a-f]{6})$/i.exec(value);
    if (hex) {
        const hVal = hex[1]!;
        return {
            r: parseInt(hVal.slice(0, 2), 16),
            g: parseInt(hVal.slice(2, 4), 16),
            b: parseInt(hVal.slice(4, 6), 16),
            a: 1,
        };
    }
    const rgba = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)$/i.exec(value);
    if (rgba) {
        return {
            r: Number(rgba[1]),
            g: Number(rgba[2]),
            b: Number(rgba[3]),
            a: rgba[4] !== undefined ? Number(rgba[4]) : 1,
        };
    }
    throw new Error(`Unsupported color syntax in CSS audit: ${raw}`);
}

function compositeOver(fg: RGB, bg: RGB): RGB {
    const a = fg.a;
    return {
        r: fg.r * a + bg.r * (1 - a),
        g: fg.g * a + bg.g * (1 - a),
        b: fg.b * a + bg.b * (1 - a),
        a: 1,
    };
}

function relativeLuminance(rgb: RGB): number {
    const channel = (c: number) => {
        const s = c / 255;
        return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel(rgb.r) + 0.7152 * channel(rgb.g) + 0.0722 * channel(rgb.b);
}

function contrastRatio(fgRaw: string, bgRaw: string): number {
    const bg = parseColor(bgRaw);
    const fg = compositeOver(parseColor(fgRaw), bg);
    const l1 = relativeLuminance(fg);
    const l2 = relativeLuminance(bg);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function extractCustomProps(block: string): Map<string, string> {
    const props = new Map<string, string>();
    for (const match of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;}\n]+)/gi)) {
        props.set(match[1]!, match[2]!.trim());
    }
    return props;
}

function resolveToken(name: string, tokens: Map<string, string>, depth = 0): string {
    assert.ok(depth < 10, `Circular CSS token reference for ${name}`);
    const value = tokens.get(name);
    assert.ok(value !== undefined, `Missing CSS token ${name}`);
    const varMatch = /^var\(\s*(--[a-z0-9-]+)\s*\)$/i.exec(value);
    if (varMatch) {
        return resolveToken(varMatch[1]!, tokens, depth + 1);
    }
    return value;
}

function parseThemeTokens(css: string): { light: Map<string, string>; dark: Map<string, string> } {
    const lightMatch = /:root\s*\{([^}]*)\}/.exec(css);
    assert.ok(lightMatch, 'Expected light :root token block');
    const light = extractCustomProps(lightMatch[1]!);

    const darkMatch = /:root\[data-theme="dark"\]\s*\{([^}]*)\}/.exec(css);
    assert.ok(darkMatch, 'Expected dark :root[data-theme="dark"] token block');
    const dark = new Map(light);
    for (const [k, v] of extractCustomProps(darkMatch[1]!)) {
        dark.set(k, v);
    }
    return { light, dark };
}

test('activity/style.css and legal.css meet WCAG AA >= 4.5:1 contrast across light and dark themes', async () => {
    const styleCss = await readFile(resolve(process.cwd(), 'activity/style.css'), 'utf8');
    const legalCss = await readFile(resolve(process.cwd(), 'activity/legal/legal.css'), 'utf8');

    const styleThemes = parseThemeTokens(styleCss);
    const stylePairs: [string, string][] = [
        ['--bad-text', '--surface'],
        ['--bad-text', '--field'],
        ['--bad-text', '--bg'],
        ['--bad-text', '--panel-shade'],
        ['--ok-text', '--surface'],
        ['--ok-text', '--field'],
        ['--ok-text', '--bg'],
        ['--ok-text', '--panel-shade'],
        ['--text', '--bg'],
        ['--text', '--surface'],
        ['--text', '--field'],
        ['--text-soft', '--bg'],
        ['--text-soft', '--surface'],
        ['--muted', '--bg'],
        ['--muted', '--surface'],
        ['--muted', '--field'],
        ['--muted', '--panel-shade'],
        ['--chrome-text', '--chrome'],
        ['--chrome-muted', '--chrome'],
        ['--bar-text', '--bar'],
        ['--primary-text', '--primary'],
        ['--primary-hover-text', '--primary-hover'],
        ['--nav-active-text', '--nav-active'],
        ['--inverse-text', '--inverse'],
        ['--ink', '--ok'],
        ['--ink', '--warn'],
        ['--paper', '--bad'],
        ['--ink', '--pink'],
        ['--ink-soft', '--pink'],
    ];

    for (const [themeName, tokens] of [
        ['light', styleThemes.light],
        ['dark', styleThemes.dark],
    ] as const) {
        for (const [fgToken, bgToken] of stylePairs) {
            const fg = resolveToken(fgToken, tokens);
            const bg = resolveToken(bgToken, tokens);
            const ratio = contrastRatio(fg, bg);
            assert.ok(
                ratio >= 4.5,
                `activity/style.css (${themeName}) ${fgToken} (${fg}) on ${bgToken} (${bg}) contrast ${ratio.toFixed(2)}:1 < 4.5:1`,
            );
        }
    }

    const legalThemes = parseThemeTokens(legalCss);
    const legalPairs: [string, string][] = [
        ['--eyebrow', '--bg'],
        ['--link', '--bg'],
        ['--text', '--bg'],
        ['--muted', '--bg'],
        ['--text', '--code-bg'],
    ];
    for (const [themeName, tokens] of [
        ['light', legalThemes.light],
        ['dark', legalThemes.dark],
    ] as const) {
        for (const [fgToken, bgToken] of legalPairs) {
            const fg = resolveToken(fgToken, tokens);
            const bg = resolveToken(bgToken, tokens);
            const ratio = contrastRatio(fg, bg);
            assert.ok(
                ratio >= 4.5,
                `activity/legal/legal.css (${themeName}) ${fgToken} (${fg}) on ${bgToken} (${bg}) contrast ${ratio.toFixed(2)}:1 < 4.5:1`,
            );
        }
    }
    assert.match(legalCss, /\.eyebrow\{[^}]*color:var\(--eyebrow\)/);
});

test('CSS fixes undefined tokens, sidebar scroll, disabled vs aria-busy cursors, meter, sticky modal header, and focus-visible', async () => {
    const styleCss = await readFile(resolve(process.cwd(), 'activity/style.css'), 'utf8');
    const legalCss = await readFile(resolve(process.cwd(), 'activity/legal/legal.css'), 'utf8');

    for (const [name, css] of [
        ['activity/style.css', styleCss],
        ['activity/legal/legal.css', legalCss],
    ] as const) {
        const defs = new Set([...css.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map(m => m[1]!));
        const refs = new Set([...css.matchAll(/var\(\s*(--[a-z0-9-]+)/gi)].map(m => m[1]!));
        const undefinedVars = [...refs].filter(r => !defs.has(r));
        assert.deepEqual(undefinedVars, [], `${name} has undefined CSS variables`);
    }

    assert.match(styleCss, /\.sidebar\{[^}]*overflow-y:auto/);
    assert.match(styleCss, /button:disabled\{[^}]*cursor:not-allowed/);
    assert.doesNotMatch(styleCss, /button:disabled\{[^}]*cursor:wait/);
    assert.match(styleCss, /\[aria-busy="true"\][^{]*\{[^}]*cursor:progress/);
    assert.match(styleCss, /\.modal>\.window-bar\{[^}]*position:sticky[^}]*top:0/);
    assert.doesNotMatch(styleCss, /\.window-close\{[^}]*position:absolute/);
    assert.match(styleCss, /meter\{[^}]*appearance:none/);
    assert.match(styleCss, /meter::-webkit-meter-bar\{/);
    assert.match(styleCss, /meter::-moz-meter-bar\{/);
    assert.doesNotMatch(styleCss, /#cbff72|#171b1c|#56605b|border-radius:\s*8px/);
    assert.match(styleCss, /:focus-visible\{outline:2px solid var\(--focus\)/);
    assert.match(legalCss, /a:focus-visible\{outline:2px solid var\(--focus\)/);
    assert.match(styleCss, /\.skip-link\{/);
    assert.match(styleCss, /\.sidebar-footer \.legal-links\{/);
    assert.match(styleCss, /\[aria-current="page"\]/);
    assert.match(styleCss, /\.login\{[^}]*--text:var\(--ink\)[^}]*--field:var\(--paper\)/);
});

test('dom.ts button() sets aria-busy="true" during async execution and cleans up in finally', async t => {
    installMockDom(t);
    const errors: unknown[] = [];
    setButtonErrorHandler(error => errors.push(error));
    t.after(() => setButtonErrorHandler(fail));

    let resolvePending!: () => void;
    let invocations = 0;
    const btn = button('Save', () => {
        invocations++;
        return new Promise<void>(resolve => {
            resolvePending = resolve;
        });
    }) as unknown as MockElement;

    assert.equal(btn.disabled, false);
    assert.equal(btn.getAttribute('aria-busy'), null);

    btn.click();
    assert.equal(btn.disabled, true);
    assert.equal(btn.getAttribute('aria-busy'), 'true');

    // Second click while in-flight is ignored.
    btn.click();
    await Promise.resolve();
    assert.equal(invocations, 1);

    resolvePending();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(btn.disabled, false);
    assert.equal(btn.getAttribute('aria-busy'), null);

    // Locked buttons remain disabled after finally while still clearing aria-busy.
    const lockedBtn = button('Locked', async () => {
        lockedBtn.dataset.locked = 'true';
        throw new Error('boom');
    }) as unknown as MockElement;

    lockedBtn.click();
    assert.equal(lockedBtn.getAttribute('aria-busy'), 'true');
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(lockedBtn.getAttribute('aria-busy'), null);
    assert.equal(lockedBtn.disabled, true);
    assert.equal(errors.length, 1);
    assert.equal((errors[0] as Error).message, 'boom');
});

test('modal() sets unique aria-labelledby/aria-describedby, puts close button in sticky header, and restores focus', async t => {
    const doc = installMockDom(t);

    const trigger = h('button', { type: 'button' }, 'Open modal') as unknown as MockElement;
    doc.body.append(trigger);
    trigger.focus();
    assert.equal(trigger.focusCount, 1);

    const actionBtn = button('Apply', () => {}, 'primary');
    const dialog1 = modal(
        'First modal',
        'First description',
        h('div', {}, 'Body 1'),
        [actionBtn],
    ) as unknown as MockElement;

    assert.equal(dialog1.open, true);
    const titleId1 = dialog1.getAttribute('aria-labelledby');
    const descId1 = dialog1.getAttribute('aria-describedby');
    assert.ok(titleId1 && titleId1.length > 0);
    assert.ok(descId1 && descId1.length > 0);
    assert.notEqual(titleId1, descId1);

    const titleEl1 = dialog1.querySelector(`#${titleId1}`);
    const descEl1 = dialog1.querySelector(`#${descId1}`);
    assert.equal(titleEl1?.textContent, 'First modal');
    assert.equal(descEl1?.textContent, 'First description');

    const bar = dialog1.querySelector('.window-bar');
    assert.ok(bar);
    const headerClose = bar.querySelector('.window-close');
    assert.ok(headerClose, 'Close button should live inside sticky .window-bar');
    assert.equal(headerClose.getAttribute('aria-label'), 'Close dialog');

    const actions = dialog1.querySelector('.actions');
    assert.ok(actions);
    const actionButtons = actions.querySelectorAll('button');
    assert.deepEqual(
        actionButtons.map(b => b.textContent),
        ['Apply', 'Close'],
    );

    // Simulate nested modal opened from a control inside dialog1.
    const innerAction = actionButtons[0]!;
    innerAction.focus();
    const dialog2 = modal('Second modal', 'Second description', h('div'), []) as unknown as MockElement;
    assert.notEqual(dialog2.getAttribute('aria-labelledby'), titleId1);
    assert.notEqual(dialog2.getAttribute('aria-describedby'), descId1);
    dialog2.close();
    assert.equal(doc.activeElement, innerAction);

    // Closing via Escape removes dialog1 and restores focus to original trigger.
    dialog1.dispatchEvent(new MockEvent('keydown', { key: 'Escape' }));
    assert.equal(dialog1.open, false);
    assert.equal(dialog1.isConnected, false);
    assert.equal(trigger.focusCount, 2);
    assert.equal(doc.activeElement, trigger);

    // Detached trigger is not re-focused after dialog closes.
    const transient = h('button', { type: 'button' }, 'Transient') as unknown as MockElement;
    doc.body.append(transient);
    transient.focus();
    const dialog3 = modal('Detached focus check', 'Trigger removed before close', h('div'), []) as unknown as MockElement;
    transient.remove();
    dialog3.close();
    assert.equal(transient.focusCount, 1);
});

test('confirmAction() places Confirm inside .actions and handles Confirm, Close, Escape, and cancel cleanly', async t => {
    const doc = installMockDom(t);
    const trigger = h('button', { type: 'button' }, 'Delete') as unknown as MockElement;
    doc.body.append(trigger);
    trigger.focus();

    // Case 1: Confirm resolves true and closes modal.
    const p1 = confirmAction('Delete item?', 'This action cannot be undone.');
    const dialog1 = doc.querySelector('dialog[open]')!;
    assert.ok(dialog1);
    const actions1 = dialog1.querySelector('.actions')!;
    const buttons1 = actions1.querySelectorAll('button');
    assert.deepEqual(
        buttons1.map(b => b.textContent),
        ['Confirm', 'Close'],
    );
    buttons1[0]!.click();
    assert.equal(await p1, true);
    assert.equal(dialog1.isConnected, false);
    assert.equal(doc.activeElement, trigger);

    // Case 2: Escape resolves false and closes modal.
    const p2 = confirmAction('Confirm escape?', 'Press Escape to dismiss.');
    const dialog2 = doc.querySelector('dialog[open]')!;
    dialog2.dispatchEvent(new MockEvent('keydown', { key: 'Escape' }));
    assert.equal(await p2, false);
    assert.equal(dialog2.isConnected, false);
    assert.equal(doc.activeElement, trigger);

    // Case 3: Native cancel event resolves false and closes modal.
    const p3 = confirmAction('Confirm cancel?', 'Cancel event dismisses.');
    const dialog3 = doc.querySelector('dialog[open]')!;
    dialog3.dispatchEvent(new MockEvent('cancel'));
    assert.equal(await p3, false);
    assert.equal(dialog3.isConnected, false);
    assert.equal(doc.activeElement, trigger);
});

test('overviewPage() removes stale NO TEXT MODERATION copy and covers image + opt-in text moderation', async t => {
    const doc = installMockDom(t);
    const prevFetch = globalThis.fetch;
    resetAppState(state);
    state.guild = '100000000000000001';
    state.session = 'test-session';

    const sampleEvent: ModerationEvent = {
        id: '00000000-0000-4000-8000-000000000001',
        guildId: '100000000000000001',
        revision: 1,
        createdAt: '2026-12-17T00:00:00.000Z',
        updatedAt: '2026-12-17T00:00:00.000Z',
        messageId: '100000000000000099',
        channelId: '100000000000000002',
        userId: '100000000000000010',
        ruleId: '00000000-0000-4000-8000-000000000002',
        intended: 'review',
        actual: 'logged_success',
        reason: 'test',
        matches: [],
        reviewStatus: 'open',
    };

    (globalThis as unknown as { fetch: typeof fetch }).fetch = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith('/dashboard')) {
            return new Response(
                JSON.stringify({
                    settings: { value: structuredClone(DEFAULT_SETTINGS), revision: 1 },
                    botOnline: true,
                    credential: { configured: true, status: 'valid' },
                    usage: { calls: 12, inputTokens: 3400 },
                    counts: { images: 2, rules: 3, evaluations: 10, successful: 4 },
                    recent: [sampleEvent],
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
        }
        return new Response(
            JSON.stringify({
                buckets: [],
                partial: false,
                trackingStart: '2026-12-01T00:00:00.000Z',
                legacy: { calls: 0, inputTokens: '0' },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
    }) as typeof fetch;

    t.after(() => {
        (globalThis as unknown as { fetch: typeof fetch }).fetch = prevFetch;
        resetAppState(state);
    });

    const parent = h('div') as unknown as MockElement;
    doc.body.append(parent);
    await overviewPage(parent as unknown as HTMLElement);

    const renderedText = parent.textContent;
    assert.doesNotMatch(renderedText, /NO TEXT MODERATION/i);
    assert.match(renderedText, /IMAGE \+ OPT-IN TEXT MODERATION/);
    assert.match(renderedText, /Check text and images/);
    assert.match(renderedText, /opt-in native text/i);
    assert.match(renderedText, /Recent moderation events/);

    const progress = parent.querySelector('progress');
    assert.ok(progress);
    assert.match(progress.getAttribute('aria-label') ?? '', /12/);

    const tableEl = eventTable([sampleEvent]) as unknown as MockElement;
    assert.match(tableEl.textContent, /100000000000000010/);
    assert.match(tableEl.textContent, /logged success/);
});

test('privacy.html and terms.html accurately disclose current capabilities, OAuth cookies, BYOK, and operator contact with valid CSP-safe HTML', async () => {
    const privacy = await readFile(resolve(process.cwd(), 'activity/legal/privacy.html'), 'utf8');
    const terms = await readFile(resolve(process.cwd(), 'activity/legal/terms.html'), 'utf8');

    for (const [name, html, heading] of [
        ['activity/legal/privacy.html', privacy, 'Privacy Policy'],
        ['activity/legal/terms.html', terms, 'Terms of Service'],
    ] as const) {
        assert.match(html, /^<!doctype html>/i, `${name} must declare html5 doctype`);
        assert.match(html, /<html lang="en">/, `${name} must set lang="en"`);
        assert.match(html, /<meta charset="UTF-8">/, `${name} must declare UTF-8`);
        assert.match(html, /<meta name="color-scheme" content="light dark">/, `${name} must support light/dark color-scheme`);
        assert.match(html, /<link rel="stylesheet" href="\/legal\.css">/, `${name} must link /legal.css`);
        assert.match(html, new RegExp(`<h1>${heading}</h1>`), `${name} must preserve h1 heading`);
        assert.match(html, /<main>[\s\S]*<\/main>/, `${name} must wrap content in <main>`);
        assert.match(html, /<footer>[\s\S]*<\/footer>/, `${name} must include <footer>`);
        assert.doesNotMatch(html, /<style\b|\bstyle=|<script\b/i, `${name} must have zero inline styles/scripts for strict CSP`);

        // Accurate capability disclosures across both documents
        assert.match(html, /native.*text/i, `${name} must cover opt-in native text moderation`);
        assert.match(html, /\bkick\b/i, `${name} must disclose kick action`);
        assert.match(html, /\bban\b/i, `${name} must disclose ban action`);
        assert.match(html, /historical image scan/i, `${name} must disclose administrator-initiated historical image scans`);
        assert.match(html, /Jev API key|BYOK/i, `${name} must disclose BYOK / operator-configured Jev API key`);
        assert.match(html, /https:\/\/docs\.typesafe\.ai/, `${name} must link TypeSafe docs`);
        assert.match(
            html,
            /https:\/\/github\.com\/Jev-Engineering\/TypeCheck\/issues/,
            `${name} must provide a contact URL`,
        );
        assert.match(
            html,
            /https:\/\/github\.com\/Jev-Engineering\/\.github\/blob\/main\/SECURITY\.md/,
            `${name} must link Jev Engineering security policy`,
        );
    }

    // Privacy-specific checks: browser OAuth __Host- cookies, zero raw retention, no false "message history is not fetched" claim
    assert.match(privacy, /__Host-tc_oauth/);
    assert.match(privacy, /__Host-tc_boot/);
    assert.match(privacy, /Zero raw user content retention/i);
    assert.doesNotMatch(privacy, /DMs and message history are not fetched/i);
});

test('owned UI modules contain zero innerHTML/outerHTML/insertAdjacentHTML sinks', async () => {
    for (const rel of [
        'activity/src/dom.ts',
        'activity/src/modal.ts',
        'activity/src/pages/overview.ts',
    ]) {
        const src = await readFile(resolve(process.cwd(), rel), 'utf8');
        assert.doesNotMatch(
            src,
            /\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/,
            `${rel} must not contain raw HTML sinks`,
        );
    }
});
