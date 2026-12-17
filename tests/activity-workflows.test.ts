import { test } from 'node:test';
import assert from 'node:assert/strict';
import { actionConstraints, availableActions, batchMessage, canEditGrant, localDateTime, parseSupporting, scanActions, scanUsageRanges, sortRoles } from '../activity/src/workflows.js';
import { toolDefinitions } from '../activity/src/onboarding.js';
import { analyticsQuery } from '../shared/analytics.js';
import { ACTIONS, type Capability } from '../shared/domain.js';
import { parseContent, CONTENT_PRESETS } from '../shared/content.js';

const holding = (...capabilities: Capability[]) => (capability: Capability) => capabilities.includes(capability);

test('supporting predicates ignore blank and trailing lines and reject lines without both parts', () => {
    assert.deepEqual(parseSupporting(''), []);
    assert.deepEqual(parseSupporting('\n  \n'), []);
    assert.deepEqual(parseSupporting('logo | Is a brand logo visible?\r\n\nprice|Is a price shown? | yes\n'), [
        { id: 'logo', question: 'Is a brand logo visible?' },
        { id: 'price', question: 'Is a price shown? | yes' }
    ]);
    assert.throws(() => parseSupporting('logo | ok\nno separator here'), /line 2 needs an identifier/);
    assert.throws(() => parseSupporting(' | question only'), /line 1/);
    assert.throws(() => parseSupporting('id only |'), /line 1/);
    // The parsed list is accepted by the shared content validator.
    const definition = { ...CONTENT_PRESETS[0]!.definition, supporting: parseSupporting('logo | Is a brand logo visible?\n') };
    assert.deepEqual(parseContent(definition).supporting, [{ id: 'logo', question: 'Is a brand logo visible?' }]);
});

test('rule editors offer only actions the member may choose, and always keep the current one', () => {
    assert.deepEqual(availableActions(holding()), ['none']);
    assert.deepEqual(availableActions(holding(), 'ban'), ['ban']);
    assert.deepEqual(availableActions(holding('actions.change')), ['none', 'delete', 'warn', 'review']);
    assert.deepEqual(availableActions(holding('actions.change', 'timeouts.configure', 'kick.enable', 'ban.enable')), ACTIONS);
    // Editing an existing timeout or kick rule without those capabilities keeps its action instead of silently replacing it.
    assert.deepEqual(availableActions(holding('actions.change'), 'timeout'), ['none', 'delete', 'warn', 'timeout', 'review']);
    assert.ok(availableActions(holding('actions.change'), 'kick').includes('kick'));
    assert.ok(!availableActions(holding('actions.change'), 'kick').includes('ban'));
});

test('action constraints match parseRule: no deletion for none or review, verification fixed for kick and ban', () => {
    assert.deepEqual(actionConstraints('review'), { deleteAllowed: false, verificationLocked: false, timeout: false });
    assert.deepEqual(actionConstraints('none'), { deleteAllowed: false, verificationLocked: false, timeout: false });
    assert.deepEqual(actionConstraints('timeout'), { deleteAllowed: true, verificationLocked: false, timeout: true });
    assert.deepEqual(actionConstraints('ban'), { deleteAllowed: true, verificationLocked: true, timeout: false });
});

test('historical scan dates and controls', () => {
    assert.equal(localDateTime('', 'From'), null);
    assert.equal(localDateTime('2026-01-02T03:04:05.000Z', 'From'), '2026-01-02T03:04:05.000Z');
    assert.throws(() => localDateTime('2026-13-45T99:99', 'Before'), /Before is not a valid date and time/);
    assert.deepEqual(scanActions('running'), ['pause', 'cancel']);
    assert.deepEqual(scanActions('throttled'), ['pause', 'cancel']);
    assert.deepEqual(scanActions('paused'), ['resume', 'cancel']);
    assert.deepEqual(scanActions('budget_paused'), ['resume', 'cancel']);
    for (const status of ['completed', 'completed_with_gaps', 'cancelled', 'failed'] as const) assert.deepEqual(scanActions(status), []);
});

