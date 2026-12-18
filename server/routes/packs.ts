import { parseContent } from '../../shared/content.js';
import { AppError, assert, number, onlyKeys, text, uuid } from '../../shared/domain.js';
import { isPackFormat, type ImportOptions } from '../../shared/packs.js';
import { STARTER_PACKS, starterPack } from '../pack-starters.js';
import { Packs, exportPack } from '../packs.js';
import {
    DEFAULT_BODY,
    PACK_BODY,
    jsonBody,
    requireManager,
    type GuildContext,
    type Reply,
    type VerifiedPacks,
} from './context.js';

export async function handlePackRoutes(ctx: GuildContext): Promise<Reply | null> {
    const { req, method, segments, route, guild, authority, runtime } = ctx;
    if (segments[3] !== 'packs')
        return null;

    requireManager(authority);
    const { services, root } = runtime;
    const { store } = services;
    const packs: VerifiedPacks = new Packs(services);

    if (route === 'packs/history' && method === 'GET') {
        return { body: await packs.history(guild, authority.userId, authority) };
    }
    if (route === 'packs/starters' && method === 'GET') {
        return { body: STARTER_PACKS };
    }
    if (segments[4] === 'starter' && segments.length === 6 && method === 'GET') {
        return { body: await starterPack(root, segments[5]!) };
    }
    if (route === 'packs/definitions' && method === 'GET') {
        return { body: await store.all('definitions', guild) };
    }
    if (segments[4] === 'definitions' && segments.length === 6 && uuid(segments[5]) && method === 'PUT') {
        const defId = segments[5].toLowerCase();
        const b = await jsonBody(req, DEFAULT_BODY);
        onlyKeys(b, ['revision', 'name', 'content']);
        const revision = number(b.revision, 1, 1e9, true);
        await store.withGuild(guild, async (tx) => {
            const old = await tx.get('definitions', guild, defId);
            assert(old, 'definition_not_found', 404);
            assert(old.revision === revision, 'revision_conflict', 409);
            await tx.put(
                'definitions',
                {
                    ...old,
                    name: text(b.name),
                    content: parseContent(b.content),
                    revision: old.revision + 1,
                    updatedAt: new Date().toISOString(),
                },
                old.revision,
            );
            await services.audit(guild, authority.userId, 'definition.updated', old.id, {}, tx);
        });
        return { body: { ok: true } };
    }
    if (route === 'packs/export' && method === 'POST') {
        const b = await jsonBody(req, DEFAULT_BODY);
        onlyKeys(b, ['complete', 'components', 'name', 'version', 'format']);
        if (b.format !== undefined) {
            assert(isPackFormat(b.format), 'unsupported_pack_version');
        }
        return { body: await exportPack(services, guild, b, authority.userId) };
    }
    if (route === 'packs/preview' && method === 'POST') {
        const b = await jsonBody(req, PACK_BODY);
        onlyKeys(b, ['pack', 'options', 'token']);
        return {
            body: await packs.preview(guild, authority.userId, b.pack, (b.options ?? {}) as ImportOptions, authority),
        };
    }
    if (route === 'packs/apply' && method === 'POST') {
        const b = await jsonBody(req, PACK_BODY);
        onlyKeys(b, ['pack', 'options', 'token']);
        return {
            body: await packs.apply(
                guild,
                authority.userId,
                b.pack,
                (b.options ?? {}) as ImportOptions,
                text(b.token, 200),
                authority,
            ),
        };
    }

    throw new AppError('route_not_found', 404);
}
