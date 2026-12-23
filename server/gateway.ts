import { AppError, snowflake } from '../shared/domain.js';
import { DiscordRest, parseDiscordMessage } from './discord.js';
import type { ImageMessage } from '../shared/domain.js';

export const DEFAULT_HELLO_TIMEOUT_MS = 20_000;
export const DEFAULT_CLOSE_TIMEOUT_MS = 5_000;
export const DEFAULT_MAX_CONCURRENT_EVENTS = 16;
export const DEFAULT_MAX_QUEUED_EVENTS = 256;
export const DEFAULT_INVALID_RESET_AFTER_MS = 60_000;
export const DEFAULT_IDENTIFY_INTERVAL_MS = 5_500;
export const DEFAULT_LOSS_WINDOW_MS = 10_000;
export const DEFAULT_MAX_LOSS_GUILDS = 64;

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

export type GatewaySessionLossReason = 'invalidated' | 'closed' | 'resume_failed' | 'not_resumable';

// Message events that were never moderated. Reports carry codes, counts and a guild ID only:
// never message content, tokens, or channel, message and member IDs.
export type GatewayLoss =
    // Arrived while the event queue was full. Reported once per window and guild, not once per event;
    // `guild` is absent for guilds past the per-window cap.
    | { code: 'gateway_events_dropped'; count: number; guild?: string }
    // Received, but stop() came before they reached ingestion.
    | { code: 'gateway_events_discarded'; count: number }
    // Discord will not replay what it sent while disconnected, so the number of missed events is unknown.
    | { code: 'gateway_session_lost'; reason: GatewaySessionLossReason; close?: number };

// Totals since construction. Each received event ends in exactly one of the next five:
// received = delivered + ignored + failed + dropped + discarded + still queued or running.
export interface GatewayCounters {
    received: number;
    delivered: number;
    ignored: number;
    failed: number;
    dropped: number;
    discarded: number;
    sessionsLost: number;
}

interface PendingEvent {
    task: (event: PendingEvent) => Promise<'delivered' | 'ignored'>;
    // Set once ingestion has the event; from then on stop() no longer discards it and run() waits for it.
    handedOver: boolean;
    // Resolves after the outcome has been counted, and never rejects.
    settled: Promise<unknown>;
}

export interface GatewayOptions {
    helloTimeoutMs?: number;
    closeTimeoutMs?: number;
    maxConcurrentEvents?: number;
    maxQueuedEvents?: number;
    invalidResetAfterMs?: number;
    identifyIntervalMs?: number;
    invalidSessionDelayMs?: () => number;
    backoffMs?: (attempt: number) => number;
    lossWindowMs?: number;
    maxLossGuilds?: number;
    // Receives aggregated loss reports. Without it, each dropped event calls onError with
    // 'gateway_event_queue_full' and the other losses are visible in `counters` only.
    onLoss?: (loss: GatewayLoss) => void;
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
    private activeEvents = new Set<PendingEvent>();
    private eventQueue: PendingEvent[] = [];
    // True from READY/RESUMED until that session ends without a replay, so each gap is reported once.
    private sessionEstablished = false;
    // Guild ID ('' when invalid or past the cap) -> events dropped in the current window.
    private droppedByGuild = new Map<string, number>();
    private lossTimer: ReturnType<typeof setTimeout> | undefined;
    private readonly totals: GatewayCounters = {
        received: 0,
        delivered: 0,
        ignored: 0,
        failed: 0,
        dropped: 0,
        discarded: 0,
        sessionsLost: 0,
    };

