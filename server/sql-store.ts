import { SqlDurable } from './durable.js';
import { SqlAnalytics } from './usage-sql.js';
import { randomUUID } from 'node:crypto';
import {
    storedSettings,
    storedRecord,
    DEFAULT_SETTINGS,
    AppError,
    assert,
    type RecordBase,
    type Kind,
    type Settings,
    type ImageMessage,
    type Job,
    type Session,
    type Evaluation,
    type ModerationEvent,
} from '../shared/domain.js';
import { digest } from './security.js';
import type { Store, SettingsVersion, Usage, ActionRecord, PageQuery, PageResult, DashboardSummary } from './store.js';

export interface QueryResult {
    rows: any[];
    rowCount: number | null;
}
export interface QueryOptions {
    timeoutMs?: number;
}
export interface SqlClient {
    query(sql: string, values?: unknown[], options?: QueryOptions): Promise<QueryResult>;
    release?(err?: Error | boolean): void;
    destroy?(): void;
    on?(event: string, listener: (...args: any[]) => void): unknown;
    removeListener?(event: string, listener: (...args: any[]) => void): unknown;
}
export interface SqlPool extends SqlClient {
    connect(): Promise<SqlClient>;
    end(): Promise<void>;
}

export const TABLES: Record<Kind, string> = {
    definitions: 'pack_definitions',
    packs: 'moderation_packs',
    groups: 'image_groups',
    images: 'reference_images',
    rules: 'moderation_rules',
    grants: 'role_grants',
    credentials: 'guild_credentials',
    calibrations: 'calibration_trials',
    evaluations: 'image_evaluations',
    events: 'moderation_events',
    audit: 'audit_events',
};

export const TERMINAL_SCAN_STATUSES = ['completed', 'completed_with_gaps', 'cancelled', 'failed'] as const;
const ACTION_SLOTS = ['delete', 'user', 'dm', 'log'] as const;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_CURSOR_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;

/** Options for long keyset walks such as the CSV export. Stores without support may ignore them. */
export interface LogPageQuery extends PageQuery {
    /**
     * `false` skips the COUNT(*) over every retained row, so a walk of many pages does not repeat it.
     * `totalRetained` is then NaN, never a guess.
     */
    countTotal?: boolean;
}

export function parsePageLimit(limit?: number): number {
    if (limit === undefined) return 100;
    assert(typeof limit === 'number' && Number.isFinite(limit), 'invalid_page_limit');
    return Math.min(100, Math.max(1, Math.floor(limit)));
}

export function parsePageCursor(query?: PageQuery): { before?: string; beforeId?: string } {
    const before = query?.before;
    const beforeId = query?.beforeId;
    if (beforeId !== undefined && beforeId !== '') {
        assert(typeof before === 'string' && before.length > 0, 'invalid_cursor');
    }
    if (before !== undefined && before !== '') {
        assert(typeof before === 'string' && ISO_CURSOR_RE.test(before) && Number.isFinite(Date.parse(before)), 'invalid_cursor');
        // Date.parse rolls 30 February over to March, and no engine stores year 0: refuse both here, not in SQL.
        assert(!before.startsWith('0000') && new Date(before).toISOString().startsWith(before.slice(0, 19)), 'invalid_cursor');
        return { before, beforeId: beforeId && beforeId.length > 0 ? beforeId : undefined };
    }
    return {};
}

export function parseRecordCursorId(beforeId: string): string {
    assert(UUID_RE.test(beforeId), 'invalid_cursor');
    return beforeId;
}

export function parseActionCursorId(beforeId: string): [string, string] {
    const parts = beforeId.split(':');
    assert(
        parts.length === 2 &&
        parts[0]!.length > 0 &&
        parts[0]!.length <= 64 &&
        (ACTION_SLOTS as readonly string[]).includes(parts[1]!),
        'invalid_cursor',
    );
    return [parts[0]!, parts[1]!];
}

function toMySqlDateTime(iso: string): string {
    return new Date(iso).toISOString().replace('T', ' ').slice(0, 23);
}

