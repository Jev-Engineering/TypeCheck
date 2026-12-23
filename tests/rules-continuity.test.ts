import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { Historical } from '../server/historical.js';
import { createHttp } from '../server/http.js';
import { normalize } from '../server/images.js';
import { fingerprint, resolvePolicy, storedRuleIssue } from '../server/policy.js';
import { chunkChoiceTextBatch, makeChoiceTextRequest } from '../server/primitives.js';
import { EvaluationFailure, type SkippedRule } from '../server/services.js';
import { chunkTextBatch } from '../server/text.js';
import { Worker } from '../server/worker.js';
import { CONTENT_PRESETS } from '../shared/content.js';
import {
    AppError,
    DEFAULT_SETTINGS,
    baseRecord,
    type Audit,
    type Calibration,
    type Evaluation,
    type ImageMessage,
    type Match,
    type ModerationEvent,
    type ReferenceImage,
    type RoleGrant,
    type Rule,
    type Settings,
} from '../shared/domain.js';
import { CHOICE_STARTERS, SCORE_STARTERS, type ChoiceDefinition } from '../shared/primitives.js';
import { TEXT_STARTERS } from '../shared/text-starters.js';
import type { TextDefinition } from '../shared/text.js';
import { ADMIN, BOT, G, PNG, ROLE, enable, fixture, message, rule } from './helpers.js';

const ORIGIN = 'https://typecheck.test';
const NOTE = 'Reviewed representative examples and the remaining risk.';
const SAMPLE = 'Pay a fee at https://prize.example/ to claim your guaranteed prize.';
type Fixture = Awaited<ReturnType<typeof fixture>>;

const definition = (): TextDefinition => structuredClone(TEXT_STARTERS[0]!.definition);
const code = (e: unknown) => (e instanceof EvaluationFailure && e.cause instanceof AppError ? e.cause.code : e instanceof AppError ? e.code : String(e));

function withFeatures(settings: Settings): Settings {
    return { ...settings, textModerationEnabled: true, scoreRulesEnabled: true, choiceRulesEnabled: true, enforcement: true, model: 'jev-1.14.0' };
}

function textRule(f: Fixture, overrides: Partial<Rule> = {}): Rule {
    return rule(f.ref, { type: 'text', referenceId: null, text: definition(), threshold: 0.9, action: 'warn', ...overrides });
}

/** Writes `overrides` past every parser, as an older release or a manual edit could have stored them. */
function malformed(f: Fixture, overrides: Record<string, unknown>): Rule {
    return { ...rule(f.ref, { referenceId: null, threshold: 0.9, action: 'ban', priority: 1000 }), ...overrides } as Rule;
}

/** A definition the write parser accepts but a 32K-context model cannot take in one question. */
function oversizedChoice(modality: 'text' | 'image' = 'text'): ChoiceDefinition {
    const base = CHOICE_STARTERS.find(s => s.definition.modality === 'text')!.definition;
    return {
        ...base,
        modality,
        categories: Array.from({ length: 255 }, (_, i) => ({ ...base.categories[0]!, key: `c${i}`, label: `Category ${i}`, description: 'd'.repeat(500) })),
    };
}

const custom = TEXT_STARTERS.find(s => s.id === 'text_custom')!.definition;
const score = SCORE_STARTERS.find(s => s.definition.modality === 'text')!.definition;
const choice = CHOICE_STARTERS.find(s => s.definition.modality === 'text')!.definition;
const content = CONTENT_PRESETS[0]!.definition;

const TEXT_CASES: [string, Record<string, unknown>, string][] = [
    ['starter placeholder left in a configured rule', { type: 'text', text: { ...custom, positive: 'Requests for login codes.', configured: true } }, 'text_policy_configuration_required'],
    ['enabled but never configured', { type: 'text', text: custom }, 'text_policy_configuration_required'],
    ['unknown definition version', { type: 'text', text: { ...definition(), version: 'message-text-v0' } }, 'unsupported_text_version'],
    ['missing criteria', { type: 'text', text: { ...definition(), negative: undefined } }, 'invalid_text'],
    ['null definition', { type: 'text', text: null }, 'object_required'],
    ['unknown definition key', { type: 'text', text: { ...definition(), instructions: 'legacy' } }, 'unknown_field'],
    ['missing threshold value', { type: 'text', text: definition(), threshold: null }, 'match_threshold_must_be_a_finite_number_from_0.5_to_1.0'],
    ['unknown action', { type: 'text', text: definition(), action: 'mute' }, 'invalid_action'],
    ['confidence gate of the wrong type', { type: 'text', text: definition(), confidenceGate: 'high' }, 'invalid_confidence_gate'],
    ['enabled is a string', { type: 'text', text: definition(), enabled: 'false' }, 'invalid_boolean'],
    ['automatic is a string', { type: 'text', text: definition(), automatic: 'false' }, 'invalid_boolean'],
    ['delete switch is a string', { type: 'text', text: definition(), deleteMessage: 'false' }, 'invalid_boolean'],
    ['second check is a string', { type: 'text', text: definition(), secondVerification: 'false' }, 'invalid_boolean'],
    ['switch missing', { type: 'text', text: definition(), automatic: undefined }, 'invalid_boolean'],
    ['priority is a string', { type: 'text', text: definition(), priority: '1000' }, 'invalid_number'],
    ['priority out of range', { type: 'text', text: definition(), priority: 1e6 }, 'invalid_number'],
    ['timeout missing', { type: 'text', text: definition(), timeoutSeconds: null }, 'invalid_number'],
    ['reason missing', { type: 'text', text: definition(), reason: null }, 'invalid_text'],
    ['text rule in partial mode', { type: 'text', text: definition(), mode: 'partial' }, 'text_has_no_similarity_mode'],
    ['unknown mode', { type: 'text', text: definition(), mode: 'fuzzy' }, 'invalid_matching_mode'],
    ['score rule in partial mode', { type: 'score', score, mode: 'partial' }, 'score_has_no_similarity_mode'],
    ['choice rule in partial mode', { type: 'choice', choice, mode: 'partial' }, 'choice_has_no_similarity_mode'],
    ['review rule that deletes', { type: 'text', text: definition(), action: 'review', deleteMessage: true }, 'nonpunitive_rule_cannot_delete'],
    ['second definition of another type', { type: 'text', text: definition(), choice }, 'choice_definition_requires_choice_rule'],
    ['score levels missing', { type: 'score', score: { ...score, levels: null } }, 'invalid_score_levels'],
    ['score levels out of order', { type: 'score', score: { ...score, levels: [...score.levels].reverse() } }, 'non_contiguous_score_levels'],
    ['choice category is null', { type: 'choice', choice: { ...choice, categories: [null, ...choice.categories] } }, 'object_required'],
    ['choice over the model context budget', { type: 'choice', choice: oversizedChoice() }, 'text_question_over_limit'],
];
const IMAGE_CASES: [string, Record<string, unknown>, string][] = [
    ['content signals missing', { type: 'content', content: { ...content, supporting: null } }, 'content_supporting_limit'],
    ['content definition missing', { type: 'content', content: undefined }, 'object_required'],
    ['score modality missing', { type: 'score', score: { ...score, modality: undefined } }, 'invalid_score_modality'],
    ['score definition null', { type: 'score', score: null }, 'object_required'],
    ['exemplar entry is null', { type: 'content', content, exemplars: [null] }, 'object_required'],
    ['exemplar without an image', { type: 'any_match', exemplars: [{ label: 'positive' }] }, 'invalid_exemplar_image'],
    ['content rule in partial mode', { type: 'content', content, mode: 'partial' }, 'content_has_no_similarity_mode'],
    ['content switch is a string', { type: 'content', content, automatic: 'false' }, 'invalid_boolean'],
    ['individual rule without a reference', { type: 'individual' }, 'individual_reference_required'],
    ['group rule without a group', { type: 'group' }, 'group_reference_required'],
    ['unknown rule type', { type: 'sticker' }, 'invalid_rule_type'],
];

