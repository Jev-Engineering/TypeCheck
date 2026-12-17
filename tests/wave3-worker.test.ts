import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile, utimes, stat, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import {
    AppError,
    DEFAULT_SETTINGS,
    baseRecord,
    type Audit,
    type Evaluation,
    type ImageMessage,
    type ModerationEvent,
    type Rule,
} from '../shared/domain.js';
import { CONTENT_PRESETS } from '../shared/content.js';
import { TEXT_STARTERS } from '../shared/text-starters.js';
import { analyticsQuery, parseRate, type Attempt } from '../shared/analytics.js';
import { Worker } from '../server/worker.js';
import { Services, historicalCall } from '../server/services.js';
import { JevClient } from '../server/jev.js';
import {
    attachmentURL,
    downloadAttachment,
    normalize,
    setAttachmentThrottle,
} from '../server/images.js';
import { Throttle, Deferred, scopeHash } from '../server/throttle.js';
import { MemoryDurable } from '../server/durable.js';
import { JOB_LEASE_MS } from '../server/store.js';
import { PostgresStore, type SqlPool } from '../server/postgres.js';
import { MySqlStore } from '../server/mysql.js';
import type { MySqlPool } from '../server/mysql-pool.js';
import { createPartialFetchFilter } from '../server/main.js';
import { textDigest } from '../server/text.js';
import { resolvePolicy } from '../server/policy.js';
import {
    fixture,
    rule,
    enable,
    message,
    G,
    G2,
    ADMIN,
    USER,
    CHANNEL,
    API_KEY,
    PNG,
} from './helpers.js';

const contentDef = () => structuredClone(CONTENT_PRESETS[0]!.definition);
const textDef = () => structuredClone(TEXT_STARTERS[0]!.definition);

function contentResponse(request: any, opts: { probability?: number; context?: string; readability?: string; promotion?: number; tokens?: number } = {}) {
    const prob = opts.probability ?? 0.95;
    const context = opts.context ?? 'solicitation';
    const readability = opts.readability ?? 'readable';
    const promotion = opts.promotion ?? 0.95;
    return {
        model: request.model,
        usage: { input_tokens: opts.tokens ?? 100, output_tokens: 0 },
        answers: Object.fromEntries(
            Object.entries(request.questions as Record<string, any>).map(([id, q]) => [
                id,
                q.type === 'noul'
                    ? { type: 'noul', noul: id === 'primary' ? prob : id === 'promotion' ? promotion : 0.9 }
                    : {
                        type: 'choice',
                        choice: id === 'context' ? context : readability,
                        confidence: 1,
                        probabilities: Object.fromEntries(
                            Object.keys(q.criteria).map(k => [k, k === (id === 'context' ? context : readability) ? 1 : 0]),
                        ),
                    },
            ]),
        ),
    };
}

// --- 1. Post-and-leave moderation bypass & @everyone exemption ---

test('post-and-leave: departed author message is still evaluated, deleted, and banned', async t => {
    const f = await fixture(t);
    await enable(f, rule(f.ref, { action: 'ban', deleteMessage: true, secondVerification: true }));
    f.discord.members.delete(USER); // Author left guild before worker processes message
    const m = message();
    f.discord.messages.set(m.messageId, m);

    await new Worker(f.services, async () => f.image).process(m);

    assert.deepEqual(f.discord.performed.map(p => p.action), ['delete', 'ban']);
    const events = await f.store.all<ModerationEvent>('events', G);
    assert.equal(events.length, 1);
    assert.equal(events[0]!.actual, 'delete:success;ban:success');
    assert.equal(events[0]!.reason, 'execution_recorded');
});

test('post-and-leave: delete runs while member-only sanctions (timeout/kick/warn) suppress with member_left_guild', async t => {
    for (const action of ['timeout', 'kick', 'warn'] as const) {
        const f = await fixture(t);
        await enable(f, rule(f.ref, { action, deleteMessage: true, secondVerification: action === 'kick' }));
        f.discord.members.delete(USER);
        const m = message();
        f.discord.messages.set(m.messageId, m);

        await new Worker(f.services, async () => f.image).process(m);

        assert.deepEqual(f.discord.performed.map(p => p.action), ['delete'], `only delete runs for ${action}`);
        const events = await f.store.all<ModerationEvent>('events', G);
        assert.equal(events.length, 1);
        assert.equal(events[0]!.actual, `delete:success;${action}:suppressed:member_left_guild`);
    }
});

test('post-and-leave: non-not_a_guild_member errors from memberInfo still fail before evaluation', async t => {
    const f = await fixture(t);
    await enable(f, rule(f.ref));
    f.discord.memberInfo = async () => { throw new AppError('discord_http_500', 502); };
    const m = message();
    f.discord.messages.set(m.messageId, m);

    await assert.rejects(new Worker(f.services, async () => f.image).process(m), /discord_http_500/);
    assert.equal(f.control.calls, 0);
    assert.equal(f.discord.performed.length, 0);
});

test('@everyone role ID (guildId) in exemptRoles exempts members in both process() and execute()', async t => {
    const f = await fixture(t);
    const r = rule(f.ref);
    const s = await enable(f, r);
    const ver = await f.store.getSettings(G);
    await f.store.putSettings(G, { ...ver.value, exemptRoles: [G] }, ver.revision);

    // process() skips evaluation altogether for a regular member with roles: []
    const m = message();
    f.discord.messages.set(m.messageId, m);
    await new Worker(f.services, async () => f.image).process(m);
    assert.equal(f.control.calls, 0);
    assert.equal(f.discord.performed.length, 0);

    // execute() also enforces @everyone exemption if added after evaluation
    const sNoExempt = { ...s, exemptRoles: [] };
    const ev = await f.services.evaluate(G, m.attachments[0]!.id, f.image, [r], [f.ref], sNoExempt);
    const decision = resolvePolicy([r], ev.matches, sNoExempt, [f.ref])!;
    assert.equal(decision.execute, true);
    await new Worker(f.services, async () => f.image).execute(m, decision, ev.matches, [f.ref], sNoExempt);
    assert.equal(f.discord.performed.length, 0);
    const events = await f.store.all<ModerationEvent>('events', G);
    assert.equal(events[0]!.actual, 'timeout:suppressed:protected_or_exempt_member');
});

