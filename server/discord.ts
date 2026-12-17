import { Throttle, Deferred, retryAt, scopeHash } from './throttle.js';
import { AppError, assert, exemptMember, snowflake, type Action, type ImageMessage, type MemberInfo, type Settings } from '../shared/domain.js';
import { readBounded } from './images.js';
import type { ChannelMetadata } from '../shared/channels.js';
const API = 'https://discord.com/api/v10';
const P = { ADMIN: 8n, MANAGE_GUILD: 32n, VIEW: 1024n, SEND: 2048n, MANAGE_MESSAGES: 8192n, KICK: 2n, BAN: 4n, MODERATE: 1n << 40n, SEND_IN_THREADS: 1n << 38n };
const THREAD_TYPES = [10, 11, 12];
// A rejected bot token pauses this token's requests briefly instead of locking it out forever.
export const DISCORD_AUTH_COOLDOWN_MS = 60000;
// Longest a request waits for its shared admission slot before it is deferred.
const ADMISSION_MAX_WAIT_MS = 2000;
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
    exchange(code: string, redirectUri?: string): Promise<{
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
    history?(guild: string, channel: string, before: string): Promise<ImageMessage[]>;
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
// Discord's X-Audit-Log-Reason must be at most 512 characters once URL-encoded.
// Cut on whole code points so a surrogate pair is never split.
export function auditLogReason(reason: string): string {
    let out = '';
    for (const ch of reason) {
        let encoded: string;
        try { encoded = encodeURIComponent(ch); } catch { encoded = '%EF%BF%BD'; }
        if (out.length + encoded.length > 512) break;
        out += encoded;
    }
    return out;
}
// Role hierarchy as Discord clients order it: higher position wins; at equal positions
// the older role (smaller snowflake) ranks higher. Members always hold @everyone.
export function highestRole(guild: DiscordGuild, member: DiscordMember): DiscordRole {
    const everyone = guild.roles.find(r => r.id === guild.id) ?? { id: guild.id, name: '@everyone', position: 0, permissions: '0' };
    return guild.roles.filter(r => member.roles.includes(r.id)).reduce((top, r) => outranks(r, top) ? r : top, everyone);
}
export function outranks(a: DiscordRole, b: DiscordRole): boolean {
    if (a.position !== b.position) return a.position > b.position;
    return a.id !== b.id && (a.id.length !== b.id.length ? a.id.length < b.id.length : a.id < b.id);
}
export class DiscordRest implements DiscordAdapter {
    online = false;
    botId = '';
    throttle?: Throttle;
    // Requests to the same route run one at a time; different routes run concurrently.
    private queues = new Map<string, Promise<unknown>>();
    private waiting = 0;
    constructor(private token: string, private clientId: string, private clientSecret: string, private http: typeof fetch = fetch) { }
    private async json(url: string, init: RequestInit, rate?: {route: string; major: string; global: string}): Promise<any> {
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
                const now = Date.now();
                const seconds = Number(response.headers.get('x-ratelimit-reset-after'));
                const absolute = Number(response.headers.get('x-ratelimit-reset'))*1000;
                const until = Number.isFinite(seconds) && seconds > 0 ? now+seconds*1000 : Number.isFinite(absolute) && absolute > 0 ? absolute : now+1000;
                await this.throttle.delay(key, Math.max(now+100, until));
            }
        }
        if (response.status === 204)
            return null;
        if (!response.ok) {
            // Error bodies are optional context only: a proxy or Cloudflare may answer with HTML.
            let error: any = null;
            try { const bytes = await readBounded(response, 64 * 1024); if (bytes.length) error = JSON.parse(bytes.toString('utf8')); } catch { }
            if (response.status === 429) {
                const until=retryAt(response.headers,error?.retry_after);
                if(rate && this.throttle) {
                    const global=error?.global===true || response.headers.get('x-ratelimit-global')==='true' || response.headers.get('x-ratelimit-scope')==='global';
                    await this.throttle.delay(global ? rate.global : (await this.throttle.bucket(rate.route) ?? rate.route),until);
                }
                throw new Deferred(until,'discord_rate_limit_deferred');
            }
            if(response.status===401&&rate&&this.throttle) await this.throttle.delay(rate.global,Date.now()+DISCORD_AUTH_COOLDOWN_MS);
            throw new AppError(`discord_http_${response.status}`, response.status === 401 ? 401 : response.status === 403 ? 403 : 502);
        }
        const bytes = await readBounded(response, 4 * 1024 * 1024);
        try {
            return bytes.length ? JSON.parse(bytes.toString('utf8')) : null;
        }
        catch {
            throw new AppError('discord_response_invalid', 502);
        }
    }
    async request(path: string, method = 'GET', body?: unknown, reason?: string): Promise<any> {
        assert(path.startsWith('/') && !path.includes('://'), 'invalid_discord_path');
        assert(this.waiting < 64, 'discord_queue_full', 503);
        const global='discord:'+scopeHash(this.token);
        const parts=path.split('?')[0]!.split('/');
        const major=['channels','guilds','webhooks'].includes(parts[1]??'') ? parts.slice(1,parts[1]==='webhooks'?4:3).join('/') : 'none';
        const route=global+':'+method+':'+parts.map((p,i)=>i>2 && /^\d+$/.test(p)?':id':p).join('/');
        this.waiting++;
        const task = async () => {
            try {
                await this.throttle?.check(global);
                await this.throttle?.check(await this.throttle.bucket(route) ?? route);
                const headers: Record<string,string>={Authorization:'Bot '+this.token,'Content-Type':'application/json'};
                if(reason) headers['X-Audit-Log-Reason']=auditLogReason(reason);
                if(this.throttle) {
                    const interval=Number(process.env.DISCORD_MIN_INTERVAL_MS??40);
                    assert(Number.isSafeInteger(interval)&&interval>=20&&interval<=100,'invalid_discord_interval');
                    // Shared across replicas: each request reserves a start slot; no lock is held
                    // during the HTTPS round-trip.
                    const wait=await this.throttle.pace(global+':admission',interval,ADMISSION_MAX_WAIT_MS);
                    if(wait>0) await new Promise(r=>setTimeout(r,wait));
                }
                return await this.json(API+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body)},{global,route,major});
            }
            finally {
                this.waiting--;
            }
        };
        const result = (this.queues.get(route) ?? Promise.resolve()).then(task, task);
        const tail = result.catch(() => { });
        this.queues.set(route, tail);
        void tail.then(() => { if (this.queues.get(route) === tail) this.queues.delete(route); });
        return result;
    }
    async initialize() { const me = await this.request('/users/@me'); assert(snowflake(me.id), 'discord_identity_invalid'); this.botId = me.id; }
    async exchange(code: string, redirectUri?: string) {
        assert(typeof code === 'string' && code.length >= 1 && code.length <= 2048, 'invalid_oauth_code');
        const result = await this.json('https://discord.com/api/oauth2/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: this.clientId, client_secret: this.clientSecret, grant_type: 'authorization_code', code, ...(redirectUri ? { redirect_uri: redirectUri } : {}) }) });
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
        if ([10, 11, 12].includes(original.type)) {
            assert(original.parent_id, 'message_channel_invalid', 403);
            channel = await this.request(`/channels/${original.parent_id}`);
            assert(channel.guild_id === guild, 'channel_guild_mismatch', 403);
        }
        const permissions = channelPermissions(g, member, channel);
        if (original.type === 12 && (permissions & (1n << 34n)) === 0n) {
            // Private threads require membership unless Manage Threads is granted.
            // Discord answers 404 Unknown Member when the user is not in the thread.
            const membership = await this.request(`/channels/${channelId}/thread-members/${user}`).catch((e: unknown) => {
                if (e instanceof AppError && e.code === 'discord_http_404') return null;
                throw e;
            });
            assert(membership?.user_id === user, 'message_read_permission_required', 403);
        }
        assert((permissions & 1024n) !== 0n && (permissions & 65536n) !== 0n, 'message_read_permission_required', 403);
    }
    async assertCanNotify(guild: string, channelId: string) {
        const [g,bot,original]: [DiscordGuild,DiscordMember,DiscordChannel] = await Promise.all([this.request(`/guilds/${guild}`),this.request(`/guilds/${guild}/members/${this.botId}`),this.request(`/channels/${channelId}`)]);
        const { channel, send } = await this.permissionTarget(guild, original);
        const permissions=channelPermissions(g,bot,channel);
        assert((permissions & P.VIEW)!==0n && (permissions & send)!==0n,'bot_missing_send_messages',403);
    }
    // Threads have no overwrites of their own: permissions come from the parent channel,
    // and posting in a thread needs Send Messages in Threads instead of Send Messages.
    private async permissionTarget(guild: string, channel: DiscordChannel): Promise<{ channel: DiscordChannel; send: bigint }> {
        assert(channel.guild_id === guild, 'channel_guild_mismatch', 403);
        if (!THREAD_TYPES.includes(channel.type)) return { channel, send: P.SEND };
        assert(channel.parent_id, 'message_channel_invalid', 403);
        const parent: DiscordChannel = await this.request(`/channels/${channel.parent_id}`);
        assert(parent.guild_id === guild, 'channel_guild_mismatch', 403);
        return { channel: parent, send: P.SEND_IN_THREADS };
    }
    async history(guild: string, channel: string, before: string): Promise<ImageMessage[]> {
        const rows=await this.request('/channels/'+channel+'/messages?limit=1&before='+before);
        assert(Array.isArray(rows) && rows.length<=1,'invalid_history_page',502);
        return rows.map(raw=>parseDiscordMessage({...raw,guild_id:guild,channel_id:channel}));
    }
    async currentMessage(channel: string, message: string): Promise<ImageMessage> {
        const [m, c] = await Promise.all([this.request(`/channels/${channel}/messages/${message}`), this.request(`/channels/${channel}`)]);
        return parseDiscordMessage({ ...m, guild_id: c.guild_id }, true);
    }
    async preflight(message: ImageMessage, action: Action, settings: Settings) {
        const { guildId: guild, userId: user, channelId } = message;
        assert(user !== this.botId, 'self_moderation_suppressed', 403);
        const g: DiscordGuild = await this.request(`/guilds/${guild}`);
        const bot: DiscordMember = await this.request(`/guilds/${guild}/members/${this.botId}`);
        const { channel, send } = await this.permissionTarget(guild, await this.request(`/channels/${channelId}`));
        const cp = channelPermissions(g, bot, channel), gp = guildPermissions(g, bot), admin = (gp & P.ADMIN) !== 0n;
        assert((cp & P.VIEW) !== 0n, 'bot_cannot_view_channel', 403);
        if (action === 'delete') {
            assert((cp & P.MANAGE_MESSAGES) !== 0n, 'bot_missing_manage_messages', 403);
            return;
        }
        assert(!message.webhook, 'webhook_has_no_member_sanction', 403);
        const target: DiscordMember = await this.request(`/guilds/${guild}/members/${user}`);
        assert(g.owner_id !== user && (guildPermissions(g, target) & P.ADMIN) === 0n, 'protected_member', 403);
        assert(!exemptMember(settings, guild, target.roles), 'exempt_role', 403);
        if (action === 'warn') {
            assert((cp & send) !== 0n, 'bot_missing_send_messages', 403);
            return;
        }
        const need = action === 'timeout' ? P.MODERATE : action === 'kick' ? P.KICK : action === 'ban' ? P.BAN : 0n;
        assert(admin || (gp & need) !== 0n, 'bot_missing_moderation_permission', 403);
        assert(outranks(highestRole(g, bot), highestRole(g, target)), 'role_hierarchy_protected', 403);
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
export function parseDiscordMessage(raw: any, includeContext = false): ImageMessage {
    assert(snowflake(raw.guild_id) && snowflake(raw.channel_id) && snowflake(raw.id) && snowflake(raw.author?.id), 'incomplete_discord_message');
    assert(Array.isArray(raw.attachments) && raw.attachments.length <= 100, 'incomplete_discord_attachments');
    return { editedAt: typeof raw.edited_timestamp==='string'?raw.edited_timestamp:null, ...(includeContext && typeof raw.content === 'string' ? { content: raw.content } : {}), guildId: raw.guild_id, channelId: raw.channel_id, messageId: raw.id, userId: raw.author.id, bot: raw.author.bot === true, webhook: !!raw.webhook_id,
        attachments: raw.attachments.filter((a: any) => snowflake(a.id) && typeof a.url === 'string' && Number.isFinite(a.size) && typeof a.filename === 'string')
            .map((a: any) => ({ id: a.id, url: a.url, size: a.size, contentType: typeof a.content_type === 'string' ? a.content_type : null, filename: a.filename })) };
}
