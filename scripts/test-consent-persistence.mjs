/**
 * Data-use choices through the real HTTP handlers and a real SQL store (issue #49).
 * Writes only two generated guilds and one expired nonce in an explicitly opted-in loopback test database.
 * The shared read-only guard approves that database before any pool here opens or migrates it. Rows that earlier suites
 * left behind stay: retention cleanup acts on the whole database, so it runs in a transaction that is rolled back.
 * No .env, Discord request, provider call, worker or controller.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { migrateDatabase, openDatabase } from '../dist/server/database.js';
import { createHttp } from '../dist/server/http.js';
import { MySqlStore, openMySqlPool } from '../dist/server/mysql.js';
import { Onboarding } from '../dist/server/onboarding.js';
import { Packs, exportPack, validatePack } from '../dist/server/packs.js';
import { openPool, PostgresStore } from '../dist/server/postgres.js';
import { Vault, digest } from '../dist/server/security.js';
import { Services } from '../dist/server/services.js';
import { installTextStarters } from '../dist/server/text-starters.js';
import {
    DATA_USE_CONSENT_KEYS,
    DATA_USE_NOTICE_VERSION,
    DATA_USE_SETTING_KEYS,
    dataUseChoices,
    dataUseGranted,
    withoutDataUse,
} from '../dist/shared/data-use.js';
import { guardMySql } from './auth-persistence-mysql.mjs';
import { guardPostgres } from './pg-test-guard.mjs';
import { engineOf } from './pg-test-target.mjs';

// Refuses URL options, overrides, a busy database and any existing guild. Every pool below dials the address it approved.
const approved = engineOf(process.env.TEST_DATABASE_URL) === 'mysql'
    ? await guardMySql(openMySqlPool, process.env)
    : await guardPostgres(openPool, process.env, { wholeDatabase: false });
await approved.pool.end();

const EARLIER = '2026-10-17.1', OFF = dataUseChoices({});
const stamp = String(Date.now()), guild = stamp + '4901', foreign = stamp + '4902', actor = stamp + '4903';
const nonce = digest(randomBytes(32).toString('hex')), token = randomBytes(32).toString('base64url'), origin = 'http://localhost:4199';
const { pool, store, kind } = await openDatabase(approved.url);
// Every assertion about stored state goes through a second pool, which is reopened near the end.
let reader = await openDatabase(approved.url);
const mysql = kind === 'mysql', p = n => mysql ? '?' : '$' + n;

let administrator = true, failAfter = '';
// Fail after the SQL statement has run, so only the database's own rollback can undo it.
const failing = tx => new Proxy(tx, {
    get(target, key) {
        const value = Reflect.get(target, key);
        if (typeof value !== 'function')
            return value;
        return async (...args) => {
            const result = await value.apply(target, args);
            if (failAfter === key && (key === 'putSettings' || args[0] === 'audit' && args[1].event === 'data_use.consent_updated'))
                throw Error('injected_failure_after_' + key);
            return result;
        };
    },
});
const wrapped = new Proxy(store, {
    get(target, key) {
        if (key === 'withGuild')
            return (g, work) => target.withGuild(g, tx => work(failAfter ? failing(tx) : tx));
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
    },
});
const discord = {
    online: false,
    botId: actor,
    memberInfo: async (g, user) => ({ guildId: g, userId: user, owner: false, administrator, manageGuild: true, roles: [] }),
    metadata: async () => ({ name: 'Synthetic', channels: [], roles: [] }),
};
const services = new Services(wrapped, null, new Vault(randomBytes(32).toString('base64')), null, discord);
const server = createHttp(services, {
    port: 0, production: false, publicOrigin: origin, clientId: actor, clientSecret: 'synthetic', botToken: 'synthetic',
    databaseUrl: 'unused', masterKey: 'unused', objectDir: 'unused', model: 'jev-1.16.0', apiOnly: true,
});

const settings = (g = guild) => reader.store.getSettings(g);
const receipts = async () => (await reader.store.all('audit', guild)).filter(a => a.event === 'data_use.consent_updated');
const writeRaw = value => pool.query(
    `UPDATE guilds SET settings=${p(1)} WHERE id=${p(2)}`,
    [mysql ? JSON.stringify(value) : value, guild],
);
const request = async (method, body, g = guild) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/g/${g}/settings`, {
        method,
        headers: { Origin: origin, Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, data: await response.json() };
};
const save = async (value, extra = {}) =>
    request('PUT', { value, revision: (await settings()).revision, noticeVersion: DATA_USE_NOTICE_VERSION, ...extra });
/** Proves on the second pool that nothing was committed. */
const unchanged = async act => {
    const read = async () => [await settings(), await settings(foreign), await reader.store.all('audit', guild), await reader.store.all('audit', foreign)];
    const before = await read();
    await act();
    assert.deepEqual(await read(), before);
};

