import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { date, pretty } from '../activity/src/dom.js';
import { boot } from '../activity/src/main.js';
import { SELECTION_SCHEMA } from '../activity/src/onboarding.js';
import {
    admin,
    can,
    clearAgentSetup,
    createAppState,
    dashboardFor,
    links,
    resetAppState,
} from '../activity/src/state.js';
import { CAPABILITIES, type Authority } from '../shared/domain.js';

function rawGet(port: number, rawPath: string): Promise<{ status: number; contentType: string; body: string }> {
    return new Promise((resolvePromise, reject) => {
        const req = http.request(
            {
                host: '127.0.0.1',
                port,
                method: 'GET',
                path: rawPath,
            },
            res => {
                const chunks: Buffer[] = [];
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

test('activity/src/main.ts has no DOM boot side effects when imported in Node', () => {
    assert.equal(boot(), false);
});

test('dom helpers pretty() and date() format values deterministically', () => {
    assert.equal(
        pretty('severe_threshold_must_not_be_lower'),
        'Action floors must satisfy timeout <= kick <= ban.',
    );
    assert.equal(
        pretty('match_threshold_must_be_a_finite_number_from_0.5_to_1.0'),
        'Match threshold must be a finite number from 0.5 to 1.0 (inclusive).',
    );
    assert.equal(pretty('false_positive'), 'false positive');
    assert.equal(pretty('any_image'), 'any image');

    const iso = '2026-10-15T12:34:56.000Z';
    assert.equal(date(iso), new Date(iso).toLocaleString());
    assert.ok(date(iso).length > 0);
});

test('state capability, admin, navigation links, dashboard URL, and teardown helpers work cleanly', () => {
    const s = createAppState();
    assert.equal(admin(s), false);
    assert.equal(can('dashboard.view', s), false);
    assert.equal(links(s).every(([, allowed]) => !allowed), true);

    const delegated: Authority = {
        guildId: '100000000000000001',
        userId: '100000000000000010',
        owner: false,
        administrator: false,
        manageGuild: false,
        roles: ['100000000000000031'],
        capabilities: ['dashboard.view', 'images.view', 'logs.view'],
    };
    s.authority = delegated;
    assert.equal(admin(s), false);
    assert.equal(can('dashboard.view', s), true);
    assert.equal(can('rules.edit', s), false);

    const delegatedAllowed = Object.fromEntries(links(s));
    assert.equal(delegatedAllowed['Agent setup'], false);
    assert.equal(delegatedAllowed['Moderation packs'], false);
    assert.equal(delegatedAllowed['Overview'], true);
    assert.equal(delegatedAllowed['Historical scans'], false);
    assert.equal(delegatedAllowed['Cost & Usage'], true);
    assert.equal(delegatedAllowed['Image library'], true);
    assert.equal(delegatedAllowed['Rules & tests'], false);
    assert.equal(delegatedAllowed['Activity log'], true);
    assert.equal(delegatedAllowed['Permissions'], false);
    assert.equal(delegatedAllowed['Settings'], false);

    const manager: Authority = {
        ...delegated,
        manageGuild: true,
        capabilities: [...CAPABILITIES],
    };
    s.authority = manager;
    assert.equal(admin(s), true);
    assert.equal(can('permissions.manage', s), true);

    const managerAllowed = Object.fromEntries(links(s));
    assert.equal(managerAllowed['Agent setup'], true);
    assert.equal(managerAllowed['Moderation packs'], true);
    assert.equal(managerAllowed['Historical scans'], true);

    s.preview = true;
    const previewAllowed = Object.fromEntries(links(s));
    assert.equal(previewAllowed['Agent setup'], false);
    assert.equal(previewAllowed['Moderation packs'], false);
    assert.equal(previewAllowed['Historical scans'], true);

    assert.equal(
        dashboardFor('100000000000000001', '/setup', 'https://typecheck.example/'),
        'https://typecheck.example/setup?guild=100000000000000001',
    );
    assert.equal(
        dashboardFor('', '/setup', 'https://typecheck.example/'),
        'https://typecheck.example/setup',
    );

    let stopped = false;
    s.agentSetup = {
        mount() {},
        stop() {
            stopped = true;
        },
    };
    clearAgentSetup(s);
    assert.equal(stopped, true);
    assert.equal(s.agentSetup, undefined);

    resetAppState(s);
    assert.equal(s.authority, null);
    assert.equal(s.preview, false);
    assert.equal(s.page, 'Overview');
});

test('onboarding.ts SELECTION_SCHEMA aligns customization max lengths with shared/text.ts', () => {
    const customizations = (
        SELECTION_SCHEMA.properties.customizations as {
            properties: Record<string, { properties: Record<string, { maxLength: number }> }>;
        }
    ).properties;

    const components = [
        'text_scams',
        'text_phishing',
        'text_impersonation',
        'text_harassment',
        'text_threats',
        'text_privacy',
        'text_conduct',
        'text_custom',
    ];
    for (const key of components) {
        const props = customizations[key]?.properties;
        assert.ok(props, `Missing customization schema for ${key}`);
        assert.equal(props.name?.maxLength, 160);
        assert.equal(props.question?.maxLength, 1000);
        assert.equal(props.positive?.maxLength, 2000);
        assert.equal(props.negative?.maxLength, 2000);
        assert.equal(props.exceptions?.maxLength, 1000);
    }
});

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

    const startupLine = await new Promise<string>((resolveLine, rejectLine) => {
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

    const setupRes = await rawGet(port, '/setup');
    assert.equal(setupRes.status, 200);
    assert.match(setupRes.contentType, /^text\/html/);
    assert.match(setupRes.body, /\/activity\/src\/main\.js/);

    const noticesRes = await rawGet(port, '/vendor/THIRD_PARTY_NOTICES.txt');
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
        const res = await rawGet(port, modulePath);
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
        const res = await rawGet(port, badPath);
        assert.equal(res.status, 404, `Expected 404 for ${badPath}, got ${res.status}`);
    }
});

test('modular activity/src TypeScript files have LF line endings and top-of-file imports only', async () => {
    async function collectTsFiles(dir: string): Promise<string[]> {
        const entries = await readdir(dir, { withFileTypes: true });
        const files: string[] = [];
        for (const entry of entries) {
            const full = join(dir, entry.name);
            if (entry.isDirectory()) {
                files.push(...(await collectTsFiles(full)));
            } else if (entry.isFile() && entry.name.endsWith('.ts')) {
                files.push(full);
            }
        }
        return files;
    }

    const files = await collectTsFiles(resolve(process.cwd(), 'activity/src'));
    assert.ok(files.length >= 16, `Expected modular activity/src tree, found ${files.length} files`);
    for (const file of files) {
        const content = await readFile(file, 'utf8');
        assert.ok(!content.includes('\r\n'), `CRLF found in ${file}`);
        let seenNonImport = false;
        let inMultiLineImport = false;
        for (const rawLine of content.split('\n')) {
            const line = rawLine.trim();
            if (!line || line.startsWith('//') || line.startsWith('/*') || line.startsWith('*')) {
                continue;
            }
            if (inMultiLineImport) {
                if (line.includes(';') || line.includes(' from ')) {
                    inMultiLineImport = false;
                }
                continue;
            }
            if (line.startsWith('import ') || line.startsWith('import{')) {
                assert.equal(seenNonImport, false, `Mid-file import found in ${file}: ${line}`);
                if (!line.includes(';')) {
                    inMultiLineImport = true;
                }
            } else {
                seenNonImport = true;
            }
        }
    }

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
