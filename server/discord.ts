import { Throttle, Deferred, retryAt, scopeHash, MAX_THROTTLE_DELAY_MS } from './throttle.js';
import { AppError, assert, snowflake, type Action, type ImageMessage, type MemberInfo, type Settings } from '../shared/domain.js';
import { embedDigest, replyDigest, sanitizeEmbeds, sanitizeRepliedTo, type RepliedToContext } from '../shared/multimodal.js';
import { assertNoGuildLock } from './database.js';
import { readBounded } from './images.js';
import type { ChannelMetadata } from '../shared/channels.js';
const API = 'https://discord.com/api/v10';
const THREAD_TYPES = [10, 11, 12];
const P = { ADMIN: 8n, MANAGE_GUILD: 32n, VIEW: 1024n, SEND: 2048n, MANAGE_MESSAGES: 8192n, KICK: 2n, BAN: 4n, SEND_IN_THREADS: 1n << 38n, MODERATE: 1n << 40n };
const AUTH_COOLDOWN_MS = 60000;
const MAX_QUEUED_REQUESTS = 64;
export function encodeAuditLogReason(reason: string, maxEncodedLength = 512): string {
    let encoded = '';
    for (const ch of reason) {
        const code = ch.codePointAt(0)!;
        if (code >= 0xd800 && code <= 0xdfff) continue;
        const piece = encodeURIComponent(ch);
        if (encoded.length + piece.length > maxEncodedLength) break;
        encoded += piece;
    }
    return encoded;
}
function compareRoleHierarchy(a: DiscordRole, b: DiscordRole): number {
    if (a.position !== b.position) return a.position > b.position ? 1 : -1;
    if (a.id === b.id) return 0;
    const aId = /^\d+$/.test(a.id) ? BigInt(a.id) : null;
    const bId = /^\d+$/.test(b.id) ? BigInt(b.id) : null;
    if (aId !== null && bId !== null) return aId < bId ? 1 : -1;
    return a.id < b.id ? 1 : -1;
}
export interface DiscordRole {
    id: string;
    name: string;
    position: number;
    permissions: string;
}
export interface DiscordGuild {
    id: string;
    name: string;
    owner_id: string;
    roles: DiscordRole[];
}
export interface DiscordMember {
    user?: {
        id: string;
        bot?: boolean;
    };
    roles: string[];
    communication_disabled_until?: string | null;
}
export interface DiscordChannel extends ChannelMetadata {
    guild_id?: string;
    permission_overwrites?: {
        id: string;
        type: number;
        allow: string;
        deny: string;
    }[];
}
export interface DiscordAdapter {
    readonly online: boolean;
    readonly botId: string;
    exchange(code: string, redirectUri?: string, codeVerifier?: string): Promise<{
        accessToken: string;
        userId: string;
    }>;
    oauthIdentity(accessToken: string): Promise<string>;
    memberInfo(guild: string, user: string): Promise<MemberInfo>;
    metadata(guild: string): Promise<{
        name: string;
        roles: DiscordRole[];
        channels: DiscordChannel[];
    }>;
    assertCanReadMessage(guild: string, user: string, channel: string): Promise<void>;
    assertCanNotify?(guild: string, channel: string): Promise<void>;
    history?(guild: string, channel: string, before: string, limit?: number): Promise<ImageMessage[]>;
    currentMessage(channel: string, message: string): Promise<ImageMessage>;
    preflight(message: ImageMessage, action: Action, settings: Settings): Promise<void>;
    perform(message: ImageMessage, action: Action, seconds: number, reason: string): Promise<void>;
    notify(guild: string, channel: string, content: string): Promise<void>;
    dm(user: string, content: string): Promise<void>;
}
export function guildPermissions(guild: DiscordGuild, member: DiscordMember): bigint {
    if (member.user?.id === guild.owner_id)
        return ~0n;
    return guild.roles.filter(r => r.id === guild.id || member.roles.includes(r.id)).reduce((v, r) => v | BigInt(r.permissions), 0n);
}
export function channelPermissions(guild: DiscordGuild, member: DiscordMember, channel: DiscordChannel): bigint {
    let p = guildPermissions(guild, member);
    if ((p & P.ADMIN) !== 0n)
        return ~0n;
    const o = channel.permission_overwrites ?? [];
    const everyone = o.find(v => v.id === guild.id && v.type === 0);
    if (everyone)
        p = (p & ~BigInt(everyone.deny)) | BigInt(everyone.allow);
    let allow = 0n, deny = 0n;
    for (const r of o.filter(r => r.type === 0 && member.roles.includes(r.id))) {
        allow |= BigInt(r.allow);
        deny |= BigInt(r.deny);
    }
    p = (p & ~deny) | allow;
    const user = o.find(v => v.type === 1 && v.id === member.user?.id);
    if (user)
        p = (p & ~BigInt(user.deny)) | BigInt(user.allow);
    return p;
}
export class DiscordRest implements DiscordAdapter {
    online = false;
    botId = '';
    throttle?: Throttle;
    private queues = new Map<string, Promise<unknown>>();
    private waiting = 0;
    constructor(private token: string, private clientId: string, private clientSecret: string, private http: typeof fetch = fetch) { }
    private async json(url: string, init: RequestInit, rate?: {route: string; major: string; global: string}): Promise<any> {
        assertNoGuildLock();
        let response: Response;
        try {
            response = await this.http(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(15000) });
        }
        catch {
            throw new AppError('discord_network_unknown_outcome', 503);
        }
        if (rate && this.throttle) {
            const bucket = response.headers.get('x-ratelimit-bucket');
            const key = bucket ? rate.global+':'+bucket+':'+rate.major : rate.route;
            if (bucket) await this.throttle.bind(rate.route,key);
            if (response.headers.get('x-ratelimit-remaining') === '0') {
                const now = this.throttle.now();
                const resetAfterHeader = response.headers.get('x-ratelimit-reset-after');
                const resetHeader = response.headers.get('x-ratelimit-reset');
                const seconds = resetAfterHeader !== null && resetAfterHeader.trim() !== '' ? Number(resetAfterHeader) : NaN;
                const absolute = resetHeader !== null && resetHeader.trim() !== '' ? Number(resetHeader) * 1000 : NaN;
                const resetAfterMs = Number.isFinite(seconds) && seconds > 0 ? Math.min(MAX_THROTTLE_DELAY_MS, seconds * 1000) : NaN;
                const resetAt = Number.isFinite(resetAfterMs)
                    ? Math.max(now + 100, now + resetAfterMs)
                    : Number.isFinite(absolute) && absolute > 0
                        ? Math.max(now + 100, absolute)
                        : now + 1000;
                await this.throttle.delay(key, resetAt);
            }
        }
        if (response.status === 204)
            return null;
        if (response.status === 429) {
            let data: any = null;
            try {
                const bytes = await readBounded(response, 4 * 1024 * 1024);
                if (bytes.length) data = JSON.parse(bytes.toString('utf8'));
            }
            catch {
                await response.body?.cancel().catch(() => { });
            }
            const until = retryAt(response.headers, data?.retry_after, this.throttle ? this.throttle.now() : Date.now());
            if (rate && this.throttle) {
                const isGlobal = data?.global === true || response.headers.get('x-ratelimit-global') === 'true' || response.headers.get('x-ratelimit-scope') === 'global';
                await this.throttle.delay(isGlobal ? rate.global : (await this.throttle.bucket(rate.route) ?? rate.route), until);
            }
            throw new Deferred(until, 'discord_rate_limit_deferred');
        }
        if (response.status === 401) {
            await response.body?.cancel().catch(() => { });
            if (rate && this.throttle)
                await this.throttle.delay(rate.global, this.throttle.now() + AUTH_COOLDOWN_MS);
            throw new AppError('discord_http_401', 401);
        }
        if (!response.ok) {
            await response.body?.cancel().catch(() => { });
            throw new AppError(`discord_http_${response.status}`, response.status === 403 ? 403 : 502);
        }
        const bytes = await readBounded(response, 4 * 1024 * 1024);
        let data: any = null;
        try {
            if (bytes.length)
                data = JSON.parse(bytes.toString('utf8'));
        }
        catch {
            throw new AppError('discord_response_invalid', 502);
        }
        return data;
    }
    async request(path: string, method = 'GET', body?: unknown, reason?: string): Promise<any> {
        assert(path.startsWith('/') && !path.includes('://'), 'invalid_discord_path');
        assertNoGuildLock();
        assert(this.waiting < MAX_QUEUED_REQUESTS, 'discord_queue_full', 503);
        this.waiting++;
        try {
            const global = 'discord:' + scopeHash(this.token);
            const parts = path.split('?')[0]!.split('/');
            const major = ['channels', 'guilds', 'webhooks'].includes(parts[1] ?? '') ? parts.slice(1, parts[1] === 'webhooks' ? 4 : 3).join('/') : 'none';
            const route = global + ':' + method + ':' + parts.map((p, i) => i > 2 && /^\d+$/.test(p) ? ':id' : p).join('/');
            const queueKey = (await this.throttle?.bucket(route)) ?? route;
            const task = async () => {
                await this.throttle?.check(global);
                await this.throttle?.check(await this.throttle.bucket(route) ?? route);
                const headers: Record<string, string> = { Authorization: 'Bot ' + this.token, 'Content-Type': 'application/json' };
                if (reason) {
                    const encoded = encodeAuditLogReason(reason);
                    if (encoded) headers['X-Audit-Log-Reason'] = encoded;
                }
                if (this.throttle) {
                    const interval = Number(process.env.DISCORD_MIN_INTERVAL_MS ?? 40);
                    assert(Number.isSafeInteger(interval) && interval >= 20 && interval <= 100, 'invalid_discord_interval');
                    await this.throttle.pace(global + ':pace', interval);
                    await this.throttle.check(global);
                    await this.throttle.check(await this.throttle.bucket(route) ?? route);
                }
                return await this.json(API + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, { global, route, major });
            };
            const prev = this.queues.get(queueKey) ?? Promise.resolve();
            const result = prev.then(task, task);
            const settled = result.then(() => { }, () => { });
            this.queues.set(queueKey, settled);
            settled.finally(() => {
                if (this.queues.get(queueKey) === settled) this.queues.delete(queueKey);
            });
            return await result;
        }
        finally {
            this.waiting--;
        }
    }
    async initialize() { const me = await this.request('/users/@me'); assert(snowflake(me.id), 'discord_identity_invalid'); this.botId = me.id; }
    async exchange(code: string, redirectUri?: string, codeVerifier?: string) {
        assert(typeof code === 'string' && code.length >= 1 && code.length <= 2048, 'invalid_oauth_code');
        if (codeVerifier !== undefined)
            assert(typeof codeVerifier === 'string' && codeVerifier.length >= 43 && codeVerifier.length <= 128 && /^[A-Za-z0-9\-._~]+$/.test(codeVerifier), 'invalid_oauth_code_verifier');
        const result = await this.json('https://discord.com/api/oauth2/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: this.clientId, client_secret: this.clientSecret, grant_type: 'authorization_code', code, ...(redirectUri ? { redirect_uri: redirectUri } : {}), ...(codeVerifier ? { code_verifier: codeVerifier } : {}) }) });
        assert(typeof result?.access_token === 'string', 'oauth_exchange_failed', 401);
        const me = await this.json(API + '/users/@me', { headers: { Authorization: `Bearer ${result.access_token}` } });
        assert(snowflake(me?.id), 'oauth_identity_invalid', 401);
        // Refresh token is intentionally discarded. Short-lived app sessions re-authorize.
        return { accessToken: result.access_token as string, userId: me.id as string };
    }
    async oauthIdentity(accessToken: string): Promise<string> {
        const auth = await this.json(API + '/oauth2/@me', { headers: { Authorization: `Bearer ${accessToken}` } });
        assert(auth?.application?.id === this.clientId && auth?.scopes?.includes('identify') && snowflake(auth?.user?.id) && Date.parse(auth.expires) > Date.now(), 'oauth_identity_invalid', 401);
        return auth.user.id;
    }
    async memberInfo(guild: string, user: string): Promise<MemberInfo> {
        // Discord answers 404 Unknown Guild when the bot is not installed; an Activity can still be launched there.
        const notFound = (code: string, status: number) => (e: unknown) => { throw e instanceof AppError && e.code === 'discord_http_404' ? new AppError(code, status) : e; };
        const g: DiscordGuild = await this.request(`/guilds/${guild}`).catch(notFound('bot_not_in_server', 409));
        const m: DiscordMember = await this.request(`/guilds/${guild}/members/${user}`).catch(notFound('not_a_guild_member', 403));
        assert(g.id === guild && m.user?.id === user, 'discord_membership_mismatch', 403);
        const permissions = guildPermissions(g, m);
        const administrator = (permissions & P.ADMIN) !== 0n;
        const timeoutEnded = !m.communication_disabled_until || Date.parse(m.communication_disabled_until) <= Date.now();
        return { userId: user, guildId: guild, owner: g.owner_id === user, administrator, manageGuild: (permissions & P.MANAGE_GUILD) !== 0n && (administrator || timeoutEnded), roles: m.roles };
    }
    async metadata(guild: string) { const g: DiscordGuild = await this.request(`/guilds/${guild}`); const channels: DiscordChannel[] = await this.request(`/guilds/${guild}/channels`); return { name: g.name, roles: g.roles, channels }; }
    async assertCanReadMessage(guild: string, user: string, channelId: string) {
        const [g, member, original]: [DiscordGuild, DiscordMember, DiscordChannel] = await Promise.all([
            this.request(`/guilds/${guild}`), this.request(`/guilds/${guild}/members/${user}`), this.request(`/channels/${channelId}`)
        ]);
        assert(g.id === guild && member.user?.id === user && original.id === channelId && original.guild_id === guild, 'channel_guild_mismatch', 403);
        let channel = original;
        if (THREAD_TYPES.includes(original.type)) {
            assert(original.parent_id, 'message_channel_invalid', 403);
            channel = await this.request(`/channels/${original.parent_id}`);
            assert(channel.guild_id === guild, 'channel_guild_mismatch', 403);
        }
        const permissions = channelPermissions(g, member, channel);
        if (original.type === 12 && (permissions & (1n << 34n)) === 0n) {
            // Private threads require membership unless Manage Threads is granted.
            const membership = await this.request(`/channels/${channelId}/thread-members/${user}`).catch((e: unknown) => {
                if (e instanceof AppError && e.code === 'discord_http_404')
                    throw new AppError('message_read_permission_required', 403);
                throw e;
            });
            assert(membership?.user_id === user, 'message_read_permission_required', 403);
        }
        assert((permissions & 1024n) !== 0n && (permissions & 65536n) !== 0n, 'message_read_permission_required', 403);
    }
    async assertCanNotify(guild: string, channelId: string) {
        const [g, bot, original]: [DiscordGuild, DiscordMember, DiscordChannel] = await Promise.all([
            this.request(`/guilds/${guild}`),
            this.request(`/guilds/${guild}/members/${this.botId}`),
            this.request(`/channels/${channelId}`)
        ]);
        assert(original.guild_id === guild, 'channel_guild_mismatch', 403);
        const isThread = THREAD_TYPES.includes(original.type);
        let channel = original;
        if (isThread) {
            assert(original.parent_id, 'message_channel_invalid', 403);
            channel = await this.request(`/channels/${original.parent_id}`);
            assert(channel.guild_id === guild, 'channel_guild_mismatch', 403);
        }
        const permissions = channelPermissions(g, bot, channel);
        const sendPerm = isThread ? P.SEND_IN_THREADS : P.SEND;
        assert((permissions & P.VIEW) !== 0n && (permissions & sendPerm) !== 0n, 'bot_missing_send_messages', 403);
    }
    async history(guild: string, channel: string, before: string, limit = 100): Promise<ImageMessage[]> {
        const clamped = Math.max(1, Math.min(100, Math.floor(typeof limit === 'number' && !Number.isNaN(limit) ? limit : 100)));
        const rows = await this.request('/channels/' + channel + '/messages?limit=' + clamped + '&before=' + before);
        assert(Array.isArray(rows) && rows.length <= clamped, 'invalid_history_page', 502);
        return rows.map(raw => parseDiscordMessage({ ...raw, guild_id: guild, channel_id: channel }));
    }
    async currentMessage(channel: string, message: string): Promise<ImageMessage> {
        const [m, c] = await Promise.all([this.request(`/channels/${channel}/messages/${message}`), this.request(`/channels/${channel}`)]);
        return parseDiscordMessage({ ...m, guild_id: c.guild_id }, true);
    }
    async preflight(message: ImageMessage, action: Action, settings: Settings) {
        const { guildId: guild, userId: user, channelId } = message;
        assert(user !== this.botId, 'self_moderation_suppressed', 403);
        const [g, bot, original]: [DiscordGuild, DiscordMember, DiscordChannel] = await Promise.all([
            this.request(`/guilds/${guild}`),
            this.request(`/guilds/${guild}/members/${this.botId}`),
            this.request(`/channels/${channelId}`)
        ]);
        assert(original.guild_id === guild, 'channel_guild_mismatch', 403);
        const isThread = THREAD_TYPES.includes(original.type);
        let channel = original;
        if (isThread) {
            assert(original.parent_id, 'message_channel_invalid', 403);
            channel = await this.request(`/channels/${original.parent_id}`);
            assert(channel.guild_id === guild, 'channel_guild_mismatch', 403);
        }
        const cp = channelPermissions(g, bot, channel), gp = guildPermissions(g, bot), admin = (gp & P.ADMIN) !== 0n;
        assert((cp & P.VIEW) !== 0n, 'bot_cannot_view_channel', 403);
        if (action === 'delete') {
            assert((cp & P.MANAGE_MESSAGES) !== 0n, 'bot_missing_manage_messages', 403);
            return;
        }
        assert(!message.webhook, 'webhook_has_no_member_sanction', 403);
        let target: DiscordMember | null = null;
        try {
            target = await this.request(`/guilds/${guild}/members/${user}`);
        }
        catch (e) {
            if (!(e instanceof AppError && e.code === 'discord_http_404'))
                throw e;
            if (action !== 'ban')
                throw new AppError('member_left_guild', 403);
        }
        assert(g.owner_id !== user && (!target || (guildPermissions(g, target) & P.ADMIN) === 0n), 'protected_member', 403);
        const targetRoles = target ? [guild, ...target.roles] : [guild];
        assert(!targetRoles.some(r => settings.exemptRoles.includes(r)), 'exempt_role', 403);
        if (action === 'warn') {
            assert((cp & (isThread ? P.SEND_IN_THREADS : P.SEND)) !== 0n, 'bot_missing_send_messages', 403);
            return;
        }
        const need = action === 'timeout' ? P.MODERATE : action === 'kick' ? P.KICK : action === 'ban' ? P.BAN : 0n;
        assert(admin || (gp & need) !== 0n, 'bot_missing_moderation_permission', 403);
        if (!target)
            return;
        const highest = (m: DiscordMember): DiscordRole | null => {
            let best: DiscordRole | null = null;
            for (const r of g.roles) {
                if (r.id === guild || !m.roles.includes(r.id)) continue;
                if (!best || compareRoleHierarchy(r, best) > 0) best = r;
            }
            return best;
        };
        const botHighest = highest(bot), targetHighest = highest(target);
        const outranks = g.owner_id === this.botId || (botHighest !== null && (targetHighest === null || compareRoleHierarchy(botHighest, targetHighest) > 0));
        assert(outranks, 'role_hierarchy_protected', 403);
    }
    async perform(m: ImageMessage, action: Action, seconds: number, reason: string) {
        if (action === 'delete') {
            await this.request(`/channels/${m.channelId}/messages/${m.messageId}`, 'DELETE', undefined, reason);
            return;
        }
        if (action === 'warn') {
            await this.request(`/channels/${m.channelId}/messages`, 'POST', { content: `<@${m.userId}> Moderation warning: ${reason}`, allowed_mentions: { parse: [], users: [m.userId] } });
            return;
        }
        if (action === 'timeout') {
            assert(seconds >= 1 && seconds <= 2419200, 'invalid_timeout');
            await this.request(`/guilds/${m.guildId}/members/${m.userId}`, 'PATCH', { communication_disabled_until: new Date(Date.now() + seconds * 1000).toISOString() }, reason);
            return;
        }
        if (action === 'kick') {
            await this.request(`/guilds/${m.guildId}/members/${m.userId}`, 'DELETE', undefined, reason);
            return;
        }
        if (action === 'ban') {
            await this.request(`/guilds/${m.guildId}/bans/${m.userId}`, 'PUT', { delete_message_seconds: 0 }, reason);
            return;
        }
        throw new AppError('unsupported_execution_action');
    }
    async notify(guild: string, channel: string, content: string) { const c = await this.request(`/channels/${channel}`); assert(c.guild_id === guild, 'log_channel_wrong_guild', 403); await this.request(`/channels/${channel}/messages`, 'POST', { content: content.slice(0, 1900), allowed_mentions: { parse: [] } }); }
    async dm(user: string, content: string) { const c = await this.request('/users/@me/channels', 'POST', { recipient_id: user }); await this.request(`/channels/${c.id}/messages`, 'POST', { content: content.slice(0, 1900), allowed_mentions: { parse: [] } }); }
}
function parseSameGuildRepliedTo(raw: any, expectedGuildId: string, channelId: string): RepliedToContext | null {
    const refMsg = raw?.referenced_message;
    if (!refMsg || typeof refMsg !== 'object' || Array.isArray(refMsg)) return null;
    const msgRef = raw?.message_reference;
    if (msgRef !== undefined && msgRef !== null) {
        if (typeof msgRef !== 'object' || Array.isArray(msgRef)) return null;
        // Discord message_reference.type: 0 (or omitted) is a standard reply; reject forwards/cross-guild snapshots.
        if (msgRef.type !== undefined && msgRef.type !== 0) return null;
        if (msgRef.guild_id !== undefined && msgRef.guild_id !== null && msgRef.guild_id !== expectedGuildId) return null;
        if (msgRef.guildId !== undefined && msgRef.guildId !== null && msgRef.guildId !== expectedGuildId) return null;
        if (msgRef.message_id !== undefined && refMsg.id !== undefined && msgRef.message_id !== refMsg.id) return null;
    }
    if (refMsg.guild_id !== undefined && refMsg.guild_id !== null && refMsg.guild_id !== expectedGuildId) return null;
    if (refMsg.guildId !== undefined && refMsg.guildId !== null && refMsg.guildId !== expectedGuildId) return null;
    if (refMsg.sameGuild !== undefined && refMsg.sameGuild !== true) return null;

    const sameGuildProven =
        refMsg.guild_id === expectedGuildId
        || refMsg.guildId === expectedGuildId
        || refMsg.sameGuild === true
        || (
            msgRef !== undefined
            && msgRef !== null
            && typeof msgRef === 'object'
            && !Array.isArray(msgRef)
            && (
                msgRef.guild_id === expectedGuildId
                || msgRef.guildId === expectedGuildId
                || (
                    msgRef.guild_id === undefined
                    && msgRef.guildId === undefined
                    && msgRef.channel_id === channelId
                    && (refMsg.channel_id === undefined || refMsg.channel_id === channelId)
                )
            )
        );
    if (!sameGuildProven) return null;

    return sanitizeRepliedTo({ ...refMsg, guild_id: expectedGuildId }, expectedGuildId);
}

