/** Isolated local UI preview. Never imported by the production server. */
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { csvCell } from '../dist/server/security.js';
import { buildCalibrationHistogram, summarizeBuckets } from '../dist/shared/analytics.js';
import { previewCosts } from './preview-cost-data.mjs';
import {
    authority,
    credential,
    events,
    groups,
    guild,
    images,
    metadata,
    rules,
    settings,
    user,
} from './preview-data.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const activitySrcRoot = resolve(root, 'dist/activity/src');
const sharedRoot = resolve(root, 'dist/shared');

const ACTIVITY_MODULE_RE = /^\/activity\/src\/([a-z0-9-]+(?:\/[a-z0-9-]+)*)\.js$/;
const SHARED_MODULE_RE = /^\/shared\/([a-z0-9-]+)\.js$/;

const sdk = `export class DiscordSDK {
    guildId = '${guild}';
    async ready() {}
    commands = {
        authorize: async () => ({ code: 'offline-preview-code' }),
        authenticate: async () => ({ user: { id: '${user}' } }),
        openExternalLink: async () => ({}),
    };
}`;

const files = {
    '/': 'activity/index.html',
    '/index.html': 'activity/index.html',
    '/setup': 'activity/index.html',
    '/style.css': 'activity/style.css',
    '/terms': 'activity/legal/terms.html',
    '/privacy': 'activity/legal/privacy.html',
    '/legal.css': 'activity/legal/legal.css',
    '/vendor/THIRD_PARTY_NOTICES.txt': 'dist/activity/vendor/THIRD_PARTY_NOTICES.txt',
    '/fonts/schibsted-grotesk-400.woff2': 'activity/fonts/schibsted-grotesk-400.woff2',
    '/fonts/schibsted-grotesk-500.woff2': 'activity/fonts/schibsted-grotesk-500.woff2',
    '/fonts/vt323-400.woff2': 'activity/fonts/vt323-400.woff2',
    '/fonts/jetbrains-mono-400.woff2': 'activity/fonts/jetbrains-mono-400.woff2',
};

function contentTypeFor(filePath) {
    if (filePath.endsWith('.js')) {
        return 'text/javascript; charset=utf-8';
    }
    if (filePath.endsWith('.css')) {
        return 'text/css; charset=utf-8';
    }
    if (filePath.endsWith('.txt')) {
        return 'text/plain; charset=utf-8';
    }
    if (filePath.endsWith('.woff2')) {
        return 'font/woff2';
    }
    return 'text/html; charset=utf-8';
}

function safeContainedPath(baseDir, relativePath) {
    const resolved = resolve(baseDir, relativePath);
    const prefix = baseDir.endsWith(sep) ? baseDir : baseDir + sep;
    return resolved.startsWith(prefix) ? resolved : null;
}

