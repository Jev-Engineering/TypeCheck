import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { safeServerError } from './error-log.js';
export interface Release { commit: string; run: string | null; migrate: boolean }
// release.json is added to the release artifact branch by the production workflow;
// development and container builds have none and report a null release. `migrate` is set
// only for a release the workflow admitted as an expand-only migration after a confirmed backup.
export async function loadRelease(root: string): Promise<Release | null> {
    let raw: string;
    try {
        raw = await readFile(resolve(root, 'release.json'), 'utf8');
    }
    catch (e) {
        if ((e as { code?: string })?.code !== 'ENOENT') {
            console.error(JSON.stringify({ event: 'release_metadata_warning', reason: 'read_failed', ...safeServerError(e) }));
        }
        return null;
    }
    let value: { commit?: unknown; run?: unknown; migrate?: unknown };
    try {
        value = JSON.parse(raw);
    }
    catch (e) {
        console.error(JSON.stringify({ event: 'release_metadata_warning', reason: 'invalid_json', ...safeServerError(e) }));
        return null;
    }
    if (typeof value?.commit !== 'string' || !/^[0-9a-f]{40}$/.test(value.commit)) {
        console.error(JSON.stringify({ event: 'release_metadata_warning', reason: 'invalid_schema' }));
        return null;
    }
    return { commit: value.commit, run: typeof value.run === 'string' && /^[0-9]+-[0-9]+$/.test(value.run) ? value.run : null, migrate: value.migrate === true };
}
export const assetVersion = (release: Release | null) => release ? release.commit.slice(0, 12) : 'dev';
