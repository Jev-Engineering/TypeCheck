import { button, frame, h } from './dom.js';

let modalSequence = 0;

interface FocusableElement {
    focus?: () => void;
    isConnected?: boolean;
}

type FormControl = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

const NOT_WRITABLE_TYPES = new Set(['hidden', 'button', 'submit', 'reset', 'image']);

function isShown(control: FormControl, dialog: HTMLDialogElement): boolean {
    for (let node: HTMLElement | null = control; node && node !== dialog; node = node.parentElement) {
        const inDisabledFieldset =
            node.tagName === 'FIELDSET' && (node as HTMLFieldSetElement).disabled;
        if (node.hidden || node.inert || inDisabledFieldset) {
            return false;
        }
    }
    // Also covers display:none from the stylesheet and the content of a closed <details>.
    return (
        typeof control.checkVisibility !== 'function' ||
        control.checkVisibility({ checkVisibilityCSS: true })
    );
}

// The header's close button comes first in the document, so without help a dialog opens on it instead of on its form.
// A dialog with nothing to fill in, such as a confirmation, opens on close and never on its danger button.
function focusInitialControl(dialog: HTMLDialogElement): void {
    const field = Array.from(dialog.querySelectorAll<FormControl>('input, select, textarea')).find(
        control =>
            !control.disabled &&
            !(control as HTMLInputElement).readOnly &&
            !NOT_WRITABLE_TYPES.has(control.type) &&
            isShown(control, dialog),
    );
    const target: FocusableElement | null = field ?? dialog.querySelector<HTMLElement>('.window-close');
    target?.focus?.();
}

// When the control that opened a dialog is gone, focus goes to the dialog underneath or to the page content.
function focusFallback(): void {
    const open = Array.from(document.querySelectorAll<HTMLDialogElement>('dialog[open]')).at(-1);
    if (open) {
        focusInitialControl(open);
    } else {
        document.querySelector<HTMLElement>('#main-content')?.focus({ preventScroll: true });
    }
}

// The control that had focus. A button that loads something before it opens a dialog is disabled meanwhile and has lost
// focus by then, but it still marks itself as busy.
function currentOpener(): FocusableElement | null {
    const active = document.activeElement as FocusableElement | null;
    if (!active || active === (document.body as FocusableElement)) {
        const busy = Array.from(document.querySelectorAll<HTMLElement>('button[aria-busy="true"]'));
        if (busy.length === 1) {
            return busy[0]!;
        }
    }
    return active && typeof active.focus === 'function' ? active : null;
}

// The browser reports a closed dialog in a later task. By then the user, or a dialog opened next, may hold the focus.
function focusIsElsewhere(opener: FocusableElement): boolean {
    const active = document.activeElement as FocusableElement | null;
    return (
        active !== null &&
        active !== opener &&
        active !== (document.body as FocusableElement) &&
        active.isConnected !== false
    );
}

function restoreFocus(opener: FocusableElement | null): void {
    if (!opener || focusIsElsewhere(opener)) {
        return;
    }
    const isConnected = () => opener.isConnected !== false;
    if (isConnected()) {
        opener.focus?.();
        if (document.activeElement === opener) {
            return;
        }
    }
    // The opener is often a button that stays disabled until its action ends, as after confirmAction(). It cannot take
    // focus yet, so look again once the action had a chance to finish, unless the user has moved on by then.
    setTimeout(() => {
        if (typeof document === 'undefined' || focusIsElsewhere(opener)) {
            return;
        }
        if (isConnected()) {
            opener.focus?.();
        }
        if (document.activeElement !== opener) {
            focusFallback();
        }
    }, 0);
}

export function modal(
    title: string,
    description: string,
    body: HTMLElement,
    actions: HTMLElement[],
): HTMLDialogElement {
    const id = ++modalSequence;
    const titleId = `modal-title-${id}`;
    const descId = `modal-desc-${id}`;
    const previousFocus = currentOpener();

    let closed = false;
    let dialog!: HTMLDialogElement;
    const close = () => {
        if (closed) {
            return;
        }
        dialog.close();
    };

    const closeHeaderButton = h(
        'button',
        {
            type: 'button',
            class: 'window-close',
            'aria-label': 'Close dialog',
            onclick: close,
        },
        '✕',
    );
    const actionBar = h(
        'div',
        { class: 'actions wrap' },
        ...actions,
        button('Close', close, 'quiet'),
    );

    dialog = frame(
        'dialog',
        'modal',
        h('h2', { id: titleId }, title),
        h('p', { id: descId, class: 'muted' }, description),
        body,
        actionBar,
    );
    dialog.setAttribute('aria-labelledby', titleId);
    dialog.setAttribute('aria-describedby', descId);

    const bar = dialog.querySelector('.window-bar');
    if (bar) {
        bar.append(closeHeaderButton);
    } else {
        dialog.prepend(closeHeaderButton);
    }

    dialog.addEventListener('keydown', event => {
        if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing) {
            event.preventDefault();
            close();
        }
    });

    dialog.addEventListener('close', () => {
        if (closed) {
            return;
        }
        closed = true;
        dialog.remove();
        restoreFocus(previousFocus);
    });

    document.body.append(dialog);
    dialog.showModal();
    focusInitialControl(dialog);
    return dialog;
}

export function confirmAction(title: string, description: string): Promise<boolean> {
    return new Promise(resolve => {
        let settled = false;
        let dialog: HTMLDialogElement | undefined;
        const finish = (confirmed: boolean) => {
            if (settled) {
                return;
            }
            settled = true;
            resolve(confirmed);
        };
        const yes = button(
            'Confirm',
            () => {
                finish(true);
                dialog?.close();
            },
            'danger',
        );
        dialog = modal(title, description, h('div'), [yes]);
        dialog.addEventListener('cancel', () => {
            finish(false);
            dialog?.close();
        });
        dialog.addEventListener('close', () => finish(false));
    });
}
