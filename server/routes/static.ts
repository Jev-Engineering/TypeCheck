import { readFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { AppError, assert } from '../../shared/domain.js';
import type { Config } from '../config.js';
import { assetVersion } from '../release.js';
import type { Deployment, Reply } from './context.js';

const CSP_BASE = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'";

const LEGAL_PAGES: Record<string, string> = {
    '/terms': 'activity/legal/terms.html',
    '/privacy': 'activity/legal/privacy.html',
};

const FIXED_ASSETS: Record<string, { file: string; type: string }> = {
    '/style.css': { file: 'activity/style.css', type: 'text/css; charset=utf-8' },
    '/legal.css': { file: 'activity/legal/legal.css', type: 'text/css; charset=utf-8' },
    '/vendor/discord-sdk.js': { file: 'dist/activity/vendor/discord-sdk.js', type: 'text/javascript; charset=utf-8' },
    '/vendor/THIRD_PARTY_NOTICES.txt': {
        file: 'dist/activity/vendor/THIRD_PARTY_NOTICES.txt',
        type: 'text/plain; charset=utf-8',
    },
};

const FONT_ASSETS: Record<string, string> = {
    '/fonts/schibsted-grotesk-400.woff2': 'activity/fonts/schibsted-grotesk-400.woff2',
    '/fonts/schibsted-grotesk-500.woff2': 'activity/fonts/schibsted-grotesk-500.woff2',
    '/fonts/vt323-400.woff2': 'activity/fonts/vt323-400.woff2',
    '/fonts/jetbrains-mono-400.woff2': 'activity/fonts/jetbrains-mono-400.woff2',
};

const ACTIVITY_MODULE_PATH = /^\/activity\/src\/([a-z0-9-]+(?:\/[a-z0-9-]+)*)\.js$/;
const SHARED_MODULE_PATH = /^\/shared\/([a-z0-9-]+)\.js$/;

export function buildCsp(clientId: string) {
    return {
        activityCsp: `${CSP_BASE}; frame-ancestors https://discord.com https://*.discord.com https://${clientId}.discordsays.com`,
        strictCsp: `${CSP_BASE}; frame-ancestors 'none'`,
    };
}

export function createStaticHandler(config: Config, root: string, deployment?: Deployment) {
    const { activityCsp, strictCsp } = buildCsp(config.clientId);
    // The hosting edge applies long browser caching to .js/.css whatever the app sends,
    // so the page references release-scoped paths and old modules cannot mix with new ones.
    const version = assetVersion(deployment?.release ?? null);
    const activitySrcRoot = resolve(root, 'dist', 'activity', 'src');
    const sharedRoot = resolve(root, 'dist', 'shared');

    return async function staticFile(requested: string): Promise<Reply> {
        // Only this build's scope: content cached under another release's path would be wrong for a month.
        const pathname = requested.startsWith(`/r/${version}/`)
            ? requested.slice(version.length + 3)
            : requested;

        if (pathname === '/' || pathname === '/setup') {
            const html = await readFile(resolve(root, 'activity/index.html'), 'utf8');
            return {
                bytes: Buffer.from(
                    html.replace(/(href|src)="\/(style\.css|activity\/src\/main\.js)"/g, `$1="/r/${version}/$2"`),
                ),
                type: 'text/html; charset=utf-8',
                headers: { 'Content-Security-Policy': pathname === '/' ? activityCsp : strictCsp },
            };
        }

        const legalFile = LEGAL_PAGES[pathname];
        if (legalFile) {
            const html = await readFile(resolve(root, legalFile), 'utf8');
            return {
                bytes: Buffer.from(html.replace('href="/legal.css"', `href="/r/${version}/legal.css"`)),
                type: 'text/html; charset=utf-8',
                headers: { 'Content-Security-Policy': strictCsp },
            };
        }

        const fontFile = FONT_ASSETS[pathname];
        if (fontFile) {
            let bytes: Buffer;
            try {
                bytes = await readFile(resolve(root, fontFile));
            }
            catch {
                throw new AppError('not_found', 404);
            }
            return {
                bytes,
                type: 'font/woff2',
                headers: {
                    'Cache-Control': 'public, max-age=31536000, immutable',
                    'Content-Security-Policy': activityCsp,
                },
            };
        }

        const fixedAsset = FIXED_ASSETS[pathname];
        if (fixedAsset) {
            let bytes: Buffer;
            try {
                bytes = await readFile(resolve(root, fixedAsset.file));
            }
            catch {
                throw new AppError('asset_not_built_run_npm_build', 404);
            }
            return {
                bytes,
                type: fixedAsset.type,
                headers: { 'Content-Security-Policy': activityCsp },
            };
        }

        const activityMatch = ACTIVITY_MODULE_PATH.exec(pathname);
        if (activityMatch) {
            const target = resolve(activitySrcRoot, `${activityMatch[1]!}.js`);
            assert(target.startsWith(activitySrcRoot + sep), 'not_found', 404);
            let bytes: Buffer;
            try {
                bytes = await readFile(target);
            }
            catch {
                throw new AppError('asset_not_built_run_npm_build', 404);
            }
            return {
                bytes,
                type: 'text/javascript; charset=utf-8',
                headers: { 'Content-Security-Policy': activityCsp },
            };
        }

        const sharedMatch = SHARED_MODULE_PATH.exec(pathname);
        if (sharedMatch) {
            const target = resolve(sharedRoot, `${sharedMatch[1]!}.js`);
            assert(target.startsWith(sharedRoot + sep), 'not_found', 404);
            let bytes: Buffer;
            try {
                bytes = await readFile(target);
            }
            catch {
                throw new AppError('asset_not_built_run_npm_build', 404);
            }
            return {
                bytes,
                type: 'text/javascript; charset=utf-8',
                headers: { 'Content-Security-Policy': activityCsp },
            };
        }

        throw new AppError('not_found', 404);
    };
}