// --- 2. posting_message caption-edit bypass ---

test('posting_message caption edit produces distinct job signature and re-evaluates even with textModerationEnabled=false', async t => {
    const f = await fixture(t);
    let jevCalls = 0;
    const seenContexts: string[] = [];
    const jev = new JevClient((async (_url, init) => {
        jevCalls++;
        const request = JSON.parse(await ((init!.body as FormData).get('request') as Blob).text());
        const ctx = String(request.state.authorSuppliedContext ?? '');
        seenContexts.push(ctx);
        const isScam = ctx.includes('double your crypto');
        return Response.json(contentResponse(request, {
            probability: isScam ? 0.96 : 0.1,
            context: isScam ? 'solicitation' : 'reporting',
            promotion: isScam ? 0.96 : 0.05,
        }));
    }) as typeof fetch, async () => {});
    const services = new Services(f.store, f.objects, f.vault, jev, f.discord);
    const contentRule = rule(f.ref, {
        type: 'content',
        referenceId: null,
        content: { ...contentDef(), contextSource: 'posting_message' },
        threshold: 0.7,
        action: 'timeout',
    });
    const settingsVer = await f.store.getSettings(G);
    await f.store.putSettings(G, {
        ...settingsVer.value,
        textModerationEnabled: false,
        contentMessageContext: true,
    }, settingsVer.revision);
    await enable(f, contentRule);

    const w = new Worker(services, async () => f.image);
    const m1: ImageMessage = { ...message(), content: 'Is this screenshot a scam?' };
    f.discord.messages.set(m1.messageId, m1);

    // Text-only message must NOT enqueue when textModerationEnabled is false
    await w.ingest({ ...m1, attachments: [] });
    assert.equal(await f.store.claim(), null);

    // Initial image + safe caption enqueues with textDigest (no raw content stored)
    await w.ingest(m1);
    const job1 = await f.store.claim();
    assert.ok(job1);
    assert.equal(job1.message.content, undefined);
    assert.equal(job1.message.textDigest, textDigest(m1.content));
    await w.process(job1.message);
    await f.store.finish(job1.id, null);
    assert.equal(jevCalls, 1);
    assert.equal(f.discord.performed.length, 0);

    // Same caption re-delivered is still deduplicated
    await w.ingest(m1);
    assert.equal(await f.store.claim(), null);

    // Caption edited to scam -> distinct job signature -> re-evaluates & sanctions!
    const m2: ImageMessage = { ...m1, content: 'DM me to double your crypto now!' };
    f.discord.messages.set(m2.messageId, m2);
    await w.ingest(m2);
    const job2 = await f.store.claim();
    assert.ok(job2);
    assert.notEqual(job2.signature, job1.signature);
    assert.equal(job2.message.textDigest, textDigest(m2.content));
    await w.process(job2.message);
    await f.store.finish(job2.id, null);
    assert.equal(jevCalls, 2);
    assert.deepEqual(seenContexts, ['Is this screenshot a scam?', 'DM me to double your crypto now!']);
    assert.equal(f.discord.performed.length, 1);
    assert.equal(f.discord.performed[0]!.action, 'timeout');
});

test('posting_message job with textDigest does not fire text-only moderation when no enabled text rules exist', async t => {
    const f = await fixture(t);
    const contentRule = rule(f.ref, {
        type: 'content',
        referenceId: null,
        content: { ...contentDef(), contextSource: 'posting_message' },
        threshold: 0.7,
        action: 'warn',
    });
    const ver = await f.store.getSettings(G);
    await f.store.putSettings(G, {
        ...ver.value,
        textModerationEnabled: true, // enabled, but zero enabled text rules
        contentMessageContext: true,
    }, ver.revision);
    await enable(f, contentRule);

    let evaluateTextCalled = false;
    const origEvalText = f.services.evaluateText.bind(f.services);
    f.services.evaluateText = async (...args) => {
        evaluateTextCalled = true;
        return origEvalText(...args);
    };

    const jev = new JevClient((async (_u, init) => {
        const request = JSON.parse(await ((init!.body as FormData).get('request') as Blob).text());
        return Response.json(contentResponse(request, { probability: 0.1, context: 'reporting' }));
    }) as typeof fetch, async () => {});
    Object.defineProperty(f.services, 'jev', { value: jev });

    const w = new Worker(f.services, async () => f.image);
    const m: ImageMessage = { ...message(), content: 'Initial caption' };
    f.discord.messages.set(m.messageId, { ...m, content: 'Edited caption' });
    await w.ingest(m);
    const job = (await f.store.claim())!;
    await w.process(job.message);

    assert.equal(evaluateTextCalled, false);
    const audits = await f.store.all<Audit>('audit', G);
    assert.equal(audits.some(a => a.event === 'text_job.stale'), false);
});

// --- 3. Worker loop durability, retries, leases, health refresh, 404, duplicate_suppressed, historyStep logging ---

test('Worker.run() survives deferral DB errors without crashing and continues processing subsequent jobs', async t => {
    const f = await fixture(t);
    const m1 = message(1), m2 = message(2);
    await f.store.enqueue(m1);
    await f.store.enqueue(m2);

    const errors: string[] = [];
    const origDefer = f.store.defer.bind(f.store);
    let deferAttempts = 0;
    f.store.defer = async (id, until) => {
        deferAttempts++;
        if (deferAttempts === 1) throw new Error('db connection dropped during defer');
        return origDefer(id, until);
    };

    const processed: string[] = [];
    const w = new Worker(f.services, async () => f.image, true, ctx => errors.push(ctx));
    w.historyStep = async () => false;
    w.process = async m => {
        processed.push(m.messageId);
        if (m.messageId === m1.messageId) throw new Deferred(Date.now() + 1000, 'rate_limit_deferred');
        w.stop();
    };

    await w.run();
    assert.deepEqual(processed, [m1.messageId, m2.messageId]);
    assert.ok(errors.includes('worker_defer_failed'));
});

