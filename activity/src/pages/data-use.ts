import {
    DATA_USE_CHOICES,
    DATA_USE_NOTICE_VERSION,
    dataUseGranted,
    type DataUseChoice,
    type DataUseConsentKey,
} from '../../../shared/data-use.js';
import { api, HttpError, message } from '../api.js';
import { button, check, h, panel } from '../dom.js';
import { legalUrl, state, type SettingsVersion } from '../state.js';

const LABELS: Record<DataUseConsentKey, { label: string; hint: string }> = {
    typesafeReviewConsent: {
        label: 'Allow TypeSafe to review this server’s inputs and outputs',
        hint: 'Lets TypeSafe, which provides Jev, read and analyze requests and responses to understand model issues and debug use cases. TypeSafe says they are not used for training.',
    },
    completeTechTrainingConsent: {
        label: 'Allow CompleteTech LLC to use this server’s data for model training',
        hint: 'Covers possible model training and improvement by CompleteTech LLC, the service host. This release only records the permission. It has no training collection, export or pipeline.',
    },
};

const CONFLICTS: Record<string, string> = {
    revision_conflict:
        'Nothing was saved: this server’s settings changed after this page loaded. Press Refresh, check the saved choices, then save again.',
    data_use_notice_conflict:
        'Nothing was saved: the data-use notice was updated after this page loaded. Reload TypeCheck, read the current notice, then choose again.',
    owner_or_administrator_required:
        'Nothing was saved: only the server owner or a member with Administrator can change these choices.',
};

interface ChoiceControl {
    choice: DataUseChoice;
    box: HTMLInputElement;
    node: HTMLLabelElement;
    savedNote: HTMLParagraphElement;
}

function announce(text: string, error = false): void {
    message(text, error);
    state.status?.setAttribute('tabindex', '-1');
    state.status?.focus();
}

// Discord blocks ordinary navigation inside an Activity, so links go through its own prompt there.
function externalLink(href: string, label: string): HTMLAnchorElement {
    const link = h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, label);
    link.addEventListener('click', event => {
        if (state.sdk) {
            event.preventDefault();
            void state.sdk.commands
                .openExternalLink({ url: href })
                .catch(() => message('Discord could not open that link.', true));
        }
    });
    return link;
}

function describeSaved({ consent, notice }: DataUseChoice): string {
    const saved = state.settings!.value;
    if (!saved[consent]) {
        return 'Saved choice: off.';
    }
    if (dataUseGranted(saved, consent)) {
        return `Saved choice: on, under notice ${saved[notice]}.`;
    }
    return `Turned on under an earlier notice (${saved[notice] ?? 'not recorded'}), so it no longer counts. Turn it on again under the current notice, or save it as off.`;
}

/** Saved on its own, so unsaved edits elsewhere on the Settings page stay put. */
export function dataUsePanel(): HTMLElement {
    const host = h('div');
    const redraw = (): void => host.replaceChildren(draw());

    const save = async (value: Partial<Record<DataUseConsentKey, boolean>>, done: string): Promise<void> => {
        if (Object.keys(value).length === 0) {
            announce('No data-use changes to save.');
            return;
        }
        try {
            state.settings = await api<SettingsVersion>('settings', 'PUT', {
                value,
                revision: state.settings!.revision,
                noticeVersion: DATA_USE_NOTICE_VERSION,
            });
        } catch (error) {
            const known = error instanceof HttpError ? CONFLICTS[error.message] : undefined;
            if (!known) {
                throw error;
            }
            announce(known, true);
            return;
        }
        redraw();
        announce(`${done} TypeSafe’s own organization setting is managed separately.`);
    };

    const draw = (): HTMLElement => {
        const saved = state.settings!.value;
        const editable = state.authority?.owner === true || state.authority?.administrator === true;
        const [review, training] = DATA_USE_CHOICES.map(choice => {
            const { label, hint } = LABELS[choice.consent];
            const control = check(label, dataUseGranted(saved, choice.consent), hint);
            control.box.name = choice.consent;
            control.box.disabled = !editable;
            return { ...control, choice, savedNote: h('p', { class: 'muted' }, describeSaved(choice)) };
        }) as [ChoiceControl, ChoiceControl];
        // Send only what changes. An earlier-notice permission is stored as on, so leaving it unchecked clears it.
        const changes = (): Partial<Record<DataUseConsentKey, boolean>> =>
            Object.fromEntries(
                [review, training]
                    .filter(({ box, choice: { consent } }) =>
                        box.checked ? !dataUseGranted(saved, consent) : saved[consent] === true,
                    )
                    .map(({ box, choice }) => [choice.consent, box.checked]),
            );
        const stored = DATA_USE_CHOICES.filter(({ consent }) => saved[consent] === true);

        return panel(
            'Optional data use',
            'Two separate, voluntary choices. Both start off, and moderation works the same without them. They have their own save button: Save settings, packs and setup plans never change them.',
            review.node,
            review.savedNote,
            h(
                'p',
                { class: 'muted' },
                'This records your server’s permission in TypeCheck only. TypeCheck cannot change or check TypeSafe’s own “Help improve TypeSafe models” setting, which the API-key owner manages in the ',
                externalLink('https://console.typesafe.ai', 'TypeSafe console'),
                ' for their entire organization. Turning this off here does not override that setting.',
            ),
            training.node,
            training.savedNote,
            h(
                'p',
                { class: 'muted' },
                'Turn on a choice only for data you have the authority to share. A server’s permission does not replace members’ own rights or consent.',
            ),
            h(
                'p',
                { class: 'muted' },
                'To withdraw, uncheck a choice and save. Withdrawing stops the permission from then on; it cannot undo earlier processing. Notice ',
                h('strong', {}, DATA_USE_NOTICE_VERSION),
                ': ',
                externalLink(`${legalUrl('/privacy')}#optional-data-use`, 'read it in the Privacy Policy'),
                '.',
            ),
            editable
                ? h(
                      'div',
                      { class: 'actions wrap' },
                      button('Save data-use choices', () => save(changes(), 'Data-use choices saved in TypeCheck.')),
                      stored.length > 0
                          ? button(
                                'Withdraw all data-use permission',
                                () =>
                                    save(
                                        Object.fromEntries(stored.map(({ consent }) => [consent, false])),
                                        'All data-use permission withdrawn in TypeCheck.',
                                    ),
                                'quiet',
                            )
                          : null,
                  )
                : h(
                      'p',
                      { class: 'notice' },
                      'Only the server owner or a member with Administrator can change these choices. Manage Server is not enough.',
                  ),
        );
    };

    redraw();
    return host;
}