/** Evidence with per-run identifiers removed, so two runs can be compared exactly. */
function comparable(matches: Match[]): unknown {
    return JSON.parse(JSON.stringify(matches, (key, value) => (key === 'correlationId' ? undefined : value)));
}

async function usableFixture(t: TestContext) {
    const f = await fixture(t);
    const s = await f.store.getSettings(G);
    await f.store.putSettings(G, withFeatures(s.value), s.revision);
    return f;
}

async function skippedAudits(f: Fixture): Promise<Audit[]> {
    return (await f.store.all<Audit>('audit', G)).filter(a => a.event === 'rule.skipped_invalid');
}

test('#129: an unusable saved text rule leaves a valid text rule with the same result, request and decision', async t => {
    for (const [name, overrides, expected] of TEXT_CASES) {
        await t.test(name, async t => {
            const f = await usableFixture(t), valid = textRule(f), s = await enable(f, valid);
            const alone = await f.services.evaluateText(G, SAMPLE, [valid], [], s);
            const request = f.control.requests.at(-1)!.decoded.request;
            assert.equal(f.control.calls, 1);

            const bad = malformed(f, overrides);
            assert.equal(storedRuleIssue(bad, s), expected);
            for (const rules of [[bad, valid], [valid, bad]]) {
                f.control.calls = 0;
                const both = await f.services.evaluateText(G, SAMPLE, rules, [], s);
                assert.equal(f.control.calls, 1);
                assert.deepEqual(f.control.requests.at(-1)!.decoded.request, request, 'the paid request must not mention the skipped rule');
                assert.deepEqual(comparable(both.matches), comparable(alone.matches));
                assert.deepEqual(both.skippedRules, [{ ruleId: bad.id, ruleRevision: 1, code: expected }]);
                const decision = resolvePolicy(rules, both.matches, s, []);
                assert.equal(decision?.rule.id, valid.id);
                assert.equal(decision?.execute, true);
                assert.equal(decision?.action, 'warn');
            }
            assert.equal('skippedRules' in alone, false);

            f.control.calls = 0;
            const only = await f.services.evaluateText(G, SAMPLE, [bad], [], s);
            assert.equal(f.control.calls, 0, 'no paid call for an unusable rule');
            assert.deepEqual(only.matches, []);
            assert.equal(only.skippedRules?.[0]?.code, expected, 'skipping is reported, never an ordinary negative');
            assert.equal(resolvePolicy([bad], only.matches, s, []), null);
        });
    }
});

test('#129: unusable saved rules leave single-image and whole-message evaluation of valid rules unchanged', async t => {
    for (const [name, overrides, expected] of [...IMAGE_CASES, ...TEXT_CASES]) {
        await t.test(name, async t => {
            const f = await usableFixture(t), s = withFeatures((await f.store.getSettings(G)).value);
            const image = rule(f.ref, { action: 'warn', threshold: 0.9 });
            const visual = rule(f.ref, { type: 'content', referenceId: null, content: { ...content, contextSource: 'image_only' }, threshold: 0.9, action: 'warn' });
            const text = textRule(f), bad = malformed(f, overrides), valid = [image, visual, text];
            const isText = TEXT_CASES.some(([n]) => n === name);
            const skipped: SkippedRule[] = [{ ruleId: bad.id, ruleRevision: 1, code: expected }];

            const alone = await f.services.evaluate(G, 'a', f.image, valid, [f.ref], s);
            const calls = f.control.calls;
            const both = await f.services.evaluate(G, 'a', f.image, [bad, ...valid], [f.ref], s);
            assert.equal(f.control.calls, calls * 2);
            assert.deepEqual(comparable(both.matches), comparable(alone.matches));
            assert.deepEqual(both.skippedRules, isText ? undefined : skipped, 'a text rule is reported by the text path, not once per image');

            const attachments = [{ attachmentId: 'a', image: f.image }, { attachmentId: 'b', image: { ...f.image, sha256: 'b'.repeat(64) } }];
            const context = { postingContext: SAMPLE };
            f.control.calls = 0;
            const wholeAlone = await f.services.evaluateMultimodal(G, attachments, valid, [f.ref], s, 'moderation', context);
            const wholeCalls = f.control.calls;
            const whole = await f.services.evaluateMultimodal(G, attachments, [bad, ...valid], [f.ref], s, 'moderation', context);
            assert.equal(f.control.calls, wholeCalls * 2);
            assert.deepEqual(comparable(whole.matches), comparable(wholeAlone.matches));
            assert.deepEqual(whole.skippedRules, skipped);
            assert.equal(whole.matches.filter(m => m.ruleId === text.id).length, 1);
            assert.deepEqual(
                { ...resolvePolicy([bad, ...valid], whole.matches, s, [f.ref]), match: null },
                { ...resolvePolicy(valid, wholeAlone.matches, s, [f.ref]), match: null },
            );

            f.control.calls = 0;
            const only = await f.services.evaluateMultimodal(G, attachments, [bad], [f.ref], s, 'moderation', context);
            assert.equal(f.control.calls, 0);
            assert.deepEqual([only.matches, only.skippedRules], [[], skipped]);
        });
    }
});

test('#129: unusable rules do not use up the active-rule limits of valid ones', async t => {
    const f = await usableFixture(t), s = withFeatures((await f.store.getSettings(G)).value);
    const badText = Array.from({ length: 8 }, () => malformed(f, { type: 'text', text: null }));
    const badContent = Array.from({ length: 8 }, () => malformed(f, { type: 'content', content: null }));
    const text = textRule(f), visual = rule(f.ref, { type: 'content', referenceId: null, content });
    assert.equal((await f.services.evaluateText(G, SAMPLE, [...badText, text], [], s)).matches.length, 1);
    assert.equal((await f.services.evaluate(G, 'a', f.image, [...badContent, visual], [], s)).matches.length, 1);
    // The limit itself still applies to usable rules.
    const nine = Array.from({ length: 9 }, () => textRule(f));
    await assert.rejects(f.services.evaluateText(G, SAMPLE, nine, [], s), /text_active_rule_limit/);
});

