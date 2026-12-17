import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createHmac, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import { Vault } from '../server/security.js';
import { Onboarding } from '../server/onboarding.js';
import { Packs, exportPack } from '../server/packs.js';
import { Historical } from '../server/historical.js';
import type { DiscordAdapter } from '../server/discord.js';
import { MemoryDurable, SqlDurable } from '../server/durable.js';
import { PostgresStore, type SqlClient, type SqlPool } from '../server/postgres.js';
import { MySqlStore } from '../server/mysql.js';
import type { MySqlClient, MySqlPool } from '../server/mysql-pool.js';
import { registerTools, toolDefinitions, type BrowserTool } from '../activity/src/onboarding.js';
import { AppError, CAPABILITIES, DEFAULT_SETTINGS, type Audit, type Authority, type CipherEnvelope, type ImageMessage } from '../shared/domain.js';
import { TEXT_LIMITS } from '../shared/text.js';
import { fixture, rule, G, G2, ADMIN, MOD, BOT, CHANNEL, ROLE } from './helpers.js';

function assertAppError(fn: () => unknown, code: string, status?: number) {
    assert.throws(fn, err => err instanceof AppError && err.code === code && (status === undefined || err.status === status));
}

async function assertRejectsAppError(promise: Promise<unknown>, code: string, status?: number) {
    await assert.rejects(promise, err => err instanceof AppError && err.code === code && (status === undefined || err.status === status));
}

function makeMessage(guildId: string, n: number): ImageMessage {
    return {
        guildId,
        channelId: CHANNEL,
        messageId: String(900000000000000000n + BigInt(n)),
        userId: MOD,
        bot: false,
        webhook: false,
        attachments: [{ id: String(800000000000000000n + BigInt(n)), url: 'https://cdn.discordapp.com/attachments/1/1/a.png', size: 100, contentType: 'image/png', filename: 'a.png' }],
    };
}

// --- Issue #73: Vault cryptography hardening ---

test('Vault constructor enforces strict canonical 32-byte base64 master keys', () => {
    const valid = randomBytes(32).toString('base64');
    assert.ok(new Vault(valid));
    assert.ok(new Vault('A'.repeat(43) + '='));

    const invalidKeys: unknown[] = [
        '',
        'YWJj',
        'A'.repeat(43),                          // missing padding
        'A'.repeat(42) + '==',                   // wrong length/padding
        'A'.repeat(44),                          // missing trailing '='
        'A'.repeat(42) + 'B=',                   // non-canonical trailing bits (decodes to 32 zero bytes!)
        'A'.repeat(20) + '!' + 'A'.repeat(23) + '=', // non-base64 char
        'A'.repeat(43) + '= ',                   // trailing whitespace
        ' ' + 'A'.repeat(43) + '=',              // leading whitespace
        'A'.repeat(41) + '-_=',                  // base64url instead of standard base64
        Buffer.alloc(33).toString('base64'),     // 33 bytes
        Buffer.alloc(31).toString('base64'),     // 31 bytes
        null,
        undefined,
        12345,
    ];
    for (const bad of invalidKeys) {
        assertAppError(() => new Vault(bad as string), 'master_key_must_be_32_bytes', 400);
    }
});

test('Vault decrypt maintains v1 compatibility while rejecting truncated GCM tags and bad IVs', () => {
    const keyBuf = randomBytes(32);
    const vault = new Vault(keyBuf.toString('base64'));

    // Build a legacy v1 CipherEnvelope directly with raw AES-256-GCM + AAD prefix
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', keyBuf, iv);
    cipher.setAAD(Buffer.from(`jev-image-guard:v1:${G}`));
    const ct = Buffer.concat([cipher.update('legacy-secret-api-key', 'utf8'), cipher.final()]);
    const fullTag = cipher.getAuthTag();
    const legacyEnvelope: CipherEnvelope = {
        version: 1,
        iv: iv.toString('base64'),
        tag: fullTag.toString('base64'),
        ciphertext: ct.toString('base64'),
    };
    assert.equal(vault.decrypt(G, legacyEnvelope), 'legacy-secret-api-key');

    // Truncated prefixes of a real tag MUST be rejected (even 12-byte tags that default Node GCM accepts!)
    for (const len of [0, 4, 8, 12, 14, 15]) {
        const truncated: CipherEnvelope = { ...legacyEnvelope, tag: fullTag.subarray(0, len).toString('base64') };
        assertAppError(() => vault.decrypt(G, truncated), 'credential_decryption_failed', 503);
    }
    // Oversized tag rejected
    const oversizedTag: CipherEnvelope = { ...legacyEnvelope, tag: Buffer.concat([fullTag, Buffer.from([0])]).toString('base64') };
    assertAppError(() => vault.decrypt(G, oversizedTag), 'credential_decryption_failed', 503);

    // Non-12-byte IVs rejected
    for (const ivLen of [0, 8, 11, 13, 16]) {
        const badIv: CipherEnvelope = { ...legacyEnvelope, iv: randomBytes(ivLen).toString('base64') };
        assertAppError(() => vault.decrypt(G, badIv), 'credential_decryption_failed', 503);
    }

    // Wrong version or malformed envelope rejected
    assertAppError(() => vault.decrypt(G, { ...legacyEnvelope, version: 2 as unknown as 1 }), 'credential_decryption_failed', 503);
    assertAppError(() => vault.decrypt(G, null as unknown as CipherEnvelope), 'credential_decryption_failed', 503);
});

