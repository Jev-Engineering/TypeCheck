import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import type { TestContext } from 'node:test';
import { AppError, baseRecord, type MemberInfo, type ImageMessage, type Action, type Settings, type Rule, type ReferenceImage, type Credential } from '../shared/domain.js';
import { MemoryStore } from './memory.js';
import { Vault } from '../server/security.js';
import { ObjectStore, normalize } from '../server/images.js';
import { JevClient } from '../server/jev.js';
import { Services } from '../server/services.js';
import type { DiscordAdapter } from '../server/discord.js';
import { fingerprint } from '../server/policy.js';
export const G = '100000000000000001', G2 = '100000000000000002', ADMIN = '100000000000000011', MOD = '100000000000000012', USER = '100000000000000013', BOT = '100000000000000014', CHANNEL = '100000000000000021', ROLE = '100000000000000031';
export const API_KEY = 'test-key-not-a-live-provider-credential';
export const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4//8/AAX+Av5Y8msOAAAAAElFTkSuQmCC', 'base64');
export function message(n = 1): ImageMessage { const id = String(100000000000000100n + BigInt(n)); return { guildId: G, channelId: CHANNEL, messageId: String(100000000000000200n + BigInt(n)), userId: USER, bot: false, webhook: false, attachments: [{ id, url: `https://cdn.discordapp.com/attachments/${CHANNEL}/${id}/fixture.png`, size: PNG.length, contentType: 'image/png', filename: 'fixture.png' }] }; }
export class FakeDiscord implements DiscordAdapter {
    online = true;
    botId = BOT;
    members = new Map<string, MemberInfo>([
        [ADMIN, { guildId: G, userId: ADMIN, owner: false, administrator: true, roles: [] }],
        [MOD, { guildId: G, userId: MOD, owner: false, administrator: false, roles: [ROLE] }],
        [USER, { guildId: G, userId: USER, owner: false, administrator: false, roles: [] }]
    ]);
    messages = new Map<string, ImageMessage>();
    performed: {
        action: Action;
        message: ImageMessage;
        seconds: number;
    }[] = [];
    notifications: string[] = [];
    notified: { guild: string; channel: string; content: string }[] = [];
    failure: string | null = null;
    allow = true;
    async exchange(code: string) { const userId = code === 'admin-code' ? ADMIN : code === 'moderator-code' ? MOD : null; if (!userId)
        throw new AppError('oauth_invalid', 401); return { accessToken: 'fake-oauth-token', userId }; }
    async oauthIdentity(accessToken: string) { if (accessToken !== 'fake-oauth-token') throw new AppError('oauth_identity_invalid', 401); return ADMIN; }
    async memberInfo(guild: string, user: string) { const m = this.members.get(user); if (!m || m.guildId !== guild)
        throw new AppError('not_a_guild_member', 403); return structuredClone(m); }
    async metadata(_guild: string) { return { name: 'Test server', roles: [{ id: G, name: '@everyone', position: 0, permissions: '0' }, { id: ROLE, name: 'Image moderator', position: 1, permissions: '0' }], channels: [{ id: CHANNEL, name: 'images', type: 0, guild_id: G }] }; }
    async assertCanReadMessage(guild: string, user: string, _channel: string) { await this.memberInfo(guild, user); if (!this.allow) throw new AppError('message_read_permission_required', 403); }
    async currentMessage(_channel: string, id: string) { const m = this.messages.get(id); if (!m)
        throw new AppError('discord_http_404', 502); return structuredClone(m); }
    async preflight(_m: ImageMessage, _a: Action, _s: Settings) { if (!this.allow)
        throw new AppError('bot_missing_permission', 403); }
    async perform(m: ImageMessage, a: Action, seconds: number, _reason: string) { this.performed.push({ action: a, message: m, seconds }); if (this.failure)
        throw new AppError(this.failure, 503); }
    async notify(g: string, c: string, content: string) { this.notifications.push(content); this.notified.push({ guild: g, channel: c, content }); }
    async dm(_u: string, content: string) { this.notifications.push(content); }
}
export interface DecodedJevRequest {
    request: any;
    parts: Map<string, { data: Buffer; contentType?: string; filename?: string }>;
    compressed: boolean;
    contentType: string;
    rawBytes: Buffer;
}