    private readonly helloTimeoutMs: number;
    private readonly closeTimeoutMs: number;
    private readonly maxConcurrentEvents: number;
    private readonly maxQueuedEvents: number;
    private readonly invalidResetAfterMs: number;
    private readonly identifyIntervalMs: number;
    private readonly invalidSessionDelayMs: () => number;
    private readonly backoffMs: (attempt: number) => number;
    private readonly lossWindowMs: number;
    private readonly maxLossGuilds: number;
    private readonly onLoss: ((loss: GatewayLoss) => void) | undefined;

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
        this.lossWindowMs = options?.lossWindowMs ?? DEFAULT_LOSS_WINDOW_MS;
        this.maxLossGuilds = Math.max(0, Math.floor(options?.maxLossGuilds ?? DEFAULT_MAX_LOSS_GUILDS));
        this.onLoss = options?.onLoss;
    }

    get counters(): Readonly<GatewayCounters> {
        return { ...this.totals };
    }

    stop() {
        this.stopping = true;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = undefined;
        }
        for (const cancel of [...this.waiters]) cancel();
        this.waiters.clear();
        if (this.forceCloseSocket) {
            this.forceCloseSocket(1000);
        } else {
            this.socket?.close(1000);
        }
        this.rest.online = false;
        this.reportDropped();
        this.discardPending();
    }

    private clearSession() {
        this.sessionId = null;
        this.sequence = null;
        this.resumeURL = null;
    }

    private loseSession(reason: GatewaySessionLossReason, close?: number | null) {
        this.clearSession();
        if (!this.sessionEstablished || this.stopping) return;
        this.sessionEstablished = false;
        this.totals.sessionsLost++;
        this.reportLoss({ code: 'gateway_session_lost', reason, ...(typeof close === 'number' ? { close } : {}) });
    }

    // Called while closing sockets and stopping, so a failing sink must not interrupt either.
    private reportLoss(loss: GatewayLoss) {
        try {
            this.onLoss?.(loss);
        } catch {
            this.onError('gateway_loss_report_failed');
        }
    }

    private dropEvent(guildId: unknown) {
        this.totals.dropped++;
        if (!this.onLoss) {
            this.onError('gateway_event_queue_full');
            return;
        }
        let guild = snowflake(guildId) ? guildId : '';
        if (guild && !this.droppedByGuild.has(guild)) {
            const named = this.droppedByGuild.size - (this.droppedByGuild.has('') ? 1 : 0);
            if (named >= this.maxLossGuilds) guild = '';
        }
        this.droppedByGuild.set(guild, (this.droppedByGuild.get(guild) ?? 0) + 1);
        if (!this.lossTimer) {
            this.lossTimer = setTimeout(() => this.reportDropped(), this.lossWindowMs);
            this.lossTimer.unref?.();
        }
    }

    private reportDropped() {
        clearTimeout(this.lossTimer);
        this.lossTimer = undefined;
        const dropped = [...this.droppedByGuild];
        this.droppedByGuild.clear();
        for (const [guild, count] of dropped)
            this.reportLoss({ code: 'gateway_events_dropped', count, ...(guild ? { guild } : {}) });
    }

    // run() still waits for events that ingestion already has; everything before that point is given up
    // here, so the count is final when stop() returns.
    private discardPending() {
        let count = this.eventQueue.length;
        this.eventQueue.length = 0;
        for (const event of this.activeEvents) {
            if (event.handedOver) continue;
            this.activeEvents.delete(event);
            count++;
        }
        if (count === 0) return;
        this.totals.discarded += count;
        this.reportLoss({ code: 'gateway_events_discarded', count });
    }

    // After stop(), resolves only once every event that ingestion already has is settled, so the caller can
    // release leadership and close the database behind it. There is no time limit here: the shutdown hard
    // stop bounds an ingestion that never ends. Discarded events are not waited for, and a fatal error
    // returns at once so that the loss of the controller is acted on without delay.
    async run() {
        await this.stayConnected();
        if (this.stopping) await Promise.all([...this.activeEvents].map(event => event.settled));
    }

    private async stayConnected() {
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
                    this.loseSession('resume_failed');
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

    private enqueueEvent(guildId: unknown, task: PendingEvent['task']) {
        if (this.stopping) return;
        this.totals.received++;
        const event: PendingEvent = { task, handedOver: false, settled: Promise.resolve() };
        if (this.activeEvents.size < this.maxConcurrentEvents) {
            this.runEvent(event);
            return;
        }
        if (this.eventQueue.length >= this.maxQueuedEvents) {
            this.dropEvent(guildId);
            return;
        }
        this.eventQueue.push(event);
    }

    private runEvent(event: PendingEvent) {
        this.activeEvents.add(event);
        // stop() removes an event from activeEvents when it discards it; its late outcome is not counted again.
        const outcome = event.task(event).then(
            result => {
                if (this.activeEvents.delete(event)) this.totals[result]++;
            },
            e => {
                if (!this.activeEvents.delete(event)) return;
                this.totals.failed++;
                this.onError(e instanceof AppError ? e.code : 'gateway_event_error');
            },
        ).finally(() => {
            const next = this.stopping ? undefined : this.eventQueue.shift();
            if (next) this.runEvent(next);
        });
        event.settled = Promise.allSettled([outcome]);
    }

    private async handleMessageEvent(
        event: PendingEvent,
        eventType: 'MESSAGE_CREATE' | 'MESSAGE_UPDATE',
        data: Record<string, unknown>,
    ): Promise<'delivered' | 'ignored'> {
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
                return 'ignored';
            }
            if (this.stopping) return 'ignored';
            m = await this.rest.currentMessage(data.channel_id, data.id);
        }
        if (this.stopping || m.userId === this.rest.botId) return 'ignored';
        event.handedOver = true;
        await this.onMessage(m);
        return 'delivered';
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
                if (closeCode !== null && FATAL_CLOSE_CODES.has(closeCode)) {
                    // The fatal code itself is reported, and nothing is received until an operator acts.
                    this.clearSession();
                    this.sessionEstablished = false;
                    reject(new AppError(`gateway_fatal_${closeCode}`));
                    return;
                }
                if (closeCode !== null && [4007, 4009].includes(closeCode)) {
                    this.loseSession('closed', closeCode);
                } else if (attemptingResume && !readyOrResumed && !this.stopping) {
                    this.loseSession('resume_failed', closeCode);
                } else if (readyOrResumed && this.sessionId === null) {
                    // READY without a usable session ID, so there is nothing to resume.
                    this.loseSession('not_resumable', closeCode);
                }
                resolve();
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
                            this.loseSession('invalidated');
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
                            this.sessionEstablished = true;
                            this.lastSessionOnline = true;
                            this.rest.online = true;
                        } else if (p.t === 'RESUMED') {
                            readyOrResumed = true;
                            this.sessionEstablished = true;
                            this.lastSessionOnline = true;
                            this.rest.online = true;
                        } else if ((p.t === 'MESSAGE_CREATE' || p.t === 'MESSAGE_UPDATE') && p.d && typeof p.d === 'object' && p.d.guild_id) {
                            const eventType = p.t as 'MESSAGE_CREATE' | 'MESSAGE_UPDATE';
                            const payload = p.d as Record<string, unknown>;
                            this.enqueueEvent(payload.guild_id, event => this.handleMessageEvent(event, eventType, payload));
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