// Every table that whole-database cleanup can reach. The run must leave each as it found it.
const SHARED_TABLES = [
    'guilds', 'auth_nonces', 'sessions', 'jobs', 'durable_work', 'action_ledger', 'seen_attachments', 'image_evaluations',
    'moderation_events', 'audit_events', 'calibration_trials', 'usage_attempts', 'usage_legacy', 'usage_daily',
];
const rowCounts = async () => {
    const counts = {};
    for (const table of SHARED_TABLES)
        counts[table] = Number((await pool.query(`SELECT COUNT(*) AS n FROM ${table}`)).rows[0].n);
    return counts;
};
const nonces = async (client = pool) =>
    (await client.query(`SELECT hash FROM auth_nonces WHERE hash=${p(1)}`, [nonce])).rows.length;
/** Gives `work` a store on one connection whose every write is undone, also when `work` fails. */
const rolledBack = async work => {
    const client = await pool.connect();
    let failure;
    try {
        await client.query(mysql ? 'START TRANSACTION' : 'BEGIN');
        await work(new (mysql ? MySqlStore : PostgresStore)(pool, client), client);
    }
    catch (error) {
        failure = error;
        throw error;
    }
    finally {
        // A connection that cannot roll back is discarded, which also ends its transaction.
        await client.query('ROLLBACK').catch(error => { failure ??= error; });
        client.release(failure);
    }
};