/** Shared dialect-aware SQL repository base extended by PostgresStore and MySqlStore. */
export abstract class SqlStore<TPool extends SqlPool = SqlPool> implements Store {
    constructor(
        readonly pool: TPool,
        protected readonly kind: 'postgres' | 'mysql',
        protected connection?: SqlClient,
        protected defaultModel = DEFAULT_SETTINGS.model,
    ) {}

    get durable() {
        return new SqlDurable(this.pool, this.kind === 'mysql', this.connection);
    }

    get analytics(): SqlAnalytics {
        return new SqlAnalytics(this, (sql, values) => this.rawQuery(sql, values), this.kind);
    }

    protected rawQuery(sql: string, values?: unknown[], options?: QueryOptions): Promise<QueryResult> {
        return (this.connection ?? this.pool).query(sql, values, options);
    }

    protected query(sql: string, values?: unknown[], options?: QueryOptions): Promise<QueryResult> {
        if (this.kind === 'postgres') {
            let n = 0;
            sql = sql.replace(/\?/g, () => `$${++n}`);
        }
        return this.rawQuery(sql, values, options);
    }

    protected jsonParam(value: unknown): unknown {
        return this.kind === 'mysql' ? JSON.stringify(value) : value;
    }

    protected parseJson<T>(value: unknown): T {
        return (typeof value === 'string' ? JSON.parse(value) : value) as T;
    }

    protected toIso(value: unknown): string {
        return value instanceof Date ? value.toISOString() : String(value);
    }

    protected get nowExpr(): string {
        return this.kind === 'postgres' ? 'now()' : 'NOW(3)';
    }

    protected async runInTx<T>(work: (c: SqlClient) => Promise<T>, beforeBegin?: (c: SqlClient) => Promise<void>): Promise<T> {
        const c = await this.pool.connect();
        let inTx = false;
        let rollbackErr: Error | undefined;
        try {
            if (beforeBegin) await beforeBegin(c);
            await c.query('BEGIN');
            inTx = true;
            const result = await work(c);
            await c.query('COMMIT');
            inTx = false;
            return result;
        } catch (e) {
            if (inTx) {
                try {
                    await c.query('ROLLBACK');
                } catch (rbErr) {
                    rollbackErr = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
                }
            }
            throw e;
        } finally {
            if (rollbackErr) {
                if (typeof c.destroy === 'function') c.destroy();
                else c.release?.(rollbackErr);
            } else {
                c.release?.();
            }
        }
    }

    private isDuplicateError(e: unknown): boolean {
        const code = (e as { code?: string } | null)?.code;
        return this.kind === 'postgres' ? code === '23505' : code === 'ER_DUP_ENTRY';
    }

    private isForeignKeyError(e: unknown): boolean {
        const code = (e as { code?: string } | null)?.code;
        return this.kind === 'postgres'
            ? code === '23503'
            : Boolean(code?.match(/^ER_(ROW_IS_REFERENCED_2|NO_REFERENCED_ROW_2)$/));
    }

    async defer(id: string, until: number) {
        await this.durable.change('job:' + id, { id: 'job:' + id, guild: null, kind: 'delay', due: until, data: {} }, r => { r.due = until; });
        await this.query(`UPDATE jobs SET status='queued',updated_at=${this.nowExpr} WHERE id=?`, [id]);
    }

    async getSettings(guild: string): Promise<SettingsVersion> {
        const existing = (await this.query('SELECT settings,revision FROM guilds WHERE id=?', [guild])).rows[0];
        if (existing) {
            return { value: storedSettings(this.parseJson(existing.settings)), revision: existing.revision };
        }
        const initial = { ...DEFAULT_SETTINGS, model: this.defaultModel };
        await this.query(
            this.kind === 'postgres'
                ? 'INSERT INTO guilds(id,settings) VALUES(?,?) ON CONFLICT DO NOTHING'
                : 'INSERT INTO guilds(id,settings) VALUES(?,?) ON DUPLICATE KEY UPDATE id=id',
            [guild, this.jsonParam(initial)],
        );
        const reselect = this.kind === 'mysql' && this.connection
            ? 'SELECT settings,revision FROM guilds WHERE id=? FOR SHARE'
            : 'SELECT settings,revision FROM guilds WHERE id=?';
        const r = (await this.query(reselect, [guild])).rows[0];
        return { value: storedSettings(this.parseJson(r.settings)), revision: r.revision };
    }

