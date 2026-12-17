// Static checks for the release supply chain: CI gates production deployment, so its actions,
// runners and images must be immutable, and the runtime image must not ship build-only files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';

const workflows = await Promise.all((await readdir('.github/workflows')).filter(f => f.endsWith('.yml'))
    .map(async f => ({ file: f, text: await readFile(`.github/workflows/${f}`, 'utf8') })));
const lines = text => text.split(/\r?\n/);

test('every workflow action is pinned to a full commit SHA', () => {
    for (const { file, text } of workflows)
        for (const line of lines(text).filter(l => /^\s*(?:-\s+)?uses:/.test(l)))
            assert.match(line, /uses:\s+[\w.-]+\/[\w./-]+@[0-9a-f]{40}(?:\s+#.*)?$/, `${file}: ${line.trim()}`);
});
test('every workflow job has a fixed runner and an explicit timeout', () => {
    for (const { file, text } of workflows) {
        const runners = lines(text).filter(l => /^\s+runs-on:/.test(l));
        assert.ok(runners.length > 0, file);
        for (const line of runners) assert.doesNotMatch(line, /-latest\b/, `${file}: ${line.trim()}`);
        assert.equal(lines(text).filter(l => /^\s+timeout-minutes:\s*\d+/.test(l)).length, runners.length, `${file}: timeout-minutes per job`);
    }
});
test('CI pipes keep failures: steps run under bash with pipefail and log outside tracked evidence', () => {
    const ci = workflows.find(w => w.file === 'ci.yml').text;
    assert.match(ci, /^defaults:\r?\n\s+run:\r?\n\s+shell: bash\r?$/m);
    assert.doesNotMatch(ci, />>?\s*evidence\//, 'redirecting output into evidence/ hides it from the job log');
    assert.doesNotMatch(ci, /tee (?:-a )?evidence\//);
});
test('container and service images are pinned by digest', async () => {
    const images = [...workflows.flatMap(w => lines(w.text)), ...lines(await readFile('docker-compose.yml', 'utf8'))]
        .filter(l => /^\s+image:/.test(l));
    assert.ok(images.length >= 3);
    for (const line of images) assert.match(line, /image:\s+\S+@sha256:[0-9a-f]{64}\s*$/, line.trim());
    for (const line of lines(await readFile('Dockerfile', 'utf8')).filter(l => /^FROM /.test(l)))
        assert.match(line, /^FROM \S+@sha256:[0-9a-f]{64}(?: AS \w+)?\s*$/, line);
});
test('the runtime image drops compiled tests, source maps and build-only packages', async () => {
    const dockerfile = (await readFile('Dockerfile', 'utf8')).replace(/\\\r?\n/g, ' ');
    const build = lines(dockerfile).find(l => l.startsWith('RUN npm run build'));
    assert.ok(build, 'build step');
    assert.doesNotMatch(build, /npm test/, 'npm test would run tsc a second time');
    assert.match(build, /npm uninstall [^&]*\btypescript esbuild @types\/node @discord\/embedded-app-sdk\b/);
    assert.match(build, /rm -rf dist\/tests\b/);
    assert.match(build, /find dist -name '\*\.js\.map' -delete/);
    // The runtime stage copies dist only from the build stage, after that cleanup.
    assert.match(dockerfile, /^COPY --from=build \/app\/dist \.\/dist\r?$/m);
});