test('Vault derives HKDF subkey for packPreviewMac and verifies MACs in constant time', async t => {
    const keyBuf = randomBytes(32);
    const vault = new Vault(keyBuf.toString('base64'));
    const payload = '{"guild":"100000000000000001","expires":123456}';

    const expectedSubkey = Buffer.from(hkdfSync('sha256', keyBuf, Buffer.alloc(0), Buffer.from('typecheck:pack-preview-hmac:v1'), 32));
    const expectedMac = createHmac('sha256', expectedSubkey).update('typecheck:pack-preview:v1\0').update(payload).digest('hex');
    const rawKeyMac = createHmac('sha256', keyBuf).update('typecheck:pack-preview:v1\0').update(payload).digest('hex');

    const actualMac = vault.packPreviewMac(payload);
    assert.equal(actualMac, expectedMac);
    assert.notEqual(actualMac, rawKeyMac);

    assert.equal(vault.verifyPackPreviewMac(payload, actualMac), true);
    assert.equal(vault.verifyPackPreviewMac(payload, rawKeyMac), false);
    assert.equal(vault.verifyPackPreviewMac(payload + 'x', actualMac), false);
    assert.equal(vault.verifyPackPreviewMac(payload, actualMac.toUpperCase()), false);
    assert.equal(vault.verifyPackPreviewMac(payload, actualMac.slice(0, 62)), false);
    assert.equal(vault.verifyPackPreviewMac(payload, actualMac + '00'), false);
    assert.equal(vault.verifyPackPreviewMac(payload, 'z'.repeat(64)), false);
    assert.equal(vault.verifyPackPreviewMac(payload, ''), false);
    assert.equal(vault.verifyPackPreviewMac(payload, null as unknown as string), false);

    // End-to-end Packs.apply rejects tampered/malformed preview tokens via verifyPackPreviewMac
    const f = await fixture(t);
    const pack = await exportPack(f.services, G, { components: [{ kind: 'images', id: f.ref.id }] });
    const packs = new Packs(f.services);
    const preview = await packs.preview(G, ADMIN, pack, {});
    const [exp, sig] = preview.token.split('.') as [string, string];
    await assertRejectsAppError(packs.apply(G, ADMIN, pack, {}, `${exp}.${sig.slice(0, 60)}0000`), 'pack_preview_stale_retry', 409);
    await assertRejectsAppError(packs.apply(G, ADMIN, pack, {}, `${exp}.${sig.toUpperCase()}`), 'pack_preview_stale_retry', 409);
    await assertRejectsAppError(packs.apply(G, ADMIN, pack, {}, `${exp}.${sig}.extra`), 'pack_preview_stale_retry', 409);
    await assertRejectsAppError(packs.apply(G, ADMIN, pack, {}, `0${exp}.${sig}`), 'pack_preview_stale_retry', 409);
    const applied = await packs.apply(G, ADMIN, pack, {}, preview.token);
    assert.equal(applied.version, pack.version);
});

// --- Issue #72: Onboarding durable_work isolation & immutable audit summaries ---

