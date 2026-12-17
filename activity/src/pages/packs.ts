import { parseContent } from '../../../shared/content.js';
import type { Group, RecordBase, ReferenceImage, Rule } from '../../../shared/domain.js';
import type {
    Definition,
    ImportOptions,
    Pack,
    PackKind,
    PackPreview,
} from '../../../shared/packs.js';
import { api, fail, message } from '../api.js';
import { button, check, download, field, h, input, panel, pretty, select, table } from '../dom.js';
import { modal } from '../modal.js';
import { state, type SettingsVersion } from '../state.js';
import { editRule } from './rules.js';

type StoredDefinition = Definition & RecordBase;

interface PackHistoryEntry {
    id: string;
    versions: string[];
    status: string;
}

const DEFINITION_TEXT_KEYS = [
    'question',
    'positive',
    'negative',
    'exceptions',
    'contextRequirements',
] as const;

async function editDefinition(
    definition: StoredDefinition,
    render: () => Promise<void>,
): Promise<void> {
    const name = input(definition.name);
    const content = structuredClone(definition.content);
    const body = h('div', { class: 'form-stack' }, field('Definition name', name));
    const fields: Partial<Record<(typeof DEFINITION_TEXT_KEYS)[number], HTMLTextAreaElement>> = {};
    for (const key of DEFINITION_TEXT_KEYS) {
        const area = h('textarea', { rows: 4, value: content[key] });
        fields[key] = area;
        body.append(field(pretty(key), area));
    }
    const dialog = modal(
        'Edit image-analysis definition',
        'Existing rules retain their own prompt snapshots.',
        body,
        [
            button('Save definition', async () => {
                for (const key of DEFINITION_TEXT_KEYS) {
                    content[key] = fields[key]!.value;
                }
                await api('packs/definitions/' + definition.id, 'PUT', {
                    revision: definition.revision,
                    name: name.value,
                    content: parseContent(content),
                });
                dialog.close();
                await render();
            }),
        ],
    );
}

