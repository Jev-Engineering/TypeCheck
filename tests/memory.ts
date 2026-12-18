import { MemoryDurable } from '../server/durable.js';
import { MemoryAnalytics } from './memory-analytics.js';
import { randomUUID } from 'node:crypto';
import { assert, DEFAULT_SETTINGS, type Settings, type Kind, type RecordBase, type Job, type ImageMessage, type Session, type ReferenceImage, type Rule, type Evaluation, type ModerationEvent } from '../shared/domain.js';
import { digest } from '../server/security.js';
import { JOB_LEASE_MS, type Store, type SettingsVersion, type Usage, type ActionRecord, type PageQuery, type PageResult, type DashboardSummary } from '../server/store.js';
import { parsePageLimit, parsePageCursor, parseRecordCursorId, parseActionCursorId, TERMINAL_SCAN_STATUSES } from '../server/sql-store.js';

const clone = <T>(v: T): T => structuredClone(v);
const DISCORD_EPOCH = 1420070400000n;
const SNOWFLAKE_RE = /^[0-9]{1,22}$/;

export class MemoryStore implements Store {
    readonly durable = new MemoryDurable();
    now: () => number = Date.now;
    jobLeaseMs: number = JOB_LEASE_MS;
    async defer(id: string, until: number) { const j = this.state.jobs.get(id); if (j) { j.status = 'queued'; this.state.jobUpdatedAt.set(id, this.now()); } await this.durable.change('job:' + id, { id: 'job:' + id, guild: null, kind: 'delay', due: until, data: {} }, r => { r.due = until; }); }
    readonly analytics: MemoryAnalytics = new MemoryAnalytics(this, (g, n, day) => {
        const u = clone(this.state.usage.get(g + ':' + day) ?? { day, calls: 0, inputTokens: 0 });
        u.inputTokens += n;
        this.state.usage.set(g + ':' + u.day, u);
    });
    private state = {
        settings: new Map<string, SettingsVersion>(),
        records: new Map<string, RecordBase>(),
        jobs: new Map<string, Job>(),
        jobUpdatedAt: new Map<string, number>(),
        seen: new Set<string>(),
        actions: new Map<string, ActionRecord>(),
        usage: new Map<string, Usage>(),
        nonces: new Map<string, { origin: string; expires: number }>(),
        sessions: new Map<string, Session>(),
    };
    private tail: Promise<unknown> = Promise.resolve();
    async getSettings(g: string) {
        if (!this.state.settings.has(g))
            this.state.settings.set(g, { value: clone(DEFAULT_SETTINGS), revision: 1 });
        return clone(this.state.settings.get(g)!);
    }
    async putSettings(g: string, value: Settings, revision: number) {
        const old = await this.getSettings(g);
        assert(old.revision === revision, 'revision_conflict', 409);
        this.state.settings.set(g, { value: clone(value), revision: revision + 1 });
    }
    async guilds() { return [...this.state.settings.keys()]; }
    async all<T extends RecordBase>(k: Kind, g: string): Promise<T[]> {
        return clone(
            [...this.state.records]
                .filter(([key]) => key.startsWith(g + ':' + k + ':'))
                .map(([, r]) => r as T)
                .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)),
        );
    }
    async get<T extends RecordBase>(k: Kind, g: string, id: string): Promise<T | null> {
        return clone(this.state.records.get(`${g}:${k}:${id}`) as T ?? null);
    }
    async put<T extends RecordBase>(k: Kind, r: T, revision: number) {
        const old = await this.get(k, r.guildId, r.id);
        assert((old?.revision ?? 0) === revision && r.revision === revision + 1, 'revision_conflict', 409);
        const d = r as T & { groupId?: string | null; referenceId?: string | null };
        if (d.groupId)
            assert(await this.get('groups', r.guildId, d.groupId), 'reference_in_use_or_wrong_guild', 409);
        if (d.referenceId)
            assert(await this.get('images', r.guildId, d.referenceId), 'reference_in_use_or_wrong_guild', 409);
        this.state.records.set(`${r.guildId}:${k}:${r.id}`, clone(r));
    }
    async remove(k: Kind, g: string, id: string, revision: number) {
        const old = await this.get(k, g, id);
        assert(old?.revision === revision, 'revision_conflict', 409);
        if (k === 'images')
            assert(!(await this.all<Rule>('rules', g)).some(r => r.referenceId === id), 'record_in_use', 409);
        if (k === 'groups')
            assert(!(await this.all<ReferenceImage>('images', g)).some(r => r.groupId === id) && !(await this.all<Rule>('rules', g)).some(r => r.groupId === id), 'record_in_use', 409);
        this.state.records.delete(`${g}:${k}:${id}`);
    }
    async withGuild<T>(_g: string, work: (s: Store) => Promise<T>): Promise<T> {
        const run = async () => {
            const before = clone(this.state), records = clone(this.analytics.records), history = clone(this.analytics.history), durableRows = clone(this.durable.rows);
            try {
                return await work(this);
            } catch (e) {
                this.state = before; this.analytics.records = records; this.analytics.history = history; this.durable.rows = durableRows;
                throw e;
            }
        };
        const result = this.tail.then(run, run);
        this.tail = result.catch(() => { });
        return result;
    }
    async messageEvaluations(guild: string, message: string) {
        return (await this.all<Evaluation>('evaluations', guild))
            .filter(e => e.messageId === message)
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
            .slice(0, 256);
    }
    async dashboardSummary(guild: string): Promise<DashboardSummary> {
        const images = await this.all<ReferenceImage>('images', guild);
        const rules = await this.all<Rule>('rules', guild);
        const evaluations = await this.all<Evaluation>('evaluations', guild);
        const events = (await this.all<ModerationEvent>('events', guild))
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id));
        const successful = events.filter(e => e.actual.includes(':success')).length;
        return {
            counts: {
                images: images.filter(i => i.enabled).length,
                rules: rules.filter(r => r.enabled).length,
                evaluations: evaluations.length,
                events: events.length,
                successful,
                suppressedOrFailed: events.length - successful,
            },
            recent: events.slice(0, 10),
        };
    }
    async pageRecords<T extends RecordBase>(
        kind: 'events' | 'evaluations' | 'audit',
        guild: string,
        query?: PageQuery,
    ): Promise<PageResult<T>> {
        assert(kind === 'events' || kind === 'evaluations' || kind === 'audit', 'invalid_record_kind');
        const limit = parsePageLimit(query?.limit);
        const { before, beforeId } = parsePageCursor(query);
        const validBeforeId = beforeId ? parseRecordCursorId(beforeId) : undefined;
        const q = (query?.q ?? '').slice(0, 160).toLowerCase();
        const retained = (await this.all<T>(kind, guild))
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id));
        const filtered = retained.filter(r => {
            if (before) {
                if (validBeforeId) {
                    if (!(r.updatedAt < before || (r.updatedAt === before && r.id < validBeforeId))) return false;
                } else if (!(r.updatedAt < before)) {
                    return false;
                }
            }
            if (q && !JSON.stringify(r).toLowerCase().includes(q)) return false;
            return true;
        });
        const items = filtered.slice(0, limit);
        const last = items.at(-1);
        const hasMore = filtered.length > limit;
        return {
            items,
            nextBefore: hasMore && last ? last.updatedAt : null,
            nextBeforeId: hasMore && last ? last.id : null,
            totalRetained: retained.length,
        };
    }
    async pageActions(guild: string, query?: PageQuery): Promise<PageResult<ActionRecord>> {
        const limit = parsePageLimit(query?.limit);
        const { before, beforeId } = parsePageCursor(query);
        const cursorParts = beforeId ? parseActionCursorId(beforeId) : undefined;
        const q = (query?.q ?? '').slice(0, 160).toLowerCase();
        const retained = (await this.actions(guild))
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.messageId.localeCompare(a.messageId) || b.slot.localeCompare(a.slot));
        const filtered = retained.filter(r => {
            if (before) {
                if (cursorParts) {
                    const [beforeMsgId, beforeSlot] = cursorParts;
                    const older = r.createdAt < before ||
                        (r.createdAt === before && (r.messageId < beforeMsgId || (r.messageId === beforeMsgId && r.slot < beforeSlot)));
                    if (!older) return false;
                } else if (!(r.createdAt < before)) {
                    return false;
                }
            }
            if (q && !JSON.stringify(r).toLowerCase().includes(q)) return false;
            return true;
        });
        const items = filtered.slice(0, limit);
        const last = items.at(-1);
        const hasMore = filtered.length > limit;
        return {
            items,
            nextBefore: hasMore && last ? last.createdAt : null,
            nextBeforeId: hasMore && last ? `${last.messageId}:${last.slot}` : null,
            totalRetained: retained.length,
        };
    }
    async enqueue(message: ImageMessage) {
        await this.getSettings(message.guildId);
        const signature = digest(
            message.attachments.map(a => a.id).sort().join(',')
            + (message.textDigest ? ':' + message.textDigest : '')
            + (message.embedDigest ? ':e:' + message.embedDigest : '')
            + (message.replyDigest ? ':r:' + message.replyDigest : ''),
        );
        if ([...this.state.jobs.values()].some(j => j.guildId === message.guildId && j.message.messageId === message.messageId && j.signature === signature))
            return false;
        const active = [...this.state.jobs.values()].filter(j => j.guildId === message.guildId && (j.status === 'queued' || j.status === 'processing')).length;
        assert(active < 1000, 'guild_queue_limit', 429);
        const now = this.now();
        const { content: _content, embeds: _embeds, repliedTo: _repliedTo, ...persistedMessage } = message;
        const job: Job = { id: randomUUID(), guildId: message.guildId, message: clone(persistedMessage), signature, status: 'queued', error: null, createdAt: new Date(now).toISOString() };
        this.state.jobs.set(job.id, job);
        this.state.jobUpdatedAt.set(job.id, now);
        return true;
    }
    async claim() {
        const now = this.now();
        const job = [...this.state.jobs.values()].find(j =>
            (j.status === 'queued' || (j.status === 'processing' && (this.state.jobUpdatedAt.get(j.id) ?? Date.parse(j.createdAt)) < now - this.jobLeaseMs))
            && (this.durable.rows.get('job:' + j.id)?.due ?? 0) <= now
        );
        if (job) {
            job.status = 'processing';
            this.state.jobUpdatedAt.set(job.id, now);
        }
        return job ? clone(job) : null;
    }
    async finish(id: string, error: string | null) { const j = this.state.jobs.get(id)!; j.status = error ? 'failed' : 'done'; j.error = error; this.state.jobUpdatedAt.set(id, this.now()); }
    async seen(g: string, m: string, a: string) { return this.state.seen.has(`${g}:${m}:${a}`); }
    async markSeen(g: string, m: string, a: string) { this.state.seen.add(`${g}:${m}:${a}`); }
    async beginAction(r: ActionRecord) {
        const key = `${r.guildId}:${r.messageId}:${r.slot}`;
        if (this.state.actions.has(key)) return false;
        this.state.actions.set(key, clone(r));
        return true;
    }
    async finishAction(g: string, m: string, slot: string, status: string, detail: string) {
        const old = this.state.actions.get(`${g}:${m}:${slot}`)!;
        old.status = status; old.detail = detail;
    }
    async actions(g: string) {
        return clone(
            [...this.state.actions.values()]
                .filter(r => r.guildId === g)
                .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.messageId.localeCompare(a.messageId) || b.slot.localeCompare(a.slot)),
        );
    }
    async reserveCall(g: string, limit: number, day = new Date().toISOString().slice(0, 10)) {
        const u = clone(this.state.usage.get(g + ':' + day) ?? { day, calls: 0, inputTokens: 0 });
        assert(u.calls < limit, 'daily_jev_call_budget_exhausted', 429);
        u.calls++;
        this.state.usage.set(g + ':' + u.day, u);
    }
    async usage(g: string): Promise<Usage> {
        return clone(this.state.usage.get(g + ':' + new Date().toISOString().slice(0, 10)) ?? { day: new Date().toISOString().slice(0, 10), calls: 0, inputTokens: 0 });
    }
    async createNonce(hash: string, origin: string) { this.state.nonces.set(hash, { origin, expires: Date.now() + 300000 }); }
    async consumeNonce(hash: string, origin: string) {
        const v = this.state.nonces.get(hash);
        if (v?.origin !== origin || v.expires < Date.now()) return false;
        this.state.nonces.delete(hash);
        return true;
    }
    async createSession(hash: string, s: Session) { this.state.sessions.set(hash, clone(s)); }
    async session(hash: string) { const s = this.state.sessions.get(hash); return s && s.expiresAt > Date.now() ? clone(s) : null; }
    async deleteSession(hash: string) { this.state.sessions.delete(hash); }
    async maintenance() {
        const now = Date.now();
        const cutoff = new Date(now - 100 * 86400000).toISOString().slice(0, 10);
        for (const [key, a] of this.analytics.records) if (a.startedAt.slice(0, 10) < cutoff) this.analytics.records.delete(key);
        for (const [key, u] of this.state.usage) if (u.day < new Date(now - 400 * 86400000).toISOString().slice(0, 10)) this.state.usage.delete(key);
        for (const [k, n] of this.state.nonces) if (n.expires < now) this.state.nonces.delete(k);
        for (const [k, s] of this.state.sessions) if (s.expiresAt < now) this.state.sessions.delete(k);

        const retentionCutoffMs = (guild: string) => {
            const days = this.state.settings.get(guild)?.value.logRetentionDays ?? DEFAULT_SETTINGS.logRetentionDays;
            return now - days * 86400000;
        };

        for (const [key, r] of this.state.records) {
            const [, kind] = key.split(':');
            if (kind && ['evaluations', 'events', 'audit', 'calibrations'].includes(kind)) {
                if (Date.parse(r.updatedAt) < retentionCutoffMs(r.guildId)) this.state.records.delete(key);
            }
        }

        for (const [key, a] of this.state.actions) {
            if (Date.parse(a.createdAt) < retentionCutoffMs(a.guildId)) this.state.actions.delete(key);
        }

        const activeJobs = new Set(
            [...this.state.jobs.values()]
                .filter(j => j.status === 'queued' || j.status === 'processing')
                .map(j => `${j.guildId}:${j.message.messageId}`),
        );
        for (const entry of [...this.state.seen]) {
            const [guild, messageId] = entry.split(':');
            if (!guild || !messageId || !SNOWFLAKE_RE.test(messageId)) continue;
            if (activeJobs.has(`${guild}:${messageId}`)) continue;
            const cutoffMs = retentionCutoffMs(guild);
            const cutoffSnowflake = (BigInt(Math.floor(cutoffMs)) - DISCORD_EPOCH) << 22n;
            if (BigInt(messageId) < cutoffSnowflake) this.state.seen.delete(entry);
        }

        for (const [id, row] of this.durable.rows) {
            if (!row.guild) continue;
            if (row.kind === 'scan' && !(TERMINAL_SCAN_STATUSES as readonly string[]).includes(String(row.data?.status ?? ''))) {
                continue;
            }
            const createdAt = typeof row.data?.createdAt === 'string' ? Date.parse(row.data.createdAt) : Number.NaN;
            if (Number.isFinite(createdAt) && createdAt < retentionCutoffMs(row.guild)) {
                this.durable.rows.delete(id);
            }
        }
    }
}
