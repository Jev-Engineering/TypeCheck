import { createCipheriv, createDecipheriv, randomBytes, createHash, createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { AppError, assert, type CipherEnvelope } from '../shared/domain.js';
export const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
export const token = () => randomBytes(32).toString('base64url');
// Pre-rename product name, kept on purpose: it is the AES-GCM AAD, so changing it makes every stored credential undecryptable.
const AAD_PREFIX = 'jev-image-guard:v1';
const MASTER_KEY_RE = /^[A-Za-z0-9+/]{43}=$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
export class Vault {
    private key: Buffer;
    private packMacKey: Buffer;
    constructor(base64: string) {
        assert(typeof base64 === 'string' && MASTER_KEY_RE.test(base64), 'master_key_must_be_32_bytes');
        const key = Buffer.from(base64, 'base64');
        assert(key.length === 32 && key.toString('base64') === base64, 'master_key_must_be_32_bytes');
        this.key = key;
        this.packMacKey = Buffer.from(hkdfSync('sha256', this.key, Buffer.alloc(0), Buffer.from('typecheck:pack-preview-hmac:v1'), 32));
    }
    packPreviewMac(value: string): string {
        return createHmac('sha256', this.packMacKey).update('typecheck:pack-preview:v1\0').update(value).digest('hex');
    }
    verifyPackPreviewMac(value: string, mac: string): boolean {
        if (typeof mac !== 'string' || !HEX64_RE.test(mac)) return false;
        const expected = createHmac('sha256', this.packMacKey).update('typecheck:pack-preview:v1\0').update(value).digest();
        const actual = Buffer.from(mac, 'hex');
        return expected.length === actual.length && timingSafeEqual(expected, actual);
    }
    encrypt(guildId: string, value: string): CipherEnvelope {
        const iv = randomBytes(12);
        const c = createCipheriv('aes-256-gcm', this.key, iv, { authTagLength: 16 });
        c.setAAD(Buffer.from(`${AAD_PREFIX}:${guildId}`));
        const ciphertext = Buffer.concat([c.update(value, 'utf8'), c.final()]);
        return { version: 1, iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') };
    }
    decrypt(guildId: string, e: CipherEnvelope): string {
        try {
            assert(e && typeof e === 'object' && e.version === 1, 'unsupported_envelope');
            assert(typeof e.iv === 'string' && typeof e.tag === 'string' && typeof e.ciphertext === 'string', 'unsupported_envelope');
            const iv = Buffer.from(e.iv, 'base64');
            const tag = Buffer.from(e.tag, 'base64');
            assert(iv.length === 12 && tag.length === 16, 'invalid_envelope');
            const d = createDecipheriv('aes-256-gcm', this.key, iv, { authTagLength: 16 });
            d.setAAD(Buffer.from(`${AAD_PREFIX}:${guildId}`));
            d.setAuthTag(tag);
            return Buffer.concat([d.update(Buffer.from(e.ciphertext, 'base64')), d.final()]).toString('utf8');
        }
        catch {
            throw new AppError('credential_decryption_failed', 503);
        }
    }
}
export function safeError(error: unknown): string { return error instanceof AppError ? error.code : 'internal_error'; }
export function csvCell(value: unknown): string {
    let v = String(value ?? '');
    if (/^[\s]*[=+\-@\t\r]/.test(v))
        v = "'" + v;
    return '"' + v.replaceAll('"', '""') + '"';
}
