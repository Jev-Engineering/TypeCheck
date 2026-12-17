import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { classifyMigration, classifyChanges, decide } from './release-guard.mjs';

test('every shipped migration after 001 is expand-only for both databases', async () => {
    const pg = (await readdir('db')).filter(f => f.endsWith('.sql')).sort();
    const mysql = (await readdir('db/mysql')).filter(f => f.endsWith('.sql')).sort();
    assert.deepEqual(pg, mysql, 'each migration ships for PostgreSQL and MySQL');
    const later = pg.filter(f => f > '002');
    for (const name of ['002_usage.sql', '003_historical.sql', '004_packs.sql']) assert.ok(later.includes(name), name);
    for (const file of later.flatMap(f => [`db/${f}`, `db/mysql/${f}`]))
        assert.deepEqual(classifyMigration(await readFile(file, 'utf8')), { kind: 'expand' }, file);
});
test('shipped migrations added together are admitted as one expand-only release', async () => {
    const changes = [];
    for (const f of ['002_usage.sql', '003_historical.sql', '004_packs.sql'])
        for (const path of [`db/${f}`, `db/mysql/${f}`]) changes.push({ status: 'A', path, sql: await readFile(path, 'utf8') });
    assert.equal(classifyChanges(changes).migrations, 'expand');
});
test('files under db/ that are not SQL migrations neither migrate nor block', () => {
    for (const status of ['A', 'M', 'D'])
        assert.deepEqual(classifyChanges([{ status, path: 'db/README.md' }, { status, path: 'db/mysql/notes.txt' }]), { migrations: 'none', files: [] }, status);
    const sql = 'CREATE TABLE IF NOT EXISTS t (id INT)';
    const added = classifyChanges([{ status: 'A', path: 'db/README.md' }, { status: 'A', path: 'db/005_t.sql', sql }, { status: 'A', path: 'db/mysql/005_t.sql', sql }]);
    assert.deepEqual(added, { migrations: 'expand', files: ['db/005_t.sql', 'db/mysql/005_t.sql'], reasons: [] });
});
test('a migration added for only one database is incompatible', () => {
    const sql = 'CREATE TABLE IF NOT EXISTS t (id INT)';
    const pgOnly = classifyChanges([{ status: 'A', path: 'db/005_t.sql', sql }]);
    assert.equal(pgOnly.migrations, 'incompatible');
    assert.match(pgOnly.reasons.join(), /db\/005_t\.sql: no matching db\/mysql\/005_t\.sql/);
    const mysqlOnly = classifyChanges([{ status: 'A', path: 'db/mysql/005_t.sql', sql }, { status: 'A', path: 'db/005_other.sql', sql }]);
    assert.equal(mysqlOnly.migrations, 'incompatible');
    assert.equal(mysqlOnly.reasons.length, 2);
});
test('destructive or in-place schema changes are not expand-only', () => {
    for (const sql of ['ALTER TABLE guilds ADD COLUMN x INT', 'DROP TABLE usage_daily', 'UPDATE guilds SET settings = NULL', 'DELETE FROM jobs', 'INSERT INTO guilds(id) VALUES (1)', 'CREATE INDEX i ON guilds(id)', 'RENAME TABLE a TO b'])
        assert.equal(classifyMigration(sql).kind, 'incompatible', sql);
    assert.equal(classifyMigration('CREATE TABLE IF NOT EXISTS t (id INT); CREATE INDEX t_id ON t(id); INSERT INTO t SELECT 1; INSERT INTO schema_migrations(version) VALUES(\'003\')').kind, 'expand');
});
test('editing or deleting a shipped migration is incompatible', () => {
    assert.equal(classifyChanges([{ status: 'M', path: 'db/001_initial.sql' }]).migrations, 'incompatible');
    assert.equal(classifyChanges([{ status: 'D', path: 'db/mysql/002_usage.sql' }]).migrations, 'incompatible');
    assert.equal(classifyChanges([{ status: 'M', path: 'db/003_historical.sql' }, { status: 'M', path: 'db/mysql/003_historical.sql' }]).migrations, 'incompatible');
    assert.equal(classifyChanges([{ status: 'M', path: 'server/http.ts' }]).migrations, 'none');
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
