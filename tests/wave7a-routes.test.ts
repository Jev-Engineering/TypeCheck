import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import sharp from 'sharp';
import { CONTENT_PRESETS } from '../shared/content.js';
import {
    ADMIN_ONLY,
    CAPABILITIES,
    baseRecord,
    type Audit,
    type Calibration,
    type Capability,
    type ReferenceImage,
    type RoleGrant,
    type Rule,
} from '../shared/domain.js';
import { DEFAULT_JEV_MODEL } from '../shared/jev-models.js';
import {
    CHOICE_LIMITS,
    CHOICE_STARTERS,
    CHOICE_VERSION,
    SCORE_LIMITS,
    SCORE_STARTERS,
    SCORE_VERSION,
    type ChoiceCategory,
    type ChoiceDefinition,
    type ScoreDefinition,
    type ScoreLevel,
} from '../shared/primitives.js';
import { TEXT_STARTERS } from '../shared/text-starters.js';
import type { Config } from '../server/config.js';
import { createHttp, drainHttp } from '../server/http.js';
import { NORMALIZATION_HASH_VERSION } from '../server/images.js';
import type { ModelComparisonResult } from '../server/services.js';
import type { Store } from '../server/store.js';
import { ADMIN, CHANNEL, G, G2, MOD, PNG, ROLE, fixture, message, rule } from './helpers.js';

const ORIGIN = 'http://localhost:3000';
const ANNOUNCE_CHANNEL = '100000000000000022';
const VOICE_CHANNEL = '100000000000000023';
const CATEGORY_CHANNEL = '100000000000000024';
const OTHER_GUILD_CHANNEL = '200000000000000021';
const MISSING_CHANNEL = '100000000000000099';

const ALT_PNG = await sharp({
    create: { width: 16, height: 16, channels: 3, background: { r: 210, g: 60, b: 40 } },
}).png().toBuffer();

function makeScoreLevels(overrides: Partial<ScoreLevel>[] = []): ScoreLevel[] {
    const defaults: ScoreLevel[] = [
        {
            score: 0,
            label: 'Benign',
            description: 'No observable violation.',
            action: 'none',
            deleteMessage: false,
            timeoutSeconds: 600,
        },
        {
            score: 1,
            label: 'Mild',
            description: 'Mild observable concern.',
            action: 'review',
            deleteMessage: false,
            timeoutSeconds: 600,
        },
        {
            score: 2,
            label: 'Severe',
            description: 'Clear policy violation.',
            action: 'review',
            deleteMessage: false,
            timeoutSeconds: 3600,
        },
    ];
    if (overrides.length === 0)
        return defaults;
    return overrides.map((ov, idx) => ({
        score: idx,
        label: `Level ${idx}`,
        description: `Criteria for level ${idx}.`,
        action: idx === 0 ? 'none' : 'review',
        deleteMessage: false,
        timeoutSeconds: 600,
        ...ov,
    }));
}

function scoreRuleInput(
    modality: 'image' | 'text',
    overrides: Record<string, unknown> = {},
    scoreOverrides: Partial<ScoreDefinition> = {},
): Record<string, unknown> {
    const score: ScoreDefinition = {
        version: SCORE_VERSION,
        modality,
        ...(modality === 'image' ? { contextSource: 'image_only' as const } : {}),
        question: 'Rate policy severity.',
        instructions: 'Assess only observable evidence.',
        levels: makeScoreLevels(),
        ...scoreOverrides,
    };
    return {
        name: `Score rule (${modality})`,
        type: 'score',
        referenceId: null,
        groupId: null,
        mode: 'exact',
        threshold: 0.75,
        action: 'none',
        timeoutSeconds: 600,
        deleteMessage: false,
        priority: 0,
        enabled: false,
        automatic: false,
        secondVerification: false,
        reason: 'Graduated severity policy',
        score,
        ...overrides,
    };
}

function makeChoiceCategories(overrides: Partial<ChoiceCategory>[] = []): ChoiceCategory[] {
    const defaults: ChoiceCategory[] = [
        {
            key: 'benign',
            label: 'Benign',
            description: 'Benign community content.',
            action: 'none',
            threshold: 0.7,
            deleteMessage: false,
            timeoutSeconds: 600,
            reviewChannelId: null,
        },
        {
            key: 'scam',
            label: 'Scam',
            description: 'Deceptive solicitation or phishing.',
            action: 'review',
            threshold: 0.75,
            deleteMessage: false,
            timeoutSeconds: 3600,
            reviewChannelId: null,
        },
    ];
    if (overrides.length === 0)
        return defaults;
    return overrides.map((ov, idx) => ({
        key: idx === 0 ? 'benign' : `cat_${idx}`,
        label: `Category ${idx}`,
        description: `Criteria for category ${idx}.`,
        action: idx === 0 ? 'none' : 'review',
        threshold: 0.7,
        deleteMessage: false,
        timeoutSeconds: 600,
        reviewChannelId: null,
        ...ov,
    }));
}

function choiceRuleInput(
    modality: 'image' | 'text',
    overrides: Record<string, unknown> = {},
    choiceOverrides: Partial<ChoiceDefinition> = {},
): Record<string, unknown> {
    const choice: ChoiceDefinition = {
        version: CHOICE_VERSION,
        modality,
        ...(modality === 'image' ? { contextSource: 'image_only' as const } : {}),
        question: 'Classify the content into one category.',
        instructions: 'Select the single best category based on observable evidence.',
        categories: makeChoiceCategories(),
        ...choiceOverrides,
    };
    return {
        name: `Choice rule (${modality})`,
        type: 'choice',
        referenceId: null,
        groupId: null,
        mode: 'exact',
        threshold: 0.75,
        action: 'none',
        timeoutSeconds: 600,
        deleteMessage: false,
        priority: 0,
        enabled: false,
        automatic: false,
        secondVerification: false,
        reason: 'Multi-class triage policy',
        choice,
        ...overrides,
    };
}

function toRuleInput(saved: Rule): Record<string, unknown> {
    const copy: Record<string, unknown> = { ...saved };
    delete copy.id;
    delete copy.guildId;
    delete copy.revision;
    delete copy.createdAt;
    delete copy.updatedAt;
    delete copy.approval;
    delete copy.packOrigin;
    return copy;
}

function mockCompareResult(ruleId: string, ruleType: Rule['type'], targetModel: string): ModelComparisonResult {
    return {
        ruleId,
        ruleType,
        currentModel: DEFAULT_JEV_MODEL,
        targetModel,
        current: {
            model: DEFAULT_JEV_MODEL,
            fingerprint: 'fp-current',
            probability: 0.88,
            predicted: true,
            status: 'detected',
            ruleThreshold: 0.75,
            actionFloor: 0.7,
            effectiveThreshold: 0.75,
            thresholdApplies: true,
            meetsThreshold: true,
            inputTokens: 120,
            hashComparisons: 0,
            exactHash: false,
            policyOutcome: { action: 'review', reason: 'rule_not_automatic', wouldExecute: false },
            matches: [],
            verification: null,
            blockedReasons: [],
        },
        target: {
            model: targetModel,
            fingerprint: 'fp-target',
            probability: 0.91,
            predicted: true,
            status: 'detected',
            ruleThreshold: 0.75,
            actionFloor: 0.7,
            effectiveThreshold: 0.75,
            thresholdApplies: true,
            meetsThreshold: true,
            inputTokens: 110,
            hashComparisons: 0,
            exactHash: false,
            policyOutcome: { action: 'review', reason: 'rule_not_automatic', wouldExecute: false },
            matches: [],
            verification: null,
            blockedReasons: [],
        },
        flipped: false,
        probabilityDelta: 0.03,
        totalInputTokens: 230,
        targetFingerprint: 'fp-target',
        calibrationRecorded: false,
        calibrationNote: null,
        targetCalibration: {
            model: targetModel,
            fingerprint: 'fp-target',
            positives: 0,
            negatives: 0,
            requiredPositives: 1,
            requiredNegatives: 1,
            truePositives: 0,
            falsePositives: 0,
            conflictingLabels: false,
            exactHashFalsePositive: false,
            ready: false,
        },
        sampleSha256: 'a'.repeat(64),
        expected: null,
        executed: false,
    };
}