const previewCalibrations = [
    {
        id: '00000000-0000-4000-8000-000000000101',
        guildId: guild,
        revision: 1,
        createdAt: '2026-10-15T18:00:00.000Z',
        updatedAt: '2026-10-15T18:00:00.000Z',
        ruleId: rules[0].id,
        fingerprint: 'preview-fp-1',
        model: 'jev-1.16.0',
        expected: true,
        predicted: true,
        probability: 0.94,
        provenance: 'jev',
        sampleSha256: '1'.repeat(64),
        actor: user,
        content: { contextConfidence: 0.91, readabilityConfidence: 0.88 },
    },
    {
        id: '00000000-0000-4000-8000-000000000102',
        guildId: guild,
        revision: 1,
        createdAt: '2026-10-15T18:05:00.000Z',
        updatedAt: '2026-10-15T18:05:00.000Z',
        ruleId: rules[0].id,
        fingerprint: 'preview-fp-1',
        model: 'jev-1.16.0',
        expected: false,
        predicted: false,
        probability: 0.12,
        provenance: 'jev',
        sampleSha256: '2'.repeat(64),
        actor: user,
        content: { contextConfidence: 0.84, readabilityConfidence: 0.9 },
    },
    {
        id: '00000000-0000-4000-8000-000000000103',
        guildId: guild,
        revision: 1,
        createdAt: '2026-10-15T18:10:00.000Z',
        updatedAt: '2026-10-15T18:10:00.000Z',
        ruleId: rules[1].id,
        fingerprint: 'preview-fp-2',
        model: 'jev-1.16.0',
        expected: true,
        predicted: true,
        probability: 0.86,
        provenance: 'jev',
        sampleSha256: '3'.repeat(64),
        actor: user,
        score: { confidence: 0.83 },
    },
    {
        id: '00000000-0000-4000-8000-000000000104',
        guildId: guild,
        revision: 1,
        createdAt: '2026-10-15T18:15:00.000Z',
        updatedAt: '2026-10-15T18:15:00.000Z',
        ruleId: rules[1].id,
        fingerprint: 'preview-fp-2',
        model: 'jev-1.16.0',
        expected: false,
        predicted: false,
        probability: 0.24,
        provenance: 'jev',
        sampleSha256: '4'.repeat(64),
        actor: user,
        choice: { confidence: 0.77 },
    },
    {
        id: '00000000-0000-4000-8000-000000000105',
        guildId: guild,
        revision: 1,
        createdAt: '2026-10-15T18:20:00.000Z',
        updatedAt: '2026-10-15T18:20:00.000Z',
        ruleId: rules[2].id,
        fingerprint: 'preview-fp-3',
        model: 'jev-1.14.0',
        expected: true,
        predicted: true,
        probability: 0.78,
        provenance: 'jev',
        sampleSha256: '5'.repeat(64),
        actor: user,
        text: { contextConfidence: 0.69 },
    },
    {
        id: '00000000-0000-4000-8000-000000000106',
        guildId: guild,
        revision: 1,
        createdAt: '2026-10-15T18:25:00.000Z',
        updatedAt: '2026-10-15T18:25:00.000Z',
        ruleId: rules[2].id,
        fingerprint: 'preview-fp-3',
        model: 'jev-1.14.0',
        expected: false,
        predicted: false,
        probability: 0.08,
        provenance: 'jev',
        sampleSha256: '6'.repeat(64),
        actor: user,
    },
];

function previewAnalysisKindBreakdown() {
    const today = new Date().toISOString().slice(0, 10);
    const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
    const buckets = [
        { key: 'reference', currency: 'USD', attempts: 18, successes: 16, failures: 1, pending: 0, uncertain: 1, dispatched: 18, unknownUsage: 1, priced: 18, covered: 17, inputTokens: '19200', costMicros: '806', batchedAttempts: 9, totalBatchedItems: 34, estimatedCallsSaved: 16, averageBatchSize: 1.89 },
        { key: 'content', currency: 'USD', attempts: 12, successes: 11, failures: 1, pending: 0, uncertain: 0, dispatched: 12, unknownUsage: 0, priced: 12, covered: 12, inputTokens: '21600', costMicros: '907', batchedAttempts: 8, totalBatchedItems: 28, estimatedCallsSaved: 16, averageBatchSize: 2.33 },
        { key: 'text', currency: 'USD', attempts: 10, successes: 10, failures: 0, pending: 0, uncertain: 0, dispatched: 10, unknownUsage: 0, priced: 10, covered: 10, inputTokens: '11500', costMicros: '483', batchedAttempts: 6, totalBatchedItems: 20, estimatedCallsSaved: 10, averageBatchSize: 2.0 },
        { key: 'score', currency: 'USD', attempts: 6, successes: 6, failures: 0, pending: 0, uncertain: 0, dispatched: 6, unknownUsage: 0, priced: 6, covered: 6, inputTokens: '8400', costMicros: '353', batchedAttempts: 4, totalBatchedItems: 14, estimatedCallsSaved: 8, averageBatchSize: 2.33 },
        { key: 'choice', currency: 'USD', attempts: 5, successes: 5, failures: 0, pending: 0, uncertain: 0, dispatched: 5, unknownUsage: 0, priced: 5, covered: 5, inputTokens: '7000', costMicros: '294', batchedAttempts: 3, totalBatchedItems: 11, estimatedCallsSaved: 6, averageBatchSize: 2.2 },
        { key: 'multimodal', currency: 'USD', attempts: 2, successes: 2, failures: 0, pending: 0, uncertain: 0, dispatched: 2, unknownUsage: 0, priced: 2, covered: 2, inputTokens: '4200', costMicros: '176', batchedAttempts: 2, totalBatchedItems: 6, estimatedCallsSaved: 4, averageBatchSize: 3.0 },
    ];
    return {
        partial: true,
        buckets,
        totals: summarizeBuckets(buckets),
        trackingStart: today + 'T00:00:00.000Z',
        legacy: { calls: '12', inputTokens: '8400' },
        start: today,
        end: tomorrow,
    };
}

