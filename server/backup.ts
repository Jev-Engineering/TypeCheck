import { createWriteStream } from 'node:fs';
import { mkdir, rename, unlink } from 'node:fs/promises';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { assert } from '../shared/domain.js';
import type { QueryResult, SqlClient, SqlPool } from './postgres.js';

// Backups live beside the reference images, on the persistent object volume.
export const BACKUP_SUBDIR = 'backups';
export const BACKUP_QUERY_TIMEOUT_MS = 300000;
export const BACKUP_CHUNK_SIZE = 500;
export interface BackupReceipt { file: string; sha256: string; tables: number; rows: number; takenAt: string }
const BINARY_TYPES = new Set(['binary', 'varbinary', 'tinyblob', 'blob', 'mediumblob', 'longblob']);
const ident = (name: string) => { assert(/^[A-Za-z0-9_]+$/.test(name), 'invalid_identifier'); return `\`${name}\``; };
type TimeoutQuery = (sql: string, values?: unknown[], options?: { timeoutMs?: number }) => Promise<QueryResult>;
const runQuery = (c: SqlClient, sql: string, values?: unknown[]) =>
    (c.query as TimeoutQuery).call(c, sql, values, { timeoutMs: BACKUP_QUERY_TIMEOUT_MS });

function cursorSelectExpr(name: string, dataType: string, index: number): string {
    const col = ident(name);
    const kind = dataType.toLowerCase();
    if (kind === 'date') return `CAST(${col} AS CHAR) AS k${index}`;
    if (kind === 'datetime' || kind === 'timestamp') return `DATE_FORMAT(${col}, '%Y-%m-%d %H:%i:%s.%f') AS k${index}`;
    return `${col} AS k${index}`;
}

