// Keep OAuth credentials only in memory for the current Activity instance.
export class HttpError extends Error {
    constructor(message: string, readonly status: number, readonly reference = '') { super(message); }
}

export const AUTH_REVOCATION_403_CODES: ReadonlySet<string> = new Set([
    'server_management_required',
    'no_delegated_access',
    'not_a_guild_member',
    'discord_membership_mismatch',
    'cross_guild_access_denied',
    'origin_denied',
    'origin_required',
    'browser_origin_required',
]);

export function isAuthRevocationError(error: unknown): boolean {
    if (error instanceof HttpError) {
        return error.status === 401
            || (error.status === 403 && AUTH_REVOCATION_403_CODES.has(error.message));
    }
    if (error && typeof error === 'object' && 'status' in error) {
        const status = Number((error as { status: unknown }).status);
        const message = 'message' in error && typeof (error as { message: unknown }).message === 'string'
            ? (error as { message: string }).message
            : '';
        return status === 401 || (status === 403 && AUTH_REVOCATION_403_CODES.has(message));
    }
    return false;
}

export function isAbortError(error: unknown): boolean {
    if (!error || typeof error !== 'object') {
        return false;
    }
    const name = 'name' in error ? (error as { name: unknown }).name : undefined;
    return name === 'AbortError';
}

export function validateAuthorizeUrl(value: unknown): string {
    if (typeof value !== 'string' || !value) {
        throw new Error('Invalid Discord authorization URL');
    }
    let parsed: URL;
    try {
        parsed = new URL(value);
    } catch {
        throw new Error('Invalid Discord authorization URL');
    }
    const validPath =
        parsed.pathname === '/oauth2/authorize' || parsed.pathname === '/api/oauth2/authorize';
    if (
        parsed.protocol !== 'https:' ||
        parsed.origin !== 'https://discord.com' ||
        !validPath ||
        parsed.username ||
        parsed.password
    ) {
        throw new Error('Invalid Discord authorization URL');
    }
    return parsed.href;
}

export async function apiResponse<T = any>(response: Response): Promise<T> {
    const reference = (value: unknown) => typeof value === 'string' && /^[a-zA-Z0-9-]{1,80}$/.test(value) ? value : '';
    const headerReference = reference(response.headers.get('x-request-id')) || reference(response.headers.get('cf-ray'));
    let data: unknown;
    try { data = await response.json(); }
    catch { throw new HttpError('The server returned an unreadable response', response.status, headerReference); }
    if (!response.ok) {
        const error = data && typeof data === 'object' && 'error' in data ? data.error : undefined;
        const bodyReference = data && typeof data === 'object' && 'requestId' in data ? reference(data.requestId) : '';
        throw new HttpError(typeof error === 'string' ? error : 'Request failed', response.status, bodyReference || headerReference);
    }
    return data as T;
}
// Bot permissions requested at install: monitoring, warnings and the delete/timeout/kick/ban actions the bot checks for.
export const INSTALL_PERMISSIONS = '1374389611526';
export function installUrl(clientId: string, guildId?: string) {
    const url = new URL('https://discord.com/oauth2/authorize');
    url.search = new URLSearchParams({ client_id: clientId, scope: 'bot applications.commands', permissions: INSTALL_PERMISSIONS, integration_type: '0', ...(guildId ? { guild_id: guildId, disable_guild_select: 'true' } : {}) }).toString();
    return url.href;
}
export class BotNotInServerError extends Error {}
export function connectionError(stage: string, error: unknown): Error {
    if (error instanceof HttpError && error.status === 409 && error.message === 'bot_not_in_server')
        return new BotNotInServerError('The TypeCheck bot is not in this server yet. Connect in Discord only signs you in; it cannot add the bot. A member with Manage Server needs to click Add TypeCheck to this server, keep this server selected and authorize. Then click Connect in Discord.');
    if (error instanceof HttpError && error.status === 403 && error.message === 'no_delegated_access')
        return new Error('You need permission to use TypeCheck in this server. Ask a server owner or member with Manage Server to open TypeCheck → Permissions and grant access to your Discord role, then click Connect in Discord. Server owners and members with Administrator or Manage Server have access automatically.');
    const detail = error instanceof HttpError ? ` (HTTP ${error.status}: ${error.message}${error.reference ? `; reference ${error.reference}` : ''})` :
        error && typeof error === 'object' && 'code' in error && typeof error.code === 'number' ? ` (Discord code ${error.code})` : '';
    if (error instanceof HttpError && error.status >= 500)
        return new Error(`TypeCheck could not complete sign-in because its server or an upstream service returned an error. Click Connect in Discord to retry. If it continues, share this error with TypeCheck support. ${stage}${detail}.`);
    if (error instanceof HttpError)
        return new Error(`${stage} failed${detail}. Click Connect in Discord to retry. If it continues, report this error to the TypeCheck administrator.`);
    if (error instanceof TypeError || error instanceof SyntaxError)
        return new Error(`${stage} failed: the TypeCheck server could not be reached or returned an unreadable response. Click Connect in Discord to retry. If it continues, report this error to the TypeCheck administrator.`);
    const action = stage === 'Discord authorization' || stage === 'Discord authentication'
        ? 'Click Connect in Discord to retry. If it continues, close and reopen the Activity.'
        : 'Click Connect in Discord to retry. If it continues, report this error to the TypeCheck administrator.';
    return new Error(`Could not connect to TypeCheck. ${action} (${stage} failed${detail}.)`);
}
export function serializeConnection<T>(run: () => Promise<T>): () => Promise<T> {
    let pending: Promise<T> | undefined;
    return () => pending ??= Promise.resolve().then(run).finally(() => { pending = undefined; });
}

export type ActivityAuth<T> = (() => Promise<T>) & {
    clear(): void;
};

export function activityAuth<T>(options: {
    start(): Promise<string>;
    authorize(nonce: string): Promise<string>;
    exchange(code: string, nonce: string): Promise<T>;
    renew(accessToken: string, nonce: string): Promise<T>;
    authenticate(auth: T): Promise<void>;
    accessToken(auth: T): string;
}): ActivityAuth<T> {
    let accessToken = '';
    let generation = 0;
    const run = serializeConnection(async () => {
        const attempt = generation;
        const stage = async <V>(name: string, fn: () => Promise<V>) => { try { return await fn(); } catch (error) { throw connectionError(name, error); } };
        if (accessToken) {
            const tokenToRenew = accessToken;
            const nonce = await stage('Session renewal setup', options.start);
            try {
                if (attempt !== generation) {
                    throw new HttpError('session_changed', 401);
                }
                return await options.renew(tokenToRenew, nonce);
            }
            catch (error) {
                if (!(error instanceof HttpError) || error.status !== 401) throw connectionError('Session renewal', error);
                if (attempt === generation) {
                    accessToken = '';
                } else {
                    throw connectionError('Session renewal', error);
                }
            }
        }
        // A failed renewal consumed its nonce. Never replay a code or nonce.
        const nonce = await stage('Authorization setup', options.start);
        const code = await stage('Discord authorization', () => options.authorize(nonce));
        const auth = await stage('Authorization code exchange', () => options.exchange(code, nonce));
        await stage('Discord authentication', () => options.authenticate(auth));
        const nextToken = options.accessToken(auth);
        if (attempt === generation) {
            accessToken = nextToken;
        }
        return auth;
    });
    const fn = run as ActivityAuth<T>;
    fn.clear = () => {
        generation++;
        accessToken = '';
    };
    return fn;
}
