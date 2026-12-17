import { access, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { assert, baseRecord, type Group, type ReferenceImage } from '../shared/domain.js';
import { normalize, type NormalizedImage } from './images.js';
import type { Services } from './services.js';
import type { Store } from './store.js';

async function objectExists(objects: Services['objects'], key: string): Promise<boolean> {
    if (typeof objects.root !== 'string' || !objects.root || !/^[0-9]{6,22}\/[0-9a-f]{64}\.jpg$/.test(key))
        return false;
    try { await access(resolve(objects.root, key)); return true; } catch { return false; }
}

async function isPristine(store: Store, guild: string) {
    const settings = await store.getSettings(guild);
    if (settings.revision !== 1 || (await store.all('images', guild)).length ||
        (await store.all('groups', guild)).length || (await store.all('rules', guild)).length) return null;
    return settings;
}

// Only pristine guilds are initialized. Advancing settings revision atomically
// makes deletion permanent and serializes concurrent first sign-ins across replicas.
export async function seedStarterReferences(services: Services, guild: string, root: string) {
    if (!(await isPristine(services.store, guild))) return;
    const directory = resolve(root, 'data/scams');
    const manifest = JSON.parse(await readFile(resolve(directory, 'manifest.json'), 'utf8')) as {
        images: { file: string; sha256: string; bytes: number }[];
    };
    assert(manifest.images.length === 33, 'invalid_starter_manifest');
    const prepared: { entry: { file: string; sha256: string; bytes: number }; image: NormalizedImage; objectKey: string }[] = [];
    const createdKeys = new Set<string>();
    const cleanup = async () => {
        if (!createdKeys.size) return;
        let referenced: Set<string>;
        try {
            referenced = new Set((await services.store.all<ReferenceImage>('images', guild)).map(i => i.objectKey));
        } catch {
            // Never unlink blindly when live references cannot be confirmed (e.g. ambiguous COMMIT drop);
            // 24h objects.collect() GC safely reclaims true orphans.
            return;
        }
        for (const key of createdKeys)
            if (!referenced.has(key))
                await services.objects.remove(guild, key).catch(() => { });
    };
    let seeded = false;
    try {
        // Read, normalize, and persist object files outside the guild DB transaction/lock.
        for (const entry of manifest.images) {
            assert(/^images\/scam_[a-z0-9_]+\.(jpg|png)$/.test(entry.file), 'invalid_starter_path');
            const source = await readFile(resolve(directory, entry.file));
            assert(source.length === entry.bytes && createHash('sha256').update(source).digest('hex') === entry.sha256, 'starter_checksum_mismatch');
            const image = await normalize(source);
            const expectedKey = `${guild}/${image.sha256}.jpg`;
            const preExisting = !createdKeys.has(expectedKey) && await objectExists(services.objects, expectedKey);
            const objectKey = await services.objects.put(guild, image);
            if (!preExisting) createdKeys.add(objectKey);
            prepared.push({ entry, image, objectKey });
        }
        seeded = await services.store.withGuild(guild, async tx => {
            const settings = await isPristine(tx, guild);
            if (!settings) return false;
            const group: Group = { ...baseRecord(guild, randomUUID()), name: 'Starter scams (user-reviewed)' };
            await tx.put('groups', group, 0);
            const components: Record<string, string> = { 'scam-references': group.id };
            for (const { entry, image, objectKey } of prepared) {
                const record: ReferenceImage = {
                    ...baseRecord(guild, randomUUID()), name: entry.file.slice(7), groupId: group.id,
                    enabled: true, createdBy: 'system-starter-references',
                    objectKey, sha256: image.sha256,
                    hashVersion: image.hashVersion, bytes: image.bytes.length, width: image.width, height: image.height
                };
                await tx.put('images', record, 0);
                components['reference-' + entry.sha256.slice(0, 32)] = record.id;
            }
            await tx.put('packs', { ...baseRecord(guild, randomUUID()), pack: 'reviewed-scam-references', versions: ['1.0.0'], components }, 0);
            await tx.putSettings(guild, settings.value, settings.revision);
            await services.audit(guild, 'system', 'starter_references.created', group.id,
                { count: manifest.images.length, reviewSource: 'project-owner', reviewedAt: '2026-10-17' }, tx);
            return true;
        });
    } catch (e) {
        await cleanup();
        throw e;
    }
    if (!seeded) await cleanup();
}
