import { button, frame, h } from './dom.js';

let modalSequence = 0;

interface FocusableElement {
    focus?: () => void;
    isConnected?: boolean;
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
    const active = document.activeElement as FocusableElement | null;
    const previousFocus = active && typeof active.focus === 'function' ? active : null;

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
        if (previousFocus && previousFocus.isConnected !== false) {
            previousFocus.focus?.();
        }
    });

    document.body.append(dialog);
    dialog.showModal();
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
