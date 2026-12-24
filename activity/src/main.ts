import type { Authority } from '../../shared/domain.js';
import {
    api,
    authorizationUnanswered,
    fail,
    message,
    revokeSession,
    setRenderAbortSignal,
    setRetryHandler,
    setUnauthorizedHandler,
} from './api.js';
import {
    activityAuth,
    installUrl,
    isAbortError,
    serializeConnection,
    SessionSupersededError,
} from './connection.js';
import { badge, button, frame, h } from './dom.js';
import { costsPage } from './pages/costs.js';
import { historicalPage } from './pages/historical.js';
import { libraryPage } from './pages/library.js';
import { logsPage } from './pages/logs.js';
import { overviewPage } from './pages/overview.js';
import { packsPage } from './pages/packs.js';
import { permissionsPage } from './pages/permissions.js';
import { rulesPage } from './pages/rules.js';
import { settingsPage } from './pages/settings.js';
import {
    initializeAgentSetup,
    renderBrowserSetup,
    setupPage,
    syncAgentSetupSession,
} from './pages/setup.js';
import {
    admin,
    beginSessionAttempt,
    can,
    clearAgentSetup,
    endSessionState,
    isCurrentAttempt,
    legalUrl,
    links,
    onSettingsChange,
    publishSession,
    sessionGeneration,
    state,
    updateSettings,
    type Metadata,
    type PageName,
    type SDK,
    type SettingsVersion,
} from './state.js';

interface AuthSession {
    accessToken?: string;
    sessionToken: string;
    authority: Authority;
}

interface ShellRefs {
    app: HTMLDivElement;
    skipLink: HTMLAnchorElement;
    root: HTMLDivElement;
    workspace: HTMLDivElement;
    nav: HTMLElement;
    navButtons: Map<PageName, HTMLButtonElement>;
    navOrder: PageName[];
    envEyebrow: HTMLParagraphElement;
    serverName: HTMLElement;
    enforcementBadge: HTMLSpanElement;
    pauseButton: HTMLButtonElement;
    previewBadge: HTMLSpanElement;
    main: HTMLElement;
}

interface RunningSignIn {
    generation: number;
    // A start() left the screen to this sign-in. If the sign-in fails, the sign-in screen is still due.
    owesScreen: boolean;
}

let activeShell: ShellRefs | null = null;
let renderSeq = 0;
let activeRenderController: AbortController | null = null;
let sdkClientId = '';
// Every start() supersedes the ones before it.
let startSequence = 0;
// Counts sign-ins as they begin, so that a start() which waited can tell that one began after it.
let signInsBegun = 0;
let runningSignIn: RunningSignIn | null = null;

export const authenticateSession = activityAuth<AuthSession>({
    start: async () => (await api('/api/auth/start', 'POST', {}, true)).nonce,
    authorize: async nonce =>
        (
            await state.sdk!.commands.authorize({
                client_id: state.connectionClientId,
                response_type: 'code',
                state: nonce,
                prompt: 'none',
                scope: ['identify'],
            })
        ).code,
    exchange: (code, nonce) =>
        api('/api/auth/exchange', 'POST', { code, nonce, guildId: state.guild }, true),
    renew: (accessToken, nonce) =>
        api('/api/auth/renew', 'POST', { accessToken, nonce, guildId: state.guild }, true),
    authenticate: async auth => {
        await state.sdk!.commands.authenticate({ access_token: auth.accessToken! });
    },
    accessToken: auth => {
        const token = auth.accessToken!;
        auth.accessToken = undefined;
        return token;
    },
    discard: auth => {
        auth.accessToken = undefined;
        revokeSession(auth.sessionToken);
    },
    unanswered: authorizationUnanswered,
});

// Every logout or session loss goes through here: nothing that is still in flight can publish after it.
function endSession(): string {
    authenticateSession.clear();
    return endSessionState();
}

// Runs or joins a sign-in or renewal and publishes its result, unless a logout or a newer session got there first.
// In that case only the credential issued here is ended.
async function openSession(): Promise<AuthSession> {
    const attempt = beginSessionAttempt();
    const auth = await authenticateSession();
    if (!publishSession(attempt, auth)) {
        revokeSession(auth.sessionToken);
        throw new SessionSupersededError();
    }
    return auth;
}

