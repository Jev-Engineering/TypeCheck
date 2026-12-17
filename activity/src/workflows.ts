// Pure helpers for the Activity's management forms. No DOM, so they run in the unit tests.
import { ACTIONS, type Action, type Capability } from '../../shared/domain.js';
import type { ScanStatus } from '../../shared/historical.js';

const DAY = 86400000;

/** Parses "identifier | yes/no question" lines. Blank lines are ignored; a line without both parts is an error. */
export function parseSupporting(text: string): { id: string; question: string }[] {
    const items: { id: string; question: string }[] = [];
    for (const [index, raw] of text.split(/\r?\n/).entries()) {
        const line = raw.trim();
        if (!line) continue;
        const split = line.indexOf('|');
        const id = split < 0 ? '' : line.slice(0, split).trim(), question = split < 0 ? '' : line.slice(split + 1).trim();
        if (!id || !question) throw new Error(`Supporting predicate line ${index + 1} needs an identifier, a | separator and a yes/no question.`);
        items.push({ id, question });
    }
    return items;
}

/**
 * Actions a rule editor may offer. The rule's current action is always kept, so opening a rule
 * never silently changes it; the server still checks every capability on save.
 */
export function availableActions(can: (capability: Capability) => boolean, current?: Action): Action[] {
    if (!can('actions.change')) return [current ?? 'none'];
    return ACTIONS.filter(action => action === current
        || (action !== 'timeout' || can('timeouts.configure'))
        && (action !== 'kick' || can('kick.enable'))
        && (action !== 'ban' || can('ban.enable')));
}

/** How the other rule controls follow the chosen action (the same checks parseRule applies). */
export function actionConstraints(action: string) {
    return {
        deleteAllowed: !['none', 'review'].includes(action),
        verificationLocked: action === 'kick' || action === 'ban',
        timeout: action === 'timeout'
    };
}

/** Converts a datetime-local value to ISO; empty means no bound. */
export function localDateTime(value: string, label: string): string | null {
    if (!value) return null;
    const time = Date.parse(value);
    if (!Number.isFinite(time)) throw new Error(`${label} is not a valid date and time.`);
    return new Date(time).toISOString();
}

/** Controls that can still change a scan. Terminal scans offer none. */
export function scanActions(status: ScanStatus): ('pause' | 'resume' | 'cancel')[] {
    if (status === 'running' || status === 'throttled') return ['pause', 'cancel'];
    if (status === 'paused' || status === 'budget_paused') return ['resume', 'cancel'];
    return [];
}

/**
 * Date ranges for a scan's usage report, in the order to try. Analytics accepts at most the last
 * 90 UTC days ending tomorrow (server time). The second range covers a client clock that is
 * already on the next UTC day.
 */
export function scanUsageRanges(createdAt: string, now = Date.now()) {
    const created = createdAt.slice(0, 10);
    return [1, 0].map(offset => {
        const endTime = Date.parse(new Date(now).toISOString().slice(0, 10)) + offset * DAY;
        const earliest = new Date(endTime - 90 * DAY).toISOString().slice(0, 10), end = new Date(endTime).toISOString().slice(0, 10);
        return { start: created < earliest ? earliest : created, end, clamped: created < earliest };
    });
}

/** Members without server management cannot edit grants for their own roles or @everyone (the server enforces the same rule). */
export function canEditGrant(admin: boolean, ownRoles: readonly string[], roleId: string, guildId: string) {
    return admin || roleId !== guildId && !ownRoles.includes(roleId);
}

/** Highest Discord role first, as Discord lists them. */
export function sortRoles<T extends { position?: number; name: string }>(roles: readonly T[]): T[] {
    return [...roles].sort((a, b) => (b.position ?? 0) - (a.position ?? 0) || a.name.localeCompare(b.name));
}

/** Labels for image-analysis definition fields; keys are the stored camelCase names. */
export const DEFINITION_LABELS: Record<string, string> = {
    question: 'Yes/no question', positive: 'Positive criteria', negative: 'Negative criteria and counterexamples',
    exceptions: 'Exceptions', contextRequirements: 'Context requirements'
};

/** Summary of a sequential batch that may stop part-way. */
export function batchMessage(done: number, total: number, noun: string, failure?: { name: string; error: unknown }) {
    const head = `${done} of ${total} ${noun}.`;
    if (!failure) return head;
    const reason = failure.error instanceof Error ? failure.error.message.replaceAll('_', ' ') : 'Request failed';
    return `${head} Stopped at ${failure.name}: ${reason}. The remaining items were not processed.`;
}
