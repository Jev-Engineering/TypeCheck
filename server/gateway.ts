import { AppError, snowflake } from '../shared/domain.js';
import { DiscordRest, parseDiscordMessage } from './discord.js';
import type { ImageMessage, Settings } from '../shared/domain.js';
// Close codes after which Discord will never accept this bot's connection without an operator fix.
const FATAL = ['gateway_fatal_4004', 'gateway_fatal_4010', 'gateway_fatal_4011', 'gateway_fatal_4012', 'gateway_fatal_4013', 'gateway_fatal_4014', 'discord_http_401'];
export interface GatewayLimits {
    helloMs: number;
    closeMs: number;
    active: number;
    backlog: number;
    // Dropped events are counted per guild and reported once per window, not once per event.
    overflowMs: number;
    overflowGuilds: number;
}
const LIMITS: GatewayLimits = { helloMs: 20000, closeMs: 5000, active: 4, backlog: 256, overflowMs: 10000, overflowGuilds: 64 };
// Optional context for a report; never message content or tokens.
export type GatewayDetail = Readonly<Record<string, string | number>>;
// Channel-level part of worker monitoring: decides whether a partial event is worth two REST calls.
export const watchesChannel = (s: Pick<Settings, 'monitoring' | 'channels' | 'excludedChannels'>, channel: string) => s.monitoring && s.channels.includes(channel) && !s.excludedChannels.includes(channel);
export function gatewayURL(value: unknown): URL | null {
    if (typeof value !== 'string')
        return null;
    try {
        const url = new URL(value);
        return url.protocol === 'wss:' && url.hostname.endsWith('.discord.gg') ? url : null;
    }
    catch {
        return null;
    }
}
export class Gateway {
    private sequence: number | null = null;
    private sessionId: string | null = null;
    private resumeURL: string | null = null;
    private resumeFailures = 0;
    private established = false;
    private stopping = false;
    private socket: WebSocket | null = null;
    private closeSocket: ((code?: number, reason?: string) => void) | null = null;
    private timer: ReturnType<typeof setTimeout> | undefined;
    private lastIdentify = 0;
    private waiters = new Set<() => void>();
    private active = 0;
    private backlog: (() => Promise<void>)[] = [];
    // Guild id ('' when unknown or over the guild cap) -> events dropped in the current window.
    private overflow = new Map<string, number>();
    private overflowTimer: ReturnType<typeof setTimeout> | undefined;
    private limits: GatewayLimits;
    constructor(private rest: DiscordRest, private token: string, private onMessage: (m: ImageMessage) => Promise<void>, private onError: (code: string, detail?: GatewayDetail) => void, private eligible?: (guild: string, channel: string) => Promise<boolean>, limits: Partial<GatewayLimits> = {}) { this.limits = { ...LIMITS, ...limits }; }
    stop() {
        this.stopping = true;
        if (this.timer)
            clearTimeout(this.timer);
        for (const wake of [...this.waiters])
            wake();
        this.reportOverflow();
        // Queued events were never moderated; say how many so the window can be scanned.
        if (this.backlog.length)
            this.onError('gateway_ingest_discarded', { count: this.backlog.length });
        this.backlog = [];
        if (this.closeSocket)
            this.closeSocket(1000, 'shutdown');
        else
            this.socket?.close(1000);
        this.rest.online = false;
    }
    async run() {
        let attempt = 0;
        while (!this.stopping) {
            const resuming = this.sessionId !== null;
            let tried = false;
            this.established = false;
            try {
                const gateway = await this.rest.request('/gateway/bot');
                if (this.stopping) return;
                if (!this.sessionId && gateway?.session_start_limit?.remaining === 0) {
                    const reset = Number(gateway.session_start_limit.reset_after);
                    if (!Number.isFinite(reset) || reset < 0)
                        throw new AppError('gateway_session_limit_invalid');
                    await this.wait(Math.min(Math.max(reset, 1000), 3600000));
                    continue;
                }
                const url = gatewayURL(this.resumeURL ?? gateway?.url);
                if (!url)
                    throw new AppError('gateway_url_invalid');
                url.searchParams.set('v', '10');
                url.searchParams.set('encoding', 'json');
                tried = true;
                await this.connect(url.toString());
                attempt = this.rest.online ? 0 : attempt + 1;
            }
            catch (e) {
                const code = e instanceof AppError ? e.code : 'gateway_connection_failed';
                this.onError(code);
                if (FATAL.includes(code))
                    return;
                attempt++;
            }
            // A resume target that keeps failing (dead host, expired session) must not loop forever.
            if (resuming && tried && this.sessionId !== null) {
                if (this.established)
                    this.resumeFailures = 0;
                else if (++this.resumeFailures >= 3) {
                    // Discord will not replay what happened while this session was unreachable.
                    this.onError('gateway_resume_abandoned');
                    this.resetSession();
                }
            }
            this.rest.online = false;
            if (!this.stopping)
                await this.wait(Math.min(30000, 1000 * 2 ** Math.min(attempt, 5)) + Math.random() * 1000);
        }
    }
    private resetSession() {
        this.sessionId = null;
        this.sequence = null;
        this.resumeURL = null;
        this.resumeFailures = 0;
    }
    // Sleeps end early on stop() so shutdown never waits on backoff or session-start limits.
    private wait(ms: number) {
        if (this.stopping)
            return Promise.resolve();
        return new Promise<void>(resolve => {
            const wake = () => { clearTimeout(timer); this.waiters.delete(wake); resolve(); };
            const timer = setTimeout(wake, ms);
            this.waiters.add(wake);
        });
    }
    private ingest(guild: unknown, task: () => Promise<void>) {
        if (this.stopping)
            return;
        if (this.backlog.length >= this.limits.backlog) {
            this.dropped(guild);
            return;
        }
        this.backlog.push(task);
        this.pump();
    }
    private dropped(guild: unknown) {
        let key = snowflake(guild) ? guild : '';
        if (!this.overflow.has(key) && this.overflow.size >= this.limits.overflowGuilds)
            key = '';
        this.overflow.set(key, (this.overflow.get(key) ?? 0) + 1);
        this.overflowTimer ??= setTimeout(() => this.reportOverflow(), this.limits.overflowMs);
    }
    private reportOverflow() {
        clearTimeout(this.overflowTimer);
        this.overflowTimer = undefined;
        for (const [guild, count] of this.overflow)
            this.onError('gateway_ingest_overflow', guild ? { count, guild } : { count });
        this.overflow.clear();
    }
    private pump() {
        while (this.active < this.limits.active && this.backlog.length) {
            const task = this.backlog.shift()!;
            this.active++;
            void task().catch(e => this.onError(e instanceof AppError ? e.code : 'gateway_event_error')).finally(() => { this.active--; this.pump(); });
        }
    }
    private async message(d: any) {
        if (d.author && Array.isArray(d.attachments)) {
            const m = parseDiscordMessage(d, true);
            if (m.userId !== this.rest.botId)
                await this.onMessage(m);
            return;
        }
        // Partial events (unfurls, pins) cost two REST calls each, so only refetch where it can matter.
        if (!snowflake(d.guild_id) || !snowflake(d.channel_id) || !snowflake(d.id))
            throw new AppError('gateway_message_invalid');
        if (d.author?.id !== undefined && d.author.id === this.rest.botId)
            return;
        if (this.eligible && !(await this.eligible(d.guild_id, d.channel_id)))
            return;
        if (this.stopping)
            return;
        const m = await this.rest.currentMessage(d.channel_id, d.id);
        if (m.userId !== this.rest.botId)
            await this.onMessage(m);
    }
    private connect(url: string): Promise<void> {
        return new Promise((resolve, reject) => {
            const ws = new WebSocket(url);
            this.socket = ws;
            let settled = false;
            let interval: number | null = null;
            let awaitingAck = false;
            let closeTimer: ReturnType<typeof setTimeout> | undefined;
            let helloTimer: ReturnType<typeof setTimeout> | undefined;
            const finish = (error?: AppError) => {
                if (settled) return;
                settled = true;
                clearTimeout(this.timer);
                clearTimeout(helloTimer);
                clearTimeout(closeTimer);
                if (this.socket === ws) {
                    this.socket = null;
                    this.closeSocket = null;
                }
                if (error)
                    reject(error);
                else
                    resolve();
            };
            // A half-open TCP socket may never deliver the close event; settle anyway.
            const closeWith = (code?: number, reason?: string) => {
                if (settled) return;
                try {
                    if (code === undefined) ws.close();
                    else ws.close(code, reason);
                }
                catch {
                    try { ws.close(); } catch { }
                }
                if (!settled && closeTimer === undefined)
                    closeTimer = setTimeout(() => { this.onError('gateway_close_timeout'); finish(); }, this.limits.closeMs);
            };
            this.closeSocket = closeWith;
            const fail = (code: string) => { this.onError(code); closeWith(4000, code); };
            helloTimer = setTimeout(() => fail('gateway_hello_timeout'), this.limits.helloMs);
            const send = (value: unknown) => { if (!this.stopping && !settled && ws.readyState === WebSocket.OPEN)
                ws.send(JSON.stringify(value)); };
            const heartbeat = () => {
                awaitingAck = true;
                send({ op: 1, d: this.sequence });
                clearTimeout(this.timer);
                this.timer = setTimeout(beat, interval!);
            };
            const beat = () => {
                if (awaitingAck) {
                    closeWith(4000, 'heartbeat_ack_missing');
                    return;
                }
                heartbeat();
            };
            ws.addEventListener('message', event => {
                if (this.stopping || settled) return;
                let p: any;
                try {
                    const text = typeof event.data === 'string' ? event.data : '';
                    if (text.length > 8 * 1024 * 1024)
                        throw new AppError('gateway_payload_limit');
                    p = JSON.parse(text);
                    if (!p || typeof p !== 'object')
                        throw new AppError('gateway_payload_invalid');
                }
                catch (e) {
                    fail(e instanceof AppError ? e.code : 'gateway_payload_invalid');
                    return;
                }
                if (typeof p.s === 'number')
                    this.sequence = p.s;
                if (p.op === 10) {
                    if (interval !== null) return;
                    const value = Number(p.d?.heartbeat_interval);
                    if (!Number.isFinite(value) || value < 1000) {
                        fail('gateway_heartbeat_invalid');
                        return;
                    }
                    interval = value;
                    clearTimeout(helloTimer);
                    this.timer = setTimeout(beat, Math.random() * interval);
                    if (this.sessionId)
                        send({ op: 6, d: { token: this.token, session_id: this.sessionId, seq: this.sequence } });
                    else
                        void (async () => {
                            await this.wait(Math.max(0, 5500 - (Date.now() - this.lastIdentify)));
                            if (this.stopping || settled) return;
                            this.lastIdentify = Date.now();
                            send({ op: 2, d: { token: this.token, intents: 1 | 512 | 32768, properties: { os: process.platform, browser: 'typecheck', device: 'typecheck' } } });
                        })();
                }
                else if (p.op === 11)
                    awaitingAck = false;
                else if (p.op === 1) {
                    // Answer at once and restart the cycle so the scheduled beat still gets a full interval for its ACK.
                    if (interval === null)
                        send({ op: 1, d: this.sequence });
                    else
                        heartbeat();
                }
                else if (p.op === 7)
                    closeWith(4000, 'server_reconnect');
                else if (p.op === 9) {
                    if (!p.d) {
                        if (this.sessionId !== null)
                            this.onError('gateway_session_invalidated');
                        this.resetSession();
                    }
                    void this.wait(1000 + Math.random() * 4000).then(() => closeWith(4000, 'invalid_session'));
                }
                else if (p.op === 0) {
                    if (p.t === 'READY') {
                        this.sessionId = typeof p.d?.session_id === 'string' ? p.d.session_id : null;
                        this.resumeURL = gatewayURL(p.d?.resume_gateway_url) ? p.d.resume_gateway_url : null;
                        if (this.sessionId && !this.resumeURL)
                            this.onError('gateway_resume_url_invalid');
                        this.established = true;
                        this.rest.online = true;
                    }
                    if (p.t === 'RESUMED') {
                        this.established = true;
                        this.rest.online = true;
                    }
                    if (['MESSAGE_CREATE', 'MESSAGE_UPDATE'].includes(p.t) && p.d?.guild_id) {
                        const d = p.d;
                        this.ingest(d.guild_id, () => this.message(d));
                    }
                }
            });
            ws.addEventListener('error', () => closeWith());
            ws.addEventListener('close', e => {
                if ([4007, 4009].includes(e.code)) {
                    if (this.sessionId !== null)
                        this.onError('gateway_session_reset', { close: e.code });
                    this.resetSession();
                }
                if ([4004, 4010, 4011, 4012, 4013, 4014].includes(e.code))
                    finish(new AppError(`gateway_fatal_${e.code}`));
                else
                    finish();
            });
        });
    }
}
