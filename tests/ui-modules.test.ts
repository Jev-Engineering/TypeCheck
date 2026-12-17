import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import {
    api,
    blobRequest,
    fail,
    getRenderAbortSignal,
    message,
    setRenderAbortSignal,
    setRetryHandler,
    setUnauthorizedHandler,
} from '../activity/src/api.js';
import { channelMultiSelect, channelSelect, roleMultiSelect } from '../activity/src/channel-selectors.js';
import {
    activityAuth,
    apiResponse,
    BotNotInServerError,
    connectionError,
    HttpError,
    installUrl,
    isAbortError,
    isAuthRevocationError,
    serializeConnection,
    validateAuthorizeUrl,
} from '../activity/src/connection.js';
import {
    badge,
    base64,
    button,
    check,
    date,
    download,
    empty,
    field,
    frame,
    h,
    input,
    panel,
    pretty,
    select,
    setButtonErrorHandler,
    table,
} from '../activity/src/dom.js';
import { confirmAction, modal } from '../activity/src/modal.js';
import {
    calibrationHistogramView,
    costSummary,
    presetCostRangeDates,
    pricingTemplateBar,
    validateCostRange,
} from '../activity/src/pages/costs.js';
import { eventTable, overviewPage } from '../activity/src/pages/overview.js';
import {
    admin,
    can,
    clearAgentSetup,
    createAppState,
    dashboardFor,
    legalUrl,
    links,
    onSettingsChange,
    resetAppState,
    state,
    updateSettings,
} from '../activity/src/state.js';
import { summarizeBuckets, type AnalyticsReport, type CalibrationHistogram } from '../shared/analytics.js';
import type { ChannelMetadata } from '../shared/channels.js';
import { CAPABILITIES, DEFAULT_SETTINGS, type Authority, type ModerationEvent } from '../shared/domain.js';

// ---------------------------------------------------------------------------
// Self-contained minimal DOM harness (zero third-party dependencies)
// ---------------------------------------------------------------------------

class MiniNode {
    parentNode: MiniElement | null = null;
    readonly childNodes: MiniNode[] = [];

    get isConnected(): boolean {
        let cur: MiniNode | null = this;
        while (cur) {
            if (cur === activeDoc?.body) return true;
            cur = cur.parentNode;
        }
        return false;
    }

    remove(): void {
        if (!this.parentNode) return;
        const idx = this.parentNode.childNodes.indexOf(this);
        if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
        this.parentNode = null;
    }

    get textContent(): string {
        return '';
    }
}

class MiniText extends MiniNode {
    constructor(public data: string) {
        super();
    }
    override get textContent(): string {
        return this.data;
    }
}

class MiniEvent {
    defaultPrevented = false;
    readonly key: string;
    readonly isComposing: boolean;
    constructor(readonly type: string, init: { key?: string; isComposing?: boolean } = {}) {
        this.key = init.key ?? '';
        this.isComposing = init.isComposing ?? false;
    }
    preventDefault(): void {
        this.defaultPrevented = true;
    }
}

class MiniElement extends MiniNode {
    readonly tagName: string;
    className = '';
    label = '';
    checked = false;
    disabled = false;
    multiple = false;
    selected = false;
    size = 0;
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
    href = '';
    download = '';
    dataset: Record<string, string> = {};
    focusCount = 0;
    clickCount = 0;
    private _value = '';
    private readonly attrs = new Map<string, string>();
    private readonly listeners = new Map<string, ((ev: MiniEvent) => void)[]>();

    constructor(tag: string) {
        super();
        this.tagName = tag.toUpperCase();
    }

    get value(): string {
        if (this.tagName === 'SELECT' && !this.multiple) {
            const sel = this.options.find(o => o.selected);
            return sel ? sel.value : this._value;
        }
        return this._value;
    }

    set value(v: string) {
        this._value = String(v);
        if (this.tagName === 'SELECT') {
            for (const opt of this.options) {
                opt.selected = opt.value === this._value;
            }
        }
    }

    get options(): MiniElement[] {
        const out: MiniElement[] = [];
        const walk = (node: MiniNode) => {
            for (const child of node.childNodes) {
                if (child instanceof MiniElement) {
                    if (child.tagName === 'OPTION') out.push(child);
                    else walk(child);
                }
            }
        };
        walk(this);
        return out;
    }

    get selectedOptions(): MiniElement[] {
        return this.options.filter(o => o.selected);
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
        this.replaceChildren(new MiniText(String(val)));
    }

    setAttribute(name: string, value: string): void {
        if (name === 'class') {
            this.className = value;
            return;
        }
        if (name === 'href') this.href = value;
        if (name === 'download') this.download = value;
        this.attrs.set(name, value);
    }

