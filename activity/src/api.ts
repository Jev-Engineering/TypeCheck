import { apiResponse, BotNotInServerError, HttpError, installUrl } from './connection.js';
import { button, h, pretty, setButtonErrorHandler } from './dom.js';
import { clearAgentSetup, state } from './state.js';

export { apiResponse, HttpError };

let retryHandler: () => void | Promise<unknown> = () => {};

export function setRetryHandler(handler: () => void | Promise<unknown>): void {
    retryHandler = handler;
}

export function message(value: string, error = false): void {
    if (state.status) {
        state.status.textContent = value;
        state.status.className = error ? 'notice error' : 'notice';
        state.status.hidden = false;
    }
}

export function fail(e: unknown): void {
    const text = e instanceof Error ? pretty(e.message) : 'Request failed';
    message(text, true);
    // An Activity can run in a server without the bot; offer Discord's install screen with this server preselected.
    if (e instanceof BotNotInServerError && state.sdk && state.guild && state.status) {
        const sdk = state.sdk;
        const guild = state.guild;
        state.status.append(
            h(
                'div',
                { class: 'actions' },
                button('Add TypeCheck to this server', () =>
                    sdk.commands.openExternalLink({
                        url: installUrl(state.connectionClientId, guild),
                    }),
                ),
            ),
            h(
                'small',
                {},
                'Requires the Manage Server permission in this server. Server owners and members with Administrator have it; otherwise ask one of them to add TypeCheck.',
            ),
        );
    }
    const open =
        typeof document !== 'undefined'
            ? Array.from(document.querySelectorAll<HTMLDialogElement>('dialog[open]')).at(-1)
            : undefined;
    if (open) {
        open.querySelector('.modal-error')?.remove();
        (open.querySelector('.window-body') ?? open).prepend(
            h('div', { class: 'notice error modal-error', role: 'alert' }, text),
        );
    } else if (!state.status && state.app) {
        state.app.replaceChildren(
            h(
                'main',
                { class: 'login' },
                h('h1', {}, 'Unable to load TypeCheck'),
                h('p', { role: 'alert' }, text),
                button('Retry', () => retryHandler()),
            ),
        );
    }
}

export async function api<T = any>(
    path: string,
    method = 'GET',
    body?: unknown,
    global = false,
): Promise<T> {
    const response = await fetch(global ? path : `/api/g/${state.guild}/${path}`, {
        method,
        headers: {
            ...(state.session ? { Authorization: `Bearer ${state.session}` } : {}),
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok && [401, 403].includes(response.status)) {
        clearAgentSetup();
    }
    if (response.status === 401) {
        state.session = '';
    }
    return apiResponse<T>(response);
}

export async function blobRequest(path: string): Promise<Blob> {
    const response = await fetch(`/api/g/${state.guild}/${path}`, {
        headers: { Authorization: `Bearer ${state.session}` },
    });
    if (!response.ok) {
        throw new Error('Cannot retrieve file');
    }
    return response.blob();
}

setButtonErrorHandler(fail);