test('Worker.run() retries store.finish() up to 3 times with backoff and logs on final failure', async t => {
    const f = await fixture(t);
    const m1 = message(1), m2 = message(2);
    await f.store.enqueue(m1);
    await f.store.enqueue(m2);

    const origFinish = f.store.finish.bind(f.store);
    const finishCounts = new Map<string, number>();
    let firstJobId = '';
    f.store.finish = async (id, error) => {
        const count = (finishCounts.get(id) ?? 0) + 1;
        finishCounts.set(id, count);
        if (!firstJobId) firstJobId = id;
        if (id === firstJobId && count < 3) throw new Error('transient finish error');
        if (id !== firstJobId) throw new Error('persistent finish error');
        return origFinish(id, error);
    };

    const errors: string[] = [];
    let count = 0;
    const w = new Worker(f.services, async () => f.image, true, ctx => errors.push(ctx));
    w.historyStep = async () => false;
    w.process = async () => { if (++count === 2) w.stop(); };

    await w.run();
    assert.equal(finishCounts.get(firstJobId), 3);
    assert.equal([...finishCounts.values()].every(v => v === 3), true);
    assert.deepEqual(errors, ['worker_finish_failed']);
});

test('stale processing job lease reclamation in MemoryStore, PostgresStore, and MySqlStore', async t => {
    const f = await fixture(t);
    let clock = 1_700_000_000_000;
    f.store.now = () => clock;
    assert.equal(f.store.jobLeaseMs, JOB_LEASE_MS);
    assert.equal(JOB_LEASE_MS, 5 * 60 * 1000);

    await f.store.enqueue(message(1));
    const claimed = await f.store.claim();
    assert.ok(claimed);

    // Still within 5-minute lease -> cannot be reclaimed
    clock += JOB_LEASE_MS - 1000;
    assert.equal(await f.store.claim(), null);

    // Past 5-minute lease -> reclaimed and lease refreshed
    clock += 2000;
    const reclaimed = await f.store.claim();
    assert.ok(reclaimed);
    assert.equal(reclaimed.id, claimed.id);

    // Immediately after reclaim -> lease refreshed, cannot be double-claimed
    assert.equal(await f.store.claim(), null);

    // Stale processing job with future durable delay row still respects delay until due
    await f.store.durable.change('job:' + claimed.id, { id: 'job:' + claimed.id, guild: null, kind: 'delay', due: clock + JOB_LEASE_MS + 60_000, data: {} }, r => { r.due = clock + JOB_LEASE_MS + 60_000; });
    clock += JOB_LEASE_MS + 10_000;
    assert.equal(await f.store.claim(), null);
    clock += 60_000;
    const reclaimedAfterDue = await f.store.claim();
    assert.equal(reclaimedAfterDue?.id, claimed.id);

    // Verify PostgresStore.claim() and MySqlStore.claim() use separate indexed queued + stale-processing queries (no OR breaking pending_jobs index)
    const pgQueries: string[] = [];
    const pgPool = {
        query: async (sql: string) => { pgQueries.push(sql); return { rows: [], rowCount: 0 }; },
        connect: async () => { throw new Error('unused'); },
        end: async () => {},
    } as unknown as SqlPool;
    assert.equal(await new PostgresStore(pgPool).claim(), null);
    assert.equal(pgQueries.length, 2);
    assert.match(pgQueries[0]!, /WHERE status='queued' AND NOT EXISTS/i);
    assert.doesNotMatch(pgQueries[0]!, /\bOR\b/i);
    assert.match(pgQueries[1]!, /WHERE status='processing' AND updated_at<now\(\)-interval '5 minutes' AND NOT EXISTS/i);
    assert.match(pgQueries[1]!, /SET status='processing',updated_at=now\(\)/i);

    // When a queued job is immediately claimed, PostgresStore.claim() skips the fallback query
    const pgQueuedQueries: string[] = [];
    const pgQueuedPool = {
        query: async (sql: string) => {
            pgQueuedQueries.push(sql);
            return { rows: [{ id: claimed.id, guild_id: G, message: message(1), signature: 'sig', status: 'processing', error: null, created_at: new Date(clock) }], rowCount: 1 };
        },
        connect: async () => { throw new Error('unused'); },
        end: async () => {},
    } as unknown as SqlPool;
    assert.equal((await new PostgresStore(pgQueuedPool).claim())?.id, claimed.id);
    assert.equal(pgQueuedQueries.length, 1);

    const mysqlQueries: string[] = [];
    const mysqlConn = {
        query: async (sql: string) => { mysqlQueries.push(sql); return { rows: [], rowCount: 0 }; },
        release: () => {},
    };
    const mysqlPool = {
        query: async () => ({ rows: [], rowCount: 0 }),
        connect: async () => mysqlConn,
        end: async () => {},
    } as unknown as MySqlPool;
    assert.equal(await new MySqlStore(mysqlPool).claim(), null);
    const selectSqls = mysqlQueries.filter(q => q.includes('SELECT id FROM jobs'));
    assert.equal(selectSqls.length, 2);
    assert.match(selectSqls[0]!, /WHERE status='queued' AND NOT EXISTS/i);
    assert.doesNotMatch(selectSqls[0]!, /\bOR\b/i);
    assert.match(selectSqls[1]!, /WHERE status='processing' AND updated_at<NOW\(3\)-INTERVAL 5 MINUTE AND NOT EXISTS/i);

    // When a queued job is found on MySQL, the fallback SELECT is skipped and UPDATE refreshes updated_at
    const mysqlQueuedQueries: string[] = [];
    const mysqlQueuedConn = {
        query: async (sql: string) => {
            mysqlQueuedQueries.push(sql);
            if (sql.includes('SELECT id FROM jobs')) return { rows: [{ id: claimed.id }], rowCount: 1 };
            if (sql.includes('SELECT * FROM jobs')) return { rows: [{ id: claimed.id, guild_id: G, message: message(1), signature: 'sig', status: 'processing', error: null, created_at: new Date(clock) }], rowCount: 1 };
            return { rows: [], rowCount: 1 };
        },
        release: () => {},
    };
    const mysqlQueuedPool = {
        query: async () => ({ rows: [], rowCount: 0 }),
        connect: async () => mysqlQueuedConn,
        end: async () => {},
    } as unknown as MySqlPool;
    assert.equal((await new MySqlStore(mysqlQueuedPool).claim())?.id, claimed.id);
    assert.equal(mysqlQueuedQueries.filter(q => q.includes('SELECT id FROM jobs')).length, 1);
    assert.ok(mysqlQueuedQueries.some(q => /UPDATE jobs SET status='processing',updated_at=NOW\(3\)/i.test(q)));
});

