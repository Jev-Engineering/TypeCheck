import {
    analyticsQuery,
    computeAverageBatchSize,
    money,
    normalizeBatchSize,
    normalizeQuestionCount,
    parseRate,
    summarizeBuckets,
    type AnalyticsReport,
    type Attempt,
    type Bucket,
    type Rate,
} from '../../../shared/analytics.js';
import { DEFAULT_SETTINGS } from '../../../shared/domain.js';
import {
    JEV_ENDPOINTS,
    JEV_US_COST_MULTIPLIER,
    jevCostMultiplier,
    type JevGateway,
    type JevRegion,
} from '../../../shared/jev-models.js';
import { api, blobRequest, message } from '../api.js';
import { button, download, empty, field, h, input, panel, select, table } from '../dom.js';
import { admin, state } from '../state.js';

const DAY_MS = 86400000;

export function presetCostRangeDates(
    range: string,
    nowMs = Date.now(),
): { start: string; end: string } {
    const day = new Date(nowMs).toISOString().slice(0, 10);
    const midnight = Date.parse(day);
    const end = new Date(midnight + DAY_MS).toISOString().slice(0, 10);
    if (range === '7d') {
        return { start: new Date(midnight - 6 * DAY_MS).toISOString().slice(0, 10), end };
    }
    if (range === '30d') {
        return { start: new Date(midnight - 29 * DAY_MS).toISOString().slice(0, 10), end };
    }
    if (range === 'mtd') {
        return { start: day.slice(0, 8) + '01', end };
    }
    return { start: day, end };
}

export function validateCostRange(
    range: string,
    start: string,
    end: string,
    nowMs = Date.now(),
): URLSearchParams {
    const params = new URLSearchParams({ range, limit: '50' });
    if (range === 'custom') {
        const startDate = start.trim();
        const endDate = end.trim();
        if (!startDate || !endDate) {
            throw new Error('Choose both a UTC start date and an exclusive UTC end date.');
        }
        params.set('start', startDate);
        params.set('end', endDate);
        try {
            analyticsQuery(params, new Date(nowMs));
        } catch (error) {
            const code = error instanceof Error ? error.message : '';
            if (code === 'invalid_date') {
                throw new Error('Enter valid UTC start and end dates (YYYY-MM-DD).');
            }
            if (code === 'range_outside_90_day_window') {
                if (startDate >= endDate) {
                    throw new Error('Start date must be earlier than exclusive end date.');
                }
                throw new Error('Custom date range must stay within the last 90 UTC days.');
            }
            throw error;
        }
    }
    return params;
}

export interface CostSummaryOptions {
    jevRegion?: JevRegion;
    jevGateway?: JevGateway;
}

function formatAttemptAnalysisKind(a: Attempt): string {
    if (a.analysisKind === 'text') {
        return 'native text analysis';
    }
    if (a.analysisKind === 'content') {
        return 'image content analysis';
    }
    if (a.analysisKind === 'mixed') {
        return 'mixed analysis';
    }
    return a.mode;
}

function formatAttemptBatchAndRoute(a: Attempt): string {
    const batchSize = normalizeBatchSize(a.batchSize);
    const questionCount = normalizeQuestionCount(a.questionCount);
    const batchText =
        questionCount !== null
            ? `${batchSize} item${batchSize === 1 ? '' : 's'} (${questionCount} q)`
            : `${batchSize} item${batchSize === 1 ? '' : 's'}`;
    const routeParts: string[] = [];
    if (a.jevRegion) {
        routeParts.push(a.jevRegion === 'us' ? `us (${JEV_US_COST_MULTIPLIER}x)` : a.jevRegion);
    }
    if (a.jevGateway) {
        routeParts.push(a.jevGateway);
    }
    if (a.endpoint) {
        routeParts.push(a.endpoint);
    }
    const routeText = routeParts.length ? routeParts.join(' · ') : 'default route';
    return `${batchText} · ${routeText}`;
}

