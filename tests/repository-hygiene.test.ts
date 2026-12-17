import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

// These checks read the source checkout. The Docker build stage copies only the runtime
// sources (no .git, manifest or Docker files), so there they are skipped.
function trackedFiles(): string[] | null {
    try { return execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\0').filter(Boolean); }
    catch { return null; }
}
const regenerate = "regenerate with: git ls-files -z | LC_ALL=C sort -z | grep -zv '^SHA256SUMS$' | xargs -0 sha256sum > SHA256SUMS";
const lines = (file: string) => readFileSync(file, 'utf8').split(/\r?\n/).filter(l => l.trim() !== '');

test('the root SHA256SUMS lists every tracked file exactly once, and nothing else', t => {
    const tracked = trackedFiles();
    if (!tracked || !existsSync('SHA256SUMS')) return t.skip('not a git checkout');
    const listed = lines('SHA256SUMS').map(l => {
        const m = /^[0-9a-f]{64} [ *](.+)$/.exec(l);
        assert.ok(m, `malformed SHA256SUMS line: ${l}`);
        return m[1]!;
    });
    assert.equal(new Set(listed).size, listed.length, 'duplicate SHA256SUMS entries');
    const expected = new Set(tracked.filter(f => f !== 'SHA256SUMS'));
    assert.deepEqual(listed.filter(f => !expected.has(f)), [], `SHA256SUMS lists files that are not tracked; ${regenerate}`);
    assert.deepEqual([...expected].filter(f => !listed.includes(f)), [], `tracked files missing from SHA256SUMS; ${regenerate}`);
});

test('no AI session notes are committed under evidence/', t => {
    const tracked = trackedFiles();
    if (!tracked) return t.skip('not a git checkout');
    assert.deepEqual(tracked.filter(f => /^evidence\/claude-/.test(f)), []);
});

test('.dockerignore keeps non-runtime trees out of the build context without hiding anything the Dockerfile copies', t => {
    if (!existsSync('.dockerignore') || !existsSync('Dockerfile')) return t.skip('Docker files not present');
    const ignored = new Set(lines('.dockerignore').map(l => l.trim().replace(/\/$/, '')));
    for (const dir of ['evidence', 'starters', 'docs', 'assets', 'planning', 'fixtures']) assert.ok(ignored.has(dir), `${dir} should be in .dockerignore`);
    const copied = lines('Dockerfile').filter(l => /^COPY\s/.test(l) && !/--from=/.test(l))
        .flatMap(l => l.trim().split(/\s+/).slice(1, -1).filter(a => !a.startsWith('--')));
    assert.ok(copied.length > 0, 'Dockerfile COPY sources');
    for (const source of copied) {
        const parts = source.replace(/^\.\//, '').replace(/\/$/, '').split('/');
        for (let i = 1; i <= parts.length; i++) assert.ok(!ignored.has(parts.slice(0, i).join('/')), `${source} is copied by the Dockerfile but excluded by .dockerignore`);
    }
});