export async function waitForSdkReady(
    sdk: Pick<SDK, 'ready'>,
    timeoutMs = 12000,
): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        await Promise.race([
            sdk.ready(),
            new Promise<never>((_, reject) => {
                timer = setTimeout(
                    () => reject(new Error('Open this application as a Discord Activity')),
                    timeoutMs,
                );
            }),
        ]);
    } finally {
        if (timer !== undefined) {
            clearTimeout(timer);
        }
    }
}

export async function acquireReadySdk(
    clientId: string,
    loadSdk: (id: string) => Promise<SDK> | SDK,
    timeoutMs = 12000,
): Promise<SDK> {
    const reuse = state.sdk && sdkClientId === clientId ? state.sdk : null;
    const candidate = reuse ?? (await loadSdk(clientId));
    try {
        await waitForSdkReady(candidate, timeoutMs);
    } catch (error) {
        if (state.sdk === candidate) {
            state.sdk = null;
            sdkClientId = '';
        }
        throw error;
    }
    if (state.sdk && state.sdk !== candidate && sdkClientId === clientId) {
        // A newer connect finished its handshake first; keep the instance it already uses.
        return state.sdk;
    }
    state.sdk = candidate;
    sdkClientId = clientId;
    return candidate;
}

export function cancelActiveRender(): void {
    renderSeq++;
    if (activeRenderController) {
        activeRenderController.abort();
        activeRenderController = null;
    }
    setRenderAbortSignal(undefined);
}

export function resetShellForTests(): void {
    cancelActiveRender();
    activeShell = null;
    sdkClientId = '';
    runningSignIn = null;
}

export function syncEnforcementBadge(): void {
    if (!activeShell) {
        return;
    }
    const enforcement = Boolean(state.settings?.value.enforcement);
    activeShell.enforcementBadge.textContent = enforcement ? 'ENFORCEMENT ON' : 'MONITOR ONLY';
    activeShell.enforcementBadge.className = `badge ${enforcement ? 'green' : 'amber'}`;
}

onSettingsChange(syncEnforcementBadge);

function legalLink(path: '/terms' | '/privacy', label: string): HTMLAnchorElement {
    const href = state.sdk ? legalUrl(path) : path;
    const link = h(
        'a',
        {
            href,
            target: '_blank',
            rel: 'noopener noreferrer',
        },
        label,
    );
    link.addEventListener('click', event => {
        if (state.sdk) {
            event.preventDefault();
            void state.sdk.commands.openExternalLink({ url: legalUrl(path) }).catch(fail);
        }
    });
    return link;
}

async function reconnectSession(): Promise<void> {
    if (state.sdk && state.connectionClientId && !state.preview) {
        await connect(state.connectionClientId);
        return;
    }
    if (typeof location !== 'undefined' && location.pathname === '/setup' && state.app) {
        cancelActiveRender();
        activeShell = null;
        endSession();
        await renderBrowserSetup(state.app, render, {
            skipSessionCheck: true,
            notice: 'Sign in with Discord to reconnect Agent setup.',
            onReconnect: reconnectSession,
        });
        return;
    }
    await start(false);
}

// Returns whether the sign-in screen is still the right place for a message about the session that just ended.
async function showSignInScreen(): Promise<boolean> {
    const ended = sessionGeneration();
    await start(false);
    return ended === sessionGeneration() && !state.session && !signInUnderway();
}