    async putSettings(guild: string, value: Settings, revision: number) {
        const r = await this.query(
            'UPDATE guilds SET settings=?,revision=revision+1 WHERE id=? AND revision=?',
            [this.jsonParam(value), guild, revision],
        );
        assert(r.rowCount === 1, 'revision_conflict', 409);
    }

    async guilds() {
        return (await this.query('SELECT id FROM guilds ORDER BY id')).rows.map(r => r.id as string);
    }

    async all<T extends RecordBase>(kind: Kind, guild: string): Promise<T[]> {
        return (await this.query(`SELECT data FROM ${TABLES[kind]} WHERE guild_id=? ORDER BY updated_at DESC,id`, [guild])).rows
            .map(r => storedRecord(kind, this.parseJson<T>(r.data)));
    }

    async get<T extends RecordBase>(kind: Kind, guild: string, id: string): Promise<T | null> {
        const r = (await this.query(`SELECT data FROM ${TABLES[kind]} WHERE guild_id=? AND id=?`, [guild, id])).rows[0];
        return r ? storedRecord(kind, this.parseJson<T>(r.data)) : null;
    }

    async put<T extends RecordBase>(kind: Kind, record: T, expected: number) {
        assert(record.revision === expected + 1, 'invalid_revision');
        const table = TABLES[kind];
        const data = record as T & { groupId?: string | null; referenceId?: string | null };
        const extraValues: unknown[] = [];
        let extraColumns = '', extraPlaceholders = '', extraSet = '';
        if (kind === 'images' || kind === 'rules') {
            extraValues.push(data.groupId ?? null);
            extraColumns += ',group_id';
            extraPlaceholders += ',?';
            extraSet += ',group_id=?';
        }
        if (kind === 'rules') {
            extraValues.push(data.referenceId ?? null);
            extraColumns += ',reference_id';
            extraPlaceholders += ',?';
            extraSet += ',reference_id=?';
        }
        try {
            if (expected === 0) {
                await this.query(
                    `INSERT INTO ${table}(guild_id,id,data,revision${extraColumns}) VALUES(?,?,?,?${extraPlaceholders})`,
                    [record.guildId, record.id, this.jsonParam(record), record.revision, ...extraValues],
                );
            } else {
                const r = await this.query(
                    `UPDATE ${table} SET data=?,revision=?,updated_at=${this.nowExpr}${extraSet} WHERE guild_id=? AND id=? AND revision=?`,
                    [this.jsonParam(record), record.revision, ...extraValues, record.guildId, record.id, expected],
                );
                assert(r.rowCount === 1, 'revision_conflict', 409);
            }
        } catch (e) {
            if (this.isDuplicateError(e)) throw new AppError('duplicate_record', 409);
            if (this.isForeignKeyError(e)) throw new AppError('reference_in_use_or_wrong_guild', 409);
            throw e;
        }
    }

    async remove(kind: Kind, guild: string, id: string, revision: number) {
        try {
            const r = await this.query(
                `DELETE FROM ${TABLES[kind]} WHERE guild_id=? AND id=? AND revision=?`,
                [guild, id, revision],
            );
            assert(r.rowCount === 1, 'revision_conflict', 409);
        } catch (e) {
            if (this.isForeignKeyError(e)) throw new AppError('record_in_use', 409);
            throw e;
        }
    }

    async messageEvaluations(guild: string, message: string): Promise<Evaluation[]> {
        const expr = this.kind === 'postgres'
            ? "data->>'messageId'=?"
            : "CAST(JSON_UNQUOTE(JSON_EXTRACT(data, '$.messageId')) AS CHAR(32)) COLLATE utf8mb4_bin=?";
        return (await this.query(
            `SELECT data FROM image_evaluations WHERE guild_id=? AND ${expr} ORDER BY updated_at DESC,id LIMIT 256`,
            [guild, message],
        )).rows.map(r => this.parseJson<Evaluation>(r.data));
    }

