import { BlockList, isIP } from 'node:net';
import type { IncomingMessage } from 'node:http';
import { assert } from '../shared/domain.js';
// Fixed one-minute windows. Map insertion order equals window start, because an expired key is deleted
// and re-inserted, so eviction only ever looks at the front: amortized O(1) per request and a hard size cap.
export class RateLimiter {
    private windows = new Map<string, { at: number; count: number }>();
    constructor(private readonly windowMs = 60000, private readonly maxKeys = 10000) { }
    get size() { return this.windows.size; }
    private current(key: string, now: number) {
        for (const [k, v] of this.windows) {
            if (v.at > now - this.windowMs && this.windows.size < this.maxKeys) break;
            this.windows.delete(k);
        }
        const r = this.windows.get(key);
        return r && r.at > now - this.windowMs ? r : undefined;
    }
    /** Counts one request and throws 429 once the key is over `max` in this window. */
    hit(key: string, max: number, now = Date.now()) {
        let r = this.current(key, now);
        if (!r) { this.windows.delete(key); r = { at: now, count: 0 }; this.windows.set(key, r); }
        r.count++;
        assert(r.count <= max, 'request_rate_limit', 429);
    }
    /** True when the key has already used `max` requests in this window; counts nothing. */
    exhausted(key: string, max: number, now = Date.now()) { return (this.current(key, now)?.count ?? 0) >= max; }
}
const plain = (address: string) => { const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address); return v4 ? v4[1]! : address; };
/** Parses TRUSTED_PROXIES: comma-separated IP addresses or CIDR ranges of reverse proxies in front of the app. */
export function parseTrustedProxies(value: string | undefined): string[] {
    const entries = (value ?? '').split(',').map(v => v.trim()).filter(Boolean);
    for (const entry of entries) {
        const [address, prefix, extra] = entry.split('/');
        const family = isIP(address ?? '');
        assert(family && extra === undefined && (prefix === undefined || /^\d{1,3}$/.test(prefix) && Number(prefix) <= (family === 4 ? 32 : 128)), 'invalid_TRUSTED_PROXIES');
    }
    return entries;
}
export function trustedProxyList(entries: readonly string[]): BlockList | null {
    if (!entries.length) return null;
    const list = new BlockList();
    for (const entry of entries) {
        const [address, prefix] = entry.split('/') as [string, string | undefined];
        const ip = plain(address), type = isIP(ip) === 6 ? 'ipv6' : 'ipv4';
        if (prefix === undefined) list.addAddress(ip, type);
        else list.addSubnet(ip, Number(prefix), type);
    }
    return list;
}
/**
 * The address rate limits are keyed on. Without trusted proxies it is the socket peer, as before.
 * With them, X-Forwarded-For is read right to left and each hop appended by a trusted proxy is
 * replaced by the address that proxy saw; entries a client wrote itself are never reached.
 */
export function clientAddress(req: IncomingMessage, trusted: BlockList | null): string {
    let address = plain(req.socket.remoteAddress ?? '');
    if (!trusted) return address;
    const hops = String(req.headers['x-forwarded-for'] ?? '').split(',').map(v => v.trim()).filter(Boolean);
    const isTrusted = (ip: string) => isIP(ip) !== 0 && trusted.check(ip, isIP(ip) === 6 ? 'ipv6' : 'ipv4');
    while (isTrusted(address) && hops.length) {
        const next = plain(hops.pop()!);
        if (!isIP(next)) break;
        address = next;
    }
    return address;
}