export function costSummary(
    report: AnalyticsReport,
    options?: CostSummaryOptions,
): HTMLDivElement {
    const buckets = report.buckets;
    const totals = report.totals ?? summarizeBuckets(buckets);
    const attempts = totals.attempts;
    const covered = totals.covered;
    const currencies = new Map<string, bigint>();
    for (const v of buckets) {
        if (v.currency && v.covered) {
            currencies.set(v.currency, (currencies.get(v.currency) ?? 0n) + BigInt(v.costMicros));
        }
    }
    const region: JevRegion =
        options?.jevRegion ??
        state.settings?.value.jevRegion ??
        DEFAULT_SETTINGS.jevRegion ??
        'global';
    const gateway: JevGateway =
        options?.jevGateway ??
        state.settings?.value.jevGateway ??
        DEFAULT_SETTINGS.jevGateway ??
        'typesafe';
    const costMultiplier = jevCostMultiplier(region, gateway);
    return h(
        'div',
        {},
        ...[...currencies].map(([currency, n]) =>
            h('p', {}, h('strong', {}, `Estimated ${currency} ${money(n.toString())}`)),
        ),
        currencies.size > 1 ? h('p', {}, 'Mixed currencies — totals are shown separately.') : null,
        costMultiplier > 1
            ? h(
                  'p',
                  { class: 'notice' },
                  `US-only regional routing (${JEV_ENDPOINTS.us}) applies a ${JEV_US_COST_MULTIPLIER}x input-token pricing multiplier. Configured server rates are applied as entered unless you include the ${JEV_US_COST_MULTIPLIER}x regional multiplier in your rate.`,
              )
            : null,
        h(
            'p',
            {},
            `${report.partial || covered < attempts ? 'Partial estimate' : 'Estimate coverage'}: ${covered} / ${attempts} reservations have reported usage and a configured rate.`,
        ),
        buckets.some(v => v.priced < v.attempts)
            ? h('p', {}, 'Rate not configured for some attempts.')
            : null,
        totals.unknownUsage > 0
            ? h(
                  'p',
                  {},
                  `Usage unknown: ${totals.unknownUsage}. Failed or timed-out requests may incur charges.`,
              )
            : null,
        !attempts
            ? empty('No tracked attempts in this range', 'No monetary estimate is available.')
            : null,
        h(
            'p',
            {},
            `${totals.dispatched} attempted dispatches · ${totals.inputTokens} reported input tokens`,
        ),
        h(
            'p',
            {},
            `Single-state batching: ${totals.batchedAttempts} batched calls · ${totals.estimatedCallsSaved} estimated API calls saved · avg batch size ${totals.averageBatchSize.toFixed(2)}${attempts > 0 ? ` (${totals.totalBatchedItems} items across ${attempts} calls)` : ''}`,
        ),
        h(
            'p',
            {},
            `${totals.successes} successful · ${totals.failures} failed · ${totals.pending} pending · ${totals.uncertain} uncertain`,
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
            'Batching',
            'Success / failure',
            'Pending / uncertain',
            'Reported tokens',
            'Estimated cost',
            'Coverage',
        ],
        buckets.map(v => {
            const batchedAttempts = Number.isFinite(v.batchedAttempts) ? v.batchedAttempts : 0;
            const totalBatchedItems = Number.isFinite(v.totalBatchedItems)
                ? v.totalBatchedItems
                : v.attempts;
            const estimatedCallsSaved = Number.isFinite(v.estimatedCallsSaved)
                ? v.estimatedCallsSaved
                : Math.max(totalBatchedItems - v.attempts, 0);
            const avgBatchSize = Number.isFinite(v.averageBatchSize)
                ? v.averageBatchSize
                : computeAverageBatchSize(totalBatchedItems, v.attempts);
            return [
                `${v.key} / ${v.currency ?? 'Rate not configured'}`,
                v.attempts,
                `${batchedAttempts} batched · ${estimatedCallsSaved} saved · avg ${avgBatchSize.toFixed(2)}`,
                `${v.successes} / ${v.failures}`,
                `${v.pending} / ${v.uncertain}`,
                v.inputTokens,
                v.currency && v.covered
                    ? `Estimated ${v.currency} ${money(v.costMicros)}${v.covered < v.attempts ? ' (partial)' : ''}`
                    : 'Estimate unavailable',
                `${v.covered}/${v.attempts} priced with usage; ${v.unknownUsage} usage unknown`,
            ];
        }),
    );
}

