import { api, fail, HttpError } from '../api.js';
import { button, field, h, input } from '../dom.js';
import { setupPanel } from '../onboarding.js';
import {
    admin,
    clearAgentSetup,
    dashboardFor,
    state,
    type Metadata,
    type SettingsVersion,
} from '../state.js';

export function initializeAgentSetup(render: () => Promise<void>): void {
    clearAgentSetup();
    if (!admin() || state.preview) {
        return;
    }
    const expectedGuild = state.guild;
    const expectedSession = state.session;
    const sdk = state.sdk;
    state.agentSetup = setupPanel(
        async (...args) => {
            if (state.guild !== expectedGuild || state.session !== expectedSession) {
                throw new HttpError('session_changed', 401);
            }
            const result = await api(...args);
            if (args[0] === 'onboarding/apply' && result.receipt) {
                state.settings = {
                    value: result.after,
                    revision: result.receipt.settingsRevision,
                };
            }
            if (args[0] === 'pause') {
                state.settings = await api<SettingsVersion>('settings');
                void render().catch(fail);
            }
            return result;
        },
        () => {
            state.page = 'Agent setup';
            void render().catch(fail);
        },
        dashboardFor(expectedGuild),
        sdk ? url => sdk.commands.openExternalLink({ url }) : undefined,
    );
}

export function setupPage(parent: HTMLElement): void {
    const setup = h('section', { class: 'form-stack' });
    parent.append(setup);
    state.agentSetup?.mount(setup);
}

export async function renderBrowserSetup(
    app: HTMLDivElement,
    render: () => Promise<void>,
): Promise<void> {
    app.replaceChildren();
    const server = input(new URLSearchParams(location.search).get('guild') ?? '');
    const login = async () => {
        const response = await api(
            '/api/auth/browser/start',
            'POST',
            { guildId: server.value.trim() },
            true,
        );
        location.assign(response.authorizeUrl);
    };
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
            field('Discord server ID', server),
            button('Sign in with Discord', login),
            h('a', { href: '/' }, 'Activity and installation help'),
        ),
    );
    try {
        const auth = await api('/api/auth/browser/session', 'POST', {}, true);
        state.guild = auth.guildId;
        state.session = auth.sessionToken;
        state.authority = auth.authority;
        state.meta = await api<Metadata>('meta');
        state.settings = await api<SettingsVersion>('settings');
        state.page = 'Agent setup';
        initializeAgentSetup(render);
        await render();
    } catch (e) {
        if (!(e instanceof HttpError && e.status === 401)) {
            fail(e);
        }
    }
}
