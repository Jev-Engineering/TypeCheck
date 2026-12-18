import type { Group, ReferenceImage } from '../../../shared/domain.js';
import { api, blobRequest, message } from '../api.js';
import { badge, base64, button, check, empty, field, h, input, panel, pretty, select } from '../dom.js';
import { confirmAction, modal } from '../modal.js';
import { can, type RuleView } from '../state.js';

let libraryFormCounter = 0;

function bindFormSubmit(form: HTMLFormElement, submitButton: HTMLButtonElement): HTMLFormElement {
    submitButton.type = 'submit';
    if (!form.contains(submitButton)) {
        if (!form.id) {
            form.id = `library-form-${++libraryFormCounter}`;
        }
        submitButton.setAttribute('form', form.id);
    }
    let submitting = false;
    form.addEventListener('submit', event => {
        event.preventDefault();
        if (
            submitting ||
            submitButton.disabled ||
            submitButton.getAttribute('aria-busy') === 'true'
        ) {
            return;
        }
        submitting = true;
        try {
            submitButton.click();
        } finally {
            submitting = false;
        }
    });
    return form;
}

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
    const saveButton = button('Save image', async () => {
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
    });
    const form = bindFormSubmit(
        h(
            'form',
            { class: 'form-stack', novalidate: '' },
            field('Name', name),
            field('Group', group),
            enabled.node,
            field('Replace image (optional)', file),
        ),
        saveButton,
    );
    dialog = modal(
        'Edit reference image',
        'Saving invalidates approvals for rules that depend on this reference.',
        form,
        [saveButton],
    );
}

