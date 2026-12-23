import { createHash } from 'node:crypto';
import {
    AppError,
    assert,
    onlyKeys,
    snowflake,
    text,
    type CipherEnvelope,
    type Session,
} from '../../shared/domain.js';
import { digest, token } from '../security.js';
import {
    AUTH_BODY,
    BEARER_FAIL_LIMIT,
    jsonBody,
    readCookie,
    requireManager,
    type PublicRequestContext,
    type Reply,
} from './context.js';

// Every session token is token(): 32 random bytes as exactly 43 unpadded base64url characters. A bearer value that is
// longer or uses any other character cannot be a session, so it is refused without a lookup. Shorter base64url values
// still take the lookup and count toward the shared-address limit, as the Wave 2 contract tests require.
const SESSION_TOKEN_RE = /^[A-Za-z0-9_-]{1,43}$/;

export async function handlePublicRoutes(ctx: PublicRequestContext): Promise<Reply | null> {
    const { req, url, method, origin, ip, runtime } = ctx;
    const { services, config, rate, rememberSession, seedInBackground, log, checkReady, controllerState, deployment } = runtime;
    const { store, discord } = services;

    if (url.pathname === '/api/config' && method === 'GET') {
        return {
            body: {
                clientId: config.clientId,
                dashboardUrl: config.publicOrigin + '/setup',
                version: '0.1.0',
                experimental: true,
            },
        };
    }

    if (url.pathname === '/api/health' && method === 'GET') {
        return {
            body: {
                status: controllerState?.() ?? 'running',
                ...(deployment ? { release: deployment.release?.commit ?? null, storage: deployment.storage } : {}),
            },
        };
    }

    if (url.pathname === '/api/ready' && method === 'GET') {
        const ready = await checkReady();
        return {
            status: ready ? 200 : 503,
            body: {
                status: ready ? 'ready' : 'not_ready',
                ...(controllerState ? { controller: controllerState() } : {}),
            },
        };
    }

    if (url.pathname === '/api/auth/start' && method === 'POST') {
        rate('auth:' + ip, 20);
        const nonce = token();
        await store.createNonce(digest(nonce), origin);
        return { body: { nonce } };
    }

    if (['/api/auth/exchange', '/api/auth/renew'].includes(url.pathname) && method === 'POST') {
        rate('auth:' + ip, 20);
        const b = await jsonBody(req, AUTH_BODY);
        const renewing = url.pathname === '/api/auth/renew';
        onlyKeys(b, renewing ? ['accessToken', 'nonce', 'guildId'] : ['code', 'nonce', 'guildId']);
        assert(snowflake(b.guildId), 'invalid_guild');
        assert(
            typeof b.nonce === 'string' && await store.consumeNonce(digest(b.nonce), origin),
            'invalid_or_expired_nonce',
            401,
        );
        const guildId = b.guildId;
        const stages: Record<string, number> = {};
        const stage = async <T>(name: string, run: () => Promise<T>) => {
            const started = Date.now();
            try {
                return await run();
            }
            finally {
                stages[name] = Date.now() - started;
            }
        };
        try {
            const auth = await stage('discord_oauth', async () => (
                renewing
                    ? { userId: await discord.oauthIdentity(text(b.accessToken, 2048)), accessToken: undefined }
                    : await discord.exchange(text(b.code, 2048))
            ));
            const a = await stage('authority', () => services.authority(guildId, auth.userId));
            assert(a.capabilities.length > 0, 'no_delegated_access', 403);
            await stage('settings', () => store.getSettings(guildId));
            const sessionToken = token();
            const sessionHash = digest(sessionToken);
            const expiresAt = Date.now() + 15 * 60000;
            await stage('session', async () => {
                await store.createSession(sessionHash, { userId: auth.userId, guildId, expiresAt });
                await services.audit(guildId, auth.userId, 'session.created', 'session');
            });
            rememberSession(sessionHash, expiresAt);
            seedInBackground(guildId);
            return {
                body: {
                    sessionToken,
                    accessToken: auth.accessToken,
                    authority: a,
                    expiresIn: 900,
                },
            };
        }
        finally {
            log({ event: 'auth_stages', path: url.pathname, guild: guildId, stages });
        }
    }

    // Independent browser OAuth: state is one-use, origin/guild/browser-bound with PKCE S256; no Activity SDK.
    const oauthCookie = config.production ? '__Host-tc_oauth' : 'tc_oauth';
    const bootCookie = config.production ? '__Host-tc_boot' : 'tc_boot';
    const cookieFlags = config.production
        ? '; HttpOnly; SameSite=Lax; Path=/; Secure'
        : '; HttpOnly; SameSite=Lax; Path=/api/auth/browser';

    if (url.pathname === '/api/auth/browser/start' && method === 'POST') {
        assert(origin === config.publicOrigin, 'browser_origin_required', 403);
        rate('auth:' + ip, 20);
        const b = await jsonBody(req, AUTH_BODY);
        onlyKeys(b, ['guildId']);
        assert(snowflake(b.guildId), 'invalid_guild');
        const state = token();
        const verifier = token();
        const codeChallenge = createHash('sha256').update(verifier).digest('base64url');
        await store.createNonce(digest(state), `${config.publicOrigin}:${b.guildId}:${digest(verifier)}`);
        const authorize = new URL('https://discord.com/oauth2/authorize');
        authorize.search = new URLSearchParams({
            client_id: config.clientId,
            response_type: 'code',
            scope: 'identify',
            redirect_uri: config.publicOrigin + '/api/auth/browser/callback',
            state,
            code_challenge: codeChallenge,
            code_challenge_method: 'S256',
        }).toString();
        return {
            body: { authorizeUrl: authorize.toString() },
            headers: {
                'Set-Cookie': `${oauthCookie}=${b.guildId}.${state}.${verifier}${cookieFlags}; Max-Age=300`,
            },
        };
    }

    if (url.pathname === '/api/auth/browser/callback' && method === 'GET') {
        rate('auth:' + ip, 20);
        const parts = readCookie(req, oauthCookie).split('.');
        const [guild, state, verifier] = parts;
        assert(
            parts.length === 3
            && snowflake(guild)
            && state
            && verifier
            && url.searchParams.get('state') === state
            && await store.consumeNonce(digest(state), `${config.publicOrigin}:${guild}:${digest(verifier)}`),
            'invalid_or_expired_state',
            401,
        );
        const auth = await discord.exchange(
            text(url.searchParams.get('code'), 2048),
            config.publicOrigin + '/api/auth/browser/callback',
            verifier,
        );
        const a = await services.authority(guild, auth.userId);
        requireManager(a);
        await store.getSettings(guild);
        const sessionToken = token();
        const expiresAt = Date.now() + 15 * 60000;
        const sessionHash = digest(sessionToken);
        await store.createSession(sessionHash, { userId: auth.userId, guildId: guild, expiresAt });
        await services.audit(guild, auth.userId, 'session.browser_created', 'session');
        rememberSession(sessionHash, expiresAt);
        const bootCode = token();
        const bootId = 'boot:' + digest(bootCode);
        const bootExpiresAt = Date.now() + 60000;
        await store.durable.change(
            bootId,
            {
                id: bootId,
                guild,
                kind: 'browser_boot',
                due: bootExpiresAt,
                data: {
                    used: false,
                    guildId: guild,
                    sessionHash,
                    token: services.vault.encrypt(guild, sessionToken),
                    createdAt: new Date().toISOString(),
                },
            },
            () => { },
        );
        seedInBackground(guild);
        return {
            status: 303,
            headers: {
                Location: '/setup',
                'Set-Cookie': [
                    `${bootCookie}=${bootCode}${cookieFlags}; Max-Age=60`,
                    `${oauthCookie}=${cookieFlags}; Max-Age=0`,
                ],
            },
        };
    }

    if (url.pathname === '/api/auth/browser/session' && method === 'POST') {
        assert(origin === config.publicOrigin, 'browser_origin_required', 403);
        rate('auth:' + ip, 20);
        const bootCode = readCookie(req, bootCookie);
        assert(bootCode && bootCode.length <= 200, 'browser_login_required', 401);
        const bootId = 'boot:' + digest(bootCode);
        const existing = await store.durable.get(bootId);
        assert(
            existing?.kind === 'browser_boot' && existing.data?.used === false && existing.due > Date.now(),
            'browser_login_required',
            401,
        );
        const consumed = await store.durable.change(
            bootId,
            { id: bootId, guild: null, kind: 'browser_boot', due: 0, data: null },
            (row) => {
                assert(
                    row.kind === 'browser_boot' && row.data?.used === false && row.due > Date.now(),
                    'browser_login_required',
                    401,
                );
                const payload = {
                    guildId: row.data.guildId as string,
                    sessionHash: row.data.sessionHash as string,
                    encryptedToken: row.data.token as CipherEnvelope,
                };
                row.data = { used: true, createdAt: row.data.createdAt ?? new Date().toISOString() };
                row.due = 0;
                return payload;
            },
        );
        const session = await store.session(consumed.sessionHash);
        assert(session && session.guildId === consumed.guildId, 'browser_login_required', 401);
        const rawToken = services.vault.decrypt(session.guildId, consumed.encryptedToken);
        assert(digest(rawToken) === consumed.sessionHash, 'browser_login_required', 401);
        const a = await services.authority(session.guildId, session.userId);
        requireManager(a);
        rememberSession(consumed.sessionHash, session.expiresAt);
        const expiresIn = Math.max(1, Math.floor((session.expiresAt - Date.now()) / 1000));
        return {
            body: {
                sessionToken: rawToken,
                guildId: session.guildId,
                authority: a,
                expiresIn,
            },
            headers: {
                'Set-Cookie': `${bootCookie}=${cookieFlags}; Max-Age=0`,
            },
        };
    }

    return null;
}

