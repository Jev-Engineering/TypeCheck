import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { readdir, readFile, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AppError, DEFAULT_SETTINGS, type Action, type ImageMessage, type MemberInfo, type ReferenceImage } from '../shared/domain.js';
import type { Config } from '../server/config.js';
import { assertNoGuildLock, guardGuildLock, openDatabase } from '../server/database.js';
import { DiscordRest } from '../server/discord.js';
import { createHttp } from '../server/http.js';
import { downloadAttachment, normalize, ObjectStore, setAttachmentThrottle } from '../server/images.js';
import { JevClient } from '../server/jev.js';
import { runMaintenancePass } from '../server/main.js';
import { MySqlStore } from '../server/mysql.js';
import type { MySqlPool } from '../server/mysql-pool.js';
import { PostgresStore, type SqlClient, type SqlPool } from '../server/postgres.js';
import { Services } from '../server/services.js';
import { seedStarterReferences } from '../server/starter-references.js';
import type { Store } from '../server/store.js';
import { Throttle } from '../server/throttle.js';
import { MemoryDurable } from '../server/durable.js';
import { Worker } from '../server/worker.js';
import { API_KEY, CHANNEL, FakeDiscord, G, G2, PNG, enable, fixture, message, rule } from './helpers.js';

const DAY = 86400000;
const OTHER_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

function gate() {
    let open!: () => void;
    const opened = new Promise<void>(r => { open = r; });
    return { open, opened };
}
const pathOf = (objects: ObjectStore, key: string) => join(objects.root, key);
const exists = (objects: ObjectStore, key: string) => stat(pathOf(objects, key)).then(() => true, () => false);
async function ageBy(objects: ObjectStore, key: string, ms: number) {
    const at = new Date(Date.now() - ms);
    await utimes(pathOf(objects, key), at, at);
}