    getAttribute(name: string): string | null {
        if (name === 'class') return this.className || null;
        return this.attrs.get(name) ?? null;
    }

    removeAttribute(name: string): void {
        this.attrs.delete(name);
    }

    hasAttribute(name: string): boolean {
        return this.attrs.has(name);
    }

    append(...nodes: (MiniNode | string)[]): void {
        for (const item of nodes) {
            const node = typeof item === 'string' ? new MiniText(item) : item;
            node.remove();
            node.parentNode = this;
            this.childNodes.push(node);
        }
    }

    prepend(...nodes: (MiniNode | string)[]): void {
        const list = nodes.map(item => (typeof item === 'string' ? new MiniText(item) : item));
        for (const node of list) {
            node.remove();
            node.parentNode = this;
        }
        this.childNodes.unshift(...list);
    }

    replaceChildren(...nodes: (MiniNode | string)[]): void {
        for (const old of [...this.childNodes]) old.parentNode = null;
        this.childNodes.length = 0;
        this.append(...nodes);
    }

    addEventListener(type: string, fn: (ev: MiniEvent) => void): void {
        const arr = this.listeners.get(type) ?? [];
        arr.push(fn);
        this.listeners.set(type, arr);
    }

    dispatchEvent(ev: MiniEvent): boolean {
        for (const fn of [...(this.listeners.get(ev.type) ?? [])]) {
            fn(ev);
        }
        return !ev.defaultPrevented;
    }

    click(): void {
        this.clickCount++;
        this.dispatchEvent(new MiniEvent('click'));
    }

    focus(): void {
        this.focusCount++;
        if (activeDoc) activeDoc.activeElement = this;
    }

    showModal(): void {
        this.open = true;
        this.attrs.set('open', '');
    }

    close(): void {
        this.open = false;
        this.attrs.delete('open');
        this.dispatchEvent(new MiniEvent('close'));
    }

    matches(selector: string): boolean {
        if (selector === 'dialog[open]') {
            return this.tagName === 'DIALOG' && this.open;
        }
        if (selector.startsWith('.')) {
            const cls = selector.slice(1);
            return this.className.split(/\s+/).includes(cls);
        }
        const dotIdx = selector.indexOf('.');
        if (dotIdx > 0) {
            const tag = selector.slice(0, dotIdx).toUpperCase();
            const cls = selector.slice(dotIdx + 1);
            return this.tagName === tag && this.className.split(/\s+/).includes(cls);
        }
        return this.tagName === selector.toUpperCase();
    }

    querySelectorAll(selector: string): MiniElement[] {
        const out: MiniElement[] = [];
        const walk = (node: MiniElement) => {
            for (const child of node.childNodes) {
                if (child instanceof MiniElement) {
                    if (child.matches(selector)) out.push(child);
                    walk(child);
                }
            }
        };
        walk(this);
        return out;
    }

    querySelector(selector: string): MiniElement | null {
        return this.querySelectorAll(selector)[0] ?? null;
    }
}

class MiniDocument {
    readonly body = new MiniElement('body');
    activeElement: MiniElement | null = null;

    createElement(tag: string): MiniElement {
        return new MiniElement(tag);
    }

    createTextNode(text: string): MiniText {
        return new MiniText(text);
    }

    querySelectorAll(selector: string): MiniElement[] {
        return this.body.querySelectorAll(selector);
    }

    querySelector(selector: string): MiniElement | null {
        return this.body.querySelector(selector);
    }
}

let activeDoc: MiniDocument | null = null;

function installDom(t: TestContext): MiniDocument {
    const prevDoc = (globalThis as any).document;
    const prevNode = (globalThis as any).Node;
    const doc = new MiniDocument();
    activeDoc = doc;
    (globalThis as any).document = doc;
    (globalThis as any).Node = MiniNode;
    t.after(() => {
        activeDoc = null;
        if (prevDoc === undefined) delete (globalThis as any).document;
        else (globalThis as any).document = prevDoc;
        if (prevNode === undefined) delete (globalThis as any).Node;
        else (globalThis as any).Node = prevNode;
        resetAppState();
        setUnauthorizedHandler(null);
        setRenderAbortSignal(undefined);
        setRetryHandler(() => {});
        setButtonErrorHandler(fail);
    });
    return doc;
}

const flush = () => new Promise<void>(r => setImmediate(r));

// ---------------------------------------------------------------------------
// 1. activity/src/channel-selectors.ts
// ---------------------------------------------------------------------------

