import { assert } from '../shared/domain.js';
import { createPublicKey, type KeyObject } from 'node:crypto';
import { connect as connectTcp, isIP } from 'node:net';
import { checkServerIdentity } from 'node:tls';
import type { SqlClient, SqlPool, QueryResult } from './postgres.js';

export interface MySqlQueryOptions { timeoutMs?: number; }
export interface MySqlClient extends SqlClient {
    query(sql: string, values?: unknown[], options?: MySqlQueryOptions): Promise<QueryResult>;
    release(err?: unknown): void;
    destroy(): void;
}
export interface MySqlPool extends SqlPool {
    query(sql: string, values?: unknown[], options?: MySqlQueryOptions): Promise<QueryResult>;
    connect(): Promise<MySqlClient>;
}
/** servername: the name the certificate must carry, when it is not the host the server is reached by. */
export interface MySqlTls { ca?: string; servername?: string; }
export interface RawMySqlConnection {
    connection?: { stream?: { authorized?: boolean; isSessionReused?(): boolean; getPeerCertificate(detailed: true): any } };
    query(options: { sql: string; values: unknown[]; timeout: number }): Promise<[any, any?]>;
    release(): void;
    destroy(): void;
    on(event: string, listener: () => void): unknown;
    removeListener(event: string, listener: () => void): unknown;
}
export interface RawMySqlPool {
    getConnection(): Promise<RawMySqlConnection>;
    end(): Promise<void>;
    on(event: string, listener: (...args: any[]) => void): unknown;
}
export function checkMySqlVersion(version: string) {
    const v = /^(\d+)\.(\d+)\.(\d+)(?:[-.]|$)/.exec(version);
    assert(v && !/mariadb/i.test(version) && (Number(v[1]) > 8 || (Number(v[1]) === 8 && (Number(v[2]) > 0 || Number(v[3]) >= 16))), 'mysql_8_0_16_required');
}
export function wrapMySqlPool(raw: RawMySqlPool, hostname: string, tls?: MySqlTls): MySqlPool {
    // Track initialized underlying mysql2 PoolConnection instances so TLS identity,
    // session SQL mode / timezone, and server version checks run once per TCP socket.
    const initialized = new WeakSet<object>();
    let certificateVerified = false;
    // A resumed TLS session carries no certificate to inspect. The driver resumes only sessions of this pool, and stores
    // one only after checking the certificate against its host name, a check it skips for an IP address.
    const verifyTlsIdentity = (socket: NonNullable<RawMySqlConnection['connection']>['stream']) => {
        assert(socket?.authorized, 'mysql_tls_identity_failed');
        if (socket.isSessionReused?.() && certificateVerified && !isIP(hostname)) return;
        assert(!checkServerIdentity(hostname, socket.getPeerCertificate(true)), 'mysql_tls_identity_failed');
        certificateVerified = true;
    };
    const connect = async (): Promise<MySqlClient> => {
        const c = await raw.getConnection();
        const underlying: object = c.connection ?? c;
        let destroyed = false;
        let released = false;
        const destroy = () => {
            if (destroyed || released) return;
            destroyed = true;
            initialized.delete(underlying);
            c.destroy();
        };
        const release = (err?: unknown) => {
            if (destroyed || released) return;
            if (err) {
                destroy();
                return;
            }
            released = true;
            c.release();
        };
        const query = async (sql: string, values: unknown[] = [], options?: MySqlQueryOptions): Promise<QueryResult> => {
            const defaultTimeout = sql === "SELECT GET_LOCK('typecheck:migrate',60) AS locked" ? 65000 : 30000;
            const timeout = options?.timeoutMs ?? defaultTimeout;
            assert(Number.isFinite(timeout) && timeout > 0, 'invalid_query_timeout');
            try {
                const [result] = await c.query({ sql, values, timeout });
                if (!Array.isArray(result)) return { rows: [], rowCount: result.affectedRows };
                // Decode JSON ourselves; never depend on the driver's implicit JSON type cast.
                for (const row of result) for (const key of ['settings', 'data', 'message'])
                    if (typeof row[key] === 'string') row[key] = JSON.parse(row[key]);
                return { rows: result, rowCount: result.length };
            } catch (e) {
                // A timed-out command may still be executing; never return that socket to the pool.
                if ((e as { code?: string }).code === 'PROTOCOL_SEQUENCE_TIMEOUT') destroy();
                throw e;
            }
        };
        if (!initialized.has(underlying)) {
            try {
                // mysql2 skips its hostname check for IP literals. Verify explicitly for
                // both DNS and IP hosts before any SQL.
                if (tls) verifyTlsIdentity(c.connection?.stream);
                await query("SET time_zone='+00:00', SESSION sql_mode='STRICT_ALL_TABLES,NO_ZERO_DATE,NO_ZERO_IN_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION', SESSION innodb_lock_wait_timeout=20");
                checkMySqlVersion(String((await query('SELECT VERSION() AS version')).rows[0].version));
                initialized.add(underlying);
            } catch (e) { destroy(); throw e; }
        }
        return { query, release, destroy,
            on: (event, listener) => c.on(event, listener), removeListener: (event, listener) => c.removeListener(event, listener) };
    };
    return { connect, end: () => raw.end(), on: (event, listener) => raw.on(event, listener),
        query: async (sql, values, options) => { const c = await connect(); try { return await c.query(sql, values, options); } finally { c.release(); } } };
}
/** Throwaway databases that ci.yml and the scripts/test-*-databases.mjs container runners create without TLS. */
const DISPOSABLE_TEST_DATABASES: readonly string[] = ['guard_test', 'cost_test', 'backup_test', 'backup_restore', 'startup_test', 'pack_test'];
const PUBLIC_KEY_PEM = /^-----BEGIN PUBLIC KEY-----\r?\n(?:[A-Za-z0-9+/=]{1,76}\r?\n)+-----END PUBLIC KEY-----(?:\r?\n)?$/;