    async dashboardSummary(guild: string): Promise<DashboardSummary> {
        const enabledExpr = this.kind === 'postgres'
            ? "data->>'enabled'='true'"
            : "JSON_UNQUOTE(JSON_EXTRACT(data,'$.enabled'))='true'";
        const successExpr = this.kind === 'postgres'
            ? "STRPOS(COALESCE(data->>'actual',''),':success')>0"
            : "LOCATE(':success',COALESCE(JSON_UNQUOTE(JSON_EXTRACT(data,'$.actual')),''))>0";
        const countRow = (await this.query(
            `SELECT ` +
            `(SELECT COUNT(*) FROM reference_images WHERE guild_id=? AND ${enabledExpr}) AS images,` +
            `(SELECT COUNT(*) FROM moderation_rules WHERE guild_id=? AND ${enabledExpr}) AS rules,` +
            `(SELECT COUNT(*) FROM image_evaluations WHERE guild_id=?) AS evaluations,` +
            `COUNT(*) AS events,` +
            `COALESCE(SUM(CASE WHEN ${successExpr} THEN 1 ELSE 0 END),0) AS successful ` +
            `FROM moderation_events WHERE guild_id=?`,
            [guild, guild, guild, guild],
        )).rows[0] ?? {};
        const recentRows = (await this.query(
            'SELECT data FROM moderation_events WHERE guild_id=? ORDER BY updated_at DESC,id DESC LIMIT 10',
            [guild],
        )).rows;
        const events = Number(countRow.events ?? 0);
        const successful = Number(countRow.successful ?? 0);
        return {
            counts: {
                images: Number(countRow.images ?? 0),
                rules: Number(countRow.rules ?? 0),
                evaluations: Number(countRow.evaluations ?? 0),
                events,
                successful,
                suppressedOrFailed: events - successful,
            },
            recent: recentRows.map(r => storedRecord('events', this.parseJson<ModerationEvent>(r.data))),
        };
    }

    async pageRecords<T extends RecordBase>(
        kind: 'events' | 'evaluations' | 'audit',
        guild: string,
        query?: LogPageQuery,
    ): Promise<PageResult<T>> {
        assert(kind === 'events' || kind === 'evaluations' || kind === 'audit', 'invalid_record_kind');
        const table = TABLES[kind];
        const limit = parsePageLimit(query?.limit);
        const { before, beforeId } = parsePageCursor(query);
        const q = (query?.q ?? '').slice(0, 160).toLowerCase();

        let where = 'guild_id=?';
        const values: unknown[] = [guild];
        if (before) {
            const ts = this.kind === 'postgres' ? '?::timestamptz' : '?';
            const beforeVal = this.kind === 'postgres' ? before : toMySqlDateTime(before);
            if (beforeId) {
                const validId = parseRecordCursorId(beforeId);
                const idPlaceholder = this.kind === 'postgres' ? '?::uuid' : '?';
                // The tuple test alone cannot start an index range. The implied `updated_at<=` can, so a
                // later page does not read every newer row again. It never changes which rows match.
                where += ` AND updated_at<=${ts} AND (updated_at<${ts} OR (updated_at=${ts} AND id<${idPlaceholder}))`;
                values.push(beforeVal, beforeVal, beforeVal, validId);
            } else {
                where += ` AND updated_at<${ts}`;
                values.push(beforeVal);
            }
        }
        if (q) {
            where += this.kind === 'postgres'
                ? ' AND STRPOS(LOWER(data::text),?)>0'
                : ' AND INSTR(LOWER(CAST(data AS CHAR)),?)>0';
            values.push(q);
        }

        // Select the plain id: an `id::text AS id` alias would take over ORDER BY id and sort by the database
        // collation, while the cursor compares UUIDs. In some locales those orders differ, and pages then repeat or skip rows.
        const selectCols = this.kind === 'postgres'
            ? `id,data,to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at`
            : 'id,data,updated_at AS cursor_at';
        const select = async (condition: string, params: unknown[]) => (await this.query(
            `SELECT ${selectCols} FROM ${table} WHERE ${condition} ORDER BY updated_at DESC,id DESC LIMIT ${limit + 1}`,
            params,
        )).rows;
        const countTotal = query?.countTotal !== false;
        let rows: any[] | undefined;
        if (this.kind === 'mysql' && !countTotal && !q) {
            // MySQL has no incremental sort: with only (guild_id,updated_at) indexed it sorts every remaining
            // row for each page, so a whole walk would grow quadratically. Read this page's oldest timestamp
            // from the index first and sort only the rows from there up. If rows moved or were deleted between
            // the two reads, the window can come back short; then use the plain query, so no page ends early.
            const floor = (await this.query(
                `SELECT updated_at AS cursor_at FROM ${table} WHERE ${where} ORDER BY updated_at DESC LIMIT 1 OFFSET ${limit}`,
                values,
            )).rows[0];
            if (floor) {
                const page = await select(`${where} AND updated_at>=?`, [...values, toMySqlDateTime(this.toIso(floor.cursor_at))]);
                if (page.length > limit) rows = page;
            }
        }
        rows ??= await select(where, values);
        const totalRetained = countTotal
            ? Number((await this.query(`SELECT COUNT(*) AS n FROM ${table} WHERE guild_id=?`, [guild])).rows[0]?.n ?? 0)
            : Number.NaN;

        const hasMore = rows.length > limit;
        const slice = rows.slice(0, limit);
        const last = slice.at(-1);
        return {
            items: slice.map(r => storedRecord(kind, this.parseJson<T>(r.data))),
            nextBefore: hasMore && last ? this.toIso(last.cursor_at) : null,
            nextBeforeId: hasMore && last ? String(last.id) : null,
            totalRetained,
        };
    }

