import { randomUUID } from 'node:crypto';
import {
    ADMIN_ONLY,
    CAPABILITIES,
    assert,
    canManageServer,
    baseRecord,
    ids,
    number,
    onlyKeys,
    parseSettings,
    requireCapability,
    snowflake,
    text,
    type RoleGrant,
    type Settings,
} from '../../shared/domain.js';
import { dataUseChoices, sameDataUse } from '../../shared/data-use.js';
import { getJevModel, jevModelCatalog, jevModelSupportsPrimitive } from '../../shared/jev-models.js';
import { saveDataUse } from '../data-use.js';
import {
    AUTH_BODY,
    DEFAULT_BODY,
    jsonBody,
    requireManager,
    type GuildContext,
    type Reply,
} from './context.js';

export async function handleSettingsRoutes(ctx: GuildContext): Promise<Reply | null> {
    const { req, method, segments, route, guild, authority, runtime } = ctx;
    const { services, config, isBotOnline } = runtime;
    const { store, discord } = services;

    if (route === 'me' && method === 'GET') {
        return { body: authority };
    }

    if (route === 'meta' && method === 'GET') {
        assert(authority.capabilities.length > 0, 'forbidden', 403);
        return { body: await discord.metadata(guild) };
    }

    if (route === 'jev-models' && method === 'GET') {
        assert(authority.capabilities.length > 0 || canManageServer(authority), 'forbidden', 403);
        return { body: jevModelCatalog() };
    }

    if (route === 'dashboard' && method === 'GET') {
        requireCapability(authority, 'dashboard.view');
        const [settings, summary, usage, credential, botOnline] = await Promise.all([
            store.getSettings(guild),
            store.dashboardSummary(guild),
            store.usage(guild),
            services.credentialStatus(guild),
            isBotOnline(),
        ]);
        return {
            body: {
                settings,
                botOnline,
                credential,
                usage,
                counts: summary.counts,
                recent: summary.recent,
            },
        };
    }

    if (route === 'match-thresholds' && method === 'GET') {
        const canReadThresholds = (['rules.create', 'rules.edit', 'rules.view'] as const)
            .some(c => authority.capabilities.includes(c));
        assert(canReadThresholds, 'forbidden', 403);
        return { body: (await store.getSettings(guild)).value.thresholds };
    }

    if (route === 'settings' && method === 'GET') {
        assert(
            authority.capabilities.includes('dashboard.view')
            || authority.capabilities.includes('channels.configure')
            || canManageServer(authority),
            'forbidden',
            403,
        );
        return { body: await store.getSettings(guild) };
    }

    if (route === 'settings' && method === 'PUT') {
        requireManager(authority);
        const b = await jsonBody(req, DEFAULT_BODY);
        // Only a data-use save declares the notice it displayed. It is a separate write with stricter authority.
        if (Object.hasOwn(b, 'noticeVersion')) {
            await saveDataUse(services, guild, authority.userId, b);
            return { body: await store.getSettings(guild) };
        }
        onlyKeys(b, ['value', 'revision', 'acknowledgement']);
        const revision = number(b.revision, 1, 1e9, true);
        const metadata = await discord.metadata(guild);
        const channelIds = new Set(metadata.channels.map(c => c.id));
        const roleIds = new Set(metadata.roles.map(r => r.id));
        await store.withGuild(guild, async (tx) => {
            const old = await tx.getSettings(guild);
            assert(old.revision === revision, 'revision_conflict', 409);
            const value = parseSettings(b.value, old.value);
            // Clients may echo the saved choices back; a general save can never change them.
            assert(sameDataUse(value, old.value), 'data_use_notice_conflict', 409);
            assert(value.textStartersInstalled === old.value.textStartersInstalled, 'starter_marker_read_only');
            assert(
                JSON.stringify(value.onboardingStarters ?? []) === JSON.stringify(old.value.onboardingStarters ?? []),
                'starter_marker_read_only',
            );
            if (value.boxLocalizationEnabled === true) {
                assert(jevModelSupportsPrimitive(value.model, 'box'), 'box_localization_unsupported_by_model');
            }
            if (value.longContextEnabled === true) {
                const spec = getJevModel(value.model);
                assert(
                    spec !== null
                    && spec.supportsLongContext === true
                    && spec.longContextTokens !== null
                    && spec.longContextTokens > spec.perRequestContext,
                    'jev_long_context_unsupported',
                );
            }
            if (value.enforcement && !old.value.enforcement) {
                assert(!config.production || config.enforcementApproved === true, 'deployment_acceptance_required', 403);
                assert(b.acknowledgement === 'ENABLE_AUTOMATIC_ENFORCEMENT', 'enforcement_acknowledgement_required');
                assert(value.channels.length > 0, 'choose_monitored_channels');
            }
            const referencedChannels = [
                ...value.channels,
                ...value.excludedChannels,
                ...(value.logChannel ? [value.logChannel] : []),
            ];
            assert(referencedChannels.every(id => channelIds.has(id)), 'channel_not_in_guild');
            assert(value.exemptRoles.every(id => roleIds.has(id)), 'role_not_in_guild');
            await tx.putSettings(guild, value, revision);
            const previous: Settings = {
                ...old.value,
                ...dataUseChoices(old.value),
                scoreRulesEnabled: old.value.scoreRulesEnabled ?? false,
                choiceRulesEnabled: old.value.choiceRulesEnabled ?? false,
                boxLocalizationEnabled: old.value.boxLocalizationEnabled ?? false,
                confidenceGate: old.value.confidenceGate ?? null,
                embedModerationEnabled: old.value.embedModerationEnabled ?? false,
                multimodalStateEnabled: old.value.multimodalStateEnabled ?? false,
                longContextEnabled: old.value.longContextEnabled ?? false,
                replyContextEnabled: old.value.replyContextEnabled ?? false,
                exemplarsEnabled: old.value.exemplarsEnabled ?? false,
            };
            const changed = Object.keys(value).filter(
                k => JSON.stringify(value[k as keyof typeof value]) !== JSON.stringify(previous[k as keyof typeof previous]),
            );
            await services.audit(guild, authority.userId, 'settings.updated', 'settings', { changed }, tx);
        });
        return { body: await store.getSettings(guild) };
    }

    if (route === 'channels' && method === 'PUT') {
        requireCapability(authority, 'channels.configure');
        const b = await jsonBody(req, DEFAULT_BODY);
        onlyKeys(b, ['channels', 'excludedChannels', 'revision']);
        const channels = ids(b.channels);
        const excluded = ids(b.excludedChannels);
        const revision = number(b.revision, 1, 1e9, true);
        const meta = await discord.metadata(guild);
        assert(
            [...channels, ...excluded].every(id => meta.channels.some(c => c.id === id)),
            'channel_not_in_guild',
        );
        await store.withGuild(guild, async (tx) => {
            const s = await tx.getSettings(guild);
            assert(s.revision === revision, 'revision_conflict', 409);
            await tx.putSettings(guild, { ...s.value, channels, excludedChannels: excluded }, revision);
            await services.audit(guild, authority.userId, 'channels.updated', 'settings', {}, tx);
        });
        return { body: await store.getSettings(guild) };
    }

    if (route === 'pause' && method === 'POST') {
        requireCapability(authority, 'enforcement.pause');
        await store.withGuild(guild, async (tx) => {
            const s = await tx.getSettings(guild);
            await tx.putSettings(guild, { ...s.value, enforcement: false }, s.revision);
            await services.audit(guild, authority.userId, 'enforcement.paused', 'settings', {}, tx);
        });
        return { body: { paused: true } };
    }

    if (route === 'credentials' && method === 'GET') {
        requireManager(authority);
        return { body: await services.credentialStatus(guild) };
    }

    if (route === 'credentials' && method === 'PUT') {
        requireManager(authority);
        const b = await jsonBody(req, AUTH_BODY);
        onlyKeys(b, ['apiKey']);
        return { body: await services.setCredential(guild, authority.userId, text(b.apiKey, 4096)) };
    }

    if (route === 'credentials' && method === 'DELETE') {
        requireManager(authority);
        const b = await jsonBody(req, AUTH_BODY);
        onlyKeys(b, ['revision']);
        const revision = number(b.revision, 1, 1e9, true);
        await store.withGuild(guild, async (tx) => {
            const c = await services.credential(guild, tx);
            assert(c, 'credential_not_found', 404);
            await tx.remove('credentials', guild, c.id, revision);
            await services.audit(guild, authority.userId, 'credential.removed', c.id, {}, tx);
        });
        return { body: { configured: false } };
    }

    if (route === 'credentials/test' && method === 'POST') {
        requireManager(authority);
        return { body: await services.testCredential(guild) };
    }

    if (route === 'grants' && method === 'GET') {
        assert(canManageServer(authority) || authority.capabilities.includes('moderators.delegate'), 'forbidden', 403);
        return { body: await store.all<RoleGrant>('grants', guild) };
    }

    if (segments[3] === 'grants' && snowflake(segments[4]) && segments.length === 5 && (method === 'PUT' || method === 'DELETE')) {
        const admin = canManageServer(authority);
        if (!admin)
            requireCapability(authority, 'moderators.delegate');
        const roleId = segments[4];
        const b = await jsonBody(req, AUTH_BODY);
        onlyKeys(b, method === 'PUT' ? ['capabilities', 'revision'] : ['revision']);
        const caps = method === 'DELETE' ? [] : b.capabilities;
        assert(
            Array.isArray(caps) && caps.length <= CAPABILITIES.length && caps.every(c => CAPABILITIES.includes(c)),
            'invalid_capabilities',
        );
        assert(!caps.some(c => ADMIN_ONLY.includes(c)), 'administrator_only_capability');
        const revision = number(b.revision, 0, 1e9, true);
        if (method === 'PUT') {
            const meta = await discord.metadata(guild);
            assert(meta.roles.some(r => r.id === roleId), 'role_not_found', 404);
        }
        return store.withGuild(guild, async (tx) => {
            const grants = await tx.all<RoleGrant>('grants', guild);
            const old = grants.find(g => g.roleId === roleId);
            assert((old?.revision ?? 0) === revision, 'revision_conflict', 409);
            if (!admin) {
                assert(
                    !authority.roles.includes(roleId) && roleId !== guild,
                    'cannot_edit_own_or_everyone_grant',
                    403,
                );
                assert(
                    caps.every(c => authority.capabilities.includes(c) && c !== 'moderators.delegate')
                    && (old?.capabilities ?? []).every(c => authority.capabilities.includes(c) && c !== 'moderators.delegate'),
                    'delegation_escalation_denied',
                    403,
                );
            }
            if (method === 'DELETE') {
                assert(old, 'grant_not_found', 404);
                await tx.remove('grants', guild, old.id, revision);
                await services.audit(guild, authority.userId, 'grant.removed', roleId, {}, tx);
                return { body: { ok: true } };
            }
            const record: RoleGrant = {
                ...(old ?? baseRecord(guild, randomUUID())),
                roleId,
                capabilities: [...new Set(caps)],
                revision: revision + 1,
                updatedAt: new Date().toISOString(),
            };
            await tx.put('grants', record, revision);
            await services.audit(guild, authority.userId, 'grant.updated', roleId, { capabilities: record.capabilities }, tx);
            return { body: record };
        });
    }

    return null;
}
