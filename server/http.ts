import { canManageServer } from '../shared/domain.js';
import { Onboarding } from './onboarding.js';
import { ONBOARDING_PRESETS, ONBOARDING_NOTICE } from '../shared/onboarding.js';
import { Packs, exportPack } from './packs.js';
import { starterPack, STARTER_PACKS } from './pack-starters.js';
import { PACK_LIMITS, type ImportOptions } from '../shared/packs.js';
import { TEXT_STARTERS } from '../shared/text-starters.js';
import { TEXT_LIMITS } from '../shared/text.js';
import { installTextStarters } from './text-starters.js';
import { Deferred } from './throttle.js';
import { Historical } from './historical.js';
import { seedStarterReferences } from './starter-references.js';
import { CONTENT_LIMITS, CONTENT_PRESETS, parseContent } from '../shared/content.js';
import { analyticsQuery, parseRate } from '../shared/analytics.js';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { ADMIN_ONLY, CAPABILITIES, assert, AppError, baseRecord, bool, ids, number, object, onlyKeys, parseRule, parseSettings, requireCapability, snowflake, text, uuid, type Authority, type Calibration, type CipherEnvelope, type Group, type ModerationEvent, type RecordBase, type ReferenceImage, type RoleGrant, type Rule, type RuleInput } from '../shared/domain.js';
import { Services } from './services.js';
import { digest, token, safeError, csvCell } from './security.js';
import { normalize, downloadAttachment, supportedAttachment, NORMALIZATION_HASH_VERSION } from './images.js';
import type { Config } from './config.js';
import { fingerprint } from './policy.js';
import { assetVersion, type Release } from './release.js';
import { safeServerError } from './error-log.js';
interface Reply {
    status?: number;
    body?: unknown;
    bytes?: Buffer;
    type?: string;
    headers?: Record<string, string | string[]>;
}
interface VerifiedOnboarding {
    context(guild: string, actor: string, verifiedAuthority?: Authority): ReturnType<Onboarding['context']>;
    inventory(guild: string, actor: string, offset?: number, verifiedAuthority?: Authority): ReturnType<Onboarding['inventory']>;
    plan(guild: string, actor: string, binding: string, raw: unknown, verifiedAuthority?: Authority): ReturnType<Onboarding['plan']>;
    transition(guild: string, actor: string, binding: string, raw: unknown, action: 'inspect' | 'accept' | 'apply', verifiedAuthority?: Authority): ReturnType<Onboarding['transition']>;
}
interface VerifiedPacks {
    history(guild: string, actor: string, verifiedAuthority?: Authority): ReturnType<Packs['history']>;
    preview(guild: string, actor: string, input: unknown, options?: ImportOptions, verifiedAuthority?: Authority): ReturnType<Packs['preview']>;
    apply(guild: string, actor: string, input: unknown, options: ImportOptions, token: string, verifiedAuthority?: Authority): ReturnType<Packs['apply']>;
}
interface VerifiedHistorical {
    list(guild: string): ReturnType<Historical['list']>;
    prepare(guild: string, actor: string, input: any, verifiedAuthority?: Authority): ReturnType<Historical['prepare']>;
    start(guild: string, actor: string, input: unknown, verifiedAuthority?: Authority): ReturnType<Historical['start']>;
    control(guild: string, actor: string, id: string, action: string, verifiedAuthority?: Authority): ReturnType<Historical['control']>;
}
const AUTH_BODY = 16 * 1024;
const DEFAULT_BODY = 64 * 1024;
const ONBOARDING_BODY = 128 * 1024;
const IMAGE_BODY = 12 * 1024 * 1024;
const PACK_BODY = PACK_LIMITS.bytes + 262144;
const MAX_JSON_DEPTH = 64;
const MAX_TEST_IMAGES = 20;
const TEST_DEADLINE_MS = 110_000;
const MAX_RATE_KEYS = 10_000;
const MAX_KNOWN_SESSIONS = 10_000;
const BEARER_FAIL_LIMIT = 60;
const READY_CACHE_MS = 1000;
const evolved = <T extends RecordBase>(old: T, changes: Partial<T>): T => ({ ...old, ...changes, revision: old.revision + 1, updatedAt: new Date().toISOString() });
function requireManager(a: Authority) { assert(canManageServer(a), 'server_management_required', 403); }
function nullableUUID(v: unknown): string | null { assert(v === null || uuid(v), 'invalid_uuid'); return v === null ? null : v.toLowerCase(); }
function decodeImage(v: unknown): Buffer { assert(typeof v === 'string' && v.length <= 11184812 && /^[A-Za-z0-9+/]+={0,2}$/.test(v) && v.length % 4 === 0, 'invalid_image_base64'); return Buffer.from(v, 'base64'); }
function assertJsonDepth(root: unknown, maxDepth = MAX_JSON_DEPTH) {
    const stack: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }];
    while (stack.length > 0) {
        const current = stack.pop()!;
        const v = current.value;
        if (v !== null && typeof v === 'object') {
            const nextDepth = current.depth + 1;
            assert(nextDepth <= maxDepth, 'json_depth_limit');
            if (Array.isArray(v)) {
                for (let i = 0; i < v.length; i++) {
                    const item = v[i];
                    if (item !== null && typeof item === 'object')
                        stack.push({ value: item, depth: nextDepth });
                }
            }
            else {
                for (const key in v) {
                    if (Object.hasOwn(v, key)) {
                        const item = (v as Record<string, unknown>)[key];
                        if (item !== null && typeof item === 'object')
                            stack.push({ value: item, depth: nextDepth });
                    }
                }
            }
        }
    }
}
export function extractClientIp(req: Pick<IncomingMessage, 'headers' | 'socket'>, trustProxyHops = 0): string {
    const remote = req.socket?.remoteAddress ?? 'unknown';
    if (trustProxyHops <= 0)
        return remote;
    const rawXff = req.headers['x-forwarded-for'];
    if (!rawXff)
        return remote;
    const header = Array.isArray(rawXff) ? rawXff.join(',') : rawXff;
    const hops = header.split(',').map(s => s.trim()).filter(Boolean);
    if (hops.length < trustProxyHops)
        return remote;
    const candidate = hops[hops.length - trustProxyHops]!;
    return isIP(candidate) ? candidate : remote;
}
export function createRateLimiter(maxKeys = MAX_RATE_KEYS, windowMs = 60000) {
    const limits = new Map<string, { at: number; count: number }>();
    const bump = (key: string) => {
        const now = Date.now();
        let r = limits.get(key);
        if (!r || r.at <= now - windowMs) {
            if (r)
                limits.delete(key);
            let pruned = 0;
            while (pruned < 2 && limits.size > 0) {
                const first = limits.entries().next().value as [string, { at: number; count: number }] | undefined;
                if (!first || first[1].at > now - windowMs)
                    break;
                limits.delete(first[0]);
                pruned++;
            }
            while (limits.size >= maxKeys) {
                const oldest = limits.keys().next().value;
                if (oldest === undefined)
                    break;
                limits.delete(oldest);
            }
            r = { at: now, count: 0 };
            limits.set(key, r);
        }
        r.count++;
        return r.count;
    };
    return {
        get size() { return limits.size; },
        assertAllowed(key: string, max: number) {
            const now = Date.now();
            const r = limits.get(key);
            if (r && r.at > now - windowMs)
                assert(r.count < max, 'request_rate_limit', 429);
        },
        record(key: string) {
            return bump(key);
        },
        check(key: string, max: number) {
            assert(bump(key) <= max, 'request_rate_limit', 429);
        },
    };
}
async function jsonBody(req: IncomingMessage, max = DEFAULT_BODY): Promise<Record<string, unknown>> {
    assert((req.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase() === 'application/json', 'json_content_type_required', 415);
    const declared = Number(req.headers['content-length'] ?? 0);
    assert(Number.isFinite(declared) && declared >= 0 && declared <= max, 'request_too_large', 413);
    const parts: Buffer[] = [];
    let size = 0;
    for await (const part of req) {
        size += part.length;
        assert(size <= max, 'request_too_large', 413);
        parts.push(part);
    }
    try {
        const source = Buffer.concat(parts).toString('utf8');
        const parsed: unknown = JSON.parse(source);
        assertJsonDepth(parsed, MAX_JSON_DEPTH);
        return object(parsed);
    }
    catch (e) {
        if (e instanceof AppError)
            throw e;
        if (e instanceof RangeError)
            throw new AppError('json_depth_limit');
        throw new AppError('invalid_json');
    }
}
function rulePermissions(a: Authority, next: RuleInput, old?: Rule) {
    if (!old && next.action !== 'none' || old && (old.action !== next.action || old.deleteMessage !== next.deleteMessage || old.automatic !== next.automatic))
        requireCapability(a, 'actions.change');
    if (next.action === 'timeout' && (!old || old.timeoutSeconds !== next.timeoutSeconds || old.action !== next.action))
        requireCapability(a, 'timeouts.configure');
    if (next.action === 'kick' && next.enabled)
        requireCapability(a, 'kick.enable');
    if (next.action === 'ban' && next.enabled)
        requireCapability(a, 'ban.enable');
}
export interface Deployment { release: Release | null; storage: string | null }
const httpDrainers = new WeakMap<Server, () => Promise<void>>();
export async function drainHttp(server: Server): Promise<void> {
    await httpDrainers.get(server)?.();
}
export function createHttp(services: Services, config: Config, root = process.cwd(), readiness?: () => Promise<boolean>, controllerState?: () => string, deployment?: Deployment) {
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
                .then(ready => {
                    readyCache = { ready, until: Date.now() + READY_CACHE_MS };
                    return ready;
                })
                .finally(() => { readyInFlight = null; });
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
        if (seeding.has(guild)) return;
        const started = Date.now();
        seeding.set(guild, seedStarterReferences(services, guild, root)
            .then(() => log({ event: 'starter_references_seed', guild, outcome: 'done', ms: Date.now() - started }),
                e => log({ event: 'starter_references_seed', guild, outcome: safeError(e), ...safeServerError(e), ms: Date.now() - started }))
            .finally(() => seeding.delete(guild)));
    };
    const isBotOnline = async (): Promise<boolean> => {
        if (discord.online) return true;
        const gateway = await store.durable.get('gateway:' + discord.botId);
        return gateway?.data?.online === true && gateway.due > Date.now();
    };
    async function dispatch(req: IncomingMessage, res: ServerResponse, url: URL, origin: string): Promise<Reply> {
        const method = req.method ?? 'GET';
        const p = url.pathname.split('/').filter(Boolean);
        const ip = extractClientIp(req, trustProxyHops);
        if (url.pathname === '/api/config' && method === 'GET')
            return { body: { clientId: config.clientId, dashboardUrl: config.publicOrigin + '/setup', version: '0.1.0', experimental: true } };
        if (url.pathname === '/api/health' && method === 'GET')
            return { body: { status: controllerState?.() ?? 'running', ...(deployment ? { release: deployment.release?.commit ?? null, storage: deployment.storage } : {}) } };
        if (url.pathname === '/api/ready' && method === 'GET') {
            const ready = await checkReady();
            return { status: ready ? 200 : 503, body: { status: ready ? 'ready' : 'not_ready', ...(controllerState ? { controller: controllerState() } : {}) } };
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
            assert(typeof b.nonce === 'string' && await store.consumeNonce(digest(b.nonce), origin), 'invalid_or_expired_nonce', 401);
            const guildId = b.guildId as string;
            const stages: Record<string, number> = {};
            const stage = async <T>(name: string, run: () => Promise<T>) => { const s = Date.now(); try { return await run(); } finally { stages[name] = Date.now() - s; } };
            try {
                const auth = await stage('discord_oauth', async () => renewing ? { userId: await discord.oauthIdentity(text(b.accessToken, 2048)), accessToken: undefined } : await discord.exchange(text(b.code, 2048)));
                const a = await stage('authority', () => services.authority(guildId, auth.userId));
                assert(a.capabilities.length > 0, 'no_delegated_access', 403);
                await stage('settings', () => store.getSettings(guildId));
                const sessionToken = token();
                const sessionHash = digest(sessionToken);
                const expiresAt = Date.now() + 15 * 60000;
                await stage('session', async () => {
                    await store.createSession(sessionHash, { userId: auth.userId, guildId: guildId, expiresAt });
                    await services.audit(guildId, auth.userId, 'session.created', 'session');
                });
                rememberSession(sessionHash, expiresAt);
                seedInBackground(guildId);
                return { body: { sessionToken, accessToken: auth.accessToken, authority: a, expiresIn: 900 } };
            }
            finally { log({ event: 'auth_stages', path: url.pathname, guild: guildId, stages }); }
        }
        // Independent browser OAuth: state is one-use, origin/guild/browser-bound with PKCE S256; no Activity SDK.
        const cookie = (name: string) => {
            const prefix = name + '=';
            for (const part of (req.headers.cookie ?? '').split(/;\s*/)) {
                const trimmed = part.trim();
                if (trimmed.startsWith(prefix))
                    return trimmed.slice(prefix.length);
            }
            return '';
        };
        const oauthCookie = config.production ? '__Host-tc_oauth' : 'tc_oauth';
        const bootCookie = config.production ? '__Host-tc_boot' : 'tc_boot';
        const cookieFlags = config.production ? '; HttpOnly; SameSite=Lax; Path=/; Secure' : '; HttpOnly; SameSite=Lax; Path=/api/auth/browser';
        if (url.pathname === '/api/auth/browser/start' && method === 'POST') {
            assert(origin === config.publicOrigin, 'browser_origin_required', 403);
            rate('auth:' + ip, 20);
            const b = await jsonBody(req, AUTH_BODY);
            onlyKeys(b, ['guildId']);
            assert(snowflake(b.guildId), 'invalid_guild');
            const state = token(), verifier = token();
            const codeChallenge = createHash('sha256').update(verifier).digest('base64url');
            await store.createNonce(digest(state), `${config.publicOrigin}:${b.guildId}:${digest(verifier)}`);
            const authorize = new URL('https://discord.com/oauth2/authorize');
            authorize.search = new URLSearchParams({ client_id: config.clientId, response_type: 'code', scope: 'identify', redirect_uri: config.publicOrigin + '/api/auth/browser/callback', state, code_challenge: codeChallenge, code_challenge_method: 'S256' }).toString();
            return { body: { authorizeUrl: authorize.toString() }, headers: { 'Set-Cookie': `${oauthCookie}=${b.guildId}.${state}.${verifier}${cookieFlags}; Max-Age=300` } };
        }
        if (url.pathname === '/api/auth/browser/callback' && method === 'GET') {
            rate('auth:' + ip, 20);
            const parts = cookie(oauthCookie).split('.');
            const [guild, state, verifier] = parts;
            assert(parts.length === 3 && snowflake(guild) && state && verifier && url.searchParams.get('state') === state && await store.consumeNonce(digest(state), `${config.publicOrigin}:${guild}:${digest(verifier)}`), 'invalid_or_expired_state', 401);
            const auth = await discord.exchange(text(url.searchParams.get('code'), 2048), config.publicOrigin + '/api/auth/browser/callback', verifier);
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
                { id: bootId, guild, kind: 'browser_boot', due: bootExpiresAt, data: { used: false, guildId: guild, sessionHash, token: services.vault.encrypt(guild, sessionToken), createdAt: new Date().toISOString() } },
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
            const bootCode = cookie(bootCookie);
            assert(bootCode && bootCode.length <= 200, 'browser_login_required', 401);
            const bootId = 'boot:' + digest(bootCode);
            const existing = await store.durable.get(bootId);
            assert(existing?.kind === 'browser_boot' && existing.data?.used === false && existing.due > Date.now(), 'browser_login_required', 401);
            const consumed = await store.durable.change(
                bootId,
                { id: bootId, guild: null, kind: 'browser_boot', due: 0, data: null },
                (row) => {
                    assert(row.kind === 'browser_boot' && row.data?.used === false && row.due > Date.now(), 'browser_login_required', 401);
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
            return { body: { sessionToken: rawToken, guildId: session.guildId, authority: a, expiresIn }, headers: { 'Set-Cookie': `${bootCookie}=${cookieFlags}; Max-Age=0` } };
        }
        const raw = req.headers.authorization;
        assert(typeof raw === 'string' && raw.startsWith('Bearer ') && raw.length < 200, 'authentication_required', 401);
        const hash = digest(raw.slice(7));
        const knownExp = knownSessions.get(hash);
        const isKnown = knownExp !== undefined && knownExp > Date.now();
        if (!isKnown) {
            if (knownExp !== undefined)
                knownSessions.delete(hash);
            rateLimiter.assertAllowed('bearer-fail:' + ip, BEARER_FAIL_LIMIT);
        }
        const session = await store.session(hash);
        if (!session) {
            knownSessions.delete(hash);
            rateLimiter.record('bearer-fail:' + ip);
            throw new AppError('session_expired', 401);
        }
        rememberSession(hash, session.expiresAt);
        rate('session:' + hash, 180);
        if (url.pathname === '/api/auth/logout' && method === 'POST') {
            await store.deleteSession(hash);
            knownSessions.delete(hash);
            return { body: { ok: true } };
        }
        assert(p[0] === 'api' && p[1] === 'g' && snowflake(p[2]), 'route_not_found', 404);
        const guild = p[2];
        assert(guild === session.guildId, 'cross_guild_access_denied', 403);
        // Every guild request verifies LIVE membership/roles. Client claims are never authority.
        const a = await services.authority(guild, session.userId);
        const route = p.slice(3).join('/');
        if (route.startsWith('onboarding/')) {
            requireManager(a);
            if (route === 'onboarding/context' && method === 'GET') return { body: await onboarding.context(guild, a.userId, a) };
            if (route === 'onboarding/inventory' && method === 'GET') return { body: await onboarding.inventory(guild, a.userId, Number(url.searchParams.get('offset') ?? 0), a) };
            if (route === 'onboarding/starters' && method === 'GET') return { body: { presets: ONBOARDING_PRESETS, textStarters: TEXT_STARTERS, notice: ONBOARDING_NOTICE } };
            if (route === 'onboarding/plans' && method === 'POST') return { body: await onboarding.plan(guild, a.userId, hash, await jsonBody(req, ONBOARDING_BODY), a) };
            if (['onboarding/plan', 'onboarding/accept', 'onboarding/apply'].includes(route) && method === 'POST') return { body: await onboarding.transition(guild, a.userId, hash, await jsonBody(req, AUTH_BODY), route === 'onboarding/plan' ? 'inspect' : route === 'onboarding/accept' ? 'accept' : 'apply', a) };
        }
        if (p[3] === 'packs') {
            requireManager(a);
            const packs: VerifiedPacks = new Packs(services);
            if (route === 'packs/history' && method === 'GET') return { body: await packs.history(guild, a.userId, a) };
            if (route === 'packs/starters' && method === 'GET') return { body: STARTER_PACKS };
            if (p[4] === 'starter' && p.length === 6 && method === 'GET') return { body: await starterPack(root, p[5]!) };
            if (route === 'packs/definitions' && method === 'GET') return { body: await store.all('definitions', guild) };
            if (p[4] === 'definitions' && p.length === 6 && uuid(p[5]) && method === 'PUT') {
                const defId = p[5].toLowerCase();
                const b = await jsonBody(req, DEFAULT_BODY);
                onlyKeys(b, ['revision', 'name', 'content']);
                const revision = number(b.revision, 1, 1e9, true);
                await store.withGuild(guild, async tx => {
                    const old = await tx.get('definitions', guild, defId);
                    assert(old, 'definition_not_found', 404);
                    assert(old.revision === revision, 'revision_conflict', 409);
                    await tx.put('definitions', { ...old, name: text(b.name), content: parseContent(b.content), revision: old.revision + 1, updatedAt: new Date().toISOString() }, old.revision);
                    await services.audit(guild, a.userId, 'definition.updated', old.id, {}, tx);
                });
                return { body: { ok: true } };
            }
            if (route === 'packs/export' && method === 'POST') {
                const b = await jsonBody(req, DEFAULT_BODY);
                onlyKeys(b, ['complete', 'components', 'name', 'version']);
                return { body: await exportPack(services, guild, b, a.userId) };
            }
            if (route === 'packs/preview' && method === 'POST') {
                const b = await jsonBody(req, PACK_BODY);
                onlyKeys(b, ['pack', 'options', 'token']);
                return { body: await packs.preview(guild, a.userId, b.pack, (b.options ?? {}) as ImportOptions, a) };
            }
            if (route === 'packs/apply' && method === 'POST') {
                const b = await jsonBody(req, PACK_BODY);
                onlyKeys(b, ['pack', 'options', 'token']);
                return { body: await packs.apply(guild, a.userId, b.pack, (b.options ?? {}) as ImportOptions, text(b.token, 200), a) };
            }
            throw new AppError('route_not_found', 404);
        }
        if (route === 'me' && method === 'GET')
            return { body: a };
        if (route === 'meta' && method === 'GET') {
            assert(a.capabilities.length > 0, 'forbidden', 403);
            return { body: await discord.metadata(guild) };
        }
        if (route === 'analytics/pricing' && method === 'GET') {
            requireCapability(a, 'dashboard.view'); return { body: await store.analytics.rates(guild) };
        }
        if (route === 'analytics/pricing' && method === 'PUT') {
            requireManager(a); const rate = parseRate(await jsonBody(req, AUTH_BODY));
            await store.withGuild(guild, async tx => {
                await tx.analytics.putRate(guild, rate);
                await services.audit(guild, a.userId, 'pricing.updated', rate.model, { ...rate, revision: rate.revision + 1 }, tx);
            });
            return { body: await store.analytics.rates(guild) };
        }
        if (['analytics/summary','analytics/daily','analytics/breakdown','analytics/attempts','analytics/export'].includes(route) && method === 'GET') {
            requireCapability(a, 'dashboard.view');
            const query = analyticsQuery(url.searchParams);
            if (route === 'analytics/attempts' || route === 'analytics/export') {
                const page = await store.analytics.attempts(guild, query);
                if (route === 'analytics/attempts') return { body: page };
                const fields = ['id','correlationId','model','purpose','mode','verification','retry','startedAt','completedAt','outcome','error','inputTokens','currency','estimatedCostMicros','pricingRevision','analysisKind','ruleIds'];
                const lines = page.items.map(v => [v.id,v.correlationId,v.model,v.purpose,v.mode,v.verification,v.retry,v.startedAt,v.completedAt,v.outcome,v.error,v.inputTokens ?? 'Usage unknown',v.rate?.currency ?? 'Rate not configured',v.costMicros ?? 'Partial estimate: unavailable',v.rate?.revision ?? '',v.analysisKind ?? 'reference',v.ruleIds?.join(';') ?? '']);
                return { bytes: Buffer.from([fields,...lines].map(row=>row.map(csvCell).join(',')).join('\r\n')), type:'text/csv; charset=utf-8', headers:{'Content-Disposition':'attachment; filename="estimated-jev-usage-page.csv"', ...(page.next ? {'X-Next-Before':page.next.before,'X-Next-Before-Id':page.next.beforeId} : {})} };
            }
            if (route === 'analytics/summary') query.group = 'summary';
            if (route === 'analytics/daily') query.group = 'day';
            return { body: await store.analytics.report(guild, query) };
        }
        if (route === 'dashboard' && method === 'GET') {
            requireCapability(a, 'dashboard.view');
            const [settings, summary, usage, credential, botOnline] = await Promise.all([
                store.getSettings(guild),
                store.dashboardSummary(guild),
                store.usage(guild),
                services.credentialStatus(guild),
                isBotOnline(),
            ]);
            return { body: { settings, botOnline, credential, usage, counts: summary.counts, recent: summary.recent } };
        }
        if (route === 'match-thresholds' && method === 'GET') {
            assert(['rules.create', 'rules.edit', 'rules.view'].some(c => a.capabilities.includes(c as typeof a.capabilities[number])), 'forbidden', 403);
            return { body: (await store.getSettings(guild)).value.thresholds };
        }
        if (p[3] === 'scans') {
            requireManager(a);
            const history: VerifiedHistorical = new Historical(services);
            if (method === 'GET' && p.length === 4) return { body: await history.list(guild) };
            if (method === 'POST' && p.length === 5 && p[4] === 'preview') return { body: await history.prepare(guild, a.userId, await jsonBody(req, DEFAULT_BODY), a) };
            if (method === 'POST' && p.length === 4) return { body: await history.start(guild, a.userId, await jsonBody(req, DEFAULT_BODY), a) };
            if (method === 'POST' && p.length === 6 && uuid(p[4]) && p[5]) return { body: await history.control(guild, a.userId, p[4].toLowerCase(), p[5], a) };
            throw new AppError('route_not_found', 404);
        }
        if (route === 'settings' && method === 'GET') {
            assert(a.capabilities.includes('dashboard.view') || a.capabilities.includes('channels.configure') || canManageServer(a), 'forbidden', 403);
            return { body: await store.getSettings(guild) };
        }
        if (route === 'settings' && method === 'PUT') {
            requireManager(a);
            const b = await jsonBody(req);
            onlyKeys(b, ['value', 'revision', 'acknowledgement']);
            const revision = number(b.revision, 1, 1e9, true);
            const metadata = await discord.metadata(guild);
            const channelIds = new Set(metadata.channels.map(c => c.id));
            const roleIds = new Set(metadata.roles.map(r => r.id));
            await store.withGuild(guild, async (tx) => {
                const old = await tx.getSettings(guild);
                assert(old.revision === revision, 'revision_conflict', 409);
                const value = parseSettings(b.value, old.value);
                assert(value.textStartersInstalled===old.value.textStartersInstalled,'starter_marker_read_only');
                assert(JSON.stringify(value.onboardingStarters ?? []) === JSON.stringify(old.value.onboardingStarters ?? []),'starter_marker_read_only');
                if (value.enforcement && !old.value.enforcement) {
                    assert(!config.production || config.enforcementApproved === true, 'deployment_acceptance_required', 403);
                    assert(b.acknowledgement === 'ENABLE_AUTOMATIC_ENFORCEMENT', 'enforcement_acknowledgement_required');
                    assert(value.channels.length > 0, 'choose_monitored_channels');
                }
                assert([...value.channels, ...value.excludedChannels, ...(value.logChannel ? [value.logChannel] : [])].every(id => channelIds.has(id)), 'channel_not_in_guild');
                assert(value.exemptRoles.every(id => roleIds.has(id)), 'role_not_in_guild');
                await tx.putSettings(guild, value, revision);
                await services.audit(guild, a.userId, 'settings.updated', 'settings', { changed: Object.keys(value).filter(k => JSON.stringify(value[k as keyof typeof value]) !== JSON.stringify(old.value[k as keyof typeof value])) }, tx);
            });
            return { body: await store.getSettings(guild) };
        }
        if (route === 'channels' && method === 'PUT') {
            requireCapability(a, 'channels.configure');
            const b = await jsonBody(req);
            onlyKeys(b, ['channels', 'excludedChannels', 'revision']);
            const channels = ids(b.channels), excluded = ids(b.excludedChannels), revision = number(b.revision, 1, 1e9, true);
            const meta = await discord.metadata(guild);
            assert([...channels, ...excluded].every(id => meta.channels.some(c => c.id === id)), 'channel_not_in_guild');
            await store.withGuild(guild, async (tx) => { const s = await tx.getSettings(guild); assert(s.revision === revision, 'revision_conflict', 409); await tx.putSettings(guild, { ...s.value, channels, excludedChannels: excluded }, revision); await services.audit(guild, a.userId, 'channels.updated', 'settings', {}, tx); });
            return { body: await store.getSettings(guild) };
        }
        if (route === 'pause' && method === 'POST') {
            requireCapability(a, 'enforcement.pause');
            await store.withGuild(guild, async (tx) => { const s = await tx.getSettings(guild); await tx.putSettings(guild, { ...s.value, enforcement: false }, s.revision); await services.audit(guild, a.userId, 'enforcement.paused', 'settings', {}, tx); });
            return { body: { paused: true } };
        }
        if (route === 'credentials' && method === 'GET') {
            requireManager(a);
            return { body: await services.credentialStatus(guild) };
        }
        if (route === 'credentials' && method === 'PUT') {
            requireManager(a);
            const b = await jsonBody(req, AUTH_BODY);
            onlyKeys(b, ['apiKey']);
            return { body: await services.setCredential(guild, a.userId, text(b.apiKey, 4096)) };
        }
        if (route === 'credentials' && method === 'DELETE') {
            requireManager(a);
            const b = await jsonBody(req, AUTH_BODY);
            onlyKeys(b, ['revision']);
            const revision = number(b.revision, 1, 1e9, true);
            await store.withGuild(guild, async (tx) => { const c = await services.credential(guild, tx); assert(c, 'credential_not_found', 404); await tx.remove('credentials', guild, c.id, revision); await services.audit(guild, a.userId, 'credential.removed', c.id, {}, tx); });
            return { body: { configured: false } };
        }
        if (route === 'credentials/test' && method === 'POST') {
            requireManager(a);
            return { body: await services.testCredential(guild) };
        }
        if (route === 'groups' && method === 'GET') {
            requireCapability(a, 'images.view');
            return { body: await store.all<Group>('groups', guild) };
        }
        if (route === 'groups' && method === 'POST') {
            requireCapability(a, 'images.edit');
            const b = await jsonBody(req, AUTH_BODY);
            onlyKeys(b, ['name']);
            const r: Group = { ...baseRecord(guild, randomUUID()), name: text(b.name) };
            await store.withGuild(guild, async (tx) => { assert((await tx.all('groups', guild)).length < 100, 'group_limit'); await tx.put('groups', r, 0); await services.audit(guild, a.userId, 'group.created', r.id, {}, tx); });
            return { status: 201, body: r };
        }
        if (p[3] === 'groups' && uuid(p[4]) && p.length === 5) {
            requireCapability(a, 'images.edit');
            const id = p[4].toLowerCase();
            if (method === 'PUT' || method === 'DELETE') {
                const b = await jsonBody(req, AUTH_BODY);
                onlyKeys(b, method === 'PUT' ? ['name', 'revision'] : ['revision']);
                const revision = number(b.revision, 1, 1e9, true);
                return store.withGuild(guild, async (tx) => {
                    const old = await tx.get<Group>('groups', guild, id);
                    assert(old, 'group_not_found', 404);
                    assert(old.revision === revision, 'revision_conflict', 409);
                    if (method === 'DELETE') {
                        assert(!(await tx.all<ReferenceImage>('images', guild)).some(i => i.groupId === id) && !(await tx.all<Rule>('rules', guild)).some(r => r.groupId === id), 'group_in_use', 409);
                        await tx.remove('groups', guild, id, revision);
                        await services.audit(guild, a.userId, 'group.removed', id, {}, tx);
                        return { body: { ok: true } };
                    }
                    const next = evolved(old, { name: text(b.name) });
                    await tx.put('groups', next, revision);
                    await services.audit(guild, a.userId, 'group.updated', id, {}, tx);
                    return { body: next };
                });
            }
        }
        if (route === 'images' && method === 'GET') {
            requireCapability(a, 'images.view');
            return { body: await store.all<ReferenceImage>('images', guild) };
        }
        if (p[3] === 'images' && uuid(p[4]) && p[5] === 'content' && p.length === 6 && method === 'GET') {
            requireCapability(a, 'images.view');
            const image = await store.get<ReferenceImage>('images', guild, p[4].toLowerCase());
            assert(image, 'image_not_found', 404);
            return { bytes: await services.objects.get(guild, image.objectKey), type: 'image/jpeg' };
        }
        if (route === 'images' && method === 'POST' || p[3] === 'images' && uuid(p[4]) && p.length === 5 && method === 'PUT') {
            const creating = method === 'POST';
            requireCapability(a, creating ? 'images.add' : 'images.edit');
            const b = await jsonBody(req, IMAGE_BODY);
            onlyKeys(b, creating ? ['name', 'groupId', 'enabled', 'base64'] : ['name', 'groupId', 'enabled', 'base64', 'revision']);
            const name = text(b.name), groupId = nullableUUID(b.groupId), enabled = bool(b.enabled);
            const expectedRevision = creating ? 0 : number(b.revision, 1, 1e9, true);
            const id = creating ? randomUUID() : p[4]!.toLowerCase();
            const rawImage = b.base64 !== undefined ? decodeImage(b.base64) : null;
            assert(!creating || rawImage, 'image_required');
            if (groupId)
                assert(await store.get('groups', guild, groupId), 'group_not_found', 404);
            const existingImages = await store.all<ReferenceImage>('images', guild);
            const preOld = creating ? null : existingImages.find(i => i.id === id) ?? null;
            assert(creating || preOld, 'image_not_found', 404);
            if (creating)
                assert(existingImages.length < 250, 'reference_image_limit');
            else
                assert(preOld!.revision === expectedRevision, 'revision_conflict', 409);
            const normalized = rawImage ? await normalize(rawImage) : null;
            let objectKey: string | null = null;
            let wroteNewObject = false;
            if (normalized) {
                const candidateKey = `${guild}/${normalized.sha256}.jpg`;
                const alreadyOnDisk = existingImages.some(i => i.objectKey === candidateKey)
                    || await services.objects.get(guild, candidateKey).then(() => true, () => false);
                objectKey = await services.objects.put(guild, normalized);
                wroteNewObject = !alreadyOnDisk;
            }
            try {
                return await store.withGuild(guild, async (tx) => {
                    if (groupId)
                        assert(await tx.get('groups', guild, groupId), 'group_not_found', 404);
                    const old = creating ? null : await tx.get<ReferenceImage>('images', guild, id);
                    assert(creating || old, 'image_not_found', 404);
                    if (creating)
                        assert((await tx.all('images', guild)).length < 250, 'reference_image_limit');
                    else
                        assert(old!.revision === expectedRevision, 'revision_conflict', 409);
                    const record: ReferenceImage = { ...(old ?? baseRecord(guild, id)), revision: (old?.revision ?? 0) + 1, updatedAt: new Date().toISOString(), name, groupId, enabled, createdBy: old?.createdBy ?? a.userId,
                        objectKey: objectKey ?? old!.objectKey, sha256: normalized?.sha256 ?? old!.sha256, hashVersion: normalized ? normalized.hashVersion : old?.hashVersion, bytes: normalized?.bytes.length ?? old!.bytes, width: normalized?.width ?? old!.width, height: normalized?.height ?? old!.height };
                    await tx.put('images', record, old?.revision ?? 0);
                    await services.audit(guild, a.userId, creating ? 'image.created' : 'image.updated', id, { sha256: record.sha256 }, tx);
                    return { status: creating ? 201 : 200, body: record };
                });
            } catch (e) {
                if (wroteNewObject && objectKey) {
                    const currentImages = await store.all<ReferenceImage>('images', guild).catch(() => null);
                    if (currentImages && !currentImages.some(i => i.objectKey === objectKey)) {
                        await services.objects.remove(guild, objectKey).catch(() => { });
                    }
                }
                throw e;
            }
        }
        if (p[3] === 'images' && uuid(p[4]) && p.length === 5 && method === 'DELETE') {
            requireCapability(a, 'images.delete');
            const b = await jsonBody(req, AUTH_BODY);
            onlyKeys(b, ['revision']);
            const id = p[4].toLowerCase(), revision = number(b.revision, 1, 1e9, true);
            await store.withGuild(guild, async (tx) => { assert(!(await tx.all<Rule>('rules', guild)).some(r => r.referenceId === id), 'image_used_by_rule', 409); await tx.remove('images', guild, id, revision); await services.audit(guild, a.userId, 'image.removed', id, {}, tx); });
            return { body: { ok: true } };
        }
        if (route === 'text-starters' && method === 'GET') { requireCapability(a, 'rules.view'); return { body: TEXT_STARTERS }; }
        if (route === 'text-starters/install' && method === 'POST') { requireManager(a); onlyKeys(await jsonBody(req, AUTH_BODY), []); return { body: await installTextStarters(services, guild, a.userId) }; }
        if (route === 'content-presets' && method === 'GET') { requireCapability(a, 'rules.view'); return { body: CONTENT_PRESETS }; }
        if (route === 'rules' && method === 'GET') {
            requireCapability(a, 'rules.view');
            const rules = await store.all<Rule>('rules', guild), images = await store.all<ReferenceImage>('images', guild), settings = (await store.getSettings(guild)).value;
            return { body: rules.map(r => ({ ...r, approvalCurrent: r.approval?.fingerprint === fingerprint(r, images, settings) })) };
        }
        if (route === 'rules' && method === 'POST' || p[3] === 'rules' && uuid(p[4]) && p.length === 5 && method === 'PUT') {
            const creating = method === 'POST';
            requireCapability(a, creating ? 'rules.create' : 'rules.edit');
            const b = await jsonBody(req, DEFAULT_BODY);
            onlyKeys(b, ['rule', ...(creating ? [] : ['revision'])]);
            const id = creating ? randomUUID() : p[4]!.toLowerCase();
            return store.withGuild(guild, async (tx) => {
                const old = creating ? null : await tx.get<Rule>('rules', guild, id);
                assert(creating || old, 'rule_not_found', 404);
                if (old?.type === 'text') requireManager(a);
                const next = parseRule(b.rule, old?.threshold);
                next.referenceId = next.referenceId?.toLowerCase() ?? null;
                next.groupId = next.groupId?.toLowerCase() ?? null;
                if (['content', 'text'].includes(next.type) && (creating || old?.type !== next.type)) next.automatic = false;
                if (next.type === 'text' || old?.type === 'text') requireManager(a);
                if (next.type === 'text' && next.enabled) assert((await tx.all<Rule>('rules', guild)).filter(r => r.id !== id && r.type === 'text' && r.enabled).length < TEXT_LIMITS.rules, 'text_active_rule_limit');
                if (old)
                    assert(old.revision === number(b.revision, 1, 1e9, true), 'revision_conflict', 409);
                if (creating)
                    assert((await tx.all('rules', guild)).length < 250, 'rule_limit');
                rulePermissions(a, next, old ?? undefined);
                if (next.type === 'content' && next.enabled) {
                    const active = (await tx.all<Rule>('rules', guild)).filter(r => r.id !== id && r.type === 'content' && r.enabled);
                    assert(active.length + 1 <= CONTENT_LIMITS.rules, 'content_active_rule_limit');
                    assert([...active, next].reduce((n, r) => n + 5 + parseContent(r.content).supporting.length, 0) <= CONTENT_LIMITS.questions, 'content_question_limit');
                }
                if (next.referenceId)
                    assert(await tx.get('images', guild, next.referenceId), 'image_not_found', 404);
                if (next.groupId)
                    assert(await tx.get('groups', guild, next.groupId), 'group_not_found', 404);
                const record: Rule = { ...(old ?? baseRecord(guild, id)), ...next, revision: (old?.revision ?? 0) + 1, updatedAt: new Date().toISOString(), approval: null };
                if (next.type !== 'content') delete record.content;
                if (next.type !== 'text') delete record.text;
                await tx.put('rules', record, old?.revision ?? 0);
                await services.audit(guild, a.userId, creating ? 'rule.created' : 'rule.updated', id, { approvalInvalidated: true }, tx);
                return { status: creating ? 201 : 200, body: record };
            });
        }
        if (p[3] === 'rules' && uuid(p[4])) {
            const id = p[4].toLowerCase();
            if (p.length === 5 && method === 'DELETE') {
                requireCapability(a, 'rules.delete');
                const b = await jsonBody(req, AUTH_BODY);
                onlyKeys(b, ['revision']);
                const revision = number(b.revision, 1, 1e9, true);
                await store.withGuild(guild, async (tx) => {
                    const old = await tx.get<Rule>('rules', guild, id);
                    assert(old, 'rule_not_found', 404);
                    if (old.type === 'text') requireManager(a);
                    await tx.remove('rules', guild, id, revision);
                    await services.audit(guild, a.userId, 'rule.removed', id, {}, tx);
                });
                return { body: { ok: true } };
            }
            if (p.length === 6 && p[5] === 'test' && method === 'POST') {
                requireCapability(a, 'matching.test');
                const b = await jsonBody(req, IMAGE_BODY);
                onlyKeys(b, ['base64', 'messageUrl', 'imageIds', 'expected', 'context', 'text']);
                assert([b.base64, b.messageUrl, b.imageIds, b.text].filter(v => v !== undefined).length === 1, 'choose_one_sample_source');
                assert(b.context === undefined || typeof b.context === 'string' && b.context.length <= 2000, 'content_context_over_limit');
                const expected = b.expected === undefined ? undefined : bool(b.expected);
                const testRule = await store.get<Rule>('rules', guild, id);
                assert(testRule, 'rule_not_found', 404);
                if (testRule.type === 'text') { assert(b.context === undefined, 'text_has_no_external_context'); assert(b.base64 === undefined && b.imageIds === undefined, 'text_rule_requires_text_sample'); }
                if (b.text !== undefined) assert(testRule.type === 'text', 'text_sample_requires_text_rule');
                if (b.text !== undefined) { assert(typeof b.text === 'string', 'invalid_text_sample'); return { body: await services.testTextRule(guild, a.userId, id, b.text, expected) }; }
                const disconnected = () => res.closed || res.destroyed || (!req.complete && req.destroyed) || Boolean(req.socket?.destroyed);
                if (b.messageUrl !== undefined) {
                    assert(typeof b.messageUrl === 'string', 'invalid_message_url');
                    const link = /^https:\/\/(?:discord\.com|canary\.discord\.com|ptb\.discord\.com)\/channels\/(\d{6,22})\/(\d{6,22})\/(\d{6,22})$/.exec(b.messageUrl);
                    assert(link, 'invalid_message_url');
                    assert(link[1] === guild, 'message_wrong_guild', 403);
                    await discord.assertCanReadMessage(guild, a.userId, link[2]!);
                    let message;
                    try { message = await discord.currentMessage(link[2]!, link[3]!); }
                    catch (e) { if (e instanceof AppError && e.code === 'discord_http_404') throw new AppError('message_not_found', 404); throw e; }
                    assert(message.guildId === guild && message.channelId === link[2] && message.messageId === link[3], 'message_wrong_guild', 403);
                    if (testRule.type === 'text') return { body: await services.testTextRule(guild, a.userId, id, message.content, expected) };
                    const attachments = message.attachments.filter(supportedAttachment).slice(0, MAX_TEST_IMAGES);
                    assert(attachments.length, 'message_has_no_supported_images');
                    const deadline = Date.now() + TEST_DEADLINE_MS;
                    const results = [];
                    for (const attachment of attachments) {
                        assert(!disconnected(), 'client_disconnected', 499);
                        assert(Date.now() < deadline, 'evaluation_deadline_exceeded', 503);
                        const image = await downloadAttachment(attachment, message.channelId);
                        assert(!disconnected(), 'client_disconnected', 499);
                        assert(Date.now() < deadline, 'evaluation_deadline_exceeded', 503);
                        results.push(await services.testRule(guild, a.userId, id, image, expected, b.context as string | undefined));
                    }
                    return { body: { results } };
                }
                if (b.imageIds !== undefined) {
                    requireCapability(a, 'images.view');
                    assert(Array.isArray(b.imageIds) && b.imageIds.length > 0 && b.imageIds.length <= MAX_TEST_IMAGES && b.imageIds.every(uuid), 'invalid_image_ids');
                    const images = await Promise.all([...new Set((b.imageIds as string[]).map(v => v.toLowerCase()))].map(async imageId => {
                        const image = await store.get<ReferenceImage>('images', guild, imageId);
                        assert(image, 'image_not_found', 404);
                        assert(image.hashVersion === NORMALIZATION_HASH_VERSION, 'library_image_requires_reupload');
                        return { bytes: await services.objects.get(guild, image.objectKey), sha256: image.sha256, hashVersion: image.hashVersion, width: image.width, height: image.height };
                    }));
                    const deadline = Date.now() + TEST_DEADLINE_MS;
                    const results = [];
                    for (const image of images) {
                        assert(!disconnected(), 'client_disconnected', 499);
                        assert(Date.now() < deadline, 'evaluation_deadline_exceeded', 503);
                        results.push(await services.testRule(guild, a.userId, id, image, expected, b.context as string | undefined));
                    }
                    return { body: { results } };
                }
                return { body: await services.testRule(guild, a.userId, id, await normalize(decodeImage(b.base64)), expected, b.context as string | undefined) };
            }
            if (p.length === 6 && p[5] === 'calibration' && method === 'GET') {
                requireCapability(a, 'matching.test');
                return { body: (await store.all<Calibration>('calibrations', guild)).filter(t => t.ruleId === id) };
            }
            if (p.length === 6 && p[5] === 'approve' && method === 'POST') {
                requireManager(a);
                const b = await jsonBody(req, AUTH_BODY);
                onlyKeys(b, ['note']);
                return { body: await services.approveRule(guild, a.userId, id, text(b.note, 1000)) };
            }
        }
        if (route === 'grants' && method === 'GET') {
            assert(canManageServer(a) || a.capabilities.includes('moderators.delegate'), 'forbidden', 403);
            return { body: await store.all<RoleGrant>('grants', guild) };
        }
        if (p[3] === 'grants' && snowflake(p[4]) && p.length === 5 && (method === 'PUT' || method === 'DELETE')) {
            const admin = canManageServer(a);
            if (!admin)
                requireCapability(a, 'moderators.delegate');
            const roleId = p[4];
            const b = await jsonBody(req, AUTH_BODY);
            onlyKeys(b, method === 'PUT' ? ['capabilities', 'revision'] : ['revision']);
            const caps = method === 'DELETE' ? [] : b.capabilities;
            assert(Array.isArray(caps) && caps.length <= CAPABILITIES.length && caps.every(c => CAPABILITIES.includes(c)), 'invalid_capabilities');
            assert(!caps.some(c => ADMIN_ONLY.includes(c)), 'administrator_only_capability');
            const revision = number(b.revision, 0, 1e9, true);
            if (method === 'PUT') {
                const meta = await discord.metadata(guild);
                assert(meta.roles.some(r => r.id === roleId), 'role_not_found', 404);
            }
            return store.withGuild(guild, async (tx) => {
                const grants = await tx.all<RoleGrant>('grants', guild);
                const old = grants.find(g => g.roleId === roleId);
                assert((old?.revision ?? 0) === revision, 'revision_conflict', 409);
                if (!admin) {
                    assert(!a.roles.includes(roleId) && roleId !== guild, 'cannot_edit_own_or_everyone_grant', 403);
                    assert(caps.every(c => a.capabilities.includes(c) && c !== 'moderators.delegate') && (old?.capabilities ?? []).every(c => a.capabilities.includes(c) && c !== 'moderators.delegate'), 'delegation_escalation_denied', 403);
                }
                if (method === 'DELETE') {
                    assert(old, 'grant_not_found', 404);
                    await tx.remove('grants', guild, old.id, revision);
                    await services.audit(guild, a.userId, 'grant.removed', roleId, {}, tx);
                    return { body: { ok: true } };
                }
                const record: RoleGrant = { ...(old ?? baseRecord(guild, randomUUID())), roleId, capabilities: [...new Set(caps)], revision: revision + 1, updatedAt: new Date().toISOString() };
                await tx.put('grants', record, revision);
                await services.audit(guild, a.userId, 'grant.updated', roleId, { capabilities: record.capabilities }, tx);
                return { body: record };
            });
        }
        if (['events', 'evaluations', 'audit', 'actions'].includes(route) && method === 'GET') {
            requireCapability(a, 'logs.view');
            const rawQ = (url.searchParams.get('q') ?? '').slice(0, 160);
            const q = rawQ.length > 0 ? rawQ : undefined;
            const before = url.searchParams.get('before') || undefined;
            const beforeId = url.searchParams.get('beforeId') || undefined;
            const rawLimit = url.searchParams.get('limit');
            const limit = rawLimit !== null && rawLimit !== '' ? number(Number(rawLimit), 1, 100, true) : 100;
            const query = { ...(before ? { before } : {}), ...(beforeId ? { beforeId } : {}), ...(q ? { q } : {}), limit };
            const page = route === 'actions'
                ? await store.pageActions(guild, query)
                : await store.pageRecords<RecordBase>(route as 'events' | 'evaluations' | 'audit', guild, query);
            return { body: { items: page.items, nextBefore: page.nextBefore, nextBeforeId: page.nextBeforeId, totalRetained: page.totalRetained } };
        }
        if (route === 'events/export' && method === 'GET') {
            requireCapability(a, 'logs.view');
            requireCapability(a, 'logs.export');
            const rows: ModerationEvent[] = [];
            let before: string | undefined;
            let beforeId: string | undefined;
            for (let pageIndex = 0; pageIndex < 1000; pageIndex++) {
                const page = await store.pageRecords<ModerationEvent>('events', guild, { ...(before ? { before } : {}), ...(beforeId ? { beforeId } : {}), limit: 100 });
                rows.push(...page.items);
                if (!page.nextBefore || (page.nextBefore === before && page.nextBeforeId === beforeId)) break;
                before = page.nextBefore;
                beforeId = page.nextBeforeId ?? undefined;
            }
            const fields = ['createdAt', 'channelId', 'userId', 'messageId', 'ruleId', 'intended', 'actual', 'reason', 'reviewStatus'] as const;
            const csv = [fields.map(csvCell).join(','), ...rows.map(r => fields.map(f => csvCell(r[f])).join(','))].join('\r\n');
            await services.audit(guild, a.userId, 'logs.exported', 'events', { rows: rows.length });
            return { bytes: Buffer.from(csv), type: 'text/csv; charset=utf-8', headers: { 'Content-Disposition': 'attachment; filename="typecheck-events.csv"' } };
        }
        if (p[3] === 'events' && p.length === 6 && uuid(p[4]) && p[5] === 'review' && method === 'POST') {
            requireCapability(a, 'logs.view');
            requireCapability(a, 'rules.edit');
            const eventId = p[4].toLowerCase();
            const b = await jsonBody(req, AUTH_BODY);
            onlyKeys(b, ['status', 'revision']);
            assert(['confirmed', 'false_positive', 'dismissed'].includes(String(b.status)), 'invalid_review_status');
            return store.withGuild(guild, async (tx) => {
                const old = await tx.get<ModerationEvent>('events', guild, eventId);
                assert(old, 'event_not_found', 404);
                assert(old.revision === number(b.revision, 1, 1e9, true), 'revision_conflict', 409);
                const next = evolved(old, { reviewStatus: b.status as ModerationEvent['reviewStatus'] });
                await tx.put('events', next, old.revision);
                if (b.status === 'false_positive' && old.ruleId) {
                    const rule = await tx.get<Rule>('rules', guild, old.ruleId);
                    if (rule)
                        await tx.put('rules', evolved(rule, { enabled: false, approval: null }), rule.revision);
                }
                await services.audit(guild, a.userId, 'review.resolved', old.id, { status: b.status }, tx);
                return { body: next };
            });
        }
        throw new AppError('route_not_found', 404);
    }
    const cspBase = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'";
    const activityCsp = `${cspBase}; frame-ancestors https://discord.com https://*.discord.com https://${config.clientId}.discordsays.com`;
    const strictCsp = `${cspBase}; frame-ancestors 'none'`;
    // The hosting edge applies long browser caching to .js/.css whatever the app sends,
    // so the page references release-scoped paths and old modules cannot mix with new ones.
    const version = assetVersion(deployment?.release ?? null);
    async function staticFile(requested: string): Promise<Reply> {
        // Only this build's scope: content cached under another release's path would be wrong for a month.
        const pathname = requested.startsWith(`/r/${version}/`) ? requested.slice(version.length + 3) : requested;
        if (pathname === '/' || pathname === '/setup') {
            const html = await readFile(resolve(root, 'activity/index.html'), 'utf8');
            return {
                bytes: Buffer.from(html.replace(/(href|src)="\/(style\.css|activity\/src\/main\.js)"/g, `$1="/r/${version}/$2"`)),
                type: 'text/html; charset=utf-8',
                headers: { 'Content-Security-Policy': pathname === '/' ? activityCsp : strictCsp },
            };
        }
        const legal: Record<string, string> = { '/terms': 'activity/legal/terms.html', '/privacy': 'activity/legal/privacy.html' };
        if (legal[pathname]) {
            const html = await readFile(resolve(root, legal[pathname]), 'utf8');
            return {
                bytes: Buffer.from(html.replace('href="/legal.css"', `href="/r/${version}/legal.css"`)),
                type: 'text/html; charset=utf-8',
                headers: { 'Content-Security-Policy': strictCsp },
            };
        }
        const fixed: Record<string, string> = { '/style.css': 'activity/style.css', '/legal.css': 'activity/legal/legal.css', '/vendor/discord-sdk.js': 'dist/activity/vendor/discord-sdk.js', '/vendor/THIRD_PARTY_NOTICES.txt': 'dist/activity/vendor/THIRD_PARTY_NOTICES.txt', '/shared/channels.js': 'dist/shared/channels.js', '/shared/onboarding.js': 'dist/shared/onboarding.js', '/shared/analytics.js': 'dist/shared/analytics.js', '/shared/content.js': 'dist/shared/content.js', '/shared/text.js': 'dist/shared/text.js', '/shared/text-starters.js': 'dist/shared/text-starters.js', '/shared/domain.js': 'dist/shared/domain.js' };
        const fonts: Record<string, string> = { '/fonts/schibsted-grotesk-400.woff2': 'activity/fonts/schibsted-grotesk-400.woff2', '/fonts/schibsted-grotesk-500.woff2': 'activity/fonts/schibsted-grotesk-500.woff2', '/fonts/vt323-400.woff2': 'activity/fonts/vt323-400.woff2', '/fonts/jetbrains-mono-400.woff2': 'activity/fonts/jetbrains-mono-400.woff2' };
        if (fonts[pathname]) {
            let bytes: Buffer;
            try {
                bytes = await readFile(resolve(root, fonts[pathname]));
            }
            catch {
                throw new AppError('not_found', 404);
            }
            return { bytes, type: 'font/woff2', headers: { 'Cache-Control': 'public, max-age=31536000, immutable', 'Content-Security-Policy': activityCsp } };
        }
        let file = fixed[pathname];
        if (/^\/activity\/src\/[a-z-]+\.js$/.test(pathname))
            file = 'dist' + pathname;
        assert(file, 'not_found', 404);
        let bytes: Buffer;
        try {
            bytes = await readFile(resolve(root, file));
        }
        catch {
            throw new AppError('asset_not_built_run_npm_build', 404);
        }
        return { bytes, type: file.endsWith('.html') ? 'text/html; charset=utf-8' : file.endsWith('.css') ? 'text/css; charset=utf-8' : file.endsWith('.txt') ? 'text/plain; charset=utf-8' : 'text/javascript; charset=utf-8', headers: { 'Content-Security-Policy': activityCsp } };
    }
    const server = createServer(async (req, res) => {
        const requestId = randomUUID(), started = Date.now();
        let path = '';
        res.once('finish', () => {
            if (path.startsWith('/api/auth/') || res.statusCode >= 500)
                log({ event: 'http_request', method: req.method, path, status: res.statusCode, ms: Date.now() - started, requestId });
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
            const reply = url.pathname.startsWith('/api/') ? await dispatch(req, res, url, origin) : await staticFile(url.pathname);
            if (res.closed || res.destroyed || res.writableEnded) return;
            res.statusCode = reply.status ?? 200;
            for (const [k, v] of Object.entries(reply.headers ?? {}))
                res.setHeader(k, v);
            res.setHeader('Content-Type', reply.type ?? 'application/json; charset=utf-8');
            res.end(req.method === 'HEAD' ? undefined : reply.bytes ?? JSON.stringify(reply.body ?? {}));
        }
        catch (e) {
            if (res.closed || res.destroyed || res.writableEnded) return;
            if (e instanceof Deferred) res.setHeader('Retry-After', String(Math.max(1, Math.ceil((e.until - Date.now()) / 1000))));
            res.statusCode = e instanceof AppError ? e.status : 500;
            if (res.statusCode >= 500) log({ event: 'http_error', ...safeServerError(e), path, requestId });
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ error: safeError(e), requestId, ...(e instanceof Deferred ? { nextAttempt: e.until } : {}) }));
        }
    });
    server.headersTimeout = 15000;
    server.requestTimeout = 150000;
    server.keepAliveTimeout = 5000;
    httpDrainers.set(server, async () => {
        while (seeding.size > 0) await Promise.allSettled([...seeding.values()]);
    });
    return server;
}
