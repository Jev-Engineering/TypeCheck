import { Throttle, Deferred, retryAt } from './throttle.js';
import sharpDecoder from 'sharp';
import { mkdir, readFile, writeFile, unlink, readdir, stat, rename } from 'node:fs/promises';
import { resolve, dirname, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { assert, AppError, snowflake, type Attachment } from '../shared/domain.js';
import { assertNoGuildLock } from './database.js';
let attachmentThrottle: Throttle | undefined;
export function setAttachmentThrottle(value: Throttle | undefined) { attachmentThrottle=value; }
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_PIXELS = 24000000;
export const HASH_SCHEME = 'sha256-normalized-jpeg-768-contain-white-q90-v1';
// Bind approvals as well as comparisons to the installed native codec build.
export const NORMALIZATION_HASH_VERSION = `${HASH_SCHEME}:${createHash('sha256').update(JSON.stringify(Object.entries(sharpDecoder.versions).sort())).digest('hex')}`;
export interface NormalizedImage {
    bytes: Buffer;
    sha256: string;
    hashVersion?: string;
    width: number;
    height: number;
}
// At most two native decodes, with a bounded waiting room for Activity uploads.
let activeDecodes = 0;
const decodeWaiters: Array<() => void> = [];
async function acquireDecoder() { if (activeDecodes < 2) {
    activeDecodes++;
    return;
} assert(decodeWaiters.length < 16, 'image_decoder_busy', 503); await new Promise<void>(resolve => decodeWaiters.push(resolve)); }
function releaseDecoder() { const next = decodeWaiters.shift(); if (next)
    next();
else
    activeDecodes--; }
export async function normalize(input: Buffer): Promise<NormalizedImage> {
    await acquireDecoder();
    try {
        return await normalizeInternal(input);
    }
    finally {
        releaseDecoder();
    }
}
async function normalizeInternal(input: Buffer): Promise<NormalizedImage> {
    assert(input.length > 0 && input.length <= MAX_IMAGE_BYTES, 'image_byte_limit');
    try {
        const m = await sharpDecoder(input, { limitInputPixels: MAX_PIXELS, failOn: 'error', animated: true }).metadata();
        assert(typeof m.format === 'string' && ['jpeg', 'png', 'webp', 'gif'].includes(m.format), 'unsupported_image_format');
        assert((m.pages ?? 1) === 1, 'animated_images_not_supported');
        assert(typeof m.width === 'number' && typeof m.height === 'number' && m.width > 0 && m.height > 0 && m.width * m.height <= MAX_PIXELS, 'image_pixel_limit');
        // Fixed 768-square canvas is within every documented Jev dimension bound.
        // Orientation applied before resize; metadata stripped; no text/EXIF sent to the model.
        const bytes: Buffer = await sharpDecoder(input, { limitInputPixels: MAX_PIXELS, failOn: 'error' }).rotate().resize(768, 768, { fit: 'contain', background: '#ffffff' }).flatten({ background: '#ffffff' }).jpeg({ quality: 90, progressive: false }).toBuffer();
        // Native codec changes can change output bytes; never compare across builds.
        return { bytes, width: 768, height: 768, sha256: createHash('sha256').update(bytes).digest('hex'), hashVersion: NORMALIZATION_HASH_VERSION };
    }
    catch (e) {
        if (e instanceof AppError)
            throw e;
        throw new AppError('invalid_image');
    }
}
export function supportedAttachment(a: Attachment): boolean {
    return /^image\/(png|jpe?g|webp|gif)$/i.test(a.contentType ?? '') || /\.(png|jpe?g|webp|gif)$/i.test(a.filename);
}
export function attachmentURL(a: Attachment, channelId: string): URL {
    let u: URL;
    try {
        u = new URL(a.url);
    } catch {
        throw new AppError('untrusted_attachment_url');
    }
    assert(u.protocol === 'https:' && ['cdn.discordapp.com', 'media.discordapp.net'].includes(u.hostname) && !u.username && !u.password && (!u.port || u.port === '443'), 'untrusted_attachment_url');
    assert(snowflake(channelId) && snowflake(a.id), 'invalid_attachment_identity');
    assert(u.pathname.startsWith(`/attachments/${channelId}/${a.id}/`), 'attachment_path_mismatch');
    return u;
}
export async function readBounded(response: Response, max: number): Promise<Buffer> {
    const declared = Number(response.headers.get('content-length') ?? 0);
    if (!Number.isFinite(declared) || declared < 0 || declared > max) {
        await response.body?.cancel().catch(() => { });
        throw new AppError('response_byte_limit');
    }
    assert(response.body, 'empty_response');
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done)
                break;
            total += value.length;
            assert(total <= max, 'response_byte_limit');
            chunks.push(value);
        }
    }
    catch (e) {
        await reader.cancel().catch(() => { });
        throw e;
    }
    finally {
        reader.releaseLock();
    }
    return Buffer.concat(chunks);
}
export async function downloadAttachment(a: Attachment, channel: string, http: typeof fetch = fetch, decode: (input: Buffer) => Promise<NormalizedImage> = normalize): Promise<NormalizedImage> {
    assert(a.size <= MAX_IMAGE_BYTES && a.size > 0, 'image_byte_limit');
    assertNoGuildLock();
    const url = attachmentURL(a, channel);
    let bytes: Buffer;
    const release = await attachmentThrottle?.enter('cdn-download', 0, 30000);
    try {
        let res: Response;
        const scope = 'cdn:' + url.hostname;
        await attachmentThrottle?.check(scope);
        try {
            res = await http(url, { redirect: 'error', signal: AbortSignal.timeout(12000) });
        }
        catch {
            throw new AppError('attachment_download_failed', 502);
        }
        if (res.status === 429 || res.status === 503) {
            const until = retryAt(res.headers);
            await attachmentThrottle?.delay(scope, until);
            await res.body?.cancel().catch(() => { });
            throw new Deferred(until, 'cdn_rate_limit_deferred');
        }
        if (!res.ok) {
            await res.body?.cancel().catch(() => { });
            throw new AppError(res.status === 404 ? 'attachment_unavailable' : 'attachment_download_failed', 502);
        }
        bytes = await readBounded(res, MAX_IMAGE_BYTES);
    } finally {
        await release?.();
    }
    return await decode(bytes);
}
// How long collect() keeps an unreferenced object, so a writer has time to commit its row.
const OBJECT_GRACE_MS = 24 * 60 * 60 * 1000;
// A collector claim lasts for a few file calls. An older one belongs to a process that died.
const CLAIM_TTL_MS = 10 * 60 * 1000;
const CLAIM_WAIT_MS = 2000;
const enoent = (e: unknown) => (e as { code?: string } | null)?.code === 'ENOENT';
export class ObjectStore {
    readonly root: string;
    constructor(root: string) { this.root = resolve(root); }
    private path(key: string) { assert(/^[0-9]{6,22}\/[0-9a-f]{64}\.jpg$/.test(key), 'invalid_object_key'); const p = resolve(this.root, key); assert(p.startsWith(this.root + sep), 'invalid_object_key'); return p; }
    // Keys are content addresses, so writers of the same image share one file. The rename always
    // replaces it, which renews its age for collect(). A writer whose transaction fails, or whose
    // COMMIT result is unknown, must leave the file alone: another writer may be about to commit a
    // row for it. collect() removes it once it has gone unreferenced for OBJECT_GRACE_MS.
    //
    // put() and collect() may run in different processes, and either can die at any point. A claim file
    // keeps them apart: the collector claims a key first and reads the age after that, while a writer
    // renews the file first and looks for claims after that. So a collector either sees the renewed age
    // and leaves the file, or the writer sees the claim, waits for it and checks its file again. Once
    // put() has returned, no collector can remove the file for OBJECT_GRACE_MS.
    async put(guildId: string, image: NormalizedImage) {
        const key = `${guildId}/${image.sha256}.jpg`, p = this.path(key);
        await mkdir(dirname(p), { recursive: true, mode: 0o700 });
        await this.publish(p, image.bytes);
        const deadline = performance.now() + CLAIM_WAIT_MS;
        while (true) {
            const claimed = await this.claimed(p);
            // In this order: only a file that is still there after the last claim has gone is safe.
            if (!claimed && await this.age(p) !== null) return key;
            assert(performance.now() < deadline, 'image_object_busy_retry', 503);
            if (claimed) await new Promise(r => setTimeout(r, 10));
            else await this.publish(p, image.bytes);
        }
    }
    private async publish(p: string, bytes: Buffer) {
        const temporary = `${p}.${randomUUID()}.tmp`;
        try {
            await writeFile(temporary, bytes, { mode: 0o600, flag: 'wx', flush: true });
            await rename(temporary, p);
        } finally { await unlink(temporary).catch(e => { if (!enoent(e)) throw e; }); }
    }
    private async claimed(p: string): Promise<boolean> {
        const dir = dirname(p), name = p.slice(dir.length + 1);
        for (const f of await readdir(dir)) {
            if (!f.startsWith(name + '.') || !f.endsWith('.claim')) continue;
            const age = await this.age(resolve(dir, f));
            if (age !== null && age <= CLAIM_TTL_MS) return true;
        }
        return false;
    }
    // Call inside withGuild() before a row starts using `key`: never commit a row without its file.
    async assertPresent(guildId: string, key: string) {
        assert(key.startsWith(guildId + '/'), 'cross_guild_object', 403);
        await stat(this.path(key)).catch(e => { throw enoent(e) ? new AppError('image_object_changed_retry', 409) : e; });
    }
    // A random identity created once per object volume. Deployment checks compare it
    // before and after a release to detect a replaced or emptied volume.
    async marker() {
        const p = resolve(this.root, '.storage-id');
        await mkdir(this.root, { recursive: true, mode: 0o700 });
        await writeFile(p, randomUUID().replaceAll('-', ''), { mode: 0o600, flag: 'wx', flush: true }).catch(e => { if (e.code !== 'EEXIST') throw e; });
        const id = (await readFile(p, 'utf8')).trim();
        assert(/^[0-9a-f]{32}$/.test(id), 'invalid_storage_marker');
        return id;
    }
    async get(guildId: string, key: string) { assert(key.startsWith(guildId + '/'), 'cross_guild_object', 403); return readFile(this.path(key)); }
    // Only for a key that no other writer can share; otherwise leave the file to collect().
    async remove(guildId: string, key: string) { assert(key.startsWith(guildId + '/'), 'cross_guild_object', 403); await unlink(this.path(key)).catch(e => { if (e.code !== 'ENOENT')
        throw e; }); }
    async collect(guildId: string, keep: Set<string>) {
        assert(snowflake(guildId), 'invalid_guild');
        const dir = resolve(this.root, guildId);
        assert(dir.startsWith(this.root + sep), 'invalid_guild');
        const files = await readdir(dir).catch(() => []);
        for (const f of files) {
            const key = `${guildId}/${f}`;
            const isObject = !keep.has(key) && /^[0-9a-f]{64}\.jpg$/.test(f);
            const isTemp = /\.[0-9a-f-]{36}\.tmp$/i.test(f) && !f.includes('/') && !f.includes('\\') && !f.includes('..');
            const isClaim = /^[0-9a-f]{64}\.jpg\.[0-9a-f-]{36}\.claim$/.test(f);
            if (!isObject && !isTemp && !isClaim) continue;
            const target = isObject ? this.path(key) : resolve(dir, f);
            assert(target.startsWith(dir + sep), 'invalid_object_key');
            const age = await this.age(target);
            if (age === null || age <= (isClaim ? CLAIM_TTL_MS : OBJECT_GRACE_MS)) continue;
            if (isObject) await this.reclaim(target);
            else await unlink(target).catch(e => { if (!enoent(e)) throw e; });
        }
    }
    // null when the file vanished between readdir() and stat().
    private async age(file: string): Promise<number | null> {
        try { return Date.now() - (await stat(file)).mtimeMs; } catch (e) { if (enoent(e)) return null; throw e; }
    }
    // See put() for the claim protocol. The file is never moved: it stays at its key until it is
    // unlinked, so a crash here can only leave a claim, which writers ignore after CLAIM_TTL_MS.
    private async reclaim(target: string) {
        const started = performance.now(), claim = `${target}.${randomUUID()}.claim`;
        await writeFile(claim, '', { mode: 0o600, flag: 'wx' });
        try {
            const age = await this.age(target);
            // A collector that stalled must not act on a claim that writers may already ignore.
            if (age !== null && age > OBJECT_GRACE_MS && performance.now() - started < CLAIM_TTL_MS / 2)
                await unlink(target).catch(e => { if (!enoent(e)) throw e; });
        } finally { await unlink(claim).catch(e => { if (!enoent(e)) throw e; }); }
    }
}
