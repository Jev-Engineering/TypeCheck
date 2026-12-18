import type { AnalyticsReport } from '../../../shared/analytics.js';
import type { HistoricalScan, ScanStatus } from '../../../shared/historical.js';
import { api } from '../api.js';
import { channelMultiSelect } from '../channel-selectors.js';
import { badge, button, field, h, input, panel, pretty, select, table } from '../dom.js';
import { modal } from '../modal.js';
import { admin, state, type Metadata } from '../state.js';
import { bucketTable } from './costs.js';

const DISCORD_EPOCH_MS = 1420070400000;
const DAY_MS = 86400000;
const TERMINAL_SCAN_STATUSES = new Set<ScanStatus>([
    'completed',
    'completed_with_gaps',
    'cancelled',
    'failed',
]);

export function parseScanDate(
    value: string,
    label: string,
    nowMs = Date.now(),
): string | null {
    const trimmed = value.trim();
    if (!trimmed) {
        return null;
    }
    const ms = Date.parse(trimmed);
    if (!Number.isFinite(ms)) {
        throw new Error(`${label} must be a valid date and time.`);
    }
    if (ms < DISCORD_EPOCH_MS) {
        throw new Error(`${label} cannot be earlier than 2015-01-01 UTC.`);
    }
    if (ms > nowMs) {
        throw new Error(`${label} cannot be in the future.`);
    }
    return new Date(ms).toISOString();
}

export function clampScanAnalyticsRange(
    createdAt: string,
    nowMs = Date.now(),
): {
    start: string;
    end: string;
    fallbackStart: string;
    fallbackEnd: string;
    clamped: boolean;
} {
    const todayMidnight = Date.parse(new Date(nowMs).toISOString().slice(0, 10));
    // Leave a 1-day margin inside the 90-day UTC window to absorb client/server clock skew.
    const minStartMs = todayMidnight - 88 * DAY_MS;
    const endMs = todayMidnight + DAY_MS;
    const parsedDay = Date.parse(createdAt.slice(0, 10));
    const createdDayMs = Number.isFinite(parsedDay) ? parsedDay : todayMidnight;
    const clamped = createdDayMs < minStartMs;
    const startMs = Math.min(todayMidnight, Math.max(createdDayMs, minStartMs));
    const fallbackEndMs = todayMidnight;
    const fallbackStartMs = Math.min(fallbackEndMs - DAY_MS, startMs);
    return {
        start: new Date(startMs).toISOString().slice(0, 10),
        end: new Date(endMs).toISOString().slice(0, 10),
        fallbackStart: new Date(fallbackStartMs).toISOString().slice(0, 10),
        fallbackEnd: new Date(fallbackEndMs).toISOString().slice(0, 10),
        clamped,
    };
}

export function scanControlState(
    scan: Pick<HistoricalScan, 'status' | 'counters' | 'budgets'>,
): Record<'pause' | 'resume' | 'cancel', boolean> {
    if (TERMINAL_SCAN_STATUSES.has(scan.status)) {
        return { pause: false, resume: false, cancel: false };
    }
    if (scan.status === 'running' || scan.status === 'throttled') {
        return { pause: true, resume: false, cancel: true };
    }
    if (scan.status === 'budget_paused') {
        return { pause: false, resume: false, cancel: true };
    }
    const budgetRemaining =
        scan.counters.messages < scan.budgets.messages &&
        scan.counters.images < scan.budgets.images &&
        scan.counters.requests < scan.budgets.requests;
    return { pause: false, resume: budgetRemaining, cancel: true };
}

function scanStatusBadgeKind(status: ScanStatus): string {
    if (status === 'completed') {
        return 'green';
    }
    if (status === 'failed' || status === 'cancelled') {
        return 'red';
    }
    return 'amber';
}