test('#129: a disabled feature does not report rules it would never have run', async t => {
    const f = await usableFixture(t), s = { ...(await f.store.getSettings(G)).value, scoreRulesEnabled: false };
    const bad = malformed(f, { type: 'score', score: { ...score, levels: null } });
    assert.equal((await f.services.evaluateText(G, SAMPLE, [bad], [], s)).skippedRules, undefined);
    assert.equal((await f.services.evaluate(G, 'a', f.image, [bad], [], s)).skippedRules, undefined);
    assert.equal((await f.services.evaluateText(G, SAMPLE, [{ ...bad, enabled: false }], [], s)).skippedRules, undefined);
    assert.equal((await skippedAudits(f)).length, 0);
});

test('#129: a saved threshold below the write minimum keeps working at the action floor', async t => {
    const f = await usableFixture(t), low = textRule(f, { threshold: 0.3 }), s = await enable(f, low);
    const { matches, skippedRules } = await f.services.evaluateText(G, SAMPLE, [low], [], s);
    assert.equal(skippedRules, undefined);
    assert.equal(matches[0]!.text!.decision.effectiveThreshold, s.thresholds.warn);
    assert.equal(resolvePolicy([low], matches, s, [])?.execute, true);
    for (const threshold of [Number.NaN, -1, 1.5, '0.9'] as number[])
        assert.equal(storedRuleIssue({ ...low, threshold }, s), 'match_threshold_must_be_a_finite_number_from_0.5_to_1.0');
});

test('#129: records the write path accepts, and older optional nulls, stay usable', async t => {
    const f = await usableFixture(t), s = withFeatures((await f.store.getSettings(G)).value);
    const accepted: [string, Partial<Rule>][] = [
        ['text', { type: 'text', referenceId: null, text: definition() }],
        ['score', { type: 'score', referenceId: null, score }],
        ['choice', { type: 'choice', referenceId: null, choice }],
        ['content', { type: 'content', referenceId: null, content, localize: true }],
        ['individual, partial', { mode: 'partial' }],
        ['group', { type: 'group', referenceId: null, groupId: randomUUID() }],
        ['any match', { type: 'any_match', referenceId: null, exemplars: [{ imageId: f.ref.id, label: 'positive' }] }],
        ['any image', { type: 'any_image', referenceId: null }],
        ['severe without the second check a save would add', { action: 'ban', secondVerification: false }],
        ['optional nulls', { localize: null, confidenceGate: null, exemplars: null, content: null, text: null } as unknown as Partial<Rule>],
        ['threshold below the write minimum', { threshold: 0.2 }],
        ['pack origin', { packOrigin: { pack: 'sample', component: 'rule', digest: 'd', baseline: 'b' } }],
        ['field from another release', { note: 'kept' } as Partial<Rule>],
    ];
    for (const [name, overrides] of accepted) assert.equal(storedRuleIssue(rule(f.ref, overrides), s), null, name);
    assert.equal(storedRuleIssue(rule(f.ref, { type: 'any_image', referenceId: null, mode: 'partial' }), s), 'any_image_mode_not_similarity');
});

test('#129: a match cached for a rule without its reference or group is never enforced', async t => {
    const f = await usableFixture(t), r = rule(f.ref, { type: 'group', referenceId: null, groupId: null, action: 'warn', threshold: 0.9 });
    const s = await enable(f, r);
    const match: Match = { ruleId: r.id, referenceId: f.ref.id, referenceRevision: f.ref.revision, provenance: 'jev', probability: 0.99, verified: true, model: s.model, attachmentId: 'a', policyFingerprint: fingerprint(r, [f.ref], s) };
    const decision = resolvePolicy([r], [match], s, [f.ref])!;
    assert.deepEqual([decision.execute, decision.reason], [false, 'group_reference_required']);
});

test('#129: a provider failure still fails the evaluation when an unusable rule is present', async t => {
    const f = await usableFixture(t), s = withFeatures((await f.store.getSettings(G)).value);
    f.control.invalidText = true;
    await assert.rejects(
        f.services.evaluateText(G, SAMPLE, [malformed(f, { type: 'text', text: null }), textRule(f)], [], s),
        e => code(e) === 'jev_model_mismatch',
    );
});

test('#129: the worker enforces valid rules on a captioned image beside unusable ones, without an error or review', async t => {
    for (const multimodal of [false, true]) {
        await t.test(multimodal ? 'whole message' : 'text then image', async t => {
            const f = await usableFixture(t);
            const s = await f.store.getSettings(G);
            await f.store.putSettings(G, { ...s.value, multimodalStateEnabled: multimodal }, s.revision);
            await enable(f, textRule(f));
            const bad = [
                malformed(f, { type: 'text', text: { ...custom, positive: 'Requests for login codes.', configured: true } }),
                malformed(f, { type: 'content', content: null }),
                malformed(f, { type: 'choice', choice: oversizedChoice() }),
            ];
            for (const r of bad) await f.store.put('rules', r, 0);
            const worker = new Worker(f.services, async () => normalize(PNG));
            for (const n of [1, 2]) {
                const m: ImageMessage = { ...message(n), content: SAMPLE };
                f.discord.messages.set(m.messageId, m);
                await worker.ingest(m);
                const job = (await f.store.claim())!;
                await worker.process(job.message);
                await f.store.finish(job.id, null);
            }
            assert.deepEqual(f.discord.performed.map(p => p.action), ['warn', 'warn']);
            const evaluations = await f.store.all<Evaluation>('evaluations', G);
            assert.ok(evaluations.length > 0 && evaluations.every(e => e.outcome !== 'error' && e.error === null));
            const badIds = new Set(bad.map(r => r.id));
            assert.ok(evaluations.every(e => e.matches.every(m => !badIds.has(m.ruleId))));
            const events = await f.store.all<ModerationEvent>('events', G);
            assert.ok(events.every(e => e.reviewStatus !== 'open' && !badIds.has(e.ruleId ?? '')));
            // Visible once per saved revision, not once per message.
            const audits = await skippedAudits(f);
            assert.deepEqual(new Set(audits.map(a => a.target)), badIds);
            assert.equal(audits.length, bad.length);
            assert.ok(audits.every(a => typeof a.detail.code === 'string' && a.detail.ruleRevision === 1));
        });
    }
});

test('#129: a historical scan gives the same counters and review with and without unusable rules', async t => {
    const run = async (withBad: boolean) => {
        const f = await usableFixture(t);
        f.discord.members.set(BOT, { guildId: G, userId: BOT, owner: false, administrator: false, roles: [] });
        const r = rule(f.ref, { action: 'review' });
        await f.store.put('rules', r, 0);
        if (withBad) {
            for (const [, overrides] of [...TEXT_CASES, ...IMAGE_CASES]) await f.store.put('rules', malformed(f, overrides), 0);
        }
        const m = message();
        f.discord.messages.set(m.messageId, m);
        Object.assign(f.discord, {
            history: async (_guild: string, _channel: string, before: string) => (BigInt(m.messageId) < BigInt(before) ? [m] : []),
        });
        const history = new Historical(f.services, async () => f.image);
        const scan = await history.start(G, ADMIN, { channels: 'all', exclusions: [], budgets: { messages: 100, images: 100, requests: 100 } });
        for (let i = 0; i < 50; i++) {
            for (const row of f.store.durable.rows.values()) {
                if (row.kind === 'scan') row.due = row.data.nextAttempt = 0;
            }
            if (!await history.step()) break;
        }
        const { status, counters } = await history.get(G, scan.id);
        const events = await f.store.all<ModerationEvent>('events', G);
        assert.ok(events.every(e => e.ruleId === r.id));
        return { status, counters, events: events.length, calls: f.control.calls };
    };
    const alone = await run(false);
    assert.equal(alone.counters.images, 1);
    assert.equal(alone.counters.failed, 0);
    assert.ok(alone.calls > 0 && alone.events === 1);
    assert.deepEqual(await run(true), alone);
});

