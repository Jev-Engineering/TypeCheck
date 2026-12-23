import type { Match } from '../../../shared/domain.js';
import { api, blobRequest, fail, HttpError } from '../api.js';
import { badge, button, date, download, empty, field, h, input, panel, pretty, select, table } from '../dom.js';
import { confirmAction, modal } from '../modal.js';
import { can } from '../state.js';
import {
    choiceProbabilityLabels,
    extractMatchBoxes,
    formatPercent,
    renderBoxCoordinates,
    renderConfidenceMeter,
    renderProbabilityBars,
    resolveChannelLabel,
    scoreProbabilityLabels,
} from './rules.js';

export function renderLogMatchEvidence(
    m: Partial<Match>,
    contextDetail = '',
): HTMLElement {
    const suffix = contextDetail ? ` · ${contextDetail}` : '';
    const children: (HTMLElement | null)[] = [];

    if (m.score) {
        const scoreEv = m.score;
        const lowConf =
            scoreEv.status === 'low_confidence' ||
            Boolean(scoreEv.blockedReasons?.includes('low_confidence'));
        const actionLabel = scoreEv.decision?.action ?? scoreEv.selectedLevel.action;
        children.push(
            h(
                'div',
                { class: 'credential-status' },
                badge('SCORE', 'neutral'),
                badge(
                    `L${scoreEv.selectedLevel.score}: ${scoreEv.selectedLevel.label}`,
                    lowConf || scoreEv.eligible ? 'amber' : 'green',
                ),
                h(
                    'span',
                    {},
                    `Score ${scoreEv.score.toFixed(2)} · Confidence ${formatPercent(scoreEv.confidence)} · Action ${actionLabel}${suffix}`,
                ),
            ),
            renderConfidenceMeter('Rubric confidence', scoreEv.confidence, {
                lowConfidence: lowConf,
                gate: scoreEv.decision?.confidenceGate ?? null,
            }),
            renderProbabilityBars('Top score probabilities', scoreEv.probabilities, {
                labels: scoreProbabilityLabels(scoreEv),
                selectedKey: String(scoreEv.selectedLevel.score),
                maxRows: 5,
            }),
        );
    } else if (m.choice) {
        const choiceEv = m.choice;
        const lowConf =
            choiceEv.status === 'low_confidence' ||
            Boolean(choiceEv.blockedReasons?.includes('low_confidence'));
        const actionLabel = choiceEv.decision?.action ?? choiceEv.selectedCategory.action;
        const routedChannel = resolveChannelLabel(
            choiceEv.decision?.reviewChannelId ?? choiceEv.selectedCategory.reviewChannelId,
        );
        children.push(
            h(
                'div',
                { class: 'credential-status' },
                badge('CHOICE', 'neutral'),
                badge(
                    `${choiceEv.selectedCategory.label} (${choiceEv.choice})`,
                    lowConf || choiceEv.eligible ? 'amber' : 'green',
                ),
                h(
                    'span',
                    {},
                    `Confidence ${formatPercent(choiceEv.confidence)} · Action ${actionLabel} · Review channel: ${routedChannel}${suffix}`,
                ),
            ),
            renderConfidenceMeter('Classification confidence', choiceEv.confidence, {
                lowConfidence: lowConf,
                gate: choiceEv.decision?.confidenceGate ?? null,
            }),
            renderProbabilityBars('Top category probabilities', choiceEv.probabilities, {
                labels: choiceProbabilityLabels(choiceEv),
                selectedKey: choiceEv.choice,
                maxRows: 5,
            }),
        );
    } else if (m.content) {
        const c = m.content;
        const lowConf = Boolean(c.blockedReasons?.includes('low_confidence'));
        children.push(
            h(
                'p',
                {},
                `Image content · ${c.status} · depicted ${c.depictedProbability} · readability ${c.readability} · context ${c.context} · Reference ${m.referenceId ?? 'none'}${suffix}`,
            ),
            renderConfidenceMeter('Readability confidence', c.readabilityConfidence, {
                lowConfidence: lowConf,
            }),
            renderProbabilityBars('Readability probabilities', c.readabilityProbabilities, {
                selectedKey: c.readability,
                maxRows: 5,
            }),
            renderConfidenceMeter('Context confidence', c.contextConfidence, {
                lowConfidence: lowConf,
            }),
            renderProbabilityBars('Context probabilities', c.contextProbabilities, {
                selectedKey: c.context,
                maxRows: 5,
            }),
        );
    } else if (m.text) {
        const t = m.text;
        const lowConf = Boolean(t.blockedReasons?.includes('low_confidence'));
        children.push(
            h(
                'p',
                {},
                `Native text · ${t.status} · model probability ${m.probability} · digest ${t.sampleSha256?.slice(0, 12)} · Reference ${m.referenceId ?? 'none'}${suffix}`,
            ),
            renderConfidenceMeter('Context confidence', t.contextConfidence, {
                lowConfidence: lowConf,
            }),
            renderProbabilityBars('Context probabilities', t.contextProbabilities, {
                selectedKey: t.context,
                maxRows: 5,
            }),
        );
    } else {
        const provenanceLabel =
            m.provenance === 'exact_hash'
                ? 'Exact normalized-image match'
                : m.provenance === 'any_image'
                  ? 'Any-image policy'
                  : 'Jev estimate ' + m.probability;
        children.push(
            h(
                'p',
                {},
                `${provenanceLabel} · Reference ${m.referenceId ?? 'none'}${suffix}`,
            ),
        );
    }

    const boxes = extractMatchBoxes(m);
    if (boxes.length) {
        children.push(renderBoxCoordinates(boxes, false));
    }

    return h('div', { class: 'log-match-card' }, ...children);
}