export function createPreviewServer() {
    return createServer(async (req, res) => {
        const rawUrl = req.url ?? '/';
        const rawPath = rawUrl.split('?')[0] ?? '/';
        let path = '/';
        const send = (status, value, type = 'application/json') => {
            res.writeHead(status, {
                'Content-Type': type,
                'Cache-Control': 'no-store',
                'X-Preview-Only': 'true',
            });
            res.end(type.startsWith('application/json') ? JSON.stringify(value) : value);
        };

        try {
            const url = new URL(rawUrl, 'http://localhost');
            path = url.pathname;
            if (
                rawPath.includes('..') ||
                rawPath.toLowerCase().includes('%2e') ||
                rawPath.includes('\\')
            ) {
                return send(404, { error: 'preview_route_not_found' });
            }
            if (path === '/vendor/discord-sdk.js') {
                return send(200, sdk, 'text/javascript; charset=utf-8');
            }
            if (Object.hasOwn(files, path)) {
                const target = files[path];
                return send(200, await readFile(resolve(root, target)), contentTypeFor(target));
            }
            const activityMatch = ACTIVITY_MODULE_RE.exec(path);
            if (activityMatch) {
                const resolved = safeContainedPath(activitySrcRoot, `${activityMatch[1]}.js`);
                if (!resolved) {
                    return send(404, { error: 'preview_route_not_found' });
                }
                return send(200, await readFile(resolved), 'text/javascript; charset=utf-8');
            }
            const sharedMatch = SHARED_MODULE_RE.exec(path);
            if (sharedMatch) {
                const resolved = safeContainedPath(sharedRoot, `${sharedMatch[1]}.js`);
                if (!resolved) {
                    return send(404, { error: 'preview_route_not_found' });
                }
                return send(200, await readFile(resolved), 'text/javascript; charset=utf-8');
            }
            if (path === '/api/config') {
                return send(200, { clientId: '100000000000000099', preview: true });
            }
            if (path === '/api/auth/start') {
                return send(200, { nonce: 'offline-preview-nonce' });
            }
            if (path === '/api/auth/exchange') {
                return send(200, {
                    sessionToken: 'offline-preview-session',
                    accessToken: 'offline-preview-access',
                    authority,
                    expiresIn: 900,
                });
            }
            if (path === '/api/auth/browser/session') {
                return send(401, { error: 'unauthorized' });
            }
            if (req.method !== 'GET') {
                return send(403, { error: 'offline_preview_is_read_only' });
            }
            if (!path.startsWith(`/api/g/${guild}/`)) {
                return send(404, { error: 'preview_route_not_found' });
            }
            const route = path.slice(`/api/g/${guild}/`.length);
            if (route === 'analytics/export') {
                const page = previewCosts('analytics/attempts', url.searchParams);
                const rows = [
                    ['id', 'model', 'outcome', 'reportedInputTokens', 'estimatedCostMicros'],
                    ...page.items.map(a => [
                        a.id,
                        a.model,
                        a.outcome,
                        a.inputTokens ?? 'Usage unknown',
                        a.costMicros ?? 'Estimate unavailable',
                    ]),
                ];
                return send(
                    200,
                    rows.map(row => row.map(csvCell).join(',')).join('\r\n'),
                    'text/csv',
                );
            }
            if (route === 'analytics/calibrations') {
                const filterModel = url.searchParams.get('model')?.trim() || null;
                const filterRuleId = url.searchParams.get('ruleId')?.trim().toLowerCase() || null;
                const filtered = previewCalibrations.filter(
                    c =>
                        (filterModel === null || c.model === filterModel) &&
                        (filterRuleId === null || c.ruleId.toLowerCase() === filterRuleId),
                );
                return send(200, buildCalibrationHistogram(filtered));
            }
            if (route === 'analytics/breakdown' && url.searchParams.get('group') === 'analysisKind') {
                return send(200, previewAnalysisKindBreakdown());
            }
            if (route.startsWith('analytics/')) {
                return send(200, previewCosts(route, url.searchParams));
            }
            if (route === 'me') return send(200, authority);
            if (route === 'meta') return send(200, metadata);
            if (route === 'match-thresholds') return send(200, settings.value.thresholds);
            if (route === 'settings') return send(200, settings);
            if (route === 'credentials') return send(200, credential);
            if (route === 'dashboard') {
                return send(200, {
                    settings,
                    botOnline: false,
                    credential,
                    usage: { calls: 0, inputTokens: 0, day: '2026-10-15' },
                    counts: {
                        images: 3,
                        rules: 3,
                        evaluations: 0,
                        events: 2,
                        successful: 0,
                        suppressedOrFailed: 2,
                    },
                    recent: events,
                });
            }
            if (route === 'images') return send(200, images);
            if (route === 'scans') return send(200, []);
            if (route === 'groups') return send(200, groups);
            if (route === 'rules') return send(200, rules);
            if (route === 'grants') return send(200, []);
            if (route.endsWith('/content')) {
                return send(200, await readFile(resolve(root, 'fixtures/reference.png')), 'image/png');
            }
            if (route.endsWith('/calibration') || route.endsWith('/calibrations')) {
                const parts = route.split('/');
                const ruleId = parts.length === 3 && parts[0] === 'rules' ? parts[1].toLowerCase() : null;
                const filterModel = (url.searchParams.get('targetModel') ?? url.searchParams.get('model'))?.trim() || null;
                const items = ruleId
                    ? previewCalibrations.filter(
                          c =>
                              c.ruleId.toLowerCase() === ruleId &&
                              (filterModel === null || c.model === filterModel),
                      )
                    : [];
                return send(200, items);
            }
            if (['events', 'evaluations', 'audit', 'actions'].includes(route)) {
                return send(200, {
                    items: route === 'events' ? events : [],
                    nextBefore: null,
                    totalRetained: route === 'events' ? 2 : 0,
                });
            }
            return send(404, { error: 'preview_route_not_found' });
        } catch (error) {
            if (res.headersSent) {
                return;
            }
            if (error instanceof TypeError) {
                return send(400, { error: 'invalid_preview_url' });
            }
            if (error && typeof error === 'object' && error.code === 'ENOENT') {
                if (ACTIVITY_MODULE_RE.test(path) || SHARED_MODULE_RE.test(path)) {
                    return send(404, { error: 'preview_asset_not_found' });
                }
            }
            send(500, { error: 'preview_asset_missing_run_compile' });
        }
    });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const port = Number(process.env.PREVIEW_PORT ?? 4173);
    const server = createPreviewServer();
    server.listen(port, '127.0.0.1', () => {
        const address = server.address();
        const boundPort = typeof address === 'object' && address ? address.port : port;
        console.log(
            `Read-only preview: http://127.0.0.1:${boundPort} — synthetic data, not Discord authentication.`,
        );
    });
}