/**
 * Test-only server identity for a plaintext login to a throwaway MySQL 8 container. TYPECHECK_MYSQL_TEST_PUBLIC_KEY holds
 * the PUBLIC key the runner read from that container. It is ignored in production, with TLS, and for any other host or
 * database, so those logins stay exactly as they were. The driver never asks the server for its key.
 */
export function mySqlTestPublicKey(host: string, database: string, tls?: MySqlTls, env: NodeJS.ProcessEnv = process.env): string | undefined {
    const pem = env.TYPECHECK_MYSQL_TEST_PUBLIC_KEY;
    if (!pem || tls || env.ALLOW_DATABASE_TESTS !== 'true' || !['', 'development', 'test'].includes(env.NODE_ENV ?? '')) return undefined;
    // Exact text: "localhost" and short IPv4 forms depend on the resolver.
    if (!['127.0.0.1', '::1'].includes(host) || !DISPOSABLE_TEST_DATABASES.includes(database)) return undefined;
    // Check the label first: createPublicKey() also accepts a private key and derives the public half from it.
    let key: KeyObject | undefined;
    try { if (PUBLIC_KEY_PEM.test(pem)) key = createPublicKey(pem); } catch { /* refused below, without the value */ }
    assert(key?.asymmetricKeyType === 'rsa' && (key.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048, 'invalid_TYPECHECK_MYSQL_TEST_PUBLIC_KEY');
    return key.export({ type: 'spki', format: 'pem' }).toString();
}
/** The driver's own login plugin for MySQL 8's default account type, given the server key it would otherwise have to request. */
async function testAuthPlugins(serverPublicKey: string) {
    const driverName = 'mysql2';
    const { caching_sha2_password: plugin } = (await import(driverName)).default.authPlugins;
    return { caching_sha2_password: plugin({ serverPublicKey }) };
}
export async function openMySqlPool(connectionString: string, tls?: MySqlTls): Promise<MySqlPool> {
    const driverName = 'mysql2/promise';
    const { createPool } = await import(driverName);
    const url = new URL(connectionString);
    assert(url.protocol === 'mysql:', 'invalid_database_scheme');
    // Parse explicitly: URL query parameters must not override security/session options.
    assert(!url.search && !url.hash, 'mysql_url_options_not_supported');
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const database = decodeURIComponent(url.pathname.slice(1));
    const testKey = mySqlTestPublicKey(host, database, tls);
    const port = Number(url.port || 3306);
    const { servername, ...tlsOptions } = tls ?? {};
    // The driver checks the certificate against its own host option before it sends the login, and skips that check for
    // an IP address. So it is given the expected name as the host, and a socket to the real one.
    const target = servername === undefined ? { host } : { host: servername, stream: () => {
        const socket = connectTcp(port, host);
        socket.setNoDelay(true);
        socket.once('connect', () => socket.setKeepAlive(true));
        return socket;
    } };
    const raw: RawMySqlPool = createPool({ ...target, port,
        user: decodeURIComponent(url.username), password: decodeURIComponent(url.password), database,
        connectionLimit: 5, queueLimit: 100, connectTimeout: 10000, timezone: 'Z', charset: 'utf8mb4_bin',
        flags: ['-FOUND_ROWS'], jsonStrings: true, supportBigNumbers: true, bigNumberStrings: true,
        ssl: tls ? { ...tlsOptions, rejectUnauthorized: true, verifyIdentity: true } : undefined, multipleStatements: false,
        ...(testKey ? { authPlugins: await testAuthPlugins(testKey) } : {}) });
    const pool = wrapMySqlPool(raw, servername ?? host, tls);
    try { const c = await pool.connect(); c.release(); } catch (e) { await pool.end(); throw e; }
    return pool;
}