let before, after;
try {
    await migrateDatabase(pool, kind);
    before = await rowCounts();
    const initial = await store.getSettings(guild);
    await store.getSettings(foreign);
    assert.deepEqual(dataUseChoices(initial.value), OFF);
    await store.createSession(digest(token), { userId: actor, guildId: guild, expiresAt: Date.now() + 600_000 });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

    // A row written before the fields existed.
    await writeRaw(withoutDataUse(initial.value));
    const raw = (await pool.query(`SELECT settings FROM guilds WHERE id=${p(1)}`, [guild])).rows[0].settings;
    const legacy = typeof raw === 'string' ? JSON.parse(raw) : raw;
    for (const key of DATA_USE_SETTING_KEYS)
        assert.equal(key in legacy, false);
    assert.deepEqual(dataUseChoices((await settings()).value), OFF);

    // Each choice on, then off, independently.
    let count = 0, expected = OFF;
    for (const [consent, notice, on] of [
        ['typesafeReviewConsent', 'typesafeReviewNotice', true],
        ['completeTechTrainingConsent', 'completeTechTrainingNotice', true],
        ['typesafeReviewConsent', 'typesafeReviewNotice', false],
        ['completeTechTrainingConsent', 'completeTechTrainingNotice', false],
    ]) {
        const previous = expected, seen = new Set((await receipts()).map(r => r.id));
        expected = { ...previous, [consent]: on, [notice]: on ? DATA_USE_NOTICE_VERSION : null };
        assert.equal((await save({ [consent]: on })).status, 200);
        assert.deepEqual(dataUseChoices((await settings()).value), expected);
        const added = (await receipts()).filter(r => !seen.has(r.id));
        assert.equal(added.length, 1);
        count++;
        assert.equal(added[0].actor, actor);
        assert.equal(added[0].guildId, guild);
        assert.ok(Number.isFinite(Date.parse(added[0].createdAt)));
        assert.deepEqual(added[0].detail, { noticeVersion: DATA_USE_NOTICE_VERSION, previous, current: expected });
    }
    assert.deepEqual(withoutDataUse((await settings()).value), withoutDataUse(initial.value));

    await unchanged(async () => {
        assert.equal((await save({})).status, 200);
        for (const key of DATA_USE_CONSENT_KEYS) {
            for (const invalid of [null, 'true', 'false', 0, 1, [], {}])
                assert.equal((await save({ [key]: invalid })).status, 400);
            assert.equal((await save({ [key]: true }, { noticeVersion: EARLIER })).status, 409);
        }
        const { value, revision } = await settings();
        assert.equal((await request('PUT', { value: { ...value, typesafeReviewConsent: true }, revision })).status, 409);
        assert.equal((await save({ typesafeReviewConsent: true }, { revision: 1 })).status, 409);
        administrator = false; // the member keeps Manage Server
        assert.equal((await save({ typesafeReviewConsent: true })).status, 403);
        administrator = true;
        assert.equal((await request('PUT', { value: { typesafeReviewConsent: true }, revision: 1, noticeVersion: DATA_USE_NOTICE_VERSION }, foreign)).status, 403);
        assert.equal((await request('GET', undefined, foreign)).status, 403);
        for (failAfter of ['putSettings', 'put'])
            assert.equal((await save({ typesafeReviewConsent: true })).status, 500);
        failAfter = '';
    });

    // Two writers holding the same revision.
    const { revision } = await settings();
    const race = await Promise.all(DATA_USE_CONSENT_KEYS.map(key => save({ [key]: true }, { revision })));
    assert.deepEqual(race.map(r => r.status).sort(), [200, 409]);
    assert.equal((await receipts()).length, ++count);
    assert.equal((await settings()).revision, revision + 1);

    // A permission stored under an earlier notice is suspended, and an old page can still withdraw it.
    await writeRaw({ ...(await settings()).value, typesafeReviewConsent: true, typesafeReviewNotice: EARLIER, completeTechTrainingConsent: true, completeTechTrainingNotice: EARLIER });
    for (const key of DATA_USE_CONSENT_KEYS)
        assert.equal(dataUseGranted((await settings()).value, key), false);
    await unchanged(async () => assert.equal((await save({ typesafeReviewConsent: true }, { noticeVersion: EARLIER })).status, 409));
    assert.equal((await save({ typesafeReviewConsent: false }, { noticeVersion: EARLIER })).status, 200);
    assert.equal((await save({ completeTechTrainingConsent: true })).status, 200);
    count += 2;
    const chosen = { ...OFF, completeTechTrainingConsent: true, completeTechTrainingNotice: DATA_USE_NOTICE_VERSION };
    assert.deepEqual(dataUseChoices((await settings()).value), chosen);

    // Every other settings writer keeps the choices and writes no receipt.
    await installTextStarters(services, guild, actor);
    const packs = new Packs(services), pack = await exportPack(services, guild, { complete: true });
    for (const key of DATA_USE_SETTING_KEYS) {
        assert.equal(key in pack.policy.settings, false);
        const tampered = structuredClone(pack);
        tampered.policy.settings[key] = false;
        await assert.rejects(validatePack(tampered), /consent_not_portable/);
    }
    const preview = await packs.preview(guild, actor, pack, { policy: true });
    await packs.apply(guild, actor, pack, { policy: true }, preview.token);
    const onboarding = new Onboarding(services), binding = 'synthetic-session';
    const plan = await onboarding.plan(guild, actor, binding, { presets: ['community'], channels: [], excludedChannels: [], exemptRoles: [], logChannel: null, customizations: {} });
    const ref = { planId: plan.id, digest: plan.digest };
    await onboarding.transition(guild, actor, binding, ref, 'accept');
    await onboarding.transition(guild, actor, binding, ref, 'apply');
    assert.deepEqual(dataUseChoices((await settings()).value), chosen);
    assert.equal((await receipts()).length, count);

    // Receipts expire under the ordinary retention cleanup and the choice outlives them. The expired nonce stands for
    // rows of earlier suites: cleanup removes it too, so the whole step is undone.
    const kept = await settings();
    await pool.query(`INSERT INTO auth_nonces(hash,origin,expires_at) VALUES(${p(1)},${p(2)},${mysql ? 'NOW(3)-INTERVAL 1 DAY' : "now()-interval '1 day'"})`, [nonce, origin]);
    const populated = await rowCounts();
    await rolledBack(async (tx, client) => {
        await client.query(`UPDATE audit_events SET updated_at=${mysql ? 'NOW(3)-INTERVAL 366 DAY' : "now()-interval '366 days'"} WHERE guild_id=${p(1)}`, [guild]);
        await tx.maintenance();
        assert.equal((await tx.all('audit', guild)).length, 0);
        assert.equal(await nonces(client), 0);
        assert.deepEqual(await tx.getSettings(guild), kept);
    });
    assert.deepEqual(await rowCounts(), populated);
    assert.equal(await nonces(), 1);
    assert.equal((await receipts()).length, count);
    await reader.pool.end();
    reader = await openDatabase(approved.url);
    assert.deepEqual(await settings(), kept);
    assert.deepEqual(dataUseChoices((await settings(foreign)).value), OFF);

    await store.deleteSession(digest(token));
    await store.createSession(digest(token), { userId: actor, guildId: guild, expiresAt: Date.now() - 60_000 });
    assert.equal((await save({ completeTechTrainingConsent: false })).status, 401);
}
finally {
    server.closeAllConnections();
    if (server.listening)
        await new Promise(resolve => server.close(resolve));
    if (before) {
        await pool.query(`DELETE FROM auth_nonces WHERE hash=${p(1)}`, [nonce]);
        await pool.query(`DELETE FROM sessions WHERE hash=${p(1)}`, [digest(token)]);
        for (const g of [guild, foreign]) {
            await pool.query(`DELETE FROM moderation_rules WHERE guild_id=${p(1)}`, [g]);
            await pool.query(`DELETE FROM guilds WHERE id=${p(1)}`, [g]);
        }
        after = await rowCounts();
    }
    await reader.pool.end();
    await pool.end();
}
assert.deepEqual(after, before);
console.log(`PASS ${kind}: legacy rows, independent changes, receipts, strict input, authority and guild isolation, rollback after SQL writes, competing writers, earlier notices, starters/packs/onboarding, rolled-back retention cleanup, reopened pools and unchanged shared rows`);