export function logRowSummary(
    category: string,
    row: Record<string, any>,
): { primary: string; secondary: string; outcome: string } {
    if (category === 'actions') {
        const actionLabel = pretty(String(row.action ?? 'action'));
        const slotLabel = row.slot ? pretty(String(row.slot)) : '';
        const primary = slotLabel ? `${actionLabel} · ${slotLabel}` : actionLabel;
        const secondaryParts = [
            row.messageId ? `Message ${String(row.messageId)}` : '',
            row.detail ? String(row.detail) : '',
        ].filter(Boolean);
        return {
            primary,
            secondary: secondaryParts.join(' · '),
            outcome: pretty(String(row.status ?? '')),
        };
    }
    return {
        primary: String(row.userId ?? row.actor ?? ''),
        secondary: String(row.messageId ?? row.target ?? ''),
        outcome: pretty(String(row.actual ?? row.outcome ?? row.event ?? row.status ?? '')),
    };
}

interface LogCursor {
    before: string;
    beforeId?: string;
}

/** One segment of `events/export?cursor=`. Its `status` is explained in docs/LOG_PAGING.md. */
interface ExportSegment {
    status: string;
    rows: number;
    totalRetained: number | null;
    nextCursor: string | null;
    csv: string;
}

/**
 * The events CSV export and its status line. A log that fits in one request is saved as one file. A larger one is
 * saved in numbered parts, one request for each click, and is called complete only after its last part.
 */
function eventExport(parent: HTMLElement): { start: HTMLButtonElement; status: HTMLElement } {
    const status = h('div', { role: 'status' });
    let run = 0;
    let saved = 0;
    let retained = 0;

    function show(text: string, next?: HTMLElement): void {
        status.replaceChildren(
            h('p', { class: 'muted' }, text),
            ...(next ? [h('div', { class: 'actions wrap' }, next)] : []),
        );
    }

    async function savePart(id: number, part: number, cursor: string): Promise<void> {
        const segment = await api<ExportSegment>(`events/export?cursor=${encodeURIComponent(cursor)}`);
        if (id !== run || !parent.isConnected) {
            return;
        }
        const next = segment.status === 'more' ? segment.nextCursor : null;
        const ended = segment.status === 'complete' || segment.status === 'last' || segment.status === 'changed';
        // Without a recognized end or a new cursor the log is not covered, so report it instead of saving a last part.
        if (typeof segment.csv !== 'string' || (!ended && (!next || next === cursor))) {
            throw new Error('The export could not continue. The parts saved so far are not the whole log.');
        }
        download(
            new Blob([segment.csv], { type: 'text/csv;charset=utf-8' }),
            `typecheck-events-part-${part}.csv`,
        );
        saved += segment.rows;
        if (next) {
            // Only the first segment is counted.
            retained = segment.totalRetained ?? retained;
            show(
                `Saved part ${part}: ${saved} events so far${retained ? ` of about ${retained}` : ''}. The export is not complete yet.`,
                button(`Save part ${part + 1}`, () => savePart(id, part + 1, next), 'quiet'),
            );
        } else if (segment.status === 'changed') {
            show(
                `Saved part ${part}, the end of the log, but events were reviewed or deleted while the export ran and some may be missing. Export again for a complete copy.`,
            );
        } else {
            show(
                part === 1
                    ? `Export complete: ${saved} events in one part.`
                    : `Export complete: parts 1 to ${part} together hold ${saved} events.`,
            );
        }
    }

    const start = button(
        'Export events CSV',
        async () => {
            const id = ++run;
            saved = 0;
            retained = 0;
            status.replaceChildren();
            let blob: Blob;
            try {
                blob = await blobRequest('events/export');
            } catch (error) {
                if (error instanceof HttpError && error.message === 'export_requires_segments') {
                    return savePart(id, 1, 'start');
                }
                throw error;
            }
            download(blob, 'typecheck-events.csv');
        },
        'quiet',
    );
    return { start, status };
}

