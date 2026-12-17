import { api, blobRequest, fail } from '../api.js';
import { button, date, download, empty, field, h, input, panel, pretty, select, table } from '../dom.js';
import { confirmAction, modal } from '../modal.js';
import { can } from '../state.js';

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
    const results = h('div');
    let next: string | null = null;

    async function load(before?: string) {
        const response = await api(
            `${category.value}?q=${encodeURIComponent(search.value)}${before ? '&before=' + encodeURIComponent(before) : ''}`,
        );
        next = response.nextBefore;
        results.replaceChildren(
            h(
                'p',
                { class: 'muted' },
                `${response.totalRetained} retained records · up to 100 shown on this page`,
            ),
        );
        if (!response.items.length) {
            results.append(
                empty('No matching records', 'Try a different search or record category.'),
            );
            return;
        }
        results.append(
            table(
                ['Time', 'Summary', 'Outcome', 'Details'],
                response.items.map((row: any) => [
                    date(row.createdAt),
                    h(
                        'div',
                        {},
                        row.userId ?? row.actor ?? '',
                        h('small', {}, row.messageId ?? row.target ?? ''),
                    ),
                    pretty(row.actual ?? row.outcome ?? row.event ?? row.status ?? ''),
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
                            if (category.value === 'events' && can('rules.edit')) {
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
                ]),
            ),
        );
        if (next) {
            results.append(button('Next page', () => load(next!), 'quiet'));
        }
    }

    category.onchange = () => void load().catch(fail);
    parent.append(
        panel(
            'Search activity',
            'All results belong to this server. Credentials and original image bytes are excluded.',
            h(
                'div',
                { class: 'form-row' },
                field('Record type', category),
                field('Search', search),
                button('Search', () => load()),
                can('logs.export')
                    ? button(
                          'Export events CSV',
                          async () =>
                              download(await blobRequest('events/export'), 'typecheck-events.csv'),
                          'quiet',
                      )
                    : null,
            ),
            results,
        ),
    );
    await load();
}