test('multi-attachment retry reuses persisted attachment #1 evaluation without re-download or re-billing', async t => {
    const f = await fixture(t);
    await enable(f, rule(f.ref));
    const m = message(1);
    const att2 = message(2).attachments[0]!;
    m.attachments.push(att2);
    f.discord.messages.set(m.messageId, m);

    const downloaded: string[] = [];
    let failSecond = true;
    const w = new Worker(f.services, async a => {
        downloaded.push(a.id);
        if (a.id === att2.id && failSecond) throw new AppError('attachment_download_failed', 502);
        return f.image;
    });

    // Attempt 1: attachment #1 evaluates & marks seen immediately; attachment #2 fails
    await assert.rejects(w.process(m), /attachment_download_failed/);
    assert.equal(await f.store.seen(G, m.messageId, m.attachments[0]!.id), true);
    assert.equal(await f.store.seen(G, m.messageId, att2.id), false);
    assert.equal(f.control.calls, 1);
    assert.equal(f.discord.performed.length, 0);

    // Even if seen() returned false (e.g. crash between put('evaluations') and markSeen()), previous reuse still works!
    const origSeen = f.store.seen.bind(f.store);
    f.store.seen = async () => false;

    // Attempt 2: attachment #1 is reused directly from previous without download or Jev call; attachment #2 evaluates
    failSecond = false;
    await w.process(m);
    f.store.seen = origSeen;

    assert.deepEqual(downloaded, [m.attachments[0]!.id, att2.id, att2.id]);
    assert.equal(f.control.calls, 2); // 1 for att1 + 1 for att2 (NEVER 3!)
    assert.equal(f.discord.performed.length, 1);
    assert.equal(await f.store.seen(G, m.messageId, att2.id), true);
});

test('Worker.run() refreshes gateway:<botId> durable health on background interval during long jobs', async t => {
    const f = await fixture(t);
    await f.store.enqueue(message(1));
    let healthUpdates = 0;
    const origChange = f.store.durable.change.bind(f.store.durable);
    f.store.durable.change = async (id, initial, update) => {
        if (id === 'gateway:' + f.discord.botId) healthUpdates++;
        return origChange(id, initial, update);
    };

    const w = new Worker(f.services, async () => f.image, true, () => {}, 20);
    w.historyStep = async () => false;
    w.process = async () => {
        await new Promise(r => setTimeout(r, 90));
        w.stop();
    };

    await w.run();
    assert.ok(healthUpdates >= 3, `expected >= 3 health refreshes during slow job, got ${healthUpdates}`);
    const row = await f.store.durable.get('gateway:' + f.discord.botId);
    assert.equal(row?.data.online, true);
    assert.ok((row?.due ?? 0) > Date.now());

    // Confirm interval is cleared after run() exits
    const afterExit = healthUpdates;
    await new Promise(r => setTimeout(r, 60));
    assert.equal(healthUpdates, afterExit);
});

test('execute() catches discord_http_404 from currentMessage() cleanly and preserves audit/review ModerationEvent', async t => {
    const f = await fixture(t);
    const r = rule(f.ref, { action: 'timeout', deleteMessage: true });
    const s = await enable(f, r);
    const m = message();
    const ev = await f.services.evaluate(G, m.attachments[0]!.id, f.image, [r], [f.ref], s);
    const decision = resolvePolicy([r], ev.matches, s, [f.ref])!;

    // Message deleted before execute() re-fetches source
    f.discord.messages.delete(m.messageId);
    await new Worker(f.services, async () => f.image).execute(m, decision, ev.matches, [f.ref], s);

    assert.equal(f.discord.performed.length, 0);
    const events = await f.store.all<ModerationEvent>('events', G);
    assert.equal(events.length, 1);
    assert.equal(events[0]!.reason, 'message_deleted');
    assert.equal(events[0]!.actual, 'suppressed');
    assert.equal(events[0]!.reviewStatus, 'open');
});

test('execute() treats delete:duplicate_suppressed like delete:success and skips redundant text currentMessage re-fetch', async t => {
    const f = await fixture(t);
    const tr = rule(f.ref, { type: 'text', text: textDef(), referenceId: null, threshold: 0.9, action: 'warn', deleteMessage: true });
    const ver = await f.store.getSettings(G);
    await f.store.putSettings(G, { ...ver.value, textModerationEnabled: true }, ver.revision);
    const s = await enable(f, tr);
    const m: ImageMessage = { ...message(), content: 'Pay a fee to claim guaranteed prize.', attachments: [] };
    f.discord.messages.set(m.messageId, m);

    const ev = await f.services.evaluateText(G, m.content, [tr], [f.ref], s);
    const decision = resolvePolicy([tr], ev.matches, s, [f.ref])!;
    assert.equal(decision.execute, true);

    // Pre-claim the delete slot (simulating crash-recovery replay after delete already succeeded)
    await f.store.beginAction({ guildId: G, messageId: m.messageId, slot: 'delete', action: 'delete', status: 'success', detail: '', createdAt: new Date().toISOString() });

    let currentMessageCalls = 0;
    const origCurrent = f.discord.currentMessage.bind(f.discord);
    f.discord.currentMessage = async (c, id) => {
        currentMessageCalls++;
        if (currentMessageCalls === 1) return origCurrent(c, id);
        throw new AppError('discord_http_404', 502); // Would fail if line 218 spuriously re-fetched!
    };

    await new Worker(f.services).execute(m, decision, ev.matches, [f.ref], s);
    assert.equal(currentMessageCalls, 1);
    assert.deepEqual(f.discord.performed.map(p => p.action), ['warn']);
    const events = await f.store.all<ModerationEvent>('events', G);
    assert.equal(events[0]!.actual, 'delete:duplicate_suppressed;warn:success');
});

