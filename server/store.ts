import type { DurableStore } from './durable.js';
import type { AnalyticsStore } from '../shared/analytics.js';
import type { RecordBase, Kind, Settings, Job, ImageMessage, Session, Evaluation } from '../shared/domain.js';
export interface SettingsVersion {
    value: Settings;
    revision: number;
}
export interface Usage {
    day: string;
    calls: number;
    inputTokens: number;
}
export interface ActionRecord {
    guildId: string;
    messageId: string;
    slot: string;
    action: string;
    status: string;
    detail: string;
    createdAt: string;
}
export type LogKind = 'events' | 'evaluations' | 'audit' | 'actions';
// Log pages are newest first by createdAt, then by key descending: the record id, or
// `messageId:slot` for the action ledger. A cursor without a key keeps the older strict
// `createdAt < before` boundary.
export interface LogCursor { before: string; beforeId: string | null }
export interface LogSummary { evaluations: number; events: number; successful: number }
// LIMIT values are inlined, so clamp them to a safe integer range.
export const pageSize = (n: number) => Math.min(1000, Math.max(1, Math.floor(n) || 1));
export const logKey = (row: RecordBase | ActionRecord) => 'slot' in row ? row.messageId + ':' + row.slot : row.id;
export interface Store {
    readonly analytics: AnalyticsStore;
    readonly durable: DurableStore;
    defer(id: string, until: number): Promise<void>;
    getSettings(guild: string): Promise<SettingsVersion>;
    putSettings(guild: string, value: Settings, revision: number): Promise<void>;
    guilds(): Promise<string[]>;
    all<T extends RecordBase>(kind: Kind, guild: string): Promise<T[]>;
    // The first `limit` rows in all() order, without reading the rest.
    latest<T extends RecordBase>(kind: Kind, guild: string, limit: number): Promise<T[]>;
    logPage(kind: LogKind, guild: string, limit: number, cursor: LogCursor | null): Promise<(RecordBase | ActionRecord)[]>;
    logCount(kind: LogKind, guild: string): Promise<number>;
    logSummary(guild: string): Promise<LogSummary>;
    get<T extends RecordBase>(kind: Kind, guild: string, id: string): Promise<T | null>;
    put<T extends RecordBase>(kind: Kind, record: T, expectedRevision: number): Promise<void>;
    remove(kind: Kind, guild: string, id: string, revision: number): Promise<void>;
    withGuild<T>(guild: string, work: (store: Store) => Promise<T>): Promise<T>;
    messageEvaluations(guild: string, message: string): Promise<Evaluation[]>;
    enqueue(message: ImageMessage): Promise<boolean>;
    claim(): Promise<Job | null>;
    finish(id: string, error: string | null): Promise<void>;
    seen(guild: string, message: string, attachment: string): Promise<boolean>;
    markSeen(guild: string, message: string, attachment: string): Promise<void>;
    beginAction(row: ActionRecord): Promise<boolean>;
    finishAction(guild: string, message: string, slot: string, status: string, detail: string): Promise<void>;
    actions(guild: string): Promise<ActionRecord[]>;
    reserveCall(guild: string, limit: number, day?: string): Promise<void>;
    addTokens(guild: string, tokens: number, day?: string): Promise<void>;
    usage(guild: string): Promise<Usage>;
    createNonce(hash: string, origin: string): Promise<void>;
    consumeNonce(hash: string, origin: string): Promise<boolean>;
    createSession(hash: string, session: Session): Promise<void>;
    session(hash: string): Promise<Session | null>;
    deleteSession(hash: string): Promise<void>;
    maintenance(): Promise<void>;
}
// One page of a log list. Without `q` it is one LIMIT query. With `q`, each record's JSON is
// matched here, in batches; with no index on createdAt every batch query reads the guild's rows,
// so one request reads at most `scan` rows. When it stops there, `next` points at the last row
// read, not the last match, so a page can hold fewer than `page` items (even none) and still
// have a `next` cursor; the client keeps paging until `next` is null.
export const LOG_LIMITS = { page: 100, batch: 1000, scan: 5000 };
export async function logSearchPage(store: Pick<Store, 'logPage'>, kind: LogKind, guild: string, q: string, cursor: LogCursor | null, limits = LOG_LIMITS): Promise<{ items: (RecordBase | ActionRecord)[]; next: LogCursor | null }> {
    const found: (RecordBase | ActionRecord)[] = [];
    let scanned = 0, position = cursor;
    for (;;) {
        const size = q ? Math.min(limits.batch, limits.scan - scanned) : limits.page + 1;
        const rows = await store.logPage(kind, guild, size, position);
        scanned += rows.length;
        for (const r of rows) if (!q || JSON.stringify(r).toLowerCase().includes(q)) found.push(r);
        if (found.length > limits.page) {
            const items = found.slice(0, limits.page), last = items.at(-1)!;
            return { items, next: { before: last.createdAt, beforeId: logKey(last) } };
        }
        if (rows.length < size) return { items: found, next: null };
        const last = rows.at(-1)!;
        position = { before: last.createdAt, beforeId: logKey(last) };
        if (scanned >= limits.scan) return { items: found, next: position };
    }
}
