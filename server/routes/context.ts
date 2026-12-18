import type { IncomingMessage, ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import {
    AppError,
    assert,
    canManageServer,
    object,
    uuid,
    type Authority,
    type RecordBase,
} from '../../shared/domain.js';
import { PACK_LIMITS, type ImportOptions } from '../../shared/packs.js';
import type { Config } from '../config.js';
import type { Historical } from '../historical.js';
import type { Onboarding } from '../onboarding.js';
import type { Packs } from '../packs.js';
import type { Release } from '../release.js';
import type { Services } from '../services.js';

export interface Reply {
    status?: number;
    body?: unknown;
    bytes?: Buffer;
    type?: string;
    headers?: Record<string, string | string[]>;
}

export interface Deployment {
    release: Release | null;
    storage: string | null;
}

export interface VerifiedOnboarding {
    context(guild: string, actor: string, verifiedAuthority?: Authority): ReturnType<Onboarding['context']>;
    inventory(guild: string, actor: string, offset?: number, verifiedAuthority?: Authority): ReturnType<Onboarding['inventory']>;
    plan(guild: string, actor: string, binding: string, raw: unknown, verifiedAuthority?: Authority): ReturnType<Onboarding['plan']>;
    transition(
        guild: string,
        actor: string,
        binding: string,
        raw: unknown,
        action: 'inspect' | 'accept' | 'apply',
        verifiedAuthority?: Authority,
    ): ReturnType<Onboarding['transition']>;
}

export interface VerifiedPacks {
    history(guild: string, actor: string, verifiedAuthority?: Authority): ReturnType<Packs['history']>;
    preview(
        guild: string,
        actor: string,
        input: unknown,
        options?: ImportOptions,
        verifiedAuthority?: Authority,
    ): ReturnType<Packs['preview']>;
    apply(
        guild: string,
        actor: string,
        input: unknown,
        options: ImportOptions,
        token: string,
        verifiedAuthority?: Authority,
    ): ReturnType<Packs['apply']>;
}

export interface VerifiedHistorical {
    list(guild: string): ReturnType<Historical['list']>;
    prepare(guild: string, actor: string, input: any, verifiedAuthority?: Authority): ReturnType<Historical['prepare']>;
    start(guild: string, actor: string, input: unknown, verifiedAuthority?: Authority): ReturnType<Historical['start']>;
    control(
        guild: string,
        actor: string,
        id: string,
        action: string,
        verifiedAuthority?: Authority,
    ): ReturnType<Historical['control']>;
}

export const AUTH_BODY = 16 * 1024;
export const DEFAULT_BODY = 64 * 1024;
export const ONBOARDING_BODY = 128 * 1024;
export const IMAGE_BODY = 12 * 1024 * 1024;
export const PACK_BODY = PACK_LIMITS.bytes + 262144;
export const MAX_JSON_DEPTH = 64;
export const MAX_TEST_IMAGES = 20;
export const TEST_DEADLINE_MS = 110_000;
export const MAX_RATE_KEYS = 10_000;
export const MAX_KNOWN_SESSIONS = 10_000;
export const BEARER_FAIL_LIMIT = 60;
export const READY_CACHE_MS = 1000;

export type RateLimiter = ReturnType<typeof createRateLimiter>;

export interface HttpRuntime {
    services: Services;
    config: Config;
    root: string;
    onboarding: VerifiedOnboarding;
    rateLimiter: RateLimiter;
    rate(key: string, max: number): void;
    trustProxyHops: number;
    origins: Set<string>;
    knownSessions: Map<string, number>;
    rememberSession(hash: string, expiresAt: number): void;
    checkReady(): Promise<boolean>;
    controllerState?: () => string;
    deployment?: Deployment;
    log(event: Record<string, unknown>): void;
    seedInBackground(guild: string): void;
    isBotOnline(): Promise<boolean>;
}

export interface PublicRequestContext {
    req: IncomingMessage;
    res: ServerResponse;
    url: URL;
    method: string;
    origin: string;
    ip: string;
    runtime: HttpRuntime;
}

export interface GuildContext {
    req: IncomingMessage;
    res: ServerResponse;
    url: URL;
    method: string;
    segments: string[];
    route: string;
    guild: string;
    authority: Authority;
    sessionHash: string;
    runtime: HttpRuntime;
}

export type GuildRouteHandler = (ctx: GuildContext) => Promise<Reply | null>;

export function evolved<T extends RecordBase>(old: T, changes: Partial<T>): T {
    return {
        ...old,
        ...changes,
        revision: old.revision + 1,
        updatedAt: new Date().toISOString(),
    };
}

export function requireManager(a: Authority) {
    assert(canManageServer(a), 'server_management_required', 403);
}

export function nullableUUID(v: unknown): string | null {
    assert(v === null || uuid(v), 'invalid_uuid');
    return v === null ? null : v.toLowerCase();
}

export function decodeImage(v: unknown): Buffer {
    assert(
        typeof v === 'string'
        && v.length <= 11184812
        && /^[A-Za-z0-9+/]+={0,2}$/.test(v)
        && v.length % 4 === 0,
        'invalid_image_base64',
    );
    return Buffer.from(v, 'base64');
}

export function assertJsonDepth(root: unknown, maxDepth = MAX_JSON_DEPTH) {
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
        get size() {
            return limits.size;
        },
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

export async function jsonBody(req: IncomingMessage, max = DEFAULT_BODY): Promise<Record<string, unknown>> {
    const contentType = (req.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase();
    assert(contentType === 'application/json', 'json_content_type_required', 415);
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

export function readCookie(req: IncomingMessage, name: string): string {
    const prefix = name + '=';
    for (const part of (req.headers.cookie ?? '').split(/;\s*/)) {
        const trimmed = part.trim();
        if (trimmed.startsWith(prefix))
            return trimmed.slice(prefix.length);
    }
    return '';
}
