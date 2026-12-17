// Session and request-ordering helpers shared by the Activity and the /setup browser dashboard. No DOM access.
import { HttpError } from './connection.js';

// 403 codes meaning the signed-in user no longer has authority here. Other 403s (deployment gates, a message from another
// server, missing bot permissions, protected members) describe one request and must not end the session.
export const AUTH_REVOCATION_CODES: ReadonlySet<string> = new Set([
    'server_management_required', 'no_delegated_access', 'cross_guild_access_denied', 'not_a_guild_member', 'discord_membership_mismatch', 'forbidden'
]);
export function isAuthFailure(error: unknown): boolean {
    if (!(error instanceof HttpError)) return false;
    return error.status === 401 || (error.status === 403 && AUTH_REVOCATION_CODES.has(error.message));
}
// Network errors, rate limits and server errors are worth retrying with the same session.
export function isTransient(error: unknown): boolean {
    if (error instanceof HttpError) return error.status === 429 || error.status >= 500;
    return error instanceof TypeError;
}
export function isAbort(error: unknown): boolean {
    return typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError';
}
// Each call starts a new load, aborts the previous one, and returns a check for whether this load is still the newest.
export function latest() {
    let sequence = 0, controller: AbortController | undefined;
    return () => {
        controller?.abort();
        const own = controller = new AbortController(), id = ++sequence;
        return { signal: own.signal, current: () => id === sequence && !own.signal.aborted };
    };
}
export async function retryTransient<T>(run: () => Promise<T>, attempts = 3, delay = (attempt: number) => new Promise<void>(resolve => setTimeout(resolve, 500 * 2 ** attempt))): Promise<T> {
    for (let attempt = 0; ; attempt++) {
        try { return await run(); }
        catch (error) {
            if (attempt + 1 >= attempts || !isTransient(error)) throw error;
            await delay(attempt);
        }
    }
}
// The browser sign-in redirects only to Discord's own OAuth page.
export function discordAuthorizeUrl(value: unknown): string {
    let url: URL;
    try { url = new URL(String(value)); }
    catch { throw new Error('invalid_authorize_url'); }
    if (url.origin !== 'https://discord.com' || !url.pathname.startsWith('/oauth2/authorize')) throw new Error('invalid_authorize_url');
    return url.href;
}