test('#129: a rule that becomes unusable after evaluation cannot be enforced, even with a matching approval', async t => {
    const f = await usableFixture(t), r = textRule(f), s = await enable(f, r);
    const { matches } = await f.services.evaluateText(G, SAMPLE, [r], [], s);
    assert.equal(resolvePolicy([r], matches, s, [])?.execute, true);
    const broken = { ...r, text: { ...r.text!, version: 'message-text-v0' } } as unknown as Rule;
    const fp = fingerprint(broken, [], s);
    broken.approval = { ...r.approval!, fingerprint: fp };
    assert.equal(resolvePolicy([broken], matches.map(m => ({ ...m, policyFingerprint: fp })), s, []), null);
});

test('#129: fingerprints of well-formed rules are byte-for-byte what they were, and malformed rules still hash', async t => {
    const fixed = (overrides: Partial<Rule>): Rule => ({
        id: '00000000-0000-4000-8000-000000000001', guildId: G, revision: 3, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
        name: 'Golden', type: 'text', referenceId: null, groupId: null, mode: 'exact', threshold: 0.9, action: 'warn', timeoutSeconds: 600, deleteMessage: false,
        priority: 0, enabled: true, automatic: true, secondVerification: false, reason: 'Golden', approval: null, ...overrides,
    });
    const s: Settings = { ...DEFAULT_SETTINGS, model: 'jev-1.14.0', textModerationEnabled: true, scoreRulesEnabled: true };
    // Recorded with the release before this change (eafde05).
    assert.equal(fingerprint(fixed({ text: definition() }), [], s), '9a68ea24f40bb4adecbbf615460877ce496cec3c734a6021edc24626a8e890fa');
    assert.equal(fingerprint(fixed({ type: 'score', score: SCORE_STARTERS[0]!.definition, confidenceGate: 0.8 }), [], s), 'e4637a350dbd941e09f3915407d357296619305d3583abc43e551e27908880d6');
    const f = await fixture(t), hashes = [...TEXT_CASES, ...IMAGE_CASES].map(([, o]) => fingerprint(fixed(o as Partial<Rule>), [f.ref], s));
    assert.ok(hashes.every(h => /^[a-f0-9]{64}$/.test(h)));
    assert.equal(new Set(hashes).size, hashes.length, 'repairing a malformed rule must change the worker cache key');
});

test('#129: the context budget follows the pinned model, so a model change restores or removes a rule', async t => {
    const f = await usableFixture(t), s = withFeatures((await f.store.getSettings(G)).value);
    const large = malformed(f, { type: 'choice', choice: oversizedChoice() });
    assert.equal(storedRuleIssue(large, s), 'text_question_over_limit');
    assert.equal(storedRuleIssue(large, { ...s, model: 'jev-1.16.0' }), null);
});

/** Legal for the write parser; whether it fits depends on the message sent with it. */
function wideDefinition(size: number): TextDefinition {
    const wide = (n: number) => '界'.repeat(n);
    return { ...definition(), question: wide(Math.min(size, 1000)), positive: wide(size), negative: wide(size), exceptions: wide(Math.min(size, 1000)), contextRequirements: wide(Math.min(size, 1000)), configured: true };
}

test('#129: a usable rule that cannot fit one message abstains to review without hiding or changing other rules', async t => {
    const f = await usableFixture(t), valid = textRule(f), s = await enable(f, valid);
    const longMessage = '界'.repeat(4000);
    let size = 2000;
    const wide = () => textRule(f, { text: wideDefinition(size), priority: 500, action: 'ban' });
    while (storedRuleIssue(wide(), s) !== null) size -= 50;
    const tight = wide();
    f.control.calls = 0;

    const only = await f.services.evaluateText(G, longMessage, [tight], [], s);
    assert.equal(f.control.calls, 0, 'the budget is checked before any paid call');
    assert.equal(only.matches[0]!.text!.status, 'insufficient_evidence');
    assert.deepEqual(only.matches[0]!.text!.blockedReasons, ['text_request_over_limit']);
    assert.equal(only.skippedRules, undefined, 'the rule itself is usable');
    const abstained = resolvePolicy([tight], only.matches, s, [])!;
    assert.deepEqual([abstained.action, abstained.execute, abstained.reason], ['review', false, 'text_request_over_limit']);

    const both = await f.services.evaluateText(G, longMessage, [tight, valid], [], s);
    assert.equal(f.control.calls, 1);
    assert.equal(both.matches.length, 2);
    const decision = resolvePolicy([tight, valid], both.matches, s, [])!;
    assert.deepEqual([decision.rule.id, decision.action, decision.execute], [valid.id, 'warn', true]);

    const whole = await f.services.evaluateMultimodal(G, [{ attachmentId: 'a', image: f.image }], [tight, valid], [], { ...s, longContextEnabled: true }, 'moderation', { postingContext: longMessage });
    assert.deepEqual(whole.matches.find(m => m.ruleId === tight.id)?.text?.blockedReasons, ['text_request_over_limit']);
    assert.equal(whole.matches.find(m => m.ruleId === valid.id)?.text?.status, 'detected');

    // Neither the message nor the rule changed for a short message: it runs normally.
    assert.equal((await f.services.evaluateText(G, SAMPLE, [tight], [], s)).matches[0]!.text!.status, 'detected');
});

test('#129: a rule whose verification pass would not fit abstains before the first paid call', async t => {
    const f = await usableFixture(t), s = withFeatures((await f.store.getSettings(G)).value);
    const fits = (submitted: string, verification: boolean) => {
        try {
            chunkTextBatch(submitted, s.model, [{ id: 'budget', definition: tight.text! }], verification);
            return true;
        } catch {
            return false;
        }
    };
    let size = 2000, length = 4000;
    let tight = textRule(f, { text: wideDefinition(size), secondVerification: true });
    while (storedRuleIssue(tight, s) !== null) tight = { ...tight, text: wideDefinition(size -= 50) };
    while (!fits('界'.repeat(length), false)) length--;
    const submitted = '界'.repeat(length);
    assert.equal(fits(submitted, true), false, 'the verification prompt is the longer one');
    const { matches } = await f.services.evaluateText(G, submitted, [tight], [], s);
    assert.equal(f.control.calls, 0);
    assert.deepEqual(matches[0]!.text!.blockedReasons, ['text_request_over_limit']);
});

