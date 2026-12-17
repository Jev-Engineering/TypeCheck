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
