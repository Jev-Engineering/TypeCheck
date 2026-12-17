import { createHash, randomUUID } from 'node:crypto';
import { AppError } from '../shared/domain.js';
import type { DurableStore } from './durable.js';
export const MAX_THROTTLE_DELAY_MS = 60 * 60000;
const FALLBACK_THROTTLE_DELAY_MS = 60000;
const MAX_PACE_WAIT_MS = 2000;
export class Deferred extends AppError {
    constructor(readonly until: number, code = 'rate_limit_deferred') { super(code, 503); }
}
export const scopeHash = (value: string) => createHash('sha256').update(value).digest('hex');
export function retryAt(headers: Headers, bodySeconds?: unknown, now = Date.now(), fallback = 1000): number {
    const base = Number.isFinite(now) ? now : Date.now();
    const safeFallback = Number.isFinite(fallback) && fallback >= 0 ? fallback : 1000;
    const h = headers.get('retry-after');
    const seconds = h !== null && h.trim() !== '' ? Number(h) : NaN;
    const date = h && !Number.isFinite(seconds) ? Date.parse(h) : NaN;
    const msHeader = headers.get('retry-after-ms');
    const ms = msHeader !== null && msHeader.trim() !== '' ? Number(msHeader) : NaN;
    const body = typeof bodySeconds === 'number' && Number.isFinite(bodySeconds) && bodySeconds > 0 ? bodySeconds * 1000 : 0;
    const delayMs = Math.min(
        MAX_THROTTLE_DELAY_MS,
        Math.max(
            safeFallback,
            Number.isFinite(ms) ? ms : 0,
            Number.isFinite(seconds) ? seconds * 1000 : 0,
            Number.isFinite(date) ? date - base : 0,
            body
        )
    );
    return Math.ceil(base + delayMs);
}
export class Throttle {
    constructor(readonly store: DurableStore, readonly now = Date.now) {}
    private initial(key: string) { return {id:'rate:'+key,guild:null,kind:'rate',due:0,data:{}}; }
    async check(key: string) {
        const row = await this.store.get('rate:'+key);
        if (!row) return;
        const now = this.now(), maxDue = now + MAX_THROTTLE_DELAY_MS;
        if (!Number.isFinite(row.due) || row.due > maxDue) {
            await this.store.change(row.id, this.initial(key), r => {
                if (!Number.isFinite(r.due) || r.due > maxDue) r.due = 0;
            });
            return;
        }
        if (row.due > now) throw new Deferred(row.due);
    }
    async delay(key: string, until: number) {
        const row = this.initial(key), now = this.now();
        const maxDue = now + MAX_THROTTLE_DELAY_MS;
        const target = Math.ceil(Math.min(maxDue, Number.isFinite(until) ? until : now + FALLBACK_THROTTLE_DELAY_MS));
        await this.store.change(row.id, row, r => {
            const existing = Number.isFinite(r.due) && r.due <= maxDue ? r.due : 0;
            r.due = Math.max(0, existing, target);
        });
    }
    async clear(key: string): Promise<void> {
        const row = this.initial(key);
        await this.store.change(row.id, row, r => {
            r.due = 0;
            r.data.failures = 0;
        });
    }
    async pace(key: string, spacingMs: number): Promise<void> {
        const spacing = Number.isFinite(spacingMs) && spacingMs > 0 ? spacingMs : 0;
        const row = this.initial(key), now = this.now();
        const maxDue = now + MAX_THROTTLE_DELAY_MS;
        const { slot, admitted } = await this.store.change(row.id, row, r => {
            const existing = Number.isFinite(r.due) && r.due <= maxDue ? r.due : 0;
            if (!Number.isFinite(r.due) || r.due > maxDue) r.due = 0;
            const next = Math.max(now, existing);
            if (next - now > MAX_PACE_WAIT_MS) return { slot: next, admitted: false };
            r.due = Math.ceil(Math.min(maxDue, next + spacing));
            return { slot: next, admitted: true };
        });
        if (!admitted) throw new Deferred(slot);
        const wait = Math.min(MAX_PACE_WAIT_MS, slot - this.now());
        if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
    }
    async enter(key: string, spacing: number, lease = 30000) {
        const row = this.initial(key), now = this.now(), owner=randomUUID();
        const maxDue = now + MAX_THROTTLE_DELAY_MS;
        const until = await this.store.change(row.id,row,r=>{
            if(!Number.isFinite(r.due) || r.due > maxDue) r.due = 0;
            if(r.due>now) return r.due;
            // A busy slot may finish quickly. Recheck on a bounded later turn rather
            // than delaying live work for the full crash-recovery lease duration.
            if((r.data.lease??0)>now) return Math.min(r.data.lease,now+250);
            r.data.owner=owner; r.data.lease=now+lease; r.due=now+spacing; return 0;
        });
        if(until) throw new Deferred(until);
        return async () => { await this.store.change(row.id,row,r=>{if(r.data.owner===owner)r.data.lease=0;}); };
    }
    async backoff(key: string) {
        const row=this.initial(key);
        return this.store.change(row.id,row,r=>{r.data.failures=Math.min(8,(r.data.failures??0)+1);return 500*2**(r.data.failures-1)+Math.floor(Math.random()*250);});
    }
    async healthy(key: string) { const row=this.initial(key); await this.store.change(row.id,row,r=>{r.data.failures=0;}); }
    async bucket(route: string) { return (await this.store.get('bucket:'+route))?.data.key as string | undefined; }
    async bind(route: string, key: string) { const id='bucket:'+route; await this.store.change(id,{id,guild:null,kind:'bucket',due:0,data:{}},r=>{r.data.key=key;}); }
}
