import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { assert, baseRecord, type Group, type ReferenceImage } from '../shared/domain.js';
import { normalize, type NormalizedImage } from './images.js';
import type { Services } from './services.js';
import type { Store } from './store.js';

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
    // Read, normalize, and persist object files outside the guild DB transaction/lock. If this attempt
    // fails or loses the race, the files stay for objects.collect(): the winner or a concurrent upload
    // may share them, and an ambiguous COMMIT may already reference them.
    for (const entry of manifest.images) {
        assert(/^images\/scam_[a-z0-9_]+\.(jpg|png)$/.test(entry.file), 'invalid_starter_path');
        const source = await readFile(resolve(directory, entry.file));
        assert(source.length === entry.bytes && createHash('sha256').update(source).digest('hex') === entry.sha256, 'starter_checksum_mismatch');
        const image = await normalize(source);
        prepared.push({ entry, image, objectKey: await services.objects.put(guild, image) });
    }
    await services.store.withGuild(guild, async tx => {
        const settings = await isPristine(tx, guild);
        if (!settings) return;
        for (const { objectKey } of prepared) await services.objects.assertPresent(guild, objectKey);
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
    });
}
