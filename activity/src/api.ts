import type { Settings } from '../../shared/domain.js';
import {
    apiResponse,
    BotNotInServerError,
    HttpError,
    installUrl,
    isAbortError,
    isAuthRevocationError,
    SessionSupersededError,
} from './connection.js';
import { button, h, pretty, setButtonErrorHandler } from './dom.js';
import {
    clearAgentSetup,
    sessionGeneration,
    state,
    updateSettings,
    type SettingsVersion,
} from './state.js';

export { apiResponse, HttpError };

export interface ApiOptions {
    signal?: AbortSignal;
    cancelOnRender?: boolean;
}

export type UnauthorizedHandler = (error: HttpError) => Promise<boolean>;

let retryHandler: () => void | Promise<unknown> = () => {};
let unauthorizedHandler: UnauthorizedHandler | null = null;
let renderAbortSignal: AbortSignal | undefined;

export function setRetryHandler(handler: () => void | Promise<unknown>): void {
    retryHandler = handler;
}

export function setUnauthorizedHandler(handler: UnauthorizedHandler | null): void {
    unauthorizedHandler = handler;
}

export function setRenderAbortSignal(signal: AbortSignal | undefined): void {
    renderAbortSignal = signal;
}

// Tokens this page is asking the server to end, so that two waiters on one attempt send one request.
const endingSessions = new Set<string>();