test('channelMultiSelect groups categories, excludes threads/forums/voice, preserves unavailable selections, and reports changes', t => {
    installDom(t);
    const channels: ChannelMetadata[] = [
        { id: '100', name: 'General Category', type: 4, position: 1 },
        { id: '200', name: 'Staff Category', type: 4, position: 2 },
        { id: '300', name: 'Empty Category', type: 4, position: 3 },
        { id: '10', name: 'announcements', type: 5, parent_id: '100', position: 2 },
        { id: '11', name: 'chat-a', type: 0, parent_id: '100', position: 1 },
        { id: '12', name: 'chat-b', type: 0, parent_id: '100', position: 1 }, // position tie -> sorted by snowflake
        { id: '20', name: 'mod-log', type: 0, parent_id: '200', position: 0 },
        { id: '30', name: 'orphan', type: 0, parent_id: '999', position: 0 }, // deleted category -> Uncategorized
        { id: '40', name: 'public-thread', type: 11, parent_id: '11', position: 0 },
        { id: '41', name: 'private-thread', type: 12, parent_id: '11', position: 0 },
        { id: '42', name: 'news-thread', type: 10, parent_id: '10', position: 0 },
        { id: '43', name: 'forum-help', type: 15, parent_id: '100', position: 0 },
        { id: '44', name: 'voice-lounge', type: 2, parent_id: '100', position: 0 },
        { id: '45', name: 'media-gallery', type: 16, parent_id: '100', position: 0 },
    ];

    const changes: string[][] = [];
    const picker = channelMultiSelect('Monitored channels', channels, ['11', '888'], v => changes.push(v));
    const selectEl = picker.input as unknown as MiniElement;

    assert.equal(selectEl.multiple, true);
    assert.equal(selectEl.size, 8);
    const groups = selectEl.querySelectorAll('optgroup');
    assert.deepEqual(groups.map(g => g.label), ['Uncategorized', 'General Category', 'Staff Category', 'Unavailable channels']);

    // Verify ordering & exclusion of threads/forums/voice/media
    const allOptionValues = selectEl.options.map(o => o.value);
    assert.deepEqual(allOptionValues, ['30', '11', '12', '10', '20', '888']);
    for (const excluded of ['40', '41', '42', '43', '44', '45']) {
        assert.ok(!allOptionValues.includes(excluded), `non-text channel ${excluded} must be excluded`);
    }

    // Saved selection including unavailable channel persists cleanly
    assert.deepEqual(picker.values(), ['11', '888']);

    // Mutate selection and dispatch change event
    selectEl.options.find(o => o.value === '20')!.selected = true;
    selectEl.dispatchEvent(new MiniEvent('change'));
    assert.deepEqual(changes, [['11', '20', '888']]);

    // Empty channel list disables select and returns []
    const emptyPicker = channelMultiSelect('Empty', [], []);
    assert.equal((emptyPicker.input as unknown as MiniElement).disabled, true);
    assert.deepEqual(emptyPicker.values(), []);
});

test('roleMultiSelect and channelSelect sort roles, preserve unavailable ids, and handle empty states', t => {
    installDom(t);
    const roleChanges: string[][] = [];
    const roles = roleMultiSelect(
        'Exempt roles',
        [
            { id: '1', name: 'Member', position: 1 },
            { id: '3', name: 'Admin', position: 10 },
            { id: '2', name: 'Mod', position: 5 },
        ],
        ['2', '777'],
        v => roleChanges.push(v),
    );
    const roleSelect = roles.input as unknown as MiniElement;
    assert.deepEqual(roleSelect.options.map(o => o.value), ['3', '2', '1', '777']);
    assert.deepEqual(roles.values(), ['2', '777']);
    roleSelect.options[0]!.selected = true;
    roleSelect.dispatchEvent(new MiniEvent('change'));
    assert.deepEqual(roleChanges, [['3', '2', '777']]);

    const emptyRoles = roleMultiSelect('No roles', []);
    assert.equal((emptyRoles.input as unknown as MiniElement).disabled, true);
    assert.deepEqual(emptyRoles.values(), []);

    const single = channelSelect(
        [{ id: '10', name: 'logs', type: 0, position: 0 }],
        '999',
        'Disabled',
    ) as unknown as MiniElement;
    assert.equal(single.options[0]!.value, '');
    assert.equal(single.options[0]!.textContent, 'Disabled');
    assert.equal(single.options.at(-1)!.value, '999');
    assert.equal(single.value, '999');
});

// ---------------------------------------------------------------------------
// 2. activity/src/dom.ts
// ---------------------------------------------------------------------------