test('Onboarding stores mutable plans in durable_work and writes only immutable summaries to audit_events', async t => {
    const f = await fixture(t);
    const existingRule = rule(f.ref, { name: 'Confidential existing rule' });
    await f.store.put('rules', existingRule, 0);
    const onboarding = new Onboarding(f.services);
    const binding = 'session-binding-isolation-test';

    const proposed = await onboarding.plan(G, ADMIN, binding, {
        presets: ['scam_phishing'],
        channels: [CHANNEL],
        excludedChannels: [],
        exemptRoles: [ROLE],
        logChannel: CHANNEL,
        customizations: {},
    });

    // Durable row exists with expected metadata
    const durableKey = 'onboarding-plan:' + proposed.id;
    const row1 = await f.store.durable.get(durableKey);
    assert.ok(row1);
    assert.equal(row1.guild, G);
    assert.equal(row1.kind, 'onboarding_plan');
    assert.equal(row1.due, proposed.expiresAt);
    assert.equal(row1.data.status, 'proposed');

    // Audit record is immutable summary only — zero settings, rules, binding, or revision leaked
    const auditsAfterPlan = await f.store.all<Audit>('audit', G);
    assert.equal(auditsAfterPlan.length, 1);
    assert.equal(auditsAfterPlan[0]!.event, 'onboarding.plan');
    assert.equal(auditsAfterPlan[0]!.target, proposed.id);
    assert.equal(auditsAfterPlan[0]!.revision, 1);
    assert.deepEqual(auditsAfterPlan[0]!.detail, { planId: proposed.id, digest: proposed.digest, status: 'proposed' });

    const ref = { planId: proposed.id, digest: proposed.digest };
    await onboarding.transition(G, ADMIN, binding, ref, 'accept');
    const applied = await onboarding.transition(G, ADMIN, binding, ref, 'apply');
    assert.equal(applied.status, 'applied');
    assert.ok(applied.receipt);

    // Every audit row is append-only (revision === 1) and strips all sensitive/config fields
    const allAudits = await f.store.all<Audit>('audit', G);
    assert.equal(allAudits.length, 3);
    assert.deepEqual(allAudits.map(a => a.event).sort(), ['onboarding.accept', 'onboarding.apply', 'onboarding.plan']);
    for (const a of allAudits) {
        assert.equal(a.revision, 1);
        assert.deepEqual(Object.keys(a.detail).sort(), ['digest', 'planId', 'status']);
        const serialized = JSON.stringify(a);
        for (const forbidden of ['before', 'existingRules', 'after', 'additions', 'binding', 'Confidential existing rule', 'onboardingStarters']) {
            assert.ok(!serialized.includes(forbidden), `audit leaked ${forbidden}`);
        }
    }

    // Applied durable row extends due for receipt retention and recovers receipt even after original expiresAt
    const rowApplied = await f.store.durable.get(durableKey);
    assert.ok(rowApplied);
    assert.equal(rowApplied.data.status, 'applied');
    assert.ok(rowApplied.due > proposed.expiresAt);

    const realNow = Date.now;
    Date.now = () => proposed.expiresAt + 60 * 60000;
    try {
        const recoveredInspect = await onboarding.transition(G, ADMIN, binding, ref, 'inspect');
        const recoveredApply = await onboarding.transition(G, ADMIN, binding, ref, 'apply');
        assert.deepEqual(recoveredInspect.receipt, applied.receipt);
        assert.deepEqual(recoveredApply.receipt, applied.receipt);
    } finally {
        Date.now = realNow;
    }

    // Cross-guild isolation: guild G2 manager cannot read/transition guild G plan
    f.discord.members.set(ADMIN, { guildId: G2, userId: ADMIN, roles: [], owner: true, administrator: true });
    await assertRejectsAppError(onboarding.transition(G2, ADMIN, binding, ref, 'inspect'), 'plan_not_found', 404);
});

// --- Issue #72: WebMCP typecheck_test_rule & typecheck_inventory hardening ---