test('Worker.run() logs unexpected historyStep() errors via safe error callback instead of swallowing silently', async t => {
    const f = await fixture(t);
    const logged: Array<{ context: string; error: unknown }> = [];
    const w = new Worker(f.services, async () => f.image, true, (context, error) => {
        logged.push({ context, error });
        w.stop();
    });
    w.historyStep = async () => { throw new Error('unexpected scan boom'); };

    await w.run();
    assert.equal(logged.length, 1);
    assert.equal(logged[0]!.context, 'worker_history_step_failed');
});

// --- 4. UI text-test concurrency isolation & Deferred ---

test('UI text tests use separate concurrency budget from live moderation and throw Deferred on saturation', async t => {
    const f = await fixture(t);
    const tr = rule(f.ref, { type: 'text', text: textDef(), referenceId: null, threshold: 0.9, action: 'warn' });
    const ver = await f.store.getSettings(G);
    await f.store.putSettings(G, { ...ver.value, textModerationEnabled: true }, ver.revision);
    await enable(f, tr);

    let releaseTests!: () => void;
    const gate = new Promise<void>(r => { releaseTests = r; });
    let testCallsInFlight = 0;
    let allTestsEntered!: () => void;
    const testsEntered = new Promise<void>(r => { allTestsEntered = r; });

    const jev = new JevClient((async (_url, init) => {
        const req = JSON.parse(String(init!.body));
        if (String(req.state.message).startsWith('ui-test-')) {
            if (++testCallsInFlight === 2) allTestsEntered();
            await gate;
        }
        return Response.json({
            model: req.model,
            usage: { input_tokens: 50, output_tokens: 0 },
            answers: Object.fromEntries(Object.entries(req.questions as Record<string, any>).map(([id, q]) => [
                id,
                q.type === 'noul'
                    ? { type: 'noul', noul: 0.95 }
                    : { type: 'choice', choice: 'solicitation', confidence: 1, probabilities: Object.fromEntries(Object.keys(q.criteria).map(k => [k, k === 'solicitation' ? 1 : 0])) },
            ])),
        });
    }) as typeof fetch, async () => {});
    const services = new Services(f.store, f.objects, f.vault, jev, f.discord);

    // Start 2 concurrent UI text tests
    const p1 = services.testTextRule(G, ADMIN, tr.id, 'ui-test-1');
    const p2 = services.testTextRule(G, ADMIN, tr.id, 'ui-test-2');
    await testsEntered;

    // 3rd concurrent UI test throws Deferred('text_concurrency_limit')
    await assert.rejects(
        services.testTextRule(G, ADMIN, tr.id, 'ui-test-3'),
        (e: unknown) => e instanceof Deferred && e.code === 'text_concurrency_limit',
    );

    // Meanwhile, live moderation evaluateText succeeds immediately (isolated pool!)
    const s = (await f.store.getSettings(G)).value;
    const liveResult = await services.evaluateText(G, 'live moderation message', [tr], [], s, 'moderation', false);
    assert.equal(liveResult.matches.length, 1);

    releaseTests();
    await Promise.all([p1, p2]);
});

test('live moderation text concurrency saturation throws Deferred so Worker.run() defers instead of failing', async t => {
    const f = await fixture(t);
    const tr = rule(f.ref, { type: 'text', text: textDef(), referenceId: null, threshold: 0.9, action: 'warn' });
    const ver = await f.store.getSettings(G);
    await f.store.putSettings(G, { ...ver.value, textModerationEnabled: true }, ver.revision);
    await enable(f, tr);

    let releaseLive!: () => void;
    const gate = new Promise<void>(r => { releaseLive = r; });
    let liveStarted = 0;
    let twoStarted!: () => void;
    const bothEntered = new Promise<void>(r => { twoStarted = r; });

    const jev = new JevClient((async (_url, init) => {
        const req = JSON.parse(String(init!.body));
        if (++liveStarted === 2) twoStarted();
        await gate;
        return Response.json({
            model: req.model,
            usage: { input_tokens: 50, output_tokens: 0 },
            answers: Object.fromEntries(Object.entries(req.questions as Record<string, any>).map(([id, q]) => [
                id,
                q.type === 'noul'
                    ? { type: 'noul', noul: 0.1 }
                    : { type: 'choice', choice: 'other', confidence: 1, probabilities: Object.fromEntries(Object.keys(q.criteria).map(k => [k, k === 'other' ? 1 : 0])) },
            ])),
        });
    }) as typeof fetch, async () => {});
    const services = new Services(f.store, f.objects, f.vault, jev, f.discord);
    const s = (await f.store.getSettings(G)).value;

    const l1 = services.evaluateText(G, 'live-1', [tr], [], s);
    const l2 = services.evaluateText(G, 'live-2', [tr], [], s);
    await bothEntered;

    await assert.rejects(
        services.evaluateText(G, 'live-3', [tr], [], s),
        (e: unknown) => e instanceof Deferred && e.code === 'text_concurrency_limit',
    );

    releaseLive();
    await Promise.all([l1, l2]);
});

// --- 5. Jev pre-dispatch accounting & BYOK isolation ---