export async function historicalPage(
    parent: HTMLElement,
    render: () => Promise<void>,
): Promise<void> {
    if (!admin()) {
        throw new Error('server_management_required');
    }
    const [scans, meta] = await Promise.all([
        api<HistoricalScan[]>('scans'),
        api<Metadata>('meta'),
    ]);
    if (!parent.isConnected) {
        return;
    }
    state.meta = meta;

    const scope = select(
        [
            ['all', 'All eligible channels'],
            ['selected', 'Selected channels'],
        ],
        'all',
    );
    const selected = channelMultiSelect(
        'Selected channels (multiple selection)',
        state.meta.channels,
        [],
    );
    const selectedUnavailable = selected.input.disabled;
    const exclusions = channelMultiSelect('Excluded channels', state.meta.channels, []);

    const updateScope = () => {
        const all = scope.value === 'all';
        selected.node.hidden = all;
        selected.input.disabled = all || selectedUnavailable;
    };
    scope.onchange = updateScope;
    updateScope();

    const from = input('', 'datetime-local');
    from.min = '2015-01-01T00:00';
    const to = input('', 'datetime-local');
    to.min = '2015-01-01T00:00';
    const messages = input('10000', 'number');
    messages.min = '1';
    messages.max = '1000000';
    messages.step = '1';
    const images = input('1000', 'number');
    images.min = '1';
    images.max = '1000000';
    images.step = '1';
    const requests = input('1000', 'number');
    requests.min = '1';
    requests.max = '1000000';
    requests.step = '1';

    const body = () => {
        const nowMs = Date.now();
        const fromIso = parseScanDate(from.value, 'From date', nowMs);
        const toIso = parseScanDate(to.value, 'Before date', nowMs);
        if (fromIso && toIso && Date.parse(fromIso) >= Date.parse(toIso)) {
            throw new Error('From date must be earlier than Before date.');
        }
        const selectedChannels = selected.values();
        if (scope.value === 'selected' && !selectedChannels.length) {
            throw new Error(
                'Select at least one channel or switch scope to All eligible channels.',
            );
        }
        const budgets = {
            messages: Number(messages.value),
            images: Number(images.value),
            requests: Number(requests.value),
        };
        for (const [label, value] of Object.entries(budgets)) {
            if (!Number.isSafeInteger(value) || value < 1 || value > 1000000) {
                throw new Error(`${pretty(label)} budget must be an integer between 1 and 1,000,000.`);
            }
        }
        return {
            channels: scope.value === 'all' ? 'all' : selectedChannels,
            exclusions: exclusions.values(),
            from: fromIso,
            to: toIso,
            budgets,
        };
    };

    const previewButton = button('Preview scope and budgets', async () => {
        const payload = body();
        const plan = await api<HistoricalScan>('scans/preview', 'POST', payload);
        let dialog: HTMLDialogElement;
        dialog = modal(
            'Review historical scope',
            plan.threadCoverage,
            h(
                'div',
                {},
                h('p', {}, 'Upper cutoff: ' + plan.cutoff),
                h(
                    'p',
                    {},
                    `${plan.budgets.messages} messages / ${plan.budgets.images} images / ${plan.budgets.requests} provider attempts`,
                ),
                table(
                    ['Channel', 'Coverage', 'Reason'],
                    plan.channels.map(c => [c.name, c.status, c.reason ?? 'Eligible']),
                ),
            ),
            [
                button('Start review-only scan', async () => {
                    await api('scans', 'POST', { ...payload, to: plan.cutoff });
                    dialog.close();
                    await render();
                }),
            ],
        );
    });
    previewButton.type = 'submit';

    const scanForm = h(
        'form',
        { class: 'form-stack', novalidate: '' },
        field('Scope', scope),
        selected.node,
        exclusions.node,
        h(
            'div',
            { class: 'form-row' },
            field('From (optional, local time)', from),
            field('Before (optional, local time)', to),
        ),
        h(
            'div',
            { class: 'form-row' },
            field('Message budget', messages),
            field('Image budget', images),
            field('Provider attempt budget', requests),
        ),
        h('div', { class: 'actions' }, previewButton),
    );
    let submittingScan = false;
    scanForm.addEventListener('submit', event => {
        event.preventDefault();
        if (
            submittingScan ||
            previewButton.disabled ||
            previewButton.getAttribute('aria-busy') === 'true'
        ) {
            return;
        }
        submittingScan = true;
        try {
            previewButton.click();
        } finally {
            submittingScan = false;
        }
    });

    parent.append(
        panel(
            'Historical image scan',
            'Review only. Existing messages are evaluated without deleting messages or punishing members. Threads, archived threads and forum/media posts are excluded.',
            scanForm,
        ),
    );
    parent.append(
        h(
            'p',
            { class: 'muted' },
            'Progress survives closing this Activity. Refresh to update. Usage and estimated costs appear in Cost & Usage under moderation; scan attempt reservations include interrupted work. Unknown usage or missing pricing is never treated as free.',
        ),
    );

    for (const scan of scans) {
        const c = scan.counters;
        const controls = scanControlState(scan);
        const isTerminal = TERMINAL_SCAN_STATUSES.has(scan.status);

        const actionButtons = (['pause', 'resume', 'cancel'] as const).map(action => {
            const enabled = controls[action];
            const btn = button(
                pretty(action),
                async () => {
                    if (!enabled) {
                        return;
                    }
                    await api('scans/' + scan.id + '/' + action, 'POST', {});
                    await render();
                },
                action === 'cancel' ? 'danger' : 'quiet',
            );
            btn.disabled = !enabled;
            btn.dataset.locked = String(!enabled);
            return btn;
        });

        parent.append(
            panel(
                'Scan ' + scan.id,
                pretty(scan.status),
                h(
                    'p',
                    {},
                    badge(pretty(scan.status).toUpperCase(), scanStatusBadgeKind(scan.status)),
                    ' Cutoff ' + scan.cutoff + ' · ' + (scan.reason ?? 'Review only'),
                ),
                h('p', {}, scan.threadCoverage),
                button(
                    'Scan usage and cost',
                    async () => {
                        const range = clampScanAnalyticsRange(scan.createdAt);
                        const fetchReport = (start: string, end: string) =>
                            api<AnalyticsReport>(
                                'analytics/summary?' +
                                    new URLSearchParams({
                                        range: 'custom',
                                        start,
                                        end,
                                        correlationId: scan.id,
                                    }).toString(),
                            );
                        let report: AnalyticsReport;
                        try {
                            report = await fetchReport(range.start, range.end);
                        } catch (error) {
                            if (
                                error instanceof Error &&
                                error.message === 'range_outside_90_day_window'
                            ) {
                                report = await fetchReport(range.fallbackStart, range.fallbackEnd);
                            } else {
                                throw error;
                            }
                        }
                        modal(
                            'Scan usage',
                            'Provider ledger for this scan. Estimates exclude unknown usage or missing prices; reservations are not proof of dispatch.',
                            h(
                                'div',
                                { class: 'form-stack' },
                                range.clamped
                                    ? h(
                                          'p',
                                          { class: 'notice' },
                                          'Analytics cover the last 90 UTC days; scan activity prior to this window is excluded.',
                                      )
                                    : null,
                                bucketTable(report.buckets),
                            ),
                            [],
                        );
                    },
                    'quiet',
                ),
                h(
                    'p',
                    {},
                    `${c.messages} messages · ${c.images} images · ${c.matches} matches · ${c.skipped} skipped · ${c.failed} failures · ${c.requests} request reservations · ${c.reused} reused results`,
                ),
                h(
                    'p',
                    {},
                    'Next eligible retry: ' +
                        (scan.nextAttempt < 8640000000000000
                            ? new Date(scan.nextAttempt).toISOString()
                            : 'Paused or terminal'),
                ),
                table(
                    ['Channel', 'Coverage', 'Reason', 'Before cursor'],
                    scan.channels.map(ch => [ch.name, ch.status, ch.reason ?? '', ch.before]),
                ),
                scan.failures.length
                    ? table(
                          ['Channel', 'Message', 'Failure'],
                          scan.failures.map(f => [f.channel, f.message ?? '', f.reason]),
                      )
                    : null,
                isTerminal
                    ? h('p', { class: 'muted' }, 'This scan has reached a terminal state; controls are disabled.')
                    : scan.status === 'budget_paused'
                      ? h(
                            'p',
                            { class: 'muted' },
                            'Scan budget exhausted; cancel this scan or start a new scan with updated budgets.',
                        )
                      : null,
                h('div', { class: 'actions' }, ...actionButtons),
            ),
        );
    }
}
