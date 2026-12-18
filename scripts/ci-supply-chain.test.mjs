import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { collectThirdPartyNotices, extractBundledNoticeSources } from './bundle-sdk.mjs';

const ROOT = process.cwd();

function joinContinuations(text) {
    return text.replace(/\\\n\s*/g, ' ');
}

function parseWorkflowJobs(yamlText) {
    const lines = yamlText.split('\n');
    const jobsIndex = lines.findIndex(line => /^jobs:\s*$/.test(line));
    assert.notEqual(jobsIndex, -1, 'Workflow must define a top-level jobs section');

    const jobs = new Map();
    let currentJob = null;
    for (let i = jobsIndex + 1; i < lines.length; i++) {
        const line = lines[i];
        if (/^\S/.test(line) && !line.startsWith('#')) {
            break;
        }
        const jobMatch = /^  ([a-zA-Z0-9_-]+):\s*$/.exec(line);
        if (jobMatch) {
            currentJob = { name: jobMatch[1], lines: [] };
            jobs.set(currentJob.name, currentJob);
            continue;
        }
        if (currentJob) {
            currentJob.lines.push(line);
        }
    }
    return jobs;
}

test('ci.yml pins every action to a 40-char commit SHA, pins ubuntu-24.04, sets timeouts, and pins service/scanner images by digest', async () => {
    const ciText = await readFile(resolve(ROOT, '.github/workflows/ci.yml'), 'utf8');
    assert.ok(!ciText.includes('\r\n'), '.github/workflows/ci.yml must use LF line endings');
    assert.match(ciText, /^name:\s*Validate\s*$/m, 'Workflow name must stay Validate for deploy.yml workflow_run');
    assert.match(ciText, /^permissions:\n  contents:\s*read\s*$/m);
    assert.match(ciText, /^defaults:\n  run:\n    shell:\s*bash\s*$/m);

    // Every uses: line must pin a 40-char lowercase hexadecimal commit SHA.
    const usesLines = [...ciText.matchAll(/^\s*-?\s*uses:\s*(.+)$/gm)].map(m => m[1].trim());
    assert.ok(usesLines.length >= 6, `Expected at least 6 uses: entries, found ${usesLines.length}`);
    for (const ref of usesLines) {
        assert.match(
            ref,
            /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._/-]+@[0-9a-f]{40}(?:\s+#.*)?$/,
            `Action reference must be pinned to a 40-char commit SHA: ${ref}`,
        );
    }

    // No floating ubuntu-latest anywhere.
    assert.doesNotMatch(ciText, /\bubuntu-latest\b/, 'ci.yml must not use floating ubuntu-latest');

    // Every job must declare ubuntu-24.04 and an explicit timeout-minutes.
    const jobs = parseWorkflowJobs(ciText);
    assert.ok(jobs.has('mysql') && jobs.has('tests'), 'ci.yml must define mysql and tests jobs');
    for (const [name, job] of jobs) {
        const block = job.lines.join('\n');
        assert.match(block, /^    runs-on:\s*ubuntu-24\.04\s*$/m, `Job ${name} must pin runs-on: ubuntu-24.04`);
        const timeoutMatch = /^    timeout-minutes:\s*(\d+)\s*$/m.exec(block);
        assert.ok(timeoutMatch, `Job ${name} must set explicit timeout-minutes`);
        const minutes = Number(timeoutMatch[1]);
        assert.ok(minutes >= 5 && minutes <= 60, `Job ${name} timeout-minutes (${minutes}) out of expected bounds`);
    }

    // Every service image and Trivy image must be pinned by @sha256 digest.
    const imageLines = [...ciText.matchAll(/^\s*image:\s*(\S+)\s*$/gm)].map(m => m[1]);
    assert.ok(imageLines.length >= 2, 'Expected mysql and postgres service images');
    for (const img of imageLines) {
        assert.match(img, /@sha256:[0-9a-f]{64}$/, `Service image must be pinned by digest: ${img}`);
    }
    const ciFlat = joinContinuations(ciText);
    assert.doesNotMatch(ciText, /^\s*image:\s*(?:mysql:8\.0|postgres:16)\s*$/m);
    assert.match(ciFlat, /aquasec\/trivy@sha256:[0-9a-f]{64}\s+fs\s+--scanners\s+vuln\s+--severity\s+HIGH,CRITICAL\s+--exit-code\s+1/);
    assert.match(ciFlat, /aquasec\/trivy@sha256:[0-9a-f]{64}\s+image\s+--input\s+\/scan\/image\.tar\s+--scanners\s+vuln\s+--severity\s+HIGH,CRITICAL\s+--exit-code\s+1/);
});