test('JEV_DAILY_REQUEST_LIMIT is reserved BEFORE onAttempt() so rejections never orphan reserved rows or burn guild/scan budgets', async t => {
    const prev = process.env.JEV_DAILY_REQUEST_LIMIT;
    const prevInterval = process.env.JEV_MIN_INTERVAL_MS;
    process.env.JEV_DAILY_REQUEST_LIMIT = '1';
    process.env.JEV_MIN_INTERVAL_MS = '0';
    t.after(() => {
        if (prev === undefined) delete process.env.JEV_DAILY_REQUEST_LIMIT; else process.env.JEV_DAILY_REQUEST_LIMIT = prev;
        if (prevInterval === undefined) delete process.env.JEV_MIN_INTERVAL_MS; else process.env.JEV_MIN_INTERVAL_MS = prevInterval;
    });

    const f = await fixture(t);
    const throttle = new Throttle(f.store.durable);
    let httpCalls = 0;
    const jev = new JevClient((async () => {
        httpCalls++;
        return Response.json({ model: DEFAULT_SETTINGS.model, answers: { match: { type: 'noul', noul: 0.9 } }, usage: { input_tokens: 10 } });
    }) as typeof fetch, async () => {}, throttle);
    const services = new Services(f.store, f.objects, f.vault, jev, f.discord);

    // 1st call consumes the deployment daily limit of 1
    await services.call(G, PNG, PNG, 'exact', DEFAULT_SETTINGS.model);
    assert.equal(httpCalls, 1);
    assert.equal((await f.store.usage(G)).calls, 1);

    // 2nd call hits deployment limit BEFORE onAttempt() -> no orphaned 'reserved' row, guild calls still 1, scan beforeAttempt NOT called!
    let scanBeforeAttemptCalls = 0;
    await assert.rejects(
        historicalCall.run({
            scanId: randomUUID(),
            cache: 'test-cache',
            beforeAttempt: async () => { scanBeforeAttemptCalls++; },
        }, () => services.call(G, PNG, PNG, 'exact', DEFAULT_SETTINGS.model, false, API_KEY + '-other')),
        (e: unknown) => e instanceof Deferred && e.code === 'jev_account_budget_exhausted',
    );
    assert.equal(httpCalls, 1);
    assert.equal(scanBeforeAttemptCalls, 0);
    assert.equal((await f.store.usage(G)).calls, 1);
    const allAttempts = (await f.store.analytics.attempts(G, analyticsQuery(new URLSearchParams('limit=100')))).items;
    assert.equal(allAttempts.length, 1);
    assert.equal(allAttempts.filter(a => a.outcome === 'reserved').length, 0);
});

test('guild quota rejection in onAttempt() refunds deployment quota slot so other guilds are not starved', async t => {
    const prev = process.env.JEV_DAILY_REQUEST_LIMIT;
    const prevInterval = process.env.JEV_MIN_INTERVAL_MS;
    process.env.JEV_DAILY_REQUEST_LIMIT = '1';
    process.env.JEV_MIN_INTERVAL_MS = '0';
    t.after(() => {
        if (prev === undefined) delete process.env.JEV_DAILY_REQUEST_LIMIT; else process.env.JEV_DAILY_REQUEST_LIMIT = prev;
        if (prevInterval === undefined) delete process.env.JEV_MIN_INTERVAL_MS; else process.env.JEV_MIN_INTERVAL_MS = prevInterval;
    });

    const f = await fixture(t);
    const throttle = new Throttle(f.store.durable);
    const jev = new JevClient((async () =>
        Response.json({ model: DEFAULT_SETTINGS.model, answers: { match: { type: 'noul', noul: 0.9 } }, usage: { input_tokens: 10 } })
    ) as typeof fetch, async () => {}, throttle);
    const services = new Services(f.store, f.objects, f.vault, jev, f.discord);

    // Exhaust Guild 1's own dailyCallLimit (1) directly
    const s1 = await f.store.getSettings(G);
    await f.store.putSettings(G, { ...s1.value, dailyCallLimit: 1 }, s1.revision);
    await f.store.reserveCall(G, 1);

    // Guild 1 fails in onAttempt() -> deployment quota must be refunded!
    await assert.rejects(
        services.call(G, PNG, PNG, 'exact', DEFAULT_SETTINGS.model),
        (e: unknown) => e instanceof AppError && e.code === 'daily_jev_call_budget_exhausted',
    );

    // Guild 2 still gets its deployment quota slot!
    const res = await services.call(G2, PNG, PNG, 'exact', DEFAULT_SETTINGS.model, false, API_KEY + '-g2');
    assert.equal(res.probability, 0.9);
});

test('Jev 401/403 applies bounded 60s cooldown (not year 275760) and setCredential/testCredential clears cooldown', async t => {
    const prevInterval = process.env.JEV_MIN_INTERVAL_MS;
    process.env.JEV_MIN_INTERVAL_MS = '0';
    t.after(() => {
        if (prevInterval === undefined) delete process.env.JEV_MIN_INTERVAL_MS; else process.env.JEV_MIN_INTERVAL_MS = prevInterval;
    });

    const f = await fixture(t);
    const clearedKeys: string[] = [];
    const throttle = Object.assign(new Throttle(f.store.durable), {
        async clear(key: string) {
            clearedKeys.push(key);
            await f.store.durable.change('rate:' + key, { id: 'rate:' + key, guild: null, kind: 'rate', due: 0, data: {} }, r => {
                r.due = 0;
                r.data.failures = 0;
            });
        },
    });
    let authStatus = 401;
    const jev = new JevClient((async () => {
        if (authStatus !== 200) return new Response('{}', { status: authStatus });
        return Response.json({ model: DEFAULT_SETTINGS.model, answers: { match: { type: 'noul', noul: 0.9 } }, usage: { input_tokens: 10 } });
    }) as typeof fetch, async () => {}, throttle);
    const services = new Services(f.store, f.objects, f.vault, jev, f.discord);

    const before = Date.now();
    await assert.rejects(services.call(G, PNG, PNG, 'exact', DEFAULT_SETTINGS.model), /jev_authentication_failed/);
    const scope = 'jev:' + scopeHash(API_KEY);
    const row = await f.store.durable.get('rate:' + scope);
    assert.ok(row);
    assert.ok(row.due >= before + 55_000 && row.due <= before + 65_000, `expected ~60s cooldown, got ${row.due - before}ms`);
    assert.notEqual(row.due, 8640000000000000);

    // Key is now recovered on provider side -> testCredential clears throttle cooldown and succeeds immediately!
    authStatus = 200;
    const status = await services.testCredential(G);
    assert.equal(status.status, 'valid');
    assert.ok(clearedKeys.includes(scope));
});

