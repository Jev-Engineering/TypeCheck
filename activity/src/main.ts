import type { Authority } from '../../shared/domain.js';
import { api, fail, message, setRetryHandler } from './api.js';
import { activityAuth, installUrl, serializeConnection } from './connection.js';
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
import { initializeAgentSetup, renderBrowserSetup, setupPage } from './pages/setup.js';
import {
    admin,
    can,
    clearAgentSetup,
    links,
    state,
    type Metadata,
    type SDK,
    type SettingsVersion,
} from './state.js';

interface AuthSession {
    accessToken?: string;
    sessionToken: string;
    authority: Authority;
}

const authenticateSession = activityAuth<AuthSession>({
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
});

const connectOnce = serializeConnection(async () => {
    const clientId = state.connectionClientId;
    message('Connecting to Discord…');
    const modulePath = '../../vendor/discord-sdk.js';
    const { DiscordSDK } = await import(modulePath);
    state.sdk ??= new DiscordSDK(clientId) as SDK;
    await Promise.race([
        state.sdk.ready(),
        new Promise((_, reject) =>
            setTimeout(() => reject(new Error('Open this application as a Discord Activity')), 12000),
        ),
    ]);
    if (!state.sdk.guildId) {
        throw new Error('Launch this Activity in a Discord server, not a direct message');
    }
    state.guild = state.sdk.guildId;
    const auth = await authenticateSession();
    state.session = auth.sessionToken;
    state.authority = auth.authority;
    state.meta = await api<Metadata>('meta');
    if (can('dashboard.view') || admin() || can('channels.configure')) {
        state.settings = await api<SettingsVersion>('settings');
    }
    const first = links().find(([, allowed]) => allowed);
    state.page = first?.[0] ?? 'Overview';
    initializeAgentSetup(render);
    await render();
});

async function connect(clientId: string): Promise<void> {
    state.connectionClientId = clientId;
    return connectOnce();
}

export async function render(): Promise<void> {
    const app = state.app;
    if (!app) {
        return;
    }
    app.replaceChildren();
    const nav = h('nav', { 'aria-label': 'Administration', class: 'nav' });
    for (const [label, allowed] of links()) {
        if (allowed) {
            nav.append(
                button(
                    label,
                    async () => {
                        state.page = label;
                        await render();
                    },
                    label === state.page ? 'nav-active' : 'nav-item',
                ),
            );
        }
    }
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
            badge(state.preview ? 'OFFLINE PREVIEW' : 'EXPERIMENTAL', 'amber'),
            h('p', {}, 'Text + image moderation'),
            h('small', {}, 'v0.1.0 · Server-scoped access'),
        ),
    );
    const statusEl = h('div', { class: 'notice', role: 'status' });
    statusEl.hidden = true;
    state.status = statusEl;

    const enforcement = state.settings?.value.enforcement;
    const header = h(
        'header',
        { class: 'topbar' },
        h(
            'div',
            {},
            h(
                'p',
                { class: 'eyebrow' },
                location.pathname === '/setup' ? 'BROWSER DASHBOARD' : 'DISCORD ACTIVITY',
            ),
            h('strong', {}, state.meta.name),
        ),
        h(
            'div',
            { class: 'actions' },
            badge(enforcement ? 'ENFORCEMENT ON' : 'MONITOR ONLY', enforcement ? 'green' : 'amber'),
            button('Refresh', () => render(), 'quiet'),
            button(
                'Log out / reconnect',
                async () => {
                    clearAgentSetup();
                    await api('/api/auth/logout', 'POST', {}, true).catch(() => {});
                    state.session = '';
                    state.authority = null;
                    state.settings = null;
                    await start(false);
                },
                'quiet',
            ),
            can('enforcement.pause')
                ? button(
                      'Pause enforcement',
                      async () => {
                          await api('pause', 'POST', {});
                          if (state.settings) {
                              state.settings.value.enforcement = false;
                          }
                          await render();
                          message(
                              'Automatic enforcement paused. Requests already in flight may still finish.',
                          );
                      },
                      'danger',
                  )
                : null,
        ),
    );
    const content = h(
        'main',
        { class: 'content' },
        h(
            'div',
            { class: 'page-heading' },
            h('div', {}, h('p', { class: 'eyebrow' }, 'CONTROL PANEL'), h('h1', {}, state.page)),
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
    app.append(h('div', { class: 'shell' }, aside, h('div', { class: 'workspace' }, header, content)));

    const loading = h('div', { class: 'loading' }, 'Loading…');
    content.append(loading);
    try {
        state.authority = await api<Authority>('me');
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
    } catch (e) {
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
    clearAgentSetup();
    const config = await api('/api/config', 'GET', undefined, true);
    state.browserDashboardUrl = config.dashboardUrl ?? '/setup';
    if (location.pathname === '/setup') {
        await renderBrowserSetup(app, render);
        return;
    }
    state.preview = config.preview === true;
    app.replaceChildren();
    const statusEl = h('div', { class: 'notice', role: 'status' });
    statusEl.hidden = true;
    state.status = statusEl;

    const inDiscord = new URLSearchParams(location.search).has('frame_id');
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
            showInstall
                ? h(
                      'p',
                      { class: 'legal-links' },
                      h('a', { href: '/terms' }, 'Terms of Service'),
                      h('a', { href: '/privacy' }, 'Privacy Policy'),
                  )
                : null,
        ),
    );
    if (autoConnect && new URLSearchParams(location.search).has('frame_id')) {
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
    if (!pagehideRegistered && typeof window !== 'undefined') {
        window.addEventListener('pagehide', () => clearAgentSetup());
        pagehideRegistered = true;
    }
    void start().catch(fail);
    return true;
}

if (typeof document !== 'undefined' && document.querySelector('#app')) {
    boot();
}