async function uploads(t: TestContext) {
    const f = await fixture(t);
    const config: Config = {
        port: 0, databaseUrl: '', publicOrigin: 'http://localhost:3000', clientId: '100000000000000001',
        clientSecret: 'test-client-secret', botToken: 'test-bot-token', masterKey: randomBytes(32).toString('base64'),
        objectDir: f.objects.root, model: 'jev-v2', migrateOnStart: false, production: false, enforcementApproved: false, apiOnly: false,
    };
    const server = createHttp(f.services, config);
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    t.after(() => new Promise<void>(r => server.close(() => r())));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const send = async (path: string, body: unknown, token?: string) => {
        const res = await fetch(base + path, {
            method: 'POST',
            headers: { Origin: config.publicOrigin, 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
            body: JSON.stringify(body),
        });
        return { status: res.status, data: await res.json() as any };
    };
    const start = await send('/api/auth/start', {});
    const token = (await send('/api/auth/exchange', { code: 'admin-code', nonce: start.data.nonce, guildId: G })).data.sessionToken as string;
    const image = await normalize(OTHER_PNG), key = `${G}/${image.sha256}.jpg`;
    const upload = (name: string) => send(`/api/g/${G}/images`, { name, groupId: null, enabled: true, base64: OTHER_PNG.toString('base64') }, token);
    const rows = async () => (await f.store.all<ReferenceImage>('images', G)).filter(i => i.objectKey === key);
    return { ...f, upload, rows, image, key };
}

// --- 1. Writers that share one content key ---

test('a rolled-back upload leaves the shared object for a concurrent upload of the same image', async t => {
    const f = await uploads(t), withGuild = f.store.withGuild.bind(f.store), put = f.objects.put.bind(f.objects);
    const bothWritten = gate(), firstFailed = gate();
    let puts = 0, transactions = 0;
    f.objects.put = async (guild, image) => {
        const key = await put(guild, image);
        if (++puts === 2) bothWritten.open();
        return key;
    };
    f.store.withGuild = async <T>(guild: string, work: (tx: Store) => Promise<T>): Promise<T> => {
        if (++transactions === 1) {
            await bothWritten.opened;
            return withGuild(guild, async tx => { await work(tx); throw new AppError('injected_rollback', 503); });
        }
        // The second writer has written the object but has no row yet while the first one gives up.
        await firstFailed.opened;
        return withGuild(guild, work);
    };
    const first = f.upload('first').then(r => { firstFailed.open(); return r; });
    while (!transactions) await new Promise(r => setTimeout(r, 5));
    const second = f.upload('second');
    const results = await Promise.all([first, second]);
    assert.deepEqual(results.map(r => r.status), [503, 201]);
    assert.deepEqual((await f.rows()).map(i => i.name), ['second']);
    assert.deepEqual(await f.objects.get(G, f.key), f.image.bytes, 'the committed row must keep its object');
});

test('an upload whose COMMIT result is unknown keeps its object, even when the row only becomes visible later', async t => {
    const f = await uploads(t), withGuild = f.store.withGuild.bind(f.store);
    let commitLate!: () => Promise<unknown>;
    f.store.withGuild = async (guild, work) => {
        // The connection drops during COMMIT: the caller sees an error and no row, then the commit lands.
        commitLate = () => withGuild(guild, work);
        throw Object.assign(new Error('Connection lost'), { code: 'ECONNRESET' });
    };
    assert.equal((await f.upload('late')).status, 500);
    assert.deepEqual(await f.rows(), []);
    assert.ok(await exists(f.objects, f.key));
    f.store.withGuild = withGuild;
    await commitLate();
    assert.equal((await f.rows()).length, 1);
    await runMaintenancePass(f.store, f.objects);
    assert.deepEqual(await f.objects.get(G, f.key), f.image.bytes);
});

test('starter seeding that rolls back leaves an object that a concurrent writer is about to reference', async t => {
    const f = await fixture(t), withGuild = f.store.withGuild.bind(f.store);
    const manifest = JSON.parse(await readFile(join(process.cwd(), 'data/scams/manifest.json'), 'utf8')) as { images: { file: string }[] };
    const image = await normalize(await readFile(join(process.cwd(), 'data/scams', manifest.images[0]!.file)));
    let shared = '';
    f.store.withGuild = async () => {
        shared = await f.objects.put(G2, image);
        throw new AppError('injected_rollback', 503);
    };
    await assert.rejects(seedStarterReferences(f.services, G2, process.cwd()), /injected_rollback/);
    f.store.withGuild = withGuild;
    await f.store.withGuild(G2, async () => f.objects.assertPresent(G2, shared));
    assert.deepEqual(await f.objects.get(G2, shared), image.bytes);
});

test('a row is never committed for an object that has disappeared', async t => {
    const f = await uploads(t), withGuild = f.store.withGuild.bind(f.store);
    f.store.withGuild = async (guild, work) => {
        await unlink(pathOf(f.objects, f.key));
        return withGuild(guild, work);
    };
    const result = await f.upload('gone');
    assert.equal(result.status, 409);
    assert.equal(result.data.error, 'image_object_changed_retry');
    assert.deepEqual(await f.rows(), []);
    await assert.rejects(f.objects.assertPresent(G2, f.key), /cross_guild_object/);

    // Another replica removes one starter object before the seeding transaction.
    f.store.withGuild = async (guild, work) => {
        await unlink(join(f.objects.root, G2, (await readdir(join(f.objects.root, G2)))[0]!));
        return withGuild(guild, work);
    };
    await assert.rejects(seedStarterReferences(f.services, G2, process.cwd()), /image_object_changed_retry/);
    assert.equal((await f.store.getSettings(G2)).revision, 1);
    f.store.withGuild = withGuild;
    await seedStarterReferences(f.services, G2, process.cwd());
    assert.equal((await f.store.all('images', G2)).length, 33);
});

// --- 2. Deferred collection and object age ---

test('maintenance collects the object of a failed upload after 24 hours, and never a referenced one', async t => {
    const f = await uploads(t), withGuild = f.store.withGuild.bind(f.store);
    f.store.withGuild = async () => { throw new AppError('injected_rollback', 503); };
    assert.equal((await f.upload('failed')).status, 503);
    f.store.withGuild = withGuild;

    await ageBy(f.objects, f.key, DAY - 60000);
    await ageBy(f.objects, f.ref.objectKey, 30 * DAY);
    await runMaintenancePass(f.store, f.objects);
    assert.ok(await exists(f.objects, f.key), 'younger than 24 hours');

    await ageBy(f.objects, f.key, DAY + 60000);
    await runMaintenancePass(f.store, f.objects);
    assert.deepEqual(await readdir(join(f.objects.root, G)), [f.ref.objectKey.split('/')[1]], 'orphan gone, no temporary files, old referenced object kept');
});

test('writing an old orphan again renews its age, so a collector pass before COMMIT keeps it', async t => {
    const f = await uploads(t), withGuild = f.store.withGuild.bind(f.store);
    await f.objects.put(G, f.image);
    await ageBy(f.objects, f.key, 3 * DAY);
    f.store.withGuild = async (guild, work) => {
        // The collector listed the rows before this upload commits.
        await runMaintenancePass(f.store, f.objects);
        return withGuild(guild, work);
    };
    assert.equal((await f.upload('renewed')).status, 201);
    assert.ok(Date.now() - (await stat(pathOf(f.objects, f.key))).mtimeMs < 60000);
    assert.deepEqual(await f.objects.get(G, f.key), f.image.bytes);
});

// The collector and the writer reach every age through this private method, so a test can pause there.
type Seam = { age(file: string): Promise<number | null> };
const orphanOf = async (objects: ObjectStore, image: Awaited<ReturnType<typeof normalize>>) => {
    const key = await objects.put(G, image);
    await ageBy(objects, key, 3 * DAY);
    return key;
};
const claimsIn = async (objects: ObjectStore) => (await readdir(join(objects.root, G))).filter(f => f.endsWith('.claim'));

test('an object renewed after its age was read is kept in place and never moved', async t => {
    const f = await fixture(t), image = await normalize(OTHER_PNG), key = await orphanOf(f.objects, image);
    const writer = new ObjectStore(f.objects.root), seam = f.objects as unknown as Seam, age = seam.age.bind(f.objects);
    let reads = 0, inode = 0;
    seam.age = async file => {
        const value = await age(file);
        // The collector has seen an old file and has not claimed it yet. A writer finishes and may commit.
        if (++reads === 1) { await writer.put(G, image); inode = (await stat(pathOf(writer, key))).ino; }
        else assert.equal((await stat(pathOf(writer, key))).ino, inode, 'readers find the committed file throughout');
        return value;
    };
    await f.objects.collect(G, new Set([f.ref.objectKey]));
    assert.equal(reads, 2, 'the age is read again under the claim');
    assert.equal((await stat(pathOf(writer, key))).ino, inode);
    assert.deepEqual(await writer.get(G, key), image.bytes);
    assert.equal((await readdir(join(f.objects.root, G))).length, 2, 'no claim or temporary file is left');
});

test('a writer that publishes under a claim waits, and restores the file that the collector removed', async t => {
    const f = await fixture(t), image = await normalize(OTHER_PNG), key = await orphanOf(f.objects, image);
    const writer = new ObjectStore(f.objects.root), seam = f.objects as unknown as Seam, age = seam.age.bind(f.objects);
    let reads = 0, returned = false, put!: Promise<string>;
    seam.age = async file => {
        const value = await age(file);
        if (++reads === 2) {
            // Decided on the old age; the writer now replaces the file before the collector's unlink.
            put = writer.put(G, image).then(k => { returned = true; return k; });
            while ((await age(file))! > DAY) await new Promise(r => setTimeout(r, 1));
            await new Promise(r => setTimeout(r, 50));
            assert.equal(returned, false, 'put() must not report success while a claim is open');
        }
        return value;
    };
    await f.objects.collect(G, new Set([f.ref.objectKey]));
    assert.equal(await put, key);
    assert.deepEqual(await writer.get(G, key), image.bytes);
    assert.deepEqual(await claimsIn(writer), []);
});

test('a failed or stalled collector leaves the object where it is', async t => {
    const f = await fixture(t), image = await normalize(OTHER_PNG), key = await orphanOf(f.objects, image);
    const seam = f.objects as unknown as Seam, age = seam.age.bind(f.objects), keep = new Set([f.ref.objectKey]);
    let reads = 0;
    seam.age = async file => { if (++reads === 2) throw Object.assign(new Error('stale handle'), { code: 'ESTALE' }); return age(file); };
    await assert.rejects(f.objects.collect(G, keep), /stale handle/);
    assert.deepEqual(await f.objects.get(G, key), image.bytes);
    assert.deepEqual(await claimsIn(f.objects), []);

    // Stalled for longer than writers respect a claim: too late to delete.
    const now = performance.now.bind(performance);
    let stall = 0;
    t.mock.method(performance, 'now', () => now() + stall);
    reads = 0;
    seam.age = async file => { const value = await age(file); if (++reads === 2) stall = 3600000; return value; };
    await f.objects.collect(G, keep);
    assert.deepEqual(await f.objects.get(G, key), image.bytes);

    seam.age = age;
    await f.objects.collect(G, keep);
    assert.equal(await exists(f.objects, key), false, 'a later pass still collects it');
});

// Runs `script` in its own process, which kills itself with SIGKILL, so no cleanup code runs.
function killed(root: string, key: string, script: string) {
    const url = new URL('../server/images.js', import.meta.url).href;
    const code = `
        const { ObjectStore } = await import(${JSON.stringify(url)});
        const fs = (await import('node:fs')).default;
        const store = new ObjectStore(${JSON.stringify(root)}), guild = ${JSON.stringify(G)}, key = ${JSON.stringify(key)};
        const age = store.age.bind(store), die = () => { process.kill(process.pid, 'SIGKILL'); return new Promise(() => {}); };
        ${script}
        process.exit(0);`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 20000 });
    assert.equal(child.signal, 'SIGKILL', child.stderr);
}

