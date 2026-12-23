import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fixtureLoader, fixtureSegments, MAX_MANIFEST_BYTES, readFixture, readManifest } from '../server/manifest-path.js';
import { AppError } from '../shared/domain.js';

const OUTSIDE = 'fixture_path_outside_manifest';
const hasCode = (code: string) => (error: unknown) => error instanceof AppError && error.code === code;

async function workspace(t: TestContext) {
    const parent = await mkdtemp(join(tmpdir(), 'eval-preflight-paths-'));
    t.after(() => rm(parent, { recursive: true, force: true }));
    const root = join(parent, 'work');
    await mkdir(join(root, 'sub'), { recursive: true });
    await mkdir(join(parent, 'elsewhere'));
    await writeFile(join(parent, 'elsewhere', 'outside.png'), 'outside');
    await writeFile(join(root, 'sample.png'), 'sample');
    await writeFile(join(root, 'sub', 'nested.png'), 'nested');
    return { parent, root };
}

/** Returns false where the system does not let this user create links, as on Windows without developer mode. */
async function link(t: TestContext, target: string, path: string, type: 'file' | 'dir') {
    try {
        await symlink(target, path, type);
        return true;
    } catch (error) {
        if ((error as { code?: string }).code !== 'EPERM') throw error;
        t.skip('symbolic links are not permitted for this user');
        return false;
    }
}

test('fixtureSegments accepts portable paths inside the manifest folder', () => {
    for (const [file, expected] of [
        ['sample.png', ['sample.png']],
        ['..sample.png', ['..sample.png']],
        ['...png', ['...png']],
        ['.hidden/a.png', ['.hidden', 'a.png']],
        ['./sub//nested.png', ['sub', 'nested.png']],
        ['sub/../sample.png', ['sample.png']],
        ['sub/deep/../../sample.png', ['sample.png']],
        ['console.png', ['console.png']],
        ['com10.png', ['com10.png']],
        ['%2e%2e/a.png', ['%2e%2e', 'a.png']],
        ['フィクスチャ/画像.png', ['フィクスチャ', '画像.png']],
    ] as const) {
        assert.deepEqual(fixtureSegments(file), expected, file);
    }
});

test('fixtureSegments refuses traversal, absolute, Windows and UNC paths identically on every platform', () => {
    for (const file of [
        // Traversal, including leaving and re-entering a folder by name.
        '..', '.', './', '../outside.png', 'sub/../../outside.png', 'sub/../..', '../work/sample.png', 'sub/../../work/sample.png',
        // Absolute POSIX and UNC-style paths.
        '/', '/etc/hosts', '//server/share/a.png',
        // Windows drive, drive-relative, rooted, UNC, extended-length and device paths.
        'C:\\fixtures\\a.png', 'C:/fixtures/a.png', 'c:a.png', '\\a.png', '\\\\server\\share\\a.png', '\\\\?\\C:\\a.png', '\\\\.\\pipe\\a',
        // Backslash separators and alternate data streams.
        '..\\outside.png', 'sub\\nested.png', 'sub/..\\..\\outside.png', 'sample.png:stream', 'sample.png::$DATA', 'file:///etc/hosts',
        // Names that Windows maps to a device or rewrites.
        'NUL', 'nul.png', 'sub/CON.png', 'com1', 'LPT9.jpg', 'aux/a.png', 'sample.png.', 'sample.png ', '.. /outside.png', 'sub./nested.png',
    ]) {
        assert.throws(() => fixtureSegments(file), hasCode(OUTSIDE), JSON.stringify(file));
        assert.throws(() => fixtureSegments(file, 'case_path_escapes_manifest_root'), hasCode('case_path_escapes_manifest_root'), JSON.stringify(file));
    }
    for (const file of [undefined, null, 5, true, {}, ['sample.png'], '', '\0', 'sample.png\0.txt', '../outside.png\0']) {
        assert.throws(() => fixtureSegments(file), hasCode('invalid_case'), JSON.stringify(file));
    }
});

test('readFixture returns exact bytes and reports missing files, folders and oversized files', async t => {
    const { root } = await workspace(t);
    assert.equal((await readFixture(root, ['sample.png'], 100)).toString(), 'sample');
    assert.equal((await readFixture(root, ['sub', 'nested.png'], 6)).toString(), 'nested');
    await assert.rejects(readFixture(root, ['sub', 'nested.png'], 5), hasCode('image_byte_limit'));
    await assert.rejects(readFixture(root, ['absent.png'], 100), hasCode('fixture_missing'));
    await assert.rejects(readFixture(root, ['absent', 'a.png'], 100), hasCode('fixture_missing'));
    await assert.rejects(readFixture(root, ['sample.png', 'a.png'], 100), hasCode('fixture_missing'));
    await assert.rejects(readFixture(root, ['sub'], 100), hasCode('fixture_not_regular_file'));
    await assert.rejects(readFixture(join(root, 'absent-root'), ['sample.png'], 100), hasCode('fixture_missing'));
});

