import { ACTIONS, parseSettings } from '../../../shared/domain.js';
import { api, message } from '../api.js';
import { channelMultiSelect, channelSelect, roleMultiSelect } from '../channel-selectors.js';
import { badge, button, check, date, field, h, input, panel, pretty, select } from '../dom.js';
import { confirmAction } from '../modal.js';
import { admin, can, state, type Metadata, type SettingsVersion } from '../state.js';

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
    const model = input(s.model);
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
        const rawValue = {
            ...s,
            textModerationEnabled: textEnabled.box.checked,
            contentMessageContext: contentContext.box.checked,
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
            model: model.value.trim(),
            thresholds: Object.fromEntries(
                [...thresholds].map(([a, v]) => [a, Number(v.value)]),
            ),
        };
        const parsed = parseSettings(rawValue);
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
            value: parsed,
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
                'Matching, usage & retention',
                'Action-specific floors combine with the rule threshold. Changing model or threshold settings makes prior approvals stale. Valid range: 0.5-1.0 inclusive; timeout <= kick <= ban. Standard 0.70 and Strict 0.90 are starting points, not accuracy claims.',
                h(
                    'div',
                    { class: 'form-row' },
                    field('Pinned Jev model', model),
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
    parent.append(settingsForm);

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
    parent.append(
        panel(
            'Jev API credential',
            'Write-only, encrypted per server. Failed replacement validation leaves the current credential unchanged.',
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