export async function handleUnauthorized(): Promise<boolean> {
    const started = sessionGeneration();
    const expired = state.session;
    if (state.sdk && !state.preview && state.guild) {
        try {
            const auth = await openSession();
            if (admin()) {
                if (!syncAgentSetupSession(auth.sessionToken, state.guild, auth.authority.userId)) {
                    initializeAgentSetup(render, reconnectSession);
                }
            } else {
                clearAgentSetup();
            }
            return true;
        } catch (error) {
            if (started !== sessionGeneration()) {
                // A logout already ended this session, and a newer one may be in place. Leave both alone.
                throw new SessionSupersededError();
            }
            // If a newer session was published while this renewal ran, the caller retries with that one.
            const newer = state.session !== '' && state.session !== expired;
            if (newer || error instanceof SessionSupersededError) {
                return newer;
            }
            endSession();
            if (state.app && (await showSignInScreen())) {
                fail(error);
            }
            return false;
        }
    }
    endSession();
    if (state.app) {
        if (typeof location !== 'undefined' && location.pathname === '/setup') {
            cancelActiveRender();
            activeShell = null;
            await renderBrowserSetup(state.app, render, {
                skipSessionCheck: true,
                notice: 'Your session expired. Sign in with Discord to continue.',
                noticeError: true,
                onReconnect: reconnectSession,
            });
        } else if (await showSignInScreen()) {
            message('Your session expired. Connect again to continue.', true);
        }
    }
    return false;
}

setUnauthorizedHandler(handleUnauthorized);

async function runConnect(started: number): Promise<void> {
    // A logout while this runs cancels it. Checked after every wait, before anything is published.
    const assertCurrent = () => {
        if (started !== sessionGeneration()) {
            throw new SessionSupersededError();
        }
    };
    assertCurrent();
    const clientId = state.connectionClientId;
    message('Connecting to Discord…');
    const modulePath = '../../vendor/discord-sdk.js';
    const sdk = await acquireReadySdk(clientId, async id => {
        const { DiscordSDK } = await import(modulePath);
        return new DiscordSDK(id) as SDK;
    });
    assertCurrent();
    if (!sdk.guildId) {
        throw new Error('Launch this Activity in a Discord server, not a direct message');
    }
    state.guild = sdk.guildId;
    await openSession();
    const metadata = await api<Metadata>('meta', 'GET', undefined, false, {
        cancelOnRender: false,
    });
    assertCurrent();
    state.meta = metadata;
    if (can('dashboard.view') || admin() || can('channels.configure')) {
        const settings = await api<SettingsVersion>('settings', 'GET', undefined, false, {
            cancelOnRender: false,
        });
        assertCurrent();
        updateSettings(settings);
    }
    const first = links().find(([, allowed]) => allowed);
    state.page = first?.[0] ?? 'Overview';
    initializeAgentSetup(render, reconnectSession);
    await render();
}

const connectOnce = serializeConnection(async (started: number) => {
    try {
        await runConnect(started);
    } catch (error) {
        // Whatever a cancelled connect failed with is not news for the screen that replaced it.
        throw started === sessionGeneration() ? error : new SessionSupersededError();
    }
}, sessionGeneration);

// A sign-in that a logout cancelled may still be waiting for an answer, but it is no longer underway.
function signInUnderway(): RunningSignIn | null {
    return runningSignIn?.generation === sessionGeneration() ? runningSignIn : null;
}

async function connect(clientId: string): Promise<void> {
    state.connectionClientId = clientId;
    const status = state.status;
    const signIn = signInUnderway() ?? { generation: sessionGeneration(), owesScreen: false };
    runningSignIn = signIn;
    signInsBegun++;
    try {
        await connectOnce().finally(() => {
            if (runningSignIn === signIn) {
                runningSignIn = null;
            }
        });
    } catch (error) {
        if (signIn.owesScreen && signIn.generation === sessionGeneration() && !state.session) {
            signIn.owesScreen = false;
            await start(false);
        }
        if (error instanceof SessionSupersededError && !state.session && state.status === status) {
            message('Sign-in was interrupted. Connect again to continue.');
        }
        throw error;
    }
}

function isConnectedNode(node: Node): boolean {
    return !('isConnected' in node) || node.isConnected !== false;
}

