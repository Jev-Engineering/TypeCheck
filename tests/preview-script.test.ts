import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../..', import.meta.url));
// The Docker build copies tests/ but not the preview scripts; the CI test job runs this from a full checkout.
const skip = !existsSync(root + 'scripts/preview.mjs') && 'scripts/preview.mjs is not in this build context';
test('local preview logs its real port and serves the production /setup and notices routes', { skip }, async t => {
    const child = spawn(process.execPath, ['scripts/preview.mjs'], { cwd: root, env: { ...process.env, PREVIEW_PORT: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => child.kill());
    let output = '';
    child.stdout.setEncoding('utf8');
    const line = await new Promise<string>((done, fail) => {
        child.stdout.on('data', chunk => { output += chunk; if (output.includes('\n')) done(output.split('\n')[0] ?? ''); });
        child.once('exit', code => fail(new Error(`preview exited ${code}`)));
    });
    assert.match(line, /^Read-only preview: http:\/\/127\.0\.0\.1:\d+ \u2014 synthetic data, not Discord authentication\.$/);
    assert.ok(!line.includes('\u00e2'), 'startup line is not double-encoded');
    const port = Number(/:(\d+) /.exec(line)?.[1]);
    assert.ok(port > 0 && port !== 4173, 'logs the bound port, not the default');
    const base = `http://127.0.0.1:${port}`;
    const setup = await fetch(base + '/setup');
    assert.equal(setup.status, 200);
    assert.match(setup.headers.get('content-type') ?? '', /^text\/html/);
    assert.equal(await setup.text(), await (await fetch(base + '/')).text());
    const notices = await fetch(base + '/vendor/THIRD_PARTY_NOTICES.txt');
    // The notices file exists only after `npm run build`; the route must be known either way.
    if (notices.status === 200) assert.match(notices.headers.get('content-type') ?? '', /^text\/plain/);
    else assert.deepEqual([notices.status, await notices.json()], [500, { error: 'preview_asset_missing_run_compile' }]);
    assert.equal((await fetch(base + '/no-such-page')).status, 404);
    child.kill();
    await once(child, 'exit');
});
