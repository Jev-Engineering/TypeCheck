import {
    DATA_USE_CHOICES,
    DATA_USE_CONSENT_KEYS,
    DATA_USE_NOTICE_VERSION,
    dataUseChoices,
    dataUseGranted,
    isDataUseNotice,
    sameDataUse,
} from '../shared/data-use.js';
import { assert, bool, number, object, onlyKeys, type Authority, type Settings } from '../shared/domain.js';
import type { Services } from './services.js';

// Narrower than canManageServer on purpose: Manage Server and role grants cannot decide data use.
export function requireOwnerOrAdministrator(a: Pick<Authority, 'owner' | 'administrator'>) {
    assert(a.owner === true || a.administrator === true, 'owner_or_administrator_required', 403);
}

/**
 * The only writer of the optional data-use choices. Turning a choice on requires the notice the
 * client displayed to be the current one. Turning it off never does, so a page left open across a
 * notice update can still withdraw. Settings and receipt commit together or not at all.
 */
export async function saveDataUse(services: Services, guild: string, actor: string, body: Record<string, unknown>): Promise<void> {
    onlyKeys(body, ['value', 'revision', 'noticeVersion']);
    const requested = object(body.value);
    assert(
        Object.keys(requested).every(key => (DATA_USE_CONSENT_KEYS as readonly string[]).includes(key)),
        'data_use_choices_save_separately',
    );
    const wanted = DATA_USE_CHOICES
        .filter(choice => Object.hasOwn(requested, choice.consent))
        .map(choice => ({ ...choice, on: bool(requested[choice.consent]) }));
    const revision = number(body.revision, 1, 1e9, true);
    const noticeVersion = body.noticeVersion;
    // The request's own authority check ran before its body arrived. Ask Discord again, outside the guild lock.
    requireOwnerOrAdministrator(await services.authority(guild, actor));
    await services.store.withGuild(guild, async (tx) => {
        const old = await tx.getSettings(guild);
        assert(old.revision === revision, 'revision_conflict', 409);
        assert(isDataUseNotice(noticeVersion), 'data_use_notice_conflict', 409);
        const next: Settings = { ...old.value, ...dataUseChoices(old.value) };
        for (const { consent, notice, on } of wanted) {
            if (on && dataUseGranted(old.value, consent))
                continue;
            assert(!on || noticeVersion === DATA_USE_NOTICE_VERSION, 'data_use_notice_conflict', 409);
            next[consent] = on;
            next[notice] = on ? noticeVersion : null;
        }
        if (sameDataUse(old.value, next))
            return;
        await tx.putSettings(guild, next, revision);
        await services.audit(guild, actor, 'data_use.consent_updated', 'settings', {
            noticeVersion,
            previous: dataUseChoices(old.value),
            current: dataUseChoices(next),
        }, tx);
    });
}
