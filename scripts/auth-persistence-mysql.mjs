/**
 * MySQL counterpart of pg-test-guard.mjs for the browser sign-in suite: read-only checks that the server shows the named
 * disposable database, idle and without guilds. An account without the PROCESS privilege sees only its own sessions.
 */
import { OCCUPIED } from './pg-test-guard.mjs';
import { requireIdle, resolveTarget } from './pg-test-target.mjs';

async function inspect(pool, expectedDatabase) {
    const client = await pool.connect();
    let failure;
    try {
        await client.query('START TRANSACTION READ ONLY');
        const session = (await client.query("SELECT DATABASE() AS db, IS_USED_LOCK('typecheck:leader') AS leader, IS_USED_LOCK('typecheck:migrate') AS migrating")).rows[0];
        const others = (await client.query('SELECT COUNT(*) AS n FROM information_schema.PROCESSLIST WHERE DB=DATABASE() AND ID<>CONNECTION_ID()')).rows[0];
        const tables = (await client.query('SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE()')).rows;
        const reasons = [];
        if (session?.db !== expectedDatabase) reasons.push('connected_to_another_database');
        const present = new Set(tables.map(table => table.name));
        for (const { reason, table, where } of OCCUPIED) {
            if (!present.has(table)) continue;
            const row = (await client.query(`SELECT EXISTS(SELECT 1 FROM ${table} WHERE ${where}) AS found`)).rows[0];
            if (Number(row?.found ?? 1) !== 0) reasons.push(reason);
        }
        if (Number(others?.n ?? 1) !== 0) reasons.push('other_sessions_active');
        if (!session || session.leader !== null || session.migrating !== null) reasons.push('typecheck_lock_held');
        await client.query('ROLLBACK');
        return reasons;
    } catch (error) {
        failure = error;
        throw error;
    } finally {
        client.release(failure);
    }
}

export async function guardMySql(openPool, env = process.env, { resolver, waitMs } = {}) {
    const target = await resolveTarget(env, 'mysql', resolver);
    const pool = await openPool(target.url);
    try {
        await requireIdle(() => inspect(pool, target.database), env, waitMs);
        return { ...target, pool };
    } catch (error) {
        await pool.end();
        throw error;
    }
}
