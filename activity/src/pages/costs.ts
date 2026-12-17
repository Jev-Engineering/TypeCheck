import { money, type AnalyticsReport, type Attempt, type Bucket, type Rate } from '../../../shared/analytics.js';
import { DEFAULT_SETTINGS } from '../../../shared/domain.js';
import { api, blobRequest, message } from '../api.js';
import { button, download, empty, field, h, input, panel, select, table } from '../dom.js';
import { admin, state } from '../state.js';

export function costSummary(report: AnalyticsReport): HTMLDivElement {
    const buckets = report.buckets;
    const attempts = buckets.reduce((n, v) => n + v.attempts, 0);
    const covered = buckets.reduce((n, v) => n + v.covered, 0);
    const currencies = new Map<string, bigint>();
    for (const v of buckets) {
        if (v.currency && v.covered) {
            currencies.set(v.currency, (currencies.get(v.currency) ?? 0n) + BigInt(v.costMicros));
        }
    }
    return h(
        'div',
        {},
        ...[...currencies].map(([currency, n]) =>
            h('p', {}, h('strong', {}, `Estimated ${currency} ${money(n.toString())}`)),
        ),
        currencies.size > 1 ? h('p', {}, 'Mixed currencies — totals are shown separately.') : null,
        h(
            'p',
            {},
            `${report.partial || covered < attempts ? 'Partial estimate' : 'Estimate coverage'}: ${covered} / ${attempts} reservations have reported usage and a configured rate.`,
        ),
        buckets.some(v => v.priced < v.attempts)
            ? h('p', {}, 'Rate not configured for some attempts.')
            : null,
        buckets.some(v => v.unknownUsage)
            ? h(
                  'p',
                  {},
                  `Usage unknown: ${buckets.reduce((n, v) => n + v.unknownUsage, 0)}. Failed or timed-out requests may incur charges.`,
              )
            : null,
        !attempts
            ? empty('No tracked attempts in this range', 'No monetary estimate is available.')
            : null,
        h(
            'p',
            {},
            `${buckets.reduce((n, v) => n + v.dispatched, 0)} attempted dispatches · ${buckets.reduce((n, v) => n + BigInt(v.inputTokens), 0n)} reported input tokens`,
        ),
        h(
            'p',
            {},
            `${buckets.reduce((n, v) => n + v.successes, 0)} successful · ${buckets.reduce((n, v) => n + v.failures, 0)} failed · ${buckets.reduce((n, v) => n + v.pending, 0)} pending · ${buckets.reduce((n, v) => n + v.uncertain, 0)} uncertain`,
        ),
        h(
            'small',
            {},
            `Detailed tracking begins ${report.trackingStart} (UTC). Legacy aggregate: ${report.legacy.calls} reservations, ${report.legacy.inputTokens} reported tokens. These are separate, unpriced totals and have no model attribution.`,
        ),
    );
}

export function bucketTable(buckets: Bucket[]): HTMLDivElement {
    return table(
        [
            'Group / currency',
            'Reservations',
            'Success / failure',
            'Pending / uncertain',
            'Reported tokens',
            'Estimated cost',
            'Coverage',
        ],
        buckets.map(v => [
            `${v.key} / ${v.currency ?? 'Rate not configured'}`,
            v.attempts,
            `${v.successes} / ${v.failures}`,
            `${v.pending} / ${v.uncertain}`,
            v.inputTokens,
            v.currency && v.covered
                ? `Estimated ${v.currency} ${money(v.costMicros)}${v.covered < v.attempts ? ' (partial)' : ''}`
                : 'Estimate unavailable',
            `${v.covered}/${v.attempts} priced with usage; ${v.unknownUsage} usage unknown`,
        ]),
    );
}