function readHeader(headers: HeadersInit | undefined, name: string): string {
    if (!headers) return '';
    const target = name.toLowerCase();
    if (headers instanceof Headers) return headers.get(name) ?? '';
    if (Array.isArray(headers)) {
        for (const [k, v] of headers) if (k.toLowerCase() === target) return v;
        return '';
    }
    for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === target) return String(v);
    return '';
}

function parseMultipartBuffer(buf: Buffer, boundary: string): Map<string, { data: Buffer; contentType?: string; filename?: string }> {
    const parts = new Map<string, { data: Buffer; contentType?: string; filename?: string }>();
    const delim = Buffer.from(`--${boundary}`, 'ascii');
    const headerEndSep = Buffer.from('\r\n\r\n', 'ascii');
    const closeTag = Buffer.from('--', 'ascii');
    const crlf = Buffer.from('\r\n', 'ascii');
    let pos = buf.indexOf(delim);
    while (pos !== -1) {
        pos += delim.length;
        if (buf.subarray(pos, pos + 2).equals(closeTag)) break;
        if (buf.subarray(pos, pos + 2).equals(crlf)) pos += 2;
        const headerEnd = buf.indexOf(headerEndSep, pos);
        if (headerEnd === -1) break;
        const headerText = buf.subarray(pos, headerEnd).toString('utf8');
        const bodyStart = headerEnd + 4;
        const nextDelim = buf.indexOf(delim, bodyStart);
        if (nextDelim === -1) break;
        let bodyEnd = nextDelim;
        if (bodyEnd >= 2 && buf[bodyEnd - 2] === 13 && buf[bodyEnd - 1] === 10) bodyEnd -= 2;
        const data = Buffer.from(buf.subarray(bodyStart, bodyEnd));
        let name = '';
        let filename: string | undefined;
        let contentType: string | undefined;
        for (const line of headerText.split('\r\n')) {
            const lower = line.toLowerCase();
            if (lower.startsWith('content-disposition:')) {
                const nameMatch = /name="([^"]+)"/.exec(line);
                if (nameMatch) name = nameMatch[1]!;
                const fileMatch = /filename="([^"]*)"/.exec(line);
                if (fileMatch) filename = fileMatch[1]!;
            } else if (lower.startsWith('content-type:')) {
                contentType = line.slice('content-type:'.length).trim();
            }
        }
        if (name) {
            parts.set(name, {
                data,
                ...(contentType !== undefined ? { contentType } : {}),
                ...(filename !== undefined ? { filename } : {}),
            });
        }
        pos = nextDelim;
    }
    return parts;
}

export async function decodeJevRequest(init?: RequestInit): Promise<DecodedJevRequest> {
    const contentType = readHeader(init?.headers, 'content-type');
    const contentEncoding = readHeader(init?.headers, 'content-encoding').toLowerCase();
    const body = init?.body;
    if (body instanceof FormData) {
        const parts = new Map<string, { data: Buffer; contentType?: string; filename?: string }>();
        for (const [k, v] of body.entries()) {
            if (typeof v === 'string') {
                parts.set(k, { data: Buffer.from(v, 'utf8'), contentType: 'text/plain' });
            } else {
                const data = Buffer.from(await v.arrayBuffer());
                const maybeName = (v as { name?: unknown }).name;
                const filename = typeof maybeName === 'string' && maybeName !== 'blob' ? maybeName : undefined;
                parts.set(k, { data, ...(v.type ? { contentType: v.type } : {}), ...(filename ? { filename } : {}) });
            }
        }
        const reqBuf = parts.get('request')?.data ?? Buffer.alloc(0);
        return { request: JSON.parse(reqBuf.toString('utf8')), parts, compressed: false, contentType: contentType || 'multipart/form-data', rawBytes: reqBuf };
    }
    let raw: Buffer;
    if (typeof body === 'string') raw = Buffer.from(body, 'utf8');
    else if (body instanceof Uint8Array) raw = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    else if (body instanceof ArrayBuffer) raw = Buffer.from(body);
    else if (body instanceof Blob) raw = Buffer.from(await body.arrayBuffer());
    else throw new Error('unsupported_jev_mock_body');
    const compressed = contentEncoding === 'zstd';
    const decoded = compressed ? Buffer.from(zstdDecompressSync(raw)) : raw;
    if (contentType.toLowerCase().startsWith('multipart/form-data')) {
        const match = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
        if (!match) throw new Error('missing_multipart_boundary');
        const boundary = match[1] ?? match[2]!;
        const parts = parseMultipartBuffer(decoded, boundary);
        const reqPart = parts.get('request');
        if (!reqPart) throw new Error('missing_multipart_request_part');
        return { request: JSON.parse(reqPart.data.toString('utf8')), parts, compressed, contentType, rawBytes: decoded };
    }
    return { request: JSON.parse(decoded.toString('utf8')), parts: new Map(), compressed, contentType, rawBytes: decoded };
}