test('dom helpers escape text safely, prevent double-click on busy buttons, respect locked state, and validate base64/download', async t => {
    installDom(t);

    // Text escaping (no HTML interpretation — text stays literal Text node)
    const el = h('div', { class: 'box', 'data-x': 42, hidden: false, title: null }, '<script>alert(1)</script>', 7, false, null);
    assert.equal(el.className, 'box');
    assert.equal(el.getAttribute('data-x'), '42');
    assert.equal(el.hasAttribute('title'), false);
    assert.equal(el.textContent, '<script>alert(1)</script>7');
    assert.equal(el.childNodes.length, 2);

    // Button busy guard, double-click suppression, error forwarding, and dataset.locked preservation
    const errors: unknown[] = [];
    setButtonErrorHandler(e => errors.push(e));
    let runs = 0;
    let releaseRun!: () => void;
    const btn = button('Save', async () => {
        runs++;
        await new Promise<void>(r => { releaseRun = r; });
        throw new Error('save_failed');
    }, 'danger') as unknown as MiniElement;

    btn.click();
    btn.click(); // ignored while disabled & aria-busy
    assert.equal(btn.disabled, true);
    assert.equal(btn.getAttribute('aria-busy'), 'true');
    await flush();
    assert.equal(runs, 1);

    btn.dataset.locked = 'true';
    releaseRun();
    await flush();
    await flush();
    assert.equal(btn.getAttribute('aria-busy'), null);
    assert.equal(btn.disabled, true, 'dataset.locked="true" keeps button disabled after run');
    assert.equal(errors.length, 1);

    // field, input, check, select, badge, frame, panel, table, empty, pretty, date
    const inp = input('hello', 'text') as unknown as MiniElement;
    const fld = field('Name', inp as unknown as HTMLElement, 'Required') as unknown as MiniElement;
    assert.equal(fld.className, 'field');
    assert.ok(fld.textContent.includes('Name') && fld.textContent.includes('Required'));

    const chk = check('Enable', true, 'Applies immediately');
    assert.equal(chk.box.checked, true);
    assert.ok(chk.node.textContent!.includes('Applies immediately'));

    const sel = select([['a', 'Alpha'], ['b', 'Beta']], 'b') as unknown as MiniElement;
    assert.equal(sel.value, 'b');

    const bdg = badge('ACTIVE', 'green') as unknown as MiniElement;
    assert.equal(bdg.className, 'badge green');

    const pnl = panel('Panel title', 'Subtitle', empty('Nothing', 'Add one')) as unknown as MiniElement;
    assert.equal(pnl.className, 'panel window');
    assert.ok(pnl.querySelector('.window-bar')!.textContent.includes('Panel title'));
    assert.ok(pnl.querySelector('.window-body')!.textContent.includes('Nothing'));

    const frm = frame('article', 'card', 'Head', 'Body') as unknown as MiniElement;
    assert.equal(frm.className, 'card window');

    const tbl = table(['Col A', 'Col B'], [['text', 42], [badge('ok', 'green'), 'done']]) as unknown as MiniElement;
    assert.equal(tbl.querySelectorAll('th').length, 2);
    assert.equal(tbl.querySelectorAll('td.cell-data').length, 3);

    assert.equal(pretty('severe_threshold_must_not_be_lower'), 'Action floors must satisfy timeout <= kick <= ban.');
    assert.equal(pretty('match_threshold_must_be_a_finite_number_from_0.5_to_1.0'), 'Match threshold must be a finite number from 0.5 to 1.0 (inclusive).');
    assert.equal(pretty('custom_code'), 'custom code');
    assert.ok(date('2026-10-15T12:00:00.000Z').length > 0);

    // base64 rejects files > 8 MiB
    await assert.rejects(base64({ size: 8 * 1024 * 1024 + 1 } as File), /Maximum image size is 8 MiB/);

    // download creates object URL, clicks anchor, and revokes object URL after 1s
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    let createdUrl = '';
    let revokedUrl = '';
    URL.createObjectURL = () => {
        createdUrl = 'blob:mock-123';
        return createdUrl;
    };
    URL.revokeObjectURL = url => {
        revokedUrl = url;
    };
    t.after(() => {
        URL.createObjectURL = origCreate;
        URL.revokeObjectURL = origRevoke;
    });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    download(new Blob(['csv']), 'export.csv');
    assert.equal(createdUrl, 'blob:mock-123');
    t.mock.timers.tick(1000);
    assert.equal(revokedUrl, 'blob:mock-123');
});

// ---------------------------------------------------------------------------
// 3. activity/src/modal.ts
// ---------------------------------------------------------------------------

