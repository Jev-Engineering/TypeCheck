import {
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
import {
    AUTH_BODY,
    evolved,
    jsonBody,
    type GuildContext,
    type Reply,
} from './context.js';

const LOG_COLLECTIONS = new Set(['events', 'evaluations', 'audit', 'actions']);

export async function handleLogRoutes(ctx: GuildContext): Promise<Reply | null> {
    const { req, url, method, segments, route, guild, authority, runtime } = ctx;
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
        const rows: ModerationEvent[] = [];
        let before: string | undefined;
        let beforeId: string | undefined;
        for (let pageIndex = 0; pageIndex < 1000; pageIndex++) {
            const page = await store.pageRecords<ModerationEvent>('events', guild, {
                ...(before ? { before } : {}),
                ...(beforeId ? { beforeId } : {}),
                limit: 100,
            });
            rows.push(...page.items);
            if (!page.nextBefore || (page.nextBefore === before && page.nextBeforeId === beforeId))
                break;
            before = page.nextBefore;
            beforeId = page.nextBeforeId ?? undefined;
        }
        const fields = [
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
        const csv = [
            fields.map(csvCell).join(','),
            ...rows.map(r => fields.map(f => csvCell(r[f])).join(',')),
        ].join('\r\n');
        await services.audit(guild, authority.userId, 'logs.exported', 'events', { rows: rows.length });
        return {
            bytes: Buffer.from(csv),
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