async function setupHttp(t: TestContext) {
    const f = await fixture(t);
    f.discord.metadata = async (_guild: string) => ({
        name: 'Test server',
        roles: [
            { id: G, name: '@everyone', position: 0, permissions: '0' },
            { id: ROLE, name: 'Image moderator', position: 1, permissions: '0' },
        ],
        channels: [
            { id: CHANNEL, name: 'images', type: 0, guild_id: G },
            { id: ANNOUNCE_CHANNEL, name: 'announcements', type: 5, guild_id: G },
            { id: VOICE_CHANNEL, name: 'voice', type: 2, guild_id: G },
            { id: CATEGORY_CHANNEL, name: 'category', type: 4, guild_id: G },
        ],
    });
    const config: Config = {
        port: 0,
        production: false,
        publicOrigin: ORIGIN,
        clientId: G,
        clientSecret: 'fake-secret',
        botToken: 'fake-token',
        databaseUrl: 'not-used',
        masterKey: randomBytes(32).toString('base64'),
        objectDir: f.objects.root,
        model: DEFAULT_JEV_MODEL,
        apiOnly: true,
    };
    const server = createHttp(f.services, config);
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    t.after(async () => {
        await drainHttp(server);
        await new Promise<void>(r => {
            server.closeAllConnections();
            server.close(() => r());
        });
    });
    const request = async (path: string, method = 'GET', body?: unknown, session?: string) => {
        const res = await fetch(base + path, {
            method,
            headers: {
                Origin: ORIGIN,
                ...(session ? { Authorization: `Bearer ${session}` } : {}),
                ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const raw = await res.text();
        let data: any = raw;
        try {
            data = JSON.parse(raw);
        } catch {
            // keep raw text
        }
        return { status: res.status, data, raw };
    };
    const login = async (code = 'admin-code') => {
        const start = await request('/api/auth/start', 'POST', {});
        const ex = await request('/api/auth/exchange', 'POST', { code, nonce: start.data.nonce, guildId: G });
        assert.equal(ex.status, 200, `Expected login success for ${code}, got ${ex.status}: ${ex.raw}`);
        return ex.data.sessionToken as string;
    };
    const setModCapabilities = async (capabilities: Capability[]) => {
        const existing = (await f.store.all<RoleGrant>('grants', G)).find(g => g.roleId === ROLE);
        if (existing) {
            await f.store.put(
                'grants',
                { ...existing, capabilities, revision: existing.revision + 1, updatedAt: new Date().toISOString() },
                existing.revision,
            );
        } else {
            await f.store.put('grants', { ...baseRecord(G, randomUUID()), roleId: ROLE, capabilities }, 0);
        }
    };
    return { ...f, base, request, login, setModCapabilities };
}

test('GET /score-starters and /choice-starters enforce auth, rules.view capability, and guild isolation', async (t) => {
    const f = await setupHttp(t);
    const adminToken = await f.login('admin-code');

    // Unauthenticated rejected
    assert.equal((await f.request(`/api/g/${G}/score-starters`)).status, 401);
    assert.equal((await f.request(`/api/g/${G}/choice-starters`)).status, 401);

    // Cross-guild (#49) rejected
    assert.equal((await f.request(`/api/g/${G2}/score-starters`, 'GET', undefined, adminToken)).status, 403);
    assert.equal((await f.request(`/api/g/${G2}/choice-starters`, 'GET', undefined, adminToken)).status, 403);

    // Moderator without rules.view rejected
    await f.setModCapabilities(['dashboard.view']);
    const modToken = await f.login('moderator-code');
    assert.equal((await f.request(`/api/g/${G}/score-starters`, 'GET', undefined, modToken)).status, 403);
    assert.equal((await f.request(`/api/g/${G}/choice-starters`, 'GET', undefined, modToken)).status, 403);

    // Moderator with rules.view succeeds
    await f.setModCapabilities(['rules.view']);
    const scoreRes = await f.request(`/api/g/${G}/score-starters`, 'GET', undefined, modToken);
    assert.equal(scoreRes.status, 200);
    assert.deepEqual(scoreRes.data, SCORE_STARTERS);

    const choiceRes = await f.request(`/api/g/${G}/choice-starters`, 'GET', undefined, modToken);
    assert.equal(choiceRes.status, 200);
    assert.deepEqual(choiceRes.data, CHOICE_STARTERS);

    // Admin succeeds
    const adminScore = await f.request(`/api/g/${G}/score-starters`, 'GET', undefined, adminToken);
    assert.equal(adminScore.status, 200);
    assert.equal(adminScore.data.length, SCORE_STARTERS.length);
});

test('rulePermissions enforces graduated capabilities across score levels and forces automatic=false on create/switch', async (t) => {
    const f = await setupHttp(t);
    const adminToken = await f.login('admin-code');

    // 1. Moderator with only rules.create can create all-'none' score rule, but NOT non-'none' levels
    await f.setModCapabilities(['rules.create', 'rules.view']);
    const modToken = await f.login('moderator-code');

    const deniedNonNone = await f.request(
        `/api/g/${G}/rules`,
        'POST',
        { rule: scoreRuleInput('image') },
        modToken,
    );
    assert.equal(deniedNonNone.status, 403);

    const allNoneCreate = await f.request(
        `/api/g/${G}/rules`,
        'POST',
        {
            rule: scoreRuleInput('image', { automatic: true }, {
                levels: makeScoreLevels([
                    { action: 'none' },
                    { action: 'none' },
                ]),
            }),
        },
        modToken,
    );
    assert.equal(allNoneCreate.status, 201);
    assert.equal(allNoneCreate.data.automatic, false, 'creating score rule must force automatic=false');

    // 2. Moderator with rules.create + actions.change can create review/warn/delete levels, but NOT timeout/kick/ban
    await f.setModCapabilities(['rules.create', 'rules.edit', 'actions.change', 'rules.view']);

    const timeoutDenied = await f.request(
        `/api/g/${G}/rules`,
        'POST',
        {
            rule: scoreRuleInput('image', {}, {
                levels: makeScoreLevels([
                    { action: 'none' },
                    { action: 'timeout', timeoutSeconds: 600 },
                ]),
            }),
        },
        modToken,
    );
    assert.equal(timeoutDenied.status, 403);

    const kickEnabledDenied = await f.request(
        `/api/g/${G}/rules`,
        'POST',
        {
            rule: scoreRuleInput('image', { enabled: true }, {
                levels: makeScoreLevels([
                    { action: 'none' },
                    { action: 'kick' },
                ]),
            }),
        },
        modToken,
    );
    assert.equal(kickEnabledDenied.status, 403);

    const banEnabledDenied = await f.request(
        `/api/g/${G}/rules`,
        'POST',
        {
            rule: scoreRuleInput('image', { enabled: true }, {
                levels: makeScoreLevels([
                    { action: 'none' },
                    { action: 'ban' },
                ]),
            }),
        },
        modToken,
    );
    assert.equal(banEnabledDenied.status, 403);

    // Disabled kick rule can be created by actions.change (and parseRule forces secondVerification=true)
    const disabledKick = await f.request(
        `/api/g/${G}/rules`,
        'POST',
        {
            rule: scoreRuleInput('image', { enabled: false }, {
                levels: makeScoreLevels([
                    { action: 'none' },
                    { action: 'kick' },
                ]),
            }),
        },
        modToken,
    );
    assert.equal(disabledKick.status, 201);
    assert.equal(disabledKick.data.secondVerification, true);

    // Enabling that kick rule without kick.enable is denied
    const enableKickDenied = await f.request(
        `/api/g/${G}/rules/${disabledKick.data.id}`,
        'PUT',
        { rule: { ...toRuleInput(disabledKick.data), enabled: true }, revision: disabledKick.data.revision },
        modToken,
    );
    assert.equal(enableKickDenied.status, 403);

    // With kick.enable, enabling succeeds
    await f.setModCapabilities(['rules.edit', 'kick.enable']);
    const enableKickOk = await f.request(
        `/api/g/${G}/rules/${disabledKick.data.id}`,
        'PUT',
        { rule: { ...toRuleInput(disabledKick.data), enabled: true }, revision: disabledKick.data.revision },
        modToken,
    );
    assert.equal(enableKickOk.status, 200);
    assert.equal(enableKickOk.data.enabled, true);

    // 3. Admin creates a score rule with a timeout level so we can test fine-grained edits
    const adminTimeout = await f.request(
        `/api/g/${G}/rules`,
        'POST',
        {
            rule: scoreRuleInput('image', { enabled: true, automatic: true }, {
                levels: makeScoreLevels([
                    { action: 'none', timeoutSeconds: 600 },
                    { action: 'warn', deleteMessage: false, timeoutSeconds: 600 },
                    { action: 'timeout', deleteMessage: false, timeoutSeconds: 600 },
                ]),
            }),
        },
        adminToken,
    );
    assert.equal(adminTimeout.status, 201);
    assert.equal(adminTimeout.data.automatic, false, 'new score rule forces automatic=false even for admin');

    // Moderator with only rules.edit can edit metadata/descriptions without changing actions or timeouts
    await f.setModCapabilities(['rules.edit']);
    const current: Rule = adminTimeout.data;
    const benignEdit = await f.request(
        `/api/g/${G}/rules/${current.id}`,
        'PUT',
        {
            rule: {
                ...toRuleInput(current),
                name: 'Renamed score rule',
                score: {
                    ...current.score!,
                    levels: current.score!.levels.map((l, idx) =>
                        idx === 1 ? { ...l, description: 'Updated criteria text only.' } : l,
                    ),
                },
            },
            revision: current.revision,
        },
        modToken,
    );
    assert.equal(benignEdit.status, 200);

    // Same moderator CANNOT change level action, deleteMessage, remove non-none level, add non-none level, or change timeoutSeconds
    const saved: Rule = benignEdit.data;
    const changeActionDenied = await f.request(
        `/api/g/${G}/rules/${saved.id}`,
        'PUT',
        {
            rule: {
                ...toRuleInput(saved),
                score: {
                    ...saved.score!,
                    levels: saved.score!.levels.map((l, idx) => (idx === 1 ? { ...l, action: 'none' as const } : l)),
                },
            },
            revision: saved.revision,
        },
        modToken,
    );
    assert.equal(changeActionDenied.status, 403);

    const changeDeleteDenied = await f.request(
        `/api/g/${G}/rules/${saved.id}`,
        'PUT',
        {
            rule: {
                ...toRuleInput(saved),
                score: {
                    ...saved.score!,
                    levels: saved.score!.levels.map((l, idx) => (idx === 1 ? { ...l, deleteMessage: true } : l)),
                },
            },
            revision: saved.revision,
        },
        modToken,
    );
    assert.equal(changeDeleteDenied.status, 403);

    const removeLevelDenied = await f.request(
        `/api/g/${G}/rules/${saved.id}`,
        'PUT',
        {
            rule: {
                ...toRuleInput(saved),
                score: { ...saved.score!, levels: saved.score!.levels.slice(0, 2) },
            },
            revision: saved.revision,
        },
        modToken,
    );
    assert.equal(removeLevelDenied.status, 403);

    const addLevelDenied = await f.request(
        `/api/g/${G}/rules/${saved.id}`,
        'PUT',
        {
            rule: {
                ...toRuleInput(saved),
                score: {
                    ...saved.score!,
                    levels: [
                        ...saved.score!.levels,
                        {
                            score: 3,
                            label: 'Extreme',
                            description: 'Added level',
                            action: 'review',
                            deleteMessage: false,
                            timeoutSeconds: 600,
                        },
                    ],
                },
            },
            revision: saved.revision,
        },
        modToken,
    );
    assert.equal(addLevelDenied.status, 403);

    // Moderator with actions.change (no timeouts.configure) still CANNOT change timeoutSeconds on a timeout level
    await f.setModCapabilities(['rules.edit', 'actions.change']);
    const changeTimeoutSecsDenied = await f.request(
        `/api/g/${G}/rules/${saved.id}`,
        'PUT',
        {
            rule: {
                ...toRuleInput(saved),
                score: {
                    ...saved.score!,
                    levels: saved.score!.levels.map((l, idx) => (idx === 2 ? { ...l, timeoutSeconds: 3600 } : l)),
                },
            },
            revision: saved.revision,
        },
        modToken,
    );
    assert.equal(changeTimeoutSecsDenied.status, 403);

    // Granting timeouts.configure permits changing timeoutSeconds
    await f.setModCapabilities(['rules.edit', 'actions.change', 'timeouts.configure']);
    const changeTimeoutSecsOk = await f.request(
        `/api/g/${G}/rules/${saved.id}`,
        'PUT',
        {
            rule: {
                ...toRuleInput(saved),
                automatic: true,
                score: {
                    ...saved.score!,
                    levels: saved.score!.levels.map((l, idx) => (idx === 2 ? { ...l, timeoutSeconds: 3600 } : l)),
                },
            },
            revision: saved.revision,
        },
        modToken,
    );
    assert.equal(changeTimeoutSecsOk.status, 200);
    assert.equal(changeTimeoutSecsOk.data.automatic, true, 'same-type edit preserves explicit automatic toggle');
    assert.equal(changeTimeoutSecsOk.data.approval, null, 'edit invalidates approval');

    // 4. Switching individual(automatic=true) -> score forces automatic=false; switching back deletes record.score
    const indiv = rule(f.ref, { automatic: true, action: 'warn' });
    await f.store.put('rules', indiv, 0);
    const switchedToScore = await f.request(
        `/api/g/${G}/rules/${indiv.id}`,
        'PUT',
        { rule: scoreRuleInput('image', { automatic: true }), revision: indiv.revision },
        adminToken,
    );
    assert.equal(switchedToScore.status, 200);
    assert.equal(switchedToScore.data.automatic, false, 'switching into score forces automatic=false');
    assert.ok(switchedToScore.data.score);

    const switchedBack = await f.request(
        `/api/g/${G}/rules/${indiv.id}`,
        'PUT',
        {
            rule: {
                ...toRuleInput(indiv),
                automatic: false,
            },
            revision: switchedToScore.data.revision,
        },
        adminToken,
    );
    assert.equal(switchedBack.status, 200);
    assert.equal(Object.hasOwn(switchedBack.data, 'score'), false, 'switching away from score deletes record.score');
});

test('rulePermissions enforces graduated capabilities across choice categories and cleans up on type switch', async (t) => {
    const f = await setupHttp(t);
    const adminToken = await f.login('admin-code');

    await f.setModCapabilities(['rules.create', 'rules.edit']);
    const modToken = await f.login('moderator-code');

    // Non-'none' category action requires actions.change
    assert.equal(
        (await f.request(`/api/g/${G}/rules`, 'POST', { rule: choiceRuleInput('image') }, modToken)).status,
        403,
    );

    // All-'none' choice rule succeeds with rules.create alone
    const allNone = await f.request(
        `/api/g/${G}/rules`,
        'POST',
        {
            rule: choiceRuleInput('image', { automatic: true }, {
                categories: makeChoiceCategories([
                    { key: 'benign', action: 'none' },
                    { key: 'other', action: 'none' },
                ]),
            }),
        },
        modToken,
    );
    assert.equal(allNone.status, 201);
    assert.equal(allNone.data.automatic, false);

    // actions.change without timeouts.configure/kick.enable/ban.enable blocks timeout/kick/ban categories
    await f.setModCapabilities(['rules.create', 'rules.edit', 'actions.change']);
    for (const [catOverride, enabled] of [
        [{ action: 'timeout', timeoutSeconds: 600 }, false],
        [{ action: 'kick' }, true],
        [{ action: 'ban' }, true],
    ] as const) {
        const res = await f.request(
            `/api/g/${G}/rules`,
            'POST',
            {
                rule: choiceRuleInput('image', { enabled }, {
                    categories: makeChoiceCategories([
                        { key: 'benign', action: 'none' },
                        { key: 'severe_cat', ...catOverride },
                    ]),
                }),
            },
            modToken,
        );
        assert.equal(res.status, 403, `Expected 403 for category action ${catOverride.action}`);
    }

    // With ban.enable, enabled ban category succeeds
    await f.setModCapabilities(['rules.create', 'rules.edit', 'actions.change', 'ban.enable']);
    const banChoice = await f.request(
        `/api/g/${G}/rules`,
        'POST',
        {
            rule: choiceRuleInput('image', { enabled: true }, {
                categories: makeChoiceCategories([
                    { key: 'benign', action: 'none' },
                    { key: 'severe_ban', action: 'ban' },
                ]),
            }),
        },
        modToken,
    );
    assert.equal(banChoice.status, 201);
    assert.equal(banChoice.data.secondVerification, true);

    // Moderator without ban.enable cannot edit enabled ban choice rule, but CAN disable it if action unchanged
    await f.setModCapabilities(['rules.edit']);
    assert.equal(
        (await f.request(
            `/api/g/${G}/rules/${banChoice.data.id}`,
            'PUT',
            { rule: { ...toRuleInput(banChoice.data), name: 'Still enabled' }, revision: banChoice.data.revision },
            modToken,
        )).status,
        403,
    );
    const disableBan = await f.request(
        `/api/g/${G}/rules/${banChoice.data.id}`,
        'PUT',
        { rule: { ...toRuleInput(banChoice.data), enabled: false }, revision: banChoice.data.revision },
        modToken,
    );
    assert.equal(disableBan.status, 200);

    // Moderator with only rules.edit can edit category description/threshold/reviewChannelId without actions.change,
    // but CANNOT change action, deleteMessage, add/remove non-none categories, or change timeoutSeconds on a timeout category.
    const adminTimeoutChoice = await f.request(
        `/api/g/${G}/rules`,
        'POST',
        {
            rule: choiceRuleInput('image', { enabled: true }, {
                categories: makeChoiceCategories([
                    { key: 'benign', action: 'none', timeoutSeconds: 600 },
                    { key: 'warn_cat', action: 'warn', deleteMessage: false, timeoutSeconds: 600 },
                    { key: 'to_cat', action: 'timeout', deleteMessage: false, timeoutSeconds: 600 },
                ]),
            }),
        },
        adminToken,
    );
    assert.equal(adminTimeoutChoice.status, 201);

    await f.setModCapabilities(['rules.edit']);
    const choiceSaved: Rule = adminTimeoutChoice.data;
    const benignChoiceEdit = await f.request(
        `/api/g/${G}/rules/${choiceSaved.id}`,
        'PUT',
        {
            rule: {
                ...toRuleInput(choiceSaved),
                choice: {
                    ...choiceSaved.choice!,
                    categories: choiceSaved.choice!.categories.map(c =>
                        c.key === 'warn_cat' ? { ...c, description: 'Clarified criteria', threshold: 0.8, reviewChannelId: CHANNEL } : c,
                    ),
                },
            },
            revision: choiceSaved.revision,
        },
        modToken,
    );
    assert.equal(benignChoiceEdit.status, 200);

    const editedChoice: Rule = benignChoiceEdit.data;
    // Changing deleteMessage without actions.change -> 403
    assert.equal(
        (await f.request(
            `/api/g/${G}/rules/${editedChoice.id}`,
            'PUT',
            {
                rule: {
                    ...toRuleInput(editedChoice),
                    choice: {
                        ...editedChoice.choice!,
                        categories: editedChoice.choice!.categories.map(c =>
                            c.key === 'warn_cat' ? { ...c, deleteMessage: true } : c,
                        ),
                    },
                },
                revision: editedChoice.revision,
            },
            modToken,
        )).status,
        403,
    );
    // Removing non-none category without actions.change -> 403
    assert.equal(
        (await f.request(
            `/api/g/${G}/rules/${editedChoice.id}`,
            'PUT',
            {
                rule: {
                    ...toRuleInput(editedChoice),
                    choice: {
                        ...editedChoice.choice!,
                        categories: editedChoice.choice!.categories.filter(c => c.key !== 'warn_cat'),
                    },
                },
                revision: editedChoice.revision,
            },
            modToken,
        )).status,
        403,
    );
    // Adding non-none category without actions.change -> 403
    assert.equal(
        (await f.request(
            `/api/g/${G}/rules/${editedChoice.id}`,
            'PUT',
            {
                rule: {
                    ...toRuleInput(editedChoice),
                    choice: {
                        ...editedChoice.choice!,
                        categories: [
                            ...editedChoice.choice!.categories,
                            {
                                key: 'added_cat',
                                label: 'Added',
                                description: 'Added category',
                                action: 'review',
                                threshold: 0.75,
                                deleteMessage: false,
                                timeoutSeconds: 600,
                                reviewChannelId: null,
                            },
                        ],
                    },
                },
                revision: editedChoice.revision,
            },
            modToken,
        )).status,
        403,
    );
    // Changing timeoutSeconds on timeout category with actions.change but WITHOUT timeouts.configure -> 403
    await f.setModCapabilities(['rules.edit', 'actions.change']);
    assert.equal(
        (await f.request(
            `/api/g/${G}/rules/${editedChoice.id}`,
            'PUT',
            {
                rule: {
                    ...toRuleInput(editedChoice),
                    choice: {
                        ...editedChoice.choice!,
                        categories: editedChoice.choice!.categories.map(c =>
                            c.key === 'to_cat' ? { ...c, timeoutSeconds: 3600 } : c,
                        ),
                    },
                },
                revision: editedChoice.revision,
            },
            modToken,
        )).status,
        403,
    );
    // With timeouts.configure -> 200
    await f.setModCapabilities(['rules.edit', 'actions.change', 'timeouts.configure']);
    assert.equal(
        (await f.request(
            `/api/g/${G}/rules/${editedChoice.id}`,
            'PUT',
            {
                rule: {
                    ...toRuleInput(editedChoice),
                    choice: {
                        ...editedChoice.choice!,
                        categories: editedChoice.choice!.categories.map(c =>
                            c.key === 'to_cat' ? { ...c, timeoutSeconds: 3600 } : c,
                        ),
                    },
                },
                revision: editedChoice.revision,
            },
            modToken,
        )).status,
        200,
    );

    // Switching individual(automatic=true) -> choice forces automatic=false; switching away deletes record.choice
    const indivForChoice = rule(f.ref, { automatic: true, action: 'warn' });
    await f.store.put('rules', indivForChoice, 0);
    const switchedToChoice = await f.request(
        `/api/g/${G}/rules/${indivForChoice.id}`,
        'PUT',
        { rule: choiceRuleInput('image', { automatic: true }), revision: indivForChoice.revision },
        adminToken,
    );
    assert.equal(switchedToChoice.status, 200);
    assert.equal(switchedToChoice.data.automatic, false, 'switching into choice forces automatic=false');
    assert.ok(switchedToChoice.data.choice);

    const toIndividual = await f.request(
        `/api/g/${G}/rules/${banChoice.data.id}`,
        'PUT',
        {
            rule: {
                name: 'Now individual',
                type: 'individual',
                referenceId: f.ref.id,
                groupId: null,
                mode: 'exact',
                threshold: 0.75,
                action: 'review',
                timeoutSeconds: 600,
                deleteMessage: false,
                priority: 0,
                enabled: false,
                automatic: false,
                secondVerification: false,
                reason: 'Switched back',
            },
            revision: disableBan.data.revision,
        },
        adminToken,
    );
    assert.equal(toIndividual.status, 200);
    assert.equal(Object.hasOwn(toIndividual.data, 'choice'), false);
});

test('text-modality score and choice rules require server manager for POST, PUT, and DELETE while image-modality allows delegated moderators', async (t) => {
    const f = await setupHttp(t);
    const adminToken = await f.login('admin-code');
    const allDelegated = CAPABILITIES.filter(c => !ADMIN_ONLY.includes(c));
    await f.setModCapabilities(allDelegated);
    const modToken = await f.login('moderator-code');

    // Delegated moderator CANNOT create text-modality score or choice rules
    const modTextScore = await f.request(`/api/g/${G}/rules`, 'POST', { rule: scoreRuleInput('text') }, modToken);
    assert.equal(modTextScore.status, 403);
    assert.equal(modTextScore.data.error, 'server_management_required');

    const modTextChoice = await f.request(`/api/g/${G}/rules`, 'POST', { rule: choiceRuleInput('text') }, modToken);
    assert.equal(modTextChoice.status, 403);
    assert.equal(modTextChoice.data.error, 'server_management_required');

    // Admin creates text-modality score and choice rules
    const textScore = await f.request(`/api/g/${G}/rules`, 'POST', { rule: scoreRuleInput('text') }, adminToken);
    assert.equal(textScore.status, 201);
    const textChoice = await f.request(`/api/g/${G}/rules`, 'POST', { rule: choiceRuleInput('text') }, adminToken);
    assert.equal(textChoice.status, 201);

    // Delegated moderator CANNOT edit or delete text-modality score/choice rules
    for (const r of [textScore.data as Rule, textChoice.data as Rule]) {
        const editDenied = await f.request(
            `/api/g/${G}/rules/${r.id}`,
            'PUT',
            { rule: { ...toRuleInput(r), name: 'Mod hijack' }, revision: r.revision },
            modToken,
        );
        assert.equal(editDenied.status, 403);
        assert.equal(editDenied.data.error, 'server_management_required');

        const delDenied = await f.request(
            `/api/g/${G}/rules/${r.id}`,
            'DELETE',
            { revision: r.revision },
            modToken,
        );
        assert.equal(delDenied.status, 403);
        assert.equal(delDenied.data.error, 'server_management_required');
    }

    // Delegated moderator CAN create image-modality score/choice rules, CANNOT flip modality -> 'text', CAN delete image-modality
    const imgScore = await f.request(`/api/g/${G}/rules`, 'POST', { rule: scoreRuleInput('image') }, modToken);
    assert.equal(imgScore.status, 201);
    const imgChoice = await f.request(`/api/g/${G}/rules`, 'POST', { rule: choiceRuleInput('image') }, modToken);
    assert.equal(imgChoice.status, 201);

    const flipScoreToText = await f.request(
        `/api/g/${G}/rules/${imgScore.data.id}`,
        'PUT',
        { rule: scoreRuleInput('text'), revision: imgScore.data.revision },
        modToken,
    );
    assert.equal(flipScoreToText.status, 403);
    assert.equal(flipScoreToText.data.error, 'server_management_required');

    const flipChoiceToText = await f.request(
        `/api/g/${G}/rules/${imgChoice.data.id}`,
        'PUT',
        { rule: choiceRuleInput('text'), revision: imgChoice.data.revision },
        modToken,
    );
    assert.equal(flipChoiceToText.status, 403);
    assert.equal(flipChoiceToText.data.error, 'server_management_required');

    assert.equal(
        (await f.request(`/api/g/${G}/rules/${imgScore.data.id}`, 'DELETE', { revision: imgScore.data.revision }, modToken)).status,
        200,
    );
    assert.equal(
        (await f.request(`/api/g/${G}/rules/${imgChoice.data.id}`, 'DELETE', { revision: imgChoice.data.revision }, modToken)).status,
        200,
    );

    // Server manager with manageGuild=true CAN edit and delete text-modality score/choice rules
    f.discord.members.get(MOD)!.manageGuild = true;
    assert.equal(
        (await f.request(`/api/g/${G}/rules/${textScore.data.id}`, 'DELETE', { revision: textScore.data.revision }, modToken)).status,
        200,
    );
    assert.equal(
        (await f.request(`/api/g/${G}/rules/${textChoice.data.id}`, 'DELETE', { revision: textChoice.data.revision }, modToken)).status,
        200,
    );
});

test('POST/PUT /rules enforce per-guild active rule limits for score and choice rules', async (t) => {
    const f = await setupHttp(t);
    const adminToken = await f.login('admin-code');

    // Fill active score rules to SCORE_LIMITS.maxRules (8)
    const activeScores: Rule[] = [];
    for (let i = 0; i < SCORE_LIMITS.maxRules; i++) {
        const res = await f.request(
            `/api/g/${G}/rules`,
            'POST',
            { rule: scoreRuleInput('image', { name: `Score ${i}`, enabled: true }) },
            adminToken,
        );
        assert.equal(res.status, 201);
        activeScores.push(res.data);
    }

    // 9th active score rule blocked
    const overScore = await f.request(
        `/api/g/${G}/rules`,
        'POST',
        { rule: scoreRuleInput('image', { name: 'Score overflow', enabled: true }) },
        adminToken,
    );
    assert.equal(overScore.status, 400);
    assert.equal(overScore.data.error, 'score_active_rule_limit');

    // Disabled score rule still allowed, but enabling it via PUT is blocked
    const disabledScore = await f.request(
        `/api/g/${G}/rules`,
        'POST',
        { rule: scoreRuleInput('image', { name: 'Score disabled', enabled: false }) },
        adminToken,
    );
    assert.equal(disabledScore.status, 201);

    const enableOverScore = await f.request(
        `/api/g/${G}/rules/${disabledScore.data.id}`,
        'PUT',
        { rule: { ...toRuleInput(disabledScore.data), enabled: true }, revision: disabledScore.data.revision },
        adminToken,
    );
    assert.equal(enableOverScore.status, 400);
    assert.equal(enableOverScore.data.error, 'score_active_rule_limit');

    // Editing an already-enabled score rule at the limit still succeeds
    const editExistingScore = await f.request(
        `/api/g/${G}/rules/${activeScores[0]!.id}`,
        'PUT',
        { rule: { ...toRuleInput(activeScores[0]!), name: 'Score 0 updated' }, revision: activeScores[0]!.revision },
        adminToken,
    );
    assert.equal(editExistingScore.status, 200);

    // Fill active choice rules to CHOICE_LIMITS.maxRules (8)
    const activeChoices: Rule[] = [];
    for (let i = 0; i < CHOICE_LIMITS.maxRules; i++) {
        const res = await f.request(
            `/api/g/${G}/rules`,
            'POST',
            { rule: choiceRuleInput('image', { name: `Choice ${i}`, enabled: true }) },
            adminToken,
        );
        assert.equal(res.status, 201);
        activeChoices.push(res.data);
    }

    const overChoice = await f.request(
        `/api/g/${G}/rules`,
        'POST',
        { rule: choiceRuleInput('image', { name: 'Choice overflow', enabled: true }) },
        adminToken,
    );
    assert.equal(overChoice.status, 400);
    assert.equal(overChoice.data.error, 'choice_active_rule_limit');

    const disabledChoice = await f.request(
        `/api/g/${G}/rules`,
        'POST',
        { rule: choiceRuleInput('image', { name: 'Choice disabled', enabled: false }) },
        adminToken,
    );
    assert.equal(disabledChoice.status, 201);

    const enableOverChoice = await f.request(
        `/api/g/${G}/rules/${disabledChoice.data.id}`,
        'PUT',
        { rule: { ...toRuleInput(disabledChoice.data), enabled: true }, revision: disabledChoice.data.revision },
        adminToken,
    );
    assert.equal(enableOverChoice.status, 400);
    assert.equal(enableOverChoice.data.error, 'choice_active_rule_limit');

    const editExistingChoice = await f.request(
        `/api/g/${G}/rules/${activeChoices[0]!.id}`,
        'PUT',
        { rule: { ...toRuleInput(activeChoices[0]!), name: 'Choice 0 updated' }, revision: activeChoices[0]!.revision },
        adminToken,
    );
    assert.equal(editExistingChoice.status, 200);
});

test('choice reviewChannelId validates guild text/announcement membership BEFORE acquiring guild lock', async (t) => {
    const f = await setupHttp(t);
    const adminToken = await f.login('admin-code');

    const trace: string[] = [];
    const origMetadata = f.discord.metadata.bind(f.discord);
    f.discord.metadata = async (guild: string) => {
        trace.push('metadata:start');
        const out = await origMetadata(guild);
        trace.push('metadata:end');
        return out;
    };
    const origWithGuild = f.store.withGuild.bind(f.store);
    f.store.withGuild = async <T>(guild: string, fn: (tx: Store) => Promise<T>) => {
        trace.push('withGuild:enter');
        try {
            return await origWithGuild(guild, fn);
        } finally {
            trace.push('withGuild:exit');
        }
    };

    // 1. Valid text (type 0) and announcement (type 5) review channels succeed, and metadata finishes BEFORE withGuild!
    const valid = await f.request(
        `/api/g/${G}/rules`,
        'POST',
        {
            rule: choiceRuleInput('text', {}, {
                categories: makeChoiceCategories([
                    { key: 'benign', action: 'none', reviewChannelId: null },
                    { key: 'scam', action: 'review', reviewChannelId: CHANNEL },
                    { key: 'phishing', action: 'review', reviewChannelId: ANNOUNCE_CHANNEL },
                ]),
            }),
        },
        adminToken,
    );
    assert.equal(valid.status, 201);
    assert.deepEqual(trace, ['metadata:start', 'metadata:end', 'withGuild:enter', 'withGuild:exit']);

    // 2. Choice rule with all null reviewChannelIds does NOT call discord.metadata at all
    trace.length = 0;
    const noChannels = await f.request(
        `/api/g/${G}/rules`,
        'POST',
        { rule: choiceRuleInput('image') },
        adminToken,
    );
    assert.equal(noChannels.status, 201);
    assert.deepEqual(trace, ['withGuild:enter', 'withGuild:exit']);

    // 3. Invalid reviewChannelIds (missing, cross-guild, voice, category) fail closed with channel_not_in_guild
    for (const badChannelId of [MISSING_CHANNEL, OTHER_GUILD_CHANNEL, VOICE_CHANNEL, CATEGORY_CHANNEL]) {
        trace.length = 0;
        const bad = await f.request(
            `/api/g/${G}/rules`,
            'POST',
            {
                rule: choiceRuleInput('image', {}, {
                    categories: makeChoiceCategories([
                        { key: 'benign', action: 'none', reviewChannelId: null },
                        { key: 'valid_cat', action: 'review', reviewChannelId: CHANNEL },
                        { key: 'bad_cat', action: 'review', reviewChannelId: badChannelId },
                    ]),
                }),
            },
            adminToken,
        );
        assert.equal(bad.status, 400, `Expected 400 for bad reviewChannelId ${badChannelId}`);
        assert.equal(bad.data.error, 'channel_not_in_guild');
        assert.equal(trace[0], 'metadata:start');
        assert.equal(trace[1], 'metadata:end');
        assert.equal(trace[2], 'withGuild:enter');
    }

    // 4. Non-manager attempting text-modality choice rule with reviewChannelId fails 403 BEFORE calling discord.metadata
    await f.setModCapabilities(CAPABILITIES.filter(c => !ADMIN_ONLY.includes(c)));
    const modToken = await f.login('moderator-code');
    trace.length = 0;
    const modTextWithChannel = await f.request(
        `/api/g/${G}/rules`,
        'POST',
        {
            rule: choiceRuleInput('text', {}, {
                categories: makeChoiceCategories([
                    { key: 'benign', action: 'none', reviewChannelId: null },
                    { key: 'scam', action: 'review', reviewChannelId: CHANNEL },
                ]),
            }),
        },
        modToken,
    );
    assert.equal(modTextWithChannel.status, 403);
    assert.equal(modTextWithChannel.data.error, 'server_management_required');
    assert.deepEqual(trace, []);
});

test('POST/PUT /rules gate localize on rule type/mode and guild model box capability, and clear stale optional fields', async (t) => {
    const f = await setupHttp(t);
    const adminToken = await f.login('admin-code');

    // On default jev-1.16.0: content & partial reference rules accept localize=true and confidenceGate
    const contentLocalized = await f.request(
        `/api/g/${G}/rules`,
        'POST',
        {
            rule: {
                name: 'Localized content',
                type: 'content',
                referenceId: null,
                groupId: null,
                mode: 'exact',
                threshold: 0.75,
                action: 'review',
                timeoutSeconds: 600,
                deleteMessage: false,
                priority: 0,
                enabled: false,
                automatic: false,
                secondVerification: false,
                reason: 'Localized visual check',
                content: CONTENT_PRESETS[0]!.definition,
                localize: true,
                confidenceGate: 0.65,
            },
        },
        adminToken,
    );
    assert.equal(contentLocalized.status, 201);
    assert.equal(contentLocalized.data.localize, true);
    assert.equal(contentLocalized.data.confidenceGate, 0.65);

    const partialLocalized = await f.request(
        `/api/g/${G}/rules`,
        'POST',
        {
            rule: {
                name: 'Localized partial ref',
                type: 'individual',
                referenceId: f.ref.id,
                groupId: null,
                mode: 'partial',
                threshold: 0.75,
                action: 'review',
                timeoutSeconds: 600,
                deleteMessage: false,
                priority: 0,
                enabled: false,
                automatic: false,
                secondVerification: false,
                reason: 'Partial collage check',
                localize: true,
            },
        },
        adminToken,
    );
    assert.equal(partialLocalized.status, 201);
    assert.equal(partialLocalized.data.localize, true);

    // Exact reference, score, choice rules reject localize=true
    const exactLocalized = await f.request(
        `/api/g/${G}/rules`,
        'POST',
        {
            rule: {
                ...toRuleInput(partialLocalized.data),
                mode: 'exact',
                localize: true,
            },
        },
        adminToken,
    );
    assert.equal(exactLocalized.status, 400);
    assert.equal(exactLocalized.data.error, 'box_localization_not_supported_for_rule');

    const scoreLocalized = await f.request(
        `/api/g/${G}/rules`,
        'POST',
        { rule: scoreRuleInput('image', { localize: true }) },
        adminToken,
    );
    assert.equal(scoreLocalized.status, 400);
    assert.equal(scoreLocalized.data.error, 'box_localization_not_supported_for_rule');

    // Disabling localize and clearing confidenceGate removes those keys from persisted record
    const cleared = await f.request(
        `/api/g/${G}/rules/${contentLocalized.data.id}`,
        'PUT',
        {
            rule: {
                ...toRuleInput(contentLocalized.data),
                localize: false,
                confidenceGate: null,
            },
            revision: contentLocalized.data.revision,
        },
        adminToken,
    );
    assert.equal(cleared.status, 200);
    assert.equal(Object.hasOwn(cleared.data, 'localize'), false);
    assert.equal(Object.hasOwn(cleared.data, 'confidenceGate'), false);

    // Switch guild model to jev-1.13.0 (no box primitive) -> enabling localize MUST fail closed
    const s = await f.store.getSettings(G);
    const pin13 = await f.request(
        `/api/g/${G}/settings`,
        'PUT',
        { value: { model: 'jev-1.13.0' }, revision: s.revision },
        adminToken,
    );
    assert.equal(pin13.status, 200);

    const contentOn13 = await f.request(
        `/api/g/${G}/rules/${cleared.data.id}`,
        'PUT',
        {
            rule: { ...toRuleInput(cleared.data), localize: true },
            revision: cleared.data.revision,
        },
        adminToken,
    );
    assert.equal(contentOn13.status, 400);
    assert.equal(contentOn13.data.error, 'box_localization_unsupported_by_model');

    const partialOn13 = await f.request(
        `/api/g/${G}/rules`,
        'POST',
        {
            rule: {
                ...toRuleInput(partialLocalized.data),
                name: 'Partial on 1.13',
                localize: true,
            },
        },
        adminToken,
    );
    assert.equal(partialOn13.status, 400);
    assert.equal(partialOn13.data.error, 'box_localization_unsupported_by_model');

    // Switch guild model to jev-1.14.0 (supports box) -> succeeds again
    const pin14 = await f.request(
        `/api/g/${G}/settings`,
        'PUT',
        { value: { model: 'jev-1.14.0' }, revision: pin13.data.revision },
        adminToken,
    );
    assert.equal(pin14.status, 200);

    const contentOn14 = await f.request(
        `/api/g/${G}/rules/${cleared.data.id}`,
        'PUT',
        {
            rule: { ...toRuleInput(cleared.data), localize: true },
            revision: cleared.data.revision,
        },
        adminToken,
    );
    assert.equal(contentOn14.status, 200);
    assert.equal(contentOn14.data.localize, true);

    // Content question budget counts +1 diagnostic box question when localize=true (prevents save-vs-runtime 503 desync)
    const maxSignalsDef = CONTENT_PRESETS[0]!.definition; // 8 supporting signals -> 5 + 8 = 13 questions (14 with localize=true)
    assert.equal(maxSignalsDef.supporting.length, 8);
    for (let i = 0; i < 7; i++) {
        const res = await f.request(
            `/api/g/${G}/rules`,
            'POST',
            {
                rule: {
                    name: `Active content ${i}`,
                    type: 'content',
                    referenceId: null,
                    groupId: null,
                    mode: 'exact',
                    threshold: 0.75,
                    action: 'review',
                    timeoutSeconds: 600,
                    deleteMessage: false,
                    priority: 0,
                    enabled: true,
                    automatic: false,
                    secondVerification: false,
                    reason: 'Budget test',
                    content: maxSignalsDef,
                },
            },
            adminToken,
        );
        assert.equal(res.status, 201);
    }
    // 7 * 13 = 91 questions; 8th rule with 8 supporting signals + localize=true = 91 + 14 = 105 > 104 -> 400 content_question_limit
    const overQuestionBudget = await f.request(
        `/api/g/${G}/rules`,
        'POST',
        {
            rule: {
                name: 'Active content 8 localized overflow',
                type: 'content',
                referenceId: null,
                groupId: null,
                mode: 'exact',
                threshold: 0.75,
                action: 'review',
                timeoutSeconds: 600,
                deleteMessage: false,
                priority: 0,
                enabled: true,
                automatic: false,
                secondVerification: false,
                reason: 'Budget overflow test',
                content: maxSignalsDef,
                localize: true,
            },
        },
        adminToken,
    );
    assert.equal(overQuestionBudget.status, 400);
    assert.equal(overQuestionBudget.data.error, 'content_question_limit');

    // Enabling the existing disabled localized content rule (8 supporting + localize=true) via PUT also rejects 400 content_question_limit
    const enableOverBudget = await f.request(
        `/api/g/${G}/rules/${contentOn14.data.id}`,
        'PUT',
        {
            rule: { ...toRuleInput(contentOn14.data), enabled: true },
            revision: contentOn14.data.revision,
        },
        adminToken,
    );
    assert.equal(enableOverBudget.status, 400);
    assert.equal(enableOverBudget.data.error, 'content_question_limit');

    // Dropping 1 supporting signal (7 supporting + localize=true -> 5 + 7 + 1 = 13 -> total 104 <= 104) succeeds!
    const withinBudgetLocalized = await f.request(
        `/api/g/${G}/rules/${contentOn14.data.id}`,
        'PUT',
        {
            rule: {
                ...toRuleInput(contentOn14.data),
                enabled: true,
                content: { ...maxSignalsDef, supporting: maxSignalsDef.supporting.slice(0, 7) },
                localize: true,
            },
            revision: contentOn14.data.revision,
        },
        adminToken,
    );
    assert.equal(withinBudgetLocalized.status, 200);
    assert.equal(withinBudgetLocalized.data.enabled, true);
    assert.equal(withinBudgetLocalized.data.localize, true);
});

test('POST /rules/:id/test enforces manager gate for text-modality primitives, routes modalities, and honors posting_message context', async (t) => {
    const f = await setupHttp(t);
    const adminToken = await f.login('admin-code');
    await f.setModCapabilities(['matching.test', 'rules.view', 'images.view']);
    const modToken = await f.login('moderator-code');

    const textRule: Rule = rule(f.ref, {
        type: 'text',
        referenceId: null,
        text: { ...TEXT_STARTERS[0]!.definition, configured: true },
    });
    const textScoreRule: Rule = rule(f.ref, {
        type: 'score',
        referenceId: null,
        action: 'none',
        score: SCORE_STARTERS[0]!.definition,
    });
    const textChoiceRule: Rule = rule(f.ref, {
        type: 'choice',
        referenceId: null,
        action: 'none',
        choice: CHOICE_STARTERS[0]!.definition,
    });
    const imgScorePostingRule: Rule = rule(f.ref, {
        type: 'score',
        referenceId: null,
        action: 'none',
        score: { ...SCORE_STARTERS[2]!.definition, contextSource: 'posting_message' },
    });
    const imgChoiceOnlyRule: Rule = rule(f.ref, {
        type: 'choice',
        referenceId: null,
        action: 'none',
        choice: { ...CHOICE_STARTERS[1]!.definition, contextSource: 'image_only' },
    });
    for (const r of [textRule, textScoreRule, textChoiceRule, imgScorePostingRule, imgChoiceOnlyRule]) {
        await f.store.put('rules', r, 0);
    }

    // Moderator with matching.test CANNOT test text-modality text, score, or choice rules
    for (const r of [textRule, textScoreRule, textChoiceRule]) {
        const denied = await f.request(
            `/api/g/${G}/rules/${r.id}/test`,
            'POST',
            { text: 'synthetic test sample' },
            modToken,
        );
        assert.equal(denied.status, 403);
        assert.equal(denied.data.error, 'server_management_required');
    }

    // Sample validation on text-modality score/choice rules
    for (const r of [textScoreRule, textChoiceRule]) {
        const withImage = await f.request(
            `/api/g/${G}/rules/${r.id}/test`,
            'POST',
            { base64: ALT_PNG.toString('base64') },
            adminToken,
        );
        assert.equal(withImage.status, 400);
        assert.equal(withImage.data.error, 'text_rule_requires_text_sample');

        const withContext = await f.request(
            `/api/g/${G}/rules/${r.id}/test`,
            'POST',
            { text: 'sample', context: 'extra' },
            adminToken,
        );
        assert.equal(withContext.status, 400);
        assert.equal(withContext.data.error, 'text_has_no_external_context');
    }

    // Image-modality score/choice rejects text sample and duplicate context fields
    const imgWithText = await f.request(
        `/api/g/${G}/rules/${imgScorePostingRule.id}/test`,
        'POST',
        { text: 'not an image' },
        modToken,
    );
    assert.equal(imgWithText.status, 400);
    assert.equal(imgWithText.data.error, 'text_sample_requires_text_rule');

    const dupContext = await f.request(
        `/api/g/${G}/rules/${imgScorePostingRule.id}/test`,
        'POST',
        { base64: ALT_PNG.toString('base64'), context: 'a', postingContext: 'b' },
        modToken,
    );
    assert.equal(dupContext.status, 400);
    assert.equal(dupContext.data.error, 'duplicate_context_field');

    // Spy on services.testTextRule and services.testRule to assert exact delegation and arguments
    const textCalls: Array<{ guild: string; actor: string; ruleId: string; submitted: unknown; expected: boolean | undefined }> = [];
    const imageCalls: Array<{ guild: string; actor: string; ruleId: string; expected: boolean | undefined; postingContext: string | undefined }> = [];

    t.mock.method(
        f.services,
        'testTextRule',
        async (guild: string, actor: string, ruleId: string, submitted: unknown, expected?: boolean) => {
            textCalls.push({ guild, actor, ruleId, submitted, expected });
            return {
                matches: [],
                inputTokens: 80,
                hashComparisons: 0,
                status: 'detected',
                predicted: true,
                probability: 0.92,
                ruleThreshold: 0.75,
                actionFloor: 0.7,
                effectiveThreshold: 0.75,
                verification: null,
                expected: expected ?? null,
                policyOutcome: { action: 'review', reason: 'rule_not_automatic', wouldExecute: false },
                executed: false,
            } as any;
        },
    );
    t.mock.method(
        f.services,
        'testRule',
        async (guild: string, actor: string, ruleId: string, _image: any, expected?: boolean, postingContext?: string) => {
            imageCalls.push({ guild, actor, ruleId, expected, postingContext });
            return {
                matches: [],
                inputTokens: 100,
                hashComparisons: 0,
                calibrationNote: null,
                accounting: null,
                policyOutcome: { action: 'review', reason: 'rule_not_automatic', wouldExecute: false },
                probability: 0.88,
                predicted: true,
                ruleThreshold: 0.75,
                actionFloor: 0.7,
                effectiveThreshold: 0.75,
                thresholdApplies: true,
                meetsThreshold: true,
                fingerprint: 'fp-img',
                executed: false,
            } as any;
        },
    );

    // Text-modality score & choice via { text } and { messageUrl }
    const textScoreRes = await f.request(
        `/api/g/${G}/rules/${textScoreRule.id}/test`,
        'POST',
        { text: 'Secret text score sample', expected: true },
        adminToken,
    );
    assert.equal(textScoreRes.status, 200);
    assert.ok(!textScoreRes.raw.includes('Secret text score sample'));

    const textMsg = { ...message(10), attachments: [], content: 'Transient guild choice text' };
    f.discord.messages.set(textMsg.messageId, textMsg);
    const textChoiceRes = await f.request(
        `/api/g/${G}/rules/${textChoiceRule.id}/test`,
        'POST',
        { messageUrl: `https://discord.com/channels/${G}/${CHANNEL}/${textMsg.messageId}`, expected: false },
        adminToken,
    );
    assert.equal(textChoiceRes.status, 200);
    assert.equal(textCalls.length, 2);
    assert.deepEqual(textCalls[0], {
        guild: G,
        actor: ADMIN,
        ruleId: textScoreRule.id,
        submitted: 'Secret text score sample',
        expected: true,
    });
    assert.deepEqual(textCalls[1], {
        guild: G,
        actor: ADMIN,
        ruleId: textChoiceRule.id,
        submitted: 'Transient guild choice text',
        expected: false,
    });

    // Image-modality score & choice via base64 (with postingContext) and messageUrl (honoring posting_message vs image_only)
    const base64Res = await f.request(
        `/api/g/${G}/rules/${imgScorePostingRule.id}/test`,
        'POST',
        { base64: ALT_PNG.toString('base64'), postingContext: 'Caption text', expected: true },
        modToken,
    );
    assert.equal(base64Res.status, 200);

    const imgMsg = { ...message(11), content: 'Author message caption' };
    f.discord.messages.set(imgMsg.messageId, imgMsg);
    const originalFetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', (async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
        if (String(url).startsWith('https://cdn.discordapp.com/')) {
            return new Response(new Uint8Array(PNG));
        }
        return originalFetch(url, init);
    }) as typeof fetch);

    const msgPostingRes = await f.request(
        `/api/g/${G}/rules/${imgScorePostingRule.id}/test`,
        'POST',
        { messageUrl: `https://discord.com/channels/${G}/${CHANNEL}/${imgMsg.messageId}`, expected: true },
        modToken,
    );
    assert.equal(msgPostingRes.status, 200);

    const msgImageOnlyRes = await f.request(
        `/api/g/${G}/rules/${imgChoiceOnlyRule.id}/test`,
        'POST',
        { messageUrl: `https://discord.com/channels/${G}/${CHANNEL}/${imgMsg.messageId}`, expected: false },
        modToken,
    );
    assert.equal(msgImageOnlyRes.status, 200);

    // Library imageIds on image-modality choice rule requires images.view and delegates to services.testRule
    const refWithHash: ReferenceImage = {
        ...f.ref,
        hashVersion: NORMALIZATION_HASH_VERSION,
        revision: f.ref.revision + 1,
    };
    await f.store.put('images', refWithHash, f.ref.revision);
    await f.setModCapabilities(['matching.test', 'rules.view']);
    assert.equal(
        (await f.request(`/api/g/${G}/rules/${imgChoiceOnlyRule.id}/test`, 'POST', { imageIds: [refWithHash.id] }, modToken)).status,
        403,
    );
    await f.setModCapabilities(['matching.test', 'rules.view', 'images.view']);
    const libRes = await f.request(
        `/api/g/${G}/rules/${imgChoiceOnlyRule.id}/test`,
        'POST',
        { imageIds: [refWithHash.id], expected: false },
        modToken,
    );
    assert.equal(libRes.status, 200);
    assert.equal(libRes.data.results.length, 1);

    assert.equal(imageCalls.length, 4);
    assert.deepEqual(imageCalls[0], {
        guild: G,
        actor: MOD,
        ruleId: imgScorePostingRule.id,
        expected: true,
        postingContext: 'Caption text',
    });
    assert.deepEqual(imageCalls[1], {
        guild: G,
        actor: MOD,
        ruleId: imgScorePostingRule.id,
        expected: true,
        postingContext: 'Author message caption',
    });
    assert.deepEqual(imageCalls[2], {
        guild: G,
        actor: MOD,
        ruleId: imgChoiceOnlyRule.id,
        expected: false,
        postingContext: undefined,
    });
    assert.deepEqual(imageCalls[3], {
        guild: G,
        actor: MOD,
        ruleId: imgChoiceOnlyRule.id,
        expected: false,
        postingContext: undefined,
    });

    // Additive score, choice, and boxes evidence on Calibration records is returned by GET /rules/:id/calibration
    const calScore: Calibration = {
        ...baseRecord(G, randomUUID()),
        ruleId: textScoreRule.id,
        fingerprint: 'fp-score',
        model: 'jev-1.16.0',
        expected: true,
        predicted: true,
        probability: 0.91,
        provenance: 'jev',
        sampleSha256: 'b'.repeat(64),
        actor: ADMIN,
        score: {
            version: SCORE_VERSION,
            modality: 'text',
            score: 3,
            confidence: 0.89,
            probabilities: { '0': 0.02, '1': 0.03, '2': 0.04, '3': 0.91, '4': 0.0 },
            legend: { '0': 'None', '3': 'Sustained harassment' },
            selectedLevel: SCORE_STARTERS[0]!.definition.levels[3]!,
            eligible: true,
            status: 'detected',
            blockedReasons: [],
        },
        boxes: [{ top: 0.1, bottom: 0.5, left: 0.2, right: 0.6, confidence: 0.85, label: 'QR' }],
    };
    await f.store.put('calibrations', calScore, 0);
    const calRes = await f.request(
        `/api/g/${G}/rules/${textScoreRule.id}/calibration?targetModel=jev-1.16.0`,
        'GET',
        undefined,
        adminToken,
    );
    assert.equal(calRes.status, 200);
    assert.equal(calRes.data.length, 1);
    assert.equal(calRes.data[0].score.score, 3);
    assert.equal(calRes.data[0].score.confidence, 0.89);
    assert.deepEqual(calRes.data[0].boxes, calScore.boxes);
});