test('WebMCP typecheck_test_rule rejects expected, validates inputs strictly, and requires interactive human confirmation', async () => {
    const calls: { path: string; method?: string; body?: unknown }[] = [];
    const api = async (path: string, method?: string, body?: unknown) => {
        calls.push({ path, method, body });
        return { ok: true };
    };
    const validId = randomUUID();

    // Schema assertions: no expected field, text.maxLength === TEXT_LIMITS.characters (4000)
    const defaultTools = toolDefinitions(api, () => {});
    const defaultTestRule = defaultTools.find(t => t.name === 'typecheck_test_rule')!;
    const props = (defaultTestRule.inputSchema as { properties: Record<string, any> }).properties;
    assert.equal('expected' in props, false);
    assert.equal(props.text.maxLength, TEXT_LIMITS.characters);
    assert.equal(TEXT_LIMITS.characters, 4000);

    // Without interactive confirmation hook (and no window.confirm in Node), fails closed even with providerUseAccepted: true
    await assert.rejects(
        defaultTestRule.execute({ ruleId: validId, text: 'hello world', providerUseAccepted: true }),
        /provider_use_confirmation_required/,
    );
    assert.equal(calls.length, 0);

    // Interactive confirmation returning false blocks paid provider call
    const promptLog: { ruleId: string; modality: 'text' | 'image' }[] = [];
    const declinedTestRule = toolDefinitions(api, () => {}, async details => {
        promptLog.push(details);
        return false;
    }).find(t => t.name === 'typecheck_test_rule')!;
    await assert.rejects(
        declinedTestRule.execute({ ruleId: validId, text: 'hello world', providerUseAccepted: true }),
        /provider_use_confirmation_required/,
    );
    assert.deepEqual(promptLog, [{ ruleId: validId, modality: 'text' }]);
    assert.equal(calls.length, 0);

    // Invalid inputs reject BEFORE prompting human confirmation
    promptLog.length = 0;
    const approvedTestRule = toolDefinitions(api, () => {}, async details => {
        promptLog.push(details);
        return true;
    }).find(t => t.name === 'typecheck_test_rule')!;

    const badInputs: unknown[] = [
        null,
        undefined,
        [],
        'string',
        42,
        { ruleId: validId, text: 'ok', expected: true, providerUseAccepted: true },
        { ruleId: validId, text: 'ok', expected: false, providerUseAccepted: true },
        { ruleId: validId, text: 'ok', extra: 1, providerUseAccepted: true },
        { ruleId: 'not-a-uuid', text: 'ok', providerUseAccepted: true },
        { ruleId: '00000000-0000-0000-0000-000000000000', text: 'ok', providerUseAccepted: true }, // non-v4 UUID
        { ruleId: 12345, text: 'ok', providerUseAccepted: true },
        { ruleId: validId, providerUseAccepted: true }, // neither text nor base64
        { ruleId: validId, text: 'a', base64: 'YWJj', providerUseAccepted: true }, // both
        { ruleId: validId, text: null, base64: 'YWJj', providerUseAccepted: true }, // non-string text alongside base64
        { ruleId: validId, text: '', providerUseAccepted: true }, // empty text
        { ruleId: validId, text: 'x'.repeat(TEXT_LIMITS.characters + 1), providerUseAccepted: true }, // >4000 chars
        { ruleId: validId, base64: '', providerUseAccepted: true }, // empty base64
        { ruleId: validId, text: 'ok', providerUseAccepted: false },
    ];
    for (const bad of badInputs) {
        await assert.rejects(approvedTestRule.execute(bad), /invalid_test_input/);
    }
    assert.equal(promptLog.length, 0);
    assert.equal(calls.length, 0);

    // Approved interactive confirmation dispatches unlabeled test with lowercase UUID
    const upperId = validId.toUpperCase();
    await approvedTestRule.execute({ ruleId: upperId, text: 'x'.repeat(TEXT_LIMITS.characters), providerUseAccepted: true });
    assert.deepEqual(promptLog, [{ ruleId: validId, modality: 'text' }]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.path, `rules/${validId}/test`);
    assert.equal(calls[0]!.method, 'POST');
    assert.deepEqual(calls[0]!.body, { text: 'x'.repeat(TEXT_LIMITS.characters) });

    // Image modality confirmation and payload
    await approvedTestRule.execute({ ruleId: validId, base64: 'YWJj', providerUseAccepted: true });
    assert.deepEqual(promptLog[1], { ruleId: validId, modality: 'image' });
    assert.deepEqual(calls[1]!.body, { base64: 'YWJj' });

    // registerTools aborts pending confirmation if session expires mid-prompt
    const controller = new AbortController();
    const registered: BrowserTool[] = [];
    let apiTestCalls = 0;
    await registerTools(
        { registerTool: async tool => { registered.push(tool); } },
        async path => {
            if (path === 'me') return { administrator: true, owner: false };
            apiTestCalls++;
            return {};
        },
        () => {},
        controller.signal,
        async () => {
            controller.abort();
            return true;
        },
    );
    const regTestRule = registered.find(t => t.name === 'typecheck_test_rule')!;
    await assert.rejects(regTestRule.execute({ ruleId: validId, text: 'sample', providerUseAccepted: true }), /session_expired/);
    assert.equal(apiTestCalls, 0);
});

test('WebMCP typecheck_inventory validates optional plain object and safe integer offset 0..10000', async () => {
    const paths: string[] = [];
    const inv = toolDefinitions(async path => {
        paths.push(path);
        return { ok: true };
    }, () => {}).find(t => t.name === 'typecheck_inventory')!;

    await inv.execute(undefined);
    await inv.execute({});
    await inv.execute({ offset: 0 });
    await inv.execute({ offset: 50 });
    await inv.execute({ offset: 10000 });
    assert.deepEqual(paths, [
        'onboarding/inventory?offset=0',
        'onboarding/inventory?offset=0',
        'onboarding/inventory?offset=0',
        'onboarding/inventory?offset=50',
        'onboarding/inventory?offset=10000',
    ]);

    const badOffsets: unknown[] = [
        null,
        [],
        '0',
        10,
        { offset: -1 },
        { offset: 10001 },
        { offset: 1.5 },
        { offset: Number.NaN },
        { offset: Number.POSITIVE_INFINITY },
        { offset: '0&admin=1' },
        { offset: '50' },
        { offset: 0, extra: true },
    ];
    for (const bad of badOffsets) {
        await assert.rejects(inv.execute(bad), /invalid_offset/);
    }
    assert.equal(paths.length, 5);
});

