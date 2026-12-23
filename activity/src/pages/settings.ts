import { withoutDataUse } from '../../../shared/data-use.js';
import { ACTIONS, parseSettings } from '../../../shared/domain.js';
import {
    JEV_GATEWAY_SPECS,
    JEV_MODEL_LIST,
    JEV_REGION_SPECS,
    getJevModel,
    jevModelSupportsPrimitive,
    openRouterModelId,
    resolveJevEndpoint,
    type JevGateway,
    type JevRegion,
} from '../../../shared/jev-models.js';
import {
    CONFIDENCE_GATE_MAX,
    CONFIDENCE_GATE_MIN,
    parseConfidenceGate,
} from '../../../shared/primitives.js';
import { api, message } from '../api.js';
import { channelMultiSelect, channelSelect, roleMultiSelect } from '../channel-selectors.js';
import { badge, button, check, date, field, h, input, panel, pretty, select } from '../dom.js';
import { confirmAction } from '../modal.js';
import { admin, can, state, type Metadata, type SettingsVersion } from '../state.js';
import { dataUsePanel } from './data-use.js';

function modelSupportsLongContext(modelId: string): boolean {
    const spec = getJevModel(modelId);
    return Boolean(
        spec?.supportsLongContext &&
            spec.longContextTokens !== null &&
            spec.longContextTokens > spec.perRequestContext,
    );
}