function syncNav(shell: ShellRefs): void {
    const allowedPages = links()
        .filter(([, allowed]) => allowed)
        .map(([label]) => label);
    const orderChanged =
        allowedPages.length !== shell.navOrder.length ||
        allowedPages.some((label, index) => label !== shell.navOrder[index]);

    if (orderChanged) {
        const allowedSet = new Set<PageName>(allowedPages);
        for (const [label, btn] of shell.navButtons) {
            if (!allowedSet.has(label)) {
                btn.remove();
                shell.navButtons.delete(label);
            }
        }
        let cursor: ChildNode | null = shell.nav.firstChild;
        for (const label of allowedPages) {
            let btn = shell.navButtons.get(label);
            if (!btn) {
                btn = h(
                    'button',
                    {
                        type: 'button',
                        class: label === state.page ? 'button nav-active' : 'button nav-item',
                    },
                    label,
                );
                btn.addEventListener('click', () => {
                    state.page = label;
                    void render().catch(fail);
                });
                shell.navButtons.set(label, btn);
            }
            if (btn !== cursor) {
                shell.nav.insertBefore(btn, cursor);
            } else {
                cursor = cursor.nextSibling;
            }
        }
        shell.navOrder = allowedPages;
    }

    for (const [label, btn] of shell.navButtons) {
        const isCurrent = label === state.page;
        btn.className = isCurrent ? 'button nav-active' : 'button nav-item';
        if (isCurrent) {
            btn.setAttribute('aria-current', 'page');
        } else {
            btn.removeAttribute('aria-current');
        }
    }
}

function syncShellChrome(shell: ShellRefs): void {
    const onSetup = typeof location !== 'undefined' && location.pathname === '/setup';
    shell.envEyebrow.textContent = onSetup ? 'BROWSER DASHBOARD' : 'DISCORD ACTIVITY';
    shell.serverName.textContent = state.meta.name;
    shell.previewBadge.textContent = state.preview ? 'OFFLINE PREVIEW' : 'EXPERIMENTAL';
    shell.pauseButton.hidden = !can('enforcement.pause');
    syncEnforcementBadge();
    syncNav(shell);
}

function ensureShell(app: HTMLDivElement): ShellRefs {
    if (activeShell && activeShell.app === app && isConnectedNode(activeShell.root)) {
        return activeShell;
    }
    const nav = h('nav', { 'aria-label': 'Administration', class: 'nav' });
    const previewBadge = badge(state.preview ? 'OFFLINE PREVIEW' : 'EXPERIMENTAL', 'amber');
    const aside = h(
        'aside',
        { class: 'sidebar' },
        h(
            'div',
            { class: 'brand' },
            h('span', { class: 'brand-mark' }, 'J'),
            h('div', {}, h('strong', {}, 'TYPECHECK'), h('small', {}, 'Powered by Jev')),
        ),
        h('p', { class: 'nav-label' }, 'ADMINISTRATION'),
        nav,
        h(
            'div',
            { class: 'sidebar-footer' },
            previewBadge,
            h('p', {}, 'Text + image moderation'),
            h('small', {}, 'v0.1.0 · Server-scoped access'),
            h(
                'p',
                { class: 'legal-links' },
                legalLink('/terms', 'Terms of Service'),
                legalLink('/privacy', 'Privacy Policy'),
            ),
        ),
    );

    const envEyebrow = h(
        'p',
        { class: 'eyebrow' },
        typeof location !== 'undefined' && location.pathname === '/setup'
            ? 'BROWSER DASHBOARD'
            : 'DISCORD ACTIVITY',
    );
    const serverName = h('strong', {}, state.meta.name);
    const enforcement = Boolean(state.settings?.value.enforcement);
    const enforcementBadge = badge(
        enforcement ? 'ENFORCEMENT ON' : 'MONITOR ONLY',
        enforcement ? 'green' : 'amber',
    );
    const pauseButton = button(
        'Pause enforcement',
        async () => {
            await api('pause', 'POST', {});
            await render();
            message(
                'Automatic enforcement paused. Requests already in flight may still finish.',
            );
        },
        'danger',
    );
    pauseButton.hidden = !can('enforcement.pause');

    const header = h(
        'header',
        { class: 'topbar' },
        h('div', {}, envEyebrow, serverName),
        h(
            'div',
            { class: 'actions' },
            enforcementBadge,
            button('Refresh', () => render(), 'quiet'),
            button(
                'Log out / reconnect',
                async () => {
                    cancelActiveRender();
                    // The session ends here at once. The server is told separately, with the ended token, so a slow
                    // or failed request can neither hold up the sign-in screen nor reach a newer session.
                    revokeSession(endSession());
                    await start(false);
                },
                'quiet',
            ),
            pauseButton,
        ),
    );

    const main = h('main', { class: 'content', id: 'main-content', tabindex: '-1' });
    const workspace = h('div', { class: 'workspace' }, header, main);
    const root = h('div', { class: 'shell' }, aside, workspace);
    const skipLink = h(
        'a',
        { class: 'skip-link', href: '#main-content' },
        'Skip to main content',
    );
    app.replaceChildren(skipLink, root);

    activeShell = {
        app,
        skipLink,
        root,
        workspace,
        nav,
        navButtons: new Map(),
        navOrder: [],
        envEyebrow,
        serverName,
        enforcementBadge,
        pauseButton,
        previewBadge,
        main,
    };
    return activeShell;
}