// --- Issue #92: durable.ts NaN/non-finite limit guard ---

test('SqlDurable.list and MemoryDurable.list reject non-finite limits before SQL interpolation', async () => {
    const queries: string[] = [];
    const mockPool: SqlPool = {
        query: async sql => { queries.push(sql); return { rows: [], rowCount: 0 }; },
        connect: async () => { throw new Error('unused'); },
        end: async () => {},
    };
    const sqlDurable = new SqlDurable(mockPool, false);
    const memDurable = new MemoryDurable();

    for (const badLimit of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, undefined as unknown as number, '10' as unknown as number]) {
        await assertRejectsAppError(sqlDurable.list('scan', G, Date.now(), badLimit), 'invalid_limit', 400);
        await assertRejectsAppError(memDurable.list('scan', G, Date.now(), badLimit), 'invalid_limit', 400);
    }
    assert.equal(queries.length, 0);

    await sqlDurable.list('scan', G, Date.now(), 250);
    await sqlDurable.list('scan', G, Date.now(), -5);
    assert.match(queries[0]!, /LIMIT 100$/);
    assert.match(queries[1]!, /LIMIT 1$/);
});

// --- Issue #92: Dead addTokens() removed & atomic enqueue() 1000-job cap ---

test('Dead addTokens() is removed from Store implementations and MemoryStore.enqueue enforces 1000-job cap', async t => {
    const f = await fixture(t);
    assert.equal('addTokens' in f.store, false);
    assert.equal('addTokens' in PostgresStore.prototype, false);
    assert.equal('addTokens' in MySqlStore.prototype, false);

    for (let i = 0; i < 1000; i++) {
        assert.equal(await f.store.enqueue(makeMessage(G, i)), true);
    }
    // Duplicate of already-queued message returns false even at cap
    assert.equal(await f.store.enqueue(makeMessage(G, 0)), false);
    // 1001st distinct job is rejected with 429 guild_queue_limit
    await assertRejectsAppError(f.store.enqueue(makeMessage(G, 1000)), 'guild_queue_limit', 429);
    // Independent guild G2 is unaffected
    assert.equal(await f.store.enqueue(makeMessage(G2, 0)), true);
    // Completing one active job frees a slot
    const claimed = await f.store.claim();
    assert.ok(claimed);
    // Processing job still counts toward cap
    await assertRejectsAppError(f.store.enqueue(makeMessage(G, 1000)), 'guild_queue_limit', 429);
    await f.store.finish(claimed.id, null);
    assert.equal(await f.store.enqueue(makeMessage(G, 1000)), true);
});

test('SqlStore.enqueue serializes per-guild cap check inside withGuild on both Postgres and MySQL', async () => {
    // Build a locking mock SQL pool that verifies advisory/row locks prevent concurrent overshoot past 1000.
    for (const kind of ['postgres', 'mysql'] as const) {
        let activeCount = 995;
        const keys = new Set<string>();
        let lockTail = Promise.resolve();
        let lockHeld = false;
        let lockWaitCount = 0;

        const acquireLock = async () => {
            let release!: () => void;
            const prev = lockTail;
            lockTail = new Promise<void>(r => { release = r; });
            await prev;
            lockHeld = true;
            lockWaitCount++;
            return () => { lockHeld = false; release(); };
        };

        const createClient = (): MySqlClient => {
            let releaseLock: (() => void) | null = null;
            return {
                query: async (sql: string, values: unknown[] = []) => {
                    if (sql === 'BEGIN') return { rows: [], rowCount: 0 };
                    if (sql === 'COMMIT' || sql === 'ROLLBACK') {
                        releaseLock?.();
                        releaseLock = null;
                        return { rows: [], rowCount: 0 };
                    }
                    if (sql.includes('pg_advisory_xact_lock') || sql.includes('FROM guilds WHERE id=? FOR UPDATE')) {
                        releaseLock = await acquireLock();
                        return { rows: [{ id: values[0] }], rowCount: 1 };
                    }
                    if (sql.startsWith('SELECT id FROM guilds')) return { rows: [{ id: values[0] }], rowCount: 1 };
                    if (sql.startsWith('SELECT settings,revision FROM guilds')) {
                        return { rows: [{ settings: DEFAULT_SETTINGS, revision: 1 }], rowCount: 1 };
                    }
                    if (sql.startsWith('SELECT 1 FROM jobs')) {
                        const k = `${values[0]}:${values[1]}:${values[2]}`;
                        return keys.has(k) ? { rows: [{ 1: 1 }], rowCount: 1 } : { rows: [], rowCount: 0 };
                    }
                    if (sql.startsWith('SELECT COUNT(*) AS n FROM jobs')) {
                        assert.equal(lockHeld, true, `${kind} COUNT must run under guild lock`);
                        // Yield across event loop to expose any non-serialized race
                        await new Promise(r => setImmediate(r));
                        return { rows: [{ n: activeCount }], rowCount: 1 };
                    }
                    if (sql.startsWith('INSERT INTO jobs')) {
                        assert.equal(lockHeld, true, `${kind} INSERT must run under guild lock`);
                        const k = `${values[1]}:${values[3]}:${values[4]}`;
                        if (keys.has(k)) return { rows: [], rowCount: 0 };
                        keys.add(k);
                        activeCount++;
                        return { rows: [], rowCount: 1 };
                    }
                    throw new Error(`Unexpected SQL (${kind}): ${sql}`);
                },
                release: () => { releaseLock?.(); releaseLock = null; },
                destroy: () => { releaseLock?.(); releaseLock = null; },
            };
        };

        const pool: MySqlPool = {
            query: async (sql, values) => {
                const c = createClient();
                try { return await c.query(sql, values); } finally { c.release(); }
            },
            connect: async () => createClient(),
            end: async () => {},
        };

        const store = kind === 'postgres' ? new PostgresStore(pool as SqlPool) : new MySqlStore(pool);
        const burst = await Promise.allSettled(
            Array.from({ length: 20 }, (_, i) => store.enqueue(makeMessage(G, i))),
        );
        const ok = burst.filter(r => r.status === 'fulfilled' && r.value === true).length;
        const limitRejected = burst.filter(
            r => r.status === 'rejected' && r.reason instanceof AppError && r.reason.code === 'guild_queue_limit' && r.reason.status === 429,
        ).length;
        assert.equal(ok, 5, `${kind}: exactly 5 jobs should fit before 1000 cap`);
        assert.equal(limitRejected, 15, `${kind}: remaining 15 jobs must fail with guild_queue_limit`);
        assert.equal(activeCount, 1000, `${kind}: total active jobs must never exceed 1000`);
        assert.equal(lockWaitCount, 20, `${kind}: every enqueue must acquire guild lock`);
    }
});