    async pageActions(guild: string, query?: PageQuery): Promise<PageResult<ActionRecord>> {
        const limit = parsePageLimit(query?.limit);
        const { before, beforeId } = parsePageCursor(query);
        const q = (query?.q ?? '').slice(0, 160).toLowerCase();

        let where = 'guild_id=?';
        const values: unknown[] = [guild];
        if (before) {
            const ts = this.kind === 'postgres' ? '?::timestamptz' : '?';
            const beforeVal = this.kind === 'postgres' ? before : toMySqlDateTime(before);
            if (beforeId) {
                const [beforeMsgId, beforeSlot] = parseActionCursorId(beforeId);
                // As in pageRecords: the implied `created_at<=` bounds the index range, not the result.
                where += ` AND created_at<=${ts} AND (created_at<${ts} OR (created_at=${ts} AND (message_id<? OR (message_id=? AND slot<?))))`;
                values.push(beforeVal, beforeVal, beforeVal, beforeMsgId, beforeMsgId, beforeSlot);
            } else {
                where += ` AND created_at<${ts}`;
                values.push(beforeVal);
            }
        }
        if (q) {
            where += this.kind === 'postgres'
                ? " AND STRPOS(LOWER(CONCAT_WS(' ',guild_id,message_id,slot,action,status,detail,to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'))),?)>0"
                : " AND INSTR(LOWER(CONCAT_WS(' ',guild_id,message_id,slot,action,status,detail,CONCAT(DATE_FORMAT(created_at,'%Y-%m-%dT%H:%i:%s.'),LEFT(DATE_FORMAT(created_at,'%f'),3),'Z'))),?)>0";
            values.push(q);
        }

        const cursorCol = this.kind === 'postgres'
            ? `to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at`
            : 'created_at AS cursor_at';
        const rows = (await this.query(
            `SELECT guild_id,message_id,slot,action,status,detail,created_at,${cursorCol} FROM action_ledger WHERE ${where} ORDER BY created_at DESC,message_id DESC,slot DESC LIMIT ${limit + 1}`,
            values,
        )).rows;
        const totalRow = (await this.query('SELECT COUNT(*) AS n FROM action_ledger WHERE guild_id=?', [guild])).rows[0];

        const hasMore = rows.length > limit;
        const slice = rows.slice(0, limit);
        const last = slice.at(-1);
        return {
            items: slice.map(r => ({
                guildId: r.guild_id,
                messageId: r.message_id,
                slot: r.slot,
                action: r.action,
                status: r.status,
                detail: r.detail,
                createdAt: this.toIso(r.created_at),
            })),
            nextBefore: hasMore && last ? this.toIso(last.cursor_at) : null,
            nextBeforeId: hasMore && last ? `${last.message_id}:${last.slot}` : null,
            totalRetained: Number(totalRow?.n ?? 0),
        };
    }