export async function costsPage(
    parent: HTMLElement,
    render?: () => Promise<void>,
): Promise<void> {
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
    const initialDates = presetCostRangeDates('7d');
    const nowMidnight = Date.parse(new Date().toISOString().slice(0, 10));
    const minStartDate = new Date(nowMidnight - 89 * DAY_MS).toISOString().slice(0, 10);
    const maxEndDate = new Date(nowMidnight + DAY_MS).toISOString().slice(0, 10);

    const start = input(initialDates.start, 'date');
    start.min = minStartDate;
    start.max = maxEndDate;
    const end = input(initialDates.end, 'date');
    end.min = minStartDate;
    end.max = maxEndDate;

    range.addEventListener('change', () => {
        if (range.value !== 'custom') {
            const preset = presetCostRangeDates(range.value);
            start.value = preset.start;
            end.value = preset.end;
        }
    });
    const switchToCustom = () => {
        range.value = 'custom';
    };
    start.addEventListener('input', switchToCustom);
    start.addEventListener('change', switchToCustom);
    end.addEventListener('input', switchToCustom);
    end.addEventListener('change', switchToCustom);

    const content = h('div');
    const details = h('div');
    let query = '';
    let cursor = '';
    let loadSeq = 0;
    let detailsSeq = 0;

    const loadDetails = async (parentSeq = loadSeq) => {
        const seq = ++detailsSeq;
        const activeQuery = query;
        const activeCursor = cursor;
        const page = await api<{
            items: Attempt[];
            next: { before: string; beforeId: string } | null;
        }>('analytics/attempts?' + activeQuery + activeCursor);
        if (seq !== detailsSeq || parentSeq !== loadSeq || !parent.isConnected) {
            return;
        }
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
                              'Batch / route',
                              'Outcome',
                              'Tokens',
                              'Estimated cost',
                              'Correlation / attempt',
                          ],
                          page.items.map(a => [
                              a.startedAt,
                              `${a.model} / ${a.purpose}`,
                              `${formatAttemptAnalysisKind(a)} / ${a.retry} / ${a.verification}`,
                              formatAttemptBatchAndRoute(a),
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
                h(
                    'div',
                    { class: 'actions wrap' },
                    button(
                        'Export this page as CSV',
                        async () =>
                            download(
                                await blobRequest('analytics/export?' + activeQuery + activeCursor),
                                'estimated-jev-usage-page.csv',
                            ),
                        'quiet',
                    ),
                    activeCursor
                        ? button(
                              'First page',
                              async () => {
                                  cursor = '';
                                  await loadDetails(parentSeq);
                              },
                              'quiet',
                          )
                        : null,
                    page.next
                        ? button(
                              'Next page',
                              async () => {
                                  cursor = '&' + new URLSearchParams(page.next!).toString();
                                  await loadDetails(parentSeq);
                              },
                              'quiet',
                          )
                        : null,
                ),
            ),
        );
    };

    const load = async () => {
        const params = validateCostRange(range.value, start.value, end.value);
        const seq = ++loadSeq;
        detailsSeq++;
        if (!parent.isConnected) {
            return;
        }
        content.replaceChildren(h('p', { role: 'status' }, 'Loading cost and usage…'));
        details.replaceChildren();
        cursor = '';
        query = params.toString();
        try {
            const [summary, daily, ...groups] = await Promise.all([
                api<AnalyticsReport>('analytics/summary?' + query),
                api<AnalyticsReport>('analytics/daily?' + query),
                ...['model', 'purpose', 'verification', 'outcome'].map(group =>
                    api<AnalyticsReport>('analytics/breakdown?' + query + '&group=' + group),
                ),
            ]);
            if (seq !== loadSeq || !parent.isConnected) {
                return;
            }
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
            await loadDetails(seq);
        } catch (e) {
            if (seq !== loadSeq || !parent.isConnected) {
                return;
            }
            content.replaceChildren(
                h('p', { role: 'alert' }, 'Unable to load analytics. Check the UTC range and retry.'),
            );
            throw e;
        }
    };

    const applyRangeButton = button('Apply range', load);
    applyRangeButton.type = 'submit';
    const rangeForm = h(
        'form',
        { class: 'form-row', novalidate: '' },
        field('Range', range),
        field('Start (UTC)', start),
        field('End (exclusive UTC)', end),
        applyRangeButton,
    );
    let submittingRange = false;
    rangeForm.addEventListener('submit', event => {
        event.preventDefault();
        if (
            submittingRange ||
            applyRangeButton.disabled ||
            applyRangeButton.getAttribute('aria-busy') === 'true'
        ) {
            return;
        }
        submittingRange = true;
        try {
            applyRangeButton.click();
        } finally {
            submittingRange = false;
        }
    });

    parent.append(
        panel(
            'Reporting range',
            'Choose dates within the last 90 UTC days. End date is exclusive. Editing Start or End switches Range to Custom automatically.',
            rangeForm,
        ),
        content,
        details,
    );
    await load();
    if (!parent.isConnected) {
        return;
    }

    if (admin()) {
        const rates = await api<Rate[]>('analytics/pricing');
        if (!parent.isConnected) {
            return;
        }
        const model = input(state.settings?.value.model ?? DEFAULT_SETTINGS.model);
        const currency = input('');
        const price = input('');
        const effective = input(new Date().toISOString());
        const note = input('');
        const saveRateButton = button('Save estimated rate', async () => {
            const trimmedModel = model.value.trim();
            const parsed = parseRate({
                model: trimmedModel,
                revision: rates.find(r => r.model === trimmedModel)?.revision ?? 0,
                currency: currency.value.trim(),
                perMillion: price.value.trim(),
                effectiveAt: effective.value.trim(),
                note: note.value.trim(),
            });
            await api('analytics/pricing', 'PUT', parsed);
            if (render) {
                await render();
            } else {
                await load();
            }
            message('Pricing revision saved. Historical snapshots are unchanged.');
        });
        saveRateButton.type = 'submit';
        const priceHint =
            jevCostMultiplier(
                state.settings?.value.jevRegion ?? DEFAULT_SETTINGS.jevRegion ?? 'global',
                state.settings?.value.jevGateway ?? DEFAULT_SETTINGS.jevGateway ?? 'typesafe',
            ) > 1
                ? `US-only regional routing (${JEV_ENDPOINTS.us}) carries a ${JEV_US_COST_MULTIPLIER}x input-token multiplier. Include ${JEV_US_COST_MULTIPLIER}x in this rate if you want US-adjusted cost estimates.`
                : undefined;
        const pricingForm = h(
            'form',
            { class: 'form-stack', novalidate: '' },
            field('Model', model),
            field('Currency (three uppercase letters)', currency),
            field('Price per million input tokens (up to 6 decimals)', price, priceHint),
            field('Effective UTC timestamp', effective),
            field('Rate source / note (optional)', note),
            h('div', { class: 'actions' }, saveRateButton),
        );
        let submittingRate = false;
        pricingForm.addEventListener('submit', event => {
            event.preventDefault();
            if (
                submittingRate ||
                saveRateButton.disabled ||
                saveRateButton.getAttribute('aria-busy') === 'true'
            ) {
                return;
            }
            submittingRate = true;
            try {
                saveRateButton.click();
            } finally {
                submittingRate = false;
            }
        });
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
            pricingForm,
        );
        parent.append(editor);
    }
}