test('a collector process killed at any step loses no committed image, and the key recovers', async t => {
    const steps = {
        // Holding the claim, before the unlink.
        claimed: { script: 'let n = 0; store.age = async f => f.endsWith(key) && ++n === 2 ? die() : age(f); await store.collect(guild, new Set());', left: true },
        // After the unlink, before the claim is removed.
        unlinked: {
            script: `const fsp = (await import('node:fs/promises')).default, unlink = fsp.unlink;
                fsp.unlink = async p => p.endsWith('.claim') ? die() : unlink(p);
                (await import('node:module')).syncBuiltinESMExports();
                await store.collect(guild, new Set());`,
            left: false,
        },
    };
    for (const [name, { script, left }] of Object.entries(steps)) {
        const f = await fixture(t), image = await normalize(OTHER_PNG), key = await orphanOf(f.objects, image);
        // f.ref is committed and fresh in the same directory, although this pass does not list it.
        killed(f.objects.root, key, script);
        assert.deepEqual(await f.objects.get(G, f.ref.objectKey), f.image.bytes, name);
        assert.equal(await exists(f.objects, key), left, name);
        const claims = await claimsIn(f.objects);
        assert.equal(claims.length, 1, name);

        // The dead process might still be running for all a writer knows, so put() does not vouch for the file.
        await assert.rejects(f.objects.put(G, image), (e: unknown) => e instanceof AppError && e.code === 'image_object_busy_retry' && e.status === 503);
        await f.objects.put(G2, image);

        // Once the claim has expired the same upload works, and maintenance sweeps the claim.
        await ageBy(f.objects, `${G}/${claims[0]!}`, 11 * 60000);
        assert.equal(await f.objects.put(G, image), key, name);
        await f.objects.collect(G, new Set([f.ref.objectKey]));
        assert.deepEqual(await f.objects.get(G, key), image.bytes, name);
        assert.deepEqual(await claimsIn(f.objects), [], name);
    }
});

