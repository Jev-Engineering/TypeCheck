/**
 * Log paging, search and CSV export against a real PostgreSQL or MySQL database.
 * Needs ALLOW_DATABASE_TESTS=true and a TEST_DATABASE_URL for the disposable loopback database `guard_test`.
 * Writes only to two new synthetic guilds, and removes both on success and on failure.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { migrateDatabase, openDatabase } from '../dist/server/database.js';
import { EXPORT_FILE_LIMITS, readEventExport } from '../dist/server/routes/logs.js';

// Every check here runs before a connection is opened.
assert.equal(process.env.ALLOW_DATABASE_TESTS, 'true', 'Set ALLOW_DATABASE_TESTS=true for a disposable test database.');
assert.ok(process.env.TEST_DATABASE_URL, 'TEST_DATABASE_URL is required; DATABASE_URL is deliberately not used.');
const url = new URL(process.env.TEST_DATABASE_URL);
assert.ok(['postgres:', 'postgresql:', 'mysql:'].includes(url.protocol), 'Only PostgreSQL and MySQL are supported.');
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'Only a loopback TEST_DATABASE_URL is allowed.');
assert.equal(url.pathname, '/guard_test', 'Only the disposable database guard_test is allowed.');
// A PostgreSQL URL option such as ?host= can replace the host checked above.
assert.ok(!url.search && !url.hash, 'TEST_DATABASE_URL options are not allowed.');

const EVENTS = 20_000;
const PAGE = 100;
const base = Date.UTC(2026, 0, 1);
const { pool, store, kind } = await openDatabase(url.href);
const mysql = kind === 'mysql';
const stamp = String(Date.now());
const guild = stamp + '51', other = stamp + '52';
const run = (sql, values = []) => {
    let n = 0;
    return pool.query(mysql ? sql : sql.replace(/\?/g, () => `$${++n}`), values);
};
const dbTime = iso => (mysql ? iso.replace('T', ' ').slice(0, 23) : iso);

// Positions are { at, id }, newest first with the id breaking ties, as the store orders them.
const newestFirst = (a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : a.id < b.id ? 1 : -1);

function event(g, n, at, reason = `event-${n}`) {
    const id = randomUUID(), createdAt = at.slice(0, 23) + 'Z';
    return {
        at, id, messageId: String(600000000000000000n + BigInt(n)),
        data: {
            id, guildId: g, revision: 1, createdAt, updatedAt: createdAt, messageId: String(600000000000000000n + BigInt(n)),
            channelId: '123456789012345678', userId: '345678912345678912', ruleId: null, intended: 'review',
            actual: n % 2 ? 'review:success' : 'review:suppressed', reason, matches: [], reviewStatus: 'open',
        },
    };
}

async function insertEvents(g, events) {
    for (let i = 0; i < events.length; i += 500) {
        const batch = events.slice(i, i + 500);
        await run(
            `INSERT INTO moderation_events(guild_id,id,data,revision,updated_at) VALUES ${batch.map(() => '(?,?,?,?,?)').join(',')}`,
            batch.flatMap(e => [g, e.id, mysql ? JSON.stringify(e.data) : e.data, 1, dbTime(e.at)]),
        );
    }
}

const messageIds = csv => csv.toString('utf8').split('\r\n').slice(1).map(line => line.split(',')[3].slice(1, -1));

/** Runs `work` and returns its result with every statement the store sent to the pool. */
async function traced(work) {
    const statements = [], query = pool.query;
    pool.query = (sql, values, options) => {
        statements.push({ sql, values });
        return query(sql, values, options);
    };
    const started = performance.now();
    try {
        const result = await work();
        return { result, statements, ms: performance.now() - started };
    } finally {
        pool.query = query;
    }
}

function scannedRows(plan) {
    const own = plan['Relation Name'] === 'moderation_events'
        ? (plan['Actual Rows'] + (plan['Rows Removed by Filter'] ?? 0)) * plan['Actual Loops'] : 0;
    return own + (plan.Plans ?? []).reduce((sum, child) => sum + scannedRows(child), 0);
}

