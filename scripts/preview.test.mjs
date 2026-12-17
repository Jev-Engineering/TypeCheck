import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { resolve } from 'node:path';
import { test } from 'node:test';

function rawRequest(port, method, rawPath) {
    return new Promise((resolvePromise, reject) => {
        const req = http.request(
            {
                host: '127.0.0.1',
                port,
                method,
                path: rawPath,
            },
            res => {
                const chunks = [];
                res.on('data', chunk => chunks.push(chunk));
                res.on('end', () => {
                    resolvePromise({
                        status: res.statusCode ?? 0,
                        contentType: String(res.headers['content-type'] ?? ''),
                        body: Buffer.concat(chunks).toString('utf8'),
                    });
                });
            },
        );
        req.on('error', reject);
        req.end();
    });
}

test('scripts/preview.mjs serves /setup, notices, modular JS routes, rejects traversal, and logs bound port without mojibake', async t => {
    const root = process.cwd();
    const noticesPath = resolve(root, 'dist/activity/vendor/THIRD_PARTY_NOTICES.txt');
    let createdTempNotices = false;
    if (!existsSync(noticesPath)) {
        await mkdir(resolve(root, 'dist/activity/vendor'), { recursive: true });
        await writeFile(noticesPath, 'Synthetic test third-party notice\n', 'utf8');
        createdTempNotices = true;
        t.after(async () => {
            if (createdTempNotices) {
                await rm(noticesPath, { force: true });
            }
        });
    }

    const child = spawn(process.execPath, [resolve(root, 'scripts/preview.mjs')], {
        cwd: root,
        env: { ...process.env, PREVIEW_PORT: '0' },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    t.after(() => {
        child.kill('SIGTERM');
    });

    const startupLine = await new Promise((resolveLine, rejectLine) => {
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => {
            rejectLine(new Error(`preview.mjs did not start in time. stderr=${stderr}`));
        }, 10000);
        child.stdout.on('data', chunk => {
            stdout += chunk.toString('utf8');
            const nl = stdout.indexOf('\n');
            if (nl !== -1) {
                clearTimeout(timer);
                resolveLine(stdout.slice(0, nl));
            }
        });
        child.stderr.on('data', chunk => {
            stderr += chunk.toString('utf8');
        });
        child.on('exit', code => {
            clearTimeout(timer);
            rejectLine(new Error(`preview.mjs exited early (${code}): ${stderr}`));
        });
    });

    assert.ok(!startupLine.includes('â€”'), `Mojibake found in startup line: ${startupLine}`);
    assert.ok(startupLine.includes('—'), `Expected UTF-8 em dash in startup line: ${startupLine}`);
    const portMatch = /http:\/\/127\.0\.0\.1:(\d+)/.exec(startupLine);
    assert.ok(portMatch, `Expected bound port in startup line: ${startupLine}`);
    const port = Number(portMatch[1]);
    assert.ok(port > 0 && port !== 4173, `Expected ephemeral bound port, got ${port}`);

    const setupRes = await rawRequest(port, 'GET', '/setup');
    assert.equal(setupRes.status, 200);
    assert.match(setupRes.contentType, /^text\/html/);
    assert.match(setupRes.body, /\/activity\/src\/main\.js/);

    const browserSessionRes = await rawRequest(port, 'POST', '/api/auth/browser/session');
    assert.equal(browserSessionRes.status, 401);

    const noticesRes = await rawRequest(port, 'GET', '/vendor/THIRD_PARTY_NOTICES.txt');
    assert.equal(noticesRes.status, 200);
    assert.match(noticesRes.contentType, /^text\/plain/);
    assert.ok(noticesRes.body.length > 0);

    for (const modulePath of [
        '/activity/src/main.js',
        '/activity/src/state.js',
        '/activity/src/dom.js',
        '/activity/src/modal.js',
        '/activity/src/api.js',
        '/activity/src/onboarding.js',
        '/activity/src/pages/overview.js',
        '/activity/src/pages/library.js',
        '/activity/src/pages/rules.js',
        '/activity/src/pages/logs.js',
        '/activity/src/pages/permissions.js',
        '/activity/src/pages/settings.js',
        '/activity/src/pages/packs.js',
        '/activity/src/pages/costs.js',
        '/activity/src/pages/historical.js',
        '/activity/src/pages/setup.js',
        '/shared/domain.js',
        '/shared/canonical.js',
    ]) {
        const res = await rawRequest(port, 'GET', modulePath);
        assert.equal(res.status, 200, `Expected 200 for ${modulePath}, got ${res.status}`);
        assert.match(res.contentType, /^text\/javascript/);
        assert.ok(res.body.length > 0);
    }

    for (const badPath of [
        '/activity/src/../server/http.js',
        '/activity/src/pages/../../server/http.js',
        '/activity/src/%2e%2e/server/http.js',
        '/activity/src/pages/%2e%2e%2fmain.js',
        '/activity/src/Main.js',
        '/activity/src/nonexistent-module.js',
        '/shared/../server/http.js',
        '/shared/%2e%2e/package.json',
    ]) {
        const res = await rawRequest(port, 'GET', badPath);
        assert.equal(res.status, 404, `Expected 404 for ${badPath}, got ${res.status}`);
    }
});

test('preview and Kaggle benchmark scripts have LF line endings, no hardcoded Windows paths, and no mojibake', async () => {
    for (const script of [
        'scripts/preview.mjs',
        'scripts/kaggle-benchmark.mjs',
        'scripts/kaggle-benchmark.test.mjs',
        'scripts/prepare-kaggle-benchmark.py',
        'scripts/summarize-kaggle-benchmark.py',
    ]) {
        const source = await readFile(resolve(process.cwd(), script), 'utf8');
        assert.ok(!source.includes('\r\n'), `CRLF found in ${script}`);
        assert.ok(!source.includes('G:/datasets-deleteme'), `Hardcoded Windows path in ${script}`);
        assert.ok(!source.includes('â€”'), `Mojibake found in ${script}`);
    }
});