export async function libraryPage(
    parent: HTMLElement,
    render: () => Promise<void>,
): Promise<void> {
    const [images, groups, rules] = await Promise.all([
        can('images.view') ? api<ReferenceImage[]>('images') : Promise.resolve<ReferenceImage[]>([]),
        can('images.view') ? api<Group[]>('groups') : Promise.resolve<Group[]>([]),
        can('rules.view') ? api<RuleView[]>('rules') : Promise.resolve<RuleView[]>([]),
    ]);
    if (!parent.isConnected) {
        return;
    }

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
        const uploadButton = button('Upload images', async () => {
            const list = Array.from(files.files ?? []);
            if (!list.length) {
                throw new Error('Select an image');
            }
            let uploaded = 0;
            const failures: string[] = [];
            for (const file of list) {
                try {
                    await api('images', 'POST', {
                        name: file.name,
                        groupId: group.value || null,
                        enabled: true,
                        base64: await base64(file),
                    });
                    uploaded++;
                } catch (error) {
                    const reason =
                        error instanceof Error ? pretty(error.message) : 'Upload failed';
                    failures.push(`${file.name}: ${reason}`);
                }
            }
            files.value = '';
            if (uploaded > 0) {
                await render();
            }
            if (failures.length) {
                message(
                    `${uploaded} of ${list.length} reference images uploaded; ${failures.length} failed (${failures.join('; ')}).`,
                    true,
                );
            } else {
                message(
                    `${uploaded} reference image${uploaded === 1 ? '' : 's'} uploaded. Related rule approvals must be reviewed again.`,
                );
            }
        });
        const uploadForm = bindFormSubmit(
            h(
                'form',
                { class: 'form-row', novalidate: '' },
                field('Select one or more images', files),
                field('Image group', group),
                uploadButton,
            ),
            uploadButton,
        );
        parent.append(
            panel(
                'Add reference images',
                'Still PNG, JPEG, WebP, and GIF. Up to 8 MiB each. Animated images are rejected.',
                uploadForm,
            ),
        );
    }

    const search = input('');
    search.placeholder = 'Search images by name';
    const thumbnailNotice = h('p', { class: 'notice error', role: 'status' });
    thumbnailNotice.hidden = true;
    const grid = h('div', { class: 'image-grid' });
    let visible = 24;
    const thumbnails = new Map<string, Promise<Blob>>();
    const activeUrls = new Set<string>();
    const failedThumbnails = new Set<string>();
    const selected = new Set<string>();
    let intersectionObserver: IntersectionObserver | null = null;
    let unmountObserver: MutationObserver | null = null;
    let renderSeq = 0;
    let disposed = false;

    const revokeActiveUrls = () => {
        for (const url of activeUrls) {
            URL.revokeObjectURL(url);
        }
        activeUrls.clear();
    };

    const cleanup = () => {
        if (disposed) {
            return;
        }
        disposed = true;
        renderSeq++;
        intersectionObserver?.disconnect();
        intersectionObserver = null;
        revokeActiveUrls();
        unmountObserver?.disconnect();
        unmountObserver = null;
        if (typeof window !== 'undefined') {
            window.removeEventListener('pagehide', cleanup);
        }
    };

    if (typeof MutationObserver !== 'undefined') {
        const root = parent.parentNode ?? (typeof document !== 'undefined' ? document.body : null);
        if (root) {
            unmountObserver = new MutationObserver(() => {
                if (!parent.isConnected) {
                    cleanup();
                }
            });
            unmountObserver.observe(root, { childList: true, subtree: true });
        }
    }
    if (typeof window !== 'undefined') {
        window.addEventListener('pagehide', cleanup);
    }

    const renderImages = () => {
        if (disposed || !parent.isConnected) {
            cleanup();
            return;
        }
        const seq = ++renderSeq;
        intersectionObserver?.disconnect();
        intersectionObserver = null;
        revokeActiveUrls();
        failedThumbnails.clear();
        thumbnailNotice.textContent = '';
        thumbnailNotice.hidden = true;
        grid.replaceChildren();

        const filtered = images.filter(i =>
            i.name.toLowerCase().includes(search.value.toLowerCase()),
        );
        const shown = filtered.slice(0, visible);
        const triggers = new WeakMap<Element, () => void>();

        const updateThumbnailNotice = () => {
            if (disposed || seq !== renderSeq || !parent.isConnected) {
                return;
            }
            if (failedThumbnails.size > 0) {
                thumbnailNotice.textContent = `${failedThumbnails.size} of ${shown.length} image preview${shown.length === 1 ? '' : 's'} failed to load. Image metadata remains available.`;
                thumbnailNotice.hidden = false;
            } else {
                thumbnailNotice.textContent = '';
                thumbnailNotice.hidden = true;
            }
        };

        if (typeof IntersectionObserver !== 'undefined') {
            intersectionObserver = new IntersectionObserver(
                entries => {
                    for (const entry of entries) {
                        if (!entry.isIntersecting) {
                            continue;
                        }
                        intersectionObserver?.unobserve(entry.target);
                        const trigger = triggers.get(entry.target);
                        if (trigger) {
                            triggers.delete(entry.target);
                            trigger();
                        }
                    }
                },
                { rootMargin: '200px 0px' },
            );
        }

        for (const image of shown) {
            const preview = h('img', { alt: image.name, loading: 'lazy' });
            const previewBox = h('div', { class: 'image-preview' }, preview);
            const markFailed = () => {
                if (disposed || seq !== renderSeq || !parent.isConnected) {
                    return;
                }
                preview.alt = 'Preview unavailable';
                if (!previewBox.querySelector('.thumbnail-error')) {
                    previewBox.append(
                        h('span', { class: 'muted small thumbnail-error' }, 'Preview unavailable'),
                    );
                }
                failedThumbnails.add(image.id);
                updateThumbnailNotice();
            };

            const loadThumbnail = () => {
                if (disposed || seq !== renderSeq || !parent.isConnected || !preview.isConnected) {
                    return;
                }
                if (!thumbnails.has(image.id)) {
                    thumbnails.set(image.id, blobRequest(`images/${image.id}/content`));
                }
                void thumbnails
                    .get(image.id)!
                    .then(b => {
                        if (
                            disposed ||
                            seq !== renderSeq ||
                            !parent.isConnected ||
                            !preview.isConnected
                        ) {
                            return;
                        }
                        const url = URL.createObjectURL(b);
                        activeUrls.add(url);
                        preview.onerror = () => {
                            if (activeUrls.delete(url)) {
                                URL.revokeObjectURL(url);
                            }
                            markFailed();
                        };
                        preview.src = url;
                    })
                    .catch(() => {
                        thumbnails.delete(image.id);
                        markFailed();
                    });
            };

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
                    previewBox,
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
            if (intersectionObserver) {
                triggers.set(preview, loadThumbnail);
                intersectionObserver.observe(preview);
            } else {
                loadThumbnail();
            }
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
    const searchForm = h('form', { class: 'form-stack', novalidate: '' }, field('Search', search));
    searchForm.addEventListener('submit', event => {
        event.preventDefault();
        visible = 24;
        renderImages();
    });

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
        const failures: string[] = [];
        for (const image of chosen) {
            try {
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
            } catch (error) {
                const reason = error instanceof Error ? pretty(error.message) : 'Update failed';
                failures.push(`${image.name}: ${reason}`);
            }
        }
        if (count > 0) {
            await render();
        }
        const verb = remove ? 'removed' : 'disabled';
        if (failures.length) {
            message(
                `${count} of ${chosen.length} selected images ${verb}; ${failures.length} failed (${failures.join('; ')}).`,
                true,
            );
        } else {
            message(`${count} of ${chosen.length} selected images ${verb}.`);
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
            searchForm,
            thumbnailNotice,
            grid,
        ),
    );
    renderImages();

    if (can('images.edit')) {
        const name = input('');
        const createGroupButton = button('Create group', async () => {
            const trimmed = name.value.trim();
            if (!trimmed) {
                throw new Error('Enter a group name.');
            }
            await api('groups', 'POST', { name: trimmed });
            await render();
            message('Group created.');
        });
        const createGroupForm = bindFormSubmit(
            h(
                'form',
                { class: 'form-row', novalidate: '' },
                field('Group name', name),
                createGroupButton,
            ),
            createGroupButton,
        );
        parent.append(
            panel(
                'Image groups',
                'Create a group rule to give every image in a group a default action.',
                createGroupForm,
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
                                        const saveGroupButton = button('Save', async () => {
                                            await api(`groups/${g.id}`, 'PUT', {
                                                name: n.value,
                                                revision: g.revision,
                                            });
                                            dialog.close();
                                            await render();
                                        });
                                        const renameForm = bindFormSubmit(
                                            h(
                                                'form',
                                                { class: 'form-stack', novalidate: '' },
                                                field('Name', n),
                                            ),
                                            saveGroupButton,
                                        );
                                        dialog = modal(
                                            'Rename group',
                                            'Rules continue to refer to the same group.',
                                            renameForm,
                                            [saveGroupButton],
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
