import { safeError, errorCause } from './security.js';
export interface ShutdownParts {
    http: { close(callback?: (error?: Error) => void): unknown; closeIdleConnections?(): void };
    leadership: { stop(): Promise<void> };
    // Background work that still uses the pool (maintenance, starter-reference copies).
    pending(): (Promise<unknown> | null | undefined)[];
    pool: { end(): Promise<void> };
    report(code: string, cause?: string): void;
}
// Stops taking requests, lets in-flight requests, the worker and background work finish,
// and only then closes the pool. Returns false when any step failed (each failure is reported).
export async function gracefulShutdown(parts: ShutdownParts): Promise<boolean> {
    let clean = true;
    const failed = (step: string) => (e: unknown) => { clean = false; parts.report(step + ':' + safeError(e), errorCause(e)); };
    const closed = new Promise<void>((resolve, reject) => {
        try { parts.http.close(e => e ? reject(e) : resolve()); }
        catch (e) { reject(e); }
    }).catch(failed('http_close'));
    // Keep-alive sockets with no request in flight would otherwise hold close() open.
    try { parts.http.closeIdleConnections?.(); } catch (e) { failed('http_close')(e); }
    await Promise.all([closed, parts.leadership.stop().catch(failed('leadership_stop'))]);
    for (const result of await Promise.allSettled(parts.pending().filter(p => p)))
        if (result.status === 'rejected') failed('background_work')(result.reason);
    await parts.pool.end().catch(failed('pool_end'));
    return clean;
}
