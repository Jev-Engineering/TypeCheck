import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { logsPage } from '../activity/src/pages/logs.js';
import { resetAppState, state } from '../activity/src/state.js';
import type { Capability } from '../shared/domain.js';

const GUILD = '100000000000000001';
const FILE_URL = `/api/g/${GUILD}/events/export`;

/** The few DOM features that logsPage uses. */
class El {
    children: (El | string)[] = [];
    parent: El | null = null;
    attributes = new Map<string, string>();
    dataset: Record<string, string> = {};
    listeners = new Map<string, ((event: unknown) => void)[]>();
    className = '';
    type = '';
    value = '';
    placeholder = '';
    disabled = false;
    hidden = false;
    constructor(readonly tag: string, readonly root = false) {}
    get isConnected(): boolean { return this.root || (this.parent?.isConnected ?? false); }
    get childNodes() { return this.children; }
    get textContent(): string { return this.children.map(c => (typeof c === 'string' ? c : c.textContent)).join(''); }
    set textContent(v: string) { this.children = v ? [v] : []; }
    append(...nodes: (El | string)[]) {
        for (const n of nodes) {
            if (n instanceof El) n.parent = this;
            this.children.push(n);
        }
    }
    replaceChildren(...nodes: (El | string)[]) {
        for (const c of this.children) if (c instanceof El) c.parent = null;
        this.children = [];
        this.append(...nodes);
    }
    setAttribute(k: string, v: string) { this.attributes.set(k, v); }
    getAttribute(k: string) { return this.attributes.get(k) ?? null; }
    removeAttribute(k: string) { this.attributes.delete(k); }
    addEventListener(type: string, fn: (event: unknown) => void) {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
    }
    click() { for (const fn of this.listeners.get('click') ?? []) fn({}); }
    find(tag: string): El[] {
        return this.children.flatMap(c => (c instanceof El ? [...(c.tag === tag ? [c] : []), ...c.find(tag)] : []));
    }
    button(label: string): El | undefined { return this.find('button').find(b => b.textContent === label); }
}

type Handler = (url: string) => Response | Promise<Response>;

async function openLogs(t: TestContext, exportHandler: Handler, capabilities: Capability[] = ['logs.view', 'logs.export']) {
    const saved: { name: string; text: Promise<string>; type: string }[] = [];
    const requests: string[] = [];
    const blobs: Blob[] = [];
    const g = globalThis as any;
    const original = { document: g.document, Node: g.Node, fetch: g.fetch, create: URL.createObjectURL, revoke: URL.revokeObjectURL };
    const status = new El('div', true);
    g.Node = El;
    g.document = {
        createElement: (tag: string) => {
            const el = new El(tag);
            if (tag === 'a') el.click = () => {
                const blob = blobs.at(-1)!;
                saved.push({ name: el.getAttribute('download')!, text: blob.text(), type: blob.type });
            };
            return el;
        },
        createTextNode: (v: string) => v,
        querySelectorAll: () => [],
    };
    g.fetch = async (url: string) => {
        requests.push(String(url));
        return String(url).startsWith(FILE_URL)
            ? exportHandler(String(url))
            : Response.json({ items: [], nextBefore: null, nextBeforeId: null, totalRetained: 0 });
    };
    URL.createObjectURL = blob => { blobs.push(blob as Blob); return 'blob:test'; };
    URL.revokeObjectURL = () => {};
    resetAppState();
    Object.assign(state, {
        guild: GUILD, session: 'session', status,
        authority: { capabilities, administrator: false, owner: false, roles: [] },
    });
    t.after(() => {
        resetAppState();
        Object.assign(g, { document: original.document, Node: original.Node, fetch: original.fetch });
        URL.createObjectURL = original.create;
        URL.revokeObjectURL = original.revoke;
    });
    const root = new El('main', true);
    await logsPage(root as unknown as HTMLElement);
    const press = async (label: string) => {
        const b = root.button(label) ?? assert.fail(`no button "${label}" in: ${root.textContent}`);
        b.click();
        await new Promise(resolve => setTimeout(resolve, 5));
    };
    const exportStatus = () => root.find('div').find(d => d.getAttribute('role') === 'status')?.textContent ?? '';
    return { root, press, saved, requests, status, exportStatus, exportRequests: () => requests.filter(u => u.startsWith(FILE_URL)) };
}

const tooLarge = () => Response.json({ error: 'export_requires_segments' }, { status: 413 });
const segment = (status: string, rows: number, nextCursor: string | null, totalRetained: number | null = null) =>
    Response.json({ status, rows, totalRetained, nextCursor, csv: `csv of ${rows}` });