test('a writer process killed during publication leaves a complete object or none', async t => {
    const patch = (body: string) => `const fsp = (await import('node:fs/promises')).default, rename = fsp.rename; fsp.rename = async (a, b) => { ${body} };
        (await import('node:module')).syncBuiltinESMExports();
        const image = { bytes: fs.readFileSync(store.root + '/source'), sha256: key.slice(-68, -4), width: 1, height: 1 };
        await store.put(guild, image);`;
    for (const [when, body] of [['before', 'return die();'], ['after', 'await rename(a, b); return die();']] as const)
        for (const present of [false, true]) {
            const f = await fixture(t), image = await normalize(OTHER_PNG), key = `${G}/${image.sha256}.jpg`;
            if (present) await orphanOf(f.objects, image);
            await writeFile(join(f.objects.root, 'source'), image.bytes);
            killed(f.objects.root, key, patch(body));
            const name = `${when} rename, ${present ? 'over an old object' : 'new object'}`;
            assert.equal(await exists(f.objects, key), present || when === 'after', name);
            if (present || when === 'after') assert.deepEqual(await f.objects.get(G, key), image.bytes, name);

            // The next upload is not blocked, and the dead writer's temporary file goes after a day.
            assert.equal(await f.objects.put(G, image), key, name);
            for (const file of await readdir(join(f.objects.root, G)))
                if (file.endsWith('.tmp')) await ageBy(f.objects, `${G}/${file}`, DAY + 60000);
            await f.objects.collect(G, new Set([f.ref.objectKey]));
            assert.deepEqual((await readdir(join(f.objects.root, G))).sort(), [f.ref.objectKey, key].map(k => k.split('/')[1]!).sort(), name);
            assert.deepEqual(await f.objects.get(G, key), image.bytes, name);
        }
});