// --- Issue #92 + Frozen Contract #46: optional pre-verified Authority plumbing ---

test('Onboarding, Packs, and Historical reuse matching verifiedAuthority without duplicate Discord REST calls', async t => {
    const f = await fixture(t);
    f.discord.online = true;
    (f.discord as DiscordAdapter).history = async () => [];
    f.discord.members.set(BOT, { guildId: G, userId: BOT, roles: [], owner: false, administrator: false });
    const enabledRule = rule(f.ref, { enabled: true });
    await f.store.put('rules', enabledRule, 0);

    let authorityCalls = 0;
    const origAuthority = f.services.authority.bind(f.services);
    f.services.authority = async (...args) => {
        authorityCalls++;
        return origAuthority(...args);
    };

    const verifiedAdmin: Authority = {
        guildId: G,
        userId: ADMIN,
        owner: true,
        administrator: true,
        manageGuild: true,
        roles: [],
        capabilities: [...CAPABILITIES],
    };
    const verifiedNonManager: Authority = {
        guildId: G,
        userId: MOD,
        owner: false,
        administrator: false,
        manageGuild: false,
        roles: [],
        capabilities: ['dashboard.view'],
    };

    // Onboarding
    const onboarding = new Onboarding(f.services);
    await onboarding.context(G, ADMIN, verifiedAdmin);
    await onboarding.inventory(G, ADMIN, 0, verifiedAdmin);
    const p = await onboarding.plan(G, ADMIN, 'session-1', {
        presets: ['scam_phishing'], channels: [CHANNEL], excludedChannels: [], exemptRoles: [ROLE], logChannel: CHANNEL, customizations: {},
    }, verifiedAdmin);
    await onboarding.transition(G, ADMIN, 'session-1', { planId: p.id, digest: p.digest }, 'inspect', verifiedAdmin);
    await onboarding.transition(G, ADMIN, 'session-1', { planId: p.id, digest: p.digest }, 'accept', verifiedAdmin);
    await onboarding.transition(G, ADMIN, 'session-1', { planId: p.id, digest: p.digest }, 'apply', verifiedAdmin);
    assert.equal(authorityCalls, 0);

    // Non-manager verifiedAuthority is rejected without authority lookup
    await assertRejectsAppError(onboarding.context(G, MOD, verifiedNonManager), 'server_management_required', 403);
    assert.equal(authorityCalls, 0);

    // Mismatched actor/guild falls back to live authority check
    await onboarding.context(G, ADMIN, { ...verifiedAdmin, guildId: G2 });
    assert.equal(authorityCalls, 1);

    // Packs
    authorityCalls = 0;
    const packs = new Packs(f.services);
    const pack = await exportPack(f.services, G, { components: [{ kind: 'images', id: f.ref.id }] });
    await packs.history(G, ADMIN, verifiedAdmin);
    const preview = await packs.preview(G, ADMIN, pack, {}, verifiedAdmin);
    await packs.apply(G, ADMIN, pack, {}, preview.token, verifiedAdmin);
    assert.equal(authorityCalls, 0);
    await assertRejectsAppError(packs.history(G, MOD, verifiedNonManager), 'server_management_required', 403);
    assert.equal(authorityCalls, 0);

    // Historical
    authorityCalls = 0;
    const historical = new Historical(f.services);
    const scanInput = { channels: [CHANNEL], exclusions: [], budgets: { messages: 10, images: 10, requests: 10 } };
    await historical.prepare(G, ADMIN, scanInput, verifiedAdmin);
    const started = await historical.start(G, ADMIN, scanInput, verifiedAdmin);
    await historical.control(G, ADMIN, started.id, 'pause', verifiedAdmin);
    await historical.control(G, ADMIN, started.id, 'resume', verifiedAdmin);
    assert.equal(authorityCalls, 0);

    // Resuming another admin's scan verifies scan.actor live instead of reusing caller's verifiedAuthority
    await historical.control(G, ADMIN, started.id, 'pause', verifiedAdmin);
    const otherAdmin: Authority = { ...verifiedAdmin, userId: MOD };
    await historical.control(G, MOD, started.id, 'resume', otherAdmin);
    assert.equal(authorityCalls, 1);

    authorityCalls = 0;
    await historical.control(G, ADMIN, started.id, 'cancel', verifiedAdmin);
    assert.equal(authorityCalls, 0);
    await assertRejectsAppError(historical.prepare(G, MOD, scanInput, verifiedNonManager), 'server_management_required', 403);
    assert.equal(authorityCalls, 0);

    // Omitting verifiedAuthority still performs live check (backward compatibility)
    await historical.prepare(G, ADMIN, scanInput);
    assert.equal(authorityCalls, 1);
});