test('an export that fits is one request and one file, as before', async t => {
    const page = await openLogs(t, () => new Response('whole log', { headers: { 'Content-Type': 'text/csv; charset=utf-8' } }));
    await page.press('Export events CSV');
    assert.deepEqual(page.exportRequests(), [FILE_URL]);
    assert.deepEqual(page.saved.map(s => s.name), ['typecheck-events.csv']);
    assert.equal(await page.saved[0]!.text, 'whole log');
    assert.equal(page.exportStatus(), '');
});

test('a larger log is saved in numbered parts, one request a click, and is complete only at the last', async t => {
    const page = await openLogs(t, url => {
        const cursor = new URL(url, 'http://localhost').searchParams.get('cursor');
        return cursor === null ? tooLarge()
            : cursor === 'start' ? segment('more', 50_000, 'c-1', 100_020)
            : cursor === 'c-1' ? segment('more', 50_000, 'c 2&x')
            : cursor === 'c 2&x' ? segment('last', 20, null)
            : assert.fail(cursor);
    });
    await page.press('Export events CSV');
    assert.deepEqual(page.exportRequests(), [FILE_URL, `${FILE_URL}?cursor=start`]);
    assert.match(page.exportStatus(), /Saved part 1: 50000 events so far of about 100020\. The export is not complete yet\./);
    await page.press('Save part 2');
    assert.match(page.exportStatus(), /Saved part 2: 100000 events so far of about 100020\. The export is not complete yet\./);
    await page.press('Save part 3');
    assert.equal(page.exportStatus(), 'Export complete: parts 1 to 3 together hold 100020 events.');
    assert.equal(page.exportRequests().length, 4);
    assert.deepEqual(page.saved.map(s => s.name), [1, 2, 3].map(n => `typecheck-events-part-${n}.csv`));
    assert.equal(await page.saved[2]!.text, 'csv of 20');
    assert.equal(page.saved[0]!.type, 'text/csv;charset=utf-8');
    assert.equal(page.status.textContent, '');
});

test('a failed part keeps its button, saves nothing and can be tried again', async t => {
    let fail = true;
    const page = await openLogs(t, url => {
        if (!url.includes('cursor')) return tooLarge();
        if (url.endsWith('start')) return segment('more', 10, 'next', 15);
        if (fail) return Response.json({ error: 'internal_error' }, { status: 500 });
        return segment('last', 5, null);
    });
    await page.press('Export events CSV');
    await page.press('Save part 2');
    assert.equal(page.saved.length, 1);
    assert.match(page.exportStatus(), /not complete yet/);
    assert.match(page.status.textContent, /internal error/);
    fail = false;
    await page.press('Save part 2');
    assert.equal(page.saved.length, 2);
    assert.equal(page.exportStatus(), 'Export complete: parts 1 to 2 together hold 15 events.');
});

test('a reviewed, repeated or unrecognized segment is never called complete', async t => {
    let reply = () => segment('changed', 7, null);
    const page = await openLogs(t, url => (url.includes('cursor') ? reply() : tooLarge()));
    await page.press('Export events CSV');
    assert.match(page.exportStatus(), /reviewed or deleted while the export ran and some may be missing\. Export again for a complete copy\./);
    assert.doesNotMatch(page.exportStatus(), /Export complete/);
    for (const bad of [
        () => segment('more', 7, 'start'),
        () => segment('more', 7, null),
        () => segment('surprise', 7, 'c-1'),
        () => Response.json({ status: 'last', rows: 7, nextCursor: null }),
    ]) {
        reply = bad;
        const before = page.saved.length;
        await page.press('Export events CSV');
        assert.equal(page.saved.length, before);
        assert.equal(page.exportStatus(), '');
        assert.match(page.status.textContent, /not the whole log/);
    }
});

test('a changed whole-file export is reported and saves nothing', async t => {
    const page = await openLogs(t, () => Response.json({ error: 'events_changed_during_export_try_again' }, { status: 409 }));
    await page.press('Export events CSV');
    assert.equal(page.saved.length, 0);
    assert.equal(page.exportRequests().length, 1);
    assert.match(page.status.textContent, /events changed during export try again/);
});

test('a new export discards a part still loading from the previous one', async t => {
    const waiting: ((r: Response) => void)[] = [];
    let starts = 0;
    const page = await openLogs(t, url => {
        if (!url.includes('cursor')) return tooLarge();
        if (url.endsWith('start')) return segment('more', 10 * ++starts, `next-${starts}`);
        return new Promise<Response>(resolve => waiting.push(resolve));
    });
    await page.press('Export events CSV');
    await page.press('Save part 2');
    await page.press('Export events CSV');
    waiting[0]!(segment('last', 5, null));
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.match(page.exportStatus(), /Saved part 1: 20 events so far\. The export is not complete yet\./);
    assert.equal(page.saved.length, 2);
});

test('people without the export permission see no export control', async t => {
    const page = await openLogs(t, () => assert.fail('no export request'), ['logs.view']);
    assert.equal(page.root.button('Export events CSV'), undefined);
    assert.ok(page.root.button('Search'));
});