test('an expired claim or an unrelated one does not hold up a writer', async t => {
    const f = await fixture(t), image = await normalize(OTHER_PNG), key = `${G}/${image.sha256}.jpg`;
    const expired = `${key}.${randomUUID()}.claim`;
    await writeFile(pathOf(f.objects, expired), '');
    await ageBy(f.objects, expired, 11 * 60000);
    await writeFile(pathOf(f.objects, `${f.ref.objectKey}.${randomUUID()}.claim`), '');
    const start = Date.now();
    assert.equal(await f.objects.put(G, image), key);
    assert.ok(Date.now() - start < 1500);
});

// --- 3. No network call under a guild lock ---

class LockCheckedDiscord extends FakeDiscord {
    calls: string[] = [];
    private check(name: string) { this.calls.push(name); assertNoGuildLock(); }
    override async memberInfo(guild: string, user: string): Promise<MemberInfo> { this.check('memberInfo'); return super.memberInfo(guild, user); }
    override async currentMessage(channel: string, id: string) { this.check('currentMessage'); return super.currentMessage(channel, id); }
    override async preflight(...args: Parameters<FakeDiscord['preflight']>) { this.check('preflight'); return super.preflight(...args); }
    override async perform(m: ImageMessage, action: Action, seconds: number, reason: string) { this.check('perform'); return super.perform(m, action, seconds, reason); }
    override async notify(guild: string, channel: string, content: string) { this.check('notify'); return super.notify(guild, channel, content); }
    override async dm(user: string, content: string) { this.check('dm'); return super.dm(user, content); }
}

test('Discord, Jev and CDN clients refuse to start inside a guild lock and send nothing', async t => {
    const f = await fixture(t), store = guardGuildLock(f.store);
    let sent = 0;
    const http = (async () => { sent++; return Response.json({ id: G }); }) as typeof fetch;
    const rest = new DiscordRest('token', 'client', 'secret', http), jev = new JevClient(http, async () => { }, new Throttle(f.store.durable));
    rest.throttle = new Throttle(f.store.durable);
    setAttachmentThrottle(new Throttle(new MemoryDurable()));
    t.after(() => setAttachmentThrottle(undefined));
    let attempts = 0;
    const options = { key: API_KEY, model: DEFAULT_SETTINGS.model, mode: 'exact' as const, onAttempt: async () => { attempts++; } };
    const refused = (e: unknown) => e instanceof AppError && e.code === 'network_io_inside_guild_lock';
    const rowsBefore = f.store.durable.rows.size;
    await store.withGuild(G, async tx => {
        const checkAll = async () => {
            await assert.rejects(rest.request(`/guilds/${G}`), refused);
            await assert.rejects(rest.exchange('code'), refused);
            await assert.rejects(rest.oauthIdentity('access-token'), refused);
            await assert.rejects(jev.compare(PNG, PNG, options), refused);
            await assert.rejects(downloadAttachment(message().attachments[0]!, CHANNEL, http), refused);
        };
        await checkAll();
        // Work started on another tick of the same transaction is still inside the lock.
        await new Promise(r => setTimeout(r, 5));
        await checkAll();
        assert.ok(tx);
    });
    assert.equal(sent, 0);
    assert.equal(attempts, 0);
    assert.equal(f.store.durable.rows.size, rowsBefore, 'no throttle lease or quota row either');
    assert.equal((await rest.request(`/guilds/${G}`)).id, G);
    assert.equal(sent, 1);
});

