import { canManageServer } from '../shared/domain.js';
import { createHash, randomUUID } from 'node:crypto';
import { assert, baseRecord, ids, object, onlyKeys, parseRule, parseSettings, snowflake, text, uuid, type Authority, type Rule, type Group, type ReferenceImage, type Settings } from '../shared/domain.js';
import { TEXT_STARTERS } from '../shared/text-starters.js';
import { ONBOARDING_PRESETS, ONBOARDING_NOTICE, ONBOARDING_CUSTOMIZATION_LIMITS, type SetupSelection } from '../shared/onboarding.js';
import { keepDataUse } from '../shared/data-use.js';
import type { Services } from './services.js';
import type { Store } from './store.js';
import { scamReferenceComponent } from './pack-starters.js';
import { packHash } from './packs.js';
import { canonicalJson } from '../shared/canonical.js';
type PackReceipt = import('../shared/domain.js').RecordBase & {pack: string; components: Record<string,string>};

// Canonical hashing also works with MySQL JSON key reordering.
export const canonical = canonicalJson;
const hash = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex');
const requireManager = async (s: Services, guild: string, actor: string, verifiedAuthority?: Authority) => {
    const a = verifiedAuthority && verifiedAuthority.guildId === guild && verifiedAuthority.userId === actor
        ? verifiedAuthority
        : await s.authority(guild, actor);
    assert(canManageServer(a), 'server_management_required', 403);
    return a;
};
const APPLIED_RECEIPT_TTL_MS = 24 * 60 * 60000;
interface SelectedInventory {
    channels: string[];
    roles: string[];
}
function inventoryTargets(
    chosen: Pick<SetupSelection, 'channels' | 'excludedChannels' | 'logChannel' | 'exemptRoles'>,
): SelectedInventory {
    return {
        channels: [
            ...new Set([
                ...chosen.channels,
                ...chosen.excludedChannels,
                ...(chosen.logChannel ? [chosen.logChannel] : []),
            ]),
        ].sort(),
        roles: [...new Set(chosen.exemptRoles)].sort(),
    };
}
function checkDiscordInventory(
    meta: { channels: readonly { id: string; type: number }[]; roles: readonly { id: string }[] },
    targets: SelectedInventory,
): { channelsOk: boolean; rolesOk: boolean } {
    const validChannels = new Set(meta.channels.filter(c => c.type === 0 || c.type === 5).map(c => c.id));
    const validRoles = new Set(meta.roles.map(r => r.id));
    return {
        channelsOk: targets.channels.every(id => validChannels.has(id)),
        rolesOk: targets.roles.every(id => validRoles.has(id)),
    };
}
interface StoredOnboardingPlan {
    plan: {
        id: string;
        guildId: string;
        actor: string;
        binding: string;
        expiresAt: number;
        revision: string;
        selected?: SelectedInventory;
        before: Awaited<ReturnType<Store['getSettings']>>;
        existingRules: Rule[];
        after: Settings;
        additions: Rule[];
        skipped: string[];
        warnings: string[];
    };
    actor: string;
    digest: string;
    status: 'proposed' | 'accepted' | 'applied';
    receipt: Record<string, unknown> | null;
    createdAt: string;
}
export function selection(value: unknown): SetupSelection {
    const v = object(value); onlyKeys(v, ['presets', 'channels', 'excludedChannels', 'exemptRoles', 'logChannel', 'customizations']);
    assert(Array.isArray(v.presets) && v.presets.length > 0 && v.presets.length <= 4, 'invalid_presets');
    const presets = [...new Set(v.presets.map(p => text(p, 40)))];
    assert(presets.every(p => ONBOARDING_PRESETS.some(s => s.id === p)), 'unknown_preset');
    assert(v.logChannel === null || snowflake(v.logChannel), 'invalid_log_channel');
    const customizations: SetupSelection['customizations'] = {};
    for (const [id, raw] of Object.entries(object(v.customizations ?? {}))) {
        assert(TEXT_STARTERS.some(s => s.id === id), 'unknown_component');
        const c = object(raw); onlyKeys(c, ['name', 'question', 'positive', 'negative', 'exceptions']);
        const limits: Record<string, number> = ONBOARDING_CUSTOMIZATION_LIMITS;
        customizations[id] = Object.fromEntries(Object.entries(c).map(([k, val]) => [k, text(val, limits[k] ?? 1000)]));
    }
    return { presets, channels: ids(v.channels), excludedChannels: ids(v.excludedChannels), exemptRoles: ids(v.exemptRoles), logChannel: v.logChannel, customizations };
}
export function installedComponents(settings: Settings, rules: Rule[], packs: PackReceipt[] = []): Set<string> {
    return new Set([...(settings.onboardingStarters ?? []), ...rules.filter(r => r.type === 'text').map(r => r.text?.preset ?? ''), ...(settings.textStartersInstalled ? TEXT_STARTERS.map(s => s.id) : []), ...(packs.some(p=>p.pack==='combined-scam-setup'&&Object.hasOwn(p.components,'reference-rule'))?['image_scams']:[])]);
}
async function snapshot(tx: Store, guild: string) {
    const settings = await tx.getSettings(guild);
    const rules = (await tx.all<Rule>('rules', guild)).sort((a,b) => a.id.localeCompare(b.id));
    const groups = (await tx.all<Group>('groups', guild)).sort((a,b) => a.id.localeCompare(b.id));
    const images = (await tx.all<ReferenceImage>('images', guild)).map(({id, revision, groupId, enabled, createdBy}) => ({id, revision, groupId, enabled, createdBy})).sort((a,b) => a.id.localeCompare(b.id));
    const grants = (await tx.all('grants', guild)).sort((a,b) => a.id.localeCompare(b.id));
    const packs = (await tx.all<PackReceipt>('packs', guild)).sort((a,b)=>a.id.localeCompare(b.id));
    const definitions = (await tx.all('definitions', guild)).sort((a,b)=>a.id.localeCompare(b.id));
    return { settings, rules, groups, images, packs, revision: hash({ settings, rules, groups, images, grants, packs, definitions }) };
}
export class Onboarding {
    constructor(readonly services: Services) {}
    async context(guild: string, actor: string, verifiedAuthority?: Authority) {
        const authority = await requireManager(this.services, guild, actor, verifiedAuthority);
        const credential = await this.services.credentialStatus(guild);
        const s = await this.services.store.getSettings(guild);
        const gateway = this.services.discord.online ? null : await this.services.store.durable.get('gateway:' + this.services.discord.botId);
        const botOnline = this.services.discord.online || (gateway?.data?.online === true && gateway.due > Date.now());
        return { guildId: guild, userId: actor, administrator: authority.administrator, owner: authority.owner, manageGuild: authority.manageGuild === true, botOnline, credential: { configured: credential.configured, status: credential.status }, enforcement: s.value.enforcement, blockers: [!botOnline && 'bot_offline', !credential.configured && 'credential_missing_use_settings', !s.value.channels.length && 'no_monitored_channels', !s.value.logChannel && 'no_log_destination'].filter(Boolean), remaining: ['Check bot channel permissions in Discord', 'Configure and test disabled rules', 'Calibrate and approve separately', 'Deployment acceptance remains separate'], notice: ONBOARDING_NOTICE };
    }
    async inventory(guild: string, actor: string, offset = 0, verifiedAuthority?: Authority) {
        await requireManager(this.services, guild, actor, verifiedAuthority);
        assert(Number.isSafeInteger(offset) && offset >= 0 && offset <= 10000, 'invalid_offset');
        const meta = await this.services.discord.metadata(guild), s = await snapshot(this.services.store, guild);
        const page = <T>(items: T[]) => ({ items: items.slice(offset, offset + 50), nextOffset: items.length > offset + 50 ? offset + 50 : null, total: items.length });
        return { untrustedData: true, name: meta.name, channels: page(meta.channels.map(({id,name,type,parent_id,position}) => ({id,name,type,parent_id,position}))), roles: page(meta.roles.map(({id,name}) => ({id,name}))), settings: s.settings, rules: page(s.rules), groups: page(s.groups), referenceCount: s.images.length };
    }
    async plan(guild: string, actor: string, binding: string, raw: unknown, verifiedAuthority?: Authority) {
        await requireManager(this.services, guild, actor, verifiedAuthority);
        const chosen = selection(raw), meta = await this.services.discord.metadata(guild);
        const selected = inventoryTargets(chosen);
        const checked = checkDiscordInventory(meta, selected);
        assert(checked.channelsOk, 'channel_not_available');
        assert(checked.rolesOk, 'role_not_available');
        assert(!chosen.channels.some(c => chosen.excludedChannels.includes(c)), 'channel_selected_and_excluded');
        return this.services.store.withGuild(guild, async tx => {
            const s = await snapshot(tx, guild), installed = installedComponents(s.settings.value, s.rules, s.packs);
            const components: string[] = [...new Set(chosen.presets.flatMap(id => [...ONBOARDING_PRESETS.find(p => p.id === id)!.components]))].sort();
            assert(Object.keys(chosen.customizations).every(k => components.includes(k)), 'customization_outside_selection');
            const additions: Rule[] = [], skipped: string[] = [];
            for (const id of components) {
                if (installed.has(id)) { skipped.push(id); continue; }
                const starter = TEXT_STARTERS.find(v => v.id === id), custom = chosen.customizations[id] ?? {};
                let groupId: string | null = null;
                if (!starter) {
                    const groups = new Set([...s.packs.filter(p=>['reviewed-scam-references','combined-scam-setup'].includes(p.pack)).map(p=>p.components['scam-references']).filter(Boolean), ...s.images.filter(i => i.createdBy === 'system-starter-references' && i.enabled && i.groupId).map(i => i.groupId)]);
                    assert(groups.size === 1, 'starter_reference_group_missing_use_image_library', 409);
                    groupId = [...groups][0]!;
                    assert(s.groups.some(g => g.id === groupId) && s.images.some(i=>i.groupId===groupId&&i.enabled), 'starter_reference_group_missing', 409);
                }
                const {name, ...definition} = custom;
                const component=scamReferenceComponent();
                const input = parseRule(starter ? { name: name ?? starter.name, type:'text', text: {...starter.definition, ...definition}, referenceId: null, groupId:null, mode:'exact', threshold:.9, action:'review', timeoutSeconds:600, deleteMessage:false, priority:0, enabled:false, automatic:false, secondVerification:true, reason:'Server-manager-reviewed onboarding policy' } : {...component.value, name:component.name,groupId});
                additions.push({ ...baseRecord(guild, randomUUID()), ...input, approval: null, ...(!starter ? {packOrigin:{pack:'combined-scam-setup',component:component.id,digest:packHash(component),baseline:packHash({...input,approval:null})}} : {}) });
            }
            assert(s.rules.length + additions.length <= 250, 'rule_limit');
            // Union preserves existing configuration; excluded channels remain authoritative.
            const union = (a: string[], b: string[]) => [...new Set([...a, ...b])].sort();
            const after: Settings = parseSettings({ ...s.settings.value, channels: union(s.settings.value.channels, chosen.channels), excludedChannels: union(s.settings.value.excludedChannels, chosen.excludedChannels), exemptRoles: union(s.settings.value.exemptRoles, chosen.exemptRoles), logChannel: chosen.logChannel ?? s.settings.value.logChannel, enforcement: false, onboardingStarters: union([...installed].filter(Boolean), components) });
            const existingInventory = checkDiscordInventory(meta, inventoryTargets(s.settings.value));
            const warnings = [
                ONBOARDING_NOTICE,
                'Existing exclusions win over selected channels. Existing rules and approvals are preserved; changed settings may make their approval fingerprints stale. Rules remain disabled. Manual Settings handles removals and activation.',
                ...(!existingInventory.channelsOk || !existingInventory.rolesOk
                    ? ['Existing settings reference unavailable Discord channels or roles; those pre-existing entries were preserved and can be reviewed in Settings.']
                    : []),
            ];
            const id = randomUUID(), plan = { id, guildId: guild, actor, binding: hash([binding, id]), expiresAt: Date.now() + 10 * 60000, revision: s.revision, selected, before: s.settings, existingRules: s.rules, after, additions, skipped, warnings };
            const digest = hash(plan);
            const stored: StoredOnboardingPlan = { plan, actor, digest, status: 'proposed', receipt: null, createdAt: new Date().toISOString() };
            await tx.durable.change('onboarding-plan:' + id, { id: 'onboarding-plan:' + id, guild, kind: 'onboarding_plan', due: plan.expiresAt, data: stored }, () => {});
            await this.services.audit(guild, actor, 'onboarding.plan', id, { planId: id, digest, status: 'proposed' }, tx);
            return this.view(stored);
        });
    }
    private view(s: StoredOnboardingPlan) { const { binding, revision, selected: _selected, ...plan } = s.plan; return { ...plan, digest: s.digest, status: s.status, receipt: s.receipt ?? null }; }
    async transition(guild: string, actor: string, binding: string, raw: unknown, action: 'inspect' | 'accept' | 'apply', verifiedAuthority?: Authority) {
        await requireManager(this.services, guild, actor, verifiedAuthority);
        const b = object(raw); onlyKeys(b, ['planId', 'digest']); assert(uuid(b.planId) && typeof b.digest === 'string' && /^[a-f0-9]{64}$/.test(b.digest), 'invalid_plan');
        const planId = (b.planId as string).toLowerCase();
        const meta = action === 'apply' ? await this.services.discord.metadata(guild) : null;
        return this.services.store.withGuild(guild, async tx => {
            const key = 'onboarding-plan:' + planId;
            const row = await tx.durable.get(key);
            assert(row?.kind === 'onboarding_plan' && row.guild === guild && row.data && typeof row.data === 'object', 'plan_not_found', 404);
            const stored = row.data as StoredOnboardingPlan;
            const p = stored.plan;
            assert(stored.actor === actor && p.id === planId && p.guildId === guild && p.binding === hash([binding, planId]) && stored.digest === b.digest && hash(p) === b.digest, 'plan_binding_mismatch', 403);
            if (stored.status === 'applied') return this.view(stored); // receipt recovery after response loss, even after expiry
            assert(p.expiresAt > Date.now(), 'plan_expired', 409);
            const live = await snapshot(tx, guild);
            assert(live.revision === p.revision, 'plan_stale', 409);
            if (action === 'inspect') return this.view(stored);
            if (action === 'accept') {
                const updated = await tx.durable.change(key, row, r => {
                    r.data.status = 'accepted';
                    return structuredClone(r.data as StoredOnboardingPlan);
                });
                await this.services.audit(guild, actor, 'onboarding.accept', planId, { planId, digest: b.digest, status: 'accepted' }, tx);
                return this.view(updated);
            }
            assert(stored.status === 'accepted', 'explicit_acceptance_required', 409);
            const targets: SelectedInventory = p.selected ?? {
                channels: [
                    ...new Set([
                        ...p.after.channels.filter(id => !p.before.value.channels.includes(id)),
                        ...p.after.excludedChannels.filter(id => !p.before.value.excludedChannels.includes(id)),
                        ...(p.after.logChannel && p.after.logChannel !== p.before.value.logChannel ? [p.after.logChannel] : []),
                    ]),
                ].sort(),
                roles: p.after.exemptRoles.filter(id => !p.before.value.exemptRoles.includes(id)).sort(),
            };
            const checked = checkDiscordInventory(meta!, targets);
            assert(checked.channelsOk && checked.rolesOk, 'discord_inventory_changed', 409);
            for (const rule of p.additions as Rule[]) await tx.put('rules', rule, 0);
            // Accepting a setup plan never decides data use: write back the server's own choices.
            await tx.putSettings(guild, keepDataUse(p.after, live.settings.value), p.before.revision);
            const receipt = { planId, digest: b.digest, actor, guildId: guild, at: new Date().toISOString(), ruleIds: (p.additions as Rule[]).map(v => v.id), settingsRevision: p.before.revision + 1, enforcement: false, recovery: 'Atomic commit; retry this exact plan for the same receipt. No provider or Discord writes occur.' };
            const updated = await tx.durable.change(key, row, r => {
                r.due = Date.now() + APPLIED_RECEIPT_TTL_MS;
                r.data.status = 'applied';
                r.data.receipt = receipt;
                return structuredClone(r.data as StoredOnboardingPlan);
            });
            await this.services.audit(guild, actor, 'onboarding.apply', planId, { planId, digest: b.digest, status: 'applied' }, tx);
            return this.view(updated);
        });
    }
}
