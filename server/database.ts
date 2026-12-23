import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assert, DEFAULT_SETTINGS } from '../shared/domain.js';
import { openPool, PostgresStore, type SqlPool } from './postgres.js';
import { MySqlStore, openMySqlPool } from './mysql.js';
import type { MySqlClient, MySqlPool, MySqlTls } from './mysql-pool.js';
import type { Store } from './store.js';

export { openPool };

// Work inside Store.withGuild() holds a row or advisory lock plus one pooled connection. A slow
// Discord, Jev or CDN call there stalls the whole guild, and its throttle needs a second connection,
// which can exhaust the pool. Network clients call assertNoGuildLock() and refuse to start instead.
// `held` turns false when the lock is released, so work that outlives it is not refused.
const guildLock = new AsyncLocalStorage<{ held: boolean }>();

export function assertNoGuildLock() {
    assert(guildLock.getStore()?.held !== true, 'network_io_inside_guild_lock', 500);
}

export function guardGuildLock<T extends Pick<Store, 'withGuild'>>(store: T): T {
    const withGuild = store.withGuild.bind(store);
    store.withGuild = <R>(guild: string, work: (tx: Store) => Promise<R>): Promise<R> => {
        const lock = { held: false };
        return withGuild(guild, tx => {
            lock.held = true;
            return guildLock.run(lock, () => work(tx));
        }).finally(() => { lock.held = false; });
    };
    return store;
}

export const MIGRATIONS = [
    { version: '001', file: '001_initial.sql' },
    { version: '002', file: '002_usage.sql' },
    { version: '003', file: '003_historical.sql' },
    { version: '004', file: '004_packs.sql' },
    { version: '005', file: '005_indexes_and_precision.sql' },
] as const;

export const EXPECTED_MIGRATIONS = MIGRATIONS.map(m => m.version);

export function resolveDbDir(): string {
    let dir = dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 6; i++) {
        const candidate = join(dir, 'db');
        if (existsSync(join(candidate, '001_initial.sql'))) return candidate;
        const parent = dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
    return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'db');
}

const MYSQL_MIGRATION_TIMEOUT_MS = 300000;

function stripLeadingSqlComments(sql: string): string {
    return sql.replace(/^(?:\s*--[^\n]*(?:\n|$))+/, '').trimStart();
}

function splitMySqlStatements(sql: string): string[] {
    return sql
        .split(';')
        .map(s => s.trim())
        .filter(s => s.replace(/^\s*--[^\n]*(?:\n|$)/gm, '').trim().length > 0);
}

async function execMySqlMigrationStatement(c: import('./sql-store.js').SqlClient, statement: string) {
    const isNonUniqueCreateIndex = /^CREATE\s+INDEX\b/i.test(stripLeadingSqlComments(statement));
    try {
        await c.query(statement, [], { timeoutMs: MYSQL_MIGRATION_TIMEOUT_MS });
    } catch (err) {
        const dbErr = err as { code?: string; errno?: number } | null;
        if (isNonUniqueCreateIndex && (dbErr?.code === 'ER_DUP_KEYNAME' || dbErr?.errno === 1061)) return;
        throw err;
    }
}

export function databaseKind(url: string): 'mysql' | 'postgres' {
    const scheme = url.split(':', 1)[0] ?? '';
    assert(['mysql', 'postgres', 'postgresql'].includes(scheme), 'invalid_database_scheme');
    return scheme === 'mysql' ? 'mysql' : 'postgres';
}

export async function openDatabase(url: string, model = DEFAULT_SETTINGS.model, tls?: MySqlTls) {
    const kind = databaseKind(url);
    const pool = kind === 'mysql' ? await openMySqlPool(url, tls) : await openPool(url, tls);
    const store = kind === 'mysql' ? new MySqlStore(pool as MySqlPool, undefined, model) : new PostgresStore(pool, undefined, model);
    return { kind, pool, store: guardGuildLock(store) };
}

export async function assertMigrated(pool: SqlPool, kind: 'mysql' | 'postgres') {
    const placeholders = EXPECTED_MIGRATIONS.map((_, i) => kind === 'mysql' ? '?' : `$${i + 1}`).join(',');
    const rows = (await pool.query(
        `SELECT version FROM schema_migrations WHERE version IN (${placeholders})`,
        [...EXPECTED_MIGRATIONS],
    )).rows;
    const present = new Set(rows.map(r => String(r.version)));
    for (const version of EXPECTED_MIGRATIONS) {
        assert(present.has(version), `migration_${version}_required`);
    }
}

// `beforeChange` (MySQL only) runs while the migration lock is held and only when a
// migration is pending, so concurrent starters back up once, before the first schema change.
// `applied` lists the migrations this call performed.
export async function migrateDatabase<T = never>(
    pool: SqlPool,
    kind: 'mysql' | 'postgres',
    beforeChange?: () => Promise<T>,
    dbDir = resolveDbDir(),
): Promise<{ applied: string[]; before?: T }> {
    assert(!beforeChange || kind === 'mysql', 'backup_requires_mysql');
    const scripts = await Promise.all(MIGRATIONS.map(async m => ({
        version: m.version,
        sql: await readFile(join(dbDir, kind === 'mysql' ? join('mysql', m.file) : m.file), 'utf8'),
    })));
    const c = await pool.connect();
    const applied: string[] = [];
    let before: T | undefined;
    let locked = false;
    let inTx = false;
    let releaseErr: Error | undefined;
    try {
        if (kind === 'postgres') {
            await c.query('BEGIN');
            inTx = true;
            await c.query('SELECT pg_advisory_xact_lock(21474199,2)');
            await c.query('CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
            for (const { version, sql } of scripts) {
                if (!(await c.query('SELECT version FROM schema_migrations WHERE version=$1', [version])).rowCount) {
                    await c.query(sql);
                    applied.push(version);
                }
            }
            await c.query('COMMIT');
            inTx = false;
        } else {
            const r = await c.query("SELECT GET_LOCK('typecheck:migrate',60) AS locked");
            assert(Number(r.rows[0]?.locked) === 1, 'migration_lock_unavailable');
            locked = true;
            // This migration has no routines or semicolons in literals. DDL auto-commits;
            // each statement is restartable and the version receipt is written last.
            const initialStatements = splitMySqlStatements(scripts[0]!.sql);
            await execMySqlMigrationStatement(c, initialStatements[0]!);
            const pending: typeof scripts = [];
            for (const m of scripts) {
                if (!(await c.query('SELECT version FROM schema_migrations WHERE version=?', [m.version])).rowCount) {
                    pending.push(m);
                }
            }
            if (pending.length && beforeChange) before = await beforeChange();
            for (const { version, sql } of pending) {
                const statements = version === '001' ? initialStatements.slice(1) : splitMySqlStatements(sql);
                for (const statement of statements) await execMySqlMigrationStatement(c, statement);
                applied.push(version);
            }
        }
        return { applied, before };
    } catch (e) {
        if (kind === 'postgres' && inTx) {
            try {
                await c.query('ROLLBACK');
            } catch (rbErr) {
                releaseErr = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
            }
        }
        throw e;
    } finally {
        if (kind === 'mysql') {
            // Never return an uncertain named-lock connection to the pool.
            try { if (locked) await c.query("SELECT RELEASE_LOCK('typecheck:migrate')"); }
            catch { /* connection destroyed below */ }
            finally { (c as MySqlClient).destroy(); }
        } else if (releaseErr) {
            c.release?.(releaseErr);
        } else {
            c.release?.();
        }
    }
}
