import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkContent, checkFormatting } from './check-formatting.mjs';

test('checkContent detects CRLF and mid-file imports while exempting legacy 002 migrations', async () => {
    const cleanTs = [
        "import { foo } from './foo.js';",
        "import type { Bar } from './bar.js';",
        'export const url = import.meta.url;',
        "export async function load() { return import('./baz.js'); }",
        "export const text = 'not a\\nimport x from \"y\"';",
        '',
    ].join('\n');
    assert.deepEqual(await checkContent('server/example.ts', cleanTs), []);

    const crlfErrors = await checkContent('server/example.ts', 'export const a = 1;\r\n');
    assert.equal(crlfErrors.length, 1);
    assert.match(crlfErrors[0], /CRLF/);

    // Immutable legacy 002 migrations are exempted from CRLF check
    assert.deepEqual(await checkContent('db/002_usage.sql', 'CREATE TABLE t (id INT);\r\n'), []);
    assert.deepEqual(await checkContent('db/mysql/002_usage.sql', 'CREATE TABLE t (id INT);\r\n'), []);

    // Non-exempt SQL migrations must use LF
    const sqlCrlf = await checkContent('db/005_indexes_and_precision.sql', 'SELECT 1;\r\n');
    assert.equal(sqlCrlf.length, 1);

    // Mid-file import declaration in TS fails with line number
    const midImport = [
        "import { a } from './a.js';",
        'export const x = 1;',
        "import { b } from './b.js';",
        '',
    ].join('\n');
    const midErrors = await checkContent('server/bad.ts', midImport);
    assert.equal(midErrors.length, 1);
    assert.match(midErrors[0], /server\/bad\.ts:3: mid-file import/);
});

test('checkFormatting scans directories and reports CRLF and mid-file imports accurately', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'tc-check-formatting-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    await mkdir(join(dir, 'server'), { recursive: true });
    await mkdir(join(dir, 'db', 'mysql'), { recursive: true });
    await writeFile(join(dir, 'server', 'ok.ts'), "import { x } from './x.js';\nexport const y = x;\n");
    await writeFile(join(dir, 'server', 'crlf.ts'), 'export const bad = 1;\r\n');
    await writeFile(join(dir, 'server', 'mid.ts'), "export const a = 1;\nimport { b } from './b.js';\n");
    await writeFile(join(dir, 'db', '002_usage.sql'), 'SELECT 1;\r\n');
    await writeFile(join(dir, 'db', 'mysql', '002_usage.sql'), 'SELECT 1;\r\n');

    const result = await checkFormatting(['server', 'db'], dir);
    assert.equal(result.errors.length, 2);
    assert.ok(result.errors.some(e => e.includes('server/crlf.ts') && e.includes('CRLF')));
    assert.ok(result.errors.some(e => e.includes('server/mid.ts:2: mid-file import')));
});
