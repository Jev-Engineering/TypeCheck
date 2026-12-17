import { safeError, errorCause } from './security.js';
export interface ShutdownParts {
    http: { close(callback?: (error?: Error) => void): unknown; closeIdleConnections?(): void; closeAllConnections?(): void };
    leadership: { stop(): Promise<void> };
    // Background work that still uses the pool (maintenance, starter-reference copies).
    pending(): (Promise<unknown> | null | undefined)[];
    pool: { end(): Promise<void> };
    report(code: string, cause?: string): void;
    // How long in-flight requests get before their connections are closed (default 10 s, well
    // inside the 30 s hard stop, so a slow request cannot keep the pool from closing).
    graceMs?: number;
}
// Stops taking requests, lets in-flight requests (for up to graceMs), the worker and background
// work finish, and only then closes the pool. Returns false when any step failed (each failure is reported).
export async function gracefulShutdown(parts: ShutdownParts): Promise<boolean> {
    let clean = true;
    const failed = (step: string) => (e: unknown) => { clean = false; parts.report(step + ':' + safeError(e), errorCause(e)); };
    const closed = new Promise<void>((resolve, reject) => {
        try { parts.http.close(e => e ? reject(e) : resolve()); }
        catch (e) { reject(e); }
    }).catch(failed('http_close'));
    // Keep-alive sockets with no request in flight would otherwise hold close() open.
    try { parts.http.closeIdleConnections?.(); } catch (e) { failed('http_close')(e); }
    // A request still running after the grace period is cut off, so close() can settle.
    const grace = setTimeout(() => { try { parts.http.closeAllConnections?.(); } catch (e) { failed('http_close')(e); } }, parts.graceMs ?? 10000);
    await Promise.all([closed.finally(() => clearTimeout(grace)), parts.leadership.stop().catch(failed('leadership_stop'))]);
    for (const result of await Promise.allSettled(parts.pending().filter(p => p)))
        if (result.status === 'rejected') failed('background_work')(result.reason);
    await parts.pool.end().catch(failed('pool_end'));
    return clean;
}
