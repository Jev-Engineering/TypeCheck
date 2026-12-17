import { Throttle } from './throttle.js';
import { loadConfig } from './config.js';
import { openDatabase, assertMigrated, migrateDatabase } from './database.js';
import { Leadership } from './leadership.js';
import { Vault } from './security.js';
import { safeServerError } from './error-log.js';
import { ObjectStore, setAttachmentThrottle } from './images.js';
import { JevClient } from './jev.js';
import { DiscordRest } from './discord.js';
import { Gateway } from './gateway.js';
import { Services } from './services.js';
import { Worker } from './worker.js';
import { createHttp, drainHttp } from './http.js';
import { loadRelease, type Release } from './release.js';
import { backupMySql, BACKUP_SUBDIR, type BackupReceipt } from './backup.js';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { SqlPool } from './postgres.js';
import type { Store } from './store.js';
import { type ImageMessage, type ReferenceImage, type Settings } from '../shared/domain.js';

export function formatOperationalError(context: string, error?: unknown): string {
    if (error === undefined) {
        return JSON.stringify({ event: 'operational_error', code: context });
    }
    return JSON.stringify({ event: 'operational_error', ...safeServerError(error), context });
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
    http: { close(cb: (err?: Error) => void): unknown; closeIdleConnections?: () => void };
    drainTasks?: () => Promise<void>;
    activeMaintenance?: () => Promise<void> | null;
    clearMaintenance: () => void;
    leadership: { stop(): Promise<void> };
    pool: { end(): Promise<void> };
    onError?: (context: string, error: unknown) => void;
    exit?: (code: number) => void;
    hardStopMs?: number;
}

export function createShutdown(res: ShutdownResources): () => Promise<number> {
    let stopping = false;
    const onError = res.onError ?? reportError;
    const hardStopMs = res.hardStopMs ?? 30000;
    return async () => {
        if (stopping) return 0;
        stopping = true;
        res.clearMaintenance();
        const hardStop = setTimeout(() => { res.exit?.(1); }, hardStopMs);
        hardStop.unref();
        let exitCode = 0;
        try {
            await new Promise<void>((done, fail) => {
                res.http.close(err => {
                    if (err && (err as { code?: string }).code !== 'ERR_SERVER_NOT_RUNNING') fail(err);
                    else done();
                });
                res.http.closeIdleConnections?.();
            });
            if (res.drainTasks) await res.drainTasks();
            const inflight = res.activeMaintenance?.();
            if (inflight) await inflight;
        } catch (e) {
            exitCode = 1;
            onError('shutdown_drain_failed', e);
        }
        try {
            await res.leadership.stop();
        } catch (e) {
            exitCode = 1;
            onError('shutdown_leadership_failed', e);
        }
        try {
            await res.pool.end();
        } catch (e) {
            exitCode = 1;
            onError('shutdown_pool_failed', e);
        } finally {
            clearTimeout(hardStop);
            res.exit?.(exitCode);
        }
        return exitCode;
    };
}

async function main() {
    const config = loadConfig();
    const { pool, store, kind } = await openDatabase(config.databaseUrl, config.model, config.databaseTls);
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
        const gateway = new (Gateway as unknown as GatewayConstructor)(discord, config.botToken, m => worker.ingest(m), report, shouldFetchPartial);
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
