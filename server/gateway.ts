import { AppError, snowflake } from '../shared/domain.js';
import { DiscordRest, parseDiscordMessage } from './discord.js';
import type { ImageMessage } from '../shared/domain.js';

export const DEFAULT_HELLO_TIMEOUT_MS = 20_000;
export const DEFAULT_CLOSE_TIMEOUT_MS = 5_000;
export const DEFAULT_MAX_CONCURRENT_EVENTS = 16;
export const DEFAULT_MAX_QUEUED_EVENTS = 256;
export const DEFAULT_INVALID_RESET_AFTER_MS = 60_000;
export const DEFAULT_IDENTIFY_INTERVAL_MS = 5_500;

const FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
const FATAL_ERROR_CODES = new Set([
    'gateway_fatal_4004',
    'gateway_fatal_4010',
    'gateway_fatal_4011',
    'gateway_fatal_4012',
    'gateway_fatal_4013',
    'gateway_fatal_4014',
    'discord_http_401',
]);
const PROTOCOL_ERROR_CODES = new Set([
    'gateway_heartbeat_invalid',
    'gateway_payload_limit',
    'gateway_payload_invalid',
]);

export interface GatewayOptions {
    helloTimeoutMs?: number;
    closeTimeoutMs?: number;
    maxConcurrentEvents?: number;
    maxQueuedEvents?: number;
    invalidResetAfterMs?: number;
    identifyIntervalMs?: number;
    invalidSessionDelayMs?: () => number;
    backoffMs?: (attempt: number) => number;
}

function parseGatewayUrl(raw: unknown): URL | null {
    if (typeof raw !== 'string' || !raw.trim()) return null;
    try {
        const url = new URL(raw);
        if (
            url.protocol !== 'wss:' ||
            !url.hostname.endsWith('.discord.gg') ||
            url.hostname.length <= '.discord.gg'.length ||
            url.username ||
            url.password
        ) {
            return null;
        }
        return url;
    } catch {
        return null;
    }
}

export class Gateway {
    private sequence: number | null = null;
    private sessionId: string | null = null;
    private resumeURL: string | null = null;
    private stopping = false;
    private socket: WebSocket | null = null;
    private forceCloseSocket: ((code?: number, reason?: string) => void) | null = null;
    private timer: ReturnType<typeof setTimeout> | undefined;
    private lastIdentify = 0;
    private lastSessionOnline = false;
    private waiters = new Set<() => void>();
    private activeEvents = 0;
    private eventQueue: (() => Promise<void>)[] = [];

    private readonly helloTimeoutMs: number;
    private readonly closeTimeoutMs: number;
    private readonly maxConcurrentEvents: number;
    private readonly maxQueuedEvents: number;
    private readonly invalidResetAfterMs: number;
    private readonly identifyIntervalMs: number;
    private readonly invalidSessionDelayMs: () => number;
    private readonly backoffMs: (attempt: number) => number;

    constructor(
        private rest: DiscordRest,
        private token: string,
        private onMessage: (m: ImageMessage) => Promise<void>,
        private onError: (code: string) => void,
        private shouldFetchPartial?: (guildId: string, channelId: string) => Promise<boolean>,
        options?: GatewayOptions,
    ) {
        this.helloTimeoutMs = options?.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS;
        this.closeTimeoutMs = options?.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
        this.maxConcurrentEvents = Math.max(1, Math.floor(options?.maxConcurrentEvents ?? DEFAULT_MAX_CONCURRENT_EVENTS));
        this.maxQueuedEvents = Math.max(0, Math.floor(options?.maxQueuedEvents ?? DEFAULT_MAX_QUEUED_EVENTS));
        this.invalidResetAfterMs = options?.invalidResetAfterMs ?? DEFAULT_INVALID_RESET_AFTER_MS;
        this.identifyIntervalMs = options?.identifyIntervalMs ?? DEFAULT_IDENTIFY_INTERVAL_MS;
        this.invalidSessionDelayMs = options?.invalidSessionDelayMs ?? (() => 1000 + Math.random() * 4000);
        this.backoffMs = options?.backoffMs ?? ((attempt: number) => Math.min(30000, 1000 * 2 ** Math.min(attempt, 5)) + Math.random() * 1000);
    }

