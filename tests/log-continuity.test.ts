import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { createHttp } from '../server/http.js';
import { MySqlStore } from '../server/mysql.js';
import type { MySqlPool } from '../server/mysql-pool.js';
import { PostgresStore } from '../server/postgres.js';
import {
    EXPORT_FILE_LIMITS,
    EXPORT_SEGMENT_LIMITS,
    readEventExport,
    type ExportLimits,
} from '../server/routes/logs.js';
import { csvCell } from '../server/security.js';
import type { LogPageQuery, SqlPool } from '../server/sql-store.js';
import type { PageResult } from '../server/store.js';
import { baseRecord, type Audit, type ModerationEvent, type RoleGrant } from '../shared/domain.js';
import { CHANNEL, fixture, G, G2, ROLE, USER } from './helpers.js';
import { MemoryStore } from './memory.js';

const ORIGIN = 'http://localhost:3000';
const HEADER = ['createdAt', 'channelId', 'userId', 'messageId', 'ruleId', 'intended', 'actual', 'reason', 'reviewStatus']
    .map(csvCell).join(',');
const NO_LIMIT: ExportLimits = { rows: 1e9, bytes: 1e9, ms: 60_000 };

function eventAt(n: number, at: string, guild = G, id: string = randomUUID()): ModerationEvent {
    return {
        ...baseRecord(guild, id), createdAt: at, updatedAt: at, messageId: String(500000000000000000n + BigInt(n)),
        channelId: CHANNEL, userId: USER, ruleId: null, intended: 'review', actual: 'suppressed', reason: `event ${n}`,
        matches: [], reviewStatus: 'open',
    };
}

const second = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 1000).toISOString();
const messageIds = (csv: Buffer | string) =>
    csv.toString().split('\r\n').slice(1).map(line => line.split(',')[3]!.slice(1, -1));

/** A log of `size` generated events, newest first, with `perSecond` events sharing each timestamp. */
class SyntheticLog {
    readonly queries: LogPageQuery[] = [];
    constructor(readonly size: number, readonly perSecond = 7) {}
    id(rank: number): string {
        return `00000000-0000-4000-8000-${String(this.size - rank).padStart(12, '0')}`;
    }
    at(rank: number): string {
        return second(Math.floor((this.size - 1 - rank) / this.perSecond));
    }
    pageRecords = async (kind: string, guild: string, query: LogPageQuery = {}): Promise<PageResult<any>> => {
        assert.equal(kind, 'events');
        assert.equal(guild, G);
        this.queries.push({ ...query });
        const start = query.beforeId ? this.size - Number(query.beforeId.slice(-12)) + 1 : 0;
        if (query.beforeId) assert.equal(query.before, this.at(start - 1));
        const end = Math.min(this.size, start + query.limit!);
        const items: ModerationEvent[] = [];
        for (let rank = start; rank < end; rank++) items.push(eventAt(rank, this.at(rank), G, this.id(rank)));
        return {
            items,
            nextBefore: end < this.size ? this.at(end - 1) : null,
            nextBeforeId: end < this.size ? this.id(end - 1) : null,
            totalRetained: query.countTotal === false ? Number.NaN : this.size,
        };
    };
    expected(): string[] {
        return Array.from({ length: this.size }, (_, rank) => String(500000000000000000n + BigInt(rank)));
    }
}

function syntheticStore(log: { pageRecords: unknown }): MemoryStore {
    return Object.assign(new MemoryStore(), { pageRecords: log.pageRecords });
}

async function memoryLog(events: ModerationEvent[]): Promise<MemoryStore> {
    const store = new MemoryStore();
    for (const e of events) await store.put('events', e, 0);
    return store;
}

/** Follows the cursor to the end and returns the message ID of every row in every segment. */
async function walk(store: MemoryStore, limits: ExportLimits, between?: (segment: number) => Promise<void>) {
    const ids: string[] = [];
    const statuses: string[] = [];
    let part = await readEventExport(store, G, null, limits);
    for (;;) {
        assert.equal(messageIds(part.csv).length, part.rows);
        ids.push(...messageIds(part.csv));
        statuses.push(part.status);
        if (!part.next) return { ids, statuses };
        assert.ok(statuses.length < 1000, 'the walk must end');
        await between?.(statuses.length);
        part = await readEventExport(store, G, part.next, limits);
    }
}