/** Prints the measured plan of a statement the store really sent. Returns the event rows read, on PostgreSQL only. */
async function explain(label, { sql, values }) {
    const rows = (await pool.query((mysql ? 'EXPLAIN ANALYZE ' : 'EXPLAIN (ANALYZE, BUFFERS) ') + sql, values)).rows;
    console.log(`${kind} plan: ${label}\n${rows.map(r => Object.values(r)[0]).join('\n')}`);
    if (mysql) return null;
    const json = (await pool.query('EXPLAIN (ANALYZE, FORMAT JSON) ' + sql, values)).rows[0]['QUERY PLAN'];
    return scannedRows(json[0].Plan);
}

let owned = false;
try {
    await migrateDatabase(pool, kind);
    assert.equal((await run('SELECT id FROM guilds WHERE id IN (?,?)', [guild, other])).rows.length, 0, 'synthetic guild already exists');
    owned = true;
    await store.getSettings(guild);
    await store.getSettings(other);

    // One event a second, with 350 events sharing one timestamp, so a tie crosses page and segment ends.
    // PostgreSQL also gets events that differ only in microseconds.
    const events = [];
    for (let n = 0; n < EVENTS; n++) {
        const micros = n >= 7000 && n < 7250;
        const second = n >= 5000 && n < 5350 ? 5000 : micros ? 7000 : n;
        const iso = new Date(base + second * 1000).toISOString();
        const at = micros && !mysql ? `${iso.slice(0, 23)}${String(n - 7000).padStart(3, '0')}Z` : iso;
        events.push(event(guild, n, at, n === 3 ? 'rare-Needle-value' : `event-${n}`));
    }
    await insertEvents(guild, events);
    await insertEvents(other, Array.from({ length: 300 }, (_, n) => event(other, 900_000 + n, new Date(base + n * 1000).toISOString())));
    await run(mysql ? 'ANALYZE TABLE moderation_events' : 'ANALYZE moderation_events');
    events.sort(newestFirst);
    const expected = events.map(e => e.messageId);

    // 1. The whole export holds every event once, in order, from this guild only, and counts the log once.
    const whole = await traced(() => readEventExport(store, guild, null, EXPORT_FILE_LIMITS, { wholeOnly: true }));
    assert.equal(whole.result.status, 'complete');
    assert.equal(whole.result.rows, EVENTS);
    assert.deepEqual(messageIds(whole.result.csv), expected);
    assert.equal(whole.statements.filter(s => s.sql.includes('COUNT(*)')).length, 1);
    assert.ok(whole.statements.length <= (EVENTS / PAGE) * (mysql ? 3 : 1) + 5, `too many statements: ${whole.statements.length}`);
    console.log(`${kind}: exported ${EVENTS} events with ${whole.statements.length} statements in ${whole.ms.toFixed(0)} ms`);

    // 2. Segments of awkward sizes join into the same export, including a segment end inside the tie.
    for (const rows of [EVENTS, EVENTS - 1, 4_950, 14_800]) {
        const seen = [];
        let from = null, segment;
        do {
            segment = await readEventExport(store, guild, from, { ...EXPORT_FILE_LIMITS, rows });
            assert.ok(segment.rows <= rows);
            seen.push(...messageIds(segment.csv));
            from = segment.next;
        } while (from);
        assert.equal(segment.status, rows === EVENTS ? 'complete' : 'last');
        assert.deepEqual(seen, expected, `segments of ${rows}`);
    }

    // 3. Search: a rare match in the oldest rows is one statement, and tuple paging of a wide match loses nothing.
    const rare = await traced(() => store.pageRecords('events', guild, { q: 'RARE-needle', countTotal: false }));
    assert.deepEqual(rare.result.items.map(e => e.messageId), ['600000000000000003']);
    assert.equal(rare.result.nextBefore, null);
    assert.equal(rare.statements.length, 1);
    console.log(`${kind}: rare search over ${EVENTS} events took ${rare.ms.toFixed(0)} ms`);
    const found = [];
    let cursor = {};
    do {
        const page = await store.pageRecords('events', guild, { ...cursor, q: 'event-51', limit: 7 });
        assert.equal(page.totalRetained, EVENTS);
        found.push(...page.items.map(e => e.messageId));
        cursor = { before: page.nextBefore, beforeId: page.nextBeforeId };
    } while (cursor.before);
    assert.deepEqual(found, events.filter(e => e.data.reason.includes('event-51')).map(e => e.messageId));

    // 4. Plans of the statements above. A page near the end must not read the log above it again.
    const deep = await traced(() => {
        const at = events[EVENTS - 500];
        return store.pageRecords('events', guild, { before: at.at, beforeId: at.id, countTotal: false });
    });
    assert.deepEqual(deep.result.items.map(e => e.messageId), expected.slice(EVENTS - 499, EVENTS - 399));
    await explain('rare search', rare.statements[0]);
    let deepRows = null;
    for (const [n, statement] of deep.statements.entries())
        deepRows = await explain(`export page near the end, statement ${n + 1}`, statement);
    if (deepRows !== null) assert.ok(deepRows <= 1000, `a deep page read ${deepRows} event rows`);

    // 5. Changes during an export: additions stay out; losing an unread event to a deletion or a review is reported.
    const first = await readEventExport(store, guild, null, { ...EXPORT_FILE_LIMITS, rows: 10_000 });
    assert.equal(first.status, 'more');
    const added = event(guild, EVENTS + 1, new Date().toISOString());
    await insertEvents(guild, [added]);
    const second = await readEventExport(store, guild, first.next, EXPORT_FILE_LIMITS);
    assert.equal(second.status, 'last');
    assert.deepEqual([...messageIds(first.csv), ...messageIds(second.csv)], expected);

    const review = async ({ id }, updatedAt) => {
        const old = await store.get('events', guild, id);
        await store.put('events', { ...old, revision: 2, reviewStatus: 'confirmed', updatedAt }, 1);
    };
    // The database stamps `updated_at` itself, so an old or repeated `updatedAt` stands for a slow or tied application clock.
    const newest = added.data.updatedAt;
    let kept = [added.messageId, ...expected];
    for (const [name, lost, change] of [
        ['deletion', events[15_000], e => run('DELETE FROM moderation_events WHERE guild_id=? AND id=?', [guild, e.id])],
        ['review in the same millisecond', events[18_000], e => review(e, newest)],
        ['review with a slow application clock', events[17_000], e => review(e, new Date(base).toISOString())],
        ['review', events[16_000], e => review(e, new Date(Date.parse(newest) + 60_000).toISOString())],
    ]) {
        const start = await readEventExport(store, guild, null, { ...EXPORT_FILE_LIMITS, rows: 10_000 });
        await change(lost);
        const end = await readEventExport(store, guild, start.next, EXPORT_FILE_LIMITS);
        assert.equal(end.status, 'changed', name);
        assert.deepEqual([...messageIds(start.csv), ...messageIds(end.csv)], kept.filter(id => id !== lost.messageId), name);
        // Reviewed events are now the newest. An undisturbed export afterwards is complete again.
        kept = kept.filter(id => id !== lost.messageId);
        if (name !== 'deletion') kept.unshift(lost.messageId);
        const again = await readEventExport(store, guild, null, EXPORT_FILE_LIMITS, { wholeOnly: true });
        assert.equal(again.status, 'complete', name);
        assert.deepEqual(messageIds(again.csv), kept, name);
    }

    // 6. The action ledger keeps its three-part order across equal timestamps.
    const actions = Array.from({ length: 240 }, (_, n) => ({
        at: new Date(base + Math.floor(n / 160) * 1000).toISOString(),
        message: String(700000000000000000n + BigInt(n >> 2)), slot: ['delete', 'user', 'dm', 'log'][n % 4],
    }));
    await run(
        `INSERT INTO action_ledger(guild_id,message_id,slot,action,status,detail,created_at) VALUES ${actions.map(() => '(?,?,?,?,?,?,?)').join(',')}`,
        actions.flatMap(a => [guild, a.message, a.slot, 'review', 'done', '', dbTime(a.at)]),
    );
    const ledger = [];
    cursor = {};
    do {
        const page = await store.pageActions(guild, { ...cursor, limit: 7 });
        ledger.push(...page.items.map(a => `${a.messageId}:${a.slot}`));
        cursor = { before: page.nextBefore, beforeId: page.nextBeforeId };
    } while (cursor.before);
    const key = a => `${a.at} ${a.message} ${a.slot}`;
    assert.deepEqual(ledger, actions.sort((a, b) => (key(a) < key(b) ? 1 : -1)).map(a => `${a.message}:${a.slot}`));

    console.log(`${kind}: log paging, ties, rare search, segmented CSV export, concurrent changes and guild isolation passed`);
} finally {
    try {
        // Both guilds are new to this run; their events and actions go with them.
        if (owned) await run('DELETE FROM guilds WHERE id IN (?,?)', [guild, other]);
    } finally {
        await pool.end();
    }
}