export async function render(): Promise<void> {
    const app = state.app;
    if (!app) {
        return;
    }

    const seq = ++renderSeq;
    if (activeRenderController) {
        activeRenderController.abort();
    }
    const controller = new AbortController();
    activeRenderController = controller;
    setRenderAbortSignal(controller.signal);

    const shell = ensureShell(app);
    syncShellChrome(shell);

    const statusEl = h('div', { class: 'notice', role: 'status' });
    statusEl.hidden = true;
    state.status = statusEl;

    const headingTitle = h('h1', {}, state.page);
    const content = h(
        'main',
        { class: 'content', id: 'main-content', tabindex: '-1' },
        h(
            'div',
            { class: 'page-heading' },
            h('div', {}, h('p', { class: 'eyebrow' }, 'CONTROL PANEL'), headingTitle),
            badge('GUILD ' + state.guild),
        ),
        statusEl,
    );
    if (state.preview) {
        content.append(
            frame(
                'div',
                'preview-banner',
                'OFFLINE, READ-ONLY PREVIEW',
                h('p', {}, 'sample data only. No Discord or Jev requests are performed.'),
            ),
        );
    }
    const loading = h('div', { class: 'loading' }, 'Loading…');
    content.append(loading);

    shell.main.replaceWith(content);
    shell.main = content;

    try {
        const authority = await api<Authority>('me');
        if (seq !== renderSeq || controller.signal.aborted) {
            return;
        }
        state.authority = authority;
        const allowedPages = links()
            .filter(([, allowed]) => allowed)
            .map(([label]) => label);
        if (allowedPages.length > 0 && !allowedPages.includes(state.page)) {
            state.page = allowedPages[0]!;
            headingTitle.textContent = state.page;
        }
        syncShellChrome(shell);

        if (state.page === 'Agent setup') {
            setupPage(content);
        } else if (state.page === 'Moderation packs') {
            await packsPage(content, render);
        } else if (state.page === 'Overview') {
            await overviewPage(content);
        } else if (state.page === 'Historical scans') {
            await historicalPage(content, render);
        } else if (state.page === 'Cost & Usage') {
            await costsPage(content, render);
        } else if (state.page === 'Image library') {
            await libraryPage(content, render);
        } else if (state.page === 'Rules & tests') {
            await rulesPage(content, render);
        } else if (state.page === 'Activity log') {
            await logsPage(content);
        } else if (state.page === 'Permissions') {
            await permissionsPage(content, render);
        } else if (state.page === 'Settings') {
            await settingsPage(content, render);
        }
        if (seq !== renderSeq || controller.signal.aborted) {
            return;
        }
        syncShellChrome(shell);
    } catch (e) {
        if (seq !== renderSeq || controller.signal.aborted || isAbortError(e)) {
            return;
        }
        fail(e);
    } finally {
        loading.remove();
    }
}

