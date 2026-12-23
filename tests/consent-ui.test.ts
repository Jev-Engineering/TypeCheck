import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setButtonErrorHandler } from '../activity/src/dom.js';
import { settingsPage } from '../activity/src/pages/settings.js';
import { resetAppState, state } from '../activity/src/state.js';
import {
    DATA_USE_NOTICE_VERSION,
    DATA_USE_SETTING_KEYS,
    dataUseChoices,
    type DataUseConsentKey,
} from '../shared/data-use.js';
import { CAPABILITIES, DEFAULT_SETTINGS, type MemberInfo, type Settings } from '../shared/domain.js';

const GUILD = '100000000000000001';
const EARLIER = '2026-10-17.1';

/** Just enough DOM for the Settings page. Unknown members stay undefined so that new needs fail loudly. */
class FakeNode {
    parent: FakeElement | null = null;
    text = '';
    get textContent(): string { return this.text; }
}
class FakeElement extends FakeNode {
    [key: string]: any;
    nodes: FakeNode[] = [];
    attributes = new Map<string, string>();
    dataset: Record<string, string> = {};
    handlers = new Map<string, ((event: any) => void)[]>();
    className = '';
    hidden = false;
    checked = false;
    disabled = false;
    multiple = false;
    selected = false;
    required = false;
    type = ''; name = ''; value = ''; placeholder = ''; min = ''; max = ''; step = ''; accept = ''; autocomplete = '';
    constructor(readonly tag: string) { super(); }
    override get textContent(): string { return this.nodes.map(n => n.textContent).join(''); }
    override set textContent(value: string) { this.replaceChildren(value); }
    get isConnected(): boolean { return this === body || (this.parent?.isConnected ?? false); }
    get options(): FakeElement[] { return this.find(e => e.tag === 'option'); }
    get selectedOptions(): FakeElement[] { return this.options.filter(o => o.selected); }
    setAttribute(key: string, value: string) { this.attributes.set(key, value); }
    getAttribute(key: string) { return this.attributes.get(key) ?? null; }
    removeAttribute(key: string) { this.attributes.delete(key); }
    append(...added: (FakeNode | string)[]) {
        for (const item of added) {
            const node = typeof item === 'string' ? Object.assign(new FakeNode(), { text: item }) : item;
            if (node.parent)
                node.parent.nodes = node.parent.nodes.filter(n => n !== node);
            node.parent = this;
            this.nodes.push(node);
        }
    }
    prepend(...added: (FakeNode | string)[]) {
        const rest = this.nodes;
        this.nodes = [];
        this.append(...added);
        this.nodes.push(...rest);
    }
    replaceChildren(...added: (FakeNode | string)[]) {
        for (const node of this.nodes)
            node.parent = null;
        this.nodes = [];
        this.append(...added);
    }
    addEventListener(type: string, handler: (event: any) => void) { this.handlers.set(type, [...(this.handlers.get(type) ?? []), handler]); }
    click() {
        const event = { type: 'click', prevented: false, preventDefault() { this.prevented = true; } };
        if (!this.disabled)
            this.handlers.get('click')?.forEach(handler => handler(event));
        return event;
    }
    focus() { focused = this; }
    find(match: (e: FakeElement) => boolean): FakeElement[] {
        return this.nodes.flatMap(n => n instanceof FakeElement ? [...(match(n) ? [n] : []), ...n.find(match)] : []);
    }
}
let body = new FakeElement('body');
let focused: FakeElement | null = null;

interface Server {
    value: Settings;
    revision: number;
    puts: any[];
    refuse: { status: number; error: string } | null;
}