// Best effort: ends one session on the server, using that session's own token. It never waits, never fails the caller
// and never touches the current session.
export function revokeSession(sessionToken: unknown): void {
    if (
        typeof sessionToken !== 'string' ||
        !sessionToken ||
        sessionToken === state.session ||
        endingSessions.has(sessionToken)
    ) {
        return;
    }
    endingSessions.add(sessionToken);
    void (async () => {
        await fetch('/api/auth/logout', {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${sessionToken}`,
                'Content-Type': 'application/json',
            },
            body: '{}',
            keepalive: true,
        });
    })()
        .catch(() => {})
        .finally(() => endingSessions.delete(sessionToken));
}

function assertGeneration(started: number): void {
    if (started !== sessionGeneration()) {
        throw new SessionSupersededError();
    }
}

export function getRenderAbortSignal(): AbortSignal | undefined {
    return renderAbortSignal;
}

function connectedStatus(): HTMLDivElement | null {
    const el = state.status;
    if (!el) {
        return null;
    }
    if ('isConnected' in el && el.isConnected === false) {
        return null;
    }
    return el;
}

export function message(value: string, error = false): void {
    const status = connectedStatus();
    if (status) {
        status.textContent = value;
        status.className = error ? 'notice error' : 'notice';
        status.setAttribute('role', error ? 'alert' : 'status');
        status.hidden = false;
    }
}

// Discord can leave an authorization request unanswered, for example when its prompt opens in another window.
// Explains that and offers a new request; null removes the notice once Discord has answered.
export function authorizationUnanswered(retry: (() => void) | null): void {
    const status = connectedStatus();
    if (!status) {
        return;
    }
    if (!retry) {
        status.hidden = true;
        return;
    }
    message(
        'Discord has not answered the sign-in request yet. If the call is popped out, look for an authorization prompt in the main Discord window. If there is none, return the call to the main window, then try again.',
    );
    status.append(
        h(
            'div',
            { class: 'actions' },
            button('Try again', () => {
                message('Connecting to Discord…');
                retry();
            }),
        ),
    );
}

export function fail(e: unknown): void {
    if (isAbortError(e)) {
        return;
    }
    const text = e instanceof Error ? pretty(e.message) : 'Request failed';
    message(text, true);
    const status = connectedStatus();
    // An Activity can run in a server without the bot; offer Discord's install screen with this server preselected.
    if (e instanceof BotNotInServerError && state.sdk && state.guild && status) {
        const sdk = state.sdk;
        const guild = state.guild;
        status.append(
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
    } else if (!status && state.app) {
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

function isPlainObject(v: unknown): v is Record<string, unknown> {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isSettingsVersion(v: unknown): v is SettingsVersion {
    return (
        isPlainObject(v) &&
        typeof v.revision === 'number' &&
        isPlainObject(v.value) &&
        typeof v.value.enforcement === 'boolean'
    );
}

function syncSettingsFromResponse(path: string, method: string, data: unknown): void {
    const route = path.split('?')[0];
    if (
        route === 'dashboard' &&
        method === 'GET' &&
        isPlainObject(data) &&
        isSettingsVersion(data.settings)
    ) {
        updateSettings(data.settings);
        return;
    }
    if (
        ((route === 'settings' && (method === 'GET' || method === 'PUT')) ||
            (route === 'channels' && method === 'PUT')) &&
        isSettingsVersion(data)
    ) {
        updateSettings(data);
        return;
    }
    if (route === 'pause' && method === 'POST' && state.settings) {
        updateSettings({
            ...state.settings,
            value: { ...state.settings.value, enforcement: false },
        });
        return;
    }
    if (
        route === 'onboarding/apply' &&
        method === 'POST' &&
        isPlainObject(data) &&
        isPlainObject(data.receipt) &&
        isPlainObject(data.after) &&
        typeof data.after.enforcement === 'boolean'
    ) {
        const revision =
            typeof data.receipt.settingsRevision === 'number'
                ? data.receipt.settingsRevision
                : (state.settings?.revision ?? 1);
        updateSettings({
            value: data.after as unknown as Settings,
            revision,
        });
    }
}

function resolveSignal(
    method: string,
    global: boolean,
    options?: ApiOptions,
): AbortSignal | undefined {
    if (options?.signal) {
        return options.signal;
    }
    if (!global && method.toUpperCase() === 'GET' && options?.cancelOnRender !== false) {
        return renderAbortSignal;
    }
    return undefined;
}

async function handleFailedResponse(
    response: Response,
    global: boolean,
    expiredSession: string,
    retried: boolean,
    generation: number,
): Promise<'retry'> {
    let error: HttpError;
    try {
        await apiResponse(response);
        error = new HttpError('Request failed', response.status);
    } catch (caught) {
        error =
            caught instanceof HttpError
                ? caught
                : new HttpError(
                      caught instanceof Error ? caught.message : 'Request failed',
                      response.status,
                  );
    }
    if (!global) {
        // A late rejection of a session that has since ended says nothing about the one that replaced it.
        assertGeneration(generation);
        if (error.status === 401) {
            if (!retried && expiredSession) {
                if (state.session && state.session !== expiredSession) {
                    return 'retry';
                }
                if (unauthorizedHandler) {
                    const renewed = await unauthorizedHandler(error);
                    if (renewed && state.session) {
                        assertGeneration(generation);
                        return 'retry';
                    }
                    throw error;
                }
            }
            if (state.session === expiredSession) {
                state.session = '';
                clearAgentSetup();
            }
        } else if (isAuthRevocationError(error) && state.session === expiredSession) {
            clearAgentSetup();
        }
    }
    throw error;
}

// A connection that drops after a logout is not an error of the session that followed.
async function guildFetch(url: string, init: RequestInit, generation: number): Promise<Response> {
    try {
        return await fetch(url, init);
    } catch (error) {
        assertGeneration(generation);
        throw error;
    }
}

export async function api<T = any>(
    path: string,
    method = 'GET',
    body?: unknown,
    global = false,
    options?: ApiOptions,
): Promise<T> {
    const upperMethod = method.toUpperCase();
    const signal = resolveSignal(upperMethod, global, options);
    const url = global ? path : `/api/g/${state.guild}/${path}`;
    const generation = sessionGeneration();
    const user = state.authority?.userId;

    for (let round = 0; round < 2; round++) {
        const usedSession = state.session;
        const init: RequestInit = {
            method: upperMethod,
            headers: {
                ...(usedSession ? { Authorization: `Bearer ${usedSession}` } : {}),
                ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
            },
            body: body === undefined ? undefined : JSON.stringify(body),
            ...(signal ? { signal } : {}),
        };
        const response = await (global
            ? fetch(url, init)
            : guildFetch(url, init, generation));
        if (!response.ok) {
            const action = await handleFailedResponse(
                response,
                global,
                usedSession,
                round > 0,
                generation,
            );
            if (action === 'retry') {
                continue;
            }
        }
        const data = await apiResponse<T>(response);
        if (!global) {
            assertGeneration(generation);
            // A renewed token of the same user still counts as the same sign-in.
            if (state.session === usedSession || state.authority?.userId === user) {
                syncSettingsFromResponse(path, upperMethod, data);
            }
        }
        return data;
    }
    throw new HttpError('Request failed', 401);
}

export async function blobRequest(path: string, options?: ApiOptions): Promise<Blob> {
    const signal = resolveSignal('GET', false, options);
    const url = `/api/g/${state.guild}/${path}`;
    const generation = sessionGeneration();

    for (let round = 0; round < 2; round++) {
        const usedSession = state.session;
        const response = await guildFetch(
            url,
            {
                headers: usedSession ? { Authorization: `Bearer ${usedSession}` } : {},
                ...(signal ? { signal } : {}),
            },
            generation,
        );
        if (!response.ok) {
            const action = await handleFailedResponse(
                response,
                false,
                usedSession,
                round > 0,
                generation,
            );
            if (action === 'retry') {
                continue;
            }
        }
        const blob = await response.blob();
        assertGeneration(generation);
        return blob;
    }
    throw new HttpError('Request failed', 401);
}

setButtonErrorHandler(fail);
