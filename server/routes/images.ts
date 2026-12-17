import { randomUUID } from 'node:crypto';
import {
    assert,
    baseRecord,
    bool,
    number,
    onlyKeys,
    requireCapability,
    text,
    uuid,
    type Group,
    type ReferenceImage,
    type Rule,
} from '../../shared/domain.js';
import { normalize } from '../images.js';
import {
    AUTH_BODY,
    IMAGE_BODY,
    decodeImage,
    evolved,
    jsonBody,
    nullableUUID,
    type GuildContext,
    type Reply,
} from './context.js';

export async function handleImageRoutes(ctx: GuildContext): Promise<Reply | null> {
    const { req, method, segments, route, guild, authority, runtime } = ctx;
    const { services } = runtime;
    const { store } = services;

    if (route === 'groups' && method === 'GET') {
        requireCapability(authority, 'images.view');
        return { body: await store.all<Group>('groups', guild) };
    }

    if (route === 'groups' && method === 'POST') {
        requireCapability(authority, 'images.edit');
        const b = await jsonBody(req, AUTH_BODY);
        onlyKeys(b, ['name']);
        const r: Group = { ...baseRecord(guild, randomUUID()), name: text(b.name) };
        await store.withGuild(guild, async (tx) => {
            assert((await tx.all('groups', guild)).length < 100, 'group_limit');
            await tx.put('groups', r, 0);
            await services.audit(guild, authority.userId, 'group.created', r.id, {}, tx);
        });
        return { status: 201, body: r };
    }

    if (segments[3] === 'groups' && uuid(segments[4]) && segments.length === 5) {
        requireCapability(authority, 'images.edit');
        const id = segments[4].toLowerCase();
        if (method === 'PUT' || method === 'DELETE') {
            const b = await jsonBody(req, AUTH_BODY);
            onlyKeys(b, method === 'PUT' ? ['name', 'revision'] : ['revision']);
            const revision = number(b.revision, 1, 1e9, true);
            return store.withGuild(guild, async (tx) => {
                const old = await tx.get<Group>('groups', guild, id);
                assert(old, 'group_not_found', 404);
                assert(old.revision === revision, 'revision_conflict', 409);
                if (method === 'DELETE') {
                    const inImages = (await tx.all<ReferenceImage>('images', guild)).some(i => i.groupId === id);
                    const inRules = (await tx.all<Rule>('rules', guild)).some(r => r.groupId === id);
                    assert(!inImages && !inRules, 'group_in_use', 409);
                    await tx.remove('groups', guild, id, revision);
                    await services.audit(guild, authority.userId, 'group.removed', id, {}, tx);
                    return { body: { ok: true } };
                }
                const next = evolved(old, { name: text(b.name) });
                await tx.put('groups', next, revision);
                await services.audit(guild, authority.userId, 'group.updated', id, {}, tx);
                return { body: next };
            });
        }
    }

    if (route === 'images' && method === 'GET') {
        requireCapability(authority, 'images.view');
        return { body: await store.all<ReferenceImage>('images', guild) };
    }

    if (segments[3] === 'images' && uuid(segments[4]) && segments[5] === 'content' && segments.length === 6 && method === 'GET') {
        requireCapability(authority, 'images.view');
        const image = await store.get<ReferenceImage>('images', guild, segments[4].toLowerCase());
        assert(image, 'image_not_found', 404);
        return { bytes: await services.objects.get(guild, image.objectKey), type: 'image/jpeg' };
    }

    if (
        (route === 'images' && method === 'POST')
        || (segments[3] === 'images' && uuid(segments[4]) && segments.length === 5 && method === 'PUT')
    ) {
        const creating = method === 'POST';
        requireCapability(authority, creating ? 'images.add' : 'images.edit');
        const b = await jsonBody(req, IMAGE_BODY);
        onlyKeys(
            b,
            creating
                ? ['name', 'groupId', 'enabled', 'base64']
                : ['name', 'groupId', 'enabled', 'base64', 'revision'],
        );
        const name = text(b.name);
        const groupId = nullableUUID(b.groupId);
        const enabled = bool(b.enabled);
        const expectedRevision = creating ? 0 : number(b.revision, 1, 1e9, true);
        const id = creating ? randomUUID() : segments[4]!.toLowerCase();
        const rawImage = b.base64 !== undefined ? decodeImage(b.base64) : null;
        assert(!creating || rawImage, 'image_required');
        if (groupId)
            assert(await store.get('groups', guild, groupId), 'group_not_found', 404);
        const existingImages = await store.all<ReferenceImage>('images', guild);
        const preOld = creating ? null : existingImages.find(i => i.id === id) ?? null;
        assert(creating || preOld, 'image_not_found', 404);
        if (creating)
            assert(existingImages.length < 250, 'reference_image_limit');
        else
            assert(preOld!.revision === expectedRevision, 'revision_conflict', 409);

        const normalized = rawImage ? await normalize(rawImage) : null;
        let objectKey: string | null = null;
        let wroteNewObject = false;
        if (normalized) {
            const candidateKey = `${guild}/${normalized.sha256}.jpg`;
            const alreadyOnDisk = existingImages.some(i => i.objectKey === candidateKey)
                || await services.objects.get(guild, candidateKey).then(() => true, () => false);
            objectKey = await services.objects.put(guild, normalized);
            wroteNewObject = !alreadyOnDisk;
        }
        try {
            return await store.withGuild(guild, async (tx) => {
                if (groupId)
                    assert(await tx.get('groups', guild, groupId), 'group_not_found', 404);
                const old = creating ? null : await tx.get<ReferenceImage>('images', guild, id);
                assert(creating || old, 'image_not_found', 404);
                if (creating)
                    assert((await tx.all('images', guild)).length < 250, 'reference_image_limit');
                else
                    assert(old!.revision === expectedRevision, 'revision_conflict', 409);
                const record: ReferenceImage = {
                    ...(old ?? baseRecord(guild, id)),
                    revision: (old?.revision ?? 0) + 1,
                    updatedAt: new Date().toISOString(),
                    name,
                    groupId,
                    enabled,
                    createdBy: old?.createdBy ?? authority.userId,
                    objectKey: objectKey ?? old!.objectKey,
                    sha256: normalized?.sha256 ?? old!.sha256,
                    hashVersion: normalized ? normalized.hashVersion : old?.hashVersion,
                    bytes: normalized?.bytes.length ?? old!.bytes,
                    width: normalized?.width ?? old!.width,
                    height: normalized?.height ?? old!.height,
                };
                await tx.put('images', record, old?.revision ?? 0);
                await services.audit(
                    guild,
                    authority.userId,
                    creating ? 'image.created' : 'image.updated',
                    id,
                    { sha256: record.sha256 },
                    tx,
                );
                return { status: creating ? 201 : 200, body: record };
            });
        }
        catch (e) {
            if (wroteNewObject && objectKey) {
                const currentImages = await store.all<ReferenceImage>('images', guild).catch(() => null);
                if (currentImages && !currentImages.some(i => i.objectKey === objectKey)) {
                    await services.objects.remove(guild, objectKey).catch(() => { });
                }
            }
            throw e;
        }
    }

    if (segments[3] === 'images' && uuid(segments[4]) && segments.length === 5 && method === 'DELETE') {
        requireCapability(authority, 'images.delete');
        const b = await jsonBody(req, AUTH_BODY);
        onlyKeys(b, ['revision']);
        const id = segments[4].toLowerCase();
        const revision = number(b.revision, 1, 1e9, true);
        await store.withGuild(guild, async (tx) => {
            assert(!(await tx.all<Rule>('rules', guild)).some(r => r.referenceId === id), 'image_used_by_rule', 409);
            await tx.remove('images', guild, id, revision);
            await services.audit(guild, authority.userId, 'image.removed', id, {}, tx);
        });
        return { body: { ok: true } };
    }

    return null;
}
