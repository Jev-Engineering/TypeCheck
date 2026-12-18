import { ONBOARDING_NOTICE, ONBOARDING_PRESETS } from '../../shared/onboarding.js';
import { TEXT_STARTERS } from '../../shared/text-starters.js';
import {
    AUTH_BODY,
    ONBOARDING_BODY,
    jsonBody,
    requireManager,
    type GuildContext,
    type Reply,
} from './context.js';

export async function handleOnboardingRoutes(ctx: GuildContext): Promise<Reply | null> {
    const { req, url, method, route, guild, authority, sessionHash, runtime } = ctx;
    if (!route.startsWith('onboarding/'))
        return null;

    requireManager(authority);
    const { onboarding } = runtime;

    if (route === 'onboarding/context' && method === 'GET') {
        return { body: await onboarding.context(guild, authority.userId, authority) };
    }
    if (route === 'onboarding/inventory' && method === 'GET') {
        const offset = Number(url.searchParams.get('offset') ?? 0);
        return { body: await onboarding.inventory(guild, authority.userId, offset, authority) };
    }
    if (route === 'onboarding/starters' && method === 'GET') {
        return {
            body: {
                presets: ONBOARDING_PRESETS,
                textStarters: TEXT_STARTERS,
                notice: ONBOARDING_NOTICE,
            },
        };
    }
    if (route === 'onboarding/plans' && method === 'POST') {
        const body = await jsonBody(req, ONBOARDING_BODY);
        return { body: await onboarding.plan(guild, authority.userId, sessionHash, body, authority) };
    }
    if (['onboarding/plan', 'onboarding/accept', 'onboarding/apply'].includes(route) && method === 'POST') {
        const action = route === 'onboarding/plan'
            ? 'inspect'
            : route === 'onboarding/accept'
                ? 'accept'
                : 'apply';
        const body = await jsonBody(req, AUTH_BODY);
        return { body: await onboarding.transition(guild, authority.userId, sessionHash, body, action, authority) };
    }

    return null;
}
