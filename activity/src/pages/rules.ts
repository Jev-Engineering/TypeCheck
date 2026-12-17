import { money } from '../../../shared/analytics.js';
import {
    CONTENT_PRESETS,
    CONTENT_VERSION,
    parseContent,
    type ContentDefinition,
} from '../../../shared/content.js';
import {
    ACTIONS,
    DEFAULT_RULE_THRESHOLD,
    MATCH_THRESHOLDS,
    MODES,
    RULE_TYPES,
    effectiveThreshold,
    matchThreshold,
    parseRule,
    timeoutPreset,
    type Action,
    type Calibration,
    type Capability,
    type Group,
    type ReferenceImage,
    type Rule,
    type Settings,
} from '../../../shared/domain.js';
import {
    DEFAULT_JEV_MODEL,
    JEV_MODEL_LIST,
    type JevModelId,
} from '../../../shared/jev-models.js';
import { TEXT_STARTERS } from '../../../shared/text-starters.js';
import { TEXT_LIMITS, parseText } from '../../../shared/text.js';
import { api, message } from '../api.js';
import {
    badge,
    base64,
    button,
    check,
    empty,
    field,
    h,
    input,
    panel,
    pretty,
    select,
    table,
} from '../dom.js';
import { confirmAction, modal } from '../modal.js';
import { admin, can, state, type RuleView } from '../state.js';

let modalFormCounter = 0;