test('#129: a rule over the single-request cap but within the batch cap gives the same answer alone or in a batch', async t => {
    const f = await usableFixture(t), s = withFeatures((await f.store.getSettings(G)).value);
    const wide = textRule(f, { text: wideDefinition(700) });
    assert.equal(storedRuleIssue(wide, s), null);
    const alone = await f.services.evaluateText(G, SAMPLE, [wide], [], s);
    assert.ok(f.control.requests.at(-1)!.decoded.rawBytes.byteLength > 48000);
    assert.equal(alone.matches[0]!.text!.status, 'detected');
    assert.equal(alone.inputTokens, 100);
    const batch = await f.services.evaluateText(G, SAMPLE, [wide, textRule(f)], [], s);
    assert.deepEqual(comparable([batch.matches[0]!]), comparable(alone.matches));
});

/** 255 categories of `size` three-byte characters, plus `extra` single bytes spread over them. Jev 1.16 takes 262,144 bytes per batch but 393,216 in one request. */
function multibyteChoice(size: number, extra = 0): ChoiceDefinition {
    const base = oversizedChoice();
    return { ...base, categories: base.categories.map((c, i) => ({ ...c, description: '界'.repeat(size) + 'd'.repeat(Math.floor((extra + i) / base.categories.length)) })) };
}

const LTS = 'jev-1.16.0';
const single = (submitted: string, d: ChoiceDefinition, verification: boolean) => makeChoiceTextRequest(submitted, LTS, d, verification);
const batched = (submitted: string, d: ChoiceDefinition, verification: boolean) => chunkChoiceTextBatch(submitted, LTS, [{ id: 'one', definition: d }], verification);

async function ltsFixture(t: TestContext) {
    const f = await usableFixture(t), current = await f.store.getSettings(G);
    await f.store.putSettings(G, { ...current.value, model: LTS }, current.revision);
    const neighbours = [
        textRule(f),
        rule(f.ref, { type: 'score', referenceId: null, score, threshold: 0.9 }),
        rule(f.ref, { type: 'choice', referenceId: null, choice, threshold: 0.9 }),
    ];
    return { ...f, neighbours, settings: (await f.store.getSettings(G)).value };
}

test('#129: a multibyte choice that fits one Jev 1.16 request but not a batch is isolated before any call', async t => {
    const f = await ltsFixture(t), { settings: s, neighbours } = f, definition = multibyteChoice(360);
    for (const verification of [false, true]) {
        assert.ok(Buffer.byteLength(single('x', definition, verification).body) > 262144);
        assert.throws(() => batched('x', definition, verification), /text_request_over_limit/);
    }
    const bad = malformed(f, { type: 'choice', choice: definition });
    assert.equal(storedRuleIssue(bad, s), 'text_request_over_limit');
    assert.equal(storedRuleIssue(bad, { ...s, longContextEnabled: true }), null, 'long context raises the batch cap');
    const skipped = [{ ruleId: bad.id, ruleRevision: 1, code: 'text_request_over_limit' }];
    const paths: ((rules: Rule[]) => Promise<{ matches: Match[]; skippedRules?: SkippedRule[] }>)[] = [
        rules => f.services.evaluateText(G, SAMPLE, rules, [], s),
        rules => f.services.evaluateMultimodal(G, [{ attachmentId: 'a', image: f.image }], rules, [], s, 'moderation', { postingContext: SAMPLE }),
    ];
    for (const run of paths) {
        f.control.calls = 0;
        const alone = await run(neighbours), calls = f.control.calls;
        assert.ok(calls > 0 && alone.matches.length === neighbours.length);
        const both = await run([bad, ...neighbours]);
        assert.equal(f.control.calls, calls * 2);
        assert.deepEqual(comparable(both.matches), comparable(alone.matches));
        assert.deepEqual(both.skippedRules, skipped);
        assert.deepEqual((await run([bad])).matches, []);
        assert.equal(f.control.calls, calls * 2, 'nothing is sent for the oversized rule');
    }
    await f.store.put('rules', bad, 0);
    f.control.calls = 0;
    await assert.rejects(f.services.testTextRule(G, ADMIN, bad.id, SAMPLE, true), e => code(e) === 'text_request_over_limit');
    await assert.rejects(f.services.approveRule(G, ADMIN, bad.id, NOTE), e => code(e) === 'text_request_over_limit');
    assert.equal(f.control.calls, 0);
});

test('#129: at the batch limit, a longer message or only the verification pass makes the choice abstain by itself', async t => {
    const f = await ltsFixture(t), { settings: s, neighbours } = f;
    const fits = (submitted: string, d: ChoiceDefinition, verification: boolean) => {
        try {
            batched(submitted, d, verification);
            return true;
        } catch {
            return false;
        }
    };
    // The largest definition whose first pass still fits the sample; its verification pass is longer.
    let size = 360, extra = 0;
    while (!fits(SAMPLE, multibyteChoice(size), false)) size--;
    while (fits(SAMPLE, multibyteChoice(size, extra + 1), false)) extra++;
    const passOnly = multibyteChoice(size, extra);
    assert.equal(fits(SAMPLE, passOnly, true), false);
    // One that is usable for ordinary messages but not next to a 4,000-character one.
    const roomy = multibyteChoice(size - 5), long = '界'.repeat(4000);
    assert.deepEqual([fits(SAMPLE, roomy, true), fits(long, roomy, false)], [true, false]);
    assert.doesNotThrow(() => single(long, roomy, true));

    for (const [definition, submitted] of [[passOnly, SAMPLE], [roomy, long]] as const) {
        const tight = rule(f.ref, { type: 'choice', referenceId: null, choice: definition, threshold: 0.9, priority: 500 });
        f.control.calls = 0;
        const alone = await f.services.evaluateText(G, submitted, neighbours, [], s), calls = f.control.calls;
        const both = await f.services.evaluateText(G, submitted, [tight, ...neighbours], [], s);
        assert.equal(f.control.calls, calls * 2);
        const own = both.matches.filter(m => m.ruleId === tight.id);
        assert.deepEqual(comparable(both.matches.filter(m => m.ruleId !== tight.id)), comparable(alone.matches));
        if (storedRuleIssue(tight, s) === null) assert.deepEqual(own[0]!.choice!.blockedReasons, ['text_request_over_limit']);
        else assert.deepEqual([own.length, both.skippedRules?.[0]?.ruleId], [0, tight.id]);
        f.control.calls = 0;
        await f.services.evaluateText(G, submitted, [tight], [], s);
        assert.equal(f.control.calls, 0);
    }
    // The same rule still runs for a message it fits.
    const usable = rule(f.ref, { type: 'choice', referenceId: null, choice: roomy, threshold: 0.9 });
    const ran = await f.services.evaluateText(G, SAMPLE, [usable], [], s);
    assert.ok(f.control.calls > 0);
    assert.notDeepEqual(ran.matches[0]!.choice!.blockedReasons, ['text_request_over_limit']);
});

