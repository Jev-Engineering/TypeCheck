import { assert, DEFAULT_SETTINGS, type Job } from '../shared/domain.js';
import type { Store } from './store.js';
import { SqlStore, type QueryOptions, type QueryResult, type SqlClient, type SqlPool } from './sql-store.js';

export type { QueryOptions, QueryResult, SqlClient, SqlPool };

export interface PgTls {
    ca?: string;
}

const STRIP_SSL_PARAMS = new Set(['ssl', 'sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'sslpassword', 'uselibpqcompat']);
const WEAK_SSL_MODES = new Set(['disable', 'allow', 'prefer', 'no-verify']);
const WEAK_SSL_VALUES = new Set(['0', 'false', 'no-verify']);

function sanitizePgConnectionString(connectionString: string, tls?: PgTls): string {
    if (!tls) return connectionString;
    const parsed = new URL(connectionString);
    let libpqCompat = false;
    const sslModes: string[] = [];
    const toDelete: string[] = [];
    for (const [k, v] of parsed.searchParams.entries()) {
        const lk = k.toLowerCase();
        const lv = v.trim().toLowerCase();
        if (lk === 'sslmode') {
            assert(!WEAK_SSL_MODES.has(lv), 'postgres_tls_downgrade_not_allowed');
            sslModes.push(lv);
        } else if (lk === 'ssl') {
            assert(!WEAK_SSL_VALUES.has(lv), 'postgres_tls_downgrade_not_allowed');
        } else if (lk === 'uselibpqcompat' && (lv === 'true' || lv === '1')) {
            libpqCompat = true;
        }
        if (STRIP_SSL_PARAMS.has(lk)) toDelete.push(k);
    }
    if (libpqCompat) {
        assert(sslModes.length > 0 && sslModes.every(m => m === 'verify-full'), 'postgres_tls_downgrade_not_allowed');
    }
    for (const key of new Set(toDelete)) parsed.searchParams.delete(key);
    return parsed.href;
}

export function pgPoolConfig(connectionString: string, tls?: PgTls) {
    return {
        connectionString: sanitizePgConnectionString(connectionString, tls),
        max: 8,
        connectionTimeoutMillis: 10000,
        statement_timeout: 30000,
        keepAlive: true,
        ssl: tls ? { ...(tls.ca ? { ca: tls.ca } : {}), rejectUnauthorized: true } : undefined,
    };
}

function wrapPgClient(c: any): SqlClient {
    return {
        query: (sql: string, values?: unknown[], _options?: QueryOptions) =>
            values === undefined ? c.query(sql) : c.query(sql, values),
        release: (err?: Error | boolean) => err === undefined ? c.release() : c.release(err),
        on: (event: string, listener: (...args: any[]) => void) => c.on(event, listener),
        removeListener: (event: string, listener: (...args: any[]) => void) => c.removeListener(event, listener),
    };
}

export async function openPool(connectionString: string, tls?: PgTls): Promise<SqlPool> {
    const driverName = 'pg';
    const { Pool } = await import(driverName);
    const raw = new Pool(pgPoolConfig(connectionString, tls));
    return {
        query: (sql: string, values?: unknown[], _options?: QueryOptions) =>
            values === undefined ? raw.query(sql) : raw.query(sql, values),
        connect: async () => wrapPgClient(await raw.connect()),
        end: () => raw.end(),
        on: (event: string, listener: (...args: any[]) => void) => raw.on(event, listener),
        removeListener: (event: string, listener: (...args: any[]) => void) => raw.removeListener(event, listener),
    };
}

export class PostgresStore extends SqlStore<SqlPool> {
    constructor(pool: SqlPool, connection?: SqlClient, defaultModel = DEFAULT_SETTINGS.model) {
        super(pool, 'postgres', connection, defaultModel);
    }

    async withGuild<T>(guild: string, work: (s: Store) => Promise<T>): Promise<T> {
        if (this.connection) return work(this);
        return this.runInTx(async c => {
            await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [guild]);
            return work(new PostgresStore(this.pool, c, this.defaultModel));
        });
    }

    async claim(): Promise<Job | null> {
        let r = (await this.rawQuery(
            "WITH q AS (SELECT id FROM jobs WHERE status='queued' AND NOT EXISTS (SELECT 1 FROM durable_work d WHERE d.id=CONCAT('job:',jobs.id) AND d.due>EXTRACT(EPOCH FROM now())*1000) ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1) UPDATE jobs SET status='processing',updated_at=now() FROM q WHERE jobs.id=q.id RETURNING jobs.*",
        )).rows[0];
        if (!r) {
            r = (await this.rawQuery(
                "WITH q AS (SELECT id FROM jobs WHERE status='processing' AND updated_at<now()-interval '5 minutes' AND NOT EXISTS (SELECT 1 FROM durable_work d WHERE d.id=CONCAT('job:',jobs.id) AND d.due>EXTRACT(EPOCH FROM now())*1000) ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1) UPDATE jobs SET status='processing',updated_at=now() FROM q WHERE jobs.id=q.id RETURNING jobs.*",
            )).rows[0];
        }
        return r
            ? {
                id: r.id,
                guildId: r.guild_id,
                message: r.message,
                signature: r.signature,
                status: r.status,
                error: r.error,
                createdAt: this.toIso(r.created_at),
            }
            : null;
    }

    async acquireLeader(onLost: () => void = () => {}, heartbeatMs = 5000): Promise<(() => Promise<void>) | null> {
        const c = await this.pool.connect();
        let timer: ReturnType<typeof setInterval> | undefined;
        let closed = false;
        let checking = false;
        let lockAcquired = false;

        const stopTimer = () => {
            if (timer) {
                clearInterval(timer);
                timer = undefined;
            }
        };

        const lost = () => {
            if (closed) return;
            closed = true;
            stopTimer();
            c.removeListener?.('error', lost);
            c.removeListener?.('end', lost);
            // Stop the controller synchronously before disposing of its lock connection.
            try { onLost(); } finally { c.release?.(true); }
        };

        const heartbeat = async () => {
            if (closed || checking) return;
            checking = true;
            try {
                const r = (await c.query(
                    "SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND classid=21474199 AND objid=1 AND objsubid=2 AND pid=pg_backend_pid() AND granted) AS owned",
                )).rows[0];
                if (!closed && !r?.owned) lost();
            } catch {
                if (!closed) lost();
            } finally {
                checking = false;
            }
        };

        try {
            const r = await c.query('SELECT pg_try_advisory_lock(21474199,1) AS locked');
            if (!r.rows[0]?.locked) {
                c.release?.();
                return null;
            }
            lockAcquired = true;
            c.on?.('error', lost);
            c.on?.('end', lost);
            // Only the elected worker resets interrupted jobs. Action tombstones never reset.
            await c.query("UPDATE jobs SET status='queued',updated_at=now() WHERE status='processing'");
            await c.query("UPDATE action_ledger SET status='unknown',detail='process_interrupted_do_not_replay' WHERE status='attempting'");
            assert(!closed, 'worker_leadership_lost');
            timer = setInterval(() => void heartbeat(), heartbeatMs);
            timer.unref?.();
            return async () => {
                if (closed) return;
                closed = true;
                let unlockFailed = false;
                try {
                    stopTimer();
                    c.removeListener?.('error', lost);
                    c.removeListener?.('end', lost);
                    await c.query('SELECT pg_advisory_unlock(21474199,1)');
                } catch (e) {
                    unlockFailed = true;
                    throw e;
                } finally {
                    stopTimer();
                    c.removeListener?.('error', lost);
                    c.removeListener?.('end', lost);
                    if (unlockFailed) c.release?.(true);
                    else c.release?.();
                }
            };
        } catch (e) {
            const alreadyClosed = closed;
            closed = true;
            stopTimer();
            c.removeListener?.('error', lost);
            c.removeListener?.('end', lost);
            if (!alreadyClosed) {
                if (lockAcquired) {
                    try { await c.query('SELECT pg_advisory_unlock(21474199,1)'); } catch { /* connection destroyed below */ }
                }
                c.release?.(true);
            }
            throw e;
        }
    }
}