function bindModalForm(form: HTMLFormElement, submitButton: HTMLButtonElement): HTMLFormElement {
    submitButton.type = 'submit';
    if (!form.contains(submitButton)) {
        if (!form.id) {
            form.id = `rules-modal-form-${++modalFormCounter}`;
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

export function parseSupportingPredicates(raw: string): { id: string; question: string }[] {
    const predicates: { id: string; question: string }[] = [];
    const lines = raw.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!.trim();
        if (!line) {
            continue;
        }
        const split = line.indexOf('|');
        if (split === -1) {
            throw new Error(
                `Supporting predicate on line ${i + 1} must use "identifier | yes/no question" format.`,
            );
        }
        const id = line.slice(0, split).trim();
        const question = line.slice(split + 1).trim();
        if (!id || !question) {
            throw new Error(
                `Supporting predicate on line ${i + 1} requires both an identifier and a yes/no question.`,
            );
        }
        predicates.push({ id, question });
    }
    return predicates;
}

export function availableRuleActions(
    old?: Pick<Rule, 'action'>,
    hasCap: (cap: Capability) => boolean = can,
): Action[] {
    if (!hasCap('actions.change')) {
        return [old?.action ?? 'none'];
    }
    return ACTIONS.filter(
        v =>
            v === old?.action ||
            ((v !== 'timeout' || hasCap('timeouts.configure')) &&
                (v !== 'kick' || hasCap('kick.enable')) &&
                (v !== 'ban' || hasCap('ban.enable'))),
    );
}

export function calibrationTrialStatus(
    trial: Pick<Calibration, 'fingerprint' | 'model' | 'createdAt'>,
    options: {
        currentFingerprint?: string | null;
        staleFingerprint?: string | null;
        currentModel?: string | null;
        ruleUpdatedAt?: string | null;
        latestFingerprint?: string | null;
    },
): 'current' | 'stale' {
    if (options.currentFingerprint) {
        if (trial.fingerprint !== options.currentFingerprint) {
            return 'stale';
        }
        if (options.currentModel && trial.model && trial.model !== options.currentModel) {
            return 'stale';
        }
        return 'current';
    }
    if (options.staleFingerprint && trial.fingerprint === options.staleFingerprint) {
        return 'stale';
    }
    if (options.currentModel && trial.model && trial.model !== options.currentModel) {
        return 'stale';
    }
    if (options.ruleUpdatedAt) {
        const trialTime = Date.parse(trial.createdAt);
        const updatedTime = Date.parse(options.ruleUpdatedAt);
        if (Number.isFinite(trialTime) && Number.isFinite(updatedTime) && trialTime < updatedTime) {
            return 'stale';
        }
    }
    if (options.latestFingerprint && trial.fingerprint !== options.latestFingerprint) {
        return 'stale';
    }
    return 'current';
}

export function defaultComparisonTargetModel(currentModel?: string | null): JevModelId {
    if (currentModel && currentModel !== DEFAULT_JEV_MODEL) {
        return DEFAULT_JEV_MODEL;
    }
    const next = JEV_MODEL_LIST.find(spec => spec.id !== currentModel);
    return next?.id ?? DEFAULT_JEV_MODEL;
}

function renderCalibrationHistory(
    container: HTMLElement,
    trials: Calibration[],
    rule: RuleView,
    currentFingerprint: string | null,
    isText: boolean,
    expectedModel: string | null = state.settings?.value.model ?? null,
): void {
    const sorted = [...trials].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    if (!sorted.length) {
        container.replaceChildren(
            empty(
                isText ? 'No text calibration samples yet' : 'No calibration samples yet',
                'Run labeled positive and negative tests to build approval evidence for the current configuration.',
            ),
        );
        return;
    }
    const staleFingerprint =
        !currentFingerprint && expectedModel === (state.settings?.value.model ?? null) && rule.approvalCurrent === false
            ? (rule.approval?.fingerprint ?? null)
            : null;
    const latestFingerprint = sorted[0]?.fingerprint ?? null;
    const rows = sorted.slice(0, 15).map(t => {
        const status = calibrationTrialStatus(t, {
            currentFingerprint,
            staleFingerprint,
            currentModel: expectedModel,
            ruleUpdatedAt: rule.updatedAt,
            latestFingerprint,
        });
        const statusBadge = badge(
            status === 'current' ? 'CURRENT' : 'STALE',
            status === 'current' ? 'green' : 'amber',
        );
        if (isText) {
            return [
                t.sampleSha256.slice(0, 12),
                String(t.expected),
                String(t.predicted),
                t.model ?? 'none',
                statusBadge,
            ];
        }
        return [
            t.sampleSha256.slice(0, 10),
            String(t.expected),
            String(t.predicted),
            t.provenance === 'exact_hash' ? 'Exact normalized-image match' : String(t.probability),
            t.model ?? 'Not applicable',
            statusBadge,
        ];
    });
    container.replaceChildren(
        table(
            isText
                ? ['Digest', 'Expected', 'Detected', 'Model', 'Status']
                : ['Sample', 'Expected', 'Predicted', 'Probability', 'Model', 'Status'],
            rows,
        ),
    );
}

function textStarterPanel(render: () => Promise<void>): HTMLElement {
    const choice = select(
        TEXT_STARTERS.map(s => [s.id, s.name]),
        TEXT_STARTERS[0]!.id,
    );
    const preview = h('div', { class: 'text-starter-preview', 'aria-live': 'polite' });
    const show = () => {
        const s = TEXT_STARTERS.find(item => item.id === choice.value)!;
        preview.replaceChildren(
            h('p', { class: 'eyebrow' }, `TEXT / ${s.id} / v${s.version} / SYNTHETIC`),
            h('h3', {}, s.definition.question),
            h('p', {}, s.definition.positive),
            h('p', {}, `Exclusions: ${s.definition.negative}`),
            ...Object.entries(s.examples).map(([label, value]) =>
                h('p', {}, h('strong', {}, label + ': '), value),
            ),
            ...(s.requiresConfiguration
                ? [
                      h(
                          'p',
                          { class: 'notice' },
                          'Concrete community configuration is required before enabling or approval.',
                      ),
                  ]
                : []),
        );
    };
    choice.onchange = show;
    show();

    return panel(
        'Text starter policies',
        'Ten editable plain-text templates. Separate synthetic examples; no reviewed-image provenance or automatic enforcement.',
        field('Preview a text starter', choice),
        preview,
        h(
            'div',
            { class: 'actions wrap' },
            admin() && can('rules.create')
                ? button(
                      'Customize selected starter',
                      () => editTextRule(render, undefined, choice.value),
                      'quiet',
                  )
                : null,
            admin()
                ? button(
                      'Install all disabled text starters',
                      async () => {
                          if (
                              await confirmAction(
                                  'Install disabled text starters?',
                                  'Adds ten review-only rules once for this server. Existing rules remain unchanged. Deleted starters stay deleted. No approval is granted.',
                              )
                          ) {
                              const result = await api('text-starters/install', 'POST', {});
                              message(
                                  `${result.installed} disabled starters installed${result.alreadyInstalled ? ' (already installed; no changes)' : ''}.`,
                              );
                              await render();
                          }
                      },
                      'quiet',
                  )
                : null,
        ),
    );
}

interface EditorOptions {
    old?: Rule;
    initialContent?: ContentDefinition;
    initialTextStarterId?: string;
}

async function openRuleEditor(
    render: () => Promise<void>,
    { old, initialContent, initialTextStarterId }: EditorOptions = {},
): Promise<void> {
    const initialType =
        old?.type ?? (initialTextStarterId ? 'text' : initialContent ? 'content' : 'individual');
    if (initialType === 'text' && !admin()) {
        throw new Error('server_management_required');
    }

    const [floors, images, groups] = await Promise.all([
        api<Settings['thresholds']>('match-thresholds'),
        can('images.view') ? api<ReferenceImage[]>('images') : Promise.resolve<ReferenceImage[]>([]),
        can('images.view') ? api<Group[]>('groups') : Promise.resolve<Group[]>([]),
    ]);

    const initialStarter =
        TEXT_STARTERS.find(s => s.id === (initialTextStarterId ?? old?.text?.preset)) ??
        TEXT_STARTERS[0]!;
    let textDefinition = structuredClone(old?.text ?? initialStarter.definition);

    const name = input(old?.name ?? (initialType === 'text' ? initialStarter.name : ''));
    const allowedRuleTypes = RULE_TYPES.filter(t => t !== 'text' || admin());
    const type = select(
        allowedRuleTypes.map(t => [
            t,
            t === 'text'
                ? 'Native message text'
                : t === 'content'
                  ? 'Image content analysis'
                  : pretty(t),
        ]),
        initialType,
    );
    const mode = select(
        MODES.map(m => [m, m === 'semantic' ? 'semantic (review only)' : m]),
        old?.mode ?? 'exact',
    );

    // Native message text fields
    const textStarterChoice = select(
        TEXT_STARTERS.map(s => [s.id, s.name]),
        textDefinition.preset,
    );
    const textQuestion = h('textarea', { rows: '3', maxlength: '1000' });
    const textPositive = h('textarea', { rows: '4', maxlength: '2000' });
    const textNegative = h('textarea', { rows: '3', maxlength: '2000' });
    const textExceptions = h('textarea', { rows: '3', maxlength: '1000' });
    const textContext = h('textarea', { rows: '3', maxlength: '1000' });
    const textConfigured = check(
        'I have supplied concrete observable criteria and all required community context',
        textDefinition.configured,
    );
    const textPromotion = check(
        'Require solicitation or endorsement by the posting author',
        textDefinition.requirePromotion,
    );
    const fillTextDefinition = () => {
        textQuestion.value = textDefinition.question;
        textPositive.value = textDefinition.positive;
        textNegative.value = textDefinition.negative;
        textExceptions.value = textDefinition.exceptions;
        textContext.value = textDefinition.contextRequirements;
        textConfigured.box.checked = textDefinition.configured;
        textPromotion.box.checked = textDefinition.requirePromotion;
    };
    fillTextDefinition();

    const textFields = h(
        'section',
        { class: 'form-stack content-policy' },
        h('h3', {}, 'Native message text predicate'),
        h(
            'p',
            { class: 'muted' },
            'Plain Discord message text only. No image, OCR, linked website or history is used. Templates and probabilities do not prove wrongdoing.',
        ),
        field('Text starter template', textStarterChoice),
        button(
            'Load selected text starter',
            () => {
                const chosen = TEXT_STARTERS.find(s => s.id === textStarterChoice.value);
                if (chosen) {
                    textDefinition = structuredClone(chosen.definition);
                    if (!old && !name.value.trim()) {
                        name.value = chosen.name;
                    }
                    fillTextDefinition();
                }
            },
            'quiet',
        ),
        field('Observable yes/no predicate', textQuestion),
        field('Positive inclusion criteria', textPositive),
        field('Exclusions and legitimate lookalikes', textNegative),
        field('Exceptions', textExceptions),
        field('Required context available within this message', textContext),
        textConfigured.node,
        textPromotion.node,
    );

    // Observable image content fields
    let definition = structuredClone(
        old?.content ?? initialContent ?? CONTENT_PRESETS[0]!.definition,
    );
    const question = h('textarea', { rows: '3', maxlength: '1000' });
    const positive = h('textarea', { rows: '4', maxlength: '2000' });
    const negative = h('textarea', { rows: '4', maxlength: '2000' });
    const exceptions = h('textarea', { rows: '3', maxlength: '1000' });
    const contextRequirements = h('textarea', { rows: '3', maxlength: '1000' });
    const contextSource = select(
        [
            ['image_only', 'Image only'],
            ['posting_message', 'Image + posting message (server opt-in required)'],
        ],
        definition.contextSource,
    );
    const promotion = check(
        'Require visible promotion or solicitation by this post',
        definition.requirePromotion,
    );
    const readable = check(
        'Require readable policy-relevant text',
        definition.requireReadableText,
    );
    const support = h('textarea', {
        rows: '5',
        maxlength: '6000',
        placeholder: 'One diagnostic per line: identifier | yes/no question',
    });

    const fillDefinition = () => {
        question.value = definition.question;
        positive.value = definition.positive;
        negative.value = definition.negative;
        exceptions.value = definition.exceptions;
        contextRequirements.value = definition.contextRequirements;
        contextSource.value = definition.contextSource;
        promotion.box.checked = definition.requirePromotion;
        readable.box.checked = definition.requireReadableText;
        support.value = definition.supporting.map(s => `${s.id} | ${s.question}`).join('\n');
    };
    fillDefinition();

    const searchPresets = input('');
    searchPresets.placeholder = 'Search preset categories';
    const presetChoices = select(
        CONTENT_PRESETS.map(p => [p.id, p.family]),
        definition.preset,
    );
    searchPresets.oninput = () => {
        presetChoices.replaceChildren(
            ...CONTENT_PRESETS.filter(p =>
                `${p.family} ${p.definition.positive}`
                    .toLowerCase()
                    .includes(searchPresets.value.toLowerCase()),
            ).map(p => h('option', { value: p.id }, p.family)),
        );
    };

    const contentFields = h(
        'section',
        { class: 'form-stack content-policy' },
        h('h3', {}, 'Observable image content'),
        h(
            'p',
            { class: 'muted' },
            'Only this selected definition runs. Templates are editable starting points, not verified classifiers. Text and imagery are assessed together; no verbatim OCR is produced.',
        ),
        field('Find a preset', searchPresets),
        field('Preset category', presetChoices),
        button(
            'Load selected template',
            () => {
                const preset = CONTENT_PRESETS.find(p => p.id === presetChoices.value);
                if (preset) {
                    definition = structuredClone(preset.definition);
                    fillDefinition();
                }
            },
            'quiet',
        ),
        field('Yes/no question', question),
        field('Positive criteria', positive),
        field('Negative criteria and counterexamples', negative),
        field('Exceptions', exceptions),
        field('Context requirements', contextRequirements),
        field('Context source', contextSource),
        promotion.node,
        readable.node,
        field('Optional supporting predicates (diagnostic only; max 8)', support),
    );

    const ref = select(
        images.map(i => [i.id, i.name]),
        old?.referenceId ?? images[0]?.id ?? '',
    );
    const group = select(
        groups.map(g => [g.id, g.name]),
        old?.groupId ?? groups[0]?.id ?? '',
    );

    // Unified action/permission/threshold/timeout controls
    const available = availableRuleActions(old);
    const defaultAction = old?.action ?? (available.includes('review') ? 'review' : available[0] ?? 'none');
    const action = select(
        available.map(v => [v, v]),
        defaultAction,
    );
    const defaultThreshold =
        old?.threshold ?? (initialType === 'text' ? MATCH_THRESHOLDS.strict : DEFAULT_RULE_THRESHOLD);
    const threshold = input(String(defaultThreshold), 'number');
    threshold.min = '0.5';
    threshold.max = '1';
    threshold.step = 'any';

    const presetFor = (value: number) =>
        value === MATCH_THRESHOLDS.standard
            ? 'standard'
            : value === MATCH_THRESHOLDS.strict
              ? 'strict'
              : 'custom';
    const matchPreset = select(
        [
            ['standard', 'Standard (0.70)'],
            ['strict', 'Strict (0.90)'],
            ['custom', 'Custom'],
        ],
        presetFor(Number(threshold.value)),
    );
    const thresholdHelp = h('p', { class: 'muted', 'aria-live': 'polite' });

    const updateThreshold = () => {
        const anyImage = type.value === 'any_image';
        threshold.disabled = matchPreset.disabled = anyImage;
        if (anyImage) {
            thresholdHelp.textContent =
                'Match thresholds do not apply to any-image rules. No Jev comparison is made.';
            return;
        }
        try {
            const value = matchThreshold(Number(threshold.value));
            const floor = floors[action.value as Action];
            const effective = effectiveThreshold(
                { threshold: value, action: action.value as Action },
                { thresholds: floors } as Settings,
            );
            thresholdHelp.textContent = `Rule threshold ${value} · Action floor ${floor} · Effective threshold ${effective}. Score >= ${effective} meets the threshold. ${floor > value ? 'The action floor overrides the selected rule value.' : 'The rule value is at least the action floor.'}`;
        } catch {
            thresholdHelp.textContent = 'Enter a threshold from 0.5 to 1.0 (inclusive).';
        }
    };
    matchPreset.onchange = () => {
        if (matchPreset.value !== 'custom') {
            threshold.value = String(MATCH_THRESHOLDS[matchPreset.value as 'standard' | 'strict']);
        }
        updateThreshold();
    };
    threshold.oninput = () => {
        matchPreset.value = presetFor(Number(threshold.value));
        updateThreshold();
    };

    const timeout = input(String(old?.timeoutSeconds ?? 600), 'number');
    timeout.min = '1';
    timeout.max = '2419200';
    timeout.step = '1';
    const presets = select(
        [
            ['custom', 'Custom'],
            ['60', '1 minute'],
            ['300', '5 minutes'],
            ['600', '10 minutes'],
            ['3600', '1 hour'],
            ['86400', '1 day'],
            ['604800', '7 days'],
            ['2419200', '28 days'],
        ],
        timeoutPreset(Number(timeout.value)),
    );
    const canConfigureTimeouts = can('timeouts.configure');
    timeout.disabled = !canConfigureTimeouts;
    presets.disabled = !canConfigureTimeouts;
    presets.onchange = () => {
        if (presets.value !== 'custom') {
            timeout.value = presets.value;
        }
    };
    timeout.oninput = () => {
        presets.value = timeoutPreset(Number(timeout.value));
    };

    const priority = input(String(old?.priority ?? 0), 'number');
    priority.min = '-1000';
    priority.max = '1000';
    priority.step = '1';
    const reason = input(
        old?.reason ??
            (initialType === 'text'
                ? 'Configured community text policy'
                : 'Posted an image prohibited by this server’s image policy'),
    );
    const enabled = check('Rule enabled', old?.enabled ?? initialType !== 'text');
    const automatic = check('Allow automatic enforcement after approval', old?.automatic ?? false);
    const deletion = check('Also delete the message', old?.deleteMessage ?? false);
    const verification = check(
        'Require a second Jev check',
        old?.secondVerification ?? initialType === 'text',
        'Always required for kick and ban. The checks can share correlated errors.',
    );

    const refField = field('Reference image', ref);
    const groupField = field('Image group', group);
    const timeoutPresetField = field('Timeout preset', presets);
    const timeoutField = field(
        'Timeout duration, seconds',
        timeout,
        canConfigureTimeouts ? undefined : 'Requires timeouts.configure capability to change.',
    );

    const canChangeActions = can('actions.change');
    const update = () => {
        textFields.hidden = type.value !== 'text';
        contentFields.hidden = type.value !== 'content';
        refField.hidden = type.value !== 'individual';
        groupField.hidden = type.value !== 'group';
        const showTimeout = action.value === 'timeout';
        timeoutPresetField.hidden = !showTimeout;
        timeoutField.hidden = !showTimeout;
        if (type.value === 'any_image' || type.value === 'content' || type.value === 'text') {
            mode.value = 'exact';
            mode.disabled = true;
        } else {
            mode.disabled = false;
        }
        if (['none', 'review'].includes(action.value)) {
            deletion.box.checked = false;
            deletion.box.disabled = true;
        } else {
            deletion.box.disabled = Boolean(old && !canChangeActions);
        }
        automatic.box.disabled = Boolean(old && !canChangeActions);
        if (['kick', 'ban'].includes(action.value)) {
            verification.box.checked = true;
            verification.box.disabled = true;
        } else {
            verification.box.disabled = false;
        }
        updateThreshold();
    };

    type.onchange = update;
    action.onchange = update;
    update();

    let dialog: HTMLDialogElement;
    const saveButton = button('Save rule', async () => {
        if (type.value === 'text' && !admin()) {
            throw new Error('server_management_required');
        }
        const rule = {
            ...(type.value === 'text'
                ? {
                      text: parseText({
                          ...textDefinition,
                          question: textQuestion.value,
                          positive: textPositive.value,
                          negative: textNegative.value,
                          exceptions: textExceptions.value,
                          contextRequirements: textContext.value,
                          configured: textConfigured.box.checked,
                          requirePromotion: textPromotion.box.checked,
                      }),
                  }
                : {}),
            ...(type.value === 'content'
                ? {
                      content: parseContent({
                          ...definition,
                          version: CONTENT_VERSION,
                          question: question.value,
                          positive: positive.value,
                          negative: negative.value,
                          exceptions: exceptions.value,
                          contextRequirements: contextRequirements.value,
                          contextSource: contextSource.value,
                          requirePromotion: promotion.box.checked,
                          requireReadableText: readable.box.checked,
                          supporting: parseSupportingPredicates(support.value),
                      }),
                  }
                : {}),
            name: name.value,
            type: type.value,
            referenceId: type.value === 'individual' ? ref.value : null,
            groupId: type.value === 'group' ? group.value : null,
            mode: mode.value,
            threshold: Number(threshold.value),
            action: action.value,
            timeoutSeconds: Number(timeout.value),
            deleteMessage: deletion.box.checked,
            priority: Number(priority.value),
            enabled: enabled.box.checked,
            automatic: automatic.box.checked,
            secondVerification: verification.box.checked,
            reason: reason.value,
        };
        await api(old ? `rules/${old.id}` : 'rules', old ? 'PUT' : 'POST', {
            rule: parseRule(rule),
            ...(old ? { revision: old.revision } : {}),
        });
        dialog.close();
        await render();
    });

    const form = bindModalForm(
        h(
            'form',
            { class: 'form-stack', novalidate: '' },
            field('Rule name', name),
            h('div', { class: 'form-row' }, field('When', type), field('Matching mode', mode)),
            refField,
            groupField,
            textFields,
            contentFields,
            h(
                'div',
                { class: 'form-row' },
                field('Action', action),
                field('Threshold preset', matchPreset),
                field('Match score threshold', threshold),
                field('Priority', priority),
            ),
            thresholdHelp,
            h(
                'p',
                { class: 'muted' },
                'Standard and Strict are practical starting points that depend on the domain, model and images. Strict is a stricter threshold, not an accuracy guarantee. Action floors are configurable by server managers in Settings.',
            ),
            timeoutPresetField,
            timeoutField,
            field('Moderation reason', reason),
            enabled.node,
            automatic.node,
            deletion.node,
            verification.node,
        ),
        saveButton,
    );

    dialog = modal(
        old ? 'Edit rule' : initialType === 'text' ? 'Create native text rule' : 'Create rule',
        'Saving any rule edit clears its prior approval. An any-image rule requires no positive Jev match.',
        form,
        [saveButton],
    );
}

async function editTextRule(
    render: () => Promise<void>,
    old?: Rule,
    starterId = TEXT_STARTERS[0]!.id,
): Promise<void> {
    return openRuleEditor(render, { old, initialTextStarterId: starterId });
}

export async function editRule(
    render: () => Promise<void>,
    old?: Rule,
    initialContent?: ContentDefinition,
): Promise<void> {
    return openRuleEditor(render, { old, initialContent });
}

async function testTextRule(rule: RuleView): Promise<void> {
    const submitted = h('textarea', {
        rows: '7',
        placeholder: 'Paste the complete message; preserve quotations, Markdown and code blocks.',
    });
    const url = input('');
    url.placeholder = 'https://discord.com/channels/guild/channel/message';
    const source = select(
        [
            ['paste', 'Pasted message text'],
            ['message', 'Authorized same-guild message link'],
        ],
        'paste',
    );
    const expected = select(
        [
            ['unlabeled', 'Unlabeled / ambiguous'],
            ['positive', 'Should detect'],
            ['negative', 'Should not detect'],
        ],
        'unlabeled',
    );
    const results = h('div', { 'aria-live': 'polite' });
    const historyContainer = h('div', { 'aria-live': 'polite' });
    const pasteField = field(
        'Complete message text',
        submitted,
        `Up to ${TEXT_LIMITS.characters} UTF-16 code units and ${TEXT_LIMITS.bytes} UTF-8 bytes. No silent truncation. Empty or unavailable text requires review.`,
    );
    const linkField = field('Discord message link', url);
    const update = () => {
        pasteField.hidden = source.value !== 'paste';
        linkField.hidden = source.value !== 'message';
    };
    source.onchange = update;
    update();

    let currentFingerprint: string | null =
        rule.approvalCurrent && rule.approval?.fingerprint ? rule.approval.fingerprint : null;
    const refreshCalibration = async () => {
        const trials = await api<Calibration[]>(`rules/${rule.id}/calibration`);
        renderCalibrationHistory(historyContainer, trials, rule, currentFingerprint, true);
    };
    await refreshCalibration();

    const analyzeButton = button('Analyze text', async () => {
        results.replaceChildren(h('p', { role: 'status' }, 'Analyzing text…'));
        try {
            const r = await api(`rules/${rule.id}/test`, 'POST', {
                ...(source.value === 'paste'
                    ? { text: submitted.value }
                    : { messageUrl: url.value.trim() }),
                ...(expected.value === 'unlabeled'
                    ? {}
                    : { expected: expected.value === 'positive' }),
            });
            const e = r.matches[0]?.text;
            if (r.matches[0]?.policyFingerprint) {
                currentFingerprint = r.matches[0].policyFingerprint;
            }
            results.replaceChildren(
                h(
                    'article',
                    { class: 'test-result' },
                    h('h3', {}, String(r.status).replaceAll('_', ' ')),
                    h(
                        'p',
                        {},
                        `Model probability ${r.probability ?? 'unavailable (no result)'} · rule threshold ${r.ruleThreshold} · action floor ${r.actionFloor} · effective ${r.effectiveThreshold}`,
                    ),
                    h(
                        'p',
                        {},
                        `Context: ${e?.context}. Verification: ${r.verification ? JSON.stringify(r.verification) : 'not performed'}. Expected: ${r.expected ?? 'unlabeled / ambiguous'}.`,
                    ),
                    h(
                        'p',
                        {},
                        `Policy outcome: ${r.policyOutcome?.action} / ${r.policyOutcome?.reason}. No action executed.`,
                    ),
                    h(
                        'p',
                        {},
                        `Input tokens from successful responses: ${r.inputTokens}. All attempts and estimated costs appear in Cost & Usage under native text analysis.`,
                    ),
                    h(
                        'p',
                        {},
                        `Evidence digest: ${e?.sampleSha256}. Prompt: ${e?.promptVersion}. Blocked: ${e?.blockedReasons?.join(', ') || 'none'}.`,
                    ),
                ),
            );
            submitted.value = '';
            await refreshCalibration();
        } catch (e) {
            results.replaceChildren(
                h(
                    'p',
                    { role: 'alert' },
                    'Text analysis failed; no safe classification or punishment is authorized.',
                ),
            );
            throw e;
        }
    });

    const form = bindModalForm(
        h(
            'form',
            { class: 'form-stack', novalidate: '' },
            h('p', {}, rule.text?.question ?? ''),
            field('Text sample source', source),
            pasteField,
            linkField,
            field('Expected label', expected),
            results,
            h('h3', {}, 'Previous text calibration'),
            h(
                'p',
                { class: 'muted' },
                'Only CURRENT samples matching this configuration and model count toward approval; STALE samples are retained for audit only.',
            ),
            historyContainer,
        ),
        analyzeButton,
    );

    modal(
        'Test native text: ' + rule.name,
        'Tests never moderate users or delete messages. Submitted text is transient; only digests, labels and structured results are retained.',
        form,
        [analyzeButton],
    );
}

async function testRule(rule: RuleView): Promise<void> {
    if (rule.type === 'text') {
        return testTextRule(rule);
    }
    const files = h('input', {
        type: 'file',
        accept: 'image/png,image/jpeg,image/webp,image/gif',
        multiple: true,
    });
    const expected = select(
        [
            ['unlabeled', 'Do not label'],
            ['match', 'Should match'],
            ['nonmatch', 'Should not match'],
        ],
        'unlabeled',
    );
    const usesPostingContext =
        rule.type === 'content' && rule.content?.contextSource === 'posting_message';
    const postingContext = h('textarea', {
        rows: '3',
        maxlength: '2000',
        placeholder: 'Author-supplied posting message, only when explicitly configured',
    });
    const source = select(
        [
            ['upload', 'Local files'],
            ['message', 'Discord message link'],
            ...(can('images.view') ? ([['library', 'Image library']] as [string, string][]) : []),
        ],
        'upload',
    );
    const messageUrl = input('');
    messageUrl.placeholder = 'https://discord.com/channels/guild/channel/message';
    const library = h('select', { multiple: true, size: '6' });
    if (can('images.view')) {
        for (const image of await api<ReferenceImage[]>('images')) {
            library.append(h('option', { value: image.id }, image.name));
        }
    }
    const uploadField = field('Sample images', files);
    const messageField = field('Discord message link', messageUrl);
    const libraryField = field(
        'Library images (select one or more)',
        library,
        'Identical references produce exact_hash results and do not count toward approval. Use content rules or non-identical references.',
    );
    const updateSource = () => {
        uploadField.hidden = source.value !== 'upload';
        messageField.hidden = source.value !== 'message';
        libraryField.hidden = source.value !== 'library';
    };
    source.onchange = updateSource;
    updateSource();

    const results = h('div', { 'aria-live': 'polite' });
    const historyContainer = h('div', { 'aria-live': 'polite' });
    let currentFingerprint: string | null =
        rule.approvalCurrent && rule.approval?.fingerprint ? rule.approval.fingerprint : null;
    const refreshCalibration = async () => {
        const trials = await api<Calibration[]>(`rules/${rule.id}/calibration`);
        renderCalibrationHistory(historyContainer, trials, rule, currentFingerprint, false);
    };
    await refreshCalibration();

    const runButton = button('Run tests', async () => {
        const labels = {
            ...(usesPostingContext ? { context: postingContext.value } : {}),
            ...(expected.value !== 'unlabeled'
                ? { expected: expected.value === 'match' }
                : {}),
        };
        results.replaceChildren();
        if (source.value !== 'upload') {
            const body =
                source.value === 'message'
                    ? { messageUrl: messageUrl.value.trim() }
                    : { imageIds: Array.from(library.selectedOptions).map(o => o.value) };
            const response = await api(`rules/${rule.id}/test`, 'POST', {
                ...body,
                ...labels,
            });
            for (const [index, r] of response.results.entries()) {
                if (r.fingerprint) {
                    currentFingerprint = r.fingerprint;
                }
                results.append(
                    h(
                        'article',
                        { class: 'test-result' },
                        h(
                            'strong',
                            {},
                            `Sample ${index + 1}: ${r.predicted ? 'MATCH' : 'NO MATCH'}`,
                        ),
                        h(
                            'p',
                            {},
                            r.calibrationNote ??
                                'Evaluated using the standard rule test path. No action executed.',
                        ),
                        h('pre', { class: 'code-block' }, JSON.stringify(r, null, 2)),
                    ),
                );
            }
            await refreshCalibration();
            message(
                'Tests finished. Labeled samples use the same normalized SHA-256 deduplication and cost ledger.',
            );
            return;
        }
        if (!files.files?.length) {
            throw new Error('Select sample images');
        }
        let succeeded = 0;
        for (const file of Array.from(files.files)) {
            try {
                const encoded = await base64(file);
                const r = await api(`rules/${rule.id}/test`, 'POST', {
                    base64: encoded,
                    ...labels,
                });
                succeeded++;
                if (r.fingerprint) {
                    currentFingerprint = r.fingerprint;
                }
                if (r.calibrationNote) {
                    results.append(h('p', { class: 'notice' }, r.calibrationNote));
                }
                if (rule.type === 'content') {
                    const evidence = r.matches[0]?.content;
                    const previewUrl = `data:${file.type || 'application/octet-stream'};base64,${encoded}`;
                    results.append(
                        h(
                            'article',
                            { class: 'content-result' },
                            h('img', {
                                src: previewUrl,
                                alt: 'Submitted test image',
                                class: 'content-sample',
                            }),
                            h(
                                'h3',
                                {},
                                evidence?.status?.replaceAll('_', ' ') ?? 'Not evaluated',
                            ),
                            h(
                                'p',
                                {},
                                `Context included: ${usesPostingContext ? postingContext.value : 'Image only'}`,
                            ),
                            h(
                                'p',
                                {},
                                `Depicted-content predicate: ${evidence?.depictedProbability} · Readability: ${evidence?.readability} · Post context: ${evidence?.context} · Promotion predicate: ${evidence?.promotionProbability}`,
                            ),
                            h(
                                'p',
                                {},
                                `Blocked reasons: ${evidence?.blockedReasons?.join(', ') || 'none'} · Verification: ${JSON.stringify(evidence?.verification ?? 'not requested')}`,
                            ),
                            h(
                                'p',
                                {},
                                `Model: ${r.matches[0]?.model} · Prompt: ${evidence?.promptVersion} · Preset: ${evidence?.definition?.preset} v${evidence?.definition?.presetVersion}`,
                            ),
                            h(
                                'p',
                                {},
                                `Provider attempts: ${r.accounting?.attempts ?? 'unknown'}. Estimated cost: ${r.accounting?.estimatedCostMicros === null || !r.accounting ? 'unavailable' : money(r.accounting.estimatedCostMicros) + ' ' + r.accounting.currency}${r.accounting?.partial ? ' (partial)' : ''}. Policy outcome: ${r.policyOutcome?.action}; ${r.policyOutcome?.reason}.`,
                            ),
                            h(
                                'p',
                                {},
                                `Policy eligible: ${r.predicted}. Test never executes enforcement. Intended action: ${rule.action}.`,
                            ),
                            h(
                                'pre',
                                { class: 'code-block' },
                                JSON.stringify(evidence?.signals ?? {}, null, 2),
                            ),
                        ),
                    );
                }
                const thresholdSummary = r.hashComparisons
                    ? 'Exact normalized-image match; numerical thresholds do not apply'
                    : r.thresholdApplies === false
                      ? 'Any-image policy; numerical thresholds do not apply'
                      : `Model probability ${r.probability} / rule ${r.ruleThreshold} / action floor ${r.actionFloor} / effective ${r.effectiveThreshold} / meets threshold: ${r.meetsThreshold}`;
                results.append(
                    h(
                        'div',
                        { class: 'test-result' },
                        h('strong', {}, file.name),
                        badge(
                            rule.type === 'content'
                                ? (r.matches[0]?.content?.status
                                      ?.replaceAll('_', ' ')
                                      .toUpperCase() ?? 'NOT EVALUATED')
                                : r.predicted
                                  ? 'MATCH'
                                  : 'NO MATCH',
                            r.predicted ||
                                r.matches[0]?.content?.status === 'insufficient_evidence'
                                ? 'amber'
                                : 'green',
                        ),
                        h(
                            'span',
                            {},
                            `${thresholdSummary} / ${r.hashComparisons ?? 0} hash-handled comparisons / ${r.inputTokens} reported input tokens from successful responses (retry usage is in the request ledger) / No action executed`,
                        ),
                    ),
                );
            } catch (error) {
                results.append(
                    h(
                        'div',
                        { class: 'notice error' },
                        `${file.name}: Evaluation failed. No policy decision or punishment authorized. ${error instanceof Error ? error.message : 'Processing failure'}`,
                    ),
                );
            }
        }
        if (succeeded > 0) {
            await refreshCalibration();
        }
        message(
            'Tests finished. Labeled examples were stored without retaining their uploaded image bytes.',
        );
    });

    const form = bindModalForm(
        h(
            'form',
            { class: 'form-stack', novalidate: '' },
            field('Sample source', source),
            uploadField,
            messageField,
            libraryField,
            ...(rule.type === 'content'
                ? [
                      usesPostingContext
                          ? field('Posting context', postingContext)
                          : h(
                                'p',
                                { class: 'muted' },
                                'Context source: Image only (posting message text is not used for this rule).',
                            ),
                      h('p', {}, rule.content?.question ?? ''),
                      h(
                          'p',
                          { class: 'muted' },
                          `Positive: ${rule.content?.positive} · Negative: ${rule.content?.negative} · Exceptions: ${rule.content?.exceptions}`,
                      ),
                  ]
                : []),
            field('Expected result for these images', expected),
            results,
            h('h3', {}, 'Recent calibration samples'),
            h(
                'p',
                { class: 'muted' },
                'Only CURRENT samples matching this configuration and model count toward approval; STALE samples are retained for audit only.',
            ),
            historyContainer,
        ),
        runButton,
    );

    modal(
        'Test: ' + rule.name,
        'Tests never moderate a Discord user. Use distinct representative positive and negative examples; synthetic examples alone do not establish real-world accuracy.',
        form,
        [runButton],
    );
}

interface ComparisonSideView {
    model: string;
    probability: number | null;
    predicted: boolean;
    status?: string;
    effectiveThreshold?: number | null;
    inputTokens: number;
    exactHash?: boolean;
    policyOutcome?: {
        action: string;
        reason: string;
        wouldExecute?: boolean;
    };
}

interface TargetCalibrationView {
    positives: number;
    negatives: number;
    requiredPositives: number;
    requiredNegatives: number;
    truePositives: number;
    falsePositives: number;
    conflictingLabels: boolean;
    exactHashFalsePositive: boolean;
    ready: boolean;
}

interface ComparisonResultView {
    ruleId: string;
    currentModel: string;
    targetModel: string;
    current: ComparisonSideView;
    target: ComparisonSideView;
    flipped: boolean;
    probabilityDelta: number | null;
    totalInputTokens: number;
    targetFingerprint: string;
    calibrationRecorded: boolean;
    calibrationNote?: string | null;
    targetCalibration?: TargetCalibrationView;
    sampleSha256?: string;
}

function formatComparisonProbability(side: ComparisonSideView): string {
    if (side.exactHash) {
        return 'Exact normalized-image match';
    }
    if (side.probability === null || side.probability === undefined) {
        return 'Unavailable';
    }
    return side.probability.toFixed(4);
}

function formatProbabilityDelta(delta: number | null | undefined): string {
    if (delta === null || delta === undefined || !Number.isFinite(delta)) {
        return 'n/a';
    }
    const sign = delta >= 0 ? '+' : '';
    return `${sign}${delta.toFixed(4)}`;
}

function renderComparisonCard(
    r: ComparisonResultView,
    isText: boolean,
    sampleLabel?: string,
): HTMLElement {
    const decisionLabel = (side: ComparisonSideView) =>
        isText
            ? side.predicted
                ? 'DETECTED'
                : 'NOT DETECTED'
            : side.predicted
              ? 'MATCH'
              : 'NO MATCH';
    const outcomeLabel = (side: ComparisonSideView) =>
        side.policyOutcome
            ? `${side.policyOutcome.action} (${pretty(side.policyOutcome.reason)})`
            : side.status
              ? pretty(side.status)
              : 'n/a';

    const headerParts: HTMLElement[] = [
        badge(r.flipped ? 'DECISION CHANGED' : 'MATCHES CURRENT', r.flipped ? 'amber' : 'green'),
        badge(
            r.calibrationRecorded ? 'PRE-CALIBRATION RECORDED' : 'COMPARISON ONLY',
            r.calibrationRecorded ? 'green' : 'neutral',
        ),
    ];
    if (sampleLabel) {
        headerParts.unshift(h('strong', {}, sampleLabel));
    } else if (r.sampleSha256) {
        headerParts.unshift(h('strong', {}, `Sample ${r.sampleSha256.slice(0, 12)}`));
    }

    const tc = r.targetCalibration;
    const preCalibrationNode = tc
        ? h(
              'p',
              { class: 'muted' },
              `Target pre-calibration (${r.targetModel}): ${tc.positives}/${tc.requiredPositives} positive · ${tc.negatives}/${tc.requiredNegatives} negative · ${
                  tc.falsePositives > 0
                      ? `${tc.falsePositives} false positive(s) blocking approval`
                      : tc.conflictingLabels
                        ? 'conflicting labels blocking approval'
                        : tc.exactHashFalsePositive
                          ? 'exact-hash false positive blocking approval'
                          : tc.ready
                            ? 'Ready for approval after switching model in Settings'
                            : 'More labeled examples required before approval'
              }.`,
          )
        : h(
              'p',
              { class: 'muted' },
              r.calibrationRecorded
                  ? `Pre-calibration sample saved for ${r.targetModel} (fingerprint ${r.targetFingerprint.slice(0, 12)}).`
                  : `Comparison only; no pre-calibration trial was recorded for ${r.targetModel}.`,
          );

    return h(
        'article',
        { class: 'test-result' },
        h('div', { class: 'credential-status' }, ...headerParts),
        table(
            ['Metric', `Current (${r.currentModel})`, `Target (${r.targetModel})`],
            [
                ['Probability', formatComparisonProbability(r.current), formatComparisonProbability(r.target)],
                ['Predicted decision', decisionLabel(r.current), decisionLabel(r.target)],
                ['Policy outcome', outcomeLabel(r.current), outcomeLabel(r.target)],
                ['Input tokens', String(r.current.inputTokens), String(r.target.inputTokens)],
            ],
        ),
        h(
            'p',
            {},
            `Probability delta (${r.targetModel} − ${r.currentModel}): ${formatProbabilityDelta(r.probabilityDelta)} · Total input tokens: ${r.totalInputTokens} · No action executed.`,
        ),
        preCalibrationNode,
        r.calibrationNote ? h('p', { class: 'notice' }, r.calibrationNote) : null,
    );
}

async function compareRuleModel(rule: RuleView): Promise<void> {
    const isText = rule.type === 'text';
    if (isText && !admin()) {
        throw new Error('server_management_required');
    }
    const currentModel = state.settings?.value.model ?? null;
    const targetModelSelect = select(
        JEV_MODEL_LIST.map(spec => {
            const ltsNote = spec.lts && spec.ltsUntil ? `LTS through ${spec.ltsUntil}` : 'Non-LTS';
            const ctx = spec.longContextTokens
                ? `${Math.round(spec.defaultContextTokens / 1024)}K / ${Math.round(spec.longContextTokens / 1024)}K ctx`
                : `${Math.round(spec.defaultContextTokens / 1024)}K ctx`;
            const currentSuffix = currentModel && spec.id === currentModel ? ' (current)' : '';
            return [spec.id, `${spec.id} · ${ltsNote} · ${ctx}${currentSuffix}`];
        }),
        defaultComparisonTargetModel(currentModel),
    );
    targetModelSelect.name = 'targetModel';

    const usesPostingContext =
        rule.type === 'content' && rule.content?.contextSource === 'posting_message';
    const submittedText = h('textarea', {
        rows: '6',
        placeholder: 'Paste the complete message; preserve quotations, Markdown and code blocks.',
    });
    const files = h('input', {
        type: 'file',
        accept: 'image/png,image/jpeg,image/webp,image/gif',
        multiple: true,
    });
    const postingContext = h('textarea', {
        rows: '3',
        maxlength: '2000',
        placeholder: 'Author-supplied posting message, only when explicitly configured',
    });
    const messageUrl = input('');
    messageUrl.placeholder = 'https://discord.com/channels/guild/channel/message';
    const library = h('select', { multiple: true, size: '6' });
    if (!isText && can('images.view')) {
        for (const image of await api<ReferenceImage[]>('images')) {
            library.append(h('option', { value: image.id }, image.name));
        }
    }

    const sourceOptions: [string, string][] = isText
        ? [
              ['paste', 'Pasted message text'],
              ['message', 'Authorized same-guild message link'],
          ]
        : [
              ['upload', 'Local files'],
              ['message', 'Discord message link'],
              ...(can('images.view') ? ([['library', 'Image library']] as [string, string][]) : []),
          ];
    const source = select(sourceOptions, isText ? 'paste' : 'upload');

    const pasteField = field(
        'Complete message text',
        submittedText,
        `Up to ${TEXT_LIMITS.characters} UTF-16 code units and ${TEXT_LIMITS.bytes} UTF-8 bytes. Submitted text stays transient.`,
    );
    const uploadField = field('Sample images', files);
    const messageField = field('Discord message link', messageUrl);
    const libraryField = field(
        'Library images (select one or more)',
        library,
        'Identical references produce exact_hash results and do not count toward approval.',
    );

    const updateSource = () => {
        pasteField.hidden = !isText || source.value !== 'paste';
        uploadField.hidden = isText || source.value !== 'upload';
        messageField.hidden = source.value !== 'message';
        libraryField.hidden = isText || source.value !== 'library';
    };
    source.onchange = updateSource;
    updateSource();

    const expected = select(
        [
            ['unlabeled', 'Unlabeled (compare only)'],
            ['positive', isText ? 'Should detect' : 'Should match'],
            ['negative', isText ? 'Should not detect' : 'Should not match'],
        ],
        'unlabeled',
    );
    expected.name = 'expected';
    const recordCalibration = check(
        'Record pre-calibration for target model',
        false,
        'Saves only the SHA-256 sample digest and target-model verdict under the candidate model fingerprint so you can pre-calibrate before switching Settings.',
    );
    recordCalibration.box.name = 'recordCalibration';
    const updateCalibrationToggle = () => {
        if (expected.value === 'unlabeled') {
            recordCalibration.box.checked = false;
            recordCalibration.box.disabled = true;
        } else {
            recordCalibration.box.disabled = false;
        }
    };
    expected.onchange = updateCalibrationToggle;
    updateCalibrationToggle();

    const results = h('div', { 'aria-live': 'polite' });
    const historyContainer = h('div', { 'aria-live': 'polite' });
    const targetFingerprints = new Map<string, string>();
    let calibrationSeq = 0;

    const refreshTargetCalibrations = async () => {
        const seq = ++calibrationSeq;
        const selectedTarget = targetModelSelect.value;
        const trials = await api<Calibration[]>(
            `rules/${rule.id}/calibrations?targetModel=${encodeURIComponent(selectedTarget)}`,
        );
        if (seq !== calibrationSeq) {
            return;
        }
        renderCalibrationHistory(
            historyContainer,
            trials,
            rule,
            targetFingerprints.get(selectedTarget) ?? null,
            isText,
            selectedTarget,
        );
    };
    targetModelSelect.onchange = () => {
        void refreshTargetCalibrations();
    };
    await refreshTargetCalibrations();

    const compareButton = button('Compare models', async () => {
        const selectedTarget = targetModelSelect.value;
        const wantsCalibration = recordCalibration.box.checked;
        if (wantsCalibration && expected.value === 'unlabeled') {
            throw new Error('Select an expected outcome before recording pre-calibration.');
        }
        const sharedPayload = {
            targetModel: selectedTarget,
            ...(usesPostingContext ? { postingContext: postingContext.value } : {}),
            ...(expected.value !== 'unlabeled'
                ? { expected: expected.value === 'positive' }
                : {}),
            ...(wantsCalibration ? { recordCalibration: true } : {}),
        };

        results.replaceChildren(h('p', { role: 'status' }, 'Comparing active and target models…'));

        if (isText) {
            const payload =
                source.value === 'paste'
                    ? { ...sharedPayload, text: submittedText.value }
                    : { ...sharedPayload, messageUrl: messageUrl.value.trim() };
            const r = await api<ComparisonResultView>(
                `rules/${rule.id}/compare-model`,
                'POST',
                payload,
            );
            if (r.targetFingerprint) {
                targetFingerprints.set(selectedTarget, r.targetFingerprint);
            }
            results.replaceChildren(renderComparisonCard(r, true));
            submittedText.value = '';
            await refreshTargetCalibrations();
            message(
                `Compared ${r.currentModel} vs ${r.targetModel}. ${r.calibrationRecorded ? 'Pre-calibration recorded for target model.' : 'No action executed.'}`,
            );
            return;
        }

        if (source.value !== 'upload') {
            const body =
                source.value === 'message'
                    ? { messageUrl: messageUrl.value.trim() }
                    : { imageIds: Array.from(library.selectedOptions).map(o => o.value) };
            const response = await api<{
                results: ComparisonResultView[];
                currentModel: string;
                targetModel: string;
                targetFingerprint: string;
                calibrationRecorded: boolean;
            }>(`rules/${rule.id}/compare-model`, 'POST', {
                ...sharedPayload,
                ...body,
            });
            if (response.targetFingerprint) {
                targetFingerprints.set(selectedTarget, response.targetFingerprint);
            }
            results.replaceChildren(
                ...response.results.map((r, index) =>
                    renderComparisonCard(r, false, `Sample ${index + 1}`),
                ),
            );
            await refreshTargetCalibrations();
            message(
                `Compared ${response.results.length} sample(s) on ${response.currentModel} vs ${response.targetModel}.`,
            );
            return;
        }

        if (!files.files?.length) {
            throw new Error('Select sample images');
        }
        results.replaceChildren();
        let succeeded = 0;
        for (const file of Array.from(files.files)) {
            try {
                const encoded = await base64(file);
                const r = await api<ComparisonResultView>(
                    `rules/${rule.id}/compare-model`,
                    'POST',
                    {
                        ...sharedPayload,
                        base64: encoded,
                    },
                );
                succeeded++;
                if (r.targetFingerprint) {
                    targetFingerprints.set(selectedTarget, r.targetFingerprint);
                }
                results.append(renderComparisonCard(r, false, file.name));
            } catch (error) {
                results.append(
                    h(
                        'div',
                        { class: 'notice error', role: 'alert' },
                        `${file.name}: Model comparison failed. ${error instanceof Error ? error.message : 'Processing failure'}`,
                    ),
                );
            }
        }
        if (succeeded > 0) {
            await refreshTargetCalibrations();
            message(
                'Model comparison finished. Submitted sample bytes remained transient; no action executed.',
            );
        }
    });

    const form = bindModalForm(
        h(
            'form',
            { class: 'form-stack', novalidate: '' },
            h(
                'p',
                { class: 'muted' },
                `Active server model: ${currentModel ?? 'configured in Settings'}. Comparing models runs both the active and candidate models under model_migration_test accounting and never moderates users or changes Settings.`,
            ),
            field('Candidate target model', targetModelSelect),
            field('Sample source', source),
            pasteField,
            uploadField,
            messageField,
            libraryField,
            ...(usesPostingContext ? [field('Posting context', postingContext)] : []),
            field('Expected outcome (optional)', expected),
            recordCalibration.node,
            results,
            h('h3', {}, 'Target-model pre-calibration history'),
            h(
                'p',
                { class: 'muted' },
                'Pre-calibration trials stored for the selected candidate model count toward approval once you switch the server model in Settings.',
            ),
            historyContainer,
        ),
        compareButton,
    );

    modal(
        'Compare model: ' + rule.name,
        'Run a transient sample side-by-side against the active model and a candidate Jev release before migrating.',
        form,
        [compareButton],
    );
}

function approveRule(rule: Rule, render: () => Promise<void>): void {
    const note = h('textarea', {
        rows: '4',
        placeholder: 'Describe the representative samples and false-positive risks you reviewed.',
    });
    const ack = check(
        'I reviewed the evidence and accept the remaining false-positive risk.',
        false,
    );
    let dialog: HTMLDialogElement;
    const approveButton = button('Approve current configuration', async () => {
        if (!ack.box.checked) {
            throw new Error('Acknowledge the remaining risk');
        }
        await api(`rules/${rule.id}/approve`, 'POST', { note: note.value });
        dialog.close();
        await render();
    });
    const form = bindModalForm(
        h(
            'form',
            { class: 'form-stack', novalidate: '' },
            field('Approval note (at least 20 characters)', note),
            ack.node,
        ),
        approveButton,
    );
    dialog = modal(
        'Approve: ' + rule.name,
        rule.type === 'any_image'
            ? 'This rule applies to every supported image in selected channels, without a Jev similarity result.'
            : 'Kick and ban require at least 5 distinct positive and 20 distinct negative samples; other actions require at least one of each. These counts are safeguards, not statistical accuracy guarantees.',
        form,
        [approveButton],
    );
}

export async function rulesPage(
    parent: HTMLElement,
    render: () => Promise<void>,
): Promise<void> {
    const rules = can('rules.view') ? await api<RuleView[]>('rules') : [];
    if (!parent.isConnected) {
        return;
    }
    parent.append(
        h(
            'div',
            { class: 'notice' },
            'Default precedence: individual image → group → any matched reference → image content analysis → native text → any image. Higher numeric priority overrides this order. One user-level sanction per message.',
        ),
    );
    if (can('rules.create')) {
        parent.append(
            h(
                'div',
                { class: 'actions section-actions' },
                button('Create rule', () => editRule(render)),
                admin() ? button('Create text rule', () => editTextRule(render), 'quiet') : null,
            ),
        );
    }
    if (can('rules.view')) {
        parent.append(textStarterPanel(render));
    }
    parent.append(
        panel(
            'Moderation rules',
            'Rules do not run automatically until their current configuration is approved and enforcement is enabled.',
            rules.length
                ? table(
                      ['Rule', 'Trigger', 'Action', 'Threshold / priority', 'Approval', 'Manage'],
                      rules.map(r => [
                          h('div', {}, h('strong', {}, r.name), h('small', {}, r.enabled ? 'Enabled' : 'Disabled')),
                          h(
                              'div',
                              {},
                              pretty(r.type),
                              h(
                                  'small',
                                  {},
                                  r.type === 'any_image'
                                      ? 'No Jev comparison'
                                      : r.type === 'text'
                                        ? (r.text?.question ?? 'Text predicate')
                                        : r.type === 'content'
                                          ? (r.content?.question ?? 'Content predicate')
                                          : r.mode,
                              ),
                          ),
                          h(
                              'div',
                              {},
                              badge(r.action),
                              r.deleteMessage ? h('small', {}, 'Also delete message') : null,
                          ),
                          h(
                              'div',
                              {},
                              r.type === 'any_image' ? 'Not applicable' : `${r.threshold}`,
                              h('small', {}, `Priority ${r.priority}`),
                          ),
                          badge(
                              r.approvalCurrent ? 'CURRENT' : 'REQUIRED',
                              r.approvalCurrent ? 'green' : 'amber',
                          ),
                          h(
                              'div',
                              { class: 'actions wrap' },
                              can('rules.edit') && (r.type !== 'text' || admin())
                                  ? button('Edit', () => editRule(render, r), 'quiet')
                                  : null,
                              can('matching.test')
                                  ? button('Test', () => testRule(r), 'quiet')
                                  : null,
                              can('matching.test') && (r.type !== 'text' || admin()) && r.type !== 'any_image'
                                  ? button('Compare model', () => compareRuleModel(r), 'quiet')
                                  : null,
                              admin()
                                  ? button('Approve', () => approveRule(r, render), 'quiet')
                                  : null,
                              can('rules.delete') && (r.type !== 'text' || admin())
                                  ? button(
                                        'Delete',
                                        async () => {
                                            if (await confirmAction('Delete rule?', r.name)) {
                                                await api(`rules/${r.id}`, 'DELETE', {
                                                    revision: r.revision,
                                                });
                                                await render();
                                            }
                                        },
                                        'danger',
                                    )
                                  : null,
                          ),
                      ]),
                  )
                : empty(
                      'No rules configured',
                      'Create a native text policy, image-content rule, or reference-image matching rule.',
                  ),
        ),
    );
}
