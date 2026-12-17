import { createHash, randomUUID } from 'node:crypto';
import { AppError } from '../shared/domain.js';
import type { DurableStore } from './durable.js';
export class Deferred extends AppError {
    constructor(readonly until: number, code = 'rate_limit_deferred') { super(code, 503); }
}
export const scopeHash = (value: string) => createHash('sha256').update(value).digest('hex');
// No provider wait is honored beyond a day (the Jev daily budget resets within 24 h).
export const MAX_DEFER_MS = 86400000;
// Used when a provider gives an unusable wait (NaN/Infinity): pause briefly, never forever.
export const UNKNOWN_DEFER_MS = 60000;
// Earlier releases wrote this sentinel for 401/403 and NaN waits; it never expired.
const LEGACY_FOREVER = 8640000000000000;
export function boundedUntil(until: number, now = Date.now()): number {
    return Math.ceil(Math.min(now + MAX_DEFER_MS, Number.isFinite(until) ? until : now + UNKNOWN_DEFER_MS));
}
export function retryAt(headers: Headers, bodySeconds?: unknown, now = Date.now(), fallback = 1000): number {
    const h = headers.get('retry-after');
    const seconds = h !== null && h.trim() !== '' ? Number(h) : NaN;
    const date = h && !Number.isFinite(seconds) ? Date.parse(h) : NaN;
    const ms = Number(headers.get('retry-after-ms'));
    const body = typeof bodySeconds === 'number' && Number.isFinite(bodySeconds) ? bodySeconds * 1000 : 0;
    return boundedUntil(now + Math.max(fallback, Number.isFinite(ms)?ms:0, Number.isFinite(seconds) ? seconds * 1000 : 0, Number.isFinite(date) ? date - now : 0, body), now);
}
export class Throttle {
    constructor(readonly store: DurableStore, readonly now = Date.now) {}
    private initial(key: string) { return {id:'rate:'+key,guild:null,kind:'rate',due:0,data:{}}; }
    // Repairs rows written before waits were bounded: the legacy sentinel expires, other
    // out-of-range values are clamped to the maximum wait.
    private repair(r: {due: number}, now: number) { if(r.due>=LEGACY_FOREVER) r.due=0; else if(r.due>now+MAX_DEFER_MS) r.due=now+MAX_DEFER_MS; }
    async check(key: string) {
        const row = await this.store.get('rate:'+key), now = this.now();
        if (!row || row.due <= now) return;
        const due = row.due > now + MAX_DEFER_MS ? await this.store.change(row.id,row,r=>{this.repair(r,now);return r.due;}) : row.due;
        if (due > now) throw new Deferred(due);
    }
    async delay(key: string, until: number) { const row=this.initial(key), now=this.now(); await this.store.change(row.id,row,r=>{this.repair(r,now);r.due=Math.max(r.due,boundedUntil(until,now));}); }
    async clear(key: string) { const row=this.initial(key); await this.store.change(row.id,row,r=>{r.due=0;r.data.failures=0;}); }
    async enter(key: string, spacing: number, lease = 30000) {
        const row = this.initial(key), now = this.now(), owner=randomUUID();
        const until = await this.store.change(row.id,row,r=>{
            this.repair(r,now);
            if(r.due>now) return r.due;
            // A busy slot may finish quickly. Recheck on a bounded later turn rather
            // than delaying live work for the full crash-recovery lease duration.
            if((r.data.lease??0)>now) return Math.min(r.data.lease,now+250);
            r.data.owner=owner; r.data.lease=now+lease; r.due=now+spacing; return 0;
        });
        if(until) throw new Deferred(until);
        return async () => { await this.store.change(row.id,row,r=>{if(r.data.owner===owner)r.data.lease=0;}); };
    }
    // Shared pacing without a lease: reserve the next start slot `spacing` ms after the
    // previous one and return how long to wait for it. Nothing is held during the request.
    // A slot further away than `maxWait` is not reserved; the caller is deferred instead.
    async pace(key: string, spacing: number, maxWait: number) {
        const row = this.initial(key), now = this.now();
        const wait = await this.store.change(row.id,row,r=>{
            this.repair(r,now);
            const slot=Math.max(now,r.due);
            if(slot-now>maxWait) return -slot;
            r.due=slot+spacing; return slot-now;
        });
        if(wait<0) throw new Deferred(-wait);
        return wait;
    }
    async backoff(key: string) {
        const row=this.initial(key);
        return this.store.change(row.id,row,r=>{r.data.failures=Math.min(8,(r.data.failures??0)+1);return 500*2**(r.data.failures-1)+Math.floor(Math.random()*250);});
    }
    async healthy(key: string) { const row=this.initial(key); await this.store.change(row.id,row,r=>{r.data.failures=0;}); }
    async bucket(route: string) { return (await this.store.get('bucket:'+route))?.data.key as string | undefined; }
    async bind(route: string, key: string) { const id='bucket:'+route; await this.store.change(id,{id,guild:null,kind:'bucket',due:0,data:{}},r=>{r.data.key=key;}); }
}