test('#129: testing, comparing and approving an unusable rule are refused before any call or record', async t => {
    for (const [name, overrides, expected] of [...TEXT_CASES, ...IMAGE_CASES]) {
        await t.test(name, async t => {
            const f = await usableFixture(t), bad = malformed(f, overrides), s = (await f.store.getSettings(G)).value;
            bad.approval = { fingerprint: fingerprint(bad, [f.ref], s), actor: ADMIN, at: bad.createdAt, note: NOTE };
            await f.store.put('rules', bad, 0);
            const isText = TEXT_CASES.some(([n]) => n === name);
            const attempts = isText
                ? [
                    () => f.services.testTextRule(G, ADMIN, bad.id, SAMPLE, true),
                    () => f.services.compareRuleModel(G, ADMIN, bad.id, { targetModel: 'jev-1.13.0', sample: { kind: 'text', text: SAMPLE }, expected: true, recordCalibration: true }),
                ]
                : [
                    () => f.services.testRule(G, ADMIN, bad.id, f.image, true),
                    () => f.services.testMultimodalRule(G, ADMIN, bad.id, [{ attachmentId: 'a', image: f.image }], true),
                    () => f.services.compareRuleModel(G, ADMIN, bad.id, { targetModel: 'jev-1.13.0', sample: { kind: 'image', image: f.image }, expected: true, recordCalibration: true }),
                ];
            for (const attempt of [...attempts, () => f.services.approveRule(G, ADMIN, bad.id, NOTE)])
                await assert.rejects(attempt(), e => e instanceof AppError && !(e instanceof EvaluationFailure) && e.code === expected);
            assert.equal(f.control.calls, 0);
            assert.equal((await f.store.all('calibrations', G)).length, 0);
            assert.equal((await f.store.all('evaluations', G)).length, 0);
        });
    }
});

// ---------------------------------------------------------------------------
// HTTP API
// ---------------------------------------------------------------------------