    async enqueue(message: ImageMessage) {
        const sig = digest(
            message.attachments.map(a => a.id).sort().join(',')
            + (message.textDigest ? ':' + message.textDigest : '')
            + (message.embedDigest ? ':e:' + message.embedDigest : '')
            + (message.replyDigest ? ':r:' + message.replyDigest : ''),
        );
        const { content: _content, embeds: _embeds, repliedTo: _repliedTo, ...persistedMessage } = message;
        return this.withGuild(message.guildId, async tx => {
            const sqlTx = tx as SqlStore<TPool>;
            await sqlTx.getSettings(message.guildId);
            const existing = await sqlTx.query(
                'SELECT 1 FROM jobs WHERE guild_id=? AND message_id=? AND signature=?',
                [message.guildId, message.messageId, sig],
            );
            if (existing.rows.length > 0) return false;
            const queued = await sqlTx.query(
                "SELECT COUNT(*) AS n FROM jobs WHERE guild_id=? AND status IN ('queued','processing')",
                [message.guildId],
            );
            assert(Number(queued.rows[0].n) < 1000, 'guild_queue_limit', 429);
            const conflict = sqlTx.kind === 'postgres' ? 'ON CONFLICT DO NOTHING' : 'ON DUPLICATE KEY UPDATE id=id';
            const r = await sqlTx.query(
                `INSERT INTO jobs(id,guild_id,message,message_id,signature) VALUES(?,?,?,?,?) ${conflict}`,
                [randomUUID(), message.guildId, sqlTx.jsonParam(persistedMessage), message.messageId, sig],
            );
            return r.rowCount === 1;
        });
    }

    async finish(id: string, error: string | null) {
        const empty = this.kind === 'postgres' ? "'{}'::jsonb" : 'JSON_OBJECT()';
        await this.query(
            `UPDATE jobs SET status=?,error=?,message=${empty},updated_at=${this.nowExpr} WHERE id=?`,
            [error ? 'failed' : 'done', error, id],
        );
    }

    async seen(guild: string, message: string, attachment: string) {
        return (await this.query(
            'SELECT 1 FROM seen_attachments WHERE guild_id=? AND message_id=? AND attachment_id=?',
            [guild, message, attachment],
        )).rowCount === 1;
    }

    async markSeen(guild: string, message: string, attachment: string) {
        const conflict = this.kind === 'postgres' ? 'ON CONFLICT DO NOTHING' : 'ON DUPLICATE KEY UPDATE guild_id=guild_id';
        await this.query(`INSERT INTO seen_attachments VALUES(?,?,?) ${conflict}`, [guild, message, attachment]);
    }

    async beginAction(r: ActionRecord) {
        const conflict = this.kind === 'postgres' ? 'ON CONFLICT DO NOTHING' : 'ON DUPLICATE KEY UPDATE guild_id=guild_id';
        const q = await this.query(
            `INSERT INTO action_ledger(guild_id,message_id,slot,action,status,detail) VALUES(?,?,?,?,?,?) ${conflict}`,
            [r.guildId, r.messageId, r.slot, r.action, r.status, r.detail],
        );
        return q.rowCount === 1;
    }

    async finishAction(guild: string, message: string, slot: string, status: string, detail: string) {
        await this.query(
            'UPDATE action_ledger SET status=?,detail=? WHERE guild_id=? AND message_id=? AND slot=?',
            [status, detail, guild, message, slot],
        );
    }

