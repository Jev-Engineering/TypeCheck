import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readdir, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { AppError, type ImageMessage, type ModerationEvent, type Rule, type Audit } from '../shared/domain.js';
import { CONTENT_PRESETS } from '../shared/content.js';
import { TEXT_STARTERS } from '../shared/text-starters.js';
import { Worker } from '../server/worker.js';
import { Services } from '../server/services.js';
import { JevClient } from '../server/jev.js';
import { Throttle, Deferred } from '../server/throttle.js';
import { MemoryDurable } from '../server/durable.js';
import { attachmentURL, downloadAttachment, normalize } from '../server/images.js';
import { makeContentRequest } from '../server/content.js';
import { textDigest } from '../server/text.js';
import type { AnalyticsQuery } from '../shared/analytics.js';
import { fixture, rule, enable, message, G, USER, ADMIN, CHANNEL, PNG, API_KEY } from './helpers.js';

type Fixture = Awaited<ReturnType<typeof fixture>>;
const workerFor = (f: Fixture) => new Worker(f.services, async () => f.image);
const jobs = (f: Fixture) => [...(f.store as any).state.jobs.values()] as { id: string; status: string; message: ImageMessage }[];
async function waitFor(check: () => boolean, ms = 5000) {
    const end = Date.now() + ms;
    while (!check()) { assert.ok(Date.now() < end, 'condition not reached'); await new Promise(r => setTimeout(r, 20)); }
}
async function textSetup(t: Parameters<typeof fixture>[0], overrides: Partial<Rule> = {}) {
    const f = await fixture(t), r = rule(f.ref, { type: 'text', text: structuredClone(TEXT_STARTERS[0]!.definition), referenceId: null, threshold: .9, action: 'warn', ...overrides });
    const s = await f.store.getSettings(G);
    await f.store.putSettings(G, { ...s.value, textModerationEnabled: true }, s.revision);
    await enable(f, r);
    const m: ImageMessage = { ...message(), content: 'Pay a fee at https://prize.example/ to claim your guaranteed prize.', attachments: [] };
    f.discord.messages.set(m.messageId, m);
    return { ...f, r, m };
}
function withEnv(t: Parameters<typeof fixture>[0], values: Record<string, string>) {
    const previous = Object.fromEntries(Object.keys(values).map(k => [k, process.env[k]]));
    Object.assign(process.env, values);
    t.after(() => { for (const [k, v] of Object.entries(previous)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
}
const jevOk = (model: string) => Response.json({ model, answers: { match: { type: 'noul', noul: 0.9 } }, usage: { input_tokens: 1 } });

test('an author who left after posting is still evaluated and their message deleted; member sanctions open for review', async t => {
    const f = await fixture(t); await enable(f, rule(f.ref, { deleteMessage: true }));
    f.discord.members.delete(USER);
    const m = message(); f.discord.messages.set(m.messageId, m);
    await workerFor(f).process(m);
    assert.deepEqual(f.discord.performed.map(p => p.action), ['delete']);
    assert.equal((await f.store.all('evaluations', G)).length, 1);
    const [event] = await f.store.all<ModerationEvent>('events', G);
    assert.equal(event!.actual, 'delete:success;timeout:suppressed:member_left');
    assert.equal(event!.reviewStatus, 'open');
});

test('a caption edit queues the image again only when a content rule reads the posting message', async t => {
    const f = await fixture(t), w = workerFor(f);
    const r = rule(f.ref, { type: 'content', referenceId: null, content: structuredClone(CONTENT_PRESETS[0]!.definition), threshold: .7, action: 'warn' });
    r.content!.contextSource = 'posting_message';
    await enable(f, r);
    const first: ImageMessage = { ...message(1), content: 'nice picture' };
    await w.ingest(first); await w.ingest({ ...first, content: 'DM me to buy' });
    assert.equal(jobs(f).length, 1, 'message context disabled: the caption is not read, so no new job');
    assert.equal(jobs(f)[0]!.message.textDigest, undefined);
    const s = await f.store.getSettings(G); await f.store.putSettings(G, { ...s.value, contentMessageContext: true }, s.revision);
    const second: ImageMessage = { ...message(2), content: 'nice picture' };
    await w.ingest(second); await w.ingest(second); await w.ingest({ ...second, content: 'DM me to buy' });
    const queued = jobs(f).filter(j => j.message.messageId === second.messageId);
    assert.equal(queued.length, 2);
    assert.ok(queued.every(j => j.message.content === undefined && typeof j.message.textDigest === 'string'));
});

test('an image with an empty or whitespace caption gets no posting-message context; a non-empty caption still does', async t => {
    const f = await fixture(t), w = workerFor(f);
    const r = rule(f.ref, { type: 'content', referenceId: null, content: structuredClone(CONTENT_PRESETS[0]!.definition), threshold: .7, action: 'warn' });
    r.content!.contextSource = 'posting_message';
    await enable(f, r);
    const s = await f.store.getSettings(G); await f.store.putSettings(G, { ...s.value, contentMessageContext: true }, s.revision);
    const empty: ImageMessage = { ...message(1), content: '' }, blank: ImageMessage = { ...message(2), content: ' \n\t ' }, captioned: ImageMessage = { ...message(3), content: 'DM me to buy' };
    for (const m of [empty, blank, captioned]) await w.ingest(m);
    const digest = (m: ImageMessage) => jobs(f).find(j => j.message.messageId === m.messageId)!.message.textDigest;
    // The image itself is still queued; only the caption digest (which would start a text evaluation) is left out.
    assert.equal(jobs(f).length, 3);
    assert.equal(digest(empty), undefined);
    assert.equal(digest(blank), undefined);
    assert.equal(digest(captioned), textDigest(captioned.content));
});

test('a failed deferral or finish write neither ends the worker loop nor leaves the job processing', async t => {
    const f = await fixture(t), codes: string[] = [];
    const w = new Worker(f.services, async () => f.image, true, code => codes.push(code));
    w.historyStep = async () => false;
    const deferredMessage = message(1);
    await f.store.enqueue(deferredMessage); await f.store.enqueue(message(2));
    const change = f.store.durable.change.bind(f.store.durable); let failDelay = true;
    f.store.durable.change = (async (id: string, ...rest: unknown[]) => {
        if (id.startsWith('job:') && failDelay) { failDelay = false; throw new AppError('database_unavailable', 503); }
        return (change as (...a: unknown[]) => Promise<unknown>)(id, ...rest);
    }) as typeof f.store.durable.change;
    const finish = f.store.finish.bind(f.store); let failFinish = true;
    f.store.finish = async (id, error) => { if (failFinish) { failFinish = false; throw new AppError('database_unavailable', 503); } return finish(id, error); };
    w.process = async m => { if (m.messageId === deferredMessage.messageId) throw new Deferred(Date.now() + 60000); };
    const running = w.run();
    await waitFor(() => jobs(f).some(j => j.status === 'done'));
    w.stop(); await running;
    assert.deepEqual(jobs(f).map(j => j.status).sort(), ['done', 'queued']);
    assert.deepEqual(codes, ['job_defer_failed:database_unavailable', 'job_settle_failed:database_unavailable']);
});

test('historical step failures are reported instead of silently dropped', async t => {
    const f = await fixture(t), codes: string[] = [];
    const w = new Worker(f.services, async () => f.image, true, code => codes.push(code));
    w.historyStep = async () => { w.stop(); throw new AppError('scan_store_unavailable', 503); };
    await w.run();
    assert.deepEqual(codes, ['historical_step_failed:scan_store_unavailable']);
});

test('gateway health keeps refreshing while a long job runs', async t => {
    const f = await fixture(t), w = workerFor(f), id = 'gateway:' + f.discord.botId;
    w.heartbeatMs = 20; w.historyStep = async () => false;
    await f.store.enqueue(message());
    let dues: number[] = [];
    w.process = async () => {
        const before = (await f.store.durable.get(id))!.due;
        await new Promise(r => setTimeout(r, 120));
        dues = [before, (await f.store.durable.get(id))!.due];
        w.stop();
    };
    await w.run();
    assert.ok(dues[1]! > dues[0]!);
});

test('a retry reuses attachments already evaluated before a later attachment was deferred', async t => {
    const f = await fixture(t); await enable(f, rule(f.ref));
    const m = message(); m.attachments.push(message(2).attachments[0]!); f.discord.messages.set(m.messageId, m);
    const downloads: string[] = []; let defer = true;
    const w = new Worker(f.services, async a => {
        downloads.push(a.id);
        if (a.id === m.attachments[1]!.id && defer) { defer = false; throw new Deferred(Date.now() + 1000, 'cdn_rate_limit_deferred'); }
        return f.image;
    });
    await assert.rejects(w.process(m), Deferred);
    assert.equal(f.discord.performed.length, 0);
    await w.process(m);
    assert.deepEqual(downloads, [m.attachments[0]!.id, m.attachments[1]!.id, m.attachments[1]!.id]);
    assert.equal(f.discord.performed.length, 1);
});

test('rule tests and live text moderation have separate admission; a busy live pool defers the job', async t => {
    const f = await textSetup(t), settings = (await f.store.getSettings(G)).value;
    const inFlight = (f.services as any).textInFlight as { test: number; live: number };
    inFlight.test = 2;
    assert.equal((await f.services.evaluateText(G, f.m.content, [f.r], [], settings)).matches.length, 1);
    await assert.rejects(f.services.testTextRule(G, ADMIN, f.r.id, f.m.content), /text_concurrency_limit/);
    inFlight.test = 0; inFlight.live = 2;
    const w = new Worker(f.services, async () => normalize(PNG)); await w.ingest(f.m); const job = (await f.store.claim())!;
    await assert.rejects(w.process(job.message), (e: unknown) => e instanceof Deferred && e.code === 'text_concurrency_deferred');
    assert.equal((await f.store.all('events', G)).length, 0);
    assert.equal((await f.store.all('evaluations', G)).length, 0);
});

test('a message deleted between evaluation and enforcement records an open review event', async t => {
    const f = await fixture(t); await enable(f, rule(f.ref));
    const m = message(); f.discord.messages.set(m.messageId, m);
    await new Worker(f.services, async () => { f.discord.messages.delete(m.messageId); return f.image; }).process(m);
    assert.equal(f.discord.performed.length, 0);
    const [event] = await f.store.all<ModerationEvent>('events', G);
    assert.equal(event!.reason, 'source_message_unavailable');
    assert.equal(event!.reviewStatus, 'open');
});

test('a retry after an earlier successful delete does not refetch the deleted message for text evidence', async t => {
    const f = await textSetup(t, { deleteMessage: true });
    const preflight = f.discord.preflight.bind(f.discord); let refuseWarn = true;
    f.discord.preflight = async (m, a, s) => { if (a === 'warn' && refuseWarn) { refuseWarn = false; throw new AppError('discord_http_503', 502); } return preflight(m, a, s); };
    const w = new Worker(f.services, async () => normalize(PNG)); await w.ingest(f.m); const job = (await f.store.claim())!;
    await w.process(job.message);
    assert.deepEqual(f.discord.performed.map(p => p.action), ['delete']);
    const current = f.discord.currentMessage.bind(f.discord); let reads = 0;
    f.discord.currentMessage = async (c, id) => { if (++reads > 2) throw new AppError('discord_http_404', 502); return current(c, id); };
    await new Worker(f.services, async () => normalize(PNG)).process(job.message);
    assert.deepEqual(f.discord.performed.map(p => p.action), ['delete', 'warn']);
    assert.equal(reads, 2);
});

test('an exhausted deployment budget creates no guild attempt, and a refused guild attempt returns its deployment slot', async t => {
    withEnv(t, { JEV_DAILY_REQUEST_LIMIT: '1', JEV_MIN_INTERVAL_MS: '0' });
    let calls = 0, attempts = 0;
    const client = new JevClient((async () => { calls++; return jevOk('model'); }) as typeof fetch, undefined, new Throttle(new MemoryDurable()));
    const o = { key: API_KEY, model: 'model', mode: 'exact' as const, onAttempt: async () => { attempts++; } };
    await assert.rejects(client.compare(Buffer.from('a'), Buffer.from('b'), { ...o, onAttempt: async () => { throw new AppError('daily_jev_call_budget_exhausted', 429); } }), /daily_jev_call_budget_exhausted/);
    await client.compare(Buffer.from('a'), Buffer.from('b'), o);
    await assert.rejects(client.compare(Buffer.from('a'), Buffer.from('b'), o), /jev_account_budget_exhausted/);
    assert.equal(attempts, 1); assert.equal(calls, 1);
});

test('a failed dispatch write returns its deployment slot and sends no request', async t => {
    withEnv(t, { JEV_DAILY_REQUEST_LIMIT: '1', JEV_MIN_INTERVAL_MS: '0' });
    let calls = 0;
    const client = new JevClient((async () => { calls++; return jevOk('model'); }) as typeof fetch, undefined, new Throttle(new MemoryDurable()));
    const o = { key: API_KEY, model: 'model', mode: 'exact' as const, onAttempt: async () => { } };
    await assert.rejects(client.compare(Buffer.from('a'), Buffer.from('b'), { ...o, onDispatch: async () => { throw new AppError('database_unavailable', 503); } }), /database_unavailable/);
    assert.equal(calls, 0);
    await client.compare(Buffer.from('a'), Buffer.from('b'), o);
    await assert.rejects(client.compare(Buffer.from('a'), Buffer.from('b'), o), /jev_account_budget_exhausted/);
    assert.equal(calls, 1);
});

test('a non-OK CDN response body is cancelled and a malformed attachment URL is a typed rejection', async () => {
    const a = message().attachments[0]!; let cancelled = false;
    const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(5)); }, cancel() { cancelled = true; } });
    await assert.rejects(downloadAttachment(a, CHANNEL, (async () => new Response(body, { status: 500 })) as typeof fetch), /attachment_download_failed/);
    assert.ok(cancelled);
    assert.throws(() => attachmentURL({ ...a, url: 'not a url' }, CHANNEL), (e: unknown) => e instanceof AppError && e.code === 'untrusted_attachment_url');
});

