import { AppError, uuid } from '../../shared/domain.js';
import { Historical } from '../historical.js';
import {
    DEFAULT_BODY,
    jsonBody,
    requireManager,
    type GuildContext,
    type Reply,
    type VerifiedHistorical,
} from './context.js';

export async function handleScanRoutes(ctx: GuildContext): Promise<Reply | null> {
    const { req, method, segments, guild, authority, runtime } = ctx;
    if (segments[3] !== 'scans')
        return null;

    requireManager(authority);
    const history: VerifiedHistorical = new Historical(runtime.services);

    if (method === 'GET' && segments.length === 4) {
        return { body: await history.list(guild) };
    }
    if (method === 'POST' && segments.length === 5 && segments[4] === 'preview') {
        const body = await jsonBody(req, DEFAULT_BODY);
        return { body: await history.prepare(guild, authority.userId, body, authority) };
    }
    if (method === 'POST' && segments.length === 4) {
        const body = await jsonBody(req, DEFAULT_BODY);
        return { body: await history.start(guild, authority.userId, body, authority) };
    }
    if (method === 'POST' && segments.length === 6 && uuid(segments[4]) && segments[5]) {
        return { body: await history.control(guild, authority.userId, segments[4].toLowerCase(), segments[5], authority) };
    }

    throw new AppError('route_not_found', 404);
}