test('BYOK isolation: 429/503 on Guild A key delays only Guild A scope, never deployment-wide account or Guild B', async t => {
    const prevInterval = process.env.JEV_MIN_INTERVAL_MS;
    process.env.JEV_MIN_INTERVAL_MS = '0';
    t.after(() => {
        if (prevInterval === undefined) delete process.env.JEV_MIN_INTERVAL_MS; else process.env.JEV_MIN_INTERVAL_MS = prevInterval;
    });

    const durable = new MemoryDurable();
    const throttle = new Throttle(durable);
    const keyA = 'guild-a-byok-secret-key-1';
    const keyB = 'guild-b-byok-secret-key-2';

    const client = new JevClient((async (_u, init) => {
        const auth = String((init?.headers as Record<string, string>)?.Authorization ?? '');
        if (auth.includes(keyA)) return new Response('{}', { status: 429, headers: { 'retry-after': '120' } });
        return Response.json({ model: DEFAULT_SETTINGS.model, answers: { match: { type: 'noul', noul: 0.88 } }, usage: { input_tokens: 42 } });
    }) as typeof fetch, async () => {}, throttle);

    // Guild A gets 429 -> Deferred
    await assert.rejects(
        client.compare(PNG, PNG, { key: keyA, model: DEFAULT_SETTINGS.model, mode: 'exact', onAttempt: async () => {} }),
        (e: unknown) => e instanceof Deferred && e.code === 'jev_rate_limit_deferred',
    );
    // Guild A is still throttled on immediate retry
    await assert.rejects(
        client.compare(PNG, PNG, { key: keyA, model: DEFAULT_SETTINGS.model, mode: 'exact', onAttempt: async () => {} }),
        Deferred,
    );
    // Guild B with a distinct BYOK key succeeds immediately without throttling!
    const resB = await client.compare(PNG, PNG, { key: keyB, model: DEFAULT_SETTINGS.model, mode: 'exact', onAttempt: async () => {} });
    assert.equal(resB.probability, 0.88);
});

test('testRule() passes correlationId and 2-day window (yesterday..tomorrow UTC) to analytics.attempts()', async t => {
    const f = await fixture(t);
    await f.store.analytics.putRate(G, parseRate({
        model: DEFAULT_SETTINGS.model,
        revision: 0,
        currency: 'USD',
        perMillion: '1.000000',
        effectiveAt: '2020-01-01T00:00:00.000Z',
        note: 'test rate',
    }));

    // Seed 120 unrelated attempts on the same guild (exceeding page limit=100!)
    const nowIso = new Date().toISOString();
    for (let i = 0; i < 120; i++) {
        const a: Attempt = {
            id: randomUUID(),
            correlationId: randomUUID(),
            guildId: G,
            model: DEFAULT_SETTINGS.model,
            purpose: 'moderation',
            mode: 'exact',
            verification: false,
            retry: 0,
            startedAt: nowIso,
            completedAt: nowIso,
            outcome: 'success',
            error: null,
            inputTokens: 999,
            rate: null,
            costMicros: null,
        };
        f.store.analytics.records.set(G + ':' + a.id, a);
    }

    const observedQueries: Array<{ correlationId?: string; start: string; end: string }> = [];
    const origAttempts = f.store.analytics.attempts.bind(f.store.analytics);
    f.store.analytics.attempts = async (guild, q) => {
        observedQueries.push({ correlationId: q.correlationId, start: q.start, end: q.end });
        return origAttempts(guild, q);
    };

    const jev = new JevClient((async (_u, init) => {
        const req = JSON.parse(await ((init!.body as FormData).get('request') as Blob).text());
        return Response.json(contentResponse(req, { probability: 0.9, tokens: 250 }));
    }) as typeof fetch, async () => {});
    const services = new Services(f.store, f.objects, f.vault, jev, f.discord);
    const cr = rule(f.ref, { type: 'content', referenceId: null, content: contentDef(), threshold: 0.7, action: 'warn' });
    await f.store.put('rules', cr, 0);

    const out = await services.testRule(G, ADMIN, cr.id, f.image, true);
    assert.ok(out.accounting);
    assert.equal(out.accounting.attempts, 1);
    assert.equal(out.accounting.inputTokens, 250);
    assert.equal(out.accounting.currency, 'USD');
    assert.equal(out.accounting.partial, false);
    assert.equal(observedQueries.length, 1);
    assert.ok(observedQueries[0]!.correlationId, 'must filter by correlationId');
    // Verify 2-day window: end - start === 2 days
    const spanDays = (Date.parse(observedQueries[0]!.end) - Date.parse(observedQueries[0]!.start)) / 86400000;
    assert.equal(spanDays, 2);
});

