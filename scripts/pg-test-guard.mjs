/**
 * Refuses to run a PostgreSQL suite unless the server itself shows an idle, isolated, disposable database.
 * Several suite steps act on the whole database: claim() takes any guild's job, leader election resets every interrupted
 * job and action, and maintenance() applies retention to every guild. The guard therefore runs before all of them, inside
 * read-only transactions, and returns the only pool and URL the suite may use.
 */
import { requireIdle, resolveTarget } from './pg-test-target.mjs';

const SESSION_SQL = `SELECT current_database() AS database, current_schema() AS schema, pg_is_in_recovery() AS replica,
    (SELECT count(*)::int FROM pg_stat_activity
        WHERE datname=current_database() AND pid<>pg_backend_pid()
        AND backend_type IS DISTINCT FROM 'autovacuum worker' AND backend_type IS DISTINCT FROM 'parallel worker') AS sessions,
    (SELECT count(*)::int FROM pg_prepared_xacts WHERE database=current_database()) AS prepared,
    (SELECT count(*)::int FROM pg_locks WHERE locktype='advisory' AND classid=21474199
        AND database=(SELECT oid FROM pg_database WHERE datname=current_database())) AS locks`;
const TABLES_SQL = `SELECT n.nspname AS schema, c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE c.relkind IN ('r','p','f') AND n.nspname<>'information_schema' AND n.nspname !~ '^pg_'`;

/** Rows that show a real or busy store. Table names are fixed here and never come from the server. */
export const OCCUPIED = Object.freeze([
    { reason: 'guilds_present', table: 'guilds', where: 'TRUE' },
    { reason: 'jobs_in_flight', table: 'jobs', where: "status IN ('queued','processing')" },
    { reason: 'actions_in_flight', table: 'action_ledger', where: "status='attempting'" },
    { reason: 'application_gateway_present', table: 'durable_work', where: "id LIKE 'gateway:%'" },
]);

/**
 * Tables that maintenance() deletes from. Some of these rows belong to no guild, such as sign-in nonces and shared
 * delays, so an empty guilds table does not show that they are absent. Any row counts, also one that is not yet due.
 */
const PRUNED_TABLES = ['auth_nonces', 'durable_work', 'sessions', 'jobs', 'action_ledger', 'seen_attachments', 'image_evaluations',
    'moderation_events', 'audit_events', 'calibration_trials', 'usage_attempts', 'usage_legacy', 'usage_daily'];
export const WHOLE_DATABASE = Object.freeze([
    ...OCCUPIED,
    ...PRUNED_TABLES.map(table => ({ reason: `${table}_rows_present`, table, where: 'TRUE' })),
]);

async function inspect(pool, expectedDatabase, checks) {
    const client = await pool.connect();
    let failure;
    try {
        await client.query('BEGIN TRANSACTION READ ONLY');
        const session = (await client.query(SESSION_SQL)).rows[0];
        const tables = (await client.query(TABLES_SQL)).rows;
        const reasons = [];
        if (session?.database !== expectedDatabase) reasons.push('connected_to_another_database');
        if (session?.schema !== 'public' || tables.some(table => table.schema !== 'public')) reasons.push('unexpected_schema');
        if (session?.replica !== false) reasons.push('server_is_a_replica');
        if (session?.prepared !== 0) reasons.push('prepared_transactions_present');
        const present = new Set(tables.filter(table => table.schema === 'public').map(table => table.name));
        for (const { reason, table, where } of checks) {
            if (!present.has(table)) continue;
            const row = (await client.query(`SELECT EXISTS(SELECT 1 FROM public.${table} WHERE ${where}) AS found`)).rows[0];
            if (row?.found !== false) reasons.push(reason);
        }
        if (session?.sessions !== 0) reasons.push('other_sessions_active');
        if (session?.locks !== 0) reasons.push('typecheck_lock_held');
        await client.query('ROLLBACK');
        return reasons;
    } catch (error) {
        failure = error;
        throw error;
    } finally {
        // A failed inspection leaves an open transaction, so that connection is discarded instead of pooled.
        client.release(failure ? true : undefined);
    }
}

/**
 * `wholeDatabase` is on unless a caller turns it off. Only a suite that never claims, elects a leader or runs maintenance
 * may do so: it touches its own new rows alone, and can follow suites that leave shared rows behind.
 */
export async function guardPostgres(openPool, env = process.env, { resolver, waitMs, wholeDatabase = true } = {}) {
    const target = await resolveTarget(env, 'postgres', resolver);
    const pool = await openPool(target.url);
    const checks = wholeDatabase ? WHOLE_DATABASE : OCCUPIED;
    try {
        await requireIdle(() => inspect(pool, target.database, checks), env, waitMs);
        return { ...target, pool };
    } catch (error) {
        await pool.end();
        throw error;
    }
}