test('object collection sweeps stale temporary files and tolerates files that vanish mid-sweep', async t => {
    const f = await fixture(t), dir = join(f.objects.root, G), sha = 'a'.repeat(64);
    await mkdir(dir, { recursive: true });
    const stale = `${sha}.jpg.${randomUUID()}.tmp`, fresh = `${sha}.jpg.${randomUUID()}.tmp`;
    await writeFile(join(dir, stale), 'x'); await writeFile(join(dir, fresh), 'x');
    const old = new Date(Date.now() - 2 * 86400000); await utimes(join(dir, stale), old, old);
    await symlink(join(dir, 'missing'), join(dir, `${'b'.repeat(64)}.jpg`));
    await f.objects.collect(G, new Set([f.ref.objectKey]));
    const left = await readdir(dir);
    assert.ok(!left.includes(stale)); assert.ok(left.includes(fresh)); assert.ok(left.includes(f.ref.objectKey.split('/')[1]!));
});

test('concurrent provider failures raise one unhealthy alert', async t => {
    const f = await fixture(t), model = (await f.store.getSettings(G)).value.model;
    f.control.fail = true;
    const results = await Promise.allSettled([f.services.call(G, PNG, PNG, 'exact', model), f.services.call(G, PNG, PNG, 'exact', model)]);
    assert.ok(results.every(r => r.status === 'rejected'));
    assert.equal((await f.store.all<Audit>('audit', G)).filter(a => a.event === 'jev.unhealthy').length, 1);
});