test('modal wires ARIA labels, Escape key closing, focus restoration, and confirmAction outcomes', async t => {
    const doc = installDom(t);
    const trigger = h('button', {}, 'Open') as unknown as MiniElement;
    doc.body.append(trigger);
    trigger.focus();

    const dlg = modal('Delete rule', 'This cannot be undone.', h('p', {}, 'Body'), []) as unknown as MiniElement;
    assert.equal(dlg.open, true);
    assert.equal(dlg.isConnected, true);
    const titleId = dlg.getAttribute('aria-labelledby')!;
    const descId = dlg.getAttribute('aria-describedby')!;
    assert.equal(dlg.querySelector('h2')!.id, titleId);
    assert.equal(dlg.querySelector('p')!.id, descId);
    assert.ok(dlg.querySelector('.window-close'));

    // Composing Escape must NOT close modal
    dlg.dispatchEvent(new MiniEvent('keydown', { key: 'Escape', isComposing: true }));
    assert.equal(dlg.open, true);

    // Plain Escape closes modal, removes from DOM, and restores focus to connected trigger
    const esc = new MiniEvent('keydown', { key: 'Escape' });
    dlg.dispatchEvent(esc);
    assert.equal(esc.defaultPrevented, true);
    assert.equal(dlg.open, false);
    assert.equal(dlg.isConnected, false);
    assert.equal(trigger.focusCount, 2);

    // confirmAction -> Confirm button resolves true
    const pConfirm = confirmAction('Confirm?', 'Proceed?');
    const dlgConfirm = doc.querySelector('dialog[open]')!;
    const confirmBtn = dlgConfirm.querySelectorAll('button').find(b => b.textContent === 'Confirm')!;
    confirmBtn.click();
    assert.equal(await pConfirm, true);

    // confirmAction -> Close button resolves false
    const pClose = confirmAction('Cancel?', 'Close it?');
    const dlgClose = doc.querySelector('dialog[open]')!;
    const closeBtn = dlgClose.querySelectorAll('button').find(b => b.textContent === 'Close')!;
    closeBtn.click();
    assert.equal(await pClose, false);

    // confirmAction -> native cancel event resolves false
    const pCancel = confirmAction('Cancel event?', 'Escape cancel?');
    const dlgCancel = doc.querySelector('dialog[open]')!;
    dlgCancel.dispatchEvent(new MiniEvent('cancel'));
    assert.equal(await pCancel, false);
});

// ---------------------------------------------------------------------------
// 4. activity/src/state.ts
// ---------------------------------------------------------------------------

test('state notifications, legalUrl, dashboardFor, permissions, and teardown behave deterministically', t => {
    installDom(t);
    let notifications = 0;
    const unsub = onSettingsChange(() => { notifications++; });
    t.after(unsub);

    updateSettings({ value: { ...DEFAULT_SETTINGS, enforcement: true }, revision: 3 });
    assert.equal(notifications, 1);
    assert.equal(state.settings?.revision, 3);

    resetAppState();
    assert.equal(notifications, 2);
    assert.equal(state.settings, null);

    unsub();
    updateSettings({ value: DEFAULT_SETTINGS, revision: 1 });
    assert.equal(notifications, 2);

    assert.equal(legalUrl('/terms', 'https://mod.example/setup', 'http://localhost/'), 'https://mod.example/terms');
    assert.equal(legalUrl('/privacy', '/setup', 'https://host.example/app/'), 'https://host.example/privacy');
    assert.equal(dashboardFor('123456', '/setup', 'https://host.example/'), 'https://host.example/setup?guild=123456');

    const local = createAppState();
    const delegated: Authority = {
        guildId: '100000000000000001',
        userId: '100000000000000002',
        owner: false,
        administrator: false,
        manageGuild: false,
        roles: [],
        capabilities: ['rules.view', 'channels.configure'],
    };
    local.authority = delegated;
    assert.equal(admin(local), false);
    assert.equal(can('rules.view', local), true);
    const nav = Object.fromEntries(links(local));
    assert.equal(nav['Rules & tests'], true);
    assert.equal(nav['Settings'], true);
    assert.equal(nav['Overview'], false);

    let stopped = false;
    local.agentSetup = { mount() {}, stop() { stopped = true; } };
    clearAgentSetup(local);
    assert.equal(stopped, true);
    assert.equal(local.agentSetup, undefined);
});

// ---------------------------------------------------------------------------
// 5. activity/src/connection.ts
// ---------------------------------------------------------------------------