/**
 * A log with the two clocks of a real database: `at` is the SQL `updated_at` that orders pages, and the event's own
 * `updatedAt` comes from the application. Page order, cursors and totals follow `at`, as in SqlStore.
 */
class TwoClockLog {
    rows: { at: string; event: ModerationEvent }[];
    constructor(size: number) {
        this.rows = Array.from({ length: size }, (_, n) => ({ at: second(n), event: eventAt(n, second(n)) }));
    }
    /** Stores a review: the database stamps `at`, the application stamps `updatedAt`. */
    review(n: number, at: string, updatedAt: string) {
        const row = this.rows.find(r => r.event.messageId === eventAt(n, at).messageId)!;
        row.at = at;
        row.event = { ...row.event, revision: row.event.revision + 1, updatedAt, reviewStatus: 'confirmed' };
    }
    add(n: number, at: string) { this.rows.push({ at, event: eventAt(n, at) }); }
    remove(n: number) { this.rows = this.rows.filter(r => r.event.messageId !== eventAt(n, second(n)).messageId); }
    pageRecords = async (_kind: string, _guild: string, query: LogPageQuery = {}): Promise<PageResult<any>> => {
        const { before, beforeId } = query;
        const older = [...this.rows]
            .sort((a, b) => (a.at === b.at ? (a.event.id < b.event.id ? 1 : -1) : a.at < b.at ? 1 : -1))
            .filter(r => !before || r.at < before || (r.at === before && r.event.id < beforeId!));
        const page = older.slice(0, query.limit!);
        const more = older.length > page.length;
        return {
            items: page.map(r => structuredClone(r.event)),
            nextBefore: more ? page.at(-1)!.at : null,
            nextBeforeId: more ? page.at(-1)!.event.id : null,
            totalRetained: query.countTotal === false ? Number.NaN : this.rows.length,
        };
    };
}

