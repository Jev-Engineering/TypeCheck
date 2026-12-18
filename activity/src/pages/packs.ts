import { CONTENT_VERSION, parseContent } from '../../../shared/content.js';
import type { Group, ReferenceImage, Rule } from '../../../shared/domain.js';
import {
    PACK_FORMAT,
    PACK_FORMAT_V2,
    PACK_LIMITS,
    detectPackV2Features,
    type Definition,
    type ImportOptions,
    type Pack,
    type PackFormat,
    type PackKind,
    type PackPreview,
    type PackSelection,
} from '../../../shared/packs.js';
import { api, fail, message } from '../api.js';
import { channelSelect } from '../channel-selectors.js';
import { badge, button, check, download, field, h, input, panel, select, table } from '../dom.js';
import { modal } from '../modal.js';
import { state, type Metadata, type SettingsVersion } from '../state.js';
import { sortRoles } from './permissions.js';
import { editRule, parseSupportingPredicates } from './rules.js';

interface PackHistoryEntry {
    id: string;
    versions: string[];
    status: string;
}

interface StarterSummary {
    id: string;
    name: string;
    description: string;
    format?: PackFormat;
    v2Features?: string[];
}

const V2_FEATURE_LABELS: Record<string, string> = {
    score: 'score',
    choice: 'choice',
    box: 'box',
    confidence_gate: 'confidence gate',
    exemplars: 'exemplars',
    embeds: 'embeds',
    multimodal: 'multimodal',
    long_context: '262K context',
    reply_context: 'reply context',
    jev_routing: 'Jev routing',
};

function packFormatBadge(format?: PackFormat): HTMLSpanElement {
    return format === PACK_FORMAT_V2 ? badge('PACK V2', 'green') : badge('PACK V1', 'neutral');
}

function packCapabilityBadges(format?: PackFormat, features: readonly string[] = []): HTMLDivElement {
    return h(
        'div',
        { class: 'actions wrap' },
        packFormatBadge(format),
        ...features.map(feature => badge(V2_FEATURE_LABELS[feature] ?? feature, 'amber')),
    );
}

function describeIntendedRule(r: PackPreview['intendedRules'][number]): string {
    const extras: string[] = [];
    if (r.policy.score) {
        extras.push(`score levels=${r.policy.score.levels.length}`);
    }
    if (r.policy.choice) {
        extras.push(`choice categories=${r.policy.choice.categories.length}`);
    }
    if (r.policy.localize) {
        extras.push('box localize=true');
    }
    if (r.policy.confidenceGate !== undefined && r.policy.confidenceGate !== null) {
        extras.push(`confidenceGate=${r.policy.confidenceGate}`);
    }
    if (r.policy.exemplars?.length) {
        extras.push(`exemplars=${r.policy.exemplars.length}`);
    }
    const extraText = extras.length ? ` (${extras.join(', ')})` : '';
    return `${r.name}: ${r.policy.type}, ${r.policy.action}, threshold ${r.policy.threshold}${extraText}. Source enabled=${r.policy.enabled}, automatic=${r.policy.automatic}. Imported enabled=false, automatic=false, approval required.`;
}

const DEFINITION_TEXT_FIELDS = [
    ['question', 'Yes/no question', 3, 1000],
    ['positive', 'Positive criteria', 4, 2000],
    ['negative', 'Negative criteria and counterexamples', 4, 2000],
    ['exceptions', 'Exceptions', 3, 1000],
    ['contextRequirements', 'Context requirements', 3, 1000],
] as const;

let packFormCounter = 0;