test('connection helpers cover revocation codes, AbortError, authorize URL validation, and activityAuth.clear()', async () => {
    assert.equal(isAuthRevocationError(new HttpError('expired', 401)), true);
    assert.equal(isAuthRevocationError(new HttpError('no_delegated_access', 403)), true);
    assert.equal(isAuthRevocationError(new HttpError('server_management_required', 403)), true);
    assert.equal(isAuthRevocationError(new HttpError('some_other_403', 403)), false);
    assert.equal(isAuthRevocationError({ status: 403, message: 'origin_denied' }), true);
    assert.equal(isAuthRevocationError(null), false);

    const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' });
    assert.equal(isAbortError(abortErr), true);
    assert.equal(isAbortError(new Error('other')), false);

    assert.equal(
        validateAuthorizeUrl('https://discord.com/oauth2/authorize?client_id=1'),
        'https://discord.com/oauth2/authorize?client_id=1',
    );
    assert.equal(
        validateAuthorizeUrl('https://discord.com/api/oauth2/authorize?client_id=1'),
        'https://discord.com/api/oauth2/authorize?client_id=1',
    );
    for (const bad of [
        '',
        'http://discord.com/oauth2/authorize',
        'https://evil.example/oauth2/authorize',
        'https://user:pass@discord.com/oauth2/authorize',
        'https://discord.com/channels/123',
        'not a url',
    ]) {
        assert.throws(() => validateAuthorizeUrl(bad), /Invalid Discord authorization URL/);
    }

    // serializeConnection shares in-flight promise
    let runs = 0;
    const shared = serializeConnection(async () => {
        runs++;
        await flush();
        return runs;
    });
    const [r1, r2] = await Promise.all([shared(), shared()]);
    assert.equal(r1, 1);
    assert.equal(r2, 1);

    // activityAuth.clear() invalidates cached accessToken so next connect performs full authorize flow
    let authCount = 0;
    let renewCount = 0;
    const auth = activityAuth({
        start: async () => 'nonce',
        authorize: async () => { authCount++; return 'code'; },
        exchange: async () => ({ token: 'sess', access: 'tok' }),
        renew: async () => { renewCount++; return { token: 'sess2', access: '' }; },
        authenticate: async () => {},
        accessToken: v => v.access,
    });
    await auth();
    assert.equal(authCount, 1);
    await auth();
    assert.equal(renewCount, 1);
    auth.clear();
    await auth();
    assert.equal(authCount, 2);

    // Sanity check apiResponse, installUrl, connectionError
    assert.deepEqual(await apiResponse(Response.json({ ok: 1 })), { ok: 1 });
    assert.ok(installUrl('123', '456').includes('guild_id=456'));
    assert.ok(connectionError('x', new HttpError('bot_not_in_server', 409)) instanceof BotNotInServerError);
});

// ---------------------------------------------------------------------------
// 6. activity/src/api.ts
// ---------------------------------------------------------------------------

