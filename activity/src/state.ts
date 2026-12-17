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

export function resetAppState(target: AppState = state): void {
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