    stop() {
        this.stopping = true;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = undefined;
        }
        this.eventQueue.length = 0;
        for (const cancel of [...this.waiters]) cancel();
        this.waiters.clear();
        if (this.forceCloseSocket) {
            this.forceCloseSocket(1000);
        } else {
            this.socket?.close(1000);
        }
        this.rest.online = false;
    }

    private clearSession() {
        this.sessionId = null;
        this.sequence = null;
        this.resumeURL = null;
    }

    async run() {
        let attempt = 0;
        while (!this.stopping) {
            let attemptingResume = false;
            let attemptedConnect = false;
            try {
                const gateway = await this.rest.request('/gateway/bot');
                if (this.stopping) return;
                if (!this.sessionId && gateway?.session_start_limit?.remaining === 0) {
                    const rawReset = gateway.session_start_limit.reset_after;
                    const delay = typeof rawReset === 'number' && Number.isFinite(rawReset) && rawReset >= 0
                        ? Math.min(rawReset, 3_600_000)
                        : this.invalidResetAfterMs;
                    await this.wait(delay);
                    continue;
                }
                if (!this.sessionId) {
                    this.resumeURL = null;
                } else if (this.resumeURL && !parseGatewayUrl(this.resumeURL)) {
                    this.resumeURL = null;
                }
                const url = parseGatewayUrl(this.resumeURL ?? gateway?.url);
                if (!url)
                    throw new AppError('gateway_url_invalid');
                url.searchParams.set('v', '10');
                url.searchParams.set('encoding', 'json');
                attemptingResume = this.sessionId !== null;
                attemptedConnect = true;
                await this.connect(url.toString());
                attempt = this.lastSessionOnline ? 0 : attempt + 1;
            }
            catch (e) {
                if (attemptedConnect && attemptingResume && !this.stopping) {
                    this.clearSession();
                }
                if (this.stopping) {
                    this.rest.online = false;
                    return;
                }
                const code = e instanceof AppError ? e.code : 'gateway_connection_failed';
                this.onError(code);
                if (FATAL_ERROR_CODES.has(code)) {
                    this.rest.online = false;
                    return;
                }
                attempt++;
            }
            this.rest.online = false;
            if (!this.stopping)
                await this.wait(this.backoffMs(attempt));
        }
    }

    private wait(ms: number, scope?: Set<() => void>): Promise<void> {
        if (this.stopping || ms <= 0) return Promise.resolve();
        return new Promise<void>(resolve => {
            const done = () => {
                clearTimeout(timer);
                this.waiters.delete(done);
                scope?.delete(done);
                resolve();
            };
            const timer = setTimeout(done, ms);
            this.waiters.add(done);
            scope?.add(done);
        });
    }

    private enqueueEvent(task: () => Promise<void>) {
        if (this.stopping) return;
        if (this.activeEvents < this.maxConcurrentEvents) {
            this.runEvent(task);
            return;
        }
        if (this.eventQueue.length >= this.maxQueuedEvents) {
            this.onError('gateway_event_queue_full');
            return;
        }
        this.eventQueue.push(task);
    }

    private runEvent(task: () => Promise<void>) {
        this.activeEvents++;
        void task()
            .catch(e => this.onError(e instanceof AppError ? e.code : 'gateway_event_error'))
            .finally(() => {
                this.activeEvents--;
                if (this.stopping) {
                    this.eventQueue.length = 0;
                    return;
                }
                const next = this.eventQueue.shift();
                if (next) this.runEvent(next);
            });
    }

    private async handleMessageEvent(eventType: 'MESSAGE_CREATE' | 'MESSAGE_UPDATE', data: Record<string, unknown>) {
        if (this.stopping) return;
        let m: ImageMessage;
        const hasCompleteUpdate =
            Boolean(data.author)
            && Array.isArray(data.attachments)
            && !(data.content === undefined && Array.isArray(data.embeds));
        if (eventType === 'MESSAGE_CREATE' || hasCompleteUpdate) {
            m = parseDiscordMessage(data, true);
        } else {
            if (!snowflake(data.guild_id) || !snowflake(data.channel_id) || !snowflake(data.id)) {
                throw new AppError('incomplete_discord_message');
            }
            if (this.shouldFetchPartial && !(await this.shouldFetchPartial(data.guild_id, data.channel_id))) {
                return;
            }
            if (this.stopping) return;
            m = await this.rest.currentMessage(data.channel_id, data.id);
        }
        if (this.stopping) return;
        if (m.userId !== this.rest.botId) {
            await this.onMessage(m);
        }
    }

    private connect(url: string): Promise<void> {
        return new Promise((resolve, reject) => {
            const ws = new WebSocket(url);
            this.socket = ws;
            const attemptingResume = this.sessionId !== null;
            this.lastSessionOnline = false;

            let awaitingAck = false;
            let heartbeatInterval: number | null = null;
            let helloReceived = false;
            let readyOrResumed = false;
            let settled = false;
            let forceClosing = false;
            let helloTimer: ReturnType<typeof setTimeout> | undefined;
            let closeTimer: ReturnType<typeof setTimeout> | undefined;
            const connectWaiters = new Set<() => void>();

            const clearTimers = () => {
                if (this.timer) {
                    clearTimeout(this.timer);
                    this.timer = undefined;
                }
                if (helloTimer) {
                    clearTimeout(helloTimer);
                    helloTimer = undefined;
                }
                if (closeTimer) {
                    clearTimeout(closeTimer);
                    closeTimer = undefined;
                }
                for (const cancel of [...connectWaiters]) cancel();
                connectWaiters.clear();
            };

            const finish = (closeCode: number | null) => {
                if (settled) return;
                settled = true;
                clearTimers();
                if (this.socket === ws) this.socket = null;
                if (this.forceCloseSocket === forceClose) this.forceCloseSocket = null;
                this.rest.online = false;
                if (closeCode !== null && [4007, 4009].includes(closeCode)) {
                    this.clearSession();
                } else if (attemptingResume && !readyOrResumed && !this.stopping) {
                    this.clearSession();
                }
                if (closeCode !== null && FATAL_CLOSE_CODES.has(closeCode)) {
                    this.clearSession();
                    reject(new AppError(`gateway_fatal_${closeCode}`));
                } else {
                    resolve();
                }
            };

            const forceClose = (code?: number, reason?: string) => {
                if (settled) return;
                if (this.timer) {
                    clearTimeout(this.timer);
                    this.timer = undefined;
                }
                if (helloTimer) {
                    clearTimeout(helloTimer);
                    helloTimer = undefined;
                }
                if (forceClosing) return;
                forceClosing = true;
                try {
                    if (code !== undefined && reason !== undefined) ws.close(code, reason);
                    else if (code !== undefined) ws.close(code);
                    else ws.close();
                } catch {
                    finish(code ?? null);
                    return;
                }
                if (!settled && !closeTimer) {
                    closeTimer = setTimeout(() => {
                        finish(code ?? null);
                    }, this.closeTimeoutMs);
                }
            };

            this.forceCloseSocket = forceClose;

            if (this.stopping) {
                forceClose(1000);
                return;
            }

            helloTimer = setTimeout(() => {
                if (settled || forceClosing || this.stopping) return;
                this.onError('gateway_hello_timeout');
                forceClose(4000, 'hello_timeout');
            }, this.helloTimeoutMs);

            const send = (value: unknown) => {
                if (this.stopping || settled || forceClosing || ws.readyState !== WebSocket.OPEN)
                    return;
                try {
                    ws.send(JSON.stringify(value));
                } catch {
                    forceClose(4000, 'send_failed');
                }
            };

            const beat = (interval: number) => {
                if (this.stopping || settled || forceClosing) return;
                if (ws.readyState !== WebSocket.OPEN) {
                    forceClose(4000, 'socket_not_open');
                    return;
                }
                if (awaitingAck) {
                    forceClose(4000, 'heartbeat_ack_missing');
                    return;
                }
                awaitingAck = true;
                send({ op: 1, d: this.sequence });
                if (!this.stopping && !settled && !forceClosing)
                    this.timer = setTimeout(() => beat(interval), interval);
            };

            ws.addEventListener('message', event => {
                void (async () => {
                    if (this.stopping || settled || forceClosing) return;
                    const text = typeof event.data === 'string' ? event.data : '';
                    if (text.length > 8 * 1024 * 1024)
                        throw new AppError('gateway_payload_limit');
                    const p = JSON.parse(text);
                    if (!p || typeof p !== 'object' || Array.isArray(p))
                        throw new AppError('gateway_payload_invalid');
                    if (typeof p.s === 'number' && Number.isInteger(p.s) && p.s >= 0)
                        this.sequence = p.s;
                    if (p.op === 10) {
                        if (helloTimer) {
                            clearTimeout(helloTimer);
                            helloTimer = undefined;
                        }
                        const interval = Number(p.d?.heartbeat_interval);
                        if (!Number.isFinite(interval) || interval < 1000)
                            throw new AppError('gateway_heartbeat_invalid');
                        if (helloReceived) return;
                        helloReceived = true;
                        heartbeatInterval = interval;
                        if (this.timer) {
                            clearTimeout(this.timer);
                            this.timer = undefined;
                        }
                        if (!this.stopping && !settled && !forceClosing)
                            this.timer = setTimeout(() => beat(interval), Math.random() * interval);
                        if (this.sessionId) {
                            send({ op: 6, d: { token: this.token, session_id: this.sessionId, seq: this.sequence } });
                        } else {
                            await this.wait(Math.max(0, this.identifyIntervalMs - (Date.now() - this.lastIdentify)), connectWaiters);
                            if (this.stopping || settled || forceClosing) return;
                            this.lastIdentify = Date.now();
                            send({ op: 2, d: { token: this.token, intents: 1 | 512 | 32768, properties: { os: process.platform, browser: 'typecheck', device: 'typecheck' } } });
                        }
                    } else if (p.op === 11) {
                        awaitingAck = false;
                    } else if (p.op === 1) {
                        if (this.timer) {
                            clearTimeout(this.timer);
                            this.timer = undefined;
                        }
                        send({ op: 1, d: this.sequence });
                        if (heartbeatInterval !== null && !this.stopping && !settled && !forceClosing) {
                            awaitingAck = true;
                            this.timer = setTimeout(() => beat(heartbeatInterval!), heartbeatInterval);
                        }
                    } else if (p.op === 7) {
                        forceClose(4000, 'server_reconnect');
                    } else if (p.op === 9) {
                        if (!p.d) {
                            this.clearSession();
                        }
                        await this.wait(this.invalidSessionDelayMs(), connectWaiters);
                        if (this.stopping || settled || forceClosing) return;
                        forceClose(4000, 'invalid_session');
                    } else if (p.op === 0) {
                        if (p.t === 'READY' && p.d && typeof p.d === 'object') {
                            this.sessionId = typeof p.d.session_id === 'string' && p.d.session_id.length > 0 ? p.d.session_id : null;
                            const validatedResume = parseGatewayUrl(p.d.resume_gateway_url);
                            this.resumeURL = validatedResume ? validatedResume.toString() : null;
                            readyOrResumed = true;
                            this.lastSessionOnline = true;
                            this.rest.online = true;
                        } else if (p.t === 'RESUMED') {
                            readyOrResumed = true;
                            this.lastSessionOnline = true;
                            this.rest.online = true;
                        } else if ((p.t === 'MESSAGE_CREATE' || p.t === 'MESSAGE_UPDATE') && p.d && typeof p.d === 'object' && p.d.guild_id) {
                            const eventType = p.t as 'MESSAGE_CREATE' | 'MESSAGE_UPDATE';
                            const payload = p.d as Record<string, unknown>;
                            this.enqueueEvent(() => this.handleMessageEvent(eventType, payload));
                        }
                    }
                })().catch(e => {
                    const isProtocolError =
                        e instanceof SyntaxError ||
                        (e instanceof AppError && PROTOCOL_ERROR_CODES.has(e.code));
                    this.onError(e instanceof AppError ? e.code : 'gateway_event_error');
                    if (isProtocolError) {
                        forceClose(4000, 'gateway_protocol_error');
                    }
                });
            });

            ws.addEventListener('error', () => {
                forceClose();
            });

            ws.addEventListener('close', e => {
                const code = typeof (e as CloseEvent).code === 'number' ? (e as CloseEvent).code : null;
                finish(code);
            });
        });
    }
}
