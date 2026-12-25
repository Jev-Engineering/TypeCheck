import { Throttle } from './throttle.js';
import { loadConfig } from './config.js';
import { openDatabase, assertMigrated, migrateDatabase } from './database.js';
import { Leadership } from './leadership.js';
import { Vault } from './security.js';
import { safeServerError } from './error-log.js';
import { ObjectStore, setAttachmentThrottle } from './images.js';
import { JevClient } from './jev.js';
import { DiscordRest } from './discord.js';
import { Gateway, type GatewayLoss, type GatewayOptions } from './gateway.js';
import { Services } from './services.js';
import { Worker } from './worker.js';
import { createHttp, drainHttp } from './http.js';
import { loadRelease, type Release } from './release.js';
import { needsMySqlTls, probeMySqlUrl, type MySqlTlsProbe } from './mysql-tls-probe.js';
import { backupMySql, BACKUP_SUBDIR, type BackupReceipt } from './backup.js';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { SqlPool } from './postgres.js';
import type { Store } from './store.js';
import { AppError, snowflake, type ImageMessage, type ReferenceImage, type Settings } from '../shared/domain.js';

// The prefix keeps the code and context: the hosting log processor collapses bare JSON to its event name.
export function formatOperationalError(context: string, error?: unknown): string {
    if (error === undefined) {
        return 'TYPECHECK_EVENT_V1 ' + JSON.stringify({ event: 'operational_error', code: context });
    }
    return 'TYPECHECK_EVENT_V1 ' + JSON.stringify({ event: 'operational_error', ...safeServerError(error), context });
}

// Names every field it prints, so nothing else a loss report might carry can reach the log. The prefix
// keeps the count: the hosting log processor collapses bare JSON to a few keys.
export function formatGatewayLoss(loss: GatewayLoss): string {
    return 'TYPECHECK_EVENT_V1 ' + JSON.stringify({
        event: 'gateway_loss',
        code: loss.code,
        ...('count' in loss ? { count: loss.count } : {}),
        ...('guild' in loss && snowflake(loss.guild) ? { guild: loss.guild } : {}),
        ...('reason' in loss ? { reason: loss.reason } : {}),
        ...('close' in loss ? { close: loss.close } : {}),
    });
}

export function formatMySqlTlsProbe(probe: MySqlTlsProbe): string {
    return 'TYPECHECK_EVENT_V1 ' + JSON.stringify({ event: 'mysql_tls_probe', ...probe });
}

const report = (code: string) => console.error(formatOperationalError(code));
const reportError = (context: string, error: unknown) => {
    console.error(formatOperationalError(context, error));
};

export function startupElectionDelayMs(production: boolean, release: Release | null): number {
    return production || release ? 30000 : 0;
}

export function isReadyForTraffic(
    apiOnly: boolean,
    leadershipState: Leadership['state'],
    botOnline: boolean,
): boolean {
    return apiOnly || leadershipState === 'standby' || (leadershipState === 'leader' && botOnline);
}

export async function runMaintenancePass(
    store: Pick<Store, 'maintenance' | 'guilds' | 'all'>,
    objects: Pick<ObjectStore, 'collect'>,
    isStopping: () => boolean = () => false,
): Promise<void> {
    await store.maintenance();
    for (const guild of await store.guilds()) {
        if (isStopping()) return;
        const images = await store.all<ReferenceImage>('images', guild);
        await objects.collect(guild, new Set(images.map(i => i.objectKey)));
    }
}

type GatewayConstructor = new (
    rest: DiscordRest,
    token: string,
    onMessage: (m: ImageMessage) => Promise<void>,
    onError: (code: string) => void,
    shouldFetchPartial?: (guildId: string, channelId: string) => Promise<boolean>,
    options?: GatewayOptions,
) => Gateway;

export function createPartialFetchFilter(
    getSettings: (guildId: string) => Promise<{ value: Pick<Settings, 'monitoring' | 'channels' | 'excludedChannels'> }>,
    ttlMs = 5000,
    now: () => number = Date.now,
): (guildId: string, channelId: string) => Promise<boolean> {
    const cache = new Map<string, { value: Pick<Settings, 'monitoring' | 'channels' | 'excludedChannels'>; expiresAt: number }>();
    return async (guildId: string, channelId: string): Promise<boolean> => {
        const t = now();
        let entry = cache.get(guildId);
        if (!entry || entry.expiresAt <= t) {
            const { value } = await getSettings(guildId);
            if (cache.size >= 1024) cache.clear();
            entry = { value, expiresAt: t + ttlMs };
            cache.set(guildId, entry);
        }
        const s = entry.value;
        return s.monitoring && s.channels.includes(channelId) && !s.excludedChannels.includes(channelId);
    };
}

