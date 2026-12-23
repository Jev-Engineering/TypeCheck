// Groups local benchmark images by the unchanged production normalizer. Reads and writes local files only.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { decodeUtf8 } from './benchmark-variants.mjs';

/** An unreadable file and a rejected image are different: only the second is a statement about the image. */
export async function buildIndex(cases, { normalize, hashVersion, read = readFileSync }) {
    if (!Array.isArray(cases) || cases.some(item => typeof item?.file !== 'string')) throw Error('invalid_image_index_input');
    const results = [];
    for (const item of cases) {
        let bytes;
        try {
            bytes = read(item.file);
        } catch {
            results.push({ ...item, error: 'file_unreadable' });
            continue;
        }
        try {
            const image = await normalize(bytes);
            results.push({ ...item, sourceSha256: createHash('sha256').update(bytes).digest('hex'), normalizedSha256: image.sha256 });
        } catch {
            results.push({ ...item, error: 'normalization_rejected' });
        }
    }
    return { hashVersion, results };
}

async function main([input, output, ...rest]) {
    if (!input || !output || rest.length) throw Error('usage: benchmark-image-index.mjs <input.json> <new-output.json>');
    // This needs `npm run build` first. The import is deferred so the grouping logic can be tested without it.
    const { normalize, NORMALIZATION_HASH_VERSION } = await import('../dist/server/images.js');
    const index = await buildIndex(JSON.parse(decodeUtf8(readFileSync(input))), { normalize, hashVersion: NORMALIZATION_HASH_VERSION });
    writeFileSync(output, JSON.stringify(index), { flag: 'wx' });
    console.log(JSON.stringify({ indexed: index.results.length, rejected: index.results.filter(row => row.error).length }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    await main(process.argv.slice(2));
}
