import type { AnalyticsReport } from '../../../shared/analytics.js';
import type { ModerationEvent } from '../../../shared/domain.js';
import { api } from '../api.js';
import { badge, date, empty, h, panel, pretty, table } from '../dom.js';
import { state } from '../state.js';
import { costSummary } from './costs.js';

export function eventTable(items: ModerationEvent[]): HTMLDivElement {
    return table(
        ['Time', 'User / message', 'Intended', 'Actual result'],
        items.map(e => [
            date(e.createdAt),
            h('div', {}, h('code', {}, e.userId), h('small', {}, e.messageId)),
            badge(e.intended),
            h('span', { class: e.actual.includes('success') ? 'success-text' : 'muted' }, pretty(e.actual)),
        ]),
    );
}

export async function overviewPage(parent: HTMLElement): Promise<void> {
    const data = await api('dashboard');
    state.settings = data.settings;
    parent.append(
        h(
            'section',
            { class: 'hero' },
            h(
                'div',
                {},
                badge('IMAGE + OPT-IN TEXT MODERATION'),
                h('h2', {}, 'Check text and images.\nApply your policy.'),
                h(
                    'p',
                    {},
                    'TypeCheck evaluates posted images against this server’s reference library or image-content rules, plus opt-in native text policies through Jev. The bot keeps monitoring when this Activity closes.',
                ),
            ),
            h(
                'div',
                { class: 'health-stack' },
                h(
                    'p',
                    {},
                    badge(
                        data.botOnline ? 'BOT CONNECTED' : 'BOT OFFLINE',
                        data.botOnline ? 'green' : 'red',
                    ),
                ),
                h(
                    'p',
                    {},
                    badge(
                        'JEV ' + data.credential.status.toUpperCase(),
                        data.credential.status === 'valid' ? 'green' : 'amber',
                    ),
                ),
                h('small', {}, state.settings!.value.model),
            ),
        ),
    );
    try {
        const report = await api<AnalyticsReport>('analytics/summary');
        parent.append(
            panel(
                'Estimated Jev input-token cost today',
                'Operator-entered rates. This is not a provider invoice.',
                costSummary(report),
            ),
        );
    } catch {
        parent.append(
            panel(
                'Estimated cost unavailable',
                'Usage analytics could not be loaded. Refresh to retry.',
            ),
        );
    }
    const counts = data.counts;
    const statItems: [number, string][] = [
        [counts.images, 'Active reference images'],
        [counts.rules, 'Active rules'],
        [counts.evaluations, 'Retained evaluations'],
        [counts.successful, 'Events with successful actions'],
    ];
    parent.append(
        h(
            'div',
            { class: 'stats' },
            ...statItems.map(([n, label]) =>
                h('section', { class: 'stat' }, h('strong', {}, n), h('span', {}, label)),
            ),
        ),
    );
    const checklistItems: [boolean, string][] = [
        [data.credential.configured, 'Configure a Jev key'],
        [counts.images > 0, 'Upload reference images (for reference-match rules)'],
        [counts.rules > 0, 'Create and test a text or image rule'],
        [state.settings!.value.channels.length > 0, 'Choose monitored channels'],
        [state.settings!.value.enforcement, 'Enable enforcement after approval'],
    ];
    const setup = h(
        'div',
        { class: 'checklist' },
        ...checklistItems.map(([done, label]) =>
            h(
                'div',
                { class: 'checklist-row' },
                badge(done ? 'DONE' : 'NEXT', done ? 'green' : 'neutral'),
                h('span', {}, label),
            ),
        ),
    );
    parent.append(
        h(
            'div',
            { class: 'columns' },
            panel(
                'Setup checklist',
                'New servers begin with no channels selected and enforcement off.',
                setup,
            ),
            panel(
                'Usage & safeguards',
                'A probability threshold is not an accuracy guarantee.',
                h(
                    'div',
                    { class: 'usage' },
                    h('strong', {}, `${data.usage.calls} / ${state.settings!.value.dailyCallLimit}`),
                    h('span', {}, 'Quota reservations today (UTC)'),
                    h('progress', {
                        value: data.usage.calls,
                        max: state.settings!.value.dailyCallLimit,
                        'aria-label': `Quota reservations today: ${data.usage.calls} of ${state.settings!.value.dailyCallLimit}`,
                    }),
                    h(
                        'p',
                        {},
                        `${Number(data.usage.inputTokens).toLocaleString()} reported input tokens`,
                    ),
                ),
                h(
                    'p',
                    { class: 'muted' },
                    'Kick and ban require representative labeled examples, server-manager approval, and a second Jev check.',
                ),
            ),
        ),
    );
    parent.append(
        panel(
            'Recent moderation events',
            'Outcomes are recorded separately from intended actions.',
            data.recent.length
                ? eventTable(data.recent)
                : empty(
                      'No moderation events',
                      'Create and test a text or image rule to begin. Native text rules are opt-in.',
                  ),
        ),
    );
}