async function http(t: TestContext) {
    const f = await usableFixture(t);
    const config = { port: 3000, production: false, publicOrigin: ORIGIN, clientId: G, clientSecret: 'fake-secret', botToken: 'fake-token', databaseUrl: 'not-used', masterKey: 'not-used', objectDir: 'not-used', model: 'jev-1.14.0', apiOnly: true };
    const server = createHttp(f.services, config);
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    t.after(() => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const raw = async (path: string, method: string, body: unknown, token?: string) => {
        const response = await fetch(base + path, {
            method,
            headers: { Origin: ORIGIN, ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        return { status: response.status, data: await response.json() as any };
    };
    const login = async (loginCode: string) => {
        const start = await raw('/api/auth/start', 'POST', {});
        const session = await raw('/api/auth/exchange', 'POST', { code: loginCode, nonce: start.data.nonce, guildId: G });
        assert.equal(session.status, 200);
        const token = session.data.sessionToken as string;
        return (path: string, method = 'GET', body?: unknown) => raw(`/api/g/${G}/${path}`, method, body, token);
    };
    const grant = async (capabilities: RoleGrant['capabilities']) =>
        f.store.put('grants', { ...baseRecord(G, randomUUID()), roleId: ROLE, capabilities } as RoleGrant, 0);
    return { ...f, login, grant };
}

function writable(r: Rule) {
    const { id, guildId, revision, createdAt, updatedAt, approval, packOrigin, ...input } = r;
    return input;
}

function trial(r: Rule, fp: string, expected: boolean, overrides: Partial<Calibration> = {}): Calibration {
    return {
        ...baseRecord(G, randomUUID()), ruleId: r.id, fingerprint: fp, model: 'jev-1.14.0', expected, predicted: expected, probability: expected ? 0.95 : 0.05,
        provenance: 'jev', sampleSha256: randomUUID().replaceAll('-', '').repeat(2), actor: ADMIN, ...overrides,
    };
}

test('#129: the rule list stays readable, marks each unusable rule and never shows its approval as current', async t => {
    const f = await http(t), admin = await f.login('admin-code'), s = (await f.store.getSettings(G)).value;
    const valid = textRule(f);
    await enable(f, valid);
    const enabled = (await f.store.getSettings(G)).value;
    const expected = new Map<string, string | null>([[valid.id, null]]);
    for (const [, overrides, issue] of [...TEXT_CASES, ...IMAGE_CASES]) {
        const bad = malformed(f, overrides);
        bad.approval = { fingerprint: fingerprint(bad, [f.ref], enabled), actor: ADMIN, at: bad.createdAt, note: NOTE };
        await f.store.put('rules', bad, 0);
        expected.set(bad.id, issue);
    }
    assert.equal(s.model, enabled.model);
    const list = await admin('rules');
    assert.equal(list.status, 200);
    assert.deepEqual(new Map(list.data.map((r: any) => [r.id, r.configurationIssue])), expected);
    assert.deepEqual(list.data.filter((r: any) => r.approvalCurrent).map((r: any) => r.id), [valid.id]);
});

test('#129: writes stay strict, and an unusable saved rule neither blocks saving others nor its own repair or removal', async t => {
    const f = await http(t), admin = await f.login('admin-code');
    const badContent = malformed(f, { type: 'content', content: { ...content, supporting: null } });
    const badScore = malformed(f, { type: 'score', score: { ...score, levels: { 0: null } } });
    await f.store.put('rules', badContent, 0);
    await f.store.put('rules', badScore, 0);

    const visual = writable(rule(f.ref, { type: 'content', referenceId: null, content, automatic: false, secondVerification: true, action: 'review' }));
    assert.equal((await admin('rules', 'POST', { rule: visual })).status, 201);

    // Every malformed shape is still rejected on the way in.
    const before = (await f.store.all('rules', G)).length;
    for (const [name, overrides] of [...TEXT_CASES, ...IMAGE_CASES]) {
        const rejected = await admin('rules', 'POST', { rule: writable(malformed(f, { automatic: false, ...overrides })) });
        assert.ok(rejected.status === 400 || rejected.status === 413, `${name}: ${rejected.status}`);
    }
    assert.equal((await f.store.all('rules', G)).length, before);

    const repaired = await admin(`rules/${badScore.id}`, 'PUT', { rule: writable({ ...badScore, score, automatic: false }), revision: 1 });
    assert.equal(repaired.status, 200);
    assert.equal(repaired.data.approval, null);
    assert.equal((await admin(`rules/${badContent.id}`, 'DELETE', { revision: 1 })).status, 200);
    assert.ok((await admin('rules')).data.every((r: any) => r.configurationIssue === null || !r.enabled));
});

test('#129: replacing a malformed rule whose saved actions are unknown needs the action-change capability', async t => {
    const f = await http(t);
    await f.grant(['rules.view', 'rules.edit', 'kick.enable', 'ban.enable']);
    const moderator = await f.login('moderator-code');
    const visual = SCORE_STARTERS.find(s => s.definition.modality === 'image')!.definition;
    const quiet = { ...visual, levels: visual.levels.map(l => ({ ...l, action: 'none' as const, deleteMessage: false })) };
    const bad = malformed(f, { type: 'score', score: { ...visual, levels: null }, action: 'none', automatic: false, secondVerification: true });
    await f.store.put('rules', bad, 0);
    const result = await moderator(`rules/${bad.id}`, 'PUT', { rule: writable({ ...bad, score: quiet }), revision: 1 });
    assert.deepEqual([result.status, result.data.error], [403, 'forbidden']);
});

test('#146: calibration history carries the server verdict for each sample and matches what approval counts', async t => {
    const f = await http(t), admin = await f.login('admin-code'), s = (await f.store.getSettings(G)).value;
    const r = rule(f.ref, { action: 'warn', threshold: 0.9 });
    await f.store.put('rules', r, 0);
    const fp = fingerprint(r, [f.ref], s), sha = 'c'.repeat(64);
    const rows: [Calibration, boolean, boolean, string | null][] = [
        [trial(r, fp, true, { sampleSha256: sha }), true, true, null],
        [trial(r, fp, false), true, true, null],
        [trial(r, 'e'.repeat(64), false), false, false, 'different_configuration'],
        [trial(r, 'd'.repeat(64), true, { model: 'jev-1.16.0' }), false, false, 'different_model'],
        [trial(r, fp, true, { provenance: 'exact_hash', model: null, probability: null }), true, false, 'exact_hash_match'],
        [trial(r, fp, true, { content: { status: 'insufficient_evidence' } as Calibration['content'] }), true, false, 'insufficient_evidence'],
        [trial(r, fp, true, { text: { modality: 'text' } as Calibration['text'] }), true, false, 'different_modality'],
    ];
    for (const [row] of rows) await f.store.put('calibrations', row, 0);
    await f.store.put('calibrations', { ...trial(r, fp, true), ruleId: randomUUID() }, 0);

    const list = (await admin(`rules/${r.id}/calibration`)).data as any[];
    assert.equal(list.length, rows.length);
    for (const [row, current, counted, reason] of rows) {
        const { eligibility, ...stored } = list.find(x => x.id === row.id);
        assert.deepEqual(stored, JSON.parse(JSON.stringify(row)), 'the stored record itself is unchanged');
        assert.deepEqual(eligibility, { current, counted, reason, model: 'jev-1.14.0', activeModel: true });
    }
    const view = (await admin(`rules/${r.id}/calibration?view=eligibility`)).data;
    assert.deepEqual([view.eligible, view.permitted, view.approvable, view.blocker, view.approvalCurrent], [true, true, true, null, false]);
    assert.deepEqual([view.fingerprint, view.readiness.positives, view.readiness.negatives], [fp, 1, 1]);
    assert.equal(list.filter(x => x.eligibility.counted).length, view.readiness.positives + view.readiness.negatives);
    // Repeating a sample does not add to the total.
    await f.store.put('calibrations', trial(r, fp, true, { sampleSha256: sha }), 0);
    const repeated = (await admin(`rules/${r.id}/calibration?view=eligibility`)).data;
    assert.equal(repeated.readiness.positives, 1);
    assert.deepEqual(repeated.trials.filter((x: any) => x.sampleSha256 === sha).map((x: any) => x.eligibility.reason).sort(), ['duplicate_sample', null]);

    const approved = await admin(`rules/${r.id}/approve`, 'POST', { note: NOTE, fingerprint: view.fingerprint });
    assert.equal(approved.status, 200);
    assert.equal(approved.data.approval.fingerprint, fp);
    // Approval updates the rule, which must not make its own evidence look stale.
    const after = (await admin(`rules/${r.id}/calibration?view=eligibility`)).data;
    assert.deepEqual([after.approvalCurrent, after.eligible], [true, true]);

    assert.equal((await admin(`rules/${randomUUID()}/calibration`)).status, 404);
    for (const query of ['view=other', 'view=eligibility&view=eligibility', 'extra=1'])
        assert.equal((await admin(`rules/${r.id}/calibration?${query}`)).status, 400, query);
});

test('#146: the reported blocker is exactly the error approval returns', async t => {
    const severe = { action: 'ban' as const };
    const many = (r: Rule, fp: string, positives: number, negatives: number) => [
        ...Array.from({ length: positives }, () => trial(r, fp, true)),
        ...Array.from({ length: negatives }, () => trial(r, fp, false)),
    ];
    const sha = 'a'.repeat(64);
    const cases: [string, Partial<Rule>, (r: Rule, fp: string) => Calibration[], string | null][] = [
        ['no samples', {}, () => [], 'more_labeled_examples_required'],
        ['only a positive', {}, (r, fp) => [trial(r, fp, true)], 'more_labeled_examples_required'],
        ['one of each', {}, (r, fp) => many(r, fp, 1, 1), null],
        ['severe action below the larger minimum', severe, (r, fp) => many(r, fp, 5, 19), 'more_labeled_examples_required'],
        ['severe action at the larger minimum', severe, (r, fp) => many(r, fp, 5, 20), null],
        ['false positive', {}, (r, fp) => [...many(r, fp, 1, 1), trial(r, fp, false, { predicted: true })], 'calibration_failed'],
        ['false positive hidden behind a repeat', {}, (r, fp) => [...many(r, fp, 1, 0), trial(r, fp, false, { sampleSha256: sha }), trial(r, fp, false, { sampleSha256: sha, predicted: true })], 'calibration_failed'],
        ['exact-match false positive', {}, (r, fp) => [...many(r, fp, 1, 1), trial(r, fp, false, { predicted: true, provenance: 'exact_hash', model: null })], 'calibration_failed'],
        ['conflicting labels', {}, (r, fp) => [...many(r, fp, 1, 1), trial(r, fp, true, { sampleSha256: sha }), trial(r, fp, false, { sampleSha256: sha })], 'conflicting_calibration_labels'],
        ['nothing detected', {}, (r, fp) => [trial(r, fp, true, { predicted: false }), trial(r, fp, false)], 'calibration_failed'],
        ['semantic matching', { mode: 'semantic' }, (r, fp) => many(r, fp, 5, 20), 'semantic_automatic_enforcement_not_supported'],
        ['no enabled reference', { type: 'group', referenceId: null, groupId: randomUUID() }, (r, fp) => many(r, fp, 1, 1), 'no_active_references'],
        ['any image while the mode is off', { type: 'any_image', referenceId: null }, () => [], 'any_image_mode_disabled'],
        ['malformed definition', { type: 'content', referenceId: null, content: undefined }, (r, fp) => many(r, fp, 5, 20), 'object_required'],
    ];
    for (const [name, overrides, samples, blocker] of cases) {
        await t.test(name, async t => {
            const f = await http(t), admin = await f.login('admin-code'), s = (await f.store.getSettings(G)).value;
            const r = rule(f.ref, { action: 'warn', threshold: 0.9, ...overrides });
            if (r.groupId) await f.store.put('groups', { ...baseRecord(G, r.groupId), name: 'Empty group' } as any, 0);
            await f.store.put('rules', r, 0);
            for (const c of samples(r, fingerprint(r, [f.ref], s))) await f.store.put('calibrations', c, 0);
            const view = (await admin(`rules/${r.id}/calibration?view=eligibility`)).data;
            assert.deepEqual([view.blocker, view.eligible, view.approvable, view.readiness.ready], [blocker, blocker === null, blocker === null, blocker === null]);
            const approval = await admin(`rules/${r.id}/approve`, 'POST', { note: NOTE });
            assert.deepEqual([approval.status, approval.data.error ?? null], [blocker === null ? 200 : 400, blocker]);
        });
    }
});

test('#146: a change to anything the evidence depends on ends eligibility without a rule edit, and approval refuses the reviewed state', async t => {
    const changes: [string, (f: Awaited<ReturnType<typeof http>>, r: Rule) => Promise<void>, string][] = [
        ['action floor', async f => {
            const s = await f.store.getSettings(G);
            await f.store.putSettings(G, { ...s.value, thresholds: { ...s.value.thresholds, warn: 0.95 } }, s.revision);
        }, 'different_configuration'],
        ['pinned model', async f => {
            const s = await f.store.getSettings(G);
            await f.store.putSettings(G, { ...s.value, model: 'jev-1.16.0' }, s.revision);
        }, 'different_model'],
        ['reference image', async f => {
            await f.store.put('images', { ...f.ref, sha256: 'b'.repeat(64), revision: f.ref.revision + 1 }, f.ref.revision);
        }, 'different_configuration'],
        ['reference switched off', async f => {
            await f.store.put('images', { ...f.ref, enabled: false, revision: f.ref.revision + 1 }, f.ref.revision);
        }, 'different_configuration'],
        ['rule edit', async (f, r) => {
            await f.store.put('rules', { ...r, threshold: 0.95, revision: r.revision + 1 }, r.revision);
        }, 'different_configuration'],
        ['pack update to the rule', async (f, r) => {
            await f.store.put('rules', { ...r, packOrigin: { pack: 'sample', component: 'rule', digest: 'd', baseline: 'b' }, revision: r.revision + 1 }, r.revision);
        }, 'different_configuration'],
    ];
    for (const [name, change, reason] of changes) {
        await t.test(name, async t => {
            const f = await http(t), admin = await f.login('admin-code'), s = (await f.store.getSettings(G)).value;
            const r = rule(f.ref, { action: 'warn', threshold: 0.9 });
            await f.store.put('rules', r, 0);
            const fp = fingerprint(r, [f.ref], s);
            for (const expected of [true, false]) await f.store.put('calibrations', trial(r, fp, expected), 0);
            const reviewed = (await admin(`rules/${r.id}/calibration?view=eligibility`)).data;
            assert.equal(reviewed.approvable, true);

            await change(f, r);
            const now = (await admin(`rules/${r.id}/calibration?view=eligibility`)).data;
            assert.deepEqual([now.eligible, now.approvable], [false, false]);
            assert.notEqual(now.fingerprint, reviewed.fingerprint);
            assert.ok(now.trials.length === 2 && now.trials.every((x: any) => !x.eligibility.current && !x.eligibility.counted && x.eligibility.reason === reason));

            // Even if the new state gained enough evidence of its own meanwhile, it is not what was reviewed.
            const current = (await f.store.get<Rule>('rules', G, r.id))!, images = await f.store.all<ReferenceImage>('images', G), settings = (await f.store.getSettings(G)).value;
            for (const expected of [true, false]) await f.store.put('calibrations', trial(r, fingerprint(current, images, settings), expected, { model: settings.model }), 0);
            const stale = await admin(`rules/${r.id}/approve`, 'POST', { note: NOTE, fingerprint: reviewed.fingerprint });
            assert.deepEqual([stale.status, stale.data.error], [409, 'rule_changed_since_review']);
            assert.equal((await f.store.get<Rule>('rules', G, r.id))!.approval, null);
        });
    }
});

test('#146: eligibility reports the caller\'s own permission, and approval still checks it live', async t => {
    const f = await http(t), admin = await f.login('admin-code'), s = (await f.store.getSettings(G)).value;
    await f.grant(['matching.test']);
    const moderator = await f.login('moderator-code');
    const r = rule(f.ref, { action: 'warn', threshold: 0.9 });
    await f.store.put('rules', r, 0);
    const fp = fingerprint(r, [f.ref], s);
    for (const expected of [true, false]) await f.store.put('calibrations', trial(r, fp, expected), 0);
    const view = (await moderator(`rules/${r.id}/calibration?view=eligibility`)).data;
    assert.deepEqual([view.eligible, view.permitted, view.approvable], [true, false, false]);
    assert.equal((await moderator(`rules/${r.id}/approve`, 'POST', { note: NOTE, fingerprint: fp })).status, 403);

    // Permission lost between reading and approving.
    assert.equal((await admin(`rules/${r.id}/calibration?view=eligibility`)).data.approvable, true);
    f.discord.members.set(ADMIN, { ...f.discord.members.get(ADMIN)!, administrator: false });
    assert.equal((await admin(`rules/${r.id}/approve`, 'POST', { note: NOTE, fingerprint: fp })).status, 403);
    assert.equal((await f.store.get<Rule>('rules', G, r.id))!.approval, null);
});

test('#146: samples for a candidate model are judged for that model and never make the rule approvable now', async t => {
    const f = await http(t), admin = await f.login('admin-code'), s = (await f.store.getSettings(G)).value;
    const r = rule(f.ref, { action: 'warn', threshold: 0.9 });
    await f.store.put('rules', r, 0);
    const target = fingerprint(r, [f.ref], { ...s, model: 'jev-1.16.0' });
    for (const expected of [true, false]) await f.store.put('calibrations', trial(r, target, expected, { model: 'jev-1.16.0' }), 0);

    const candidate = (await admin(`rules/${r.id}/calibrations?targetModel=jev-1.16.0&view=eligibility`)).data;
    assert.deepEqual([candidate.model, candidate.activeModel, candidate.blocker, candidate.eligible, candidate.approvable], ['jev-1.16.0', false, null, false, false]);
    assert.ok(candidate.trials.every((x: any) => x.eligibility.counted && !x.eligibility.activeModel));
    const active = (await admin(`rules/${r.id}/calibration`)).data as any[];
    assert.ok(active.every(x => !x.eligibility.current && x.eligibility.reason === 'different_model'));
    assert.equal((await admin(`rules/${r.id}/approve`, 'POST', { note: NOTE })).data.error, 'more_labeled_examples_required');

    const live = await f.store.getSettings(G);
    await f.store.putSettings(G, { ...live.value, model: 'jev-1.16.0' }, live.revision);
    assert.equal((await admin(`rules/${r.id}/calibration?view=eligibility`)).data.approvable, true);
    assert.equal((await admin(`rules/${r.id}/approve`, 'POST', { note: NOTE, fingerprint: target })).status, 200);
});

test('#146: approval rejects a malformed reviewed fingerprint and still accepts requests without one', async t => {
    const f = await http(t), admin = await f.login('admin-code'), s = (await f.store.getSettings(G)).value;
    const r = rule(f.ref, { action: 'warn', threshold: 0.9 });
    await f.store.put('rules', r, 0);
    for (const expected of [true, false]) await f.store.put('calibrations', trial(r, fingerprint(r, [f.ref], s), expected), 0);
    for (const bad of ['', 'abc', 1, null]) assert.equal((await admin(`rules/${r.id}/approve`, 'POST', { note: NOTE, fingerprint: bad })).status, 400);
    assert.equal((await admin(`rules/${r.id}/approve`, 'POST', { note: NOTE })).status, 200);
});