// Writes a self-contained MySQL dump of the connected schema from one consistent snapshot.
// Rows are streamed in bounded chunks straight to a temporary file while incrementally hashing
// SHA-256 so memory stays bounded regardless of table size. Values travel as hex: binary columns
// keep raw bytes; every other value travels as utf8mb4 text and is converted back on restore,
// because a bare hex literal in a numeric context is read as an integer (X'31' is 49, not 1).
// Restore with the mysql client or the hosting dashboard's SQL import.
export async function backupMySql(pool: SqlPool, dir: string, label: string, chunkSize = BACKUP_CHUNK_SIZE): Promise<BackupReceipt> {
    assert(/^[a-z0-9-]{1,40}$/.test(label), 'invalid_backup_label');
    assert(Number.isSafeInteger(chunkSize) && chunkSize >= 1 && chunkSize <= 10000, 'invalid_backup_chunk_size');
    const c = await pool.connect();
    const takenAt = new Date().toISOString();
    const file = `${takenAt.replace(/[:.]/g, '-')}-${label}.sql`;
    let tables: string[] = [], rows = 0;
    let temporary: string | undefined;
    let streamClosed = false;
    let destroyed = false;
    let inTx = false;
    try {
        await runQuery(c, 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ'); // next transaction only; the pooled session is unchanged
        await runQuery(c, 'START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
        inTx = true;
        tables = (await runQuery(c, "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE' ORDER BY table_name")).rows.map(r => String(r.name));
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const path = resolve(dir, file);
        temporary = `${path}.${randomUUID()}.tmp`;
        const stream = createWriteStream(temporary, { flags: 'wx', mode: 0o600, flush: true });
        const hash = createHash('sha256');
        let streamError: unknown = null;
        stream.on('error', err => { streamError = err; });
        const writeChunk = async (chunk: string) => {
            if (streamError) throw streamError;
            hash.update(chunk, 'utf8');
            if (!stream.write(chunk, 'utf8')) {
                await once(stream, 'drain');
            }
            if (streamError) throw streamError;
        };
        try {
            await once(stream, 'open');
            await writeChunk([
                '-- TypeCheck database backup',
                `-- Taken: ${takenAt}`,
                `-- Label: ${label}`,
                `-- Tables: ${tables.length}`,
                'SET NAMES utf8mb4;',
                "SET time_zone = '+00:00';",
                'SET FOREIGN_KEY_CHECKS = 0;',
                ''
            ].join('\n'));
            for (const table of tables) {
                const create = String((await runQuery(c, `SHOW CREATE TABLE ${ident(table)}`)).rows[0]['Create Table']);
                // Generated columns are recomputed on restore and cannot be inserted.
                const allColumns = (await runQuery(c, "SELECT column_name AS name, data_type AS type, COALESCE(generation_expression, '') AS gen FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? ORDER BY ordinal_position", [table])).rows
                    .map(r => ({ name: String(r.name), type: String(r.type).toLowerCase(), generated: String(r.gen).length > 0 }));
                const columnTypes = new Map(allColumns.map(col => [col.name, col.type]));
                const columns = allColumns
                    .filter(col => !col.generated)
                    .map(col => ({ name: col.name, text: !BINARY_TYPES.has(col.type) }));
                await writeChunk(`\nDROP TABLE IF EXISTS ${ident(table)};\n${create};\n`);
                if (!columns.length) continue;
                const pk = (await runQuery(c, "SELECT column_name AS name FROM information_schema.key_column_usage WHERE table_schema = DATABASE() AND table_name = ? AND constraint_name = 'PRIMARY' ORDER BY ordinal_position", [table])).rows
                    .map(r => String(r.name));
                const selectCols = columns.map((col, i) => `HEX(CAST(${ident(col.name)} AS ${col.text ? 'CHAR CHARACTER SET utf8mb4' : 'BINARY'})) AS c${i}`);
                const cursorCols = pk.map((name, i) => cursorSelectExpr(name, columnTypes.get(name) ?? '', i));
                const select = [...selectCols, ...cursorCols].join(', ');
                const names = columns.map(col => ident(col.name)).join(', ');
                const orderBy = pk.length ? ` ORDER BY ${pk.map(name => `${ident(name)} ASC`).join(', ')}` : '';
                const whereClause = pk.length === 1
                    ? ` WHERE ${ident(pk[0]!)} > ?`
                    : pk.length > 1
                        ? ` WHERE (${pk.map(ident).join(', ')}) > (${pk.map(() => '?').join(', ')})`
                        : '';
                let cursor: unknown[] | null = null;
                let offset = 0;
                while (true) {
                    const sql: string = pk.length
                        ? `SELECT ${select} FROM ${ident(table)}${cursor ? whereClause : ''}${orderBy} LIMIT ${chunkSize}`
                        : `SELECT ${select} FROM ${ident(table)} LIMIT ${chunkSize} OFFSET ${offset}`;
                    const batch: Record<string, unknown>[] = (await runQuery(c, sql, cursor ?? undefined)).rows;
                    if (!batch.length) break;
                    let chunkBuf = '';
                    for (const row of batch) {
                        const values = columns.map((col, i) => {
                            const hex = row[`c${i}`];
                            if (hex === null) return 'NULL';
                            assert(typeof hex === 'string' && /^[0-9A-F]*$/.test(hex), 'invalid_backup_value');
                            return col.text ? `CONVERT(X'${hex}' USING utf8mb4)` : `X'${hex}'`;
                        });
                        chunkBuf += `INSERT INTO ${ident(table)} (${names}) VALUES (${values.join(', ')});\n`;
                        rows++;
                    }
                    await writeChunk(chunkBuf);
                    if (batch.length < chunkSize) break;
                    if (pk.length) {
                        const last = batch[batch.length - 1]!;
                        cursor = pk.map((_, i): unknown => last[`k${i}`]);
                    } else {
                        offset += batch.length;
                    }
                }
            }
            await runQuery(c, 'COMMIT');
            inTx = false;
            await writeChunk('\nSET FOREIGN_KEY_CHECKS = 1;\n');
            const closed = once(stream, 'close');
            stream.end();
            await closed;
            if (streamError) throw streamError;
            streamClosed = true;
            await rename(temporary, path);
            return { file, sha256: hash.digest('hex'), tables: tables.length, rows, takenAt };
        } catch (e) {
            if (!streamClosed) {
                const closed = stream.closed ? Promise.resolve() : once(stream, 'close').catch(() => { });
                stream.destroy();
                await closed;
                streamClosed = true;
            }
            throw e;
        }
    } catch (e) {
        if (inTx) {
            await runQuery(c, 'ROLLBACK').catch(() => {
                destroyed = true;
                (c as { destroy?: () => void }).destroy?.();
            });
        }
        throw e;
    } finally {
        if (!destroyed) c.release?.();
        if (temporary) await unlink(temporary).catch(e => { if (e.code !== 'ENOENT') throw e; });
    }
}
