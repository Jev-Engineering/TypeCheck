import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { AppError, DEFAULT_SETTINGS, type Audit, type Evaluation, type ImageMessage, type ModerationEvent, type Rule } from '../shared/domain.js';
import { TEXT_STARTERS } from '../shared/text-starters.js';
import type { DurableRow, DurableStore } from '../server/durable.js';
import { MemoryDurable } from '../server/durable.js';
import { JevClient } from '../server/jev.js';
import { resolvePolicy } from '../server/policy.js';
import { Services } from '../server/services.js';
import { Deferred, Throttle, scopeHash } from '../server/throttle.js';
import { Worker } from '../server/worker.js';
import { API_KEY, CHANNEL, G, PNG, USER, enable, fixture, message, rule } from './helpers.js';

type Fixture = Awaited<ReturnType<typeof fixture>>;
const MODEL = DEFAULT_SETTINGS.model;
const account = 'jev-account:' + scopeHash(process.env.JEV_ACCOUNT_SCOPE ?? 'deployment');
const OPTIONS = { key: API_KEY, model: MODEL, mode: 'exact' as const, onAttempt: async () => { } };
const jevOk = () => Response.json({ model: MODEL, answers: { match: { type: 'noul', noul: 0.9999 } }, usage: { input_tokens: 10 } });

