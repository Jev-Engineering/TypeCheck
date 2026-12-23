/**
 * Runs the browser sign-in suite on one disposable database, PostgreSQL or MySQL, chosen by TEST_DATABASE_URL.
 *   ALLOW_DATABASE_TESTS=true TEST_DATABASE_URL=postgresql://user:password@localhost:5432/guard_test node scripts/test-auth-persistence.mjs
 *   ALLOW_DATABASE_TESTS=true TEST_DATABASE_URL=mysql://user:password@127.0.0.1:3306/guard_test node scripts/test-auth-persistence.mjs
 * The guard runs before anything else and refuses a database that is busy, holds guilds or is not one of the disposable
 * names. This suite deletes only its own rows, so shared rows left by earlier suites in the same CI database are fine.
 */
import { migrateDatabase } from '../dist/server/database.js';
import { MySqlStore, openMySqlPool } from '../dist/server/mysql.js';
import { openPool, PostgresStore } from '../dist/server/postgres.js';
import { guardMySql } from './auth-persistence-mysql.mjs';
import { authPersistence } from './auth-persistence.mjs';
import { guardPostgres } from './pg-test-guard.mjs';
import { engineOf } from './pg-test-target.mjs';

const engine = engineOf(process.env.TEST_DATABASE_URL);
const { pool } = engine === 'mysql' ? await guardMySql(openMySqlPool) : await guardPostgres(openPool, process.env, { wholeDatabase: false });
try {
    await migrateDatabase(pool, engine);
    await authPersistence({ pool, engine, Store: engine === 'mysql' ? MySqlStore : PostgresStore });
} finally {
    await pool.end();
}