export async function logsPage(parent: HTMLElement): Promise<void> {
    const category = select(
        [
            ['events', 'Moderation events'],
            ['evaluations', 'Image evaluations'],
            ['audit', 'Administrative audit'],
            ['actions', 'Durable action ledger'],
        ],
        'events',
    );
    const search = input('');
    search.placeholder = 'Search IDs, actions, errors, or rules';
    const results = h('div', { 'aria-live': 'polite' });
    let loadSeq = 0;

    async function load(cursor?: LogCursor) {
        const seq = ++loadSeq;
        const selectedCategory = category.value;
        const params = new URLSearchParams({ q: search.value });
        if (cursor?.before) {
            params.set('before', cursor.before);
        }
        if (cursor?.beforeId) {
            params.set('beforeId', cursor.beforeId);
        }
        const response = await api(`${selectedCategory}?${params.toString()}`);
        if (seq !== loadSeq || !parent.isConnected) {
            return;
        }
        const nextBefore: string | null = response.nextBefore ?? null;
        const nextBeforeId: string | null = response.nextBeforeId ?? null;
        const isPaginated = Boolean(cursor?.before);

        results.replaceChildren(
            h(
                'p',
                { class: 'muted' },
                `${response.totalRetained} retained records · up to 100 shown on this page`,
            ),
        );

        const pagination = h(
            'div',
            { class: 'actions wrap' },
            isPaginated ? button('First page', () => load(), 'quiet') : null,
            nextBefore
                ? button(
                      'Next page',
                      () =>
                          load({
                              before: nextBefore,
                              ...(nextBeforeId ? { beforeId: nextBeforeId } : {}),
                          }),
                      'quiet',
                  )
                : null,
        );

        if (!response.items.length) {
            results.append(
                empty('No matching records', 'Try a different search or record category.'),
            );
            if (pagination.childNodes.length) {
                results.append(pagination);
            }
            return;
        }

        results.append(
            table(
                ['Time', 'Summary', 'Outcome', 'Details'],
                response.items.map((row: any) => {
                    const summary = logRowSummary(selectedCategory, row);
                    return [
                        date(row.createdAt),
                        h(
                            'div',
                            {},
                            summary.primary,
                            summary.secondary ? h('small', {}, summary.secondary) : null,
                        ),
                        summary.outcome,
                        button(
                            'View',
                            () => {
                                const body = h(
                                    'div',
                                    { class: 'form-stack' },
                                    ...(row.matches ?? []).map((m: Match) =>
                                        renderLogMatchEvidence(m, String(row.reason ?? row.outcome ?? '')),
                                    ),
                                    h('pre', { class: 'code-block' }, JSON.stringify(row, null, 2)),
                                );
                                const actions: HTMLElement[] = [];
                                let dialog: HTMLDialogElement;
                                if (selectedCategory === 'events' && can('rules.edit')) {
                                    for (const status of ['confirmed', 'false_positive', 'dismissed']) {
                                        actions.push(
                                            button(
                                                pretty(status),
                                                async () => {
                                                    if (
                                                        status === 'false_positive' &&
                                                        !(await confirmAction(
                                                            'Mark false positive?',
                                                            'This disables the associated rule and clears its approval. It does not undo an existing Discord sanction.',
                                                        ))
                                                    ) {
                                                        return;
                                                    }
                                                    await api(`events/${row.id}/review`, 'POST', {
                                                        status,
                                                        revision: row.revision,
                                                    });
                                                    dialog.close();
                                                    await load();
                                                },
                                                status === 'false_positive' ? 'danger' : 'quiet',
                                            ),
                                        );
                                    }
                                }
                                dialog = modal(
                                    'Event details',
                                    'Review labels never execute a moderation action. Submitted image bytes are not retained.',
                                    body,
                                    actions,
                                );
                            },
                            'quiet',
                        ),
                    ];
                }),
            ),
        );
        if (pagination.childNodes.length) {
            results.append(pagination);
        }
    }

    category.onchange = () => void load().catch(fail);
    const searchButton = button('Search', () => load());
    searchButton.type = 'submit';
    const exporter = can('logs.export') ? eventExport(parent) : null;
    const searchForm = h(
        'form',
        { class: 'form-row', novalidate: '' },
        field('Record type', category),
        field('Search', search),
        searchButton,
        exporter?.start,
    );
    let submittingSearch = false;
    searchForm.addEventListener('submit', event => {
        event.preventDefault();
        if (
            submittingSearch ||
            searchButton.disabled ||
            searchButton.getAttribute('aria-busy') === 'true'
        ) {
            return;
        }
        submittingSearch = true;
        try {
            searchButton.click();
        } finally {
            submittingSearch = false;
        }
    });

    parent.append(
        panel(
            'Search activity',
            'All results belong to this server. Credentials and original image bytes are excluded.',
            searchForm,
            exporter?.status,
            results,
        ),
    );
    await load();
}