export function preMigrationBackupHook(
    pool: SqlPool,
    kind: 'mysql' | 'postgres',
    objectDir: string,
    release: Release | null
): (() => Promise<BackupReceipt>) | undefined {
    return release?.migrate && kind === 'mysql'
        ? () => backupMySql(pool, resolve(objectDir, BACKUP_SUBDIR), 'pre-migration')
        : undefined;
}

export interface ShutdownResources {
    http: {
        close(cb: (err?: Error) => void): unknown;
        closeIdleConnections?: () => void;
        closeAllConnections?: () => void;
    };
    drainTasks?: () => Promise<void>;
    activeMaintenance?: () => Promise<void> | null;
    clearMaintenance: () => void;
    leadership: { stop(): Promise<void> };
    pool: { end(): Promise<void> };
    onError?: (context: string, error: unknown) => void;
    exit?: (code: number) => void;
    hardStopMs?: number;
    // How long requests in flight may take to finish before their connections are cut.
    requestGraceMs?: number;
}

const IDLE_SWEEP_MS = 250;
const FORCED_CLOSE_SETTLE_MS = 1000;

// Resolves once the server is closed. Requests get graceMs to finish; then every remaining connection is
// cut and the promise rejects, so a hung request cannot use up the time the database drain needs.
function closeHttp(http: ShutdownResources['http'], graceMs: number): Promise<void> {
    return new Promise<void>((done, fail) => {
        let cut = false;
        let deadline: ReturnType<typeof setTimeout> | undefined;
        let sweep: ReturnType<typeof setInterval> | undefined;
        const settle = (err?: unknown) => {
            clearTimeout(deadline);
            clearInterval(sweep);
            if (err) fail(err);
            else if (cut) fail(new AppError('http_connections_cut_off', 503));
            else done();
        };
        const cutConnections = () => {
            cut = true;
            // close() normally reports back as soon as the sockets are gone. Never wait for it forever.
            deadline = setTimeout(() => settle(new AppError('http_close_timeout', 503)), FORCED_CLOSE_SETTLE_MS);
            try {
                http.closeAllConnections?.();
            } catch (e) {
                settle(e);
            }
        };
        const closeIdle = () => {
            try {
                http.closeIdleConnections?.();
            } catch (e) {
                settle(e);
            }
        };
        // Both timers start before close(), whose callback may run at once and has to be able to clear them.
        deadline = setTimeout(cutConnections, graceMs);
        // A keep-alive connection turns idle when its last response ends; without this it would stay
        // open for keepAliveTimeout and could be mistaken for a hung request.
        sweep = setInterval(closeIdle, IDLE_SWEEP_MS);
        try {
            http.close(err => settle(err && (err as { code?: string }).code !== 'ERR_SERVER_NOT_RUNNING' ? err : undefined));
        } catch (e) {
            settle(e);
        }
        closeIdle();
    });
}

export function createShutdown(res: ShutdownResources): () => Promise<number> {
    let stopping = false;
    const onError = res.onError ?? reportError;
    const hardStopMs = res.hardStopMs ?? 30000;
    const requestGraceMs = res.requestGraceMs ?? 10000;
    return async () => {
        if (stopping) return 0;
        stopping = true;
        res.clearMaintenance();
        const hardStop = setTimeout(() => { res.exit?.(1); }, hardStopMs);
        hardStop.unref();
        let exitCode = 0;
        // Each step runs even when an earlier one failed, so background work is always given the chance
        // to finish before the pool it uses is closed.
        const step = async (context: string, work: () => Promise<void> | null | undefined) => {
            try {
                await work();
            } catch (e) {
                exitCode = 1;
                onError(context, e);
            }
        };
        try {
            await step('shutdown_drain_failed', () => closeHttp(res.http, requestGraceMs));
            await step('shutdown_drain_failed', () => res.drainTasks?.());
            await step('shutdown_drain_failed', () => res.activeMaintenance?.());
            await step('shutdown_leadership_failed', () => res.leadership.stop());
            await step('shutdown_pool_failed', () => res.pool.end());
        } finally {
            clearTimeout(hardStop);
            res.exit?.(exitCode);
        }
        return exitCode;
    };
}

