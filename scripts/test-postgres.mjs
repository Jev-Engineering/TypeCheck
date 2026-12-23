/**
 * Destructive: some steps act on the whole database, so pg-test-guard.mjs must approve it before anything else runs.
 * Use an idle, empty, disposable loopback database.
 */
import nativeAssert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { assertMigrated, EXPECTED_MIGRATIONS, migrateDatabase } from '../dist/server/database.js';
import { openPool, pgPoolConfig, PostgresStore } from '../dist/server/postgres.js';
import { Deferred, Throttle } from '../dist/server/throttle.js';
import { baseRecord } from '../dist/shared/domain.js';
import { guardPostgres } from './pg-test-guard.mjs';
import { pgCrashTakeover } from './pg-test-owner.mjs';
import { refusedRunsChangeNothing } from './pg-test-sentinel.mjs';
import { postgresTls } from './test-postgres-tls.mjs';
import { textPersistence } from './test-text-persistence.mjs';
import { thresholdPersistence } from './test-threshold-persistence.mjs';

let assertions = 0;
const assert = new Proxy(nativeAssert, {
    get(target, key) {
        const value = target[key];
        return typeof value === 'function'
            ? (...args) => {
                  assertions++;
                  return value(...args);
              }
            : value;
    },
});

// Every later connection uses the approved address. The guard's pool is the first and only one open at this point.
const target = await guardPostgres(openPool);
let pool = target.pool;
let store = new PostgresStore(pool);
const baseId = String(Date.now());
const g = baseId + '01';
const g2 = baseId + '02';

