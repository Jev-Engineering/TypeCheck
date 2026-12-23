import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runContentEvaluateCli } from '../server/content-evaluate-cli.js';
import { runEvaluateCli } from '../server/evaluate-cli.js';
import { MAX_IMAGE_BYTES } from '../server/images.js';
import { JevClient } from '../server/jev.js';
import { AppError } from '../shared/domain.js';
import { API_KEY, PNG } from './helpers.js';

const quiet = { outputPath: null, log: () => { } };
const evalEnv = { TYPESAFE_EVAL_KEY: API_KEY };
const contentEnv = { TYPESAFE_EVAL_KEY: API_KEY, ALLOW_PAID_CONTENT_EVALUATION: 'true' };
const referenceCase = (id: string, extra: Record<string, unknown> = {}) => ({ id, reference: 'sample.png', sample: 'sample.png', mode: 'exact', expected: true, threshold: 0.5, ...extra });
const contentCase = (id: string, extra: Record<string, unknown> = {}) => ({ id, file: 'sample.png', language: 'en', category: 'scam', preset: 'scams', expected: true, split: 'tuning', ...extra });

/** Counts every outbound call and refuses it, so an unexpected call can never look like a pass. */
function refusingClient() {
    const calls: string[] = [];
    const http = (async (url: unknown) => {
        calls.push(String(url));
        throw new Error('unexpected_provider_call');
    }) as unknown as typeof fetch;
    return { calls, jev: new JevClient(http, async () => { }) };
}

async function workspace(t: TestContext) {
    const parent = await mkdtemp(join(tmpdir(), 'eval-preflight-cli-'));
    t.after(() => rm(parent, { recursive: true, force: true }));
    const root = join(parent, 'work');
    await mkdir(join(root, 'folder'), { recursive: true });
    await writeFile(join(parent, 'outside.png'), PNG);
    await writeFile(join(root, 'sample.png'), PNG);
    await writeFile(join(root, 'not-an-image.png'), 'plain text');
    await writeFile(join(root, 'empty.png'), '');
    await writeFile(join(root, 'oversized.png'), Buffer.concat([PNG, Buffer.alloc(MAX_IMAGE_BYTES)]));
    let links = true;
    try {
        await symlink(join(parent, 'outside.png'), join(root, 'linked.png'), 'file');
        await symlink(parent, join(root, 'linked-folder'), 'dir');
    } catch (error) {
        if ((error as { code?: string }).code !== 'EPERM') throw error;
        links = false;
    }
    const manifestPath = join(root, 'manifest.json');
    const write = (value: unknown) => writeFile(manifestPath, JSON.stringify(value));
    return { parent, root, manifestPath, write, links };
}

/** Bad fixture entries shared by both CLIs. `outside` marks the code that each CLI has always used for escapes. */
function badFiles(parent: string, links: boolean): [unknown, string][] {
    return [
        ['../outside.png', 'outside'],
        ['folder/../../outside.png', 'outside'],
        [join(parent, 'outside.png'), 'outside'],
        ['C:\\fixtures\\a.png', 'outside'],
        ['\\\\server\\share\\a.png', 'outside'],
        ['folder\\..\\..\\outside.png', 'outside'],
        ['sample.png:stream', 'outside'],
        ['NUL', 'outside'],
        ['.', 'outside'],
        ['', 'invalid_case'],
        ['sample.png\0', 'invalid_case'],
        [7, 'invalid_case'],
        [null, 'invalid_case'],
        ['absent.png', 'fixture_missing'],
        ['folder', 'fixture_not_regular_file'],
        ['not-an-image.png', 'invalid_image'],
        ['empty.png', 'image_byte_limit'],
        ['oversized.png', 'image_byte_limit'],
        ...(links ? [['linked.png', 'fixture_symlink_not_allowed'], ['linked-folder/outside.png', 'fixture_symlink_not_allowed']] as [string, string][] : []),
    ];
}

