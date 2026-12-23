import type { Authority } from '../../../shared/domain.js';
import { api, fail, HttpError, message, revokeSession } from '../api.js';
import { validateAuthorizeUrl } from '../connection.js';
import { button, field, h, input } from '../dom.js';
import { setupPanel } from '../onboarding.js';
import {
    admin,
    beginSessionAttempt,
    clearAgentSetup,
    dashboardFor,
    endSessionState,
    isCurrentAttempt,
    publishSession,
    sessionGeneration,
    state,
    updateSettings,
    type Metadata,
    type SessionAttempt,
    type SettingsVersion,
} from '../state.js';

export interface BrowserSetupOptions {
    skipSessionCheck?: boolean;
    notice?: string;
    noticeError?: boolean;
    onReconnect?: () => void | Promise<unknown>;
    navigate?: (url: string) => void;
}

let lastRender: (() => Promise<void>) | undefined;
let lastReconnect: (() => void | Promise<unknown>) | undefined;
let activeSetupBinding: { guild: string; userId: string; session: string } | null = null;

// True once a logout happened or another session took over. A session that merely expired has no successor.
function wasReplaced(attempt: SessionAttempt): boolean {
    return (
        attempt.generation !== sessionGeneration() ||
        (state.session !== '' && state.session !== attempt.session)
    );
}

export function syncAgentSetupSession(
    sessionToken: string,
    guildId: string,
    userId: string,
): boolean {
    if (
        !state.agentSetup ||
        state.agentSetup.isActive?.() === false ||
        !activeSetupBinding ||
        activeSetupBinding.guild !== guildId ||
        activeSetupBinding.userId !== userId
    ) {
        return false;
    }
    activeSetupBinding.session = sessionToken;
    return true;
}

async function reconnectAgentSetup(): Promise<void> {
    if (state.session && state.guild) {
        const attempt = beginSessionAttempt();
        try {
            const authority = await api<Authority>('me', 'GET', undefined, false, {
                cancelOnRender: false,
            });
            // A renewed token of the same user is fine here. Another sign-in is not.
            if (wasReplaced(attempt) && state.authority?.userId !== authority.userId) {
                return;
            }
            state.authority = authority;
            if (!admin()) {
                throw new Error('Server manager permission is required for Agent setup.');
            }
            if (lastRender) {
                initializeAgentSetup(lastRender, lastReconnect);
                await lastRender();
                message('Agent setup reconnected.');
                return;
            }
        } catch (e) {
            if (e instanceof HttpError && e.status === 401 && state.session && wasReplaced(attempt)) {
                return;
            }
            if (e instanceof HttpError && e.status === 401 && lastReconnect) {
                await lastReconnect();
                return;
            }
            throw e;
        }
    }
    if (lastReconnect) {
        await lastReconnect();
    }
}

export function initializeAgentSetup(
    render: () => Promise<void>,
    onReconnect?: () => void | Promise<unknown>,
): void {
    lastRender = render;
    if (onReconnect !== undefined) {
        lastReconnect = onReconnect;
    }
    clearAgentSetup();
    activeSetupBinding = null;
    if (!admin() || state.preview) {
        return;
    }
    const binding = {
        guild: state.guild,
        userId: state.authority?.userId ?? '',
        session: state.session,
    };
    activeSetupBinding = binding;
    const sdk = state.sdk;
    const hasLoadedMeta =
        Boolean(state.meta.name) ||
        state.meta.channels.length > 0 ||
        state.meta.roles.length > 0;
    state.agentSetup = setupPanel(
        async (path, method, body) => {
            if (state.guild !== binding.guild || state.session !== binding.session) {
                throw new HttpError('session_changed', 401);
            }
            const result = await api(path, method, body, false, { cancelOnRender: false });
            if (path === 'onboarding/apply' && result.receipt) {
                updateSettings({
                    value: result.after,
                    revision: result.receipt.settingsRevision,
                });
            }
            if (path === 'pause') {
                const updated = await api<SettingsVersion>('settings', 'GET', undefined, false, {
                    cancelOnRender: false,
                });
                updateSettings(updated);
                void render().catch(fail);
            }
            return result;
        },
        () => {
            state.page = 'Agent setup';
            void render().catch(fail);
        },
        dashboardFor(binding.guild),
        sdk ? url => sdk.commands.openExternalLink({ url }) : undefined,
        undefined,
        {
            onReconnect: reconnectAgentSetup,
            initialMetadata: hasLoadedMeta ? state.meta : undefined,
        },
    );
}