    async actions(guild: string): Promise<ActionRecord[]> {
        return (await this.query(
            'SELECT * FROM action_ledger WHERE guild_id=? ORDER BY created_at DESC,message_id DESC,slot DESC',
            [guild],
        )).rows.map(r => ({
            guildId: r.guild_id,
            messageId: r.message_id,
            slot: r.slot,
            action: r.action,
            status: r.status,
            detail: r.detail,
            createdAt: this.toIso(r.created_at),
        }));
    }

    async reserveCall(guild: string, limit: number, day = new Date().toISOString().slice(0, 10)) {
        if (this.kind === 'postgres') {
            const r = await this.rawQuery(
                'INSERT INTO usage_daily(guild_id,day,calls) VALUES($1,$3::date,1) ON CONFLICT(guild_id,day) DO UPDATE SET calls=usage_daily.calls+1 WHERE usage_daily.calls<$2 RETURNING calls',
                [guild, limit, day],
            );
            assert(r.rowCount === 1, 'daily_jev_call_budget_exhausted', 429);
        } else {
            const r = await this.rawQuery(
                'INSERT INTO usage_daily(guild_id,day,calls) VALUES(?,?,1) ON DUPLICATE KEY UPDATE calls=IF(calls<?,calls+1,calls)',
                [guild, day, limit],
            );
            assert(r.rowCount === 1 || r.rowCount === 2, 'daily_jev_call_budget_exhausted', 429);
        }
    }

    async usage(guild: string): Promise<Usage> {
        const sql = this.kind === 'postgres'
            ? "SELECT day::text,calls,input_tokens::text FROM usage_daily WHERE guild_id=? AND day=(now() AT TIME ZONE 'UTC')::date"
            : 'SELECT CAST(day AS CHAR) AS day,calls,CAST(input_tokens AS CHAR) AS input_tokens FROM usage_daily WHERE guild_id=? AND day=UTC_DATE()';
        const r = (await this.query(sql, [guild])).rows[0];
        return r
            ? { day: r.day, calls: r.calls, inputTokens: Number(r.input_tokens) }
            : { day: new Date().toISOString().slice(0, 10), calls: 0, inputTokens: 0 };
    }

    async createNonce(hash: string, origin: string) {
        const expires = this.kind === 'postgres' ? "now()+interval '5 minutes'" : 'NOW(3)+INTERVAL 5 MINUTE';
        await this.query(`INSERT INTO auth_nonces VALUES(?,?,${expires})`, [hash, origin]);
    }

    async consumeNonce(hash: string, origin: string) {
        const sql = this.kind === 'postgres'
            ? 'DELETE FROM auth_nonces WHERE hash=? AND origin=? AND expires_at>now() RETURNING hash'
            : 'DELETE FROM auth_nonces WHERE hash=? AND origin=? AND expires_at>NOW(3)';
        return (await this.query(sql, [hash, origin])).rowCount === 1;
    }

    async createSession(hash: string, s: Session) {
        const ts = this.kind === 'postgres' ? 'to_timestamp(?/1000.0)' : 'FROM_UNIXTIME(?/1000)';
        await this.query(`INSERT INTO sessions VALUES(?,?,?,${ts})`, [hash, s.userId, s.guildId, s.expiresAt]);
    }

    async session(hash: string): Promise<Session | null> {
        const r = (await this.query(`SELECT * FROM sessions WHERE hash=? AND expires_at>${this.nowExpr}`, [hash])).rows[0];
        return r ? { userId: r.user_id, guildId: r.guild_id, expiresAt: r.expires_at instanceof Date ? r.expires_at.getTime() : Number(r.expires_at) } : null;
    }

    async deleteSession(hash: string) {
        await this.query('DELETE FROM sessions WHERE hash=?', [hash]);
    }

