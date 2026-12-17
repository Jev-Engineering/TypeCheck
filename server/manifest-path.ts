import { isAbsolute, relative, resolve, sep } from 'node:path';
import { assert } from '../shared/domain.js';

// Resolves a fixture path from an evaluation manifest. The file must sit inside the
// manifest's folder; names that only start with "..", such as "..sample.png", are allowed.
export function manifestFile(root: string, file: unknown): string {
    assert(typeof file === 'string' && file.length > 0 && !file.includes('\0'), 'invalid_case');
    const path = resolve(root, file), rel = relative(root, path);
    assert(rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel) && !rel.includes(':'), 'fixture_path_outside_manifest');
    return path;
}