export async function packsPage(
    parent: HTMLElement,
    render: () => Promise<void>,
): Promise<void> {
    parent.classList.add('packs-page');
    const [starters, images, groups, rules, definitions] = await Promise.all([
        api<{ id: string; name: string; description: string }[]>('packs/starters'),
        api<ReferenceImage[]>('images'),
        api<Group[]>('groups'),
        api<Rule[]>('rules'),
        api<StoredDefinition[]>('packs/definitions'),
    ]);

    const downloadPack = (pack: Pack) => {
        download(
            new Blob([JSON.stringify(pack, null, 2)], { type: 'application/json' }),
            pack.id + '.typecheck.json',
        );
    };

    let loaded: Pack | null = null;
    let plan: PackPreview | null = null;
    let options: ImportOptions = {};
    const previewArea = h('div', { 'aria-live': 'polite' });
    const mappingsArea = h('div', { class: 'form-stack' });
    const conflictsArea = h('div', { class: 'form-stack' });
    const policy = check(
        'Apply portable policy settings and delegated permissions',
        false,
        'Requires mappings. Turns global enforcement and high-impact sanctions off. Existing grants with different capabilities must be reconciled in Permissions first.',
    );
    const restore = check(
        'Restore components previously deleted from this pack',
        false,
        'Explicitly adds removed examples again. Leave off to preserve deletions.',
    );
    const mappings: Record<string, HTMLSelectElement> = {};
    const choices: Record<string, HTMLSelectElement> = {};

    const refreshOptions = () => {
        options = {
            policy: policy.box.checked,
            restoreDeleted: restore.box.checked,
            mappings: Object.fromEntries(
                Object.entries(mappings)
                    .filter(([, v]) => v.value)
                    .map(([k, v]) => [k, v.value]),
            ),
            choices: Object.fromEntries(
                Object.entries(choices).map(([k, v]) => [k, v.value as 'keep' | 'replace']),
            ),
        };
    };

    const invalidate = () => {
        plan = null;
        apply.disabled = true;
        apply.dataset.locked = 'true';
    };

    const previewButton = button('Validate and preview import', async () => {
        if (!loaded) {
            throw Error('Choose a file or starter first');
        }
        refreshOptions();
        plan = await api<PackPreview>('packs/preview', 'POST', { pack: loaded, options });
        for (const c of plan.components.filter(
            item => !['addition', 'previously deleted'].includes(item.status),
        )) {
            if (!choices[c.id]) {
                const choice = select(
                    [
                        ['keep', 'Keep destination (safe default)'],
                        ['replace', 'Replace with pack version; remove approval'],
                    ],
                    'keep',
                );
                choices[c.id] = choice;
                choice.addEventListener('change', invalidate);
                conflictsArea.append(field(c.name + ' · ' + c.status, choice));
            }
        }
        previewArea.replaceChildren(
            panel(
                'Import preview',
                `${plan.pack.id} · ${plan.pack.version}`,
                h('p', {}, plan.pack.description),
                ...plan.warnings.map(w => h('p', { class: 'notice' }, w)),
                table(
                    ['Component', 'Type', 'Change', 'Decision', 'Dependencies'],
                    plan.components.map(c => [
                        c.name,
                        c.kind,
                        c.status,
                        c.choice,
                        c.dependencies.join(', ') || 'None',
                    ]),
                ),
                h('h3', {}, 'Intended rule behavior'),
                ...plan.intendedRules.map(r =>
                    h(
                        'p',
                        {},
                        `${r.name}: ${r.policy.type}, ${r.policy.action}, threshold ${r.policy.threshold}. Source enabled=${r.policy.enabled}, automatic=${r.policy.automatic}. Imported enabled=false, automatic=false, approval required.`,
                    ),
                ),
                h(
                    'details',
                    {},
                    h('summary', {}, 'Included policy settings (destination values require mapping)'),
                    h('pre', {}, JSON.stringify(plan.intendedSettings, null, 2)),
                ),
                h('h3', {}, 'Policy changes and permissions'),
                h(
                    'p',
                    {},
                    policy.box.checked
                        ? 'Policy application selected; mappings will be used.'
                        : 'Policy application is off; existing settings and grants will be kept.',
                ),
                table(
                    ['Setting', 'Destination', 'Pack intent'],
                    plan.policyChanges.map(c => [
                        c.setting,
                        JSON.stringify(c.destination),
                        JSON.stringify(c.intended),
                    ]),
                ),
                table(
                    ['Destination role / binding', 'Capabilities', 'Grant decision'],
                    plan.grants.map(g => [g.role, g.capabilities.join(', '), g.status]),
                ),
                h('h3', {}, 'Validation evidence'),
                ...(plan.evidence.length
                    ? plan.evidence.map(e => h('p', {}, `${e.kind}: ${e.status}. Source: ${e.source}`))
                    : [h('p', {}, 'No validation evidence supplied.')]),
                h('small', {}, 'Pack digest: ' + plan.digest),
            ),
        );
        apply.disabled = false;
        apply.dataset.locked = 'false';
    });

    const apply = button('Apply this preview', async () => {
        if (!loaded || !plan) {
            throw Error('Preview required');
        }
        const result = await api('packs/apply', 'POST', {
            pack: loaded,
            options,
            token: plan.token,
        });
        if (options.policy) {
            state.settings = await api<SettingsVersion>('settings');
            const badgeEl = document.querySelector('.topbar .badge');
            if (badgeEl) {
                badgeEl.textContent = 'MONITOR ONLY';
                badgeEl.className = 'badge amber';
            }
        }
        invalidate();
        previewArea.append(
            panel(
                'Import complete',
                'Saved atomically; audit receipt recorded.',
                h('p', {}, `${result.added} added · ${result.replaced} replaced · ${result.kept} kept`),
                h(
                    'p',
                    {},
                    'Review rules, map channels, test with your examples, approve the destination configuration, then enable automatic enforcement separately.',
                ),
            ),
        );
        message('Pack imported. Automatic enforcement is off for imported rules.');
    });
    apply.disabled = true;
    apply.dataset.locked = 'true';

    const load = (p: Pack) => {
        if (
            !Array.isArray(p.components) ||
            p.components.length > 1000 ||
            (p.policy?.bindings?.length ?? 0) > 1000
        ) {
            throw Error('Invalid pack or component limit exceeded');
        }
        loaded = p;
        plan = null;
        apply.disabled = true;
        for (const k of Object.keys(mappings)) {
            delete mappings[k];
        }
        for (const k of Object.keys(choices)) {
            delete choices[k];
        }
        conflictsArea.replaceChildren();
        mappingsArea.replaceChildren();
        previewArea.replaceChildren(
            h('p', { class: 'notice' }, `${p.id} · ${p.version} loaded. Validate before applying.`),
        );
        for (const b of p.policy?.bindings ?? []) {
            const values = b.kind === 'role' ? state.meta.roles : state.meta.channels;
            const choice = select(
                [
                    ['', 'Choose destination ' + b.kind],
                    ...values.map(v => [v.id, v.name ?? v.id] as [string, string]),
                ],
                '',
            );
            mappings[b.id] = choice;
            choice.addEventListener('change', invalidate);
            mappingsArea.append(field(b.purpose + ' · ' + b.id, choice));
        }
    };

    policy.box.addEventListener('change', invalidate);
    restore.box.addEventListener('change', invalidate);

    parent.append(
        panel(
            'Start with a pack',
            'Editable starting points. Human review, software compatibility, measured model evaluation and live validation are separate evidence categories.',
            ...starters.map(s =>
                h(
                    'div',
                    { class: 'pack-starter' },
                    h('div', {}, h('h3', {}, s.name), h('p', { class: 'muted' }, s.description)),
                    button(
                        'Select ' + s.name,
                        async () => {
                            loaded = null;
                            invalidate();
                            previewButton.disabled = true;
                            try {
                                load(await api<Pack>('packs/starter/' + s.id));
                            } finally {
                                previewButton.disabled = false;
                            }
                        },
                        'quiet',
                    ),
                ),
            ),
        ),
    );

    const file = h('input', { type: 'file', accept: '.json,.typecheck.json,application/json' });
    file.addEventListener('change', () => {
        void (async () => {
            const f = file.files?.[0];
            if (!f) {
                return;
            }
            if (f.size > 48 * 1024 * 1024) {
                throw Error('Pack exceeds 48 MiB');
            }
            load(JSON.parse(await f.text()));
        })().catch(fail);
    });
    parent.append(
        panel(
            'Import a pack',
            'Upload → validate and preview → resolve conflicts and mappings → preview again → apply.',
            field('Pack file', file),
            policy.node,
            restore.node,
            mappingsArea,
            conflictsArea,
            h('div', { class: 'actions wrap' }, previewButton, apply),
            previewArea,
        ),
    );

    const selected: { kind: PackKind; id: string; box: HTMLInputElement }[] = [];
    const selection = h('div', { class: 'pack-component-list' });
    for (const [kind, items] of [
        ['groups', groups],
        ['images', images],
        ['definitions', definitions],
        ['rules', rules],
    ] as const) {
        for (const item of items) {
            const c = check(`${kind}: ${item.name}`, false);
            selected.push({ kind, id: item.id, box: c.box });
            selection.append(c.node);
        }
    }
    const complete = check(
        'Complete configuration',
        false,
        'All reference images, groups, image/text rules, prompt definitions, policy settings and delegated permissions. Excludes credentials, history, jobs and operational state. Destination channels and roles become mapping placeholders.',
    );
    const name = input('my-moderation-pack');
    const version = input('1.0.0');
    const exportArea = h('div');
    let exported: Pack | null = null;
    parent.append(
        panel(
            'Export components or a complete setup',
            'Required image and group dependencies are included automatically. Settings travel as policy; applying them is explicit at the destination.',
            field('Pack identity (lowercase letters, numbers and hyphens)', name),
            field('Pack version', version),
            complete.node,
            h(
                'details',
                {},
                h('summary', {}, 'Select individual components or a collection'),
                selection,
            ),
            button('Preview export', async () => {
                exported = await api<Pack>('packs/export', 'POST', {
                    complete: complete.box.checked,
                    components: selected
                        .filter(c => c.box.checked)
                        .map(({ kind, id }) => ({ kind, id })),
                    name: name.value,
                    version: version.value,
                });
                exportArea.replaceChildren(
                    h(
                        'p',
                        {},
                        `${exported.components.length} components · ${exported.assets.length} bundled images. Dependencies resolved.`,
                    ),
                    table(
                        ['Included component', 'Type', 'Dependencies'],
                        exported.components.map(c => [
                            c.name,
                            c.kind,
                            c.dependencies.join(', ') || 'None',
                        ]),
                    ),
                    button('Download pack file', () => downloadPack(exported!)),
                );
            }),
            exportArea,
        ),
    );

    const history = await api<PackHistoryEntry[]>('packs/history');
    if (history.length) {
        parent.append(
            panel(
                'Imported pack evidence',
                'Historical declarations remain separate from destination approval.',
                table(
                    ['Pack', 'Imported versions', 'Evidence status'],
                    history.map(r => [r.id, r.versions.join(', '), r.status]),
                ),
            ),
        );
    }
    if (definitions.length) {
        parent.append(
            panel(
                'Saved image-analysis definitions',
                'Standalone prompts are editable. Rules contain independent snapshots; editing a definition does not silently change a rule.',
                ...definitions.map(d =>
                    h(
                        'div',
                        {},
                        h('h3', {}, d.name),
                        h('p', {}, d.content.question),
                        button(
                            'Create rule from ' + d.name,
                            () => editRule(render, undefined, d.content),
                            'quiet',
                        ),
                        button('Edit definition', () => editDefinition(d, render), 'quiet'),
                    ),
                ),
            ),
        );
    }
}
