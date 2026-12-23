import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rm, stat, utimes } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { saveDataUse } from '../server/data-use.js';
import { createHttp } from '../server/http.js';
import { Onboarding } from '../server/onboarding.js';
import { Packs, exportPack, packHash, validatePack } from '../server/packs.js';
import { fingerprint } from '../server/policy.js';
import { digest } from '../server/security.js';
import { installTextStarters } from '../server/text-starters.js';
import {
    DATA_USE_CONSENT_KEYS,
    DATA_USE_NOTICE_VERSION,
    DATA_USE_SETTING_KEYS,
    dataUseChoices,
    dataUseGranted,
    withoutDataUse,
} from '../shared/data-use.js';
import {
    CAPABILITIES,
    DEFAULT_SETTINGS,
    baseRecord,
    parseSettings,
    storedSettings,
    type Audit,
    type ReferenceImage,
    type RoleGrant,
    type Settings,
} from '../shared/domain.js';
import { ADMIN, CHANNEL, G, G2, MOD, ROLE, USER, fixture, rule } from './helpers.js';

const ORIGIN = 'http://localhost:3000';
const EARLIER = '2026-10-17.1';
const OFF = { typesafeReviewConsent: false, typesafeReviewNotice: null, completeTechTrainingConsent: false, completeTechTrainingNotice: null };
const on = (review: boolean, training: boolean, notice = DATA_USE_NOTICE_VERSION) => ({
    typesafeReviewConsent: review,
    typesafeReviewNotice: review ? notice : null,
    completeTechTrainingConsent: training,
    completeTechTrainingNotice: training ? notice : null,
});
const COMBINATIONS = [on(false, false), on(true, false), on(false, true), on(true, true)];
const INVALID_BOOLEANS = ['true', 'false', '', null, 0, 1, [], [true], {}];

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function store(f: Fixture, change: Partial<Settings>, guild = G) {
    const s = await f.store.getSettings(guild);
    await f.store.putSettings(guild, { ...s.value, ...change }, s.revision);
}
const choices = async (f: Fixture, guild = G) => dataUseChoices((await f.store.getSettings(guild)).value);
const receipts = async (f: Fixture, guild = G) =>
    (await f.store.all<Audit>('audit', guild)).filter(a => a.event === 'data_use.consent_updated');