test('scan usage ranges stay inside the analytics window, also for old scans and a client clock on the next UTC day', () => {
    const now = Date.parse('2026-12-17T23:30:00.000Z');
    const query = (r: { start: string; end: string }, at: number) => analyticsQuery(new URLSearchParams({ range: 'custom', start: r.start, end: r.end }), new Date(at));
    const [recent] = scanUsageRanges('2026-12-01T10:00:00.000Z', now);
    assert.deepEqual(recent, { start: '2026-12-01', end: '2026-12-18', clamped: false });
    assert.doesNotThrow(() => query(recent!, now));
    // A scan older than 89 days was previously rejected with range_outside_90_day_window.
    const [old] = scanUsageRanges('2026-06-01T10:00:00.000Z', now);
    assert.equal(old!.clamped, true);
    assert.doesNotThrow(() => query(old!, now));
    assert.throws(() => query({ start: '2026-06-01', end: old!.end }, now), /range_outside_90_day_window/);
    // The client is past midnight UTC while the server is not: the first range is rejected, the second is accepted.
    const ahead = scanUsageRanges('2026-06-01T10:00:00.000Z', now + 3600000), serverNow = now;
    assert.throws(() => query(ahead[0]!, serverNow), /range_outside_90_day_window/);
    assert.doesNotThrow(() => query(ahead[1]!, serverNow));
});

test('grant editing guards and role order', () => {
    assert.equal(canEditGrant(true, ['r1'], 'r1', 'g'), true);
    assert.equal(canEditGrant(true, [], 'g', 'g'), true);
    assert.equal(canEditGrant(false, ['r1'], 'r1', 'g'), false);
    assert.equal(canEditGrant(false, [], 'g', 'g'), false);
    assert.equal(canEditGrant(false, ['r1'], 'r2', 'g'), true);
    assert.deepEqual(sortRoles([{ id: 'a', name: 'b', position: 1 }, { id: 'b', name: 'a' }, { id: 'c', name: 'c', position: 5 }, { id: 'd', name: 'a', position: 1 }]).map(r => r.id), ['c', 'd', 'a', 'b']);
});

test('batch messages keep the count when a later item fails', () => {
    assert.equal(batchMessage(3, 3, 'reference images uploaded'), '3 of 3 reference images uploaded.');
    assert.equal(batchMessage(1, 3, 'selected images removed', { name: 'cat.png', error: new Error('reference_in_use') }), '1 of 3 selected images removed. Stopped at cat.png: reference in use. The remaining items were not processed.');
});

test('read-only plan inspection updates the setup panel without bringing it to the front', async () => {
    const shown: string[] = [], refreshed: string[] = [];
    const tools = toolDefinitions(async path => ({ id: path }), plan => { shown.push((plan as unknown as { id: string }).id); }, plan => { refreshed.push((plan as unknown as { id: string }).id); });
    const run = (name: string, input: unknown) => tools.find(t => t.name === name)!.execute(input);
    await run('typecheck_inspect_plan', { planId: 'p', digest: 'd' });
    await run('typecheck_plan', { presets: ['scam_phishing'] });
    await run('typecheck_apply_plan', { planId: 'p', digest: 'd' });
    assert.deepEqual(refreshed, ['onboarding/plan']);
    assert.deepEqual(shown, ['onboarding/plans', 'onboarding/apply']);
    // Without a separate refresh callback every plan result is shown, as before.
    const legacy: string[] = [];
    await toolDefinitions(async path => ({ id: path }), plan => { legacy.push((plan as unknown as { id: string }).id); }).find(t => t.name === 'typecheck_inspect_plan')!.execute({});
    assert.deepEqual(legacy, ['onboarding/plan']);
});
