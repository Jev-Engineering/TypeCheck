import { constants } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { AppError, assert } from '../shared/domain.js';

export const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;
export const MAX_MANIFEST_CASES = 500;

// Windows resolves these names to devices in every folder, with or without an extension.
const DEVICE_NAME = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i;

/**
 * Splits a manifest entry into path segments below the manifest folder.
 *
 * The rules never consult the host platform, so one manifest passes or fails the same way on Linux,
 * macOS and Windows. Entries use "/" separators. Backslashes, drive letters, UNC paths, alternate data
 * streams, device names and names ending in a dot or space are refused everywhere, because Windows gives
 * them a meaning that other systems do not. Names that only start with "..", such as "..sample.png", are
 * ordinary file names.
 */
export function fixtureSegments(file: unknown, outsideCode = 'fixture_path_outside_manifest'): string[] {
    assert(typeof file === 'string' && file.length > 0 && !file.includes('\0'), 'invalid_case');
    assert(!file.startsWith('/') && !/[\\:]/.test(file), outsideCode);
    const segments: string[] = [];
    for (const segment of file.split('/')) {
        if (segment === '' || segment === '.') continue;
        if (segment === '..') {
            // Leaving the folder is refused even when a later segment names the folder again.
            assert(segments.length > 0, outsideCode);
            segments.pop();
            continue;
        }
        assert(!/[. ]$/.test(segment) && !DEVICE_NAME.test(segment), outsideCode);
        segments.push(segment);
    }
    assert(segments.length > 0, outsideCode);
    return segments;
}

function fileError(error: unknown, kind: 'fixture' | 'manifest'): AppError {
    if (error instanceof AppError) return error;
    const code = (error as { code?: unknown } | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return new AppError(`${kind}_missing`);
    if (code === 'ELOOP') return new AppError(`${kind}_symlink_not_allowed`);
    return new AppError(`${kind}_unreadable`);
}

// O_NOFOLLOW closes the gap between the link check and the open; O_NONBLOCK keeps a named pipe from hanging.
async function readOpened(path: string, kind: 'fixture' | 'manifest', maxBytes: number, limitCode: string, verify?: () => Promise<void>): Promise<Buffer> {
    let handle: FileHandle | undefined;
    try {
        handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        await verify?.();
        const info = await handle.stat();
        assert(info.isFile(), `${kind}_not_regular_file`);
        assert(info.size <= maxBytes, limitCode);
        const bytes = await handle.readFile();
        assert(bytes.length <= maxBytes, limitCode);
        return bytes;
    } finally {
        await handle?.close();
    }
}

/**
 * Reads one fixture. Every path component below the manifest folder must be a real folder and the target a
 * regular file. Links are refused even when they point back inside, since a checkout on another system may
 * replace them with plain text. The manifest folder itself may be reached through a link.
 */
export async function readFixture(root: string, segments: readonly string[], maxBytes: number, outsideCode = 'fixture_path_outside_manifest'): Promise<Buffer> {
    try {
        const canonicalRoot = await realpath(root);
        let current = canonicalRoot;
        for (const [index, segment] of segments.entries()) {
            current = join(current, segment);
            const info = await lstat(current);
            assert(!info.isSymbolicLink(), 'fixture_symlink_not_allowed');
            if (index < segments.length - 1) assert(info.isDirectory(), 'fixture_missing');
            else assert(info.isFile(), 'fixture_not_regular_file');
        }
        const prefix = canonicalRoot.endsWith(sep) ? canonicalRoot : canonicalRoot + sep;
        return await readOpened(current, 'fixture', maxBytes, 'image_byte_limit', async () => {
            assert((await realpath(current)).startsWith(prefix), outsideCode);
        });
    } catch (error) {
        throw fileError(error, 'fixture');
    }
}

/** Validates, reads and decodes fixtures, reusing the decoded value when several cases name one file. */
export function fixtureLoader<T>(root: string, maxBytes: number, outsideCode: string, decode: (bytes: Buffer) => Promise<T>): (file: unknown) => Promise<T> {
    const decoded = new Map<string, T>();
    return async file => {
        const segments = fixtureSegments(file, outsideCode);
        const key = segments.join('/');
        if (!decoded.has(key)) decoded.set(key, await decode(await readFixture(root, segments, maxBytes, outsideCode)));
        return decoded.get(key)!;
    };
}

/** Reads the manifest once, as strict UTF-8 JSON, and returns the exact bytes for hashing. */
export async function readManifest(path: string): Promise<{ bytes: Buffer; cases: unknown[] }> {
    let bytes: Buffer;
    try {
        const info = await lstat(path);
        assert(!info.isSymbolicLink(), 'manifest_symlink_not_allowed');
        assert(info.isFile(), 'manifest_not_regular_file');
        bytes = await readOpened(path, 'manifest', MAX_MANIFEST_BYTES, 'manifest_byte_limit');
    } catch (error) {
        throw fileError(error, 'manifest');
    }
    let source: string;
    try {
        // A byte-order mark is kept, so JSON.parse still refuses it.
        source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
        throw new AppError('manifest_invalid_utf8');
    }
    let cases: unknown;
    try {
        cases = JSON.parse(source);
    } catch {
        // The parser message can quote manifest text, so only the code is reported.
        throw new AppError('manifest_invalid_json');
    }
    assert(Array.isArray(cases) && cases.length <= MAX_MANIFEST_CASES, 'maximum_500_cases');
    return { bytes, cases };
}
