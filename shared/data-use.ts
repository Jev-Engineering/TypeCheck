import type { Settings } from './domain.js';

/**
 * Version of the optional data-use notice shown in Settings and at /privacy (issue #49).
 * Change it whenever either purpose, or what a choice covers, changes. A permission counts only
 * under the notice it was given for, so a new version turns every earlier permission off until
 * the server's owner or an Administrator gives it again.
 */
export const DATA_USE_NOTICE_VERSION = '2026-12-22.1';

// Each choice is stored with the notice version it was given under (null while it is off).
export const DATA_USE_CHOICES = [
    { consent: 'typesafeReviewConsent', notice: 'typesafeReviewNotice' },
    { consent: 'completeTechTrainingConsent', notice: 'completeTechTrainingNotice' },
] as const;
export type DataUseChoice = typeof DATA_USE_CHOICES[number];
export type DataUseConsentKey = DataUseChoice['consent'];
export type DataUseSettingKey = DataUseConsentKey | DataUseChoice['notice'];

export const DATA_USE_CONSENT_KEYS: readonly DataUseConsentKey[] = DATA_USE_CHOICES.map(c => c.consent);
export const DATA_USE_SETTING_KEYS: readonly DataUseSettingKey[] = DATA_USE_CHOICES.flatMap(c => [c.consent, c.notice]);

type DataUseSettings = Pick<Settings, DataUseSettingKey>;

export function isDataUseNotice(value: unknown): value is string {
    return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}\.\d{1,3}$/.test(value);
}

/** The four stored fields, with fields missing from legacy settings read as off. */
export function dataUseChoices(settings: DataUseSettings): Required<DataUseSettings> {
    return {
        typesafeReviewConsent: settings.typesafeReviewConsent ?? false,
        typesafeReviewNotice: settings.typesafeReviewNotice ?? null,
        completeTechTrainingConsent: settings.completeTechTrainingConsent ?? false,
        completeTechTrainingNotice: settings.completeTechTrainingNotice ?? null,
    };
}

export function sameDataUse(a: DataUseSettings, b: DataUseSettings): boolean {
    const left = dataUseChoices(a), right = dataUseChoices(b);
    return DATA_USE_SETTING_KEYS.every(key => left[key] === right[key]);
}

/** Whether a permission is in force: on, and given under the current notice. Never read the stored boolean alone. */
export function dataUseGranted(settings: DataUseSettings, consent: DataUseConsentKey): boolean {
    const choice = DATA_USE_CHOICES.find(c => c.consent === consent)!;
    return settings[choice.consent] === true && settings[choice.notice] === DATA_USE_NOTICE_VERSION;
}

/** Settings for any writer other than the data-use save itself: the destination's own choices always win. */
export function keepDataUse<T extends Settings>(next: T, current: DataUseSettings): T {
    return { ...next, ...dataUseChoices(current) };
}

export function withoutDataUse<T extends DataUseSettings>(settings: T): Omit<T, DataUseSettingKey> {
    const rest = { ...settings };
    for (const key of DATA_USE_SETTING_KEYS)
        delete rest[key];
    return rest;
}