export async function fixture(t: TestContext) {
    const dir = await mkdtemp(join(tmpdir(), 'jev-test-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const store = new MemoryStore(), discord = new FakeDiscord(), vault = new Vault(randomBytes(32).toString('base64')), objects = new ObjectStore(dir);
    const control: {
        probability: number;
        secondProbability: number;
        calls: number;
        fail: boolean;
        textContext: string;
        sufficient: number;
        promotion: number;
        invalidText: boolean;
        confidence: number;
        secondConfidence: number;
        readabilityConfidence: number;
        contextConfidence: number;
        score: number | null;
        secondScore: number | null;
        scoreProbabilities: Record<string, number> | null;
        secondScoreProbabilities: Record<string, number> | null;
        choice: string | null;
        secondChoice: string | null;
        choiceProbabilities: Record<string, number> | null;
        secondChoiceProbabilities: Record<string, number> | null;
        box: { top: number; bottom: number; left: number; right: number; confidence: number };
        requests: Array<{ headers: Record<string, string>; decoded: DecodedJevRequest }>;
    } = {
        probability: 0.9999,
        secondProbability: 0.9999,
        calls: 0,
        fail: false,
        textContext: 'solicitation',
        sufficient: 0.9999,
        promotion: 0.9999,
        invalidText: false,
        confidence: 0.95,
        secondConfidence: 0.95,
        readabilityConfidence: 1,
        contextConfidence: 1,
        score: null,
        secondScore: null,
        scoreProbabilities: null,
        secondScoreProbabilities: null,
        choice: null,
        secondChoice: null,
        choiceProbabilities: null,
        secondChoiceProbabilities: null,
        box: { top: 0.1, bottom: 0.5, left: 0.2, right: 0.8, confidence: 0.91 },
        requests: [],
    };
    const http = (async (_url: unknown, init?: RequestInit) => {
        control.calls++;
        if (control.fail || String((init?.headers as Record<string, string>)?.Authorization).includes('invalid-key'))
            return new Response('{}', { status: 401 });
        const decoded = await decodeJevRequest(init);
        const capturedHeaders: Record<string, string> = {};
        if (init?.headers instanceof Headers) {
            for (const [k, v] of init.headers.entries()) capturedHeaders[k.toLowerCase()] = v;
        } else if (Array.isArray(init?.headers)) {
            for (const [k, v] of init.headers) capturedHeaders[k.toLowerCase()] = v;
        } else if (init?.headers) {
            for (const [k, v] of Object.entries(init.headers)) capturedHeaders[k.toLowerCase()] = String(v);
        }
        control.requests.push({ headers: capturedHeaders, decoded });
        const request = decoded.request;
        const isText = !decoded.contentType.toLowerCase().startsWith('multipart/') && !request.assets;
        if (isText && control.invalidText) return Response.json({ model: 'wrong-model' });
        const questions = Object.entries(request.questions ?? {}) as [string, any][];
        const isSecond = questions.some(([, q]) =>
            typeof q?.instructions === 'string'
                ? q.instructions.includes('Recheck conservatively')
                : String(q?.instructions?.trustedPolicy?.verification ?? '').startsWith('Reassess'),
        );
        const probability = isSecond ? control.secondProbability : control.probability;
        const answers = Object.fromEntries(questions.map(([id, q]) => {
            const sep = id.indexOf('__');
            const slot = sep >= 0 ? id.slice(sep + 2) : id;
            if (q.type === 'noul') {
                const noul = slot === 'sufficient'
                    ? control.sufficient
                    : slot === 'promotion'
                        ? control.promotion
                        : probability;
                return [id, { type: 'noul', noul }];
            }
            if (q.type === 'box') {
                return [id, {
                    type: 'box',
                    box: {
                        top: control.box.top,
                        bottom: control.box.bottom,
                        left: control.box.left,
                        right: control.box.right,
                    },
                    confidence: control.box.confidence,
                }];
            }
            if (q.type === 'score') {
                const criteria = (q.criteria ?? {}) as Record<string, string>;
                const keys = Object.keys(criteria);
                const maxIdx = Math.max(0, keys.length - 1);
                const rawScore = isSecond
                    ? (control.secondScore ?? control.score ?? maxIdx)
                    : (control.score ?? maxIdx);
                const clampedScore = Math.max(0, Math.min(maxIdx, rawScore));
                const conf = isSecond ? control.secondConfidence : control.confidence;
                const customProbs = isSecond
                    ? (control.secondScoreProbabilities ?? control.scoreProbabilities)
                    : control.scoreProbabilities;
                const winningIdx = String(Math.round(clampedScore));
                const probabilities = customProbs
                    ? { ...customProbs }
                    : Object.fromEntries(keys.map(k => [k, k === winningIdx ? 1 : 0]));
                return [id, {
                    type: 'score',
                    score: clampedScore,
                    confidence: conf,
                    probabilities,
                    legend: { ...criteria },
                }];
            }
            const criteriaKeys = Object.keys(q.criteria ?? {});
            if (slot === 'readability') {
                const choice = criteriaKeys.includes('readable') ? 'readable' : criteriaKeys[0] ?? 'readable';
                return [id, {
                    type: 'choice',
                    choice,
                    confidence: control.readabilityConfidence,
                    probabilities: Object.fromEntries(criteriaKeys.map(k => [k, k === choice ? 1 : 0])),
                }];
            }
            if (slot === 'context') {
                const choice = criteriaKeys.includes(control.textContext)
                    ? control.textContext
                    : criteriaKeys[0] ?? control.textContext;
                return [id, {
                    type: 'choice',
                    choice,
                    confidence: control.contextConfidence,
                    probabilities: Object.fromEntries(criteriaKeys.map(k => [k, k === choice ? 1 : 0])),
                }];
            }
            const override = isSecond ? (control.secondChoice ?? control.choice) : control.choice;
            const choice = override !== null && criteriaKeys.includes(override)
                ? override
                : (criteriaKeys.find(k => k !== 'benign' && k !== 'warning_or_report') ?? criteriaKeys[0] ?? '');
            const conf = isSecond ? control.secondConfidence : control.confidence;
            const customProbs = isSecond
                ? (control.secondChoiceProbabilities ?? control.choiceProbabilities)
                : control.choiceProbabilities;
            const probabilities = customProbs
                ? { ...customProbs }
                : Object.fromEntries(criteriaKeys.map(k => [k, k === choice ? 1 : 0]));
            return [id, {
                type: 'choice',
                choice,
                confidence: conf,
                probabilities,
            }];
        }));
        return Response.json({ model: request.model, usage: { input_tokens: 100, output_tokens: 0 }, answers });
    }) as typeof fetch;
    const services = new Services(store, objects, vault, new JevClient(http, async () => { }), discord);
    await store.getSettings(G);
    const image = await normalize(PNG);
    const c: Credential = { ...baseRecord(G, randomUUID()), encrypted: vault.encrypt(G, API_KEY), status: 'valid', validatedAt: new Date().toISOString(), lastError: null };
    await store.put('credentials', c, 0);
    const ref: ReferenceImage = { ...baseRecord(G, randomUUID()), name: 'Reference', groupId: null, enabled: true, objectKey: await objects.put(G, image), sha256: image.sha256, bytes: image.bytes.length, width: 768, height: 768, createdBy: ADMIN };
    await store.put('images', ref, 0);
    return { store, discord, vault, objects, services, control, image, ref };
}
export function rule(ref: ReferenceImage, overrides: Partial<Rule> = {}): Rule { return { ...baseRecord(G, randomUUID()), name: 'Test rule', type: 'individual', referenceId: ref.id, groupId: null, mode: 'exact', threshold: 0.99, action: 'timeout', timeoutSeconds: 600, deleteMessage: false, priority: 0, enabled: true, automatic: true, secondVerification: false, reason: 'Test image rule', approval: null, ...overrides }; }
export async function enable(f: Awaited<ReturnType<typeof fixture>>, r: Rule) { const s = await f.store.getSettings(G); s.value.channels = [CHANNEL]; s.value.enforcement = true; s.value.highImpactEnabled = true; await f.store.putSettings(G, s.value, s.revision); r.approval = { fingerprint: fingerprint(r, [f.ref], s.value), actor: ADMIN, at: new Date().toISOString(), note: 'Unit-test approval fixture; not production evidence' }; await f.store.put('rules', r, 0); return s.value; }
