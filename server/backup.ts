import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { assert } from '../shared/domain.js';
import type { SqlPool } from './postgres.js';

// Backups live beside the reference images, on the persistent object volume.
export const BACKUP_SUBDIR = 'backups';
export interface BackupReceipt { file: string; sha256: string; tables: number; rows: number; takenAt: string }
const BINARY_TYPES = new Set(['binary', 'varbinary', 'tinyblob', 'blob', 'mediumblob', 'longblob']);
const ident = (name: string) => { assert(/^[A-Za-z0-9_]+$/.test(name), 'invalid_identifier'); return `\`${name}\``; };

// Writes a self-contained MySQL dump of the connected schema from one consistent snapshot.
// Values travel as hex. Binary columns keep their raw bytes; every other value (text, JSON,
// numbers, dates) travels as its utf8mb4 text form and is converted back from text on restore,
// because a bare hex literal in a numeric context is read as an integer (X'31' is 49, not 1).
// Restore with the mysql client or the hosting dashboard's SQL import.
// Rows are read in primary-key order, BACKUP_CHUNK_ROWS at a time, and written and hashed as
// they arrive, so memory stays bounded and each statement stays well inside the per-query
// timeout however large a table grows. The file only takes its final name once complete.
export const BACKUP_CHUNK_ROWS = 500;
// The pre-migration hook for a release-admitted migration. The in-app backup is MySQL only (the
// hosted database); PostgreSQL deployments keep their own backups (docs/OPERATIONS.md), get no
// hook, and their migration receipt shows `backup: null`.
export function preMigrationBackup(kind: 'mysql' | 'postgres', release: { migrate: boolean } | null, pool: SqlPool, dir: string) {
    return release?.migrate && kind === 'mysql' ? () => backupMySql(pool, dir, 'pre-migration') : undefined;
}
export async function backupMySql(pool: SqlPool, dir: string, label: string, chunkRows = BACKUP_CHUNK_ROWS): Promise<BackupReceipt> {
    assert(/^[a-z0-9-]{1,40}$/.test(label), 'invalid_backup_label');
    assert(Number.isSafeInteger(chunkRows) && chunkRows >= 1 && chunkRows <= 10000, 'invalid_backup_chunk');
    const takenAt = new Date().toISOString();
    const file = `${takenAt.replace(/[:.]/g, '-')}-${label}.sql`;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const path = resolve(dir, file), temporary = `${path}.${randomUUID()}.tmp`;
    const hash = createHash('sha256');
    let tables: string[] = [], rows = 0, done = false;
    const out = await open(temporary, 'wx', 0o600);
    try {
        // Lines are joined with '\n'; the body ends with the empty line after the footer.
        let first = true;
        const write = async (...lines: string[]) => {
            const text = (first ? '' : '\n') + lines.join('\n');
            first = false;
            hash.update(text);
            await out.write(text);
        };
        const c = await pool.connect();
        try {
            await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ'); // next transaction only; the pooled session is unchanged
            await c.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
            tables = (await c.query("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE' ORDER BY table_name")).rows.map(r => String(r.name));
            await write('-- TypeCheck database backup', `-- Taken: ${takenAt}`, `-- Label: ${label}`, `-- Tables: ${tables.length}`,
                'SET NAMES utf8mb4;', "SET time_zone = '+00:00';", 'SET FOREIGN_KEY_CHECKS = 0;');
            for (const table of tables) {
                const create = String((await c.query(`SHOW CREATE TABLE ${ident(table)}`)).rows[0]['Create Table']);
                // Generated columns are recomputed on restore and cannot be inserted.
                const columns = (await c.query("SELECT column_name AS name, data_type AS type FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND COALESCE(generation_expression, '') = '' ORDER BY ordinal_position", [table])).rows
                    .map(r => ({ name: String(r.name), text: !BINARY_TYPES.has(String(r.type).toLowerCase()) }));
                const key = (await c.query("SELECT column_name AS name FROM information_schema.key_column_usage WHERE table_schema = DATABASE() AND table_name = ? AND constraint_name = 'PRIMARY' ORDER BY ordinal_position", [table])).rows.map(r => String(r.name));
                await write('', `DROP TABLE IF EXISTS ${ident(table)};`, `${create};`);
                const select = columns.map((col, i) => `HEX(CAST(${ident(col.name)} AS ${col.text ? 'CHAR CHARACTER SET utf8mb4' : 'BINARY'})) AS c${i}`).join(', ');
                const names = columns.map(col => ident(col.name)).join(', ');
                const keys = key.map((name, i) => `${ident(name)} AS k${i}`).join(', ');
                // Keyset pages on the primary key: (k1,k2) > (?,?) as nested comparisons, which the index serves.
                const after = (i: number): string => `${ident(key[i]!)}>?` + (i + 1 < key.length ? ` OR (${ident(key[i]!)}=? AND (${after(i + 1)}))` : '');
                let last: unknown[] | null = null;
                for (;;) {
                    // A table without a primary key (none in this schema) is read in one statement, as before.
                    const sql: string = key.length
                        ? `SELECT ${select}, ${keys} FROM ${ident(table)}${last ? ` WHERE ${after(0)}` : ''} ORDER BY ${key.map(ident).join(', ')} LIMIT ${chunkRows}`
                        : `SELECT ${select} FROM ${ident(table)}`;
                    const values: unknown[] = last ? key.flatMap((_, i) => i + 1 < key.length ? [last![i], last![i]] : [last![i]]) : [];
                    const page: Record<string, unknown>[] = (await c.query(sql, values)).rows;
                    const inserts = page.map(row => {
                        const literals = columns.map((col, i) => {
                            const hex = row[`c${i}`];
                            if (hex === null) return 'NULL';
                            assert(typeof hex === 'string' && /^[0-9A-F]*$/.test(hex), 'invalid_backup_value');
                            return col.text ? `CONVERT(X'${hex}' USING utf8mb4)` : `X'${hex}'`;
                        });
                        return `INSERT INTO ${ident(table)} (${names}) VALUES (${literals.join(', ')});`;
                    });
                    if (inserts.length) await write(...inserts);
                    rows += page.length;
                    if (!key.length || page.length < chunkRows) break;
                    last = key.map((_, i) => page.at(-1)![`k${i}`]);
                }
            }
            await c.query('COMMIT');
        } catch (e) {
            await c.query('ROLLBACK').catch(() => { });
            throw e;
        } finally { c.release?.(); }
        await write('', 'SET FOREIGN_KEY_CHECKS = 1;', '');
        await out.sync();
        await out.close();
        done = true;
        await rename(temporary, path);
    } finally {
        if (!done) await out.close().catch(() => { });
        await unlink(temporary).catch(e => { if (e.code !== 'ENOENT') throw e; });
    }
    return { file, sha256: hash.digest('hex'), tables: tables.length, rows, takenAt };
}