test('readFixture refuses linked files and folders below the manifest folder', async t => {
    const { parent, root } = await workspace(t);
    if (!await link(t, join(parent, 'elsewhere', 'outside.png'), join(root, 'linked-out.png'), 'file')) return;
    await link(t, join(root, 'sample.png'), join(root, 'linked-in.png'), 'file');
    await link(t, join(root, 'absent.png'), join(root, 'dangling.png'), 'file');
    await link(t, join(root, 'loop.png'), join(root, 'loop.png'), 'file');
    await link(t, join(parent, 'elsewhere'), join(root, 'linked-folder'), 'dir');
    await link(t, join(root, 'sub'), join(root, 'sub-alias'), 'dir');
    for (const segments of [['linked-out.png'], ['linked-in.png'], ['dangling.png'], ['loop.png'], ['linked-folder', 'outside.png'], ['sub-alias', 'nested.png']]) {
        await assert.rejects(readFixture(root, segments, 100), hasCode('fixture_symlink_not_allowed'), segments.join('/'));
    }
    // A link above the manifest folder is the operator's own choice, as with /tmp on macOS.
    await link(t, root, join(parent, 'work-alias'), 'dir');
    assert.equal((await readFixture(join(parent, 'work-alias'), ['sample.png'], 100)).toString(), 'sample');
});

test('fixtureLoader decodes each file once and does not cache a failed decode', async t => {
    const { root } = await workspace(t);
    const seen: string[] = [];
    const load = fixtureLoader(root, 100, OUTSIDE, async bytes => {
        seen.push(bytes.toString());
        if (seen.length === 1) throw new AppError('invalid_image');
        return { size: bytes.length };
    });
    await assert.rejects(load('sample.png'), hasCode('invalid_image'));
    const first = await load('sample.png');
    assert.equal(await load('./sub/../sample.png'), first);
    assert.deepEqual(seen, ['sample', 'sample']);
    await assert.rejects(load('../elsewhere/outside.png'), hasCode(OUTSIDE));
    assert.equal(seen.length, 2);
});

test('readManifest returns the exact bytes and refuses anything but a strict UTF-8 JSON array of at most 500 cases', async t => {
    const { root } = await workspace(t);
    const path = join(root, 'manifest.json');
    const text = '[{"id":"caf\u00e9"}]\n';
    await writeFile(path, text);
    const manifest = await readManifest(path);
    assert.equal(manifest.bytes.toString('utf8'), text);
    assert.deepEqual(manifest.cases, [{ id: 'caf\u00e9' }]);

    const quote = Buffer.from('"');
    for (const [label, bytes, code] of [
        ['invalid UTF-8', Buffer.concat([Buffer.from('['), quote, Buffer.from([0xff]), quote, Buffer.from(']')]), 'manifest_invalid_utf8'],
        ['truncated sequence', Buffer.concat([Buffer.from('['), quote, Buffer.from([0xe2, 0x82]), quote, Buffer.from(']')]), 'manifest_invalid_utf8'],
        ['encoded surrogate', Buffer.concat([Buffer.from('['), quote, Buffer.from([0xed, 0xa0, 0x80]), quote, Buffer.from(']')]), 'manifest_invalid_utf8'],
        ['UTF-16', Buffer.from('\ufeff[]', 'utf16le'), 'manifest_invalid_utf8'],
        ['byte-order mark', Buffer.from('\ufeff[]'), 'manifest_invalid_json'],
        ['empty', Buffer.alloc(0), 'manifest_invalid_json'],
        ['truncated JSON', Buffer.from('[{"id":"a"}'), 'manifest_invalid_json'],
        ['trailing comma', Buffer.from('[1,]'), 'manifest_invalid_json'],
        ['object', Buffer.from('{"cases":[]}'), 'maximum_500_cases'],
        ['null', Buffer.from('null'), 'maximum_500_cases'],
        ['501 cases', Buffer.from(JSON.stringify(Array(501).fill({}))), 'maximum_500_cases'],
        ['oversized', Buffer.alloc(MAX_MANIFEST_BYTES + 1, ' '), 'manifest_byte_limit'],
    ] as const) {
        await writeFile(path, bytes);
        await assert.rejects(readManifest(path), hasCode(code), label);
    }
    await writeFile(path, JSON.stringify(Array(500).fill({})));
    assert.equal((await readManifest(path)).cases.length, 500);
    await assert.rejects(readManifest(join(root, 'absent.json')), hasCode('manifest_missing'));
    await assert.rejects(readManifest(join(root, 'sub')), hasCode('manifest_not_regular_file'));
    if (await link(t, path, join(root, 'linked.json'), 'file')) {
        await assert.rejects(readManifest(join(root, 'linked.json')), hasCode('manifest_symlink_not_allowed'));
    }
});
