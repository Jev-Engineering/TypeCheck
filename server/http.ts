import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { AppError, assert, snowflake } from '../shared/domain.js';
import type { Config } from './config.js';
import { safeServerError } from './error-log.js';
import { Onboarding } from './onboarding.js';
import { handleAnalyticsRoutes } from './routes/analytics.js';
import { authenticateSession, handleLogout, handlePublicRoutes } from './routes/auth.js';
import {
    MAX_KNOWN_SESSIONS,
    MAX_RATE_KEYS,
    READY_CACHE_MS,
    createRateLimiter,
    extractClientIp,
    type Deployment,
    type GuildContext,
    type GuildRouteHandler,
    type HttpRuntime,
    type PublicRequestContext,
    type Reply,
    type VerifiedOnboarding,
} from './routes/context.js';
import { handleImageRoutes } from './routes/images.js';
import { handleLogRoutes } from './routes/logs.js';
import { handleOnboardingRoutes } from './routes/onboarding.js';
import { handlePackRoutes } from './routes/packs.js';
import { handleRuleRoutes } from './routes/rules.js';
import { handleScanRoutes } from './routes/scans.js';
import { handleSettingsRoutes } from './routes/settings.js';
import { buildCsp, createStaticHandler } from './routes/static.js';
import { safeError } from './security.js';
import type { Services } from './services.js';
import { seedStarterReferences } from './starter-references.js';
import { Deferred } from './throttle.js';

export { createRateLimiter, extractClientIp, type Deployment };

const GUILD_ROUTERS: readonly GuildRouteHandler[] = [
    handleOnboardingRoutes,
    handlePackRoutes,
    handleAnalyticsRoutes,
    handleScanRoutes,
    handleSettingsRoutes,
    handleImageRoutes,
    handleRuleRoutes,
    handleLogRoutes,
];

const httpDrainers = new WeakMap<Server, () => Promise<void>>();

export async function drainHttp(server: Server): Promise<void> {
    await httpDrainers.get(server)?.();
}

