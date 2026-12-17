import { api, blobRequest, fail } from '../api.js';
import { button, date, download, empty, field, h, input, panel, pretty, select, table } from '../dom.js';
import { confirmAction, modal } from '../modal.js';
import { can } from '../state.js';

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
                                    ...(row.matches ?? []).map((m: any) => {
                                        const provenanceLabel =
                                            m.provenance === 'exact_hash'
                                                ? 'Exact normalized-image match'
                                                : m.provenance === 'any_image'
                                                  ? 'Any-image policy'
                                                  : m.provenance === 'text'
                                                    ? `Native text · ${m.text?.status} · model probability ${m.probability} · digest ${m.text?.sampleSha256?.slice(0, 12)}`
                                                    : 'Jev estimate ' + m.probability;
                                        return h(
                                            'p',
                                            {},
                                            `${provenanceLabel} · Reference ${m.referenceId ?? 'none'} · ${row.reason ?? row.outcome ?? ''}`,
                                        );
                                    }),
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
    const searchForm = h(
        'form',
        { class: 'form-row', novalidate: '' },
        field('Record type', category),
        field('Search', search),
        searchButton,
        can('logs.export')
            ? button(
                  'Export events CSV',
                  async () =>
                      download(await blobRequest('events/export'), 'typecheck-events.csv'),
                  'quiet',
              )
            : null,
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
            results,
        ),
    );
    await load();
}