export function setupPage(parent: HTMLElement): void {
    const setup = h('section', { class: 'form-stack' });
    parent.append(setup);
    if (state.agentSetup) {
        state.agentSetup.mount(setup);
        return;
    }
    setup.append(
        h(
            'p',
            { class: 'notice error', role: 'alert' },
            'Agent setup is inactive because the session ended or server-manager authority changed. Reconnect to continue.',
        ),
        h(
            'div',
            { class: 'actions' },
            button('Reconnect Agent setup', reconnectAgentSetup),
        ),
    );
}

export async function renderBrowserSetup(
    app: HTMLDivElement,
    render: () => Promise<void>,
    options?: BrowserSetupOptions,
): Promise<void> {
    lastRender = render;
    if (options?.onReconnect !== undefined) {
        lastReconnect = options.onReconnect;
    }
    const navigate = options?.navigate ?? ((url: string) => location.assign(url));

    app.replaceChildren();
    const statusEl = h('div', { class: 'notice', role: 'status' });
    statusEl.hidden = true;
    state.status = statusEl;

    const retrySlot = h('div', { class: 'actions' });
    retrySlot.hidden = true;

    const initialGuild =
        typeof location !== 'undefined'
            ? new URLSearchParams(location.search).get('guild') ?? state.guild
            : state.guild;
    const server = input(initialGuild);
    const submitButton = h(
        'button',
        { type: 'submit', class: 'button primary' },
        'Sign in with Discord',
    );
    let submitting = false;
    const login = async () => {
        if (submitting) {
            return;
        }
        submitting = true;
        submitButton.disabled = true;
        submitButton.setAttribute('aria-busy', 'true');
        try {
            const response = await api(
                '/api/auth/browser/start',
                'POST',
                { guildId: server.value.trim() },
                true,
            );
            const target = validateAuthorizeUrl(response?.authorizeUrl);
            navigate(target);
        } catch (e) {
            fail(e);
        } finally {
            submitting = false;
            submitButton.removeAttribute('aria-busy');
            submitButton.disabled = false;
        }
    };
    const form = h(
        'form',
        { class: 'form-stack' },
        field('Discord server ID', server),
        h('div', { class: 'actions' }, submitButton),
    );
    form.addEventListener('submit', event => {
        event.preventDefault();
        void login();
    });

    app.append(
        h(
            'main',
            { class: 'login' },
            h('h1', {}, 'Browser-assisted setup'),
            h(
                'p',
                {},
                'Sign in with Discord for this guild. Your Manage Server or Administrator permission is checked live. WebMCP support is experimental; the same manual planner works without it.',
            ),
            statusEl,
            retrySlot,
            form,
            h('a', { href: '/' }, 'Activity and installation help'),
            h(
                'p',
                { class: 'legal-links' },
                h(
                    'a',
                    { href: '/terms', target: '_blank', rel: 'noopener noreferrer' },
                    'Terms of Service',
                ),
                h(
                    'a',
                    { href: '/privacy', target: '_blank', rel: 'noopener noreferrer' },
                    'Privacy Policy',
                ),
            ),
        ),
    );

    if (options?.notice) {
        message(options.notice, Boolean(options.noticeError));
    }

    const hydrateSession = async (): Promise<void> => {
        if (!state.session || !state.guild) {
            return;
        }
        retrySlot.replaceChildren();
        retrySlot.hidden = true;
        const attempt = beginSessionAttempt();
        try {
            const metadata = await api<Metadata>('meta', 'GET', undefined, false, {
                cancelOnRender: false,
            });
            if (!isCurrentAttempt(attempt)) {
                return;
            }
            state.meta = metadata;
            const settings = await api<SettingsVersion>('settings', 'GET', undefined, false, {
                cancelOnRender: false,
            });
            if (!isCurrentAttempt(attempt)) {
                return;
            }
            updateSettings(settings);
            state.page = 'Agent setup';
            initializeAgentSetup(render, options?.onReconnect ?? lastReconnect);
            await render();
        } catch (e) {
            if (wasReplaced(attempt)) {
                // Neither the error nor its cleanup belongs to the session that is there now.
                return;
            }
            if (e instanceof HttpError && e.status === 401) {
                endSessionState();
                fail(e);
                return;
            }
            // Preserve the already-acquired session across transient meta/settings failures.
            fail(e);
            retrySlot.replaceChildren(
                button('Retry loading dashboard', hydrateSession),
            );
            retrySlot.hidden = false;
        }
    };

    if (!options?.skipSessionCheck && !state.session) {
        const attempt = beginSessionAttempt();
        try {
            const auth = await api('/api/auth/browser/session', 'POST', {}, true);
            if (!publishSession(attempt, auth)) {
                revokeSession(auth.sessionToken);
                return;
            }
        } catch (e) {
            if (isCurrentAttempt(attempt) && !(e instanceof HttpError && e.status === 401)) {
                fail(e);
            }
            return;
        }
    }

    if (state.session && state.guild) {
        await hydrateSession();
    }
}