export async function start(autoConnect = true): Promise<void> {
    const app = state.app;
    if (!app) {
        return;
    }
    cancelActiveRender();
    activeShell = null;
    clearAgentSetup();
    const attempt = beginSessionAttempt();
    const sequence = ++startSequence;
    const signInsBefore = signInsBegun;
    // Whoever overtook this start, a logout, a newer start or a newer session, shows its own screen.
    const overtaken = () =>
        sequence !== startSequence ||
        attempt.generation !== sessionGeneration() ||
        (state.session !== '' && !isCurrentAttempt(attempt));
    const config = await api('/api/config', 'GET', undefined, true).catch((error: unknown) => {
        throw overtaken() ? new SessionSupersededError() : error;
    });
    if (overtaken()) {
        return;
    }
    if (signInsBefore !== signInsBegun) {
        // The user began a sign-in while this waited. Leave the screen to it while it runs. If it already failed, show
        // the sign-in screen, but do not connect or restore a session on top of what the user did.
        const running = signInUnderway();
        if (running) {
            running.owesScreen = true;
            return;
        }
        autoConnect = false;
    }
    state.browserDashboardUrl = config.dashboardUrl ?? '/setup';
    if (typeof location !== 'undefined' && location.pathname === '/setup') {
        await renderBrowserSetup(app, render, {
            skipSessionCheck: !autoConnect,
            onReconnect: reconnectSession,
        });
        return;
    }
    state.preview = config.preview === true;
    app.replaceChildren();
    const statusEl = h('div', { class: 'notice', role: 'status' });
    statusEl.hidden = true;
    state.status = statusEl;

    const inDiscord =
        typeof location !== 'undefined' && new URLSearchParams(location.search).has('frame_id');
    const showInstall = !state.preview && !inDiscord;
    app.append(
        h(
            'main',
            { class: 'login' },
            h(
                'div',
                { class: 'login-brand' },
                h('span', { class: 'brand-mark' }, 'J'),
                h('p', { class: 'eyebrow' }, 'JEV / TYPECHECK'),
            ),
            badge(state.preview ? 'OFFLINE PREVIEW' : 'EXPERIMENTAL MODERATION', 'amber'),
            h('h1', {}, 'Text + image moderation.\nUnder your control.'),
            h(
                'p',
                { class: 'login-copy' },
                'Manage text policies, reference images, permissions, and credentials inside Discord. The backend bot handles continuous monitoring.',
            ),
            h(
                'div',
                { class: 'actions login-actions' },
                showInstall
                    ? h(
                          'a',
                          {
                              class: 'button primary',
                              href: installUrl(config.clientId),
                              target: '_blank',
                              rel: 'noopener noreferrer',
                              'aria-describedby': 'install-help',
                          },
                          'Add to your server',
                      )
                    : null,
                button(
                    state.preview ? 'Open read-only preview' : 'Connect in Discord',
                    () => connect(config.clientId),
                    showInstall ? 'quiet' : 'primary',
                ),
            ),
            showInstall
                ? h(
                      'p',
                      { class: 'install-help', id: 'install-help' },
                      'Opens Discord in a new tab. You need Manage Server permission to install. Then open the TypeCheck Activity in your server; you can connect immediately using the same Manage Server permission to choose channels, add a Jev API key, and configure rules. No separate TypeCheck role is needed. Automatic moderation stays off until approved and enabled.',
                  )
                : null,
            statusEl,
            h(
                'p',
                { class: 'muted' },
                'Launch from a server Activity. Server owners and members with Administrator or Manage Server have access automatically. Other members need a TypeCheck role grant.',
            ),
            showInstall
                ? h('a', { class: 'button quiet', href: '/setup' }, 'Browser-assisted setup')
                : null,
            h(
                'p',
                { class: 'legal-links' },
                legalLink('/terms', 'Terms of Service'),
                legalLink('/privacy', 'Privacy Policy'),
            ),
        ),
    );
    if (autoConnect && inDiscord) {
        await connect(config.clientId);
    }
}

let pagehideRegistered = false;

export function boot(): boolean {
    if (typeof document === 'undefined') {
        return false;
    }
    const root = document.querySelector<HTMLDivElement>('#app');
    if (!root) {
        return false;
    }
    state.app = root;
    setRetryHandler(() => start());
    setUnauthorizedHandler(handleUnauthorized);
    if (!pagehideRegistered && typeof window !== 'undefined') {
        window.addEventListener('pagehide', () => {
            cancelActiveRender();
            clearAgentSetup();
            authenticateSession.clear();
        });
        pagehideRegistered = true;
    }
    void start().catch(fail);
    return true;
}

if (typeof document !== 'undefined' && document.querySelector('#app')) {
    boot();
}
