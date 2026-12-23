import { canManageServer, type Authority, type Capability, type Rule, type Settings } from '../../shared/domain.js';
import type { ChannelMetadata } from '../../shared/channels.js';

export interface SDK {
    guildId: string | null;
    ready(): Promise<void>;
    commands: {
        authorize(v: {
            client_id: string;
            response_type: 'code';
            state: string;
            prompt: 'none';
            scope: string[];
        }): Promise<{
            code: string;
        }>;
        authenticate(v: {
            access_token: string;
        }): Promise<unknown>;
        openExternalLink(v: {
            url: string;
        }): Promise<unknown>;
    };
}

export interface Metadata {
    name: string;
    roles: {
        id: string;
        name: string;
        permissions: string;
        position?: number;
    }[];
    channels: ChannelMetadata[];
}

export interface SettingsVersion {
    value: Settings;
    revision: number;
}

export interface RuleView extends Rule {
    approvalCurrent?: boolean;
}

export interface SetupPanelHandle {
    mount(parent: HTMLElement): void;
    stop(): void;
    isActive?(): boolean;
}

export type PageName =
    | 'Agent setup'
    | 'Moderation packs'
    | 'Overview'
    | 'Historical scans'
    | 'Cost & Usage'
    | 'Image library'
    | 'Rules & tests'
    | 'Activity log'
    | 'Permissions'
    | 'Settings';

export interface AppState {
    app: HTMLDivElement | null;
    session: string;
    guild: string;
    authority: Authority | null;
    sdk: SDK | null;
    meta: Metadata;
    settings: SettingsVersion | null;
    page: PageName;
    preview: boolean;
    status: HTMLDivElement | null;
    browserDashboardUrl: string;
    connectionClientId: string;
    agentSetup: SetupPanelHandle | undefined;
}

export function createAppState(): AppState {
    return {
        app: null,
        session: '',
        guild: '',
        authority: null,
        sdk: null,
        meta: { name: '', roles: [], channels: [] },
        settings: null,
        page: 'Overview',
        preview: false,
        status: null,
        browserDashboardUrl: '/setup',
        connectionClientId: '',
        agentSetup: undefined,
    };
}

export const state: AppState = createAppState();

const settingsListeners = new Set<() => void>();

export function onSettingsChange(listener: () => void): () => void {
    settingsListeners.add(listener);
    return () => {
        settingsListeners.delete(listener);
    };
}

export function notifySettingsChange(): void {
    for (const listener of settingsListeners) {
        listener();
    }
}

export function updateSettings(next: SettingsVersion | null, target: AppState = state): void {
    target.settings = next;
    if (target === state) {
        notifySettingsChange();
    }
}

// Session generation: it moves on at every logout, session loss and state reset. Work that started in an earlier
// generation may finish, but it must not publish a session, authority, metadata or settings any more.
let generation = 0;

export function sessionGeneration(): number {
    return generation;
}

// Ends the current session in memory at once and returns its token, so that the caller can also end it on the server.
export function endSessionState(): string {
    const ended = state.session;
    generation++;
    clearAgentSetup();
    state.session = '';
    state.authority = null;
    updateSettings(null);
    return ended;
}

export interface SessionAttempt {
    readonly generation: number;
    readonly session: string;
}

export interface IssuedSession {
    sessionToken: string;
    authority: Authority;
    // Only a restore learns its server from the answer. It is published with the session or not at all.
    guildId?: string;
}

export function beginSessionAttempt(): SessionAttempt {
    return { generation, session: state.session };
}

// False once a logout has happened, or once a session that is neither the one present at the start nor the one issued
// to this attempt has been published.
export function isCurrentAttempt(attempt: SessionAttempt, issued = ''): boolean {
    return (
        attempt.generation === generation &&
        (state.session === attempt.session || (issued !== '' && state.session === issued))
    );
}

// The one place where a sign-in, a renewal or a restore becomes the current session.
export function publishSession(attempt: SessionAttempt, issued: IssuedSession): boolean {
    if (!isCurrentAttempt(attempt, issued.sessionToken)) {
        return false;
    }
    if (issued.guildId !== undefined) {
        state.guild = issued.guildId;
    }
    state.session = issued.sessionToken;
    state.authority = issued.authority;
    return true;
}

export function resetAppState(target: AppState = state): void {
    if (target === state) {
        generation++;
    }
    Object.assign(target, createAppState());
    if (target === state) {
        notifySettingsChange();
    }
}

export function can(cap: Capability, target: AppState = state): boolean {
    return target.authority?.capabilities.includes(cap) ?? false;
}

export function admin(target: AppState = state): boolean {
    return canManageServer(target.authority);
}

export function dashboardFor(
    guildId: string,
    baseUrl = state.browserDashboardUrl,
    currentHref = typeof location !== 'undefined' ? location.href : 'http://localhost/',
): string {
    const url = new URL(baseUrl, currentHref);
    if (guildId) {
        url.searchParams.set('guild', guildId);
    }
    return url.href;
}

export function legalUrl(
    path: '/terms' | '/privacy',
    baseUrl = state.browserDashboardUrl,
    currentHref = typeof location !== 'undefined' ? location.href : 'http://localhost/',
): string {
    const base = new URL(baseUrl || '/setup', currentHref);
    return new URL(path, base.origin).href;
}

export function clearAgentSetup(target: AppState = state): void {
    target.agentSetup?.stop();
    target.agentSetup = undefined;
}

export function links(target: AppState = state): readonly (readonly [PageName, boolean])[] {
    return [
        ['Agent setup', admin(target) && !target.preview],
        ['Moderation packs', admin(target) && !target.preview],
        ['Overview', can('dashboard.view', target)],
        ['Historical scans', admin(target)],
        ['Cost & Usage', can('dashboard.view', target)],
        ['Image library', can('images.view', target) || can('images.add', target)],
        ['Rules & tests', can('rules.view', target) || can('rules.create', target)],
        ['Activity log', can('logs.view', target)],
        ['Permissions', admin(target) || can('moderators.delegate', target)],
        ['Settings', admin(target) || can('channels.configure', target)],
    ] as const;
}