// --- P1-A regression tests: transactional tx.durable inside withGuild ---

test('SqlStore.withGuild + tx.durable shares a single DB connection with no nested BEGIN/COMMIT on Postgres and MySQL', async () => {
    for (const kind of ['postgres', 'mysql'] as const) {
        let connectCalls = 0;
        let poolQueryCalls = 0;
        const sqlLog: string[] = [];
        const durableRows = new Map<string, { id: string; guild_id: string | null; kind: string; due: number; data: any }>();

        const pool: MySqlPool = {
            query: async () => {
                poolQueryCalls++;
                throw new Error(`${kind}: pool.query must not be called while inside withGuild`);
            },
            connect: async () => {
                connectCalls++;
                assert.equal(connectCalls, 1, `${kind}: withGuild + tx.durable must check out exactly 1 connection`);
                const client: MySqlClient = {
                    query: async (sql: string, values: unknown[] = []) => {
                        sqlLog.push(sql);
                        if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
                        if (sql.includes('pg_advisory_xact_lock')) return { rows: [{}], rowCount: 1 };
                        if (sql.startsWith('SELECT id FROM guilds')) return { rows: [{ id: values[0] }], rowCount: 1 };
                        if (sql.startsWith('INSERT INTO durable_work')) {
                            const id = String(values[0]);
                            if (!durableRows.has(id)) {
                                durableRows.set(id, {
                                    id,
                                    guild_id: values[1] as string | null,
                                    kind: String(values[2]),
                                    due: Number(values[3]),
                                    data: JSON.parse(String(values[4])),
                                });
                            }
                            return { rows: [], rowCount: 1 };
                        }
                        if (sql.startsWith('SELECT * FROM durable_work WHERE id=')) {
                            const r = durableRows.get(String(values[0]));
                            return r ? { rows: [structuredClone(r)], rowCount: 1 } : { rows: [], rowCount: 0 };
                        }
                        if (sql.startsWith('UPDATE durable_work SET due=')) {
                            const id = String(values[2]);
                            const r = durableRows.get(id)!;
                            r.due = Number(values[0]);
                            r.data = JSON.parse(String(values[1]));
                            return { rows: [], rowCount: 1 };
                        }
                        if (sql.startsWith('SELECT * FROM durable_work WHERE kind=')) {
                            return { rows: [...durableRows.values()].map(r => structuredClone(r)), rowCount: durableRows.size };
                        }
                        if (sql.startsWith('SELECT COUNT(*) AS n FROM durable_work')) {
                            return { rows: [{ n: 0 }], rowCount: 1 };
                        }
                        throw new Error(`Unexpected SQL (${kind}): ${sql}`);
                    },
                    release: () => {},
                    destroy: () => {},
                };
                return client;
            },
            end: async () => {},
        };

        const store = kind === 'postgres' ? new PostgresStore(pool as SqlPool) : new MySqlStore(pool);
        await store.withGuild(G, async tx => {
            await tx.durable.change('onboarding-plan:test-1', { id: 'onboarding-plan:test-1', guild: G, kind: 'onboarding_plan', due: 1000, data: { status: 'proposed' } }, r => {
                r.data.status = 'accepted';
            });
            const fetched = await tx.durable.get('onboarding-plan:test-1');
            assert.equal(fetched?.data.status, 'accepted');
            const listed = await tx.durable.list('onboarding_plan', G, 2000, 10);
            assert.equal(listed.length, 1);
            assert.equal(await tx.durable.activeScans(G), 0);
        });

        assert.equal(connectCalls, 1, `${kind}: exactly one connection checked out`);
        assert.equal(poolQueryCalls, 0, `${kind}: zero out-of-transaction pool.query calls`);
        assert.equal(sqlLog.filter(s => s === 'BEGIN').length, 1, `${kind}: single outer BEGIN`);
        assert.equal(sqlLog.filter(s => s === 'COMMIT').length, 1, `${kind}: single outer COMMIT`);
        assert.equal(sqlLog.filter(s => s === 'ROLLBACK').length, 0, `${kind}: zero ROLLBACK on success`);

        // Failure after tx.durable.change rolls back via the single outer ROLLBACK (still 1 connection)
        connectCalls = 0;
        sqlLog.length = 0;
        await assert.rejects(
            store.withGuild(G, async tx => {
                await tx.durable.change('onboarding-plan:test-2', { id: 'onboarding-plan:test-2', guild: G, kind: 'onboarding_plan', due: 1000, data: { status: 'proposed' } }, r => {
                    r.data.status = 'applied';
                });
                throw new Error('post_durable_failure');
            }),
            /post_durable_failure/,
        );
        assert.equal(connectCalls, 1, `${kind}: rollback path uses single connection`);
        assert.equal(sqlLog.filter(s => s === 'BEGIN').length, 1);
        assert.equal(sqlLog.filter(s => s === 'COMMIT').length, 0);
        assert.equal(sqlLog.filter(s => s === 'ROLLBACK').length, 1);
    }
});