async function open(t: TestContext, saved: Partial<Settings> = {}, member: Partial<MemberInfo> = { administrator: true }) {
    const globals = { document: globalThis.document, Node: globalThis.Node, fetch: globalThis.fetch };
    t.after(() => { Object.assign(globalThis, globals); resetAppState(); setButtonErrorHandler(() => {}); });
    body = new FakeElement('body');
    focused = null;
    const server: Server = { value: { ...DEFAULT_SETTINGS, ...saved }, revision: 7, puts: [], refuse: null };
    const errors: unknown[] = [];
    setButtonErrorHandler(error => errors.push(error));
    Object.assign(globalThis, {
        Node: FakeNode,
        document: {
            createElement: (tag: string) => new FakeElement(tag),
            createTextNode: (text: string) => Object.assign(new FakeNode(), { text }),
        },
        fetch: async (url: string, init?: RequestInit) => {
            if (url.endsWith('/meta'))
                return Response.json({ name: 'Synthetic', roles: [], channels: [] });
            if (url.endsWith('/credentials'))
                return Response.json({ configured: false, status: 'missing', validatedAt: null, lastError: null, revision: 0 });
            assert.ok(url.endsWith(`/api/g/${GUILD}/settings`), url);
            if (init?.method === 'PUT') {
                const put = JSON.parse(String(init.body));
                server.puts.push(put);
                if (server.refuse)
                    return Response.json({ error: server.refuse.error }, { status: server.refuse.status });
                server.value = { ...server.value, ...put.value };
                for (const [consent, notice] of [['typesafeReviewConsent', 'typesafeReviewNotice'], ['completeTechTrainingConsent', 'completeTechTrainingNotice']] as const)
                    if (consent in put.value)
                        server.value[notice] = put.value[consent] ? put.noticeVersion : null;
                server.revision++;
            }
            return Response.json({ value: server.value, revision: server.revision });
        },
    });
    resetAppState();
    state.guild = GUILD;
    state.session = 'synthetic';
    state.authority = { userId: '100000000000000011', guildId: GUILD, owner: false, administrator: false, manageGuild: true, roles: [], capabilities: [...CAPABILITIES], ...member };
    const status = new FakeElement('div');
    state.status = status as unknown as HTMLDivElement;
    const root = new FakeElement('main');
    body.append(status, root);
    let renders = 0;
    await settingsPage(root as unknown as HTMLElement, async () => { renders++; });
    const panel = () => root.find(e => e.tag === 'section' && e.find(c => c.tag === 'h2').some(c => c.textContent === 'Optional data use'))[0]!;
    return {
        server, errors, root, status, panel,
        renders: () => renders,
        box: (key: DataUseConsentKey) => panel().find(e => e.name === key)[0]!,
        button: (label: string) => root.find(e => e.tag === 'button' && e.textContent === label)[0],
        press: async (label: string) => {
            root.find(e => e.tag === 'button' && e.textContent === label)[0]!.click();
            await new Promise(resolve => setTimeout(resolve, 5));
        },
    };
}
const current = (review: boolean, training: boolean, notice = DATA_USE_NOTICE_VERSION): Partial<Settings> => ({
    typesafeReviewConsent: review, typesafeReviewNotice: review ? notice : null,
    completeTechTrainingConsent: training, completeTechTrainingNotice: training ? notice : null,
});

test('the panel starts with both choices off and states purpose, limits, notice and withdrawal', async t => {
    const ui = await open(t);
    assert.equal(ui.box('typesafeReviewConsent').checked, false);
    assert.equal(ui.box('completeTechTrainingConsent').checked, false);
    const text = ui.panel().textContent;
    for (const required of [
        'not used for training', 'no training collection, export or pipeline', 'moderation works the same without them',
        'cannot change or check', 'entire organization', 'does not override', 'authority to share', 'members’ own rights or consent',
        'To withdraw, uncheck a choice and save', 'cannot undo earlier processing', DATA_USE_NOTICE_VERSION,
    ])
        assert.ok(text.includes(required), required);
    const links = ui.panel().find(e => e.tag === 'a').map(e => e.getAttribute('href')!);
    assert.ok(links.some(href => href.endsWith('/privacy#optional-data-use')));
    // Every checkbox sits inside its own label, so its accessible name is its purpose.
    for (const key of ['typesafeReviewConsent', 'completeTechTrainingConsent'] as const)
        assert.equal(ui.box(key).parent!.tag, 'label');
    assert.equal(ui.button('Withdraw all data-use permission'), undefined);
});

test('saving sends only the changed choice with the displayed notice, and keeps unsaved edits elsewhere', async t => {
    const ui = await open(t);
    const other = ui.root.find(e => e.tag === 'input' && e.parent!.textContent.startsWith('Inspect webhook messages'))[0]!;
    other.checked = true;
    ui.box('typesafeReviewConsent').checked = true;
    await ui.press('Save data-use choices');
    assert.deepEqual(ui.server.puts as unknown, [{ value: { typesafeReviewConsent: true }, revision: 7, noticeVersion: DATA_USE_NOTICE_VERSION }]);
    assert.equal(ui.renders(), 0);
    assert.equal(other.checked, true);
    assert.equal(ui.box('typesafeReviewConsent').checked, true);
    assert.equal(ui.box('completeTechTrainingConsent').checked, false);
    assert.match(ui.panel().textContent, new RegExp(`on, under notice ${DATA_USE_NOTICE_VERSION}`));
    assert.match(ui.status.textContent, /saved in TypeCheck.*TypeSafe’s own organization setting is managed separately/);
    assert.equal(ui.status.getAttribute('role'), 'status');
    assert.equal(focused, ui.status);

    // The other section then saves against the new revision and never carries data use.
    await ui.press('Save settings');
    assert.equal(ui.server.puts.length, 2);
    assert.equal(ui.server.puts[1].revision, 8);
    assert.equal(ui.server.puts[1].value.processWebhooks, true);
    assert.equal('noticeVersion' in ui.server.puts[1], false);
    for (const key of DATA_USE_SETTING_KEYS)
        assert.equal(key in ui.server.puts[1].value, false);
    assert.deepEqual(ui.errors, []);
});

