import type { Group, ReferenceImage } from '../../../shared/domain.js';
import { api, blobRequest, message } from '../api.js';
import { badge, base64, button, check, empty, field, h, input, panel, select } from '../dom.js';
import { confirmAction, modal } from '../modal.js';
import { can, type RuleView } from '../state.js';

function editImage(
    image: ReferenceImage,
    groups: Group[],
    render: () => Promise<void>,
): void {
    const name = input(image.name);
    const group = select(
        [['', 'No group'], ...groups.map(g => [g.id, g.name] as [string, string])],
        image.groupId ?? '',
    );
    const enabled = check('Enabled', image.enabled);
    const file = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif' });
    let dialog: HTMLDialogElement;
    dialog = modal(
        'Edit reference image',
        'Saving invalidates approvals for rules that depend on this reference.',
        h(
            'div',
            { class: 'form-stack' },
            field('Name', name),
            field('Group', group),
            enabled.node,
            field('Replace image (optional)', file),
        ),
        [
            button('Save image', async () => {
                const selected = file.files?.[0];
                await api(`images/${image.id}`, 'PUT', {
                    name: name.value,
                    groupId: group.value || null,
                    enabled: enabled.box.checked,
                    revision: image.revision,
                    ...(selected ? { base64: await base64(selected) } : {}),
                });
                dialog.close();
                await render();
            }),
        ],
    );
}

