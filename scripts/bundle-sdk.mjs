import { build } from 'esbuild';
import { access, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, posix, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function asciiCompare(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
}

async function pathExists(filePath) {
    try {
        await access(filePath);
        return true;
    } catch {
        return false;
    }
}

async function resolveInstalledPackageDir(rootDir, enclosingPkgDir, libPkgName) {
    const candidates = [posix.join(enclosingPkgDir, 'node_modules', libPkgName)];
    const parts = enclosingPkgDir.split('/');
    for (let i = parts.length - 1; i >= 0; i--) {
        if (parts[i] === 'node_modules') {
            candidates.push(posix.join(...parts.slice(0, i + 1), libPkgName));
        }
    }
    const seen = new Set();
    for (const relDir of candidates) {
        if (seen.has(relDir)) continue;
        seen.add(relDir);
        if (await pathExists(join(rootDir, relDir, 'package.json'))) {
            return relDir;
        }
    }
    return null;
}

function extractLeadingLicenseComment(source) {
    const match = /^\s*\/\*([\s\S]*?)\*\//.exec(source);
    if (!match) return null;
    const text = match[1].trim();
    if (!/(?:copyright|permission is hereby granted|licen[cs]e|redistribution)/i.test(text)) {
        return null;
    }
    return text;
}

/**
 * Derive bundled third-party package directories (including nested node_modules
 * and Rollup-vendored `output/lib/<pkg>` sub-libraries) from esbuild's metafile.
 */
export async function extractBundledNoticeSources(metafile, rootDir = process.cwd()) {
    const inputs = Object.keys(metafile?.inputs ?? {});
    const packageDirs = new Set();
    const vendoredInputs = new Map();

    for (const rawInput of inputs) {
        const normalized = rawInput.replaceAll('\\', '/');
        const pkgMatches = [...normalized.matchAll(/(?:^|\/)(node_modules\/(?:@[^/]+\/)?[^/]+)(?=\/|$)/g)];
        if (!pkgMatches.length) continue;

        const last = pkgMatches[pkgMatches.length - 1];
        const pkgEnd = last.index + last[0].length;
        const pkgDir = normalized.slice(0, pkgEnd).replace(/^\.?\//, '');
        packageDirs.add(pkgDir);

        const subpath = normalized.slice(pkgEnd);
        const vendoredMatch = /^\/output\/lib\/((?:@[^/]+\/)?[^/]+)\//.exec(subpath);
        if (vendoredMatch) {
            const libName = vendoredMatch[1];
            if (!vendoredInputs.has(libName)) {
                vendoredInputs.set(libName, { enclosingPkgDir: pkgDir, inputPath: normalized });
            }
        }
    }

    const inlineFallbackNotices = [];
    for (const [libName, info] of [...vendoredInputs.entries()].sort(([a], [b]) => asciiCompare(a, b))) {
        const resolvedDir = await resolveInstalledPackageDir(rootDir, info.enclosingPkgDir, libName);
        if (resolvedDir) {
            packageDirs.add(resolvedDir);
            continue;
        }
        const enclosingPkg = JSON.parse(await readFile(join(rootDir, info.enclosingPkgDir, 'package.json'), 'utf8'));
        if (enclosingPkg.dependencies?.[libName]) {
            throw new Error(`Missing installed package for bundled dependency ${libName} (from ${info.inputPath})`);
        }
        const source = await readFile(join(rootDir, info.inputPath), 'utf8');
        const header = extractLeadingLicenseComment(source);
        if (!header) {
            throw new Error(`Missing license notice for vendored library ${libName} (${info.inputPath})`);
        }
        inlineFallbackNotices.push({
            sortKey: `${libName}@vendored`,
            header: `${libName} (vendored in ${info.enclosingPkgDir})`,
            body: header,
        });
    }

    return {
        packageDirs: [...packageDirs].sort(asciiCompare),
        inlineFallbackNotices,
    };
}

export async function collectThirdPartyNotices(metafile, rootDir = process.cwd()) {
    const { packageDirs, inlineFallbackNotices } = await extractBundledNoticeSources(metafile, rootDir);
    if (!packageDirs.length) {
        throw new Error('esbuild metafile reported no bundled node_modules packages');
    }

    const entries = [];
    for (const relDir of packageDirs) {
        const absDir = join(rootDir, relDir);
        const pkg = JSON.parse(await readFile(join(absDir, 'package.json'), 'utf8'));
        const files = (await readdir(absDir))
            .filter(f => /^licen[cs]e(?:\.|$)/i.test(f))
            .sort(asciiCompare);
        if (!files.length) {
            throw new Error(`Missing license notice for ${pkg.name ?? relDir} (${relDir})`);
        }
        const texts = await Promise.all(files.map(f => readFile(join(absDir, f), 'utf8')));
        entries.push({
            sortKey: `${pkg.name}@${pkg.version}\0${relDir}`,
            text: `${pkg.name}@${pkg.version} (${pkg.license ?? 'UNKNOWN'})\n${texts.join('\n')}`,
        });
    }

    for (const fallback of inlineFallbackNotices) {
        entries.push({
            sortKey: `${fallback.sortKey}\0inline`,
            text: `${fallback.header}\n${fallback.body}`,
        });
    }

    entries.sort((a, b) => asciiCompare(a.sortKey, b.sortKey));
    return entries.map(e => e.text).join('\n\n--------------------\n\n');
}

export async function bundleSdk(rootDir = process.cwd()) {
    const result = await build({
        stdin: {
            contents: 'export { DiscordSDK } from "@discord/embedded-app-sdk";',
            resolveDir: rootDir,
            sourcefile: 'discord-sdk-entry.js',
        },
        absWorkingDir: rootDir,
        outfile: join(rootDir, 'dist/activity/vendor/discord-sdk.js'),
        bundle: true,
        format: 'esm',
        platform: 'browser',
        target: 'es2022',
        minify: true,
        legalComments: 'eof',
        metafile: true,
    });
    const noticesText = await collectThirdPartyNotices(result.metafile, rootDir);
    await writeFile(join(rootDir, 'dist/activity/vendor/THIRD_PARTY_NOTICES.txt'), noticesText);
    console.log('Official Discord Embedded App SDK bundled.');
    return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    await bundleSdk(process.cwd());
}