test('evaluate-cli makes no provider call in any mode when only the last case is bad', async t => {
    const { parent, manifestPath, write, links } = await workspace(t);
    const good = [referenceCase('good-1'), referenceCase('good-2', { secondVerification: true })];
    const bad: [unknown, string][] = [
        ...badFiles(parent, links).flatMap(([file, code]): [unknown, string][] => {
            const expected = code === 'outside' ? 'case_path_escapes_manifest_root' : code;
            return [[referenceCase('bad', { reference: file }), expected], [referenceCase('bad', { sample: file }), expected]];
        }),
        [null, 'object_required'],
        ['case', 'object_required'],
        [[referenceCase('bad')], 'object_required'],
        [referenceCase(''), 'invalid_case'],
        [referenceCase('bad', { id: 7 }), 'invalid_case'],
        [referenceCase('bad', { mode: 'similar' }), 'invalid_case'],
        [referenceCase('bad', { expected: 'yes' }), 'invalid_case'],
        [referenceCase('bad', { threshold: 2 }), 'match_threshold_must_be_a_finite_number_from_0.5_to_1.0'],
        [referenceCase('bad', { threshold: null }), 'match_threshold_must_be_a_finite_number_from_0.5_to_1.0'],
        [referenceCase('bad', { action: 'explode' }), 'invalid_action'],
        [referenceCase('bad', { secondVerification: 1 }), 'invalid_second_verification'],
    ];
    const modes = [[], ['--batch'], ['--compare-model', 'jev-1.14.0'], ['--compare-model', 'jev-1.14.0', '--batch']];
    const { calls, jev } = refusingClient();
    for (const flags of modes) {
        for (const [entry, code] of bad) {
            const label = `${flags.join(' ')} ${JSON.stringify(entry)}`;
            await write([...good, entry]);
            const report = await runEvaluateCli({ argv: [manifestPath, ...flags], env: evalEnv, jev, ...quiet });
            assert.equal(report.failure, code, label);
            assert.equal(report.attempts, 0, label);
            assert.deepEqual(report.usageAttempts, [], label);
            assert.deepEqual(report.results, [], label);
            assert.equal(report.batching.httpCalls, 0, label);
            assert.equal(report.approvalGranted, false);
        }
        await write([...good, referenceCase('good-1')]);
        if (flags.includes('--compare-model')) {
            const report = await runEvaluateCli({ argv: [manifestPath, ...flags], env: evalEnv, jev, ...quiet });
            assert.equal(report.failure, 'duplicate_case_id');
            assert.equal(report.attempts, 0);
        }
    }
    assert.deepEqual(calls, []);
});

test('content-evaluate-cli makes no provider call in any mode when only the last case is bad', async t => {
    const { parent, manifestPath, write, links } = await workspace(t);
    const good = [contentCase('good-1'), contentCase('good-2', { postingContext: 'Is this a scam?' })];
    const bad: [unknown, string][] = [
        ...badFiles(parent, links).map(([file, code]): [unknown, string] => [contentCase('bad', { file }), code === 'outside' ? 'fixture_path_outside_manifest' : code]),
        [null, 'object_required'],
        ['case', 'object_required'],
        [contentCase('good-1'), 'duplicate_case_id'],
        [contentCase('Bad Id'), 'invalid_case'],
        [contentCase('bad', { preset: 'absent' }), 'unknown_preset'],
        [contentCase('bad', { split: 'holdout' }), 'invalid_case'],
        [contentCase('bad', { expected: 'yes' }), 'invalid_case'],
        [contentCase('bad', { language: 'x'.repeat(41) }), 'invalid_case'],
        [contentCase('bad', { category: 9 }), 'invalid_case'],
        [contentCase('bad', { postingContext: 'x'.repeat(2001) }), 'invalid_case_context'],
        [contentCase('bad', { surprise: true }), 'unknown_field'],
    ];
    const { calls, jev } = refusingClient();
    for (const flags of [[], ['--compare-model', 'jev-1.14.0']]) {
        for (const [entry, code] of bad) {
            const label = `${flags.join(' ')} ${JSON.stringify(entry)?.slice(0, 200)}`;
            await write([...good, entry]);
            const report = await runContentEvaluateCli({ argv: [manifestPath, ...flags], env: contentEnv, jev, ...quiet });
            assert.equal(report.failure, code, label);
            assert.deepEqual(report.attempts, [], label);
            assert.equal(report.completed, 0, label);
            assert.equal(report.requested, 3, label);
            assert.equal(report.incomplete, true, label);
            assert.equal(report.approvalGranted, false);
        }
    }
    assert.deepEqual(calls, []);
});