function bindFormSubmit(form: HTMLFormElement, submitButton: HTMLButtonElement): HTMLFormElement {
    submitButton.type = 'submit';
    if (!form.contains(submitButton)) {
        if (!form.id) {
            form.id = `packs-form-${++packFormCounter}`;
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

async function editDefinition(
    definition: Definition,
    render: () => Promise<void>,
): Promise<void> {
    const name = input(definition.name);
    const content = structuredClone(definition.content);
    const fields: Partial<Record<(typeof DEFINITION_TEXT_FIELDS)[number][0], HTMLTextAreaElement>> =
        {};
    const textNodes: HTMLElement[] = [];
    for (const [key, label, rows, maxlength] of DEFINITION_TEXT_FIELDS) {
        const area = h('textarea', { rows: String(rows), maxlength: String(maxlength) });
        area.value = content[key];
        fields[key] = area;
        textNodes.push(field(label, area));
    }
    const contextSource = select(
        [
            ['image_only', 'Image only'],
            ['posting_message', 'Image + posting message (server opt-in required)'],
        ],
        content.contextSource,
    );
    const requirePromotion = check(
        'Require visible promotion or solicitation by this post',
        content.requirePromotion,
    );
    const requireReadableText = check(
        'Require readable policy-relevant text',
        content.requireReadableText,
    );
    const support = h('textarea', {
        rows: '5',
        maxlength: '6000',
        placeholder: 'One diagnostic per line: identifier | yes/no question',
    });
    support.value = content.supporting.map(s => `${s.id} | ${s.question}`).join('\n');

    let dialog: HTMLDialogElement;
    const saveButton = button('Save definition', async () => {
        const nextContent = parseContent({
            ...content,
            version: CONTENT_VERSION,
            question: fields.question!.value,
            positive: fields.positive!.value,
            negative: fields.negative!.value,
            exceptions: fields.exceptions!.value,
            contextRequirements: fields.contextRequirements!.value,
            contextSource: contextSource.value,
            requirePromotion: requirePromotion.box.checked,
            requireReadableText: requireReadableText.box.checked,
            supporting: parseSupportingPredicates(support.value),
        });
        await api('packs/definitions/' + definition.id, 'PUT', {
            revision: definition.revision,
            name: name.value,
            content: nextContent,
        });
        dialog.close();
        await render();
        message('Definition saved.');
    });

    const form = bindFormSubmit(
        h(
            'form',
            { class: 'form-stack', novalidate: '' },
            field('Definition name', name),
            ...textNodes,
            field('Context source', contextSource),
            requirePromotion.node,
            requireReadableText.node,
            field('Optional supporting predicates (diagnostic only; max 8)', support),
        ),
        saveButton,
    );

    dialog = modal(
        'Edit image-analysis definition',
        'Existing rules retain their own prompt snapshots.',
        form,
        [saveButton],
    );
}

export async function packsPage(
    parent: HTMLElement,
    render: () => Promise<void>,
): Promise<void> {
    parent.classList.add('packs-page');
    const [starters, images, groups, rules, definitions, meta] = await Promise.all([
        api<StarterSummary[]>('packs/starters'),
        api<ReferenceImage[]>('images'),
        api<Group[]>('groups'),
        api<Rule[]>('rules'),
        api<Definition[]>('packs/definitions'),
        api<Metadata>('meta'),
    ]);
    if (!parent.isConnected) {
        return;
    }
    state.meta = meta;

    const downloadPack = (pack: Pack) => {
        download(
            new Blob([JSON.stringify(pack, null, 2)], { type: 'application/json' }),
            pack.id + '.typecheck.json',
        );
    };

    let loaded: Pack | null = null;
    let plan: PackPreview | null = null;
    let options: ImportOptions = {};
    let packLoadSeq = 0;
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

    const clearImportState = () => {
        loaded = null;
        invalidate();
        for (const k of Object.keys(mappings)) {
            delete mappings[k];
        }
        for (const k of Object.keys(choices)) {
            delete choices[k];
        }
        conflictsArea.replaceChildren();
        mappingsArea.replaceChildren();
        previewArea.replaceChildren();
    };

    const previewButton = button('Validate and preview import', async () => {
        if (!loaded) {
            throw Error('Choose a file or starter first');
        }
        refreshOptions();
        plan = await api<PackPreview>('packs/preview', 'POST', { pack: loaded, options });
        const previousChoices = Object.fromEntries(
            Object.entries(choices).map(([k, v]) => [k, v.value]),
        );
        for (const k of Object.keys(choices)) {
            delete choices[k];
        }
        conflictsArea.replaceChildren();
        for (const c of plan.components.filter(
            item => !['addition', 'previously deleted'].includes(item.status),
        )) {
            const choice = select(
                [
                    ['keep', 'Keep destination (safe default)'],
                    ['replace', 'Replace with pack version; remove approval'],
                ],
                previousChoices[c.id] === 'replace' ? 'replace' : 'keep',
            );
            choices[c.id] = choice;
            choice.addEventListener('change', invalidate);
            conflictsArea.append(field(c.name + ' · ' + c.status, choice));
        }
        const previewFormat = plan.pack.format ?? loaded.format ?? PACK_FORMAT;
        const previewFeatures = plan.pack.v2Features ?? detectPackV2Features(loaded);
        previewArea.replaceChildren(
            panel(
                'Import preview',
                `${plan.pack.id} · ${plan.pack.version}`,
                packCapabilityBadges(previewFormat, previewFeatures),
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
                ...plan.intendedRules.map(r => h('p', {}, describeIntendedRule(r))),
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
        }
        clearImportState();
        file.value = '';
        await render();
        message(
            `Pack imported (${result.added} added, ${result.replaced} replaced, ${result.kept} kept). Automatic enforcement is off for imported rules.`,
        );
    });
    apply.disabled = true;
    apply.dataset.locked = 'true';

    const load = (p: Pack) => {
        clearImportState();
        if (
            !p ||
            typeof p !== 'object' ||
            !Array.isArray(p.components) ||
            p.components.length > PACK_LIMITS.components ||
            (p.policy?.bindings?.length ?? 0) > PACK_LIMITS.components
        ) {
            throw Error('Invalid pack or component limit exceeded');
        }
        loaded = p;
        invalidate();
        const loadedFeatures = detectPackV2Features(p);
        previewArea.replaceChildren(
            h(
                'div',
                { class: 'notice' },
                packCapabilityBadges(p.format ?? PACK_FORMAT, loadedFeatures),
                h('p', {}, `${p.id} · ${p.version} loaded. Validate before applying.`),
            ),
        );
        const sortedRoles = sortRoles(state.meta.roles, state.guild);
        const ruleNamesById = new Map(
            p.components.filter(c => c.kind === 'rules').map(c => [c.id, c.name]),
        );
        for (const b of p.policy?.bindings ?? []) {
            const choiceMatch = /^choice_review:([^:]+):(.+)$/.exec(b.purpose);
            const choice =
                b.kind === 'channel'
                    ? channelSelect(
                          state.meta.channels,
                          '',
                          choiceMatch
                              ? 'Clear review channel (none)'
                              : 'Choose destination channel',
                      )
                    : select(
                          [
                              ['', 'Choose destination role'],
                              ...sortedRoles.map(v => [v.id, v.name ?? v.id] as [string, string]),
                          ],
                          '',
                      );
            mappings[b.id] = choice;
            choice.addEventListener('change', invalidate);
            const bindingLabel = choiceMatch
                ? `Choice review channel (${ruleNamesById.get(choiceMatch[1]!) ?? choiceMatch[1]} · ${choiceMatch[2]}) · ${b.purpose}`
                : `${b.purpose} · ${b.id}`;
            const bindingHint = choiceMatch
                ? 'Optional per-category choice review channel. Leave blank to clear to none on import.'
                : undefined;
            mappingsArea.append(field(bindingLabel, choice, bindingHint));
        }
    };

    policy.box.addEventListener('change', invalidate);
    restore.box.addEventListener('change', invalidate);

    const file = h('input', { type: 'file', accept: '.json,.typecheck.json,application/json' });
    file.addEventListener('cancel', () => {
        packLoadSeq++;
        clearImportState();
        file.value = '';
    });
    file.addEventListener('change', () => {
        const seq = ++packLoadSeq;
        clearImportState();
        void (async () => {
            const f = file.files?.[0];
            if (!f) {
                return;
            }
            if (f.size > PACK_LIMITS.bytes) {
                throw Error('Pack exceeds 48 MiB');
            }
            const parsed = JSON.parse(await f.text()) as Pack;
            if (seq !== packLoadSeq || !parent.isConnected) {
                return;
            }
            load(parsed);
        })()
            .catch(error => {
                if (seq === packLoadSeq) {
                    fail(error);
                }
            })
            .finally(() => {
                file.value = '';
            });
    });

    parent.append(
        panel(
            'Start with a pack',
            'Editable starting points. Human review, software compatibility, measured model evaluation and live validation are separate evidence categories.',
            ...starters.map(s =>
                h(
                    'div',
                    { class: 'pack-starter' },
                    h(
                        'div',
                        {},
                        h('h3', {}, s.name),
                        packCapabilityBadges(s.format ?? PACK_FORMAT, s.v2Features ?? []),
                        h('p', { class: 'muted' }, s.description),
                    ),
                    button(
                        'Select ' + s.name,
                        async () => {
                            const seq = ++packLoadSeq;
                            clearImportState();
                            file.value = '';
                            previewButton.disabled = true;
                            try {
                                const starter = await api<Pack>('packs/starter/' + s.id);
                                if (seq !== packLoadSeq || !parent.isConnected) {
                                    return;
                                }
                                load(starter);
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

    const importForm = bindFormSubmit(
        h(
            'form',
            { class: 'form-stack', novalidate: '' },
            field('Pack file', file),
            policy.node,
            restore.node,
            mappingsArea,
            conflictsArea,
            h('div', { class: 'actions wrap' }, previewButton, apply),
        ),
        previewButton,
    );
    parent.append(
        panel(
            'Import a pack',
            'Upload → validate and preview → resolve conflicts and mappings → preview again → apply.',
            importForm,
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
    const exportFormat = select(
        [
            ['auto', 'Auto (v2 when needed)'],
            [PACK_FORMAT_V2, 'v2 (typecheck-pack-v2)'],
            [PACK_FORMAT, 'v1 (typecheck-pack-v1)'],
        ],
        'auto',
    );
    const exportArea = h('div');
    let exported: Pack | null = null;
    const exportButton = button('Preview export', async () => {
        const payload: PackSelection = {
            complete: complete.box.checked,
            components: selected
                .filter(c => c.box.checked)
                .map(({ kind, id }) => ({ kind, id })),
            name: name.value,
            version: version.value,
            ...(exportFormat.value !== 'auto' ? { format: exportFormat.value as PackFormat } : {}),
        };
        exported = await api<Pack>('packs/export', 'POST', payload);
        exportArea.replaceChildren(
            packCapabilityBadges(exported.format, detectPackV2Features(exported)),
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
    });
    const exportForm = bindFormSubmit(
        h(
            'form',
            { class: 'form-stack', novalidate: '' },
            field('Pack identity (lowercase letters, numbers and hyphens)', name),
            field('Pack version', version),
            field(
                'Pack format',
                exportFormat,
                'Auto upgrades to Packs v2 when score, choice, box localization, confidence gates, exemplars, or v2 opt-in settings are included.',
            ),
            complete.node,
            h(
                'details',
                {},
                h('summary', {}, 'Select individual components or a collection'),
                selection,
            ),
            h('div', { class: 'actions' }, exportButton),
        ),
        exportButton,
    );
    parent.append(
        panel(
            'Export components or a complete setup',
            'Required image and group dependencies are included automatically. Settings travel as policy; applying them is explicit at the destination.',
            exportForm,
            exportArea,
        ),
    );

    const history = await api<PackHistoryEntry[]>('packs/history');
    if (!parent.isConnected) {
        return;
    }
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
                        h(
                            'div',
                            { class: 'actions wrap' },
                            button(
                                'Create rule from ' + d.name,
                                () => editRule(render, undefined, d.content),
                                'quiet',
                            ),
                            button('Edit definition', () => editDefinition(d, render), 'quiet'),
                        ),
                    ),
                ),
            ),
        );
    }
}