test('POST /rules/:id/compare-model gates box localization on targetModel, enforces text-modality manager gate, and delegates cleanly', async (t) => {
    const f = await setupHttp(t);
    const adminToken = await f.login('admin-code');
    await f.setModCapabilities(['matching.test', 'rules.view', 'images.view']);
    const modToken = await f.login('moderator-code');

    const refWithHash: ReferenceImage = {
        ...f.ref,
        hashVersion: NORMALIZATION_HASH_VERSION,
        revision: f.ref.revision + 1,
    };
    await f.store.put('images', refWithHash, f.ref.revision);

    const localizedContent: Rule = rule(refWithHash, {
        type: 'content',
        referenceId: null,
        content: CONTENT_PRESETS[0]!.definition,
        localize: true,
    });
    const localizedPartial: Rule = rule(refWithHash, {
        type: 'individual',
        referenceId: refWithHash.id,
        mode: 'partial',
        localize: true,
    });
    const textScore: Rule = rule(refWithHash, {
        type: 'score',
        referenceId: null,
        action: 'none',
        score: SCORE_STARTERS[0]!.definition,
    });
    const textChoice: Rule = rule(refWithHash, {
        type: 'choice',
        referenceId: null,
        action: 'none',
        choice: CHOICE_STARTERS[0]!.definition,
    });
    const imgChoicePosting: Rule = rule(refWithHash, {
        type: 'choice',
        referenceId: null,
        action: 'none',
        choice: { ...CHOICE_STARTERS[1]!.definition, contextSource: 'posting_message' },
    });
    for (const r of [localizedContent, localizedPartial, textScore, textChoice, imgChoicePosting]) {
        await f.store.put('rules', r, 0);
    }

    const compareCalls: Array<{ guild: string; actor: string; ruleId: string; targetModel: string; sampleKind: string; text?: unknown; postingContext?: string; recordCalibration?: boolean }> = [];
    t.mock.method(
        f.services,
        'compareRuleModel',
        async (guild: string, actor: string, ruleId: string, opts: any) => {
            compareCalls.push({
                guild,
                actor,
                ruleId,
                targetModel: opts.targetModel,
                sampleKind: opts.sample.kind,
                ...(opts.sample.kind === 'text' ? { text: opts.sample.text } : { postingContext: opts.sample.postingContext }),
                recordCalibration: opts.recordCalibration,
            });
            const stored = await f.store.get<Rule>('rules', guild, ruleId);
            return mockCompareResult(ruleId, stored!.type, opts.targetModel);
        },
    );

    // 1. Localized content & partial rules MUST fail closed against jev-1.13.0 with zero compareRuleModel calls
    for (const r of [localizedContent, localizedPartial]) {
        const res = await f.request(
            `/api/g/${G}/rules/${r.id}/compare-model`,
            'POST',
            { targetModel: 'jev-1.13.0', base64: ALT_PNG.toString('base64') },
            modToken,
        );
        assert.equal(res.status, 400);
        assert.equal(res.data.error, 'box_localization_unsupported_by_model');
    }
    assert.equal(compareCalls.length, 0);

    // Localized content rule targeting jev-1.14.0 (box-capable) succeeds
    const loc14 = await f.request(
        `/api/g/${G}/rules/${localizedContent.id}/compare-model`,
        'POST',
        { targetModel: 'jev-1.14.0', base64: ALT_PNG.toString('base64') },
        modToken,
    );
    assert.equal(loc14.status, 200);

    // 2. Non-manager moderator CANNOT compare text-modality score or choice rules
    for (const r of [textScore, textChoice]) {
        const denied = await f.request(
            `/api/g/${G}/rules/${r.id}/compare-model`,
            'POST',
            { targetModel: 'jev-1.14.0', text: 'sample text' },
            modToken,
        );
        assert.equal(denied.status, 403);
        assert.equal(denied.data.error, 'server_management_required');
    }

    // 3. Text-modality score & choice sample constraints and delegation
    const badImgForText = await f.request(
        `/api/g/${G}/rules/${textScore.id}/compare-model`,
        'POST',
        { targetModel: 'jev-1.14.0', base64: ALT_PNG.toString('base64') },
        adminToken,
    );
    assert.equal(badImgForText.status, 400);
    assert.equal(badImgForText.data.error, 'text_rule_requires_text_sample');

    const badCtxForText = await f.request(
        `/api/g/${G}/rules/${textChoice.id}/compare-model`,
        'POST',
        { targetModel: 'jev-1.14.0', text: 'hello', postingContext: 'nope' },
        adminToken,
    );
    assert.equal(badCtxForText.status, 400);
    assert.equal(badCtxForText.data.error, 'text_has_no_external_context');

    const cmpTextScore = await f.request(
        `/api/g/${G}/rules/${textScore.id}/compare-model`,
        'POST',
        { targetModel: 'jev-1.14.0', text: 'Compare score text', expected: true, recordCalibration: true },
        adminToken,
    );
    assert.equal(cmpTextScore.status, 200);
    assert.equal(cmpTextScore.data.executed, false);

    // Text-modality choice via authorized same-guild messageUrl (and reject cross-guild messageUrl!)
    const textMsg = { ...message(21), attachments: [], content: 'Message URL text for choice compare' };
    f.discord.messages.set(textMsg.messageId, textMsg);
    assert.equal(
        (await f.request(
            `/api/g/${G}/rules/${textChoice.id}/compare-model`,
            'POST',
            { targetModel: 'jev-1.14.0', messageUrl: `https://discord.com/channels/${G2}/${CHANNEL}/${textMsg.messageId}` },
            adminToken,
        )).status,
        403,
    );
    const cmpTextChoiceMsg = await f.request(
        `/api/g/${G}/rules/${textChoice.id}/compare-model`,
        'POST',
        { targetModel: 'jev-1.14.0', messageUrl: `https://discord.com/channels/${G}/${CHANNEL}/${textMsg.messageId}` },
        adminToken,
    );
    assert.equal(cmpTextChoiceMsg.status, 200);
    assert.equal(cmpTextChoiceMsg.data.executed, false);

    // 4. Image-modality choice rule rejects text sample, accepts base64/messageUrl with posting_message context
    const badTextForImg = await f.request(
        `/api/g/${G}/rules/${imgChoicePosting.id}/compare-model`,
        'POST',
        { targetModel: 'jev-1.14.0', text: 'wrong modality' },
        modToken,
    );
    assert.equal(badTextForImg.status, 400);
    assert.equal(badTextForImg.data.error, 'text_sample_requires_text_rule');

    const msg = { ...message(20), content: 'Posting caption for compare' };
    f.discord.messages.set(msg.messageId, msg);
    const originalFetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', (async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
        if (String(url).startsWith('https://cdn.discordapp.com/')) {
            return new Response(new Uint8Array(PNG));
        }
        return originalFetch(url, init);
    }) as typeof fetch);

    const cmpImgMsg = await f.request(
        `/api/g/${G}/rules/${imgChoicePosting.id}/compare-model`,
        'POST',
        { targetModel: 'jev-1.14.0', messageUrl: `https://discord.com/channels/${G}/${CHANNEL}/${msg.messageId}` },
        modToken,
    );
    assert.equal(cmpImgMsg.status, 200);
    assert.equal(cmpImgMsg.data.ruleType, 'choice');
    assert.equal(cmpImgMsg.data.executed, false);

    assert.deepEqual(compareCalls.map(c => ({ ruleId: c.ruleId, sampleKind: c.sampleKind, text: c.text, postingContext: c.postingContext })), [
        { ruleId: localizedContent.id, sampleKind: 'image', text: undefined, postingContext: undefined },
        { ruleId: textScore.id, sampleKind: 'text', text: 'Compare score text', postingContext: undefined },
        { ruleId: textChoice.id, sampleKind: 'text', text: 'Message URL text for choice compare', postingContext: undefined },
        { ruleId: imgChoicePosting.id, sampleKind: 'image', text: undefined, postingContext: 'Posting caption for compare' },
    ]);
});

