import {
    AppError,
    assert,
    number,
    onlyKeys,
    requireCapability,
    uuid,
    type ModerationEvent,
    type RecordBase,
    type Rule,
} from '../../shared/domain.js';
import { csvCell } from '../security.js';
import { parsePageCursor, parseRecordCursorId, type LogPageQuery } from '../sql-store.js';
import type { Store } from '../store.js';
import {
    AUTH_BODY,
    evolved,
    jsonBody,
    type GuildContext,
    type Reply,
} from './context.js';

const LOG_COLLECTIONS = new Set(['events', 'evaluations', 'audit', 'actions']);

const EXPORT_FIELDS = [
    'createdAt',
    'channelId',
    'userId',
    'messageId',
    'ruleId',
    'intended',
    'actual',
    'reason',
    'reviewStatus',
] as const;
const EXPORT_PAGE_ROWS = 100;
const EXPORT_CURSOR_VERSION = 'events-export-2';
const EXPORT_CURSOR_RE = /^[A-Za-z0-9_-]{1,512}$/;
/** Pages of newer events read after a walk to look for reviews made while it ran. */
const REVIEW_CHECK_PAGES = 100;

/** Work limits of one request, tested after each page. `rows` is exact; one page can overrun `bytes` and `ms`. */
export interface ExportLimits {
    rows: number;
    bytes: number;
    ms: number;
}
/** `GET events/export`: the whole log as one CSV file, or an error. */
export const EXPORT_FILE_LIMITS: ExportLimits = { rows: 100_000, bytes: 32 * 1024 * 1024, ms: 20_000 };
/** `GET events/export?cursor=`: one segment. Smaller, because the CSV travels inside JSON. */
export const EXPORT_SEGMENT_LIMITS: ExportLimits = { rows: 50_000, bytes: 16 * 1024 * 1024, ms: 20_000 };

/**
 * - `complete`: this response alone holds every event.
 * - `more`: events remain; continue from the next cursor.
 * - `last`: the final segment. With every earlier segment it holds every event.
 * - `changed`: the end was reached, but events were reviewed or deleted during the export, or the number sent
 *   differs from the number counted at its start. An event can be missing.
 */
export type ExportStatus = 'complete' | 'more' | 'last' | 'changed';

interface ExportPosition {
    before: string;
    beforeId: string;
}
interface ExportCursor extends ExportPosition {
    /** Newest `updatedAt` seen when the export started. */
    asOf: string;
    /** Events counted when the export started. */
    total: number;
    /** Events sent by every segment before this position. */
    emitted: number;
}

// The cursor is a position, not a permission: every segment is authorized again and reads only its own guild.
// It names the guild so that a cursor carried to another server fails instead of skipping that server's newest rows.
function exportCursorToken(guild: string, c: ExportCursor): string {
    return Buffer.from(JSON.stringify([EXPORT_CURSOR_VERSION, guild, c.before, c.beforeId, c.asOf, c.total, c.emitted])).toString('base64url');
}

function parseExportCursor(token: string, guild: string): ExportCursor {
    assert(EXPORT_CURSOR_RE.test(token), 'invalid_cursor');
    let fields: unknown;
    try {
        fields = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
    }
    catch {
        throw new AppError('invalid_cursor');
    }
    assert(Array.isArray(fields) && fields.length === 7, 'invalid_cursor');
    const [version, owner, before, beforeId, asOf, total, emitted] = fields as unknown[];
    assert([before, beforeId, asOf].every(v => typeof v === 'string' && v.length > 0), 'invalid_cursor');
    assert([total, emitted].every(v => Number.isSafeInteger(v) && (v as number) >= 0), 'invalid_cursor');
    assert(version === EXPORT_CURSOR_VERSION && owner === guild, 'invalid_cursor');
    const cursor = { before, beforeId, asOf, total, emitted } as ExportCursor;
    parsePageCursor({ before: cursor.before, beforeId: cursor.beforeId });
    parsePageCursor({ before: cursor.asOf });
    parseRecordCursorId(cursor.beforeId);
    return cursor;
}

function sortableTime(iso: string): string {
    const [seconds, fraction = ''] = iso.replace(/Z$/, '').split('.');
    return `${seconds}.${fraction.padEnd(6, '0')}`;
}