async function main() {
    const config = loadConfig();
    const { pool, store, kind } = await openDatabase(config.databaseUrl, config.model, config.databaseTls).catch(async e => {
        // Startup still fails. This only records which TLS setting would let the driver log in.
        if (needsMySqlTls(e)) console.error(formatMySqlTlsProbe(await probeMySqlUrl(config.databaseUrl)));
        throw e;
    });
    pool.on?.('error', (...args: unknown[]) => reportError('database_pool_error', args[0]));
    const release = await loadRelease(process.cwd());
    // Production database credentials exist only inside the GoDaddy runtime, so admitted
    // migrations run here, once, under the migrator's named lock. A release-admitted migration
    // first writes a full backup to persistent storage on MySQL; if that fails, nothing is migrated.
    let migration: { applied: string[]; before?: BackupReceipt } | undefined;
    if (config.migrateOnStart || release?.migrate) {
        const backup = preMigrationBackupHook(pool, kind, config.objectDir, release);
        migration = await migrateDatabase(pool, kind, backup);
    }
    await assertMigrated(pool, kind);
    // A successful read-only schema check is useful evidence even when no migration was requested.
    // The envelope survives hosting processors that collapse JSON to its event name.
    console.log('TYPECHECK_MIGRATION_RECEIPT_V1 ' + JSON.stringify({ event: 'database_migration', release: release?.commit ?? null,
        mode: migration ? 'migration' : 'schema_check', applied: migration?.applied ?? [], backup: migration?.before ?? null }));
    const discord = new DiscordRest(config.botToken, config.clientId, config.clientSecret);
    discord.throttle = new Throttle(store.durable);
    setAttachmentThrottle(discord.throttle);
    await discord.initialize();
    const objects = new ObjectStore(config.objectDir);
    const services = new Services(store, objects, new Vault(config.masterKey), new JevClient(undefined, undefined, new Throttle(store.durable)), discord);
    const storage = await objects.marker().catch(e => { reportError('object_storage_unavailable', e); return null; });
    const leadership = new Leadership(store, () => {
        const worker = new Worker(services, undefined, !config.production || config.enforcementApproved === true);
        const shouldFetchPartial = createPartialFetchFilter(guildId => store.getSettings(guildId));
        const gateway = new (Gateway as unknown as GatewayConstructor)(discord, config.botToken, m => worker.ingest(m), report, shouldFetchPartial, {
            onLoss: loss => console.error(formatGatewayLoss(loss)),
        });
        return [gateway, worker];
    }, code => { report(code); process.exit(1); }, report, 5000, startupElectionDelayMs(config.production, release));
    const http = createHttp(services, config, process.cwd(), async () => {
        await pool.query('SELECT 1');
        return isReadyForTraffic(config.apiOnly, leadership.state, discord.online);
    }, () => config.apiOnly ? 'api_only' : leadership.state, { release, storage });
    await new Promise<void>((res, reject) => { http.once('error', reject); http.listen(config.port, '0.0.0.0', res); });
    console.log(JSON.stringify({ event: 'http_listening', port: config.port, version: '0.1.0', release: release?.commit ?? null, enforcementDefault: false }));
    let stopping = false;
    let activeMaintenance: Promise<void> | null = null;
    if (!config.apiOnly) await leadership.start();
    const maintenance = setInterval(() => {
        if (stopping || activeMaintenance || leadership.state !== 'leader') return;
        activeMaintenance = runMaintenancePass(store, services.objects, () => stopping)
            .catch(e => reportError('maintenance_failed', e))
            .finally(() => { activeMaintenance = null; });
    }, 60 * 60000);
    maintenance.unref();
    const shutdown = createShutdown({
        http,
        drainTasks: () => drainHttp(http),
        activeMaintenance: () => activeMaintenance,
        clearMaintenance: () => { stopping = true; clearInterval(maintenance); },
        leadership,
        pool,
        onError: reportError,
        exit: code => process.exit(code),
    });
    const handleSignal = () => {
        void shutdown().catch(e => {
            reportError('shutdown_failed', e);
            process.exit(1);
        });
    };
    process.on('SIGINT', handleSignal);
    process.on('SIGTERM', handleSignal);
}

export function isEntrypoint(arg: string | undefined = process.argv[1], moduleUrl = import.meta.url): boolean {
    if (!arg) return false;
    try {
        return realpathSync(fileURLToPath(moduleUrl)) === realpathSync(resolve(arg));
    } catch {
        return moduleUrl === pathToFileURL(resolve(arg)).href;
    }
}
if (isEntrypoint()) {
    void main().catch(e => { reportError('startup_failed', e); process.exit(1); });
}
