import { button, frame, h } from './dom.js';

export function modal(
    title: string,
    description: string,
    body: HTMLElement,
    actions: HTMLElement[],
): HTMLDialogElement {
    const dialog = frame(
        'dialog',
        'modal',
        h('h2', {}, title),
        h('p', { class: 'muted' }, description),
        body,
        h('div', { class: 'actions' }, ...actions),
    );
    const close = () => dialog.close();
    dialog.addEventListener('close', () => dialog.remove());
    dialog.querySelector('.window-body')!.append(button('Close', close, 'quiet'));
    dialog.append(
        h(
            'button',
            {
                type: 'button',
                class: 'window-close',
                'aria-label': 'Close dialog',
                onclick: close,
            },
            '✕',
        ),
    );
    document.body.append(dialog);
    dialog.showModal();
    return dialog;
}

export function confirmAction(title: string, description: string): Promise<boolean> {
    return new Promise(resolve => {
        let done = false;
        const dialog = modal(title, description, h('div'), []);
        const yes = button(
            'Confirm',
            () => {
                done = true;
                resolve(true);
                dialog.close();
            },
            'danger',
        );
        dialog.querySelector('.window-body')!.append(yes);
        dialog.addEventListener('close', () => {
            if (!done) {
                resolve(false);
            }
        });
    });
}