async function setup(t: TestContext) {
    const f = await fixture(t);
    const server = createHttp(f.services, {
        port: 0, production: false, publicOrigin: ORIGIN, clientId: G, clientSecret: 'synthetic', botToken: 'synthetic',
        databaseUrl: 'unused', masterKey: 'unused', objectDir: 'unused', model: 'jev-1.16.0', apiOnly: true,
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    t.after(() => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }));
    const port = (server.address() as AddressInfo).port;
    const session = async (userId: string, guildId = G, expiresAt = Date.now() + 600_000) => {
        const token = randomBytes(32).toString('base64url');
        await f.store.createSession(digest(token), { userId, guildId, expiresAt });
        return token;
    };
    const call = async (token: string, method: string, path: string, body?: unknown, origin = ORIGIN) => {
        const response = await fetch(`http://127.0.0.1:${port}/api/g/${path}`, {
            method,
            headers: { Origin: origin, Authorization: 'Bearer ' + token, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        return { status: response.status, data: await response.json() as any };
    };
    const token = await session(ADMIN);
    // A data-use save against the revision that is current now, unless the test overrides it.
    const save = async (value: unknown, extra: Record<string, unknown> = {}, as = token) =>
        call(as, 'PUT', G + '/settings', { value, revision: (await f.store.getSettings(G)).revision, noticeVersion: DATA_USE_NOTICE_VERSION, ...extra });
    /** Runs `act` and proves it changed no settings, revision or audit entry in either guild. */
    const unchanged = async (act: () => Promise<unknown>) => {
        const read = async () => [await f.store.getSettings(G), await f.store.getSettings(G2), await f.store.all('audit', G), await f.store.all('audit', G2)];
        const before = await read();
        await act();
        assert.deepEqual(await read(), before);
    };
    return { ...f, port, token, session, call, save, unchanged };
}

test('new and legacy settings read both permissions as off, and stored choices survive parsing', () => {
    assert.deepEqual(dataUseChoices(DEFAULT_SETTINGS), OFF);
    const legacy = withoutDataUse(DEFAULT_SETTINGS);
    for (const key of DATA_USE_SETTING_KEYS)
        assert.equal(key in legacy, false);
    assert.deepEqual(dataUseChoices(storedSettings(legacy)), OFF);
    assert.deepEqual(dataUseChoices(parseSettings({ monitoring: false }, legacy as Settings)), OFF);
    for (const combination of COMBINATIONS)
        assert.deepEqual(dataUseChoices(storedSettings({ ...legacy, ...combination })), combination);
    // One legacy field present never implies the other.
    assert.deepEqual(dataUseChoices(storedSettings({ ...legacy, typesafeReviewConsent: true })), { ...OFF, typesafeReviewConsent: true });
});

test('parsing accepts only real booleans and well-formed notice versions', () => {
    for (const key of DATA_USE_CONSENT_KEYS)
        for (const value of [...INVALID_BOOLEANS, undefined])
            assert.throws(() => parseSettings({ [key]: value }), /invalid_boolean/);
    for (const key of ['typesafeReviewNotice', 'completeTechTrainingNotice'])
        for (const value of [true, '', 'latest', '2026-12-22', '2026-12-22.1\n', ' 2026-12-22.1', 20261222.1, {}])
            assert.throws(() => parseSettings({ [key]: value }), /invalid_data_use_notice/);
});

test('a permission is in force only under the current notice, and never without a recorded one', () => {
    for (const key of DATA_USE_CONSENT_KEYS) {
        assert.equal(dataUseGranted(on(true, true), key), true);
        assert.equal(dataUseGranted(on(true, true, EARLIER), key), false);
        assert.equal(dataUseGranted({ ...on(true, true), typesafeReviewNotice: null, completeTechTrainingNotice: null }, key), false);
        assert.equal(dataUseGranted(on(false, false), key), false);
        assert.equal(dataUseGranted({}, key), false);
    }
});

test('each choice is saved, read back and withdrawn on its own, with one complete receipt per change', async t => {
    const f = await setup(t);
    const initial = await f.store.getSettings(G);
    const steps = [
        { typesafeReviewConsent: true },
        { completeTechTrainingConsent: true },
        { typesafeReviewConsent: false },
        { completeTechTrainingConsent: false },
        { typesafeReviewConsent: true, completeTechTrainingConsent: true },
        { typesafeReviewConsent: false, completeTechTrainingConsent: false },
    ];
    let expected = on(false, false);
    for (const [index, step] of steps.entries()) {
        const previous = expected;
        expected = on(step.typesafeReviewConsent ?? previous.typesafeReviewConsent, step.completeTechTrainingConsent ?? previous.completeTechTrainingConsent);
        const seen = new Set((await receipts(f)).map(r => r.id));
        const saved = await f.save(step);
        assert.equal(saved.status, 200);
        assert.deepEqual(dataUseChoices(saved.data.value), expected);
        assert.deepEqual(dataUseChoices((await f.call(f.token, 'GET', G + '/settings')).data.value), expected);
        const added = (await receipts(f)).filter(r => !seen.has(r.id));
        assert.equal(added.length, 1);
        assert.equal((await receipts(f)).length, index + 1);
        const [receipt] = added;
        assert.equal(receipt!.actor, ADMIN);
        assert.equal(receipt!.guildId, G);
        assert.equal(receipt!.target, 'settings');
        assert.ok(Math.abs(Date.now() - Date.parse(receipt!.createdAt)) < 60_000);
        assert.deepEqual(receipt!.detail, { noticeVersion: DATA_USE_NOTICE_VERSION, previous, current: expected });
    }
    const final = await f.store.getSettings(G);
    assert.equal(final.revision, initial.revision + steps.length);
    assert.deepEqual(withoutDataUse(final.value), withoutDataUse(initial.value));
    assert.deepEqual(await choices(f, G2), OFF);
    assert.equal((await receipts(f, G2)).length, 0);
    assert.equal(f.control.calls, 0);
});

test('a save that changes nothing writes neither settings nor a receipt', async t => {
    const f = await setup(t);
    await f.unchanged(async () => {
        assert.equal((await f.save({})).status, 200);
        assert.equal((await f.save({ typesafeReviewConsent: false, completeTechTrainingConsent: false })).status, 200);
    });
    assert.equal((await f.save({ typesafeReviewConsent: true })).status, 200);
    await f.unchanged(async () => assert.equal((await f.save({ typesafeReviewConsent: true })).status, 200));
});

test('malformed data-use saves are refused without any change', async t => {
    const f = await setup(t);
    await store(f, on(true, false));
    await f.unchanged(async () => {
        for (const key of DATA_USE_CONSENT_KEYS)
            for (const value of INVALID_BOOLEANS) {
                const denied = await f.save({ [key]: value });
                assert.equal(denied.status, 400);
                assert.equal(denied.data.error, 'invalid_boolean');
            }
        // A valid choice beside an invalid one is refused as a whole.
        assert.equal((await f.save({ typesafeReviewConsent: false, completeTechTrainingConsent: 'true' })).status, 400);
        for (const value of [{ typesafeReviewConsent: false, monitoring: false }, { typesafeReviewNotice: EARLIER }, { consent: true }]) {
            const denied = await f.save(value);
            assert.equal(denied.status, 400);
            assert.equal(denied.data.error, 'data_use_choices_save_separately');
        }
        for (const value of [null, true, [], 'on'])
            assert.equal((await f.save(value)).status, 400);
        assert.equal((await f.save({ typesafeReviewConsent: false }, { acknowledgement: 'ENABLE_AUTOMATIC_ENFORCEMENT' })).data.error, 'unknown_field');
        for (const revision of [undefined, '1', 0, 1.5])
            assert.equal((await f.save({ typesafeReviewConsent: false }, { revision })).status, 400);
    });
});

test('turning a choice on needs the current notice; withdrawing works from a page with an earlier one', async t => {
    const f = await setup(t);
    await f.unchanged(async () => {
        for (const key of DATA_USE_CONSENT_KEYS)
            for (const noticeVersion of [undefined, null, '', 'old-notice', EARLIER, '2999-01-01.1', [DATA_USE_NOTICE_VERSION]]) {
                const denied = await f.save({ [key]: true }, { noticeVersion });
                assert.equal(denied.status, 409);
                assert.equal(denied.data.error, 'data_use_notice_conflict');
            }
    });
    await store(f, on(true, true));
    await f.unchanged(async () => {
        // Without a well-formed notice there is nothing truthful to put in the receipt.
        for (const noticeVersion of [undefined, null, 'old-notice'])
            assert.equal((await f.save({ typesafeReviewConsent: false }, { noticeVersion })).status, 409);
    });
    assert.equal((await f.save({ typesafeReviewConsent: false }, { noticeVersion: EARLIER })).status, 200);
    assert.deepEqual(await choices(f), on(false, true));
    assert.equal((await receipts(f))[0]!.detail.noticeVersion, EARLIER);
});

test('a notice update suspends earlier permissions until each one is given again', async t => {
    const f = await setup(t);
    await store(f, on(true, true, EARLIER));
    const saved = (await f.call(f.token, 'GET', G + '/settings')).data.value;
    assert.deepEqual(dataUseChoices(saved), on(true, true, EARLIER), 'an upgrade rewrites nothing');
    for (const key of DATA_USE_CONSENT_KEYS)
        assert.equal(dataUseGranted(saved, key), false);
    // The stale page cannot renew its own permission.
    await f.unchanged(async () => assert.equal((await f.save({ typesafeReviewConsent: true }, { noticeVersion: EARLIER })).status, 409));
    // Unrelated saves do not renew it either.
    const s = await f.store.getSettings(G);
    assert.equal((await f.call(f.token, 'PUT', G + '/settings', { value: { ...s.value, dailyCallLimit: 400 }, revision: s.revision })).status, 200);
    assert.deepEqual(await choices(f), on(true, true, EARLIER));
    // Renewing one leaves the other suspended, and is recorded although the boolean stays true.
    assert.equal((await f.save({ typesafeReviewConsent: true })).status, 200);
    const renewed = { ...on(true, true, EARLIER), typesafeReviewNotice: DATA_USE_NOTICE_VERSION };
    assert.deepEqual(await choices(f), renewed);
    assert.deepEqual((await receipts(f)).map(r => r.detail), [
        { noticeVersion: DATA_USE_NOTICE_VERSION, previous: on(true, true, EARLIER), current: renewed },
    ]);
    const { value } = await f.store.getSettings(G);
    assert.deepEqual(DATA_USE_CONSENT_KEYS.map(key => dataUseGranted(value, key)), [true, false]);
    // A suspended permission can be cleared.
    assert.equal((await f.save({ completeTechTrainingConsent: false })).status, 200);
    assert.deepEqual(await choices(f), on(true, false));
});

test('only the live owner or an Administrator can change a choice, in either direction', async t => {
    const f = await setup(t);
    const grant: RoleGrant = { ...baseRecord(G, randomUUID()), roleId: ROLE, capabilities: [...CAPABILITIES] };
    await f.store.put('grants', grant, 0);
    await store(f, on(true, false));
    const moderator = await f.session(MOD), manager = await f.session(USER);
    f.discord.members.get(USER)!.manageGuild = true;
    f.discord.members.get(USER)!.roles = [ROLE];
    await f.unchanged(async () => {
        for (const value of [{ completeTechTrainingConsent: true }, { typesafeReviewConsent: false }]) {
            const granted = await f.save(value, {}, moderator);
            assert.equal(granted.status, 403);
            assert.equal(granted.data.error, 'server_management_required');
            const managed = await f.save(value, {}, manager);
            assert.equal(managed.status, 403);
            assert.equal(managed.data.error, 'owner_or_administrator_required');
        }
    });
    // The refusal is specific to data use: the same manager keeps ordinary settings access.
    const s = await f.store.getSettings(G);
    assert.equal((await f.call(manager, 'PUT', G + '/settings', { value: { dailyCallLimit: 300 }, revision: s.revision })).status, 200);
    f.discord.members.get(USER)!.manageGuild = false;
    f.discord.members.get(USER)!.owner = true;
    assert.equal((await f.save({ typesafeReviewConsent: false }, {}, manager)).status, 200);
    assert.equal((await receipts(f))[0]!.actor, USER);
});

test('authority lost after sign-in, or while the request is arriving, is refused', async t => {
    const f = await setup(t), member = f.discord.members.get(ADMIN)!;
    const revision = (await f.store.getSettings(G)).revision;
    const body = JSON.stringify({ value: { completeTechTrainingConsent: true }, revision, noticeVersion: DATA_USE_NOTICE_VERSION });
    await f.unchanged(async () => {
        member.administrator = false;
        assert.equal((await f.save({ completeTechTrainingConsent: true })).status, 403);
        member.manageGuild = true;
        assert.equal((await f.save({ completeTechTrainingConsent: true })).status, 403);
        f.discord.members.delete(ADMIN);
        assert.equal((await f.save({ completeTechTrainingConsent: true })).status, 403);
        f.discord.members.set(ADMIN, { ...member, administrator: true });

        // Administrator is removed after the first authority check, before the body is complete.
        let checked!: () => void;
        const firstCheck = new Promise<void>(resolve => { checked = resolve; });
        const memberInfo = f.discord.memberInfo.bind(f.discord);
        f.discord.memberInfo = async (guild, user) => {
            const info = await memberInfo(guild, user);
            checked();
            return info;
        };
        const status = await new Promise<number>((resolve, reject) => {
            const req = httpRequest(
                {
                    host: '127.0.0.1', port: f.port, path: `/api/g/${G}/settings`, method: 'PUT',
                    headers: { Origin: ORIGIN, Authorization: 'Bearer ' + f.token, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
                },
                res => { res.resume(); resolve(res.statusCode!); },
            );
            req.on('error', reject);
            req.write(body.slice(0, 10));
            void firstCheck.then(() => {
                f.discord.members.get(ADMIN)!.administrator = false;
                req.end(body.slice(10));
            });
        });
        assert.equal(status, 403);
    });
});

test('expired sessions, foreign guilds and foreign origins cannot read or change choices', async t => {
    const f = await setup(t);
    const revision = (await f.store.getSettings(G2)).revision;
    const change = { value: { typesafeReviewConsent: true }, revision, noticeVersion: DATA_USE_NOTICE_VERSION };
    const expired = await f.session(ADMIN, G, Date.now() - 1);
    await f.unchanged(async () => {
        assert.equal((await f.save({ typesafeReviewConsent: true }, {}, expired)).status, 401);
        assert.equal((await f.call(f.token, 'PUT', G2 + '/settings', change)).status, 403);
        assert.equal((await f.call(f.token, 'GET', G2 + '/settings')).status, 403);
        assert.equal((await f.call(f.token, 'PUT', G + '/settings', change, 'https://evil.invalid')).status, 403);
    });
});

test('stale and competing saves commit exactly one change and one receipt', async t => {
    const f = await setup(t);
    const { revision } = await f.store.getSettings(G);
    const results = await Promise.all(DATA_USE_CONSENT_KEYS.map(key => f.save({ [key]: true }, { revision })));
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
    assert.equal(results.find(r => r.status === 409)!.data.error, 'revision_conflict');
    assert.equal((await receipts(f)).length, 1);
    assert.equal(DATA_USE_CONSENT_KEYS.filter(key => results.some(r => r.data.value?.[key])).length, 1);
    await f.unchanged(async () => {
        assert.equal((await f.save({ typesafeReviewConsent: false }, { revision })).status, 409);
        // Stale even when the requested values already match.
        assert.equal((await f.save({}, { revision })).status, 409);
    });
});

test('a failed settings write or audit write leaves neither half behind', async t => {
    const f = await setup(t);
    for (const failing of ['putSettings', 'put'] as const) {
        const original = f.store[failing].bind(f.store) as (...args: any[]) => Promise<void>;
        const mock = t.mock.method(f.store, failing, async (...args: any[]) => {
            await original(...args); // fail after the write, so only a rollback can remove it
            throw new Error('injected_failure');
        });
        await f.unchanged(async () => assert.equal((await f.save({ typesafeReviewConsent: true })).status, 500));
        mock.mock.restore();
    }
    assert.equal((await f.save({ typesafeReviewConsent: true })).status, 200);
});

test('a withdrawal does not depend on Discord metadata or on channels that still exist', async t => {
    const f = await setup(t);
    await store(f, { ...on(true, true), channels: ['999999999999999999'], logChannel: '999999999999999998' });
    f.discord.metadata = async () => { throw new Error('discord_unavailable'); };
    assert.equal((await f.save({ typesafeReviewConsent: false, completeTechTrainingConsent: false })).status, 200);
    assert.deepEqual(await choices(f), OFF);
});

test('a general settings save echoes choices but can never change one', async t => {
    const f = await setup(t);
    for (const combination of [...COMBINATIONS, on(true, true, EARLIER)]) {
        await store(f, combination);
        const put = async (value: unknown) =>
            f.call(f.token, 'PUT', G + '/settings', { value, revision: (await f.store.getSettings(G)).revision });
        const { value } = await f.store.getSettings(G);
        assert.equal((await put(value)).status, 200);
        assert.equal((await put({ dailyCallLimit: value.dailyCallLimit === 7 ? 8 : 7 })).status, 200);
        const audits = (await f.store.all<Audit>('audit', G)).filter(a => a.event === 'settings.updated');
        assert.ok(audits.every(a => (a.detail.changed as string[]).every(k => !(DATA_USE_SETTING_KEYS as readonly string[]).includes(k))));
        await f.unchanged(async () => {
            for (const key of DATA_USE_CONSENT_KEYS) {
                assert.equal((await put({ ...value, [key]: !combination[key] })).status, 409);
                assert.equal((await put({ [key]: String(combination[key]) })).status, 400);
            }
            for (const key of ['typesafeReviewNotice', 'completeTechTrainingNotice'] as const)
                assert.equal((await put({ ...value, [key]: '2026-11-01.1' })).status, 409);
        });
        assert.deepEqual(await choices(f), combination);
    }
    assert.equal((await receipts(f)).length, 0);
});

test('channels, pause and starter installation keep every combination', async t => {
    for (const combination of [...COMBINATIONS, on(true, true, EARLIER)]) {
        const f = await setup(t);
        await store(f, combination);
        const { revision } = await f.store.getSettings(G);
        assert.equal((await f.call(f.token, 'PUT', G + '/channels', { channels: [CHANNEL], excludedChannels: [], revision })).status, 200);
        assert.equal((await f.call(f.token, 'POST', G + '/pause', {})).status, 200);
        await installTextStarters(f.services, G, ADMIN);
        assert.deepEqual(await choices(f), combination);
        assert.equal((await receipts(f)).length, 0);
    }
});

test('a setup plan cannot select data use, and applying one keeps the server\'s own choices', async t => {
    const selection = { presets: ['community'], channels: [CHANNEL], excludedChannels: [], exemptRoles: [], logChannel: null, customizations: {} };
    for (const combination of [...COMBINATIONS, on(true, true, EARLIER)]) {
        const f = await fixture(t), onboarding = new Onboarding(f.services);
        await store(f, combination);
        for (const key of DATA_USE_SETTING_KEYS)
            await assert.rejects(onboarding.plan(G, ADMIN, 'binding', { ...selection, [key]: true }), /unknown_field/);
        const plan = await onboarding.plan(G, ADMIN, 'binding', selection), ref = { planId: plan.id, digest: plan.digest };
        assert.match(plan.warnings.join(' '), /grants neither TypeSafe review nor CompleteTech LLC training/);
        await onboarding.transition(G, ADMIN, 'binding', ref, 'accept');
        await onboarding.transition(G, ADMIN, 'binding', ref, 'apply');
        assert.deepEqual(await choices(f), combination);
        assert.equal((await receipts(f)).length, 0);
    }
    // A choice changed after planning is not overwritten by the older plan.
    const f = await fixture(t), onboarding = new Onboarding(f.services);
    await store(f, on(true, true));
    const plan = await onboarding.plan(G, ADMIN, 'binding', selection), ref = { planId: plan.id, digest: plan.digest };
    await onboarding.transition(G, ADMIN, 'binding', ref, 'accept');
    await saveDataUse(f.services, G, ADMIN, {
        value: { typesafeReviewConsent: false, completeTechTrainingConsent: false },
        revision: (await f.store.getSettings(G)).revision,
        noticeVersion: DATA_USE_NOTICE_VERSION,
    });
    await assert.rejects(onboarding.transition(G, ADMIN, 'binding', ref, 'apply'), /plan_stale/);
    assert.deepEqual(await choices(f), OFF);
});

test('packs never carry data use, and importing one keeps the destination\'s choices', async t => {
    const f = await fixture(t), packs = new Packs(f.services);
    for (const format of ['typecheck-pack-v1', 'typecheck-pack-v2'] as const)
        for (const combination of [...COMBINATIONS, on(true, true, EARLIER)]) {
            await store(f, combination);
            const pack = await exportPack(f.services, G, { complete: true, format, name: 'consent-' + format });
            assert.ok(pack.policy);
            for (const key of DATA_USE_SETTING_KEYS) {
                assert.equal(JSON.stringify(pack).includes(key), false);
                for (const value of [true, false, null, DATA_USE_NOTICE_VERSION]) {
                    const tampered = structuredClone(pack);
                    Object.assign(tampered.policy!.settings, { [key]: value });
                    await assert.rejects(validatePack(tampered), /consent_not_portable/);
                    await assert.rejects(packs.preview(G, ADMIN, tampered, { policy: true }), /consent_not_portable/);
                    await assert.rejects(packs.apply(G, ADMIN, tampered, { policy: true }, '1.x'), /consent_not_portable/);
                }
            }
            for (const options of [{ policy: true }, {}]) {
                const preview = await packs.preview(G, ADMIN, pack, options);
                assert.ok(preview.policyChanges.every(c => !(DATA_USE_SETTING_KEYS as readonly string[]).includes(c.setting)));
                await packs.apply(G, ADMIN, pack, options, preview.token);
                assert.deepEqual(await choices(f), combination);
            }
        }
    assert.equal((await receipts(f)).length, 0);
    assert.equal(f.control.calls, 0);
});

test('an import baseline, including one recorded before these fields existed, ignores data-use changes only', async t => {
    const f = await fixture(t), packs = new Packs(f.services);
    const pack = await exportPack(f.services, G, { complete: true });
    const preview = await packs.preview(G, ADMIN, pack, { policy: true });
    await packs.apply(G, ADMIN, pack, { policy: true }, preview.token);
    const [receipt] = await f.store.all<any>('packs', G);
    receipt.sourceChanged = false;
    receipt.policyBaseline = packHash(withoutDataUse((await f.store.getSettings(G)).value));
    await f.store.put('packs', { ...receipt, revision: receipt.revision + 1 }, receipt.revision);
    const status = async () => (await packs.history(G, ADMIN))[0]!.status;
    assert.match(await status(), /^historical/);
    await store(f, on(true, true));
    assert.match(await status(), /^historical/);
    await store(f, { dailyCallLimit: 123 });
    assert.match(await status(), /^stale/);
});

test('neither choice changes rule approvals or what is sent to the provider', async t => {
    const f = await fixture(t), r = rule(f.ref);
    const base = (await f.store.getSettings(G)).value;
    const expected = fingerprint(r, [f.ref], base);
    for (const combination of COMBINATIONS)
        assert.equal(fingerprint(r, [f.ref], { ...base, ...combination }), expected);
    // Only the save path, other settings writers and the Settings panel may read the choices.
    for (const file of ['jev', 'services', 'worker', 'historical', 'gateway', 'policy'])
        assert.doesNotMatch(await readFile(`server/${file}.ts`, 'utf8'), /typesafeReview|completeTechTraining|dataUseGranted/);
});

test('receipts expire with the audit log while the choice and its notice stay saved', async t => {
    const f = await setup(t);
    assert.equal((await f.save({ typesafeReviewConsent: true })).status, 200);
    const [receipt] = await receipts(f), saved = await f.store.getSettings(G);
    const old = new Date(Date.now() - (saved.value.logRetentionDays + 1) * 86_400_000).toISOString();
    await f.store.put('audit', { ...receipt!, revision: 2, updatedAt: old }, 1);
    await f.store.maintenance();
    assert.equal((await receipts(f)).length, 0);
    assert.deepEqual(await f.store.getSettings(G), saved);
});

const noticeVersions = (text: string) => text.match(/\d{4}-\d{2}-\d{2}\.\d+/g) ?? [];

test('the served privacy and terms pages show the notice the server enforces', async t => {
    const f = await setup(t);
    const [privacy, terms] = await Promise.all(['/privacy', '/terms'].map(async path => {
        const response = await fetch(`http://127.0.0.1:${f.port}${path}`);
        assert.equal(response.status, 200, path);
        return response.text();
    })) as [string, string];
    assert.ok(privacy.includes(`Data-use notice version: <strong>${DATA_USE_NOTICE_VERSION}</strong>`));
    assert.ok(privacy.includes('id="optional-data-use"'));
    for (const version of noticeVersions(privacy))
        assert.equal(version, DATA_USE_NOTICE_VERSION);
    for (const page of [privacy, terms]) {
        assert.ok(page.includes('CompleteTech LLC') && page.includes('TypeSafe'));
        assert.doesNotMatch(page, /GDPR|CCPA|compliant|certified/i);
    }
    assert.ok(terms.includes('grants neither of them'));
});

test('the API and data-use docs show the notice version the server enforces', async t => {
    // The Docker build runs these tests on a partial copy without docs. Any sign of a source checkout makes both
    // files required, so a missing one fails here instead of skipping.
    if (!['.git', '.github/workflows/ci.yml', 'docs'].some(path => existsSync(path))) {
        t.skip('needs the source checkout');
        return;
    }
    const [api, guide] = await Promise.all(['docs/API.md', 'docs/DATA_USE.md'].map(path => readFile(path, 'utf8'))) as [string, string];
    const versions = noticeVersions(api);
    assert.ok(versions.length > 0, 'docs/API.md must state the notice version');
    for (const version of versions)
        assert.equal(version, DATA_USE_NOTICE_VERSION);
    for (const key of DATA_USE_CONSENT_KEYS)
        assert.ok(api.includes(key) && guide.includes(key));
});

test('a failed import leaves its object for a concurrent writer of the same image, and GC still removes real orphans', async t => {
    const f = await fixture(t), packs = new Packs(f.services);
    const pack = await exportPack(f.services, G, { complete: true });
    const key = f.ref.objectKey, bytes = await f.objects.get(G, key), path = join(f.objects.root, key);
    const image = { bytes, sha256: f.ref.sha256, hashVersion: f.ref.hashVersion!, width: 768, height: 768 };
    await f.store.remove('images', G, f.ref.id, f.ref.revision);
    await f.objects.remove(G, key);

    const audit = f.services.audit.bind(f.services);
    let concurrentWriter = true;
    f.services.audit = async (...args) => {
        if (args[2] !== 'pack.imported')
            return audit(...args);
        // Another upload has written this content-addressed key but not yet committed its record.
        if (concurrentWriter)
            assert.equal(await f.objects.put(G, image), key);
        throw new Error('injected_import_failure');
    };
    const fail = async () => {
        const preview = await packs.preview(G, ADMIN, pack);
        await assert.rejects(packs.apply(G, ADMIN, pack, {}, preview.token), /injected_import_failure/);
        assert.equal((await f.store.all('images', G)).length, 0);
    };
    await fail();
    assert.deepEqual(await f.objects.get(G, key), bytes, 'the other writer\'s object must survive the rollback');
    const upload: ReferenceImage = { ...f.ref, ...baseRecord(G, randomUUID()) };
    await f.store.put('images', upload, 0);

    const aged = new Date(Date.now() - 25 * 3_600_000);
    const collect = async () => f.objects.collect(G, new Set((await f.store.all<ReferenceImage>('images', G)).map(i => i.objectKey)));
    await utimes(path, aged, aged);
    await collect();
    assert.deepEqual(await f.objects.get(G, key), bytes, 'a referenced object is kept however old it is');

    // The same failure with nobody else involved leaves an orphan that only ageing removes.
    concurrentWriter = false;
    await f.store.remove('images', G, upload.id, 1);
    await fail();
    assert.ok(Date.now() - (await stat(path)).mtimeMs < 60_000, 'put() refreshes the age of an existing object');
    await collect();
    await stat(path);
    await utimes(path, aged, aged);
    await collect();
    await assert.rejects(stat(path), { code: 'ENOENT' });
});

test('an import whose image file vanished before its record is saved commits nothing and can be retried', async t => {
    const f = await fixture(t), packs = new Packs(f.services);
    const pack = await exportPack(f.services, G, { complete: true });
    const key = f.ref.objectKey, path = join(f.objects.root, key);
    await f.store.remove('images', G, f.ref.id, f.ref.revision);
    const read = async () => [await f.store.getSettings(G), await f.store.all('images', G), await f.store.all('packs', G), await f.store.all('audit', G)];
    const before = await read(), preview = await packs.preview(G, ADMIN, pack);

    // The file goes after it was written and before the import takes the guild lock.
    const withGuild = f.store.withGuild.bind(f.store);
    let vanish = true;
    f.store.withGuild = async (guild, work) => {
        if (vanish)
            await rm(path);
        vanish = false;
        return withGuild(guild, work);
    };
    await assert.rejects(packs.apply(G, ADMIN, pack, {}, preview.token), { message: 'image_object_changed_retry', status: 409 });
    assert.equal(vanish, false);
    assert.deepEqual(await read(), before);

    // Nothing changed, so the same preview still applies and writes the file again.
    await packs.apply(G, ADMIN, pack, {}, preview.token);
    assert.deepEqual((await f.store.all<ReferenceImage>('images', G)).map(i => i.objectKey), [key]);
    await stat(path);
});