export async function libraryPage(
    parent: HTMLElement,
    render: () => Promise<void>,
): Promise<void> {
    const images = can('images.view') ? await api<ReferenceImage[]>('images') : [];
    const groups = can('images.view') ? await api<Group[]>('groups') : [];
    const rules = can('rules.view') ? await api<RuleView[]>('rules') : [];

    if (can('images.add')) {
        const files = h('input', {
            type: 'file',
            multiple: true,
            accept: 'image/png,image/jpeg,image/webp,image/gif',
        });
        const group = select(
            [['', 'No group'], ...groups.map(g => [g.id, g.name] as [string, string])],
            '',
        );
        parent.append(
            panel(
                'Add reference images',
                'Still PNG, JPEG, WebP, and GIF. Up to 8 MiB each. Animated images are rejected.',
                h(
                    'div',
                    { class: 'form-row' },
                    field('Select one or more images', files),
                    field('Image group', group),
                    button('Upload images', async () => {
                        if (!files.files?.length) {
                            throw new Error('Select an image');
                        }
                        let count = 0;
                        for (const file of Array.from(files.files)) {
                            await api('images', 'POST', {
                                name: file.name,
                                groupId: group.value || null,
                                enabled: true,
                                base64: await base64(file),
                            });
                            count++;
                        }
                        await render();
                        message(
                            `${count} reference images uploaded. Related rule approvals must be reviewed again.`,
                        );
                    }),
                ),
            ),
        );
    }

    const search = input('');
    search.placeholder = 'Search images by name';
    const grid = h('div', { class: 'image-grid' });
    let visible = 24;
    const thumbnails = new Map<string, Promise<Blob>>();
    const selected = new Set<string>();

    const renderImages = () => {
        grid.replaceChildren();
        const filtered = images.filter(i =>
            i.name.toLowerCase().includes(search.value.toLowerCase()),
        );
        for (const image of filtered.slice(0, visible)) {
            const preview = h('img', { alt: image.name, loading: 'lazy' });
            if (!thumbnails.has(image.id)) {
                thumbnails.set(image.id, blobRequest(`images/${image.id}/content`));
            }
            void thumbnails
                .get(image.id)!
                .then(b => {
                    if (!preview.isConnected) {
                        return;
                    }
                    const url = URL.createObjectURL(b);
                    preview.src = url;
                    preview.onload = () => URL.revokeObjectURL(url);
                })
                .catch(() => {
                    preview.alt = 'Preview unavailable';
                });
            const selection = check('Select', selected.has(image.id));
            selection.box.onchange = () => {
                if (selection.box.checked) {
                    selected.add(image.id);
                } else {
                    selected.delete(image.id);
                }
            };
            const linked = rules.filter(
                r =>
                    r.referenceId === image.id ||
                    (r.type === 'group' && r.groupId === image.groupId) ||
                    r.type === 'any_match',
            );
            grid.append(
                h(
                    'article',
                    { class: 'image-card' },
                    h('div', { class: 'image-preview' }, preview),
                    h(
                        'div',
                        { class: 'image-body' },
                        can('images.edit') || can('images.delete') ? selection.node : null,
                        h(
                            'div',
                            { class: 'card-heading' },
                            h('h3', {}, image.name),
                            badge(image.enabled ? 'ACTIVE' : 'DISABLED', image.enabled ? 'green' : 'neutral'),
                        ),
                        h(
                            'p',
                            { class: 'muted' },
                            groups.find(g => g.id === image.groupId)?.name ?? 'Ungrouped',
                        ),
                        h(
                            'p',
                            { class: 'small' },
                            linked.length
                                ? linked.map(r => `${r.name}: ${r.action}`).join(' · ')
                                : 'No visible matching rules',
                        ),
                        h(
                            'div',
                            { class: 'actions' },
                            can('images.edit')
                                ? button('Edit', () => editImage(image, groups, render), 'quiet')
                                : null,
                            can('images.delete')
                                ? button(
                                      'Remove',
                                      async () => {
                                          if (
                                              await confirmAction(
                                                  'Remove reference image?',
                                                  'Individual rules must be removed first. Related group/global approvals will become stale.',
                                              )
                                          ) {
                                              await api(`images/${image.id}`, 'DELETE', {
                                                  revision: image.revision,
                                              });
                                              await render();
                                          }
                                      },
                                      'danger',
                                  )
                                : null,
                        ),
                    ),
                ),
            );
        }
        if (filtered.length > visible) {
            grid.append(
                button(
                    'Show more images',
                    () => {
                        visible += 24;
                        renderImages();
                    },
                    'quiet',
                ),
            );
        }
        if (!filtered.length) {
            grid.append(
                empty(
                    'No reference images',
                    'Reference images stay in this server’s private storage. Submitted message images are not retained.',
                ),
            );
        }
    };

    search.oninput = () => {
        visible = 24;
        renderImages();
    };

    const bulk = async (remove: boolean) => {
        const chosen = images.filter(i => selected.has(i.id));
        if (!chosen.length) {
            throw new Error('Select reference images first');
        }
        if (
            !(await confirmAction(
                remove ? 'Remove selected images?' : 'Disable selected images?',
                'Individual rules must be removed before deleting a reference. Dependent approvals become stale. Changes run sequentially and may partially succeed.',
            ))
        ) {
            return;
        }
        let count = 0;
        try {
            for (const image of chosen) {
                await api(
                    `images/${image.id}`,
                    remove ? 'DELETE' : 'PUT',
                    remove
                        ? { revision: image.revision }
                        : {
                              name: image.name,
                              groupId: image.groupId,
                              enabled: false,
                              revision: image.revision,
                          },
                );
                count++;
            }
        } finally {
            await render();
            message(`${count} of ${chosen.length} selected images updated.`);
        }
    };

    parent.append(
        h(
            'div',
            { class: 'actions' },
            can('images.edit') ? button('Disable selected', () => bulk(false), 'quiet') : null,
            can('images.delete') ? button('Remove selected', () => bulk(true), 'danger') : null,
        ),
    );
    parent.append(
        panel(
            'Reference library',
            `${images.length} images · Changes to reference content invalidate affected approvals.`,
            field('Search', search),
            grid,
        ),
    );
    renderImages();

    if (can('images.edit')) {
        const name = input('');
        parent.append(
            panel(
                'Image groups',
                'Create a group rule to give every image in a group a default action.',
                h(
                    'div',
                    { class: 'form-row' },
                    field('Group name', name),
                    button('Create group', async () => {
                        await api('groups', 'POST', { name: name.value });
                        await render();
                    }),
                ),
                h(
                    'div',
                    { class: 'group-list' },
                    ...groups.map(g =>
                        h(
                            'div',
                            { class: 'group-row' },
                            h('strong', {}, g.name),
                            h(
                                'div',
                                { class: 'actions' },
                                button(
                                    'Rename',
                                    () => {
                                        const n = input(g.name);
                                        let dialog: HTMLDialogElement;
                                        dialog = modal(
                                            'Rename group',
                                            'Rules continue to refer to the same group.',
                                            field('Name', n),
                                            [
                                                button('Save', async () => {
                                                    await api(`groups/${g.id}`, 'PUT', {
                                                        name: n.value,
                                                        revision: g.revision,
                                                    });
                                                    dialog.close();
                                                    await render();
                                                }),
                                            ],
                                        );
                                    },
                                    'quiet',
                                ),
                                button(
                                    'Remove',
                                    async () => {
                                        if (
                                            await confirmAction(
                                                'Remove group?',
                                                'A group cannot be removed while images or rules still use it.',
                                            )
                                        ) {
                                            await api(`groups/${g.id}`, 'DELETE', {
                                                revision: g.revision,
                                            });
                                            await render();
                                        }
                                    },
                                    'danger',
                                ),
                            ),
                        ),
                    ),
                ),
            ),
        );
    }
}