test('either choice can be withdrawn alone, and both at once', async t => {
    const ui = await open(t, current(true, true));
    ui.box('typesafeReviewConsent').checked = false;
    await ui.press('Save data-use choices');
    assert.deepEqual(ui.server.puts[0].value, { typesafeReviewConsent: false });
    assert.equal(ui.box('completeTechTrainingConsent').checked, true);
    // An unsaved tick does not leak into the withdrawal.
    ui.box('typesafeReviewConsent').checked = true;
    await ui.press('Withdraw all data-use permission');
    assert.deepEqual(ui.server.puts[1].value, { completeTechTrainingConsent: false });
    assert.deepEqual(dataUseChoices(ui.server.value), dataUseChoices({}));
    assert.equal(ui.box('typesafeReviewConsent').checked, false);
    assert.match(ui.status.textContent, /All data-use permission withdrawn/);
    assert.equal(ui.button('Withdraw all data-use permission'), undefined);
    await ui.press('Save data-use choices');
    assert.equal(ui.server.puts.length, 2);
    assert.match(ui.status.textContent, /No data-use changes to save/);
});

test('a permission from an earlier notice shows as off and is cleared or renewed only by a save', async t => {
    const ui = await open(t, current(true, true, EARLIER));
    assert.equal(ui.box('typesafeReviewConsent').checked, false);
    assert.equal(ui.box('completeTechTrainingConsent').checked, false);
    assert.equal(ui.panel().textContent.split(`earlier notice (${EARLIER}), so it no longer counts`).length, 3);
    assert.equal(ui.server.puts.length, 0);
    ui.box('typesafeReviewConsent').checked = true;
    await ui.press('Save data-use choices');
    assert.deepEqual(ui.server.puts[0].value, { typesafeReviewConsent: true, completeTechTrainingConsent: false });
});

test('a refused save says why, keeps the saved state and does not claim success', async t => {
    for (const [status, error, expected] of [
        [409, 'revision_conflict', /Nothing was saved: this server’s settings changed.*Press Refresh/],
        [409, 'data_use_notice_conflict', /Nothing was saved: the data-use notice was updated.*Reload TypeCheck/],
        [403, 'owner_or_administrator_required', /Nothing was saved: only the server owner/],
    ] as const) {
        const ui = await open(t);
        ui.server.refuse = { status, error };
        ui.box('completeTechTrainingConsent').checked = true;
        await ui.press('Save data-use choices');
        assert.match(ui.status.textContent, expected);
        assert.equal(ui.status.getAttribute('role'), 'alert');
        assert.equal(focused, ui.status);
        assert.equal(state.settings!.revision, 7);
        assert.match(ui.panel().textContent, /Saved choice: off/);
        assert.deepEqual(ui.errors, []);
    }
    // Anything unexpected still reaches the shared error handler.
    const ui = await open(t);
    ui.server.refuse = { status: 500, error: 'internal_error' };
    ui.box('completeTechTrainingConsent').checked = true;
    await ui.press('Save data-use choices');
    assert.equal(ui.errors.length, 1);
});

test('Manage Server alone sees the choices read-only; owner and Administrator can edit', async t => {
    const manager = await open(t, current(true, false), {});
    assert.equal(manager.box('typesafeReviewConsent').checked, true);
    assert.equal(manager.box('typesafeReviewConsent').disabled, true);
    assert.equal(manager.box('completeTechTrainingConsent').disabled, true);
    assert.equal(manager.button('Save data-use choices'), undefined);
    assert.equal(manager.button('Withdraw all data-use permission'), undefined);
    assert.match(manager.panel().textContent, /Manage Server is not enough/);
    assert.ok(manager.button('Save settings'));
    for (const member of [{ owner: true }, { administrator: true }]) {
        const ui = await open(t, {}, member);
        assert.equal(ui.box('typesafeReviewConsent').disabled, false);
        assert.ok(ui.button('Save data-use choices'));
    }
    const delegated = await open(t, {}, { manageGuild: false, capabilities: ['channels.configure'] } as Partial<MemberInfo>);
    assert.equal(delegated.panel(), undefined);
});

test('inside Discord, notice and console links open through the Activity SDK', async t => {
    const ui = await open(t);
    const opened: string[] = [];
    state.browserDashboardUrl = 'https://typecheck.example/setup';
    state.sdk = { commands: { openExternalLink: async ({ url }: { url: string }) => { opened.push(url); } } } as unknown as typeof state.sdk;
    for (const link of ui.panel().find(e => e.tag === 'a'))
        assert.equal(link.click().prevented, true);
    assert.equal(opened.length, 2);
    assert.ok(opened.includes('https://console.typesafe.ai'));
});
