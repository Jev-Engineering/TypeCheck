import { readFile } from 'node:fs/promises';
import { assert, DEFAULT_SETTINGS } from '../shared/domain.js';
import { openPool, PostgresStore, type SqlPool } from './postgres.js';
import { MySqlStore, openMySqlPool } from './mysql.js';
import type { MySqlPool, MySqlTls } from './mysql-pool.js';

export function databaseKind(url: string): 'mysql' | 'postgres' {
    const scheme = url.split(':', 1)[0] ?? '';
    assert(['mysql', 'postgres', 'postgresql'].includes(scheme), 'invalid_database_scheme');
    return scheme === 'mysql' ? 'mysql' : 'postgres';
}
export async function openDatabase(url: string, model = DEFAULT_SETTINGS.model, tls?: MySqlTls) {
    const kind = databaseKind(url);
    const pool = kind === 'mysql' ? await openMySqlPool(url, tls) : await openPool(url, tls);
    const store = kind === 'mysql' ? new MySqlStore(pool as MySqlPool, undefined, model) : new PostgresStore(pool, undefined, model);
    return { kind, pool, store };
}
export const MIGRATIONS = ['001', '002', '003', '004'] as const;
const MIGRATION_FILES: Record<(typeof MIGRATIONS)[number], string> = { '001': '001_initial.sql', '002': '002_usage.sql', '003': '003_historical.sql', '004': '004_packs.sql' };
// Resolved from this module (dist/server/), not the working directory.
export function migrationFile(kind: 'mysql' | 'postgres', version: (typeof MIGRATIONS)[number]) {
    return new URL(`../../db/${kind === 'mysql' ? 'mysql/' : ''}${MIGRATION_FILES[version]}`, import.meta.url);
}
export async function assertMigrated(pool: SqlPool, kind: 'mysql' | 'postgres') {
    const placeholders = MIGRATIONS.map((_, i) => kind === 'mysql' ? '?' : `$${i + 1}`).join(',');
    const present = new Set((await pool.query(`SELECT version FROM schema_migrations WHERE version IN (${placeholders})`, [...MIGRATIONS])).rows.map(r => String(r.version)));
    for (const version of MIGRATIONS) assert(present.has(version), `migration_${version}_required`);
}
// `beforeChange` (MySQL only) runs while the migration lock is held and only when a
// migration is pending, so concurrent starters back up once, before the first schema change.
// `applied` lists the migrations this call performed, on either database.
export async function migrateDatabase<T = never>(pool: SqlPool, kind: 'mysql' | 'postgres', beforeChange?: () => Promise<T>): Promise<{ applied: string[]; before?: T }> {
    assert(!beforeChange || kind === 'mysql', 'backup_requires_mysql');
    // Read every file before taking a connection: a missing file never opens a transaction.
    const read = (version: (typeof MIGRATIONS)[number]) => readFile(migrationFile(kind, version), 'utf8');
    const [sql, upgrade, historical, packs] = await Promise.all([read('001'), read('002'), read('003'), read('004')]);
    const c = await pool.connect();
    const applied: string[] = [];
    let before: T | undefined;
    let locked = false;
    try {
        if (kind === 'postgres') {
            await c.query('BEGIN');
            await c.query('SELECT pg_advisory_xact_lock(21474199,2)');
            const pending = async (version: string) => !(await c.query('SELECT version FROM schema_migrations WHERE version=$1', [version])).rowCount;
            // 001 is idempotent and always runs; it counts as applied only when its receipt was missing.
            const need001 = !(await c.query("SELECT to_regclass('schema_migrations') AS t")).rows[0]?.t || await pending('001');
            await c.query(sql);
            if (need001) applied.push('001');
            if (await pending('002')) { await c.query(upgrade); applied.push('002'); }
            if (await pending('003')) { await c.query(historical); applied.push('003'); }
            if (await pending('004')) { await c.query(packs); applied.push('004'); }
            await c.query('COMMIT');
        } else {
            const r = await c.query("SELECT GET_LOCK('typecheck:migrate',60) AS locked");
            assert(Number(r.rows[0].locked) === 1, 'migration_lock_unavailable'); locked = true;
            // This migration has no routines or semicolons in literals. DDL auto-commits;
            // each statement is restartable and the version receipt is written last.
            const statements = sql.split(';').map(s => s.trim()).filter(Boolean);
            await c.query(statements[0]!);
            const pending = async (version: string) => !(await c.query('SELECT version FROM schema_migrations WHERE version=?', [version])).rowCount;
            const need001 = await pending('001'), need002 = await pending('002'), need003 = await pending('003'), need004 = await pending('004');
            if ((need001 || need002 || need003 || need004) && beforeChange) before = await beforeChange();
            if (need001) { for (const statement of statements.slice(1)) await c.query(statement); applied.push('001'); }
            if (need002) { for (const statement of upgrade.split(';').map(s => s.trim()).filter(Boolean)) await c.query(statement); applied.push('002'); }
            if (need003) { for (const statement of historical.split(';').map(s => s.trim()).filter(Boolean)) await c.query(statement); applied.push('003'); }
            if (need004) { for (const statement of packs.split(';').map(s => s.trim()).filter(Boolean)) await c.query(statement); applied.push('004'); }
        }
        return { applied, before };
    } catch (e) {
        if (kind === 'postgres') await c.query('ROLLBACK');
        throw e;
    } finally {
        if (kind === 'mysql') {
            // Never return an uncertain named-lock connection to the pool.
            try { if (locked) await c.query("SELECT RELEASE_LOCK('typecheck:migrate')"); }
            finally { (c as import('./mysql-pool.js').MySqlClient).destroy(); }
        } else c.release?.();
    }
}