function bindFormSubmit(form: HTMLFormElement, submitButton: HTMLButtonElement): HTMLFormElement {
    submitButton.type = 'submit';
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

export async function settingsPage(
    parent: HTMLElement,
    render: () => Promise<void>,
): Promise<void> {
    [state.settings, state.meta] = await Promise.all([
        api<SettingsVersion>('settings'),
        api<Metadata>('meta'),
    ]);
    if (!parent.isConnected) {
        return;
    }
    const s = structuredClone(state.settings.value);
    const monitored = channelMultiSelect(
        'Monitored channels (multiple selection)',
        state.meta.channels,
        s.channels,
    );
    const excluded = channelMultiSelect('Excluded channels', state.meta.channels, s.excludedChannels);

    if (!admin()) {
        if (!can('channels.configure')) {
            parent.append(
                panel(
                    'Settings unavailable',
                    'Server management or channel configuration permission is required to change settings.',
                ),
            );
            return;
        }
        const saveChannels = button('Save channels', async () => {
            state.settings = await api<SettingsVersion>('channels', 'PUT', {
                channels: monitored.values(),
                excludedChannels: excluded.values(),
                revision: state.settings!.revision,
            });
            await render();
            message('Channel configuration saved.');
        });
        const channelsForm = bindFormSubmit(
            h(
                'form',
                { class: 'form-stack', novalidate: '' },
                monitored.node,
                excluded.node,
                h('div', { class: 'actions' }, saveChannels),
            ),
            saveChannels,
        );
        parent.append(
            panel(
                'Channel configuration',
                'Choose channels by server category. No channel is monitored when none is selected. Other server settings require server manager access.',
                channelsForm,
            ),
        );
        return;
    }

    const textEnabled = check(
        'Enable native message-text analysis',
        s.textModerationEnabled ?? false,
        'Separate from image context. Only enabled, configured text rules run. Automatic actions additionally require current text calibration approval and global enforcement.',
    );
    const contentContext = check(
        'Allow posting-message text as labeled context for content rules',
        s.contentMessageContext ?? false,
        'Opt-in applies only to rules configured to use the posting message. Never includes history, private messages or unrelated attachments.',
    );
    const scoreEnabled = check(
        'Enable ordered severity rubric (score) rules',
        s.scoreRulesEnabled ?? false,
        'Opt-in for 2-10 level ordered severity rubrics mapped to graduated actions. Text-modality rubrics also require native message-text analysis. Automatic actions still require calibration approval.',
    );
    scoreEnabled.box.name = 'scoreRulesEnabled';
    const choiceEnabled = check(
        'Enable multi-class taxonomy (choice) rules',
        s.choiceRulesEnabled ?? false,
        'Opt-in for single-pass multi-category classification (2-255 classes) with optional per-category review channel routing. Automatic actions still require calibration approval.',
    );
    choiceEnabled.box.name = 'choiceRulesEnabled';
    const boxLocalization = check(
        'Enable diagnostic bounding-box localization (box)',
        s.boxLocalizationEnabled ?? false,
        'Diagnostic visual localization for content and partial reference rules. Requires a box-capable pinned model (jev-1.14.0 or jev-1.16.0). Bounding boxes alone never authorize punishment; only numeric coordinates are retained.',
    );
    boxLocalization.box.name = 'boxLocalizationEnabled';
    const boxLocalizationWarning = h('div', { class: 'notice', 'aria-live': 'polite', hidden: true });
    const confidenceGate = input(
        s.confidenceGate === null || s.confidenceGate === undefined ? '' : String(s.confidenceGate),
        'number',
    );
    confidenceGate.name = 'confidenceGate';
    confidenceGate.min = String(CONFIDENCE_GATE_MIN);
    confidenceGate.max = String(CONFIDENCE_GATE_MAX);
    confidenceGate.step = 'any';
    confidenceGate.placeholder = 'Off (optional, 0.05-1.0)';
    const embedModeration = check(
        'Inspect Discord embeds transiently',
        s.embedModerationEnabled ?? false,
        'Opt-in transient inspection of Discord embed titles, descriptions, URLs, fields, and footers. Embed contents are never persisted in the database, logs, notifications, or exports (only cryptographic digests are used for edit freshness).',
    );
    embedModeration.box.name = 'embedModerationEnabled';
    const multimodalState = check(
        'Evaluate whole message in one multimodal state',
        s.multimodalStateEnabled ?? false,
        'Combines message caption, Discord embeds (when enabled), replied-to context (when enabled), and up to 4 image attachments in a single Jev request. Source images and text remain transient and are never stored.',
    );
    multimodalState.box.name = 'multimodalStateEnabled';
    const replyContext = check(
        'Include same-guild replied-to message context',
        s.replyContextEnabled ?? false,
        'Transiently includes the single same-guild replied-to message as isolated context evidence. Speaker attribution stays strictly separated from the posting author, cross-guild/DM references are ignored, and replied-to text is never stored.',
    );
    replyContext.box.name = 'replyContextEnabled';
    const exemplars = check(
        'Enable curated guild exemplar images in criteria',
        s.exemplarsEnabled ?? false,
        'Allows attaching up to 4 curated guild reference images as positive or negative visual exemplars in rule criteria. Adding or updating exemplars invalidates rule approvals until recalibrated and adds image input tokens per evaluation.',
    );
    exemplars.box.name = 'exemplarsEnabled';
    const longContext = check(
        'Enable 262K long-context danger zone (jev-1.16.0+)',
        Boolean(s.longContextEnabled && modelSupportsLongContext(s.model)),
        'Allows pre-flight budgeted requests above the standard 131K context window (up to 262K tokens) using TypeSafe-Danger-Zone-Long-Context: true when required. Requests exceeding the model budget fail closed.',
    );
    longContext.box.name = 'longContextEnabled';
    const longContextWarning = h('div', { class: 'notice', 'aria-live': 'polite', hidden: true });
    const longContextCostNotice = h('div', {
        class: 'cost-warning-note',
        'aria-live': 'polite',
    });
    const updateLongContextCostNotice = (): void => {
        const active = longContext.box.checked && !longContext.box.disabled;
        longContextCostNotice.replaceChildren(
            h(
                'div',
                { class: 'credential-status' },
                badge(active ? '262K DANGER ZONE ACTIVE' : 'COST GUARDRAIL', 'amber'),
                h('strong', {}, '262K long-context input-token cost guardrail'),
            ),
            h(
                'p',
                {},
                '131K–262K requests can consume up to 2x+ input tokens per call compared with standard 131K evaluations (and US-only regional routing adds 1.1x). Keep disabled unless large multimodal messages or batched rules require >131K context.',
            ),
        );
    };
    longContext.box.addEventListener('change', updateLongContextCostNotice);
    const monitoring = check('Monitor selected channels', s.monitoring);
    const enforcement = check('Enable automatic enforcement', s.enforcement);
    const high = check('Allow kick and ban policies', s.highImpactEnabled);
    const any = check(
        'Allow explicit any-image rules',
        s.anyImageEnabled,
        'These rules do not require a Jev match.',
    );
    const semantic = check('Enable semantic tests and review-only rules', s.semanticEnabled);
    const bots = check('Inspect other bots’ image attachments', s.processBots);
    const webhooks = check(
        'Inspect webhook messages',
        s.processWebhooks,
        'Webhook messages can be deleted; no user-level punishment is applied to webhook identities.',
    );
    const dm = check('Send optional direct-message notifications', s.dmNotify);
    const exempt = roleMultiSelect('Exempt Discord roles', state.meta.roles, s.exemptRoles);
    const log = channelSelect(state.meta.channels, s.logChannel ?? '');
    const daily = input(String(s.dailyCallLimit), 'number');
    daily.min = '1';
    daily.max = '100000';
    daily.step = '1';
    const retention = input(String(s.logRetentionDays), 'number');
    retention.min = '1';
    retention.max = '365';
    retention.step = '1';
    const modelOptions: [string, string][] = JEV_MODEL_LIST.map(spec => {
        const ltsNote = spec.lts && spec.ltsUntil ? `LTS through ${spec.ltsUntil}` : 'Non-LTS';
        const ctx = spec.longContextTokens
            ? `${Math.round(spec.defaultContextTokens / 1024)}K / ${Math.round(spec.longContextTokens / 1024)}K ctx`
            : `${Math.round(spec.defaultContextTokens / 1024)}K ctx`;
        return [spec.id, `${spec.id} · ${ltsNote} · ${ctx}`];
    });
    if (!modelOptions.some(([id]) => id === s.model)) {
        modelOptions.unshift([s.model, `${s.model} (saved)`]);
    }
    const model = select(modelOptions, s.model);
    model.name = 'model';
    const gateway = select(
        [
            ['typesafe', JEV_GATEWAY_SPECS.typesafe.label],
            ['openrouter', JEV_GATEWAY_SPECS.openrouter.label],
        ],
        s.jevGateway ?? 'typesafe',
    );
    gateway.name = 'jevGateway';
    const region = select(
        [
            ['global', JEV_REGION_SPECS.global.label],
            ['us', JEV_REGION_SPECS.us.label],
        ],
        s.jevRegion ?? 'global',
    );
    region.name = 'jevRegion';
    const zstd = check(
        'Enable zstd request compression',
        s.jevZstd ?? true,
        'Compresses JSON and multipart Jev requests >= 1 KiB using zstd (window <= 8 MiB). Disable only for troubleshooting.',
    );

    const modelSummary = h('div', { class: 'notice', 'aria-live': 'polite' });
    const updateModelSummary = (): void => {
        const selectedGateway: JevGateway = gateway.value === 'openrouter' ? 'openrouter' : 'typesafe';
        if (selectedGateway === 'openrouter') {
            region.value = 'global';
            region.disabled = true;
        } else {
            region.disabled = false;
        }
        const selectedRegion: JevRegion =
            selectedGateway === 'openrouter' ? 'global' : region.value === 'us' ? 'us' : 'global';
        const spec = getJevModel(model.value);
        const supportsBox = jevModelSupportsPrimitive(model.value, 'box');
        boxLocalization.box.disabled = !supportsBox;
        if (!supportsBox) {
            boxLocalization.box.checked = false;
            boxLocalizationWarning.hidden = false;
            boxLocalizationWarning.replaceChildren(
                badge('BOX UNSUPPORTED', 'amber'),
                ' ',
                `${model.value} does not support diagnostic box localization. Select jev-1.14.0 or jev-1.16.0 to enable box localization.`,
            );
        } else {
            boxLocalizationWarning.hidden = true;
            boxLocalizationWarning.replaceChildren();
        }
        const supportsLongContext = modelSupportsLongContext(model.value);
        longContext.box.disabled = !supportsLongContext;
        if (!supportsLongContext) {
            longContext.box.checked = false;
            longContextWarning.hidden = false;
            longContextWarning.replaceChildren(
                badge('262K UNSUPPORTED', 'amber'),
                ' ',
                `${model.value} does not support 262K long-context mode (${spec ? `${Math.round(spec.defaultContextTokens / 1024)}K standard window` : 'unsupported model'}). Select jev-1.16.0 or newer to enable 262K long context.`,
            );
        } else {
            longContextWarning.hidden = true;
            longContextWarning.replaceChildren();
        }
        updateLongContextCostNotice();
        const endpoint = resolveJevEndpoint(selectedRegion, selectedGateway);
        const orModel = openRouterModelId(model.value);

        const nodes: HTMLElement[] = [];
        if (spec) {
            const ctxText = spec.longContextTokens
                ? `${spec.defaultContextTokens.toLocaleString()} tokens default (${spec.longContextTokens.toLocaleString()} long-context)`
                : `${spec.defaultContextTokens.toLocaleString()} tokens`;
            nodes.push(
                h(
                    'div',
                    { class: 'credential-status' },
                    spec.lts && spec.ltsUntil
                        ? badge(`LTS THROUGH ${spec.ltsUntil}`, 'green')
                        : badge('NON-LTS', 'amber'),
                    h('strong', {}, spec.label),
                    h('span', {}, `Context: ${ctxText}`),
                ),
                h(
                    'p',
                    {},
                    `Modalities: ${spec.modalities.join(', ')} · Primitives: ${spec.primitives.join(', ')}. ${spec.notes}`,
                ),
            );
            if (spec.promoInputPerMillion && spec.promoEnd) {
                nodes.push(
                    h(
                        'small',
                        {},
                        `Public list reference: USD ${spec.baselineInputPerMillion}/1M input tokens (promo USD ${spec.promoInputPerMillion}/1M through ${spec.promoEnd}; not account-specific billing).`,
                    ),
                );
            }
            if (!spec.supportsBox) {
                nodes.push(
                    h(
                        'p',
                        {},
                        badge('CAPABILITY WARNING', 'amber'),
                        ' ',
                        `${spec.id} does not support the box primitive. Downgrading below jev-1.14.0 is incompatible with rules requiring box localization.`,
                    ),
                );
            }
        } else {
            nodes.push(
                h(
                    'p',
                    {},
                    badge('UNKNOWN MODEL', 'amber'),
                    ' ',
                    `${model.value} is not in the supported Jev model registry. Select a supported pinned release before saving.`,
                ),
            );
        }

        if (model.value !== s.model) {
            nodes.push(
                h(
                    'p',
                    {},
                    badge('APPROVALS WILL BECOME STALE', 'amber'),
                    ' ',
                    `Changing the pinned model from ${s.model} to ${model.value} invalidates existing rule approval fingerprints until each rule is recalibrated and re-approved.`,
                ),
            );
        } else {
            nodes.push(
                h(
                    'small',
                    {},
                    'Changing the pinned Jev model invalidates existing rule approval fingerprints until each rule is recalibrated and re-approved.',
                ),
            );
        }

        if (selectedGateway === 'openrouter') {
            nodes.push(
                h(
                    'p',
                    {},
                    badge('OPENROUTER /API/V1/DECISIONS', 'neutral'),
                    ' ',
                    `Endpoint: ${endpoint}. ${JEV_GATEWAY_SPECS.openrouter.note}`,
                ),
            );
            if (orModel) {
                nodes.push(
                    h(
                        'small',
                        {},
                        `OpenRouter model mapping: ${model.value} -> ${orModel}. US-only residency is unavailable on OpenRouter (region locked to global).`,
                    ),
                );
            } else {
                nodes.push(
                    h(
                        'p',
                        {},
                        badge('UNSUPPORTED GATEWAY MODEL', 'amber'),
                        ' ',
                        `${model.value} is not available on OpenRouter /api/v1/decisions. Select jev-1.16.0 (typesafe/jev-1.16) or switch to TypeSafe AI Direct before saving.`,
                    ),
                );
            }
        } else if (selectedRegion === 'us') {
            nodes.push(
                h(
                    'p',
                    {},
                    badge('US-ONLY · 1.1X COST', 'amber'),
                    ' ',
                    `Endpoint: ${endpoint}. ${JEV_REGION_SPECS.us.note}`,
                ),
            );
        } else {
            nodes.push(
                h(
                    'p',
                    {},
                    badge('GLOBAL DIRECT · 1.0X', 'green'),
                    ' ',
                    `Endpoint: ${endpoint}. ${JEV_REGION_SPECS.global.note}`,
                ),
            );
        }

        modelSummary.replaceChildren(...nodes);
    };
    model.addEventListener('change', updateModelSummary);
    gateway.addEventListener('change', updateModelSummary);
    region.addEventListener('change', updateModelSummary);
    updateModelSummary();

    const uncertain = select(
        [
            ['review', 'Add uncertain matches to review'],
            ['ignore', 'Ignore uncertain matches'],
        ],
        s.uncertain,
    );

    const thresholds = new Map<string, HTMLInputElement>();
    const thresholdGrid = h('div', { class: 'threshold-grid' });
    for (const action of ACTIONS) {
        const el = input(String(s.thresholds[action]), 'number');
        el.min = '0.5';
        el.max = '1';
        el.step = 'any';
        thresholds.set(action, el);
        thresholdGrid.append(
            field(action === 'review' ? 'Human-review threshold' : `${pretty(action)} action floor`, el),
        );
    }

    const saveSettings = button('Save settings', async () => {
        const selectedGateway: JevGateway = gateway.value === 'openrouter' ? 'openrouter' : 'typesafe';
        const selectedRegion: JevRegion =
            selectedGateway === 'openrouter' ? 'global' : region.value === 'us' ? 'us' : 'global';
        const rawGate = confidenceGate.value.trim();
        const parsedConfidenceGate = rawGate === '' ? null : parseConfidenceGate(Number(rawGate));
        const selectedModel = model.value.trim();
        const rawValue = {
            ...s,
            textModerationEnabled: textEnabled.box.checked,
            contentMessageContext: contentContext.box.checked,
            scoreRulesEnabled: scoreEnabled.box.checked,
            choiceRulesEnabled: choiceEnabled.box.checked,
            boxLocalizationEnabled: jevModelSupportsPrimitive(selectedModel, 'box')
                ? boxLocalization.box.checked
                : false,
            confidenceGate: parsedConfidenceGate,
            embedModerationEnabled: embedModeration.box.checked,
            multimodalStateEnabled: multimodalState.box.checked,
            replyContextEnabled: replyContext.box.checked,
            exemplarsEnabled: exemplars.box.checked,
            longContextEnabled: modelSupportsLongContext(selectedModel)
                ? longContext.box.checked
                : false,
            monitoring: monitoring.box.checked,
            enforcement: enforcement.box.checked,
            highImpactEnabled: high.box.checked,
            anyImageEnabled: any.box.checked,
            semanticEnabled: semantic.box.checked,
            processBots: bots.box.checked,
            processWebhooks: webhooks.box.checked,
            dmNotify: dm.box.checked,
            uncertain: uncertain.value,
            channels: monitored.values(),
            excludedChannels: excluded.values(),
            exemptRoles: exempt.values(),
            logChannel: log.value || null,
            dailyCallLimit: Number(daily.value),
            logRetentionDays: Number(retention.value),
            model: selectedModel,
            jevRegion: selectedRegion,
            jevGateway: selectedGateway,
            jevZstd: zstd.box.checked,
            thresholds: Object.fromEntries(
                [...thresholds].map(([a, v]) => [a, Number(v.value)]),
            ),
        };
        const parsed = parseSettings(rawValue, s);
        const enabling = parsed.enforcement && !s.enforcement;
        if (enabling && parsed.channels.length === 0) {
            throw new Error('Choose at least one monitored channel before enabling automatic enforcement.');
        }
        if (
            enabling &&
            !(await confirmAction(
                'Enable automatic enforcement?',
                'Only approved rules will execute. Model errors and uncertain matches do not authorize punishment. False positives remain possible.',
            ))
        ) {
            return;
        }
        state.settings = await api<SettingsVersion>('settings', 'PUT', {
            value: withoutDataUse(parsed),
            revision: state.settings!.revision,
            ...(enabling ? { acknowledgement: 'ENABLE_AUTOMATIC_ENFORCEMENT' } : {}),
        });
        await render();
        message('Settings saved. Review any stale rule approvals.');
    });

    const settingsForm = bindFormSubmit(
        h(
            'form',
            { class: 'form-stack', novalidate: '' },
            panel(
                'Monitoring & enforcement',
                'Default: no monitored channels, no automatic actions. Source images and message text are transient and not retained.',
                h(
                    'div',
                    { class: 'columns' },
                    h(
                        'div',
                        { class: 'form-stack' },
                        monitoring.node,
                        enforcement.node,
                        high.node,
                        any.node,
                        semantic.node,
                    ),
                    h(
                        'div',
                        { class: 'form-stack' },
                        bots.node,
                        webhooks.node,
                        dm.node,
                        field('Uncertain result policy', uncertain),
                    ),
                ),
                monitored.node,
                excluded.node,
                exempt.node,
            ),
            panel(
                'Native text moderation & image content context',
                'Server-manager controls saved with Settings below. Raw message text is refetched transiently and is not retained in jobs or decision evidence.',
                h('div', { class: 'form-stack' }, textEnabled.node, contentContext.node),
            ),
            panel(
                'Decision primitives & confidence gating',
                'Opt-in controls for score rubrics, multi-class choice taxonomies, diagnostic box localization, and minimum confidence routing. All primitives default off until explicitly enabled by an administrator.',
                h(
                    'div',
                    { class: 'form-stack' },
                    scoreEnabled.node,
                    choiceEnabled.node,
                    boxLocalization.node,
                    boxLocalizationWarning,
                    field(
                        'Default confidence gate',
                        confidenceGate,
                        'Optional minimum statistical confidence (0.05-1.0). Leave empty to disable. Answers below this confidence route to human review with low_confidence instead of automated punishment.',
                    ),
                ),
            ),
            panel(
                'Multimodal context, exemplars & 262K long context',
                'Opt-in controls for transient Discord embeds, unified whole-message multimodal evaluation, same-guild reply context, curated guild exemplars, and 262K long-context budgeting. All default off; embeds, replied-to text, and images are never persisted.',
                h(
                    'div',
                    { class: 'form-stack' },
                    embedModeration.node,
                    multimodalState.node,
                    replyContext.node,
                    exemplars.node,
                    longContext.node,
                    longContextWarning,
                    longContextCostNotice,
                ),
            ),
            panel(
                'Jev model & endpoint routing',
                'Select an explicit pinned Jev release and allowlisted Decisions endpoint. Existing servers keep their saved model pin until an administrator explicitly updates it. Changing the pinned model invalidates existing rule approval fingerprints until recalibrated.',
                h(
                    'div',
                    { class: 'form-row' },
                    field('Pinned Jev model', model),
                    field('Provider gateway', gateway),
                    field('Processing region', region),
                ),
                modelSummary,
                zstd.node,
            ),
            panel(
                'Matching, usage & retention',
                'Action-specific floors combine with the rule threshold. Changing model or threshold settings makes prior approvals stale. Valid range: 0.5-1.0 inclusive; timeout <= kick <= ban. Standard 0.70 and Strict 0.90 are starting points, not accuracy claims.',
                h(
                    'div',
                    { class: 'form-row' },
                    field('Daily request limit (UTC)', daily),
                    field('Log retention, days', retention),
                ),
                field('Moderator log channel', log),
                thresholdGrid,
                h(
                    'p',
                    {},
                    'Jev automation: a comparison must reach the greater of its rule threshold and action floor. Equality qualifies; approvals, verification, permissions and all execution safeguards still apply.',
                ),
                h(
                    'p',
                    {},
                    'Jev human review: when the uncertain result policy is review and no rule qualifies for its action, comparisons at or above the human-review threshold but below their effective action threshold enter Logs as open moderation events. Below the review threshold, no fallback review is created. Ignore disables this fallback; explicit review rules still apply.',
                ),
                h(
                    'p',
                    {},
                    'A review threshold equal to or above an effective action threshold leaves no fallback review band for that rule. Action-qualified rules take precedence. Thresholds do not guarantee an error rate. New servers default to a review threshold of 0.70; older versions used 0.5 for fallback review.',
                ),
                h(
                    'p',
                    {},
                    'Exact normalized-image matches have no probability. Numerical bands do not apply to hash evidence; unmet execution safeguards route it to review without Jev.',
                ),
                h('div', { class: 'actions' }, saveSettings),
            ),
        ),
        saveSettings,
    );
    parent.append(settingsForm, dataUsePanel());

    const credential = await api('credentials');
    if (!parent.isConnected) {
        return;
    }
    const key = input('', 'password');
    key.autocomplete = 'new-password';
    const saveKey = button('Validate & save key', async () => {
        const value = key.value.trim();
        if (!value) {
            throw new Error('Enter an API key before validating.');
        }
        try {
            await api('credentials', 'PUT', { apiKey: value });
            await render();
            message('Credential validated and saved.');
        } finally {
            key.value = '';
        }
    });
    const credentialForm = bindFormSubmit(
        h(
            'form',
            { class: 'form-stack', novalidate: '' },
            field('New or replacement API key', key),
            h(
                'div',
                { class: 'actions' },
                saveKey,
                credential.configured
                    ? button(
                          'Test connection',
                          async () => {
                              await api('credentials/test', 'POST', {});
                              await render();
                              message('Image-capable API connection validated.');
                          },
                          'quiet',
                      )
                    : null,
                credential.configured
                    ? button(
                          'Remove credential',
                          async () => {
                              if (
                                  await confirmAction(
                                      'Remove this server’s credential?',
                                      'Jev-dependent rules stop evaluating. This deletes the local encrypted key; revoke the key separately in TypeSafe to invalidate it at the provider.',
                                  )
                              ) {
                                  await api('credentials', 'DELETE', {
                                      revision: credential.revision,
                                  });
                                  await render();
                                  message('Credential removed.');
                              }
                          },
                          'danger',
                      )
                    : null,
            ),
        ),
        saveKey,
    );
    const savedEndpoint = resolveJevEndpoint(s.jevRegion ?? 'global', s.jevGateway ?? 'typesafe');
    parent.append(
        panel(
            'Jev API credential',
            `Write-only, encrypted per server. Validated against ${savedEndpoint}. Failed replacement validation leaves the current credential unchanged.`,
            h(
                'div',
                { class: 'credential-status' },
                badge(
                    credential.status.toUpperCase(),
                    credential.status === 'valid' ? 'green' : 'amber',
                ),
                h(
                    'span',
                    {},
                    credential.configured
                        ? 'Configured · existing key cannot be displayed'
                        : 'No credential configured',
                ),
                credential.validatedAt
                    ? h('small', {}, `Last validation: ${date(credential.validatedAt)}`)
                    : null,
                credential.lastError
                    ? h('small', { class: 'error-text' }, credential.lastError)
                    : null,
            ),
            credentialForm,
        ),
    );
}