/** The next position. It must be strictly older, so a store that repeats a cursor fails instead of ending the export early. */
function nextPosition(current: ExportPosition | null, before: string, beforeId: string | null): ExportPosition {
    assert(beforeId, 'export_cursor_stalled', 500);
    if (current) {
        const from = sortableTime(current.before);
        const to = sortableTime(before);
        assert(to < from || (to === from && beforeId < current.beforeId), 'export_cursor_stalled', 500);
    }
    return { before, beforeId };
}

/** Whether an event that existed at `asOf` was reviewed later. Also true when too many new events hide the answer. */
async function reviewedSince(store: Store, guild: string, asOf: number, checkOpen: () => void): Promise<boolean> {
    let position: ExportPosition | null = null;
    for (let n = 0; n < REVIEW_CHECK_PAGES; n++) {
        checkOpen();
        const query: LogPageQuery = { ...position, limit: EXPORT_PAGE_ROWS, countTotal: false };
        const page = await store.pageRecords<ModerationEvent>('events', guild, query);
        if (page.items.some(e => e.revision > 1 && Date.parse(e.updatedAt) > asOf && Date.parse(e.createdAt) <= asOf))
            return true;
        if (!page.nextBefore || Date.parse(page.nextBefore) <= asOf)
            return false;
        position = nextPosition(position, page.nextBefore, page.nextBeforeId);
    }
    return true;
}

/**
 * Reads events newest first, one page at a time, and keeps only their CSV bytes.
 * Nothing is sent before it returns, so a failure is an error response and never a shortened file.
 */
export async function readEventExport(
    store: Store,
    guild: string,
    from: ExportCursor | null,
    limits: ExportLimits,
    options: { wholeOnly?: boolean; closed?: () => boolean } = {},
): Promise<{ csv: Buffer; rows: number; status: ExportStatus; next: ExportCursor | null; total: number }> {
    const checkOpen = () => assert(!options.closed?.(), 'export_cancelled', 499);
    const started = performance.now();
    const chunks = [Buffer.from(EXPORT_FIELDS.map(csvCell).join(','))];
    let bytes = chunks[0]!.length;
    let rows = 0;
    let pages = 0;
    let total = from?.total ?? 0;
    let asOf = from?.asOf ?? '';
    let position: ExportPosition | null = from && { before: from.before, beforeId: from.beforeId };
    for (;;) {
        checkOpen();
        const opening = !from && pages === 0;
        const query: LogPageQuery = {
            ...position,
            limit: Math.min(EXPORT_PAGE_ROWS, limits.rows - rows),
            countTotal: opening,
        };
        const page = await store.pageRecords<ModerationEvent>('events', guild, query);
        pages++;
        if (opening) {
            total = page.totalRetained;
            // Refuse a log that cannot fit before reading all of it.
            assert(!options.wholeOnly || total <= limits.rows, 'export_requires_segments', 413);
            asOf = page.items.reduce((newest, e) => (e.updatedAt > newest ? e.updatedAt : newest), '');
        }
        const chunk = Buffer.from(page.items.map(e => '\r\n' + EXPORT_FIELDS.map(f => csvCell(e[f])).join(',')).join(''));
        chunks.push(chunk);
        bytes += chunk.length;
        rows += page.items.length;
        if (!page.nextBefore)
            break;
        position = nextPosition(position, page.nextBefore, page.nextBeforeId);
        if (rows >= limits.rows || bytes >= limits.bytes || performance.now() - started >= limits.ms) {
            assert(!options.wholeOnly, 'export_requires_segments', 413);
            const next = { ...position, asOf, total, emitted: (from?.emitted ?? 0) + rows };
            return { csv: Buffer.concat(chunks), rows, status: 'more', next, total };
        }
    }
    // Pages follow the database clock and `updatedAt` the application clock, so a review in the same millisecond
    // or under clock skew can escape the time check. The count does not depend on a clock: every event counted at
    // the start must have been sent, and nothing else.
    const consistent = (from?.emitted ?? 0) + rows === total;
    // A single page is one read, so a review cannot move an event past it.
    const changed = !consistent
        || (from !== null || pages > 1) && await reviewedSince(store, guild, Date.parse(asOf), checkOpen);
    return { csv: Buffer.concat(chunks), rows, status: changed ? 'changed' : from ? 'last' : 'complete', next: null, total };
}

