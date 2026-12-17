import { createCipheriv, createDecipheriv, randomBytes, createHash, createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { AppError, assert, type CipherEnvelope } from '../shared/domain.js';
export const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
export const token = () => randomBytes(32).toString('base64url');
// Pre-rename product name, kept on purpose: it is the AES-GCM AAD, so changing it makes every stored credential undecryptable.
const AAD_PREFIX = 'jev-image-guard:v1';
/** Constant-time comparison for MACs and tokens; only the (public) length is compared early. */
export function safeEqual(a: string, b: string): boolean {
    const x = Buffer.from(a), y = Buffer.from(b);
    return x.length === y.length && timingSafeEqual(x, y);
}
const IV_BYTES = 12, TAG_BYTES = 16;
const envelopeField = (value: unknown, bytes: number) => {
    assert(typeof value === 'string' && /^[A-Za-z0-9+/]*={0,2}$/.test(value) && value.length % 4 === 0, 'invalid_envelope');
    const decoded = Buffer.from(value, 'base64');
    assert(bytes < 0 || decoded.length === bytes, 'invalid_envelope');
    return decoded;
};
export class Vault {
    // The master key itself is the AES-256-GCM key of version-1 envelopes, so stored credentials stay readable.
    // Every other use gets its own HKDF-SHA256 subkey and never touches the encryption key directly.
    private key: Buffer;
    private previewKey: Buffer;
    constructor(base64: string) {
        // Canonical standard or URL-safe base64 of exactly 32 bytes; surrounding whitespace from an env file is ignored.
        const given = base64.trim(), std = given.replace(/-/g, '+').replace(/_/g, '/');
        assert(/^[A-Za-z0-9+/]*={0,2}$/.test(std) && !(/[+/]/.test(given) && /[-_]/.test(given)), 'master_key_must_be_canonical_base64');
        this.key = Buffer.from(std, 'base64');
        assert(this.key.length === 32, 'master_key_must_be_32_bytes');
        const canonical = this.key.toString('base64');
        assert(std === canonical || std === canonical.replace(/=+$/, ''), 'master_key_must_be_canonical_base64');
        this.previewKey = Buffer.from(hkdfSync('sha256', this.key, Buffer.alloc(0), 'typecheck:pack-preview-mac:v1', 32));
    }
    packPreviewMac(value: string): string {
        return createHmac('sha256',this.previewKey).update('typecheck:pack-preview:v1\0').update(value).digest('hex');
    }
    encrypt(guildId: string, value: string): CipherEnvelope {
        const iv = randomBytes(12);
        const c = createCipheriv('aes-256-gcm', this.key, iv);
        c.setAAD(Buffer.from(`${AAD_PREFIX}:${guildId}`));
        const ciphertext = Buffer.concat([c.update(value, 'utf8'), c.final()]);
        return { version: 1, iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') };
    }
    decrypt(guildId: string, e: CipherEnvelope): string {
        try {
            assert(e.version === 1, 'unsupported_envelope');
            const iv = envelopeField(e.iv, IV_BYTES), tag = envelopeField(e.tag, TAG_BYTES), ciphertext = envelopeField(e.ciphertext, -1);
            const d = createDecipheriv('aes-256-gcm', this.key, iv, { authTagLength: TAG_BYTES });
            d.setAAD(Buffer.from(`${AAD_PREFIX}:${guildId}`));
            d.setAuthTag(tag);
            return Buffer.concat([d.update(ciphertext), d.final()]).toString('utf8');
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