function limits(t: TestContext, daily: number) {
    const values: Record<string, string> = { JEV_DAILY_REQUEST_LIMIT: String(daily), JEV_MIN_INTERVAL_MS: '0' };
    const previous = Object.fromEntries(Object.keys(values).map(k => [k, process.env[k]]));
    Object.assign(process.env, values);
    t.after(() => { for (const [k, v] of Object.entries(previous)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
}
const quotaRow = (durable: MemoryDurable) => [...durable.rows.values()].find(r => r.kind === 'quota');
const used = (durable: MemoryDurable) => quotaRow(durable)?.data.calls as number | undefined;
const leases = (durable: MemoryDurable) => [account, 'jev:' + scopeHash(API_KEY)].map(k => durable.rows.get('rate:' + k)?.data.lease);

// --- 1. Deployment capacity around a failed dispatch ---

test('a failed dispatch write sends no request, returns the deployment slot once and keeps its own error', async t => {
    limits(t, 1);
    const durable = new MemoryDurable();
    let sent = 0, completed = 0;
    const client = new JevClient((async () => { sent++; return jevOk(); }) as typeof fetch, async () => { }, new Throttle(durable));
    for (const failure of [new AppError('usage_accounting_unavailable', 503), new Deferred(Date.now() + 5000, 'dispatch_deferred')]) {
        await assert.rejects(
            client.compare(PNG, PNG, { ...OPTIONS, onDispatch: async () => { throw failure; }, onComplete: async () => { completed++; } }),
            e => e === failure,
        );
        assert.equal(sent, 0);
        assert.equal(completed, 0, 'no completion is recorded for a request that was never sent');
        assert.equal(used(durable), 0);
        assert.deepEqual(leases(durable), [0, 0]);
    }
    // The only slot of the day is usable again, and is then really used up.
    assert.equal((await client.compare(PNG, PNG, OPTIONS)).probability, 0.9999);
    assert.equal(sent, 1);
    await assert.rejects(client.compare(PNG, PNG, OPTIONS), (e: unknown) => e instanceof Deferred && e.code === 'jev_account_budget_exhausted');
    assert.equal(sent, 1);
    assert.equal(used(durable), 1);
});

test('a refused attempt returns its slot before dispatch is tried', async t => {
    limits(t, 5);
    const durable = new MemoryDurable();
    let dispatched = 0;
    const client = new JevClient((async () => jevOk()) as typeof fetch, async () => { }, new Throttle(durable));
    await assert.rejects(client.compare(PNG, PNG, {
        ...OPTIONS,
        onAttempt: async () => { throw new AppError('daily_jev_call_budget_exhausted', 429); },
        onDispatch: async () => { dispatched++; },
    }), /daily_jev_call_budget_exhausted/);
    assert.equal(dispatched, 0);
    assert.equal(used(durable), 0);
    assert.deepEqual(leases(durable), [0, 0]);
});

test('capacity stays used once HTTP has started, whatever fails afterwards', async t => {
    limits(t, 100);
    const outcomes: [string, typeof fetch, Partial<{ onComplete: () => Promise<void> }>, RegExp][] = [
        ['synchronous throw', (() => { throw new TypeError('bad header'); }) as unknown as typeof fetch, {}, /jev_retry_deferred/],
        ['connection reset', (async () => { throw new Error('ECONNRESET'); }) as typeof fetch, {}, /jev_retry_deferred/],
        ['provider error', (async () => new Response('{}', { status: 400 })) as typeof fetch, {}, /jev_/],
        ['invalid body', (async () => new Response('not json')) as typeof fetch, {}, /jev_response_schema_invalid/],
        ['failed completion write', (async () => jevOk()) as typeof fetch, { onComplete: async () => { throw new AppError('usage_accounting_unavailable', 503); } }, /usage_accounting_unavailable/],
    ];
    for (const [name, http, extra, expected] of outcomes) {
        const durable = new MemoryDurable();
        let sent = 0;
        const counted = ((...args: Parameters<typeof fetch>) => { sent++; return http(...args); }) as typeof fetch;
        await assert.rejects(new JevClient(counted, async () => { }, new Throttle(durable)).compare(PNG, PNG, { ...OPTIONS, ...extra }), expected, name);
        assert.equal(sent, 1, name);
        assert.equal(used(durable), 1, name);
        assert.equal(quotaRow(durable)!.data.refunded, undefined, name);
    }
});

test('a refund that is repeated after an unclear database reply is applied once', async t => {
    limits(t, 100);
    for (const [commits, expectedUse] of [[[true, true, true], 4], [[false, false, true], 4], [[false, true, true], 4], [[false, false, false], 5]] as const) {
        const durable = new MemoryDurable();
        const change = durable.change.bind(durable);
        let refunding = false, refunds = 0;
        // Each refund write reports a failure; `commits` says whether it had taken effect anyway.
        (durable as DurableStore).change = async <T>(id: string, initial: DurableRow, update: (row: DurableRow) => T): Promise<T> => {
            if (!refunding || !id.startsWith('quota:')) return change(id, initial, update);
            if (commits[refunds++]) await change(id, initial, update);
            throw new AppError('database_reply_lost', 503);
        };
        const client = new JevClient((async () => jevOk()) as typeof fetch, async () => { }, new Throttle(durable));
        for (let i = 0; i < 4; i++) await client.compare(PNG, PNG, OPTIONS);
        await assert.rejects(client.compare(PNG, PNG, { ...OPTIONS, onDispatch: async () => { refunding = true; throw new AppError('usage_accounting_unavailable', 503); } }), /usage_accounting_unavailable/);
        assert.equal(refunds, 3);
        assert.equal(used(durable), expectedUse, JSON.stringify(commits));
    }
});

test('a lease that cannot be released does not replace the error that decides the retry', async t => {
    limits(t, 100);
    const durable = new MemoryDurable(), throttle = new Throttle(durable), enter = throttle.enter.bind(throttle);
    let releases = 0;
    throttle.enter = async (...args) => {
        const release = await enter(...args);
        return async () => { releases++; await release(); throw new Error('database down'); };
    };
    const client = new JevClient((async () => jevOk()) as typeof fetch, async () => { }, throttle);
    await assert.rejects(client.compare(PNG, PNG, { ...OPTIONS, onDispatch: async () => { throw new AppError('usage_accounting_unavailable', 503); } }), /usage_accounting_unavailable/);
    assert.equal(releases, 2);
    // The credential scope is cooling down: its Deferred must reach the queue.
    await throttle.delay('jev:' + scopeHash(API_KEY), Date.now() + 60000);
    await assert.rejects(client.compare(PNG, PNG, OPTIONS), (e: unknown) => e instanceof Deferred && e.code === 'rate_limit_deferred');
    assert.equal(releases, 3);
});

test('a job whose dispatch cannot be stored fails with that cause, and the next job uses the returned slot', async t => {
    limits(t, 1);
    const f = await fixture(t);
    let sent = 0;
    const jev = new JevClient((async () => { sent++; return jevOk(); }) as typeof fetch, async () => { }, new Throttle(f.store.durable));
    const services = new Services(f.store, f.objects, f.vault, jev, f.discord);
    await enable(f, rule(f.ref));
    const dispatch = f.store.analytics.dispatch.bind(f.store.analytics);
    const first = message(1), second = message(2);
    for (const m of [first, second]) f.discord.messages.set(m.messageId, m);
    let failing = true, tries = 0;
    f.store.analytics.dispatch = async (guild, id) => { if (failing) { tries++; throw new Error('database down'); } return dispatch(guild, id); };

    const errors: string[] = [], finished: (string | null)[] = [], finish = f.store.finish.bind(f.store);
    const worker = new Worker(services, async () => f.image, true, context => errors.push(context));
    worker.historyStep = async () => false;
    f.store.finish = async (id, error) => {
        await finish(id, error);
        finished.push(error);
        failing = false;
        if (finished.length === 2) worker.stop();
    };
    await worker.ingest(first);
    await worker.ingest(second);
    await worker.run();

    assert.deepEqual(finished, ['usage_accounting_unavailable', null]);
    assert.deepEqual(errors, []);
    assert.equal(tries, 3, 'only the database write is retried');
    assert.equal(sent, 1);
    assert.equal(used(f.store.durable), 1);
    assert.deepEqual(f.discord.performed.map(p => p.message.messageId), [second.messageId]);
    const evaluations = await f.store.all<Evaluation>('evaluations', G);
    assert.deepEqual(evaluations.map(e => [e.messageId, e.outcome, e.error]).sort(), [
        [first.messageId, 'error', 'usage_accounting_unavailable'],
        [second.messageId, 'evaluated', null],
    ]);
    const failures = (await f.store.all<Audit>('audit', G)).filter(a => a.event === 'job.failed');
    assert.deepEqual(failures.map(a => a.detail.code), ['usage_accounting_unavailable']);
    assert.equal((await f.store.all<Audit>('audit', G)).some(a => a.event === 'jev.unhealthy'), false, 'a database fault must not mark the credential');
});

// --- 2. Revalidation after a duplicate delete ---

async function textDecision(t: TestContext) {
    const f = await fixture(t);
    const r = rule(f.ref, { type: 'text', text: structuredClone(TEXT_STARTERS[0]!.definition), referenceId: null, threshold: 0.9, action: 'warn', deleteMessage: true });
    const s = await f.store.getSettings(G);
    await f.store.putSettings(G, { ...s.value, textModerationEnabled: true }, s.revision);
    const settings = await enable(f, r);
    const m: ImageMessage = { ...message(), content: 'Pay a fee to claim a guaranteed prize.', attachments: [] };
    f.discord.messages.set(m.messageId, m);
    const { matches } = await f.services.evaluateText(G, m.content, [r], [f.ref], settings);
    const decision = resolvePolicy([r], matches, settings, [f.ref])!;
    assert.equal(decision.execute, true);
    const reads = { count: 0 };
    const current = f.discord.currentMessage.bind(f.discord);
    // `then` replaces what Discord returns after the first read inside execute().
    let then: () => Promise<ImageMessage> = () => current(m.channelId, m.messageId);
    f.discord.currentMessage = async (channel, id) => (++reads.count === 1 ? current(channel, id) : then());
    const claimDelete = (status: string) => f.store.beginAction({ guildId: G, messageId: m.messageId, slot: 'delete', action: 'delete', status, detail: '', createdAt: new Date().toISOString() });
    const execute = async () => {
        await new Worker(f.services).execute(m, decision, matches, [f.ref], settings);
        return (await f.store.all<ModerationEvent>('events', G))[0]!;
    };
    return { ...f, m, reads, claimDelete, execute, afterFirstRead(next: () => Promise<ImageMessage>) { then = next; } };
}

test('a duplicate delete skips the text check only when the earlier delete succeeded', async t => {
    const f = await textDecision(t);
    await f.claimDelete('success');
    f.afterFirstRead(async () => { throw new AppError('discord_http_404', 502); });
    const event = await f.execute();
    assert.equal(event.actual, 'delete:duplicate_suppressed;warn:success');
    assert.equal(f.reads.count, 1);
});

test('a duplicate delete without a recorded success checks the text again before the next action', async t => {
    for (const status of ['attempting', 'unknown', 'failed', 'suppressed']) {
        const unchanged = await textDecision(t);
        await unchanged.claimDelete(status);
        assert.equal((await unchanged.execute()).actual, 'delete:duplicate_suppressed;warn:success', status);
        assert.equal(unchanged.reads.count, 2, `${status}: the message is read again`);

        const edited = await textDecision(t);
        await edited.claimDelete(status);
        edited.afterFirstRead(async () => ({ ...edited.m, content: 'Lunch at noon?' }));
        assert.equal((await edited.execute()).actual, 'delete:duplicate_suppressed;warn:suppressed:message_text_changed', status);
        assert.deepEqual(edited.discord.performed, [], status);

        const gone = await textDecision(t);
        await gone.claimDelete(status);
        gone.afterFirstRead(async () => { throw new AppError('discord_http_404', 502); });
        assert.equal((await gone.execute()).actual, 'delete:duplicate_suppressed;warn:suppressed:discord_http_404', status);
        assert.deepEqual(gone.discord.performed, [], status);
    }
});

test('another message, another slot or an unreadable ledger is not proof of the delete', async t => {
    const f = await textDecision(t);
    await f.claimDelete('unknown');
    const row = { guildId: G, action: 'delete', status: 'success', createdAt: new Date().toISOString() };
    await f.store.beginAction({ ...row, messageId: message(9).messageId, slot: 'delete', detail: f.m.messageId });
    await f.store.beginAction({ ...row, messageId: f.m.messageId, slot: 'dm', detail: '' });
    f.afterFirstRead(async () => ({ ...f.m, content: 'Edited' }));
    assert.equal((await f.execute()).actual, 'delete:duplicate_suppressed;warn:suppressed:message_text_changed');

    const unreadable = await textDecision(t);
    await unreadable.claimDelete('success');
    unreadable.store.pageActions = async () => { throw new Error('database down'); };
    unreadable.afterFirstRead(async () => ({ ...unreadable.m, content: 'Edited' }));
    assert.equal((await unreadable.execute()).actual, 'delete:duplicate_suppressed;warn:suppressed:message_text_changed');
});

// --- 3. Departed authors and the @everyone exemption ---

async function setExemptions(f: Fixture, exemptRoles: string[]) {
    const s = await f.store.getSettings(G);
    await f.store.putSettings(G, { ...s.value, exemptRoles }, s.revision);
}
const banRule = (f: Fixture, overrides: Partial<Rule> = {}) => rule(f.ref, { action: 'ban', deleteMessage: true, secondVerification: true, ...overrides });

test('an @everyone exemption covers an author who left before processing', async t => {
    const f = await fixture(t);
    await enable(f, banRule(f));
    await setExemptions(f, [G]);
    f.discord.members.delete(USER);
    const m = message();
    f.discord.messages.set(m.messageId, m);
    let downloads = 0;
    await new Worker(f.services, async () => { downloads++; return f.image; }).process(m);
    assert.equal(downloads, 0);
    assert.equal(f.control.calls, 0);
    assert.deepEqual(f.discord.performed, []);
    assert.equal((await f.store.all('events', G)).length, 0);
});

test('an author who leaves between processing and execution can still be banned, unless @everyone is exempt by then', async t => {
    for (const exempt of [false, true]) {
        const f = await fixture(t);
        await enable(f, banRule(f));
        const m = message();
        f.discord.messages.set(m.messageId, m);
        // The author is a member when the job starts, and is gone when the evaluation is done.
        const worker = new Worker(f.services, async () => {
            f.discord.members.delete(USER);
            if (exempt) await setExemptions(f, [G]);
            return f.image;
        });
        await worker.process(m);
        const [event] = await f.store.all<ModerationEvent>('events', G);
        assert.deepEqual(f.discord.performed.map(p => p.action), exempt ? [] : ['delete', 'ban']);
        assert.equal(event!.actual, exempt
            ? 'delete:suppressed:protected_or_exempt_member;ban:suppressed:protected_or_exempt_member'
            : 'delete:success;ban:success');
        assert.deepEqual((await f.store.actions(G)).filter(a => a.slot === 'delete' || a.slot === 'user').map(a => a.status), exempt ? [] : ['success', 'success']);
    }
});

test('another exempt role does not protect a departed author, and webhooks keep their own policy', async t => {
    const f = await fixture(t);
    await enable(f, banRule(f));
    await setExemptions(f, ['100000000000000031']);
    f.discord.members.delete(USER);
    const m = message();
    f.discord.messages.set(m.messageId, m);
    await new Worker(f.services, async () => f.image).process(m);
    assert.deepEqual(f.discord.performed.map(p => p.action), ['delete', 'ban']);

    const w = await fixture(t);
    const settings = await enable(w, rule(w.ref, { action: 'delete', deleteMessage: true }));
    const s = await w.store.getSettings(G);
    await w.store.putSettings(G, { ...settings, processWebhooks: true, exemptRoles: [G] }, s.revision);
    const hook: ImageMessage = { ...message(), webhook: true, bot: true };
    w.discord.messages.set(hook.messageId, hook);
    await new Worker(w.services, async () => w.image).process(hook);
    assert.deepEqual(w.discord.performed.map(p => p.action), ['delete']);
});

test('a member-only sanction that missed a departed author is left open for review', async t => {
    const f = await fixture(t);
    await enable(f, rule(f.ref, { action: 'timeout', deleteMessage: true }));
    f.discord.members.delete(USER);
    const m = message();
    assert.equal(m.channelId, CHANNEL);
    f.discord.messages.set(m.messageId, m);
    await new Worker(f.services, async () => f.image).process(m);
    const [event] = await f.store.all<ModerationEvent>('events', G);
    assert.equal(event!.actual, 'delete:success;timeout:suppressed:member_left_guild');
    assert.equal(event!.reviewStatus, 'open');
});