export async function authenticateSession(ctx: PublicRequestContext): Promise<{ hash: string; session: Session }> {
    const { req, ip, runtime } = ctx;
    const { services, knownSessions, rateLimiter, rememberSession, rate } = runtime;
    const raw = req.headers.authorization;
    assert(typeof raw === 'string' && raw.startsWith('Bearer ') && raw.length < 200, 'authentication_required', 401);
    const bearer = raw.slice(7);
    const hash = digest(bearer);
    const knownExp = knownSessions.get(hash);
    const isKnown = knownExp !== undefined && knownExp > Date.now();
    if (!isKnown) {
        if (knownExp !== undefined)
            knownSessions.delete(hash);
        rateLimiter.assertAllowed('bearer-fail:' + ip, BEARER_FAIL_LIMIT);
        // Answered like an unknown session. It cost no lookup, so it does not use up the budget that everyone behind
        // the same address shares.
        assert(SESSION_TOKEN_RE.test(bearer), 'session_expired', 401);
    }
    const session = await services.store.session(hash);
    if (!session) {
        knownSessions.delete(hash);
        rateLimiter.record('bearer-fail:' + ip);
        throw new AppError('session_expired', 401);
    }
    rememberSession(hash, session.expiresAt);
    rate('session:' + hash, 180);
    return { hash, session };
}

export async function handleLogout(ctx: PublicRequestContext, hash: string): Promise<Reply | null> {
    if (ctx.url.pathname === '/api/auth/logout' && ctx.method === 'POST') {
        await ctx.runtime.services.store.deleteSession(hash);
        ctx.runtime.knownSessions.delete(hash);
        return { body: { ok: true } };
    }
    return null;
}