test('ci.yml streams logs with pipefail into runner.temp artifacts (never tracked evidence/) and wires all required verification gates', async () => {
    const ciText = await readFile(resolve(ROOT, '.github/workflows/ci.yml'), 'utf8');

    // Never redirect CI output into tracked evidence/ or upload tracked evidence/.
    assert.doesNotMatch(ciText, /(?:>|tee(?:\s+-a)?)\s+["']?evidence\//, 'CI must not redirect or tee logs into tracked evidence/');
    assert.doesNotMatch(ciText, /\$PWD\/evidence:\/report/, 'CI must not mount tracked evidence/ as Trivy output');
    assert.doesNotMatch(ciText, /^\s+evidence\//m, 'CI upload-artifact paths must not target tracked evidence/');
    assert.match(ciText, /\$\{\{\s*runner\.temp\s*\}\}\/ci-artifacts\//);
    assert.match(ciText, /set -euo pipefail/);
    assert.match(ciText, /2>&1 \| tee/);

    // Required verification gates wired into CI.
    assert.match(ciText, /node scripts\/test-mysql-startup\.mjs/);
    assert.match(ciText, /node scripts\/test-mysql-tls\.mjs/);
    assert.match(ciText, /scripts\/ci-supply-chain\.test\.mjs/);
    assert.match(ciText, /scripts\/browser-smoke\.py/);
    assert.match(ciText, /--require-hashes/);
    assert.match(ciText, /BROWSER_EVIDENCE_DIR="\$RUNNER_TEMP\/ci-artifacts\/browser-smoke"/);
    assert.match(ciText, /COMPOSE_EVIDENCE_DIR:\s*\$\{\{\s*runner\.temp\s*\}\}\/ci-artifacts/);
    assert.match(ciText, /COMPOSE_RESULT_PATH:\s*\$\{\{\s*runner\.temp\s*\}\}\/ci-artifacts\/container-result\.json/);
    assert.match(ciText, /data\/scams\/SHA256SUMS/);
    assert.match(ciText, /docs\/assets\/packs\/SHA256SUMS/);
    assert.match(ciText, /starters\/SHA256SUMS/);
    assert.match(ciText, /sha256sum -c/);
});

test('Dockerfile uses LF line endings, avoids double tsc, and strips tests, source maps, and build/SDK-only packages from runtime', async () => {
    const dockerfile = await readFile(resolve(ROOT, 'Dockerfile'), 'utf8');
    assert.ok(!dockerfile.includes('\r\n'), 'Dockerfile must use LF line endings');

    // Every FROM must be pinned by sha256 digest.
    const fromLines = [...dockerfile.matchAll(/^FROM\s+(\S+)/gm)].map(m => m[1]);
    assert.equal(fromLines.length, 2, 'Dockerfile must have build and runtime stages');
    for (const img of fromLines) {
        assert.match(img, /@sha256:[0-9a-f]{64}$/, `Base image must be pinned by digest: ${img}`);
    }

    // Avoid double tsc (run compiled tests directly after npm run build instead of npm test).
    assert.match(dockerfile, /npm run build/);
    assert.match(dockerfile, /node --test --test-concurrency=1 dist\/tests\/\*\.test\.js/);
    assert.doesNotMatch(dockerfile, /\bnpm test\b/, 'Dockerfile should run compiled tests directly after npm run build to avoid double tsc');

    // Strip dist/tests, .js.map source maps, and build/SDK-only packages.
    const dockerFlat = joinContinuations(dockerfile);
    assert.match(dockerFlat, /rm -rf dist\/tests/);
    assert.match(dockerFlat, /find dist -type f -name '\*\.js\.map'/);
    assert.match(dockerFlat, /npm uninstall\b[^&\n]*--no-save[^&\n]*--ignore-scripts[^&\n]*\btypescript\b[^&\n]*\besbuild\b[^&\n]*@types\/node[^&\n]*@discord\/embedded-app-sdk/);
    assert.match(dockerFlat, /&&\s*\{\s*rmdir\s+[^}\n]+?\|\|\s*true;\s*\}/);

    // Regression guard: no `RUN ... && ...` chain may end with an ungrouped `|| true`
    // (POSIX sh evaluates `&&` and `||` left-to-right with equal precedence, which would mask prior failures).
    const runLines = dockerFlat.split('\n').filter(line => /^RUN\s+/.test(line));
    assert.ok(runLines.length >= 2, 'Expected RUN instructions in Dockerfile');
    for (const runLine of runLines) {
        if (runLine.includes('&&')) {
            assert.doesNotMatch(
                runLine,
                /\|\|\s*true\s*$/,
                `RUN && chain must not end with ungrouped "|| true" (masks earlier failures): ${runLine}`,
            );
        }
    }
    assert.match(dockerfile, /^USER node\s*$/m);
});

test('bundle-sdk.mjs uses esbuild metafile: true without hardcoded package list and collects notices dynamically', async () => {
    const source = await readFile(resolve(ROOT, 'scripts/bundle-sdk.mjs'), 'utf8');
    assert.ok(!source.includes('\r\n'), 'scripts/bundle-sdk.mjs must use LF line endings');
    assert.match(source, /\bmetafile:\s*true\b/);
    assert.match(source, /metafile\??\.inputs/);
    for (const legacyHardcoded of ['big-integer', 'decimal.js-light', 'eventemitter3', 'lodash.transform', 'uuid', 'zod']) {
        assert.ok(!source.includes(legacyHardcoded), `scripts/bundle-sdk.mjs must not hardcode ${legacyHardcoded}`);
    }

    // Verify dynamic extraction across hoisted, scoped, nested, Windows-path, and Rollup-vendored inputs.
    const tempRoot = await mkdtemp(join(tmpdir(), 'typecheck-bundle-notices-'));
    try {
        const writePkg = async (relDir, name, version, license, licenseFile, licenseText, extraPkg = {}) => {
            const absDir = join(tempRoot, relDir);
            await mkdir(absDir, { recursive: true });
            await writeFile(
                join(absDir, 'package.json'),
                JSON.stringify({ name, version, license, ...extraPkg }, null, 2),
                'utf8',
            );
            if (licenseFile) {
                await writeFile(join(absDir, licenseFile), licenseText, 'utf8');
            }
        };

        await writePkg('node_modules/@scope/sdk', '@scope/sdk', '1.2.3', 'MIT', 'LICENSE.md', 'SDK MIT License', {
            dependencies: { 'vendored-dep': '^1.0.0' },
        });
        await writePkg('node_modules/vendored-dep', 'vendored-dep', '1.0.4', 'ISC', 'LICENSE', 'Vendored ISC License');
        await writePkg('node_modules/direct-dep', 'direct-dep', '2.0.0', 'Apache-2.0', 'LICENCE.txt', 'Direct Apache License');
        await writePkg('node_modules/direct-dep/node_modules/nested-dep', 'nested-dep', '0.9.0', '0BSD', 'LICENSE', 'Nested 0BSD License');

        const metafile = {
            inputs: {
                'discord-sdk-entry.js': { bytes: 42 },
                'node_modules/@scope/sdk/output/index.mjs': { bytes: 100 },
                'node_modules/@scope/sdk/output/lib/vendored-dep/index.mjs': { bytes: 50 },
                'node_modules\\direct-dep\\index.js': { bytes: 80 },
                'node_modules/direct-dep/node_modules/nested-dep/lib/mod.js': { bytes: 60 },
            },
        };

        const extracted = await extractBundledNoticeSources(metafile, tempRoot);
        assert.deepEqual(extracted.packageDirs, [
            'node_modules/@scope/sdk',
            'node_modules/direct-dep',
            'node_modules/direct-dep/node_modules/nested-dep',
            'node_modules/vendored-dep',
        ]);

        const notices = await collectThirdPartyNotices(metafile, tempRoot);
        assert.match(notices, /@scope\/sdk@1\.2\.3 \(MIT\)\nSDK MIT License/);
        assert.match(notices, /direct-dep@2\.0\.0 \(Apache-2\.0\)\nDirect Apache License/);
        assert.match(notices, /nested-dep@0\.9\.0 \(0BSD\)\nNested 0BSD License/);
        assert.match(notices, /vendored-dep@1\.0\.4 \(ISC\)\nVendored ISC License/);

        // Fail closed when a bundled package lacks a license file.
        await writePkg('node_modules/no-license', 'no-license', '1.0.0', 'MIT', null, null);
        await assert.rejects(
            () => collectThirdPartyNotices({ inputs: { 'node_modules/no-license/index.js': { bytes: 10 } } }, tempRoot),
            /Missing license notice for no-license/,
        );

        // Fail closed when metafile contains no bundled node_modules packages.
        await assert.rejects(
            () => collectThirdPartyNotices({ inputs: { 'discord-sdk-entry.js': { bytes: 10 } } }, tempRoot),
            /no bundled node_modules packages/,
        );
    } finally {
        await rm(tempRoot, { recursive: true, force: true });
    }

    // When the real SDK bundle has been built, verify all bundled notices are present.
    const builtNoticesPath = resolve(ROOT, 'dist/activity/vendor/THIRD_PARTY_NOTICES.txt');
    if (existsSync(builtNoticesPath)) {
        const builtNotices = await readFile(builtNoticesPath, 'utf8');
        for (const pkg of [
            '@discord/embedded-app-sdk@',
            'big-integer@',
            'decimal.js-light@',
            'eventemitter3@',
            'lodash.transform@',
            'tslib@',
            'uuid@',
            'zod@',
        ]) {
            assert.ok(builtNotices.includes(pkg), `Built THIRD_PARTY_NOTICES.txt missing ${pkg}`);
        }
    }
});

test('test-compose.mjs and browser-smoke.py support external artifact directories and current UI assertions', async () => {
    const composeScript = await readFile(resolve(ROOT, 'scripts/test-compose.mjs'), 'utf8');
    assert.ok(!composeScript.includes('\r\n'), 'scripts/test-compose.mjs must use LF line endings');
    assert.match(composeScript, /process\.env\.COMPOSE_RESULT_PATH/);
    assert.match(composeScript, /process\.env\.COMPOSE_EVIDENCE_DIR/);

    const smokeScript = await readFile(resolve(ROOT, 'scripts/browser-smoke.py'), 'utf8');
    assert.ok(!smokeScript.includes('\r\n'), 'scripts/browser-smoke.py must use LF line endings');
    assert.match(smokeScript, /BROWSER_EVIDENCE_DIR/);
    assert.ok(smokeScript.includes('Model probability 0.9 / rule 0.7 / action floor 0.9 / effective 0.9 / meets threshold: true'));
    assert.ok(smokeScript.includes("get_by_label('Rule enabled', exact=True)"));
    assert.ok(smokeScript.includes("get_by_label('Allow automatic enforcement after approval', exact=True)"));
    assert.ok(!smokeScript.includes('Noul probability'), 'Stale pre-#84 Noul probability string must be removed');
    assert.ok(!smokeScript.includes('Enable this text rule'), 'Stale pre-#84 Enable this text rule label must be removed');
    assert.ok(!smokeScript.includes('Allow automatic enforcement after text calibration and approval'), 'Stale pre-#84 automatic enforcement label must be removed');
});