export async function costsPage(parent: HTMLElement, render: () => Promise<void>): Promise<void> {
    const range = select(
        [
            ['today', 'Today'],
            ['7d', 'Last 7 days'],
            ['30d', 'Last 30 days'],
            ['mtd', 'Month to date'],
            ['custom', 'Custom (up to 90 days)'],
        ],
        '7d',
    );
    const start = input(new Date(Date.now() - 6 * 86400000).toISOString().slice(0, 10), 'date');
    const end = input(new Date(Date.now() + 86400000).toISOString().slice(0, 10), 'date');
    const content = h('div');
    const details = h('div');
    let query = '';
    let cursor = '';

    const loadDetails = async () => {
        const page = await api<{
            items: Attempt[];
            next: { before: string; beforeId: string } | null;
        }>('analytics/attempts?' + query + cursor);
        details.replaceChildren(
            panel(
                'Attempt details',
                'Reservations do not prove provider receipt or billing. Old pending dispatches can have uncertain outcomes.',
                page.items.length
                    ? table(
                          [
                              'Started (UTC)',
                              'Model / purpose',
                              'Mode / retry / verification',
                              'Outcome',
                              'Tokens',
                              'Estimated cost',
                              'Correlation / attempt',
                          ],
                          page.items.map(a => [
                              a.startedAt,
                              `${a.model} / ${a.purpose}`,
                              `${a.analysisKind === 'text' ? 'native text analysis' : a.analysisKind === 'content' ? 'image content analysis' : a.mode} / ${a.retry} / ${a.verification}`,
                              `${a.outcome}${a.error ? ' / ' + a.error : ''}`,
                              a.inputTokens ?? 'Usage unknown',
                              a.costMicros !== null
                                  ? `Estimated ${a.rate!.currency} ${money(a.costMicros)}`
                                  : a.inputTokens === null
                                    ? 'Usage unknown'
                                    : 'Rate not configured',
                              `${a.correlationId} / ${a.id}${a.ruleIds ? ' / rules ' + a.ruleIds.join(', ') : ''}`,
                          ]),
                      )
                    : empty('No attempts', 'Choose a different date range.'),
                button(
                    'Export this page as CSV',
                    async () =>
                        download(
                            await blobRequest('analytics/export?' + query + cursor),
                            'estimated-jev-usage-page.csv',
                        ),
                    'quiet',
                ),
                cursor
                    ? button(
                          'First page',
                          async () => {
                              cursor = '';
                              await loadDetails();
                          },
                          'quiet',
                      )
                    : null,
                page.next
                    ? button(
                          'Next page',
                          async () => {
                              cursor = '&' + new URLSearchParams(page.next!).toString();
                              await loadDetails();
                          },
                          'quiet',
                      )
                    : null,
            ),
        );
    };

    const load = async () => {
        content.replaceChildren(h('p', { role: 'status' }, 'Loading cost and usage…'));
        details.replaceChildren();
        cursor = '';
        const params = new URLSearchParams({ range: range.value, limit: '50' });
        if (range.value === 'custom') {
            params.set('start', start.value);
            params.set('end', end.value);
        }
        query = params.toString();
        try {
            const [summary, daily, ...groups] = await Promise.all([
                api<AnalyticsReport>('analytics/summary?' + query),
                api<AnalyticsReport>('analytics/daily?' + query),
                ...['model', 'purpose', 'verification', 'outcome'].map(group =>
                    api<AnalyticsReport>('analytics/breakdown?' + query + '&group=' + group),
                ),
            ]);
            const peak = Math.max(1, ...daily.buckets.map(v => v.attempts));
            const breakdownTitles = ['By model', 'By purpose', 'By verification', 'By outcome'];
            content.replaceChildren(
                panel(
                    'Estimated spend & coverage',
                    'Jev input tokens only. Excludes hosting, storage, network, taxes, credits and other provider charges.',
                    costSummary(summary),
                ),
                panel(
                    'Daily trends (UTC)',
                    'Inclusive start, exclusive end. The table provides the same daily counts and exact estimates.',
                    h(
                        'div',
                        { 'aria-label': 'Daily reservation trends' },
                        ...daily.buckets.map(v =>
                            h(
                                'div',
                                { class: 'usage' },
                                h(
                                    'label',
                                    {},
                                    `${v.key} ${v.currency ?? 'unpriced'}: ${v.attempts} reservations`,
                                    h(
                                        'meter',
                                        {
                                            min: 0,
                                            max: peak,
                                            value: v.attempts,
                                            'aria-label': `${v.key}: ${v.attempts} reservations`,
                                        },
                                        String(v.attempts),
                                    ),
                                ),
                            ),
                        ),
                    ),
                    bucketTable(daily.buckets),
                ),
                ...groups.map((report, i) =>
                    panel(breakdownTitles[i]!, undefined, bucketTable(report.buckets)),
                ),
            );
            await loadDetails();
        } catch (e) {
            content.replaceChildren(
                h('p', { role: 'alert' }, 'Unable to load analytics. Check the UTC range and retry.'),
            );
            throw e;
        }
    };

    parent.append(
        panel(
            'Reporting range',
            'Choose dates within the last 90 UTC days. End date is exclusive.',
            h(
                'div',
                { class: 'form-row' },
                field('Range', range),
                field('Start (UTC)', start),
                field('End (exclusive UTC)', end),
                button('Apply range', load),
            ),
        ),
        content,
        details,
    );
    await load();

    if (admin()) {
        const rates = await api<Rate[]>('analytics/pricing');
        const model = input(state.settings?.value.model ?? DEFAULT_SETTINGS.model);
        const currency = input('');
        const price = input('');
        const effective = input(new Date().toISOString());
        const note = input('');
        const editor = panel(
            'Server pricing',
            'Operator-entered estimates only. Changing this configuration does not change the provider’s price or historical attempt snapshots.',
            rates.length
                ? table(
                      [
                          'Model',
                          'Revision',
                          'Currency',
                          'Input price per million',
                          'Effective (UTC)',
                          'Source / note',
                      ],
                      rates.map(r => [
                          r.model,
                          r.revision,
                          r.currency,
                          r.perMillion,
                          r.effectiveAt,
                          r.note,
                      ]),
                  )
                : h('p', {}, 'Rate not configured. No default prices are assumed.'),
            field('Model', model),
            field('Currency (three uppercase letters)', currency),
            field('Price per million input tokens (up to 6 decimals)', price),
            field('Effective UTC timestamp', effective),
            field('Rate source / note (optional)', note),
            button('Save estimated rate', async () => {
                await api('analytics/pricing', 'PUT', {
                    model: model.value,
                    revision: rates.find(r => r.model === model.value)?.revision ?? 0,
                    currency: currency.value,
                    perMillion: price.value,
                    effectiveAt: effective.value,
                    note: note.value,
                });
                await render();
                message('Pricing revision saved. Historical snapshots are unchanged.');
            }),
        );
        parent.append(editor);
    }
}