test('api() and blobRequest() sync settings, retry once on 401 renewal, attach render AbortSignal, and render fail() surfaces', async t => {
    const doc = installDom(t);
    const origFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = origFetch; });

    state.guild = '100000000000000001';
    state.session = 'tok-1';
    let setupStopped = false;
    state.agentSetup = { mount() {}, stop() { setupStopped = true; } };

    const seenRequests: { url: string; method: string; auth: string | null; signal?: AbortSignal | null }[] = [];
    let failFirst401 = true;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        seenRequests.push({
            url,
            method: (init?.method ?? 'GET').toUpperCase(),
            auth: headers.get('authorization'),
            signal: init?.signal,
        });
        if (url.endsWith('/settings') && headers.get('authorization') === 'Bearer tok-1' && failFirst401) {
            failFirst401 = false;
            return Response.json({ error: 'session_expired' }, { status: 401 });
        }
        if (url.endsWith('/settings')) {
            return Response.json({ value: { ...DEFAULT_SETTINGS, enforcement: true }, revision: 4 });
        }
        if (url.endsWith('/pause')) {
            return Response.json({ ok: true });
        }
        if (url.endsWith('/export')) {
            return new Response('col1,col2\n1,2\n', { status: 200, headers: { 'content-type': 'text/csv' } });
        }
        if (url.endsWith('/revoked')) {
            return Response.json({ error: 'no_delegated_access' }, { status: 403 });
        }
        return Response.json({ ok: true });
    }) as typeof fetch;

    const ac = new AbortController();
    setRenderAbortSignal(ac.signal);
    assert.equal(getRenderAbortSignal(), ac.signal);

    // 401 triggers unauthorizedHandler, renews session to tok-2, retries automatically, and syncs state.settings
    setUnauthorizedHandler(async () => {
        state.session = 'tok-2';
        return true;
    });
    const settingsRes = await api('settings');
    assert.equal(settingsRes.revision, 4);
    assert.equal(state.settings?.value.enforcement, true);
    assert.equal(seenRequests[0]!.auth, 'Bearer tok-1');
    assert.equal(seenRequests[1]!.auth, 'Bearer tok-2');
    assert.equal(seenRequests[0]!.signal, ac.signal);

    // POST pause clears enforcement in state.settings and does NOT attach renderAbortSignal
    await api('pause', 'POST', {});
    assert.equal(state.settings?.value.enforcement, false);
    assert.equal(seenRequests[2]!.signal, undefined);

    // blobRequest fetches CSV blob with current session token
    const blob = await blobRequest('export');
    assert.equal(await blob.text(), 'col1,col2\n1,2\n');

    // 403 revocation clears agentSetup
    await assert.rejects(api('revoked'), (e: unknown) => e instanceof HttpError && e.status === 403);
    assert.equal(setupStopped, true);

    // message() & fail() surface handling: AbortError ignored, BotNotInServerError adds install CTA, modal error prepends inside open dialog
    const statusEl = h('div') as unknown as MiniElement;
    doc.body.append(statusEl);
    state.status = statusEl as unknown as HTMLDivElement;
    state.connectionClientId = '100000000000000099';
    let openedUrl = '';
    state.sdk = {
        guildId: state.guild,
        ready: async () => {},
        commands: {
            authorize: async () => ({ code: '' }),
            authenticate: async () => {},
            openExternalLink: async ({ url }) => { openedUrl = url; },
        },
    };

    message('Saved cleanly', false);
    assert.equal(statusEl.getAttribute('role'), 'status');
    assert.equal(statusEl.textContent, 'Saved cleanly');

    fail(Object.assign(new Error('ignored'), { name: 'AbortError' }));
    assert.equal(statusEl.textContent, 'Saved cleanly');

    fail(new BotNotInServerError('Bot missing'));
    assert.equal(statusEl.getAttribute('role'), 'alert');
    const installBtn = statusEl.querySelectorAll('button').find(b => b.textContent.includes('Add TypeCheck'))!;
    installBtn.click();
    await flush();
    assert.ok(openedUrl.includes(`guild_id=${state.guild}`));

    // Open modal receives .modal-error alert
    const dlg = modal('Edit', 'Desc', h('div'), []) as unknown as MiniElement;
    fail(new Error('revision_conflict'));
    const modalErr = dlg.querySelector('.modal-error');
    assert.ok(modalErr && modalErr.textContent.includes('revision conflict'));
    dlg.close();

    // Without status element, fail() renders fallback Retry view inside state.app
    statusEl.remove();
    state.status = null;
    const appEl = h('div') as unknown as MiniElement;
    doc.body.append(appEl);
    state.app = appEl as unknown as HTMLDivElement;
    let retried = false;
    setRetryHandler(() => { retried = true; });
    fail(new Error('network_down'));
    assert.ok(appEl.textContent.includes('Unable to load TypeCheck'));
    appEl.querySelector('button')!.click();
    await flush();
    assert.equal(retried, true);
});

// ---------------------------------------------------------------------------
// 7. activity/src/pages/overview.ts
// ---------------------------------------------------------------------------

test('overviewPage and eventTable render dashboard metrics, bot/credential badges, checklist, and graceful cost fallback', async t => {
    const doc = installDom(t);
    const origFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = origFetch; });

    state.guild = '100000000000000001';
    state.session = 'tok-overview';

    const sampleEvent: ModerationEvent = {
        id: '00000000-0000-4000-8000-000000000001',
        guildId: state.guild,
        revision: 1,
        createdAt: '2026-10-15T12:00:00.000Z',
        updatedAt: '2026-10-15T12:00:00.000Z',
        messageId: '200000000000000001',
        channelId: '200000000000000002',
        userId: '200000000000000003',
        ruleId: '00000000-0000-4000-8000-000000000002',
        intended: 'timeout',
        actual: 'timeout:success',
        reason: 'Rule matched',
        matches: [],
        reviewStatus: null,
    };

    const evtTbl = eventTable([sampleEvent]) as unknown as MiniElement;
    assert.ok(evtTbl.querySelector('.success-text')!.textContent.includes('timeout:success'));

    globalThis.fetch = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith('/dashboard')) {
            return Response.json({
                botOnline: true,
                credential: { configured: true, status: 'valid' },
                settings: {
                    value: { ...DEFAULT_SETTINGS, channels: ['200000000000000002'], enforcement: false },
                    revision: 2,
                },
                counts: { images: 3, rules: 2, evaluations: 12, successful: 4 },
                usage: { calls: 15, inputTokens: 4200 },
                recent: [sampleEvent],
            });
        }
        if (url.endsWith('/analytics/summary')) {
            return Response.json({ error: 'unavailable' }, { status: 503 });
        }
        return Response.json({}, { status: 404 });
    }) as typeof fetch;

    const parent = h('div') as unknown as MiniElement;
    doc.body.append(parent);
    await overviewPage(parent as unknown as HTMLElement);

    assert.ok(parent.textContent.includes('BOT CONNECTED'));
    assert.ok(parent.textContent.includes('JEV VALID'));
    assert.ok(parent.textContent.includes('Estimated cost unavailable'));
    assert.ok(parent.textContent.includes('Active reference images'));
    assert.ok(parent.textContent.includes(`15 / ${DEFAULT_SETTINGS.dailyCallLimit}`));
    assert.ok(parent.querySelector('progress'));
    // 4 DONE items (key, images, rules, channels) and 1 NEXT item (enforcement off)
    const checklistBadges = parent.querySelectorAll('.checklist-row').map(row => row.querySelector('.badge')!.textContent);
    assert.deepEqual(checklistBadges, ['DONE', 'DONE', 'DONE', 'DONE', 'NEXT']);
});