export function createHttp(
    services: Services,
    config: Config,
    root = process.cwd(),
    readiness?: () => Promise<boolean>,
    controllerState?: () => string,
    deployment?: Deployment,
) {
    const { store, discord } = services;
    const onboarding: VerifiedOnboarding = new Onboarding(services);
    const rateLimiter = createRateLimiter(MAX_RATE_KEYS);
    const trustProxyHops = config.trustProxyHops ?? 0;
    const origins = new Set([config.publicOrigin, `https://${config.clientId}.discordsays.com`]);
    const rate = (key: string, max: number) => rateLimiter.check(key, max);
    const knownSessions = new Map<string, number>();

    const rememberSession = (hash: string, expiresAt: number) => {
        const now = Date.now();
        if (expiresAt <= now) {
            knownSessions.delete(hash);
            return;
        }
        if (knownSessions.get(hash) === expiresAt)
            return;
        if (knownSessions.has(hash))
            knownSessions.delete(hash);
        let pruned = 0;
        while (pruned < 2 && knownSessions.size > 0) {
            const first = knownSessions.entries().next().value as [string, number] | undefined;
            if (!first || first[1] > now)
                break;
            knownSessions.delete(first[0]);
            pruned++;
        }
        while (knownSessions.size >= MAX_KNOWN_SESSIONS) {
            const oldest = knownSessions.keys().next().value;
            if (oldest === undefined)
                break;
            knownSessions.delete(oldest);
        }
        knownSessions.set(hash, expiresAt);
    };

    let readyCache: { ready: boolean; until: number } | null = null;
    let readyInFlight: Promise<boolean> | null = null;
    const checkReady = async (): Promise<boolean> => {
        if (!readiness)
            return false;
        const now = Date.now();
        if (readyCache && readyCache.until > now)
            return readyCache.ready;
        if (!readyInFlight) {
            readyInFlight = Promise.resolve()
                .then(() => readiness())
                .catch(() => false)
                .then((ready) => {
                    readyCache = { ready, until: Date.now() + READY_CACHE_MS };
                    return ready;
                })
                .finally(() => {
                    readyInFlight = null;
                });
        }
        return readyInFlight;
    };

    // Operational log lines carry codes, timings and request IDs only: never tokens, bodies or member data.
    // The plain-text prefix keeps every field: the hosting log processor collapses bare JSON to a few keys.
    const log = (event: Record<string, unknown>) => console.log('TYPECHECK_EVENT_V1 ' + JSON.stringify(event));

    // Starter references are copied after the sign-in reply. The copy normalizes 33 images in one transaction,
    // which can outlast the hosting/Discord proxy timeout and turn a completed sign-in into a 502.
    const seeding = new Map<string, Promise<void>>();
    const seedInBackground = (guild: string) => {
        if (seeding.has(guild))
            return;
        const started = Date.now();
        seeding.set(
            guild,
            seedStarterReferences(services, guild, root)
                .then(
                    () => log({ event: 'starter_references_seed', guild, outcome: 'done', ms: Date.now() - started }),
                    e => log({
                        event: 'starter_references_seed',
                        guild,
                        outcome: safeError(e),
                        ...safeServerError(e),
                        ms: Date.now() - started,
                    }),
                )
                .finally(() => seeding.delete(guild)),
        );
    };

    const isBotOnline = async (): Promise<boolean> => {
        if (discord.online)
            return true;
        const gateway = await store.durable.get('gateway:' + discord.botId);
        return gateway?.data?.online === true && gateway.due > Date.now();
    };

    const runtime: HttpRuntime = {
        services,
        config,
        root,
        onboarding,
        rateLimiter,
        rate,
        trustProxyHops,
        origins,
        knownSessions,
        rememberSession,
        checkReady,
        controllerState,
        deployment,
        log,
        seedInBackground,
        isBotOnline,
    };

    async function dispatch(req: IncomingMessage, res: ServerResponse, url: URL, origin: string): Promise<Reply> {
        const method = req.method ?? 'GET';
        const ip = extractClientIp(req, trustProxyHops);
        const publicCtx: PublicRequestContext = { req, res, url, method, origin, ip, runtime };

        const publicReply = await handlePublicRoutes(publicCtx);
        if (publicReply)
            return publicReply;

        const { hash, session } = await authenticateSession(publicCtx);
        const logoutReply = await handleLogout(publicCtx, hash);
        if (logoutReply)
            return logoutReply;

        const segments = url.pathname.split('/').filter(Boolean);
        assert(segments[0] === 'api' && segments[1] === 'g' && snowflake(segments[2]), 'route_not_found', 404);
        const guild = segments[2];
        assert(guild === session.guildId, 'cross_guild_access_denied', 403);

        // Every guild request verifies LIVE membership/roles. Client claims are never authority.
        const authority = await services.authority(guild, session.userId);
        const guildCtx: GuildContext = {
            req,
            res,
            url,
            method,
            segments,
            route: segments.slice(3).join('/'),
            guild,
            authority,
            sessionHash: hash,
            runtime,
        };

        for (const handler of GUILD_ROUTERS) {
            const reply = await handler(guildCtx);
            if (reply)
                return reply;
        }

        throw new AppError('route_not_found', 404);
    }

    const { strictCsp } = buildCsp(config.clientId);
    const staticFile = createStaticHandler(config, root, deployment);

    const server = createServer(async (req, res) => {
        const requestId = randomUUID();
        const started = Date.now();
        let path = '';
        res.once('finish', () => {
            if (path.startsWith('/api/auth/') || res.statusCode >= 500) {
                log({
                    event: 'http_request',
                    method: req.method,
                    path,
                    status: res.statusCode,
                    ms: Date.now() - started,
                    requestId,
                });
            }
        });
        res.setHeader('X-Request-Id', requestId);
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('Content-Security-Policy', strictCsp);
        if (config.production)
            res.setHeader('Strict-Transport-Security', 'max-age=31536000');
        try {
            let url: URL;
            try {
                url = new URL(req.url ?? '/', config.publicOrigin);
            }
            catch {
                throw new AppError('invalid_request_url', 400);
            }
            path = url.pathname;
            const origin = req.headers.origin ?? '';
            if (origin) {
                assert(origins.has(origin), 'origin_denied', 403);
                res.setHeader('Access-Control-Allow-Origin', origin);
                res.setHeader('Vary', 'Origin');
            }
            if (req.method === 'OPTIONS') {
                assert(origin, 'origin_required', 403);
                res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
                res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
                res.writeHead(204).end();
                return;
            }
            if (!['GET', 'HEAD'].includes(req.method ?? 'GET'))
                assert(origin && origins.has(origin), 'origin_required', 403);
            if (!url.pathname.startsWith('/api/'))
                assert(req.method === 'GET' || req.method === 'HEAD', 'method_not_allowed', 405);
            const reply = url.pathname.startsWith('/api/')
                ? await dispatch(req, res, url, origin)
                : await staticFile(url.pathname);
            if (res.closed || res.destroyed || res.writableEnded)
                return;
            res.statusCode = reply.status ?? 200;
            for (const [k, v] of Object.entries(reply.headers ?? {}))
                res.setHeader(k, v);
            res.setHeader('Content-Type', reply.type ?? 'application/json; charset=utf-8');
            res.end(req.method === 'HEAD' ? undefined : reply.bytes ?? JSON.stringify(reply.body ?? {}));
        }
        catch (e) {
            if (res.closed || res.destroyed || res.writableEnded)
                return;
            if (e instanceof Deferred) {
                res.setHeader('Retry-After', String(Math.max(1, Math.ceil((e.until - Date.now()) / 1000))));
            }
            res.statusCode = e instanceof AppError ? e.status : 500;
            if (res.statusCode >= 500)
                log({ event: 'http_error', ...safeServerError(e), path, requestId });
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.end(
                req.method === 'HEAD'
                    ? undefined
                    : JSON.stringify({
                        error: safeError(e),
                        requestId,
                        ...(e instanceof Deferred ? { nextAttempt: e.until } : {}),
                    }),
            );
        }
    });

    server.headersTimeout = 15000;
    server.requestTimeout = 150000;
    server.keepAliveTimeout = 5000;
    httpDrainers.set(server, async () => {
        while (seeding.size > 0)
            await Promise.allSettled([...seeding.values()]);
    });
    return server;
}