export function parseDiscordMessage(raw: any, includeContext = false): ImageMessage {
    assert(snowflake(raw.guild_id) && snowflake(raw.channel_id) && snowflake(raw.id) && snowflake(raw.author?.id), 'incomplete_discord_message');
    assert(Array.isArray(raw.attachments) && raw.attachments.length <= 100, 'incomplete_discord_attachments');
    const embeds = sanitizeEmbeds(raw.embeds);
    const eDigest = embedDigest(embeds);
    const repliedTo = parseSameGuildRepliedTo(raw, raw.guild_id, raw.channel_id);
    const rDigest = replyDigest(repliedTo);
    return {
        editedAt: typeof raw.edited_timestamp === 'string' ? raw.edited_timestamp : null,
        ...(includeContext && typeof raw.content === 'string' ? { content: raw.content } : {}),
        ...(includeContext && embeds.length > 0 ? { embeds } : {}),
        ...(eDigest ? { embedDigest: eDigest } : {}),
        ...(includeContext && repliedTo ? { repliedTo } : {}),
        ...(rDigest ? { replyDigest: rDigest } : {}),
        guildId: raw.guild_id,
        channelId: raw.channel_id,
        messageId: raw.id,
        userId: raw.author.id,
        bot: raw.author.bot === true,
        webhook: !!raw.webhook_id,
        attachments: raw.attachments.filter((a: any) => snowflake(a.id) && typeof a.url === 'string' && Number.isFinite(a.size) && typeof a.filename === 'string')
            .map((a: any) => ({ id: a.id, url: a.url, size: a.size, contentType: typeof a.content_type === 'string' ? a.content_type : null, filename: a.filename })),
    };
}
