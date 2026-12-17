import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { classifyMigration, classifyChanges, decide } from './release-guard.mjs';

const expandSql = "CREATE TABLE IF NOT EXISTS t (id INT); CREATE INDEX t_id ON t(id); INSERT INTO schema_migrations(version) VALUES('005');";

test('shipped migrations 002 through 005 are expand-only for both databases and have PG/MySQL parity', async () => {
    const pgFiles = (await readdir('db')).filter(f => f.endsWith('.sql')).sort();
    const mysqlFiles = (await readdir('db/mysql')).filter(f => f.endsWith('.sql')).sort();
    assert.deepEqual(pgFiles, mysqlFiles, 'db/*.sql and db/mysql/*.sql must stay in parity');
    for (const required of ['001_initial.sql', '002_usage.sql', '003_historical.sql', '004_packs.sql', '005_indexes_and_precision.sql']) {
        assert.ok(pgFiles.includes(required), `missing shipped migration ${required}`);
    }
    const shippedUpgrades = pgFiles.filter(f => f !== '001_initial.sql');
    assert.ok(shippedUpgrades.length >= 4);
    for (const name of shippedUpgrades) {
        for (const file of [`db/${name}`, `db/mysql/${name}`]) {
            assert.deepEqual(classifyMigration(await readFile(file, 'utf8')), { kind: 'expand' }, file);
        }
    }
    const pg005 = await readFile('db/005_indexes_and_precision.sql', 'utf8');
    const mysql005 = await readFile('db/mysql/005_indexes_and_precision.sql', 'utf8');
    assert.ok(mysql005.includes("CAST(JSON_UNQUOTE(JSON_EXTRACT(data, '$.messageId')) AS CHAR(32)) COLLATE utf8mb4_bin"));
    assert.equal(classifyChanges([
        { status: 'A', path: 'db/005_indexes_and_precision.sql', sql: pg005 },
        { status: 'A', path: 'db/mysql/005_indexes_and_precision.sql', sql: mysql005 },
    ]).migrations, 'expand');
});

test('destructive, in-place, unique-on-existing, or empty schema changes are not expand-only', () => {
    for (const sql of [
        '',
        '   -- comment only',
        'ALTER TABLE guilds ADD COLUMN x INT',
        'DROP TABLE usage_daily',
        'UPDATE guilds SET settings = NULL',
        'DELETE FROM jobs',
        'INSERT INTO guilds(id) VALUES (1)',
        'CREATE UNIQUE INDEX i ON guilds(id)',
        'CREATE UNIQUE INDEX IF NOT EXISTS i ON guilds(id)',
        'CREATE INDEX CONCURRENTLY i ON guilds(id)',
        'RENAME TABLE a TO b',
    ])
        assert.equal(classifyMigration(sql).kind, 'incompatible', sql);
    assert.equal(classifyMigration("CREATE TABLE IF NOT EXISTS t (id INT); CREATE UNIQUE INDEX t_id ON t(id); INSERT INTO t SELECT 1; INSERT INTO schema_migrations(version) VALUES('003')").kind, 'expand');
    assert.equal(classifyMigration("CREATE INDEX i ON guilds(id); CREATE INDEX IF NOT EXISTS j ON action_ledger(guild_id, created_at DESC); INSERT INTO schema_migrations(version) VALUES('005')").kind, 'expand');
    assert.equal(classifyMigration("CREATE INDEX idx_image_evaluations_guild_message ON image_evaluations(guild_id, (CAST(JSON_UNQUOTE(JSON_EXTRACT(data, '$.messageId')) AS CHAR(32)) COLLATE utf8mb4_bin)); INSERT INTO schema_migrations(version) VALUES('005') ON DUPLICATE KEY UPDATE version=version;").kind, 'expand');
});

test('editing or deleting a shipped migration is incompatible', () => {
    assert.equal(classifyChanges([{ status: 'M', path: 'db/001_initial.sql' }]).migrations, 'incompatible');
    assert.equal(classifyChanges([{ status: 'D', path: 'db/mysql/002_usage.sql' }]).migrations, 'incompatible');
    assert.equal(classifyChanges([{ status: 'M', path: 'server/http.ts' }]).migrations, 'none');
});

test('non-.sql files under db/ never trigger expand migrations or false blocks', () => {
    for (const change of [
        [{ status: 'A', path: 'db/README.md' }],
        [{ status: 'M', path: 'db/README.md' }],
        [{ status: 'D', path: 'db/mysql/NOTES.txt' }],
        [{ status: 'A', path: 'db/notes/design.md' }],
    ]) {
        assert.deepEqual(classifyChanges(change), { migrations: 'none', files: [] });
    }
    const mixed = classifyChanges([
        { status: 'A', path: 'db/README.md' },
        { status: 'A', path: 'db/005_feature.sql', sql: expandSql },
        { status: 'A', path: 'db/mysql/005_feature.sql', sql: expandSql },
    ]);
    assert.equal(mixed.migrations, 'expand');
    assert.deepEqual(mixed.files, ['db/005_feature.sql', 'db/mysql/005_feature.sql']);
});

test('added migrations require PostgreSQL and MySQL filename parity and valid paths', () => {
    const pgOnly = classifyChanges([{ status: 'A', path: 'db/005_feature.sql', sql: expandSql }]);
    assert.equal(pgOnly.migrations, 'incompatible');
    assert.match(pgOnly.reasons.join('\n'), /missing matching MySQL migration/);

    const mysqlOnly = classifyChanges([{ status: 'A', path: 'db/mysql/005_feature.sql', sql: expandSql }]);
    assert.equal(mysqlOnly.migrations, 'incompatible');
    assert.match(mysqlOnly.reasons.join('\n'), /missing matching PostgreSQL migration/);

    const mismatched = classifyChanges([
        { status: 'A', path: 'db/005_feature.sql', sql: expandSql },
        { status: 'A', path: 'db/mysql/005_other.sql', sql: expandSql },
    ]);
    assert.equal(mismatched.migrations, 'incompatible');

    const nested = classifyChanges([{ status: 'A', path: 'db/other/005_feature.sql', sql: expandSql }]);
    assert.equal(nested.migrations, 'incompatible');
    assert.match(nested.reasons.join('\n'), /unexpected migration path/);

    const upperExt = classifyChanges([{ status: 'A', path: 'db/005_feature.SQL', sql: expandSql }]);
    assert.equal(upperExt.migrations, 'incompatible');
    assert.match(upperExt.reasons.join('\n'), /unexpected migration path/);
});

test('ordering: forward deploys proceed, older commits need an explicit compatible rollback', () => {
    const none = { migrations: 'none', files: [] }, expand = { migrations: 'expand', files: ['db/003.sql'] }, bad = { migrations: 'incompatible', files: ['db/003.sql'], reasons: ['x'] };
    assert.equal(decide({ relation: 'forward', rollback: false, changes: expand }).action, 'deploy');
    assert.equal(decide({ relation: 'forward', rollback: false, changes: bad }).proceed, false);
    assert.equal(decide({ relation: 'older', rollback: false, changes: none }).reason, 'candidate_older_than_live_release');
    assert.equal(decide({ relation: 'older', rollback: true, changes: expand }).action, 'rollback');
    assert.equal(decide({ relation: 'older', rollback: true, changes: bad }).reason, 'rollback_target_incompatible_with_live_schema');
    assert.equal(decide({ relation: 'diverged', rollback: true, changes: none }).proceed, false);
    assert.equal(decide({ relation: 'same', rollback: false, changes: none }).action, 'redeploy');
});