test('Onboarding apply rolls back durable_work status and receipt if a failure occurs after tx.durable.change', async t => {
    const f = await fixture(t);
    const onboarding = new Onboarding(f.services);
    const binding = 'post-durable-rollback-session';
    const proposed = await onboarding.plan(G, ADMIN, binding, {
        presets: ['scam_phishing'],
        channels: [CHANNEL],
        excludedChannels: [],
        exemptRoles: [ROLE],
        logChannel: CHANNEL,
        customizations: {},
    });
    const ref = { planId: proposed.id, digest: proposed.digest };
    await onboarding.transition(G, ADMIN, binding, ref, 'accept');

    // Inject failure in services.audit AFTER tx.durable.change has already updated durable_work to applied
    let durableChangeCalled = false;
    const origChange = f.store.durable.change.bind(f.store.durable);
    f.store.durable.change = async (...args) => {
        if (args[0] === 'onboarding-plan:' + proposed.id) durableChangeCalled = true;
        return origChange(...args);
    };
    const origAudit = f.services.audit.bind(f.services);
    f.services.audit = async (...args) => {
        if (args[2] === 'onboarding.apply') {
            assert.equal(durableChangeCalled, true, 'durable.change must have already executed before injected failure');
            throw new Error('post_durable_commit_failure');
        }
        return origAudit(...args);
    };

    await assert.rejects(onboarding.transition(G, ADMIN, binding, ref, 'apply'), /post_durable_commit_failure/);

    // Verify zero false receipt: durable_work stays accepted with receipt: null, rules and settings rolled back
    const rowAfterFailure = await f.store.durable.get('onboarding-plan:' + proposed.id);
    assert.ok(rowAfterFailure);
    assert.equal(rowAfterFailure.data.status, 'accepted');
    assert.equal(rowAfterFailure.data.receipt, null);
    assert.equal((await f.store.all('rules', G)).length, 0);
    assert.deepEqual((await f.store.getSettings(G)).value.channels, []);

    const inspected = await onboarding.transition(G, ADMIN, binding, ref, 'inspect');
    assert.equal(inspected.status, 'accepted');
    assert.equal(inspected.receipt, null);

    // Retry succeeds cleanly once fault clears
    f.services.audit = origAudit;
    f.store.durable.change = origChange;
    const applied = await onboarding.transition(G, ADMIN, binding, ref, 'apply');
    assert.equal(applied.status, 'applied');
    assert.ok(applied.receipt);
    assert.equal((await f.store.all('rules', G)).length, 3);
});