// ---------------------------------------------------------------------------
// 8. activity/src/pages/costs.ts (including #245 note #2 'amber' badge fix)
// ---------------------------------------------------------------------------

test('pricingTemplateBar uses amber badge for US 1.1x active and highlights US templates cleanly', async t => {
    installDom(t);
    const picked: string[] = [];

    const usBar = pricingTemplateBar({
        region: 'us',
        gateway: 'typesafe',
        onSelect: tpl => picked.push(tpl.id),
    }) as unknown as MiniElement;

    const badges = usBar.querySelectorAll('.badge');
    const usBadge = badges.find(b => b.textContent === 'US 1.1x active');
    assert.ok(usBadge, 'Expected US 1.1x active badge');
    assert.equal(usBadge.className, 'badge amber');
    assert.ok(!usBadge.className.includes('warn'), 'Badge must use .badge.amber, not undefined .badge.warn');

    const usButtons = usBar.querySelectorAll('button').filter(b => b.dataset.region === 'us');
    assert.ok(usButtons.length >= 1);
    assert.ok(usButtons.every(b => b.className.includes('primary') && b.dataset.recommended === 'true'));
    usButtons[0]!.click();
    await flush();
    assert.equal(picked.length, 1);

    const globalBar = pricingTemplateBar({
        region: 'global',
        gateway: 'typesafe',
        onSelect: () => {},
    }) as unknown as MiniElement;
    assert.equal(globalBar.querySelectorAll('.badge').some(b => b.textContent.includes('US 1.1x')), false);

    // Date presets, custom range validation, costSummary, and calibrationHistogramView
    const fixedNow = Date.parse('2026-10-20T12:00:00.000Z');
    assert.deepEqual(presetCostRangeDates('today', fixedNow), { start: '2026-10-20', end: '2026-10-21' });
    assert.deepEqual(presetCostRangeDates('7d', fixedNow), { start: '2026-10-14', end: '2026-10-21' });
    assert.deepEqual(presetCostRangeDates('mtd', fixedNow), { start: '2026-10-01', end: '2026-10-21' });
    assert.equal(validateCostRange('custom', '2026-10-10', '2026-10-20', fixedNow).get('start'), '2026-10-10');
    assert.throws(() => validateCostRange('custom', '', '2026-10-20', fixedNow), /Choose both/);
    assert.throws(() => validateCostRange('custom', '2026-10-20', '2026-10-10', fixedNow), /Start date must be earlier/);

    const emptyReport: AnalyticsReport = {
        start: '2026-10-14',
        end: '2026-10-21',
        trackingStart: '2026-10-01',
        partial: false,
        legacy: { calls: '0', inputTokens: '0' },
        buckets: [],
        totals: summarizeBuckets([]),
    };
    const summaryEl = costSummary(emptyReport, { jevRegion: 'us', jevGateway: 'typesafe' }) as unknown as MiniElement;
    assert.ok(summaryEl.textContent.includes('No tracked attempts in this range'));
    assert.ok(summaryEl.textContent.includes('1.1x'));

    const emptyHist = calibrationHistogramView(null) as unknown as MiniElement;
    assert.ok(emptyHist.textContent.includes('No calibration samples recorded yet'));

    const sampleHist: CalibrationHistogram = {
        total: 2,
        withProbability: 2,
        withConfidence: 1,
        probabilityBins: [{ label: '0.8-1.0', start: 0.8, end: 1, total: 2, expectedPositive: 2, expectedNegative: 0 }],
        confidenceBins: [{ label: '0.8-1.0', start: 0.8, end: 1, total: 1, expectedPositive: 1, expectedNegative: 0 }],
        byModel: { 'jev-1.16.0': 2 },
    };
    const populatedHist = calibrationHistogramView(sampleHist) as unknown as MiniElement;
    assert.ok(populatedHist.textContent.includes('2 labeled calibration samples'));
    assert.ok(populatedHist.textContent.includes('jev-1.16.0 (2)'));
});