try {
    // PostgreSQL TLS & pool config validation (no downgrade allowed when TLS is configured).
    const strictCfg = pgPoolConfig('postgresql://user:pass@localhost:5432/db?sslmode=require&application_name=tc', { ca: 'TEST-CA-PEM' });
    assert.equal(strictCfg.ssl.rejectUnauthorized, true);
    assert.equal(strictCfg.ssl.ca, 'TEST-CA-PEM');
    assert.ok(!strictCfg.connectionString.includes('sslmode='));
    assert.ok(strictCfg.connectionString.includes('application_name=tc'));
    const verifyFullCfg = pgPoolConfig('postgresql://user:pass@localhost:5432/db?uselibpqcompat=true&sslmode=verify-full', {});
    assert.equal(verifyFullCfg.ssl.rejectUnauthorized, true);
    assert.ok(!verifyFullCfg.connectionString.includes('uselibpqcompat'));
    for (const weak of [
        'postgresql://user:pass@localhost:5432/db?sslmode=disable',
        'postgresql://user:pass@localhost:5432/db?sslmode=prefer',
        'postgresql://user:pass@localhost:5432/db?sslmode=allow',
        'postgresql://user:pass@localhost:5432/db?sslmode=no-verify',
        'postgresql://user:pass@localhost:5432/db?ssl=false',
        'postgresql://user:pass@localhost:5432/db?uselibpqcompat=true&sslmode=require',
    ]) {
        assert.throws(() => pgPoolConfig(weak, {}), /postgres_tls_downgrade_not_allowed/);
    }

    console.log(`PostgreSQL version: ${(await pool.query('SELECT version() AS version')).rows[0].version}`);

    // Concurrent idempotent migrations 001..005 + assertMigrated() + 005 index check.
    await Promise.all([migrateDatabase(pool, 'postgres'), migrateDatabase(pool, 'postgres')]);
    await assertMigrated(pool, 'postgres');
    const appliedVersions = (await pool.query('SELECT version FROM schema_migrations ORDER BY version')).rows.map(r => r.version);
    for (const v of EXPECTED_MIGRATIONS) {
        assert.ok(appliedVersions.includes(v), `Expected migration ${v} in schema_migrations`);
    }
    const idxNames = (
        await pool.query(
            "SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND indexname = ANY($1::text[])",
            [['pack_definitions_guild_updated', 'moderation_packs_guild_updated', 'idx_image_evaluations_guild_message', 'action_ledger_guild_created', 'auth_nonces_expiry']],
        )
    ).rows.map(r => r.indexname);
    assert.equal(idxNames.length, 5);

    // Refused runs of these suites must leave this database exactly as it is.
    await refusedRunsChangeNothing({ pool, store, url: target.url });

    // Certificate chain and host identity with the real driver; reads only.
    await postgresTls(target);

    await textPersistence(store, pool, 'postgres', g + '8');
    await thresholdPersistence(store, pool, 'postgres', g + '9');

    // Settings, optimistic concurrency, entity CRUD, tenant FK isolation, and withGuild rollback.
    const s = await store.getSettings(g);
    await store.getSettings(g2);
    assert.equal(s.value.enforcement, false);
    await store.putSettings(g, { ...s.value, channels: ['123456789'] }, s.revision);
    await assert.rejects(store.putSettings(g, s.value, s.revision), /revision_conflict/);

    const group = { ...baseRecord(g, randomUUID()), name: 'Database test' };
    await store.put('groups', group, 0);
    assert.equal((await store.get('groups', g, group.id)).name, 'Database test');
    assert.equal(await store.get('groups', g2, group.id), null);
    await assert.rejects(store.put('images', { ...baseRecord(g2, randomUUID()), groupId: group.id }, 0), /reference_in_use_or_wrong_guild/);
    await assert.rejects(
        store.withGuild(g, async tx => {
            await tx.remove('groups', g, group.id, 1);
            throw new Error('rollback_requested');
        }),
        /rollback_requested/,
    );
    assert.ok(await store.get('groups', g, group.id));

    // Durable jobs, transient field stripping, action ledger, quotas, nonces, and leader lock.
    const message = {
        guildId: g,
        channelId: '123456789',
        messageId: '234567891',
        userId: '345678912',
        bot: false,
        webhook: false,
        content: 'transient must never persist',
        embeds: [{ title: 'transient embed' }],
        repliedTo: { messageId: '234567890', authorId: '345678911', content: 'transient reply', sameGuild: true },
        attachments: [{ id: '456789123', url: 'https://cdn.discordapp.com/attachments/123456789/456789123/test.png', size: 100, contentType: 'image/png', filename: 'test.png' }],
    };
    assert.equal(await store.enqueue(message), true);
    assert.equal(await store.enqueue(message), false);
    const job = await store.claim();
    assert.equal(job.guildId, g);
    assert.equal('content' in job.message, false);
    assert.equal('embeds' in job.message, false);
    assert.equal('repliedTo' in job.message, false);
    await store.finish(job.id, null);

    await store.markSeen(g, message.messageId, message.attachments[0].id);
    assert.equal(await store.seen(g, message.messageId, message.attachments[0].id), true);

    const action = { guildId: g, messageId: message.messageId, slot: 'user', action: 'timeout', status: 'attempting', detail: '', createdAt: new Date().toISOString() };
    assert.equal(await store.beginAction(action), true);
    assert.equal(await store.beginAction(action), false);
    await store.finishAction(g, message.messageId, 'user', 'unknown', 'test_unknown');
    assert.equal((await store.actions(g))[0].status, 'unknown');

    const reservations = await Promise.allSettled(Array.from({ length: 10 }, () => store.reserveCall(g, 3)));
    assert.equal(reservations.filter(r => r.status === 'fulfilled').length, 3);
    assert.equal((await store.usage(g)).calls, 3);

    const nonce = randomUUID();
    await store.createNonce(nonce, 'https://example.invalid');
    assert.equal(await store.consumeNonce(nonce, 'https://wrong.invalid'), false);
    assert.equal(await store.consumeNonce(nonce, 'https://example.invalid'), true);
    assert.equal(await store.consumeNonce(nonce, 'https://example.invalid'), false);

    const release = await store.acquireLeader();
    assert.ok(release);
    assert.equal(await store.acquireLeader(), null);
    await release();

    // Close every connection and re-open: durable state must not depend on process memory.
    const interrupted = { ...message, messageId: '234567892' };
    assert.equal(await store.enqueue(interrupted), true);
    const inFlight = await store.claim();
    assert.equal(inFlight.message.messageId, interrupted.messageId);
    const pending = { ...action, messageId: interrupted.messageId };
    assert.equal(await store.beginAction(pending), true);
    await pool.end();
    pool = await openPool(target.url);
    store = new PostgresStore(pool);

    assert.equal(await store.seen(g, message.messageId, message.attachments[0].id), true);
    assert.equal(await store.seen(g2, message.messageId, message.attachments[0].id), false);
    assert.equal(await store.beginAction(action), false);
    assert.deepEqual(await store.actions(g2), []);
    const recovered = await store.acquireLeader();
    assert.ok(recovered);
    const recoveredJob = await store.claim();
    assert.equal(recoveredJob.id, inFlight.id);
    assert.equal((await store.actions(g)).find(a => a.messageId === interrupted.messageId).status, 'unknown');
    assert.equal(await store.beginAction(pending), false);
    await store.finish(recoveredJob.id, null);
    await recovered();

    const raced = await Promise.all(Array.from({ length: 10 }, () => store.beginAction({ ...action, messageId: '234567893' })));
    assert.equal(raced.filter(Boolean).length, 1);
    assert.equal(await store.beginAction({ ...action, guildId: g2 }), true);
    const completed = (await pool.query('SELECT message,status FROM jobs WHERE id=$1', [recoveredJob.id])).rows[0];
    assert.deepEqual(completed.message, {});
    assert.equal(completed.status, 'done');

    // Full entity revisions, unique constraints, and FK deletion restrictions.
    await assert.rejects(store.put('groups', group, 0), /duplicate_record/);
    const changed = { ...group, name: 'Updated', revision: 2 };
    await store.put('groups', changed, 1);
    await assert.rejects(store.put('groups', changed, 1), /revision_conflict/);
    assert.equal((await store.all('groups', g))[0].name, 'Updated');
    const image = { ...baseRecord(g, randomUUID()), groupId: group.id, enabled: true };
    await store.put('images', image, 0);
    const rule = { ...baseRecord(g, randomUUID()), groupId: group.id, referenceId: image.id, enabled: true };
    await store.put('rules', rule, 0);
    await assert.rejects(store.put('rules', { ...baseRecord(g2, randomUUID()), referenceId: image.id }, 0), /reference_in_use_or_wrong_guild/);
    await assert.rejects(store.remove('groups', g, group.id, 2), /record_in_use/);
    await assert.rejects(store.remove('images', g, image.id, 1), /record_in_use/);
    await store.put('rules', { ...rule, groupId: null, referenceId: null, revision: 2 }, 1);
    await store.put('images', { ...image, groupId: null, revision: 2 }, 1);
    await assert.rejects(store.remove('groups', g, group.id, 1), /revision_conflict/);
    await store.remove('groups', g, group.id, 2);
    assert.equal(await store.get('groups', g, group.id), null);

    const grant = { ...baseRecord(g, randomUUID()), roleId: '123456789' };
    await store.put('grants', grant, 0);
    await assert.rejects(store.put('grants', { ...grant, id: randomUUID() }, 0), /duplicate_record/);
    await store.put('grants', { ...grant, guildId: g2, id: randomUUID() }, 0);
    await store.put('credentials', baseRecord(g, randomUUID()), 0);
    await assert.rejects(store.put('credentials', baseRecord(g, randomUUID()), 0), /duplicate_record/);

    // Direct malformed rows must fail CHECK (23514); idempotent paths cannot swallow FK errors (23503).
    const malformed = baseRecord(g2, randomUUID());
    await assert.rejects(
        pool.query('INSERT INTO image_groups(guild_id,id,data,revision) VALUES($1,$2,$3,1)', [g, malformed.id, malformed]),
        e => e.code === '23514',
    );
    await assert.rejects(
        pool.query('INSERT INTO image_groups(guild_id,id,data,revision) VALUES($1,$2,$3::jsonb,1)', [g, randomUUID(), '[]']),
        e => e.code === '23514',
    );
    await assert.rejects(
        pool.query('INSERT INTO guilds(id,settings) VALUES($1,$2::jsonb)', ['bad', '{}']),
        e => e.code === '23514',
    );
    await assert.rejects(
        store.markSeen('9999999999999999999999', '123456789', '123456789'),
        e => e.code === '23503',
    );
    await assert.rejects(
        store.durable.change(`rate:${randomUUID()}`, { id: '', guild: '1'.repeat(23), kind: 'rate', due: 0, data: {} }, () => {}),
        e => e.code === '22001',
    );

    // Millisecond session timestamps, expiry, delete, and concurrent single-use nonces.
    const hash = randomUUID();
    const session = { guildId: g, userId: '123456789', expiresAt: Date.now() + 60000 };
    await store.createSession(hash, session);
    assert.deepEqual(await store.session(hash), session);
    await store.deleteSession(hash);
    assert.equal(await store.session(hash), null);
    await store.createSession(hash, { ...session, expiresAt: Date.now() - 60000 });
    assert.equal(await store.session(hash), null);

    const expired = randomUUID();
    await store.createNonce(expired, 'https://example.invalid');
    await pool.query("UPDATE auth_nonces SET expires_at=now()-interval '1 second' WHERE hash=$1", [expired]);
    assert.equal(await store.consumeNonce(expired, 'https://example.invalid'), false);
    const once = randomUUID();
    await store.createNonce(once, 'https://example.invalid');
    assert.equal((await Promise.all(Array.from({ length: 10 }, () => store.consumeNonce(once, 'https://example.invalid')))).filter(Boolean).length, 1);

    await pool.query("UPDATE usage_daily SET input_tokens=input_tokens+$1 WHERE guild_id=$2 AND day=(now() AT TIME ZONE 'UTC')::date", [123, g]);
    assert.equal((await store.usage(g)).inputTokens, 123);
    assert.equal((await store.usage(g)).day, new Date().toISOString().slice(0, 10));
    assert.equal((await store.usage(g2)).inputTokens, 0);

    // Concurrent claimers cannot claim a job twice; nothing queued returns null.
    for (let i = 0; i < 12; i++) {
        await store.enqueue({ ...message, messageId: String(777777700 + i) });
    }
    const claims = (await Promise.all(Array.from({ length: 20 }, () => store.claim()))).filter(Boolean);
    assert.equal(claims.length, 12);
    assert.equal(new Set(claims.map(j => j.id)).size, 12);
    assert.equal(await store.claim(), null);
    for (const j of claims) await store.finish(j.id, null);

    // Guild advisory xact locking serializes read/modify/write without lost revisions.
    await Promise.all(
        Array.from({ length: 8 }, () =>
            store.withGuild(g, async tx => {
                const cur = await tx.getSettings(g);
                await tx.putSettings(g, cur.value, cur.revision);
            }),
        ),
    );
    assert.equal((await store.getSettings(g)).revision, 10);

    // Dashboard summary counts & keyset pagination across events and actions.
    await store.put('images', { ...baseRecord(g, randomUUID()), groupId: null, enabled: false }, 0);
    await store.put('rules', { ...baseRecord(g, randomUUID()), groupId: null, referenceId: null, enabled: false }, 0);
    await store.put('evaluations', { ...baseRecord(g, randomUUID()), messageId: '500000000000000001' }, 0);
    const eventIds = [];
    for (let i = 0; i < 5; i++) {
        const id = randomUUID();
        eventIds.push(id);
        await store.put(
            'events',
            {
                ...baseRecord(g, id),
                messageId: String(500000000000000010 + i),
                channelId: '123456789',
                userId: '345678912',
                ruleId: rule.id,
                intended: 'timeout',
                actual: i % 2 === 0 ? 'timeout:success' : 'timeout:suppressed',
                reason: `event-tag-${i}`,
                matches: [],
                reviewStatus: null,
            },
            0,
        );
    }
    const summary = await store.dashboardSummary(g);
    assert.equal(summary.counts.images, 1);
    assert.equal(summary.counts.rules, 1);
    assert.equal(summary.counts.evaluations, 1);
    assert.equal(summary.counts.events, 5);
    assert.equal(summary.counts.successful, 3);
    assert.equal(summary.counts.suppressedOrFailed, 2);
    assert.equal(summary.recent.length, 5);

    const seenEventIds = [];
    let cursor = {};
    while (true) {
        const page = await store.pageRecords('events', g, { limit: 2, ...cursor });
        assert.equal(page.totalRetained, 5);
        for (const item of page.items) seenEventIds.push(item.id);
        if (!page.nextBefore) break;
        cursor = { before: page.nextBefore, beforeId: page.nextBeforeId };
    }
    assert.equal(seenEventIds.length, 5);
    assert.equal(new Set(seenEventIds).size, 5);
    const filteredEvents = await store.pageRecords('events', g, { limit: 10, q: 'event-tag-3' });
    assert.equal(filteredEvents.items.length, 1);

    const actionPage1 = await store.pageActions(g, { limit: 2 });
    assert.equal(actionPage1.items.length, 2);
    assert.ok(actionPage1.nextBefore && actionPage1.nextBeforeId);
    const actionPage2 = await store.pageActions(g, { limit: 10, before: actionPage1.nextBefore, beforeId: actionPage1.nextBeforeId });
    assert.ok(actionPage2.items.length >= 1);
    const actionKeys = new Set([...actionPage1.items, ...actionPage2.items].map(a => `${a.messageId}:${a.slot}`));
    assert.equal(actionKeys.size, actionPage1.items.length + actionPage2.items.length);

    // SqlDurable atomic change() serialization & Throttle concurrency on PostgreSQL.
    const counterId = `test-counter:${g}`;
    const counterResults = await Promise.all(
        Array.from({ length: 10 }, () =>
            store.durable.change(counterId, { id: counterId, guild: g, kind: 'test', due: 0, data: { count: 0 } }, row => {
                row.data.count = (row.data.count ?? 0) + 1;
                return row.data.count;
            }),
        ),
    );
    assert.deepEqual([...counterResults].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.equal((await store.durable.get(counterId)).data.count, 10);

    // Durable lists sort by due time then id, honor guild and limit, and count only unfinished scans.
    const due = Date.now();
    const workId = (guild, name) => `job:order-${guild}-${name}`;
    const addWork = (id, guild, kind, when, data = {}) => store.durable.change(id, { id, guild, kind, due: when, data }, () => {});
    for (const [name, offset] of [['b', 2], ['a', 2], ['c', 1]]) await addWork(workId(g, name), g, 'order', due - offset);
    await addWork(workId(g2, 'x'), g2, 'order', due - 3);
    await addWork(workId(g, 'later'), g, 'order', due + 60000);
    assert.deepEqual((await store.durable.list('order', g, due, 10)).map(r => r.id), ['a', 'b', 'c'].map(name => workId(g, name)));
    assert.deepEqual((await store.durable.list('order', g, due, 2)).map(r => r.id), ['a', 'b'].map(name => workId(g, name)));
    assert.equal((await store.durable.list('order', null, due, 100))[0].id, workId(g2, 'x'));
    for (const status of ['running', 'paused', 'completed', 'completed_with_gaps', 'cancelled', 'failed']) {
        await addWork(`scan:order-${g}-${status}`, g, 'scan', due + 60000, { status });
    }
    assert.equal(await store.durable.activeScans(g), 2);
    assert.equal(await store.durable.activeScans(g2), 0);
    await pool.query("DELETE FROM durable_work WHERE guild_id=$1 AND kind='scan'", [g]);

    let throttleNow = Date.now();
    const throttle = new Throttle(store.durable, () => throttleNow);
    const throttleKey = `pg-throttle:${g}`;
    const enterAttempts = await Promise.allSettled(Array.from({ length: 6 }, () => throttle.enter(throttleKey, 500, 10000)));
    const granted = enterAttempts.filter(r => r.status === 'fulfilled');
    const deferred = enterAttempts.filter(r => r.status === 'rejected' && r.reason instanceof Deferred);
    assert.equal(granted.length, 1);
    assert.equal(deferred.length, 5);
    await granted[0].value();
    throttleNow += 600;
    const secondLease = await throttle.enter(throttleKey, 500, 10000);
    await secondLease();
    await throttle.bind(`route:${g}`, `bucket:${g}`);
    assert.equal(await throttle.bucket(`route:${g}`), `bucket:${g}`);

    // Two-pool election: standby cannot acquire leader or reset processing jobs until elected.
    const otherPool = await openPool(target.url);
    const other = new PostgresStore(otherPool);
    let releaseA;
    let releaseB;
    try {
        releaseA = await store.acquireLeader();
        assert.ok(releaseA);
        await store.enqueue({ ...message, messageId: '888888881' });
        const pendingJob = await store.claim();
        assert.equal(await other.acquireLeader(), null);
        assert.equal((await pool.query('SELECT status FROM jobs WHERE id=$1', [pendingJob.id])).rows[0].status, 'processing');
        await releaseA();
        releaseA = null;
        releaseB = await other.acquireLeader();
        assert.ok(releaseB);
        assert.equal((await other.claim()).id, pendingJob.id);
        await other.finish(pendingJob.id, null);
    } finally {
        await releaseA?.();
        await releaseB?.();
        await otherPool.end();
    }

    // Crash takeover from a leader in another process: its job is recovered and its action is never replayed.
    await pgCrashTakeover({
        pool,
        store,
        url: target.url,
        message: { ...message, messageId: '888888882' },
        action: { ...action, messageId: '888888882' },
    });

    // Lock loss invokes onLost once; heartbeat maintains ownership while healthy; backend termination triggers failover.
    let lostCount = 0;
    const lostRelease = await store.acquireLeader(() => { lostCount++; }, 150);
    assert.ok(lostRelease);
    await new Promise(r => setTimeout(r, 450));
    assert.equal(lostCount, 0);
    const lockPid = Number(
        (
            await pool.query(
                "SELECT pid FROM pg_locks WHERE locktype='advisory' AND classid=21474199 AND objid=1 AND objsubid=2 AND granted",
            )
        ).rows[0]?.pid,
    );
    assert.ok(Number.isInteger(lockPid) && lockPid > 0);
    await pool.query('SELECT pg_terminate_backend($1)', [lockPid]);
    for (let i = 0; i < 100 && lostCount === 0; i++) {
        await new Promise(r => setTimeout(r, 20));
    }
    assert.equal(lostCount, 1);
    await lostRelease();
    const reacquired = await store.acquireLeader();
    assert.ok(reacquired);
    await reacquired();

    // Retention is per guild, removes old records only, protects active scans, and keeps fresh action tombstones.
    for (const [kind, table] of [
        ['evaluations', 'image_evaluations'],
        ['events', 'moderation_events'],
        ['audit', 'audit_events'],
        ['calibrations', 'calibration_trials'],
    ]) {
        const oldRec = baseRecord(g, randomUUID());
        const freshRec = baseRecord(g, randomUUID());
        const otherRec = baseRecord(g2, randomUUID());
        await store.put(kind, oldRec, 0);
        await store.put(kind, freshRec, 0);
        await store.put(kind, otherRec, 0);
        await pool.query(`UPDATE ${table} SET updated_at=now()-interval '366 days' WHERE guild_id=$1 AND id=$2`, [g, oldRec.id]);
        await store.maintenance();
        assert.equal(await store.get(kind, g, oldRec.id), null);
        assert.ok(await store.get(kind, g, freshRec.id));
        assert.ok(await store.get(kind, g2, otherRec.id));
    }

    const activeScanId = `scan:active:${g}`;
    const doneScanId = `scan:done:${g}`;
    await store.durable.change(activeScanId, { id: activeScanId, guild: g, kind: 'scan', due: 0, data: { status: 'running' } }, () => {});
    await store.durable.change(doneScanId, { id: doneScanId, guild: g, kind: 'scan', due: 0, data: { status: 'completed' } }, () => {});
    await pool.query("UPDATE durable_work SET updated_at=now()-interval '366 days' WHERE id=ANY($1::text[])", [[activeScanId, doneScanId]]);
    assert.equal(await store.durable.activeScans(g), 1);

    await pool.query("UPDATE jobs SET updated_at=now()-interval '8 days' WHERE guild_id=$1 AND status='done'", [g]);
    await store.maintenance();
    assert.ok(await store.durable.get(activeScanId), 'active scan must be protected from retention pruning');
    assert.equal(await store.durable.get(doneScanId), null, 'terminal scan older than retention must be pruned');
    assert.equal((await pool.query("SELECT id FROM jobs WHERE guild_id=$1 AND status='done'", [g])).rowCount, 0);
    assert.equal((await pool.query('SELECT hash FROM sessions WHERE hash=$1', [hash])).rowCount, 0);
    assert.equal((await pool.query('SELECT hash FROM auth_nonces WHERE hash=$1', [expired])).rowCount, 0);
    assert.equal(await store.beginAction(action), false);

    // Tenant RESTRICT FKs block direct removal of referenced groups/images while whole-guild DELETE cascades cleanly.
    const linkedGroup = baseRecord(g, randomUUID());
    const linkedImage = { ...baseRecord(g, randomUUID()), groupId: linkedGroup.id };
    await store.put('groups', linkedGroup, 0);
    await store.put('images', linkedImage, 0);
    await store.put('rules', { ...baseRecord(g, randomUUID()), groupId: linkedGroup.id, referenceId: linkedImage.id }, 0);
    await assert.rejects(pool.query('DELETE FROM image_groups WHERE guild_id=$1 AND id=$2', [g, linkedGroup.id]), e => e.code === '23503');
    await assert.rejects(pool.query('DELETE FROM reference_images WHERE guild_id=$1 AND id=$2', [g, linkedImage.id]), e => e.code === '23503');
    assert.ok(await store.get('groups', g, linkedGroup.id));
    await pool.query('DELETE FROM guilds WHERE id=$1', [g]);
    assert.equal((await pool.query('SELECT id FROM image_groups WHERE guild_id=$1', [g])).rowCount, 0);
    assert.equal((await pool.query('SELECT id FROM reference_images WHERE guild_id=$1', [g])).rowCount, 0);
    assert.equal((await pool.query('SELECT id FROM moderation_rules WHERE guild_id=$1', [g])).rowCount, 0);
    for (const table of ['jobs', 'action_ledger', 'durable_work', 'audit_events', 'sessions']) {
        assert.equal((await pool.query(`SELECT 1 FROM ${table} WHERE guild_id=$1`, [g])).rowCount, 0, table);
    }
    assert.equal((await store.all('grants', g2)).length, 1);

    console.log(
        `PostgreSQL integration passed: ${assertions} assertions; TLS config validation, concurrent migrations 001-005, tenant constraints, revisions, keyset pagination, dashboard summary, Durable/Throttle concurrency, quota/claim/nonce concurrency, two-pool election, crash takeover from another process, refused runs without changes, heartbeat & lock loss, active-scan-protected retention, and durable no-replay.`,
    );
} finally {
    await pool.query('DELETE FROM durable_work WHERE id = ANY($1::text[])', [[`rate:pg-throttle:${g}`, `bucket:route:${g}`]]).catch(() => {});
    await pool.query('DELETE FROM moderation_rules WHERE guild_id = ANY($1::text[])', [[g, g2]]).catch(() => {});
    await pool.query('DELETE FROM reference_images WHERE guild_id = ANY($1::text[])', [[g, g2]]).catch(() => {});
    await pool.query('DELETE FROM guilds WHERE id = ANY($1::text[])', [[g, g2]]).catch(() => {});
    await pool.end();
}