test('PUT /settings validates and audits Wave 7a opt-in toggles, confidenceGate, and box model compatibility', async (t) => {
    const f = await setupHttp(t);
    const adminToken = await f.login('admin-code');
    await f.setModCapabilities(['dashboard.view', 'channels.configure']);
    const modToken = await f.login('moderator-code');

    // Initial opt-in defaults are all disabled / null
    const initial = await f.request(`/api/g/${G}/settings`, 'GET', undefined, adminToken);
    assert.equal(initial.status, 200);
    assert.equal(initial.data.value.scoreRulesEnabled, false);
    assert.equal(initial.data.value.choiceRulesEnabled, false);
    assert.equal(initial.data.value.boxLocalizationEnabled, false);
    assert.equal(initial.data.value.confidenceGate, null);

    // Non-manager and cross-guild (#49) rejected
    assert.equal(
        (await f.request(`/api/g/${G}/settings`, 'PUT', { value: { scoreRulesEnabled: true }, revision: initial.data.revision }, modToken)).status,
        403,
    );
    assert.equal(
        (await f.request(`/api/g/${G2}/settings`, 'PUT', { value: { scoreRulesEnabled: true }, revision: initial.data.revision }, adminToken)).status,
        403,
    );

    // Invalid confidenceGate and booleans rejected
    for (const badGate of [0, 0.04, 1.01, '0.5', true]) {
        const res = await f.request(
            `/api/g/${G}/settings`,
            'PUT',
            { value: { confidenceGate: badGate }, revision: initial.data.revision },
            adminToken,
        );
        assert.equal(res.status, 400);
        assert.equal(res.data.error, 'invalid_confidence_gate');
    }
    assert.equal(
        (await f.request(`/api/g/${G}/settings`, 'PUT', { value: { scoreRulesEnabled: 'yes' }, revision: initial.data.revision }, adminToken)).status,
        400,
    );

    // Enabling all Wave 7a settings on jev-1.16.0 succeeds and audits exact changed keys
    const enabled = await f.request(
        `/api/g/${G}/settings`,
        'PUT',
        {
            value: {
                scoreRulesEnabled: true,
                choiceRulesEnabled: true,
                boxLocalizationEnabled: true,
                confidenceGate: 0.75,
            },
            revision: initial.data.revision,
        },
        adminToken,
    );
    assert.equal(enabled.status, 200);
    assert.equal(enabled.data.value.scoreRulesEnabled, true);
    assert.equal(enabled.data.value.choiceRulesEnabled, true);
    assert.equal(enabled.data.value.boxLocalizationEnabled, true);
    assert.equal(enabled.data.value.confidenceGate, 0.75);

    const auditsAfterEnable = (await f.store.all<Audit>('audit', G)).filter(a => a.event === 'settings.updated');
    assert.equal(auditsAfterEnable.length, 1);
    assert.deepEqual(
        [...(auditsAfterEnable[0]!.detail.changed as string[])].sort(),
        ['boxLocalizationEnabled', 'choiceRulesEnabled', 'confidenceGate', 'scoreRulesEnabled'],
    );

    // Downgrading model to jev-1.13.0 while boxLocalizationEnabled stays true MUST fail closed
    const downgradeBlocked = await f.request(
        `/api/g/${G}/settings`,
        'PUT',
        { value: { model: 'jev-1.13.0' }, revision: enabled.data.revision },
        adminToken,
    );
    assert.equal(downgradeBlocked.status, 400);
    assert.equal(downgradeBlocked.data.error, 'box_localization_unsupported_by_model');

    // Downgrading to jev-1.13.0 while explicitly disabling boxLocalizationEnabled succeeds
    const downgradeOk = await f.request(
        `/api/g/${G}/settings`,
        'PUT',
        { value: { model: 'jev-1.13.0', boxLocalizationEnabled: false, confidenceGate: null }, revision: enabled.data.revision },
        adminToken,
    );
    assert.equal(downgradeOk.status, 200);
    assert.equal(downgradeOk.data.value.model, 'jev-1.13.0');
    assert.equal(downgradeOk.data.value.boxLocalizationEnabled, false);
    assert.equal(downgradeOk.data.value.confidenceGate, null);

    // Re-enabling boxLocalizationEnabled on jev-1.13.0 MUST fail closed
    const boxOn13Blocked = await f.request(
        `/api/g/${G}/settings`,
        'PUT',
        { value: { boxLocalizationEnabled: true }, revision: downgradeOk.data.revision },
        adminToken,
    );
    assert.equal(boxOn13Blocked.status, 400);
    assert.equal(boxOn13Blocked.data.error, 'box_localization_unsupported_by_model');

    // Switching to jev-1.14.0 with boxLocalizationEnabled=true succeeds
    const boxOn14Ok = await f.request(
        `/api/g/${G}/settings`,
        'PUT',
        { value: { model: 'jev-1.14.0', boxLocalizationEnabled: true }, revision: downgradeOk.data.revision },
        adminToken,
    );
    assert.equal(boxOn14Ok.status, 200);
    assert.equal(boxOn14Ok.data.value.model, 'jev-1.14.0');
    assert.equal(boxOn14Ok.data.value.boxLocalizationEnabled, true);

    // Partial update on a legacy row missing Wave 7a optional keys does not emit spurious changed keys
    const legacy = await f.store.getSettings(G);
    const stripped = { ...legacy.value };
    delete stripped.scoreRulesEnabled;
    delete stripped.choiceRulesEnabled;
    delete stripped.boxLocalizationEnabled;
    delete stripped.confidenceGate;
    await f.store.putSettings(G, stripped, legacy.revision);
    const afterStrip = await f.store.getSettings(G);
    const priorAuditIds = new Set((await f.store.all<Audit>('audit', G)).map(a => a.id));
    const bumpLimit = await f.request(
        `/api/g/${G}/settings`,
        'PUT',
        { value: { dailyCallLimit: afterStrip.value.dailyCallLimit + 5 }, revision: afterStrip.revision },
        adminToken,
    );
    assert.equal(bumpLimit.status, 200);
    const newAudits = (await f.store.all<Audit>('audit', G))
        .filter(a => a.event === 'settings.updated' && !priorAuditIds.has(a.id));
    assert.equal(newAudits.length, 1);
    assert.deepEqual(newAudits[0]!.detail.changed, ['dailyCallLimit']);
});