test('rule test accounting looks up its own correlation over a window that spans UTC midnight', async t => {
    const f = await fixture(t);
    const jev = new JevClient((async (_u: unknown, init?: RequestInit) => {
        const request = JSON.parse(await ((init!.body as FormData).get('request') as Blob).text()) as ReturnType<typeof makeContentRequest>['request'];
        return Response.json({ model: request.model, usage: { input_tokens: 100, output_tokens: 0 }, answers: Object.fromEntries(Object.entries(request.questions).map(([id, q]) => [id, q.type === 'noul' ? { type: 'noul', noul: .9 } : { type: 'choice', choice: id === 'context' ? 'solicitation' : 'readable', confidence: 1, probabilities: Object.fromEntries(Object.keys(q.criteria).map(k => [k, k === (id === 'context' ? 'solicitation' : 'readable') ? 1 : 0])) }])) });
    }) as typeof fetch, async () => { });
    const services = new Services(f.store, f.objects, f.vault, jev, f.discord);
    const r = rule(f.ref, { type: 'content', referenceId: null, content: structuredClone(CONTENT_PRESETS[0]!.definition), threshold: .7, action: 'warn' });
    await f.store.put('rules', r, 0);
    const queries: AnalyticsQuery[] = [], attempts = f.store.analytics.attempts.bind(f.store.analytics);
    f.store.analytics.attempts = async (g, q) => { queries.push(q); return attempts(g, q); };
    const result = await services.testRule(G, ADMIN, r.id, f.image);
    assert.equal(queries.length, 1);
    assert.ok(queries[0]!.correlationId);
    assert.equal(queries[0]!.start, new Date(Date.parse(new Date().toISOString().slice(0, 10)) - 6 * 86400000).toISOString().slice(0, 10));
    assert.equal(result.accounting!.attempts, 1);
});