test('concurrent Jev failures deduplicate jev.unhealthy audit and Discord log notification via revision conflict', async t => {
    const f = await fixture(t);
    const ver = await f.store.getSettings(G);
    await f.store.putSettings(G, { ...ver.value, logChannel: CHANNEL }, ver.revision);

    let barrier = 0;
    let releaseAll!: () => void;
    const allInFlight = new Promise<void>(r => { releaseAll = r; });
    const jev = new JevClient((async () => {
        if (++barrier === 4) releaseAll();
        await allInFlight;
        return new Response('{}', { status: 400 }); // non-retryable jev_http_400
    }) as typeof fetch, async () => {});
    const services = new Services(f.store, f.objects, f.vault, jev, f.discord);

    const results = await Promise.allSettled([
        services.call(G, PNG, PNG, 'exact', DEFAULT_SETTINGS.model),
        services.call(G, PNG, PNG, 'exact', DEFAULT_SETTINGS.model),
        services.call(G, PNG, PNG, 'exact', DEFAULT_SETTINGS.model),
        services.call(G, PNG, PNG, 'exact', DEFAULT_SETTINGS.model),
    ]);
    assert.ok(results.every(r => r.status === 'rejected'));

    const unhealthyAudits = (await f.store.all<Audit>('audit', G)).filter(a => a.event === 'jev.unhealthy');
    assert.equal(unhealthyAudits.length, 1);
    assert.equal(f.discord.notifications.length, 1);
});

// --- 6. CDN & ObjectStore hardening ---

test('downloadAttachment cancels non-OK response body stream before throwing', async () => {
    for (const status of [404, 500]) {
        let canceled = false;
        const stream = new ReadableStream<Uint8Array>({
            start(c) { c.enqueue(new Uint8Array(16)); },
            cancel() { canceled = true; },
        });
        const a = message().attachments[0]!;
        await assert.rejects(
            downloadAttachment(a, CHANNEL, (async () => new Response(stream, { status })) as typeof fetch),
            (e: unknown) => e instanceof AppError && e.code === (status === 404 ? 'attachment_unavailable' : 'attachment_download_failed'),
        );
        assert.equal(canceled, true, `response body must be canceled on HTTP ${status}`);
    }
});

test('downloadAttachment releases attachmentThrottle lock BEFORE CPU-bound normalize()', async t => {
    const durable = new MemoryDurable();
    setAttachmentThrottle(new Throttle(durable));
    t.after(() => setAttachmentThrottle(undefined));

    const a = message().attachments[0]!;
    let leaseDuringDecode: number | undefined;
    const result = await downloadAttachment(
        a,
        CHANNEL,
        (async () => new Response(new Uint8Array(PNG), { status: 200 })) as typeof fetch,
        async bytes => {
            const row = await durable.get('rate:cdn-download');
            leaseDuringDecode = row?.data.lease;
            return normalize(bytes);
        },
    );
    assert.equal(result.width, 768);
    assert.equal(leaseDuringDecode, 0, 'cdn-download lock must already be released before decode/normalize runs');
});

test('attachmentURL wraps malformed URLs as AppError(untrusted_attachment_url) instead of raw TypeError', () => {
    for (const bad of ['', 'not-a-url', 'http://[::1', '://missing-scheme']) {
        assert.throws(
            () => attachmentURL({ ...message().attachments[0]!, url: bad }, CHANNEL),
            (e: unknown) => e instanceof AppError && e.code === 'untrusted_attachment_url',
        );
    }
});

test('ObjectStore.collect sweeps stale *.tmp files (>24h), keeps fresh *.tmp, and ignores ENOENT in stat()', async t => {
    const f = await fixture(t);
    const guildDir = join(f.objects.root, G);
    const staleTmp = join(guildDir, `${'a'.repeat(64)}.jpg.${randomUUID()}.tmp`);
    const freshTmp = join(guildDir, `${'b'.repeat(64)}.jpg.${randomUUID()}.tmp`);
    const brokenLinkTmp = join(guildDir, `${'c'.repeat(64)}.jpg.${randomUUID()}.tmp`);
    const staleObjName = `${'d'.repeat(64)}.jpg`;
    const staleObj = join(guildDir, staleObjName);

    await writeFile(staleTmp, 'stale');
    await writeFile(freshTmp, 'fresh');
    await writeFile(staleObj, 'stale-jpg');
    // Broken symlink produces ENOENT on stat() (same as concurrent unlink race)
    await symlink(join(guildDir, 'nonexistent-target'), brokenLinkTmp);

    const oldTime = new Date(Date.now() - 25 * 3600 * 1000);
    await utimes(staleTmp, oldTime, oldTime);
    await utimes(staleObj, oldTime, oldTime);

    await f.objects.collect(G, new Set([f.ref.objectKey]));

    await assert.rejects(stat(staleTmp), { code: 'ENOENT' });
    await assert.rejects(stat(staleObj), { code: 'ENOENT' });
    assert.ok(await stat(freshTmp), 'fresh tmp file (<24h) must not be deleted');
    assert.ok(await f.objects.get(G, f.ref.objectKey), 'kept reference image must remain');
});

// --- 7. main.ts createPartialFetchFilter (shouldFetchPartial) ---

test('createPartialFetchFilter filters monitored channels and caches guild settings with TTL', async () => {
    let clock = 1_700_000_000_000;
    let fetches = 0;
    let monitored = true;
    let channels = [CHANNEL];
    let excludedChannels: string[] = [];

    const shouldFetch = createPartialFetchFilter(async () => {
        fetches++;
        return { value: { monitoring: monitored, channels: [...channels], excludedChannels: [...excludedChannels] } };
    }, 5000, () => clock);

    assert.equal(await shouldFetch(G, CHANNEL), true);
    assert.equal(await shouldFetch(G, '100000000000000099'), false);
    assert.equal(fetches, 1, 'second call within TTL hits cache');

    // Update settings; still cached within 5s TTL
    excludedChannels = [CHANNEL];
    clock += 4999;
    assert.equal(await shouldFetch(G, CHANNEL), true);
    assert.equal(fetches, 1);

    // After TTL expires, refreshed settings exclude the channel
    clock += 2;
    assert.equal(await shouldFetch(G, CHANNEL), false);
    assert.equal(fetches, 2);

    // Monitoring disabled returns false
    excludedChannels = [];
    monitored = false;
    clock += 5001;
    assert.equal(await shouldFetch(G, CHANNEL), false);
    assert.equal(fetches, 3);
});
