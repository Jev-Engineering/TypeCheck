import { ACTIONS, parseSettings } from '../../../shared/domain.js';
import { api, message } from '../api.js';
import { channelMultiSelect, channelSelect, roleMultiSelect } from '../channel-selectors.js';
import { badge, button, check, date, field, h, input, panel, pretty, select } from '../dom.js';
import { confirmAction } from '../modal.js';
import { admin, state, type Metadata, type SettingsVersion } from '../state.js';

export async function settingsPage(
    parent: HTMLElement,
    render: () => Promise<void>,
): Promise<void> {
    [state.settings, state.meta] = await Promise.all([
        api<SettingsVersion>('settings'),
        api<Metadata>('meta'),
    ]);
    const s = structuredClone(state.settings.value);
    const textEnabled = check(
        'Enable native message-text analysis',
        s.textModerationEnabled ?? false,
        'Separate from image context. Only enabled, configured text rules run. Automatic actions additionally require current text calibration approval and global enforcement.',
    );
    parent.append(
        panel(
            'Native text moderation',
            'Disabled by default. Raw message text is refetched transiently and is not retained in jobs or decision evidence.',
            textEnabled.node,
        ),
    );
    const contentContext = check(
        'Allow posting-message text as labeled context for content rules',
        s.contentMessageContext ?? false,
        'Never includes history, private messages or unrelated attachments.',
    );
    parent.append(
        panel(
            'Image content context',
            'Opt-in applies only to rules configured to use the posting message.',
            contentContext.node,
        ),
    );
    const monitored = channelMultiSelect(
        'Monitored channels (multiple selection)',
        state.meta.channels,
        s.channels,
    );
    const excluded = channelMultiSelect('Excluded channels', state.meta.channels, s.excludedChannels);
    if (!admin()) {
        parent.append(
            panel(
                'Channel configuration',
                'Choose channels by server category. No channel is monitored when none is selected.',
                monitored.node,
                excluded.node,
                button('Save channels', async () => {
                    await api('channels', 'PUT', {
                        channels: monitored.values(),
                        excludedChannels: excluded.values(),
                        revision: state.settings!.revision,
                    });
                    await render();
                }),
            ),
        );
        return;
    }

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
    const retention = input(String(s.logRetentionDays), 'number');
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

    parent.append(
        panel(
            'Monitoring & enforcement',
            'Default: no monitored channels, no automatic actions. Source images are transient and not retained.',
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
    );
    parent.append(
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
            h(
                'div',
                { class: 'actions' },
                button('Save settings', async () => {
                    const enabling = enforcement.box.checked && !s.enforcement;
                    if (
                        enabling &&
                        !(await confirmAction(
                            'Enable automatic enforcement?',
                            'Only approved rules will execute. Model errors and uncertain matches do not authorize punishment. False positives remain possible.',
                        ))
                    ) {
                        return;
                    }
                    const value = {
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
                        model: model.value,
                        thresholds: Object.fromEntries(
                            [...thresholds].map(([a, v]) => [a, Number(v.value)]),
                        ),
                    };
                    await api('settings', 'PUT', {
                        value: parseSettings(value),
                        revision: state.settings!.revision,
                        ...(enabling ? { acknowledgement: 'ENABLE_AUTOMATIC_ENFORCEMENT' } : {}),
                    });
                    await render();
                    message('Settings saved. Review any stale rule approvals.');
                }),
            ),
        ),
    );

    const credential = await api('credentials');
    const key = input('', 'password');
    key.autocomplete = 'new-password';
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
            field('New or replacement API key', key),
            h(
                'div',
                { class: 'actions' },
                button('Validate & save key', async () => {
                    try {
                        await api('credentials', 'PUT', { apiKey: key.value });
                        await render();
                        message('Credential validated and saved.');
                    } finally {
                        key.value = '';
                    }
                }),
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
                              }
                          },
                          'danger',
                      )
                    : null,
            ),
        ),
    );
}