async function setup(t: TestContext) {
    const f = await fixture(t);
    const config = {
        port: 3000, production: false, publicOrigin: ORIGIN, clientId: G, clientSecret: 'fake-secret', botToken: 'fake-token',
        databaseUrl: 'not-used', masterKey: 'not-used', objectDir: 'not-used', model: 'jev-1.14.0', apiOnly: true,
    };
    const server = createHttp(f.services, config);
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    t.after(() => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }));
    const request = async (path: string, session?: string, body?: unknown) => {
        const response = await fetch(base + path, {
            method: body === undefined ? 'GET' : 'POST',
            headers: {
                Origin: ORIGIN,
                ...(session ? { Authorization: `Bearer ${session}` } : {}),
                ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const raw = await response.text();
        let data: any = raw;
        try { data = JSON.parse(raw); } catch { /* CSV */ }
        return { status: response.status, headers: response.headers, raw, data };
    };
    const login = async (code = 'admin-code'): Promise<string> => {
        const { nonce } = (await request('/api/auth/start', undefined, {})).data;
        return (await request('/api/auth/exchange', undefined, { code, nonce, guildId: G })).data.sessionToken;
    };
    const grant = async (capabilities: RoleGrant['capabilities']) => {
        const old = (await f.store.all<RoleGrant>('grants', G))[0];
        await f.store.put('grants', {
            ...(old ?? baseRecord(G, randomUUID())), revision: (old?.revision ?? 0) + 1, roleId: ROLE, capabilities,
        }, old?.revision ?? 0);
    };
    const exports = async () =>
        (await f.store.all<Audit>('audit', G)).filter(a => a.event === 'logs.exported').map(a => a.detail);
    return { ...f, base, request, login, grant, exports, path: `/api/g/${G}/events/export` };
}

test('small CSV export keeps its bytes, headers and audit row count', async t => {
    const f = await setup(t);
    const session = await f.login();
    const empty = await f.request(f.path, session);
    assert.equal(empty.status, 200);
    assert.equal(empty.raw, HEADER);

    const older = { ...eventAt(1, second(1)), reason: '=HYPERLINK("bad")' };
    const newer = { ...eventAt(2, second(2)), reason: 'plain, with "quotes"\r\nand a line' };
    await f.store.put('events', older, 0);
    await f.store.put('events', newer, 0);
    await f.store.put('events', eventAt(3, second(3), G2), 0);
    const r = await f.request(f.path, session);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'text/csv; charset=utf-8');
    assert.equal(r.headers.get('content-disposition'), 'attachment; filename="typecheck-events.csv"');
    const line = (e: ModerationEvent) =>
        [e.createdAt, e.channelId, e.userId, e.messageId, e.ruleId, e.intended, e.actual, e.reason, e.reviewStatus].map(csvCell).join(',');
    assert.equal(r.raw, [HEADER, line(newer), line(older)].join('\r\n'));
    assert.ok(r.raw.includes(`"'=HYPERLINK(""bad"")"`));
    assert.deepEqual((await f.exports()).sort((a, b) => Number(a.rows) - Number(b.rows)), [
        { rows: 0, status: 'complete' },
        { rows: 2, status: 'complete' },
    ]);
});

test('whole-file export is complete at exactly 100,000 events and refuses one more before reading the log', async t => {
    const f = await setup(t);
    const session = await f.login();
    const full = new SyntheticLog(EXPORT_FILE_LIMITS.rows);
    Object.assign(f.store, { pageRecords: full.pageRecords });
    const r = await f.request(f.path, session);
    assert.equal(r.status, 200);
    assert.deepEqual(messageIds(r.raw), full.expected());
    assert.equal(full.queries.filter(q => q.countTotal !== false).length, 1, 'the log is counted once');

    const over = new SyntheticLog(EXPORT_FILE_LIMITS.rows + 1);
    Object.assign(f.store, { pageRecords: over.pageRecords });
    const refused = await f.request(f.path, session);
    assert.equal(refused.status, 413);
    assert.equal(refused.data.error, 'export_requires_segments');
    assert.equal(refused.headers.get('content-disposition'), null);
    assert.equal(over.queries.length, 1);
    assert.deepEqual(await f.exports(), [{ rows: EXPORT_FILE_LIMITS.rows, status: 'complete' }]);
});

test('segmented HTTP export returns every event once and audits each segment as partial', async t => {
    const f = await setup(t);
    const session = await f.login();
    const log = new SyntheticLog(EXPORT_SEGMENT_LIMITS.rows * 2 + 1);
    Object.assign(f.store, { pageRecords: log.pageRecords });
    const ids: string[] = [];
    const seen: unknown[] = [];
    let cursor: string | null = 'start';
    while (cursor) {
        const r = await f.request(`${f.path}?cursor=${encodeURIComponent(cursor)}`, session);
        assert.equal(r.status, 200);
        assert.ok(r.data.csv.startsWith(HEADER + '\r\n'));
        ids.push(...messageIds(r.data.csv));
        seen.push([r.data.status, r.data.rows, r.data.totalRetained]);
        cursor = r.data.nextCursor;
    }
    assert.deepEqual(seen, [
        ['more', EXPORT_SEGMENT_LIMITS.rows, log.size],
        ['more', EXPORT_SEGMENT_LIMITS.rows, null],
        ['last', 1, null],
    ]);
    assert.deepEqual(ids, log.expected());
    const details = await f.exports();
    assert.deepEqual(details.map(d => d.status).sort(), ['last', 'more', 'more']);
    assert.equal(details.filter(d => 'after' in d).length, 2);
});

test('segments cover every row at each size edge, including ties across pages and segments', async () => {
    const limits = { ...NO_LIMIT, rows: 200 };
    for (const [size, statuses] of [
        [0, ['complete']],
        [1, ['complete']],
        [100, ['complete']],
        [101, ['complete']],
        [200, ['complete']],
        [201, ['more', 'last']],
        [400, ['more', 'last']],
        [401, ['more', 'more', 'last']],
    ] as const) {
        const log = new SyntheticLog(size, 1000);
        const result = await walk(syntheticStore(log), limits);
        assert.deepEqual(result.ids, log.expected(), `${size} events`);
        assert.deepEqual(result.statuses, statuses, `${size} events`);
        assert.equal(log.queries.filter(q => q.countTotal !== false).length, 1);
    }

    // The same through the store's own ordering, with 230 events in one millisecond and a segment that is not whole pages.
    const events = Array.from({ length: 330 }, (_, n) => eventAt(n, second(n < 230 ? 5 : n)));
    const store = await memoryLog(events);
    const expected = [...events]
        .sort((a, b) => (a.updatedAt === b.updatedAt ? (a.id < b.id ? 1 : -1) : a.updatedAt < b.updatedAt ? 1 : -1))
        .map(e => e.messageId);
    for (const rows of [1, 99, 150, 330]) {
        assert.deepEqual((await walk(store, { ...NO_LIMIT, rows })).ids, expected, `segments of ${rows}`);
    }
});

test('byte and time limits end a segment at a page, never the export', async () => {
    const log = new SyntheticLog(350);
    for (const limits of [{ ...NO_LIMIT, bytes: 1 }, { ...NO_LIMIT, ms: 0 }]) {
        const result = await walk(syntheticStore(log), limits);
        assert.deepEqual(result.ids, log.expected());
        assert.deepEqual(result.statuses, ['more', 'more', 'more', 'last']);
        await assert.rejects(
            readEventExport(syntheticStore(log), G, null, limits, { wholeOnly: true }),
            /export_requires_segments/,
        );
    }
});

test('a repeated, looping or incomplete store cursor fails the export instead of ending it', async t => {
    const at = second(9);
    const [low, high] = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'];
    const page = (nextBefore: string, nextBeforeId: string | null) =>
        ({ items: [eventAt(1, at)], nextBefore, nextBeforeId, totalRetained: 3 });
    const cases = {
        repeated: [page(at, high), page(at, high)],
        looping: [page(at, high), page(at, low), page(at, high)],
        newer: [page(at, high), page(second(10), low)],
        'same time, other precision': [page('2026-01-01T00:00:09.5Z', high), page('2026-01-01T00:00:09.500000Z', high)],
        'no id': [page(at, null)],
    };
    for (const [name, pages] of Object.entries(cases)) {
        let n = 0;
        const store = syntheticStore({ pageRecords: async () => pages[n++] ?? assert.fail(name) });
        await assert.rejects(readEventExport(store, G, null, NO_LIMIT), /export_cursor_stalled/, name);
    }

    // Over HTTP the person gets an error, not a short file, and nothing is audited as exported.
    const f = await setup(t);
    const session = await f.login();
    Object.assign(f.store, { pageRecords: async () => page(at, high) });
    for (const path of [f.path, `${f.path}?cursor=start`]) {
        const r = await f.request(path, session);
        assert.equal(r.status, 500);
        assert.equal(r.data.error, 'export_cursor_stalled');
    }
    assert.deepEqual(await f.exports(), []);
});

test('a failure partway sends an error with no CSV and no export audit', async t => {
    const f = await setup(t);
    const session = await f.login();
    const log = new SyntheticLog(500);
    Object.assign(f.store, {
        pageRecords: async (kind: string, guild: string, query: LogPageQuery) => {
            if (log.queries.length === 3) throw new Error('connection lost');
            return log.pageRecords(kind, guild, query);
        },
    });
    const r = await f.request(f.path, session);
    assert.equal(r.status, 500);
    assert.equal(r.data.error, 'internal_error');
    assert.match(r.headers.get('content-type')!, /application\/json/);
    assert.equal(r.headers.get('content-disposition'), null);
    assert.deepEqual(await f.exports(), []);

    // An export that cannot be audited is not delivered either.
    Object.assign(f.store, { pageRecords: new SyntheticLog(5).pageRecords });
    f.services.audit = async () => { throw new Error('audit unavailable'); };
    assert.equal((await f.request(f.path, session)).status, 500);
});

test('an export stops reading when the client has gone', async () => {
    const log = new SyntheticLog(1000);
    const closed = () => log.queries.length >= 2;
    await assert.rejects(readEventExport(syntheticStore(log), G, null, NO_LIMIT, { closed }), /export_cancelled/);
    assert.equal(log.queries.length, 2);
});

test('additions during an export stay out, and a deletion or review of an unread event is reported', async () => {
    const make = () => Array.from({ length: 450 }, (_, n) => eventAt(n, second(n)));
    const limits = { ...NO_LIMIT, rows: 150 };
    const newestFirst = (events: ModerationEvent[]) => events.map(e => e.messageId).reverse();

    const events = make();
    const store = await memoryLog(events);
    const quiet = await walk(store, limits, async segment => {
        if (segment !== 1) return;
        await store.put('events', eventAt(9001, second(9001)), 0);
        // Already sent, so the export still holds everything it counted.
        await store.remove('events', G, events[440]!.id, 1);
    });
    assert.deepEqual(quiet.ids, newestFirst(events));
    assert.deepEqual(quiet.statuses, ['more', 'more', 'last']);

    const kept = make();
    const pruned = await memoryLog(kept);
    const short = await walk(pruned, limits, async segment => {
        if (segment === 1) await pruned.remove('events', G, kept[10]!.id, 1);
    });
    assert.deepEqual(short.ids, newestFirst(kept.filter((_, n) => n !== 10)));
    assert.deepEqual(short.statuses, ['more', 'more', 'changed']);

    // A review moves an event to the top, past the cursor. Here it was not read yet, so the export misses it.
    const again = make();
    const reviewed = await memoryLog(again);
    const review = { ...again[10]!, revision: 2, updatedAt: second(9002), reviewStatus: 'confirmed' as const };
    const missed = await walk(reviewed, limits, async segment => {
        if (segment === 1) await reviewed.put('events', review, 1);
    });
    assert.equal(missed.ids.includes(again[10]!.messageId), false);
    assert.deepEqual(missed.statuses, ['more', 'more', 'changed']);

    // The same review made before the export starts is ordinary data.
    assert.equal((await walk(reviewed, limits)).statuses.at(-1), 'last');
});

test('the count finds a missed event that no clock comparison can', async () => {
    const newest = second(449), limits = { ...NO_LIMIT, rows: 150 };
    const hour = 3600;
    const cases: Record<string, { change: (log: TwoClockLog) => void; missing?: number; extra?: number }> = {
        // The review carries exactly the newest `updatedAt` of the first page, so it does not look newer.
        'review in the same millisecond': { change: log => log.review(10, newest, newest), missing: 10 },
        'review from an application clock one hour slow': {
            change: log => log.review(10, second(500), second(500 - hour)), missing: 10,
        },
        'review of an event whose creation time is ahead': {
            change: log => {
                log.rows[10]!.event.createdAt = second(500 + hour);
                log.review(10, second(500), second(501));
            },
            missing: 10,
        },
        'deletion of an unread event': { change: log => log.remove(10), missing: 10 },
        'late commit below the cursor': { change: log => log.add(9001, second(5)), extra: 9001 },
    };
    for (const [name, { change, missing, extra }] of Object.entries(cases)) {
        // After the first and after the second segment: the total and the running count must survive each cursor.
        for (const when of [1, 2]) {
            const log = new TwoClockLog(450);
            const result = await walk(syntheticStore(log), limits, async segment => { if (segment === when) change(log); });
            assert.equal(result.statuses.at(-1), 'changed', `${name} after segment ${when}`);
            assert.equal(result.ids.length, 450 + (extra ? 1 : -1), name);
            if (missing !== undefined) assert.ok(!result.ids.includes(eventAt(missing, newest).messageId), name);
            assert.equal(new Set(result.ids).size, result.ids.length, name);
        }
    }

    // The same clocks without a lost event are not reported: a review of an event that was already sent.
    const sent = new TwoClockLog(450);
    const result = await walk(syntheticStore(sent), limits, async segment => {
        if (segment === 1) sent.review(440, second(500), second(500 - hour));
    });
    assert.deepEqual([result.ids.length, result.statuses.at(-1)], [450, 'last']);
});

test('a count that disagrees with one page or with any page of the plain file is refused with 409', async t => {
    const f = await setup(t);
    const session = await f.login();
    const small = new TwoClockLog(5);
    Object.assign(f.store, {
        pageRecords: async (...args: Parameters<TwoClockLog['pageRecords']>) =>
            ({ ...await small.pageRecords(...args), totalRetained: 6 }),
    });
    assert.equal((await f.request(f.path, session)).status, 409);
    assert.equal((await f.request(`${f.path}?cursor=start`, session)).data.status, 'changed');

    for (const change of [
        (log: TwoClockLog) => log.review(10, second(500), second(100)),
        (log: TwoClockLog) => log.review(10, second(249), second(249)),
        (log: TwoClockLog) => log.remove(10),
    ]) {
        const log = new TwoClockLog(250);
        let pages = 0;
        Object.assign(f.store, {
            pageRecords: async (...args: Parameters<TwoClockLog['pageRecords']>) => {
                if (++pages === 2) change(log);
                return log.pageRecords(...args);
            },
        });
        const r = await f.request(f.path, session);
        assert.equal(r.status, 409);
        assert.equal(r.data.error, 'events_changed_during_export_try_again');
        assert.equal(r.headers.get('content-disposition'), null);
        assert.equal((await f.request(f.path, session)).status, 200, 'an undisturbed retry is complete');
    }
    assert.deepEqual((await f.exports()).map(d => d.status).sort(), ['changed', 'complete', 'complete', 'complete']);
});

test('the whole-file export refuses a copy that a review made uncertain', async t => {
    const f = await setup(t);
    const session = await f.login();
    const events = Array.from({ length: 250 }, (_, n) => eventAt(n, second(n)));
    for (const e of events) await f.store.put('events', e, 0);
    const read = f.store.pageRecords.bind(f.store);
    let pages = 0;
    Object.assign(f.store, {
        pageRecords: async (...args: Parameters<typeof read>) => {
            if (++pages === 2)
                await f.store.put('events', { ...events[0]!, revision: 2, updatedAt: second(9000) }, 1);
            return read(...args);
        },
    });
    const r = await f.request(f.path, session);
    assert.equal(r.status, 409);
    assert.equal(r.data.error, 'events_changed_during_export_try_again');
    assert.deepEqual(await f.exports(), []);
    const retry = await f.request(f.path, session);
    assert.equal(retry.status, 200);
    assert.equal(messageIds(retry.raw).length, 250);
});

test('a continuation cursor is validated, bound to its guild and authorized on every segment', async t => {
    const f = await setup(t);
    const admin = await f.login();
    const log = new SyntheticLog(EXPORT_SEGMENT_LIMITS.rows + 5);
    Object.assign(f.store, { pageRecords: log.pageRecords });
    const token: string = (await f.request(`${f.path}?cursor=start`, admin)).data.nextCursor;
    const fields: unknown[] = JSON.parse(Buffer.from(token, 'base64url').toString());
    assert.deepEqual(fields.slice(5), [log.size, EXPORT_SEGMENT_LIMITS.rows], 'the starting total and the events sent so far');
    const forge = (index: number, value: unknown) =>
        Buffer.from(JSON.stringify(fields.map((v, i) => (i === index ? value : v)))).toString('base64url');
    const reads = log.queries.length;
    for (const bad of [
        '', 'x', '!!', 'a'.repeat(600), Buffer.from('{}').toString('base64url'), Buffer.from('[]').toString('base64url'),
        Buffer.from(JSON.stringify(['events-export-1', ...fields.slice(1, 5)])).toString('base64url'),
        forge(0, 'events-export-1'), forge(5, null), forge(5, -1), forge(5, 1.5), forge(5, '9'), forge(6, null), forge(6, 2 ** 53),
        Buffer.from(JSON.stringify([...fields, 1])).toString('base64url'), forge(1, G2), forge(2, 'yesterday'), forge(2, '2026-02-30T00:00:00.000Z'), forge(2, ''),
        forge(3, "1' OR '1'='1"), forge(3, ''), forge(4, 'soon'), forge(4, 5),
    ]) {
        const r = await f.request(`${f.path}?cursor=${encodeURIComponent(bad)}`, admin);
        assert.equal(r.status, 400, bad);
        assert.equal(r.data.error, 'invalid_cursor', bad);
    }
    for (const query of ['q=needle', 'limit=5', `cursor=start&cursor=${token}`]) {
        const r = await f.request(`${f.path}?${query}`, admin);
        assert.equal(r.status, 400, query);
        assert.equal(r.data.error, 'invalid_export_parameter', query);
    }
    assert.equal(log.queries.length, reads, 'refused requests read nothing');
    assert.equal((await f.request(`/api/g/${G2}/events/export?cursor=${token}`, admin)).status, 403);
    assert.equal((await f.request(`${f.path}?cursor=${token}`)).status, 401);

    await f.grant(['logs.view', 'logs.export']);
    const moderator = await f.login('moderator-code');
    assert.equal((await f.request(`${f.path}?cursor=${token}`, moderator)).data.status, 'last');
    await f.grant(['logs.view']);
    assert.equal((await f.request(`${f.path}?cursor=${token}`, moderator)).status, 403);
    await f.grant(['logs.export']);
    assert.equal((await f.request(`${f.path}?cursor=${token}`, moderator)).status, 403);
});

test('SQL pages bound the index range, keep the tuple test and count only when asked', async () => {
    const at = '2026-06-01T12:00:00.123456Z', id = randomUUID();
    const calls: { sql: string; values?: unknown[] }[] = [];
    const pool = { query: async (sql: string, values?: unknown[]) => { calls.push({ sql, values }); return { rows: [], rowCount: 0 }; } };

    const pg = new PostgresStore(pool as unknown as SqlPool);
    const uncounted: LogPageQuery = { before: at, beforeId: id, q: 'Needle', countTotal: false };
    assert.ok(Number.isNaN((await pg.pageRecords('events', G, uncounted)).totalRetained));
    assert.equal(calls.length, 1);
    assert.match(calls[0]!.sql, /WHERE guild_id=\$1 AND updated_at<=\$2::timestamptz AND \(updated_at<\$3::timestamptz OR \(updated_at=\$4::timestamptz AND id<\$5::uuid\)\) AND STRPOS/);
    assert.deepEqual(calls[0]!.values, [G, at, at, at, id, 'needle']);
    // An `AS id` alias would sort by text and the database collation instead of by the UUID the cursor compares.
    assert.doesNotMatch(calls[0]!.sql, /AS id\b/);

    calls.length = 0;
    assert.equal((await pg.pageRecords('events', G)).totalRetained, 0);
    assert.deepEqual(calls.map(c => c.sql.includes('COUNT(*)')), [false, true]);

    calls.length = 0;
    await pg.pageActions(G, { before: at, beforeId: '200000000000000002:user' });
    assert.match(calls[0]!.sql, /created_at<=\$2::timestamptz AND \(created_at<\$3::timestamptz OR \(created_at=\$4::timestamptz AND \(message_id<\$5 OR \(message_id=\$6 AND slot<\$7\)\)\)\)/);
    assert.deepEqual(calls[0]!.values, [G, at, at, at, '200000000000000002', '200000000000000002', 'user']);

    for (const before of ['2026-02-30T00:00:00Z', '2026-01-01T24:00:00Z', '0000-01-01T00:00:00Z'])
        await assert.rejects(() => pg.pageRecords('events', G, { before }), /invalid_cursor/);
});

test('MySQL export pages sort a window from the index and fall back when it comes back short', async () => {
    const at = '2026-06-01T12:00:00.123Z', floor = new Date('2026-06-01T11:59:00.000Z');
    const row = (n: number) => ({ id: randomUUID(), data: eventAt(n, at), cursor_at: new Date(at) });
    const run = async (query: LogPageQuery, windowRows: number, hasFloor = true) => {
        const calls: { sql: string; values: unknown[] }[] = [];
        const pool = {
            query: async (sql: string, values: unknown[] = []) => {
                calls.push({ sql, values });
                const rows = sql.includes('COUNT(*)') ? [{ n: 9 }]
                    : sql.includes('OFFSET') ? (hasFloor ? [{ cursor_at: floor }] : [])
                    : Array.from({ length: sql.includes('updated_at>=?') ? windowRows : 3 }, (_, n) => row(n));
                return { rows, rowCount: rows.length };
            },
        };
        const page = await new MySqlStore(pool as unknown as MySqlPool).pageRecords('events', G, { ...query, limit: 2 });
        return { calls, page };
    };
    const cursor = { before: at, beforeId: randomUUID() };

    const windowed = await run({ ...cursor, countTotal: false }, 3);
    assert.equal(windowed.calls.length, 2);
    assert.match(windowed.calls[0]!.sql, /^SELECT updated_at AS cursor_at FROM moderation_events WHERE .* ORDER BY updated_at DESC LIMIT 1 OFFSET 2$/);
    assert.match(windowed.calls[1]!.sql, /AND updated_at>=\? ORDER BY updated_at DESC,id DESC LIMIT 3$/);
    assert.equal(windowed.calls[1]!.values.at(-1), '2026-06-01 11:59:00.000');
    assert.equal(windowed.page.items.length, 2);
    assert.ok(windowed.page.nextBefore);

    // Rows left the window between the two reads: ending here would silently cut the export short.
    const short = await run({ ...cursor, countTotal: false }, 2);
    assert.equal(short.calls.length, 3);
    assert.doesNotMatch(short.calls[2]!.sql, /updated_at>=/);
    assert.ok(short.page.nextBefore);

    assert.equal((await run({ ...cursor, countTotal: false }, 3, false)).calls.length, 2);
    // Lists and searches keep their single SELECT.
    assert.deepEqual((await run(cursor, 3)).calls.map(c => /OFFSET|>=/.test(c.sql)), [false, false]);
    assert.equal((await run({ ...cursor, q: 'x', countTotal: false }, 3)).calls.length, 1);
});