test('the lock check covers only the holder and ends with the lock, also after a rollback', async t => {
    const f = await fixture(t), store = guardGuildLock(f.store);
    const entered = gate(), finish = gate();
    let detached!: Promise<string>;
    const released = gate();
    const holder = store.withGuild(G, async () => {
        detached = released.opened.then(() => { assertNoGuildLock(); return 'allowed'; });
        entered.open();
        await finish.opened;
        assert.throws(assertNoGuildLock, /network_io_inside_guild_lock/);
        throw new Error('injected_rollback');
    });
    await entered.opened;
    assertNoGuildLock();
    finish.open();
    await assert.rejects(holder, /injected_rollback/);
    released.open();
    assert.equal(await detached, 'allowed');
    assertNoGuildLock();
});

function scriptedSql() {
    const log: string[] = [];
    const client: SqlClient & { destroy(): void } = {
        async query(sql) { log.push(sql.split(' ')[0]!); return { rows: [{ id: G, settings: DEFAULT_SETTINGS, revision: 1 }], rowCount: 1 }; },
        release() { log.push('release'); },
        destroy() { log.push('destroy'); },
    };
    return { log, client, pool: { query: client.query, connect: async () => client, end: async () => { } } as unknown as SqlPool & MySqlPool };
}

test('both SQL stores hold the lock context through nested work and release their connection', async () => {
    for (const make of [(p: SqlPool) => new PostgresStore(p), (p: SqlPool) => new MySqlStore(p as MySqlPool)]) {
        const { pool, log } = scriptedSql(), store = guardGuildLock<Store>(make(pool));
        await store.withGuild(G, async tx => {
            assert.throws(assertNoGuildLock, /network_io_inside_guild_lock/);
            await tx.withGuild(G, async () => { assert.throws(assertNoGuildLock, /network_io_inside_guild_lock/); });
            assert.throws(assertNoGuildLock, /network_io_inside_guild_lock/, 'nested work must not end the outer lock');
        });
        assertNoGuildLock();
        assert.equal(log.filter(s => s === 'BEGIN').length, 1);
        assert.deepEqual(log.slice(-2), ['COMMIT', 'release']);
    }
});

test('openDatabase returns a store with the lock check installed', async () => {
    const { pool, store } = await openDatabase('postgres://user:pass@127.0.0.1:1/unused');
    const { client } = scriptedSql();
    pool.connect = async () => client;
    try {
        await store.withGuild(G, async () => { assert.throws(assertNoGuildLock, /network_io_inside_guild_lock/); });
        assertNoGuildLock();
    } finally {
        await pool.end();
    }
});

test('evaluation, enforcement, notification, seeding and uploads make no network call under a guild lock', async t => {
    const f = await fixture(t), discord = new LockCheckedDiscord();
    guardGuildLock(f.store);
    let provider = 0;
    const jev = new JevClient((async (_url: unknown, init?: RequestInit) => {
        provider++;
        assertNoGuildLock();
        assert.ok(init);
        return Response.json({ model: DEFAULT_SETTINGS.model, usage: { input_tokens: 1 }, answers: { match: { type: 'noul', noul: 0.9999 } } });
    }) as typeof fetch, async () => { });
    const services = new Services(f.store, f.objects, f.vault, jev, discord);
    const r = rule(f.ref, { action: 'ban', deleteMessage: true, secondVerification: true });
    await enable(f, r);
    const s = await f.store.getSettings(G);
    await f.store.putSettings(G, { ...s.value, logChannel: CHANNEL, dmNotify: true }, s.revision);
    const m = message();
    discord.messages.set(m.messageId, m);
    const worker = new Worker(services, async () => { assertNoGuildLock(); return f.image; });
    await worker.ingest(m);
    await worker.process((await f.store.claim())!.message);
    assert.deepEqual(discord.performed.map(p => p.action), ['delete', 'ban']);
    assert.equal(discord.notifications.length, 2);
    assert.ok(provider > 0);
    assert.deepEqual([...new Set(discord.calls)].sort(), ['currentMessage', 'dm', 'memberInfo', 'notify', 'perform', 'preflight']);

    // Object files are written before the lock as well.
    const put = f.objects.put.bind(f.objects);
    let puts = 0;
    f.objects.put = async (guild, image) => { puts++; assertNoGuildLock(); return put(guild, image); };
    await seedStarterReferences(services, G2, process.cwd());
    assert.equal(puts, 33);
    assert.equal((await f.store.all('images', G2)).length, 33);
});