    async maintenance() {
        await this.analytics.cleanup();
        const terminalList = TERMINAL_SCAN_STATUSES.map(s => `'${s}'`).join(',');
        if (this.kind === 'postgres') {
            const retentionCutoff = "now()-make_interval(days=>COALESCE((g.settings->>'logRetentionDays')::integer,30))";
            await this.rawQuery("DELETE FROM durable_work WHERE guild_id IS NULL AND due<EXTRACT(EPOCH FROM now())*1000 AND updated_at<now()-interval '7 days'");
            await this.rawQuery(
                `DELETE FROM durable_work d USING guilds g WHERE d.guild_id=g.id AND (d.kind<>'scan' OR d.data->>'status' IN (${terminalList})) AND d.updated_at<${retentionCutoff}`,
            );
            await this.rawQuery('DELETE FROM auth_nonces WHERE expires_at<now()');
            await this.rawQuery('DELETE FROM sessions WHERE expires_at<now()');
            await this.rawQuery("DELETE FROM jobs WHERE status IN ('done','failed') AND updated_at<now()-interval '7 days'");
            for (const kind of ['evaluations', 'events', 'audit', 'calibrations'] as Kind[]) {
                await this.rawQuery(`DELETE FROM ${TABLES[kind]} r USING guilds g WHERE r.guild_id=g.id AND r.updated_at<${retentionCutoff}`);
            }
            await this.rawQuery(`DELETE FROM action_ledger a USING guilds g WHERE a.guild_id=g.id AND a.created_at<${retentionCutoff}`);
            await this.rawQuery(
                `DELETE FROM seen_attachments s USING guilds g WHERE s.guild_id=g.id ` +
                `AND CASE WHEN s.message_id ~ '^[0-9]{1,22}$' THEN CAST(s.message_id AS NUMERIC) END < (FLOOR(EXTRACT(EPOCH FROM (${retentionCutoff}))*1000)-1420070400000)*4194304 ` +
                `AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.guild_id=s.guild_id AND j.message_id=s.message_id AND j.status IN ('queued','processing'))`,
            );
        } else {
            const retentionCutoff = "NOW(3)-INTERVAL COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(g.settings,'$.logRetentionDays')) AS UNSIGNED),30) DAY";
            await this.rawQuery('DELETE FROM durable_work WHERE guild_id IS NULL AND due<UNIX_TIMESTAMP(NOW(3))*1000 AND updated_at<NOW(3)-INTERVAL 7 DAY');
            await this.rawQuery(
                `DELETE d FROM durable_work d JOIN guilds g ON d.guild_id=g.id WHERE (d.kind<>'scan' OR JSON_UNQUOTE(JSON_EXTRACT(d.data,'$.status')) IN (${terminalList})) AND d.updated_at<${retentionCutoff}`,
            );
            await this.rawQuery('DELETE FROM auth_nonces WHERE expires_at<NOW(3)');
            await this.rawQuery('DELETE FROM sessions WHERE expires_at<NOW(3)');
            await this.rawQuery("DELETE FROM jobs WHERE status IN ('done','failed') AND updated_at<NOW(3)-INTERVAL 7 DAY");
            for (const kind of ['evaluations', 'events', 'audit', 'calibrations'] as Kind[]) {
                await this.rawQuery(`DELETE r FROM ${TABLES[kind]} r JOIN guilds g ON r.guild_id=g.id WHERE r.updated_at<${retentionCutoff}`);
            }
            await this.rawQuery(`DELETE a FROM action_ledger a JOIN guilds g ON a.guild_id=g.id WHERE a.created_at<${retentionCutoff}`);
            await this.rawQuery(
                `DELETE s FROM seen_attachments s JOIN guilds g ON s.guild_id=g.id ` +
                `WHERE CASE WHEN s.message_id REGEXP '^[0-9]{1,22}$' THEN CAST(s.message_id AS DECIMAL(22,0)) END < FLOOR(TIMESTAMPDIFF(MICROSECOND,'2015-01-01 00:00:00',${retentionCutoff})/1000)*4194304 ` +
                `AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.guild_id=s.guild_id AND j.message_id=s.message_id AND j.status IN ('queued','processing'))`,
            );
        }
    }

    abstract withGuild<T>(guild: string, work: (store: Store) => Promise<T>): Promise<T>;
    abstract claim(): Promise<Job | null>;
    abstract acquireLeader(onLost?: () => void, heartbeatMs?: number): Promise<(() => Promise<void>) | null>;
}