export async function handleLogRoutes(ctx: GuildContext): Promise<Reply | null> {
    const { req, res, url, method, segments, route, guild, authority, runtime } = ctx;
    const { services } = runtime;
    const { store } = services;

    if (LOG_COLLECTIONS.has(route) && method === 'GET') {
        requireCapability(authority, 'logs.view');
        const rawQ = (url.searchParams.get('q') ?? '').slice(0, 160);
        const q = rawQ.length > 0 ? rawQ : undefined;
        const before = url.searchParams.get('before') || undefined;
        const beforeId = url.searchParams.get('beforeId') || undefined;
        const rawLimit = url.searchParams.get('limit');
        const limit = rawLimit !== null && rawLimit !== '' ? number(Number(rawLimit), 1, 100, true) : 100;
        const query = {
            ...(before ? { before } : {}),
            ...(beforeId ? { beforeId } : {}),
            ...(q ? { q } : {}),
            limit,
        };
        const page = route === 'actions'
            ? await store.pageActions(guild, query)
            : await store.pageRecords<RecordBase>(route as 'events' | 'evaluations' | 'audit', guild, query);
        return {
            body: {
                items: page.items,
                nextBefore: page.nextBefore,
                nextBeforeId: page.nextBeforeId,
                totalRetained: page.totalRetained,
            },
        };
    }

    if (route === 'events/export' && method === 'GET') {
        requireCapability(authority, 'logs.view');
        requireCapability(authority, 'logs.export');
        for (const key of url.searchParams.keys())
            assert(key === 'cursor' && url.searchParams.getAll(key).length === 1, 'invalid_export_parameter');
        const cursor = url.searchParams.get('cursor');
        const from = cursor !== null && cursor !== 'start' ? parseExportCursor(cursor, guild) : null;
        const part = await readEventExport(store, guild, from, cursor === null ? EXPORT_FILE_LIMITS : EXPORT_SEGMENT_LIMITS, {
            wholeOnly: cursor === null,
            closed: () => res.destroyed || res.closed,
        });
        // The plain CSV has nowhere to carry a warning, so it is sent only when it is complete.
        assert(cursor !== null || part.status === 'complete', 'events_changed_during_export_try_again', 409);
        await services.audit(guild, authority.userId, 'logs.exported', 'events', {
            rows: part.rows,
            status: part.status,
            ...(from ? { after: from.before } : {}),
        });
        if (cursor !== null) {
            return {
                body: {
                    status: part.status,
                    rows: part.rows,
                    totalRetained: from ? null : part.total,
                    nextCursor: part.next && exportCursorToken(guild, part.next),
                    csv: part.csv.toString('utf8'),
                },
            };
        }
        return {
            bytes: part.csv,
            type: 'text/csv; charset=utf-8',
            headers: { 'Content-Disposition': 'attachment; filename="typecheck-events.csv"' },
        };
    }

    if (segments[3] === 'events' && segments.length === 6 && uuid(segments[4]) && segments[5] === 'review' && method === 'POST') {
        requireCapability(authority, 'logs.view');
        requireCapability(authority, 'rules.edit');
        const eventId = segments[4].toLowerCase();
        const b = await jsonBody(req, AUTH_BODY);
        onlyKeys(b, ['status', 'revision']);
        assert(['confirmed', 'false_positive', 'dismissed'].includes(String(b.status)), 'invalid_review_status');
        return store.withGuild(guild, async (tx) => {
            const old = await tx.get<ModerationEvent>('events', guild, eventId);
            assert(old, 'event_not_found', 404);
            assert(old.revision === number(b.revision, 1, 1e9, true), 'revision_conflict', 409);
            const next = evolved(old, { reviewStatus: b.status as ModerationEvent['reviewStatus'] });
            await tx.put('events', next, old.revision);
            if (b.status === 'false_positive' && old.ruleId) {
                const rule = await tx.get<Rule>('rules', guild, old.ruleId);
                if (rule)
                    await tx.put('rules', evolved(rule, { enabled: false, approval: null }), rule.revision);
            }
            await services.audit(guild, authority.userId, 'review.resolved', old.id, { status: b.status }, tx);
            return { body: next };
        });
    }

    return null;
}