test('both CLIs refuse malformed, non-UTF-8 and unreadable manifests before any provider call', async t => {
    const { root, manifestPath } = await workspace(t);
    const { calls, jev } = refusingClient();
    const runs = [
        (path: string) => runEvaluateCli({ argv: [path], env: evalEnv, jev, ...quiet }),
        (path: string) => runContentEvaluateCli({ argv: [path], env: contentEnv, jev, ...quiet }),
    ];
    const text = JSON.stringify([referenceCase('caf\u00e9')]);
    for (const [bytes, code] of [
        [Buffer.from(text, 'latin1'), 'manifest_invalid_utf8'],
        [Buffer.from('\ufeff' + text), 'manifest_invalid_json'],
        [Buffer.from(text.slice(0, -1)), 'manifest_invalid_json'],
        [Buffer.from('{}'), 'maximum_500_cases'],
    ] as const) {
        await writeFile(manifestPath, bytes);
        for (const run of runs) await assert.rejects(run(manifestPath), (e: unknown) => e instanceof AppError && e.code === code, code);
    }
    for (const run of runs) {
        await assert.rejects(run(join(root, 'absent.json')), (e: unknown) => e instanceof AppError && e.code === 'manifest_missing');
        await assert.rejects(run(join(root, 'folder')), (e: unknown) => e instanceof AppError && e.code === 'manifest_not_regular_file');
    }
    assert.deepEqual(calls, []);
});

test('evaluate-cli evaluates the bytes it validated even if a fixture changes after the first call', async t => {
    const { root, manifestPath, write } = await workspace(t);
    await writeFile(join(root, 'second.png'), PNG);
    await write([referenceCase('first'), referenceCase('second', { sample: 'second.png' })]);
    let calls = 0;
    const jev = new JevClient((async () => {
        if (++calls === 1) await rm(join(root, 'second.png'));
        return Response.json({ model: 'jev-1.16.0', answers: { match: { type: 'noul', noul: 0.9 } }, usage: { input_tokens: 1 } });
    }) as unknown as typeof fetch, async () => { });
    const report = await runEvaluateCli({ argv: [manifestPath, '--no-zstd'], env: { ...evalEnv, JEV_MODEL: 'jev-1.16.0' }, jev, ...quiet });
    assert.equal(report.failure, null);
    assert.equal(calls, 2);
    assert.deepEqual(report.results.map(r => r.id), ['first', 'second']);
    assert.equal(report.results[0]!.sampleSha256, report.results[1]!.sampleSha256);
});

test('the command-line entry points exit with an error and zero calls when the last case escapes the folder', async t => {
    const { root, manifestPath, write } = await workspace(t);
    const log = join(root, 'calls.log');
    const mock = join(root, 'mock.mjs');
    await writeFile(mock, `import { appendFileSync } from 'node:fs';\nglobalThis.fetch = async url => { appendFileSync(${JSON.stringify(log)}, String(url) + '\\n'); throw new Error('unexpected_provider_call'); };\n`);
    for (const [name, output, cases, code] of [
        ['evaluate-cli', 'evaluation-results.json', [referenceCase('good'), referenceCase('bad', { reference: '../outside.png' })], 'case_path_escapes_manifest_root'],
        ['content-evaluate-cli', 'content-evaluation-results.json', [contentCase('good'), contentCase('bad', { file: '../outside.png' })], 'fixture_path_outside_manifest'],
    ] as const) {
        await write(cases);
        const status = await new Promise<unknown>(done => execFile(
            process.execPath,
            ['--import', pathToFileURL(mock).href, fileURLToPath(new URL(`../server/${name}.js`, import.meta.url)), manifestPath],
            { cwd: root, env: { ...process.env, ...contentEnv } },
            error => done(error?.code ?? 0),
        ));
        assert.equal(status, 1, name);
        assert.equal(JSON.parse(await readFile(join(root, output), 'utf8')).failure, code);
        await assert.rejects(readFile(log), { code: 'ENOENT' });
    }
});
