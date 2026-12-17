import { Throttle } from './throttle.js';
import { loadConfig } from './config.js';
import { openDatabase, assertMigrated, migrateDatabase } from './database.js';
import { Leadership } from './leadership.js';
import { Vault, safeError, errorCause } from './security.js';
import { gracefulShutdown } from './shutdown.js';
import { ObjectStore, setAttachmentThrottle } from './images.js';
import { JevClient } from './jev.js';
import { DiscordRest } from './discord.js';
import { Gateway } from './gateway.js';
import { Services } from './services.js';
import { Worker } from './worker.js';
import { createHttp } from './http.js';
import { loadRelease } from './release.js';
import { preMigrationBackup, BACKUP_SUBDIR, type BackupReceipt } from './backup.js';
import { resolve } from 'node:path';
import { type ReferenceImage } from '../shared/domain.js';
// `cause` is a driver/OS code for unexpected errors (never a message); see errorCause().
const report = (code: string, cause?: string) => console.error(JSON.stringify({ event: 'operational_error', code, ...(cause ? { cause } : {}) }));
async function main() {
    const config = loadConfig();
    const { pool, store, kind } = await openDatabase(config.databaseUrl, config.model, config.databaseTls);
    pool.on?.('error', () => report('database_pool_error'));
    const release = await loadRelease(process.cwd());
    // Production database credentials exist only inside the GoDaddy runtime, so admitted
    // migrations run here, once, under the migrator's named lock. A release-admitted migration
    // first writes a full backup to persistent storage; if that fails, nothing is migrated
    // (MySQL only: see preMigrationBackup).
    let migration: { applied: string[]; before?: BackupReceipt } | undefined;
    if (config.migrateOnStart || release?.migrate) {
        const backup = preMigrationBackup(kind, release, pool, resolve(config.objectDir, BACKUP_SUBDIR));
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
    const storage = await objects.marker().catch(() => { report('object_storage_unavailable'); return null; });
    const leadership = new Leadership(store, () => {
        const worker = new Worker(services, undefined, !config.production || config.enforcementApproved === true);
        const gateway = new Gateway(discord, config.botToken, m => worker.ingest(m), report);
        return [gateway, worker];
    }, code => { report(code); process.exit(1); }, report, 5000, config.production || release ? 30000 : 0);
    const http = createHttp(services, config, process.cwd(), async () => {
        await pool.query('SELECT 1');
        return config.apiOnly || leadership.state === 'standby' || (leadership.state === 'leader' && discord.online);
    }, () => config.apiOnly ? 'api_only' : leadership.state, { release, storage });
    await new Promise<void>((resolve, reject) => { http.once('error', reject); http.listen(config.port, '0.0.0.0', resolve); });
    console.log(JSON.stringify({ event: 'http_listening', port: config.port, version: '0.1.0', release: release?.commit ?? null, enforcementDefault: false }));
    let stopping = false;
    if (!config.apiOnly) await leadership.start();
    // One maintenance pass at a time; shutdown waits for the one in flight.
    let maintenanceRun: Promise<void> | null = null;
    const maintenance = setInterval(() => { if (maintenanceRun) return; maintenanceRun = (async () => { if (leadership.state !== 'leader') return; await store.maintenance(); for (const guild of await store.guilds()) {
        const images = await store.all<ReferenceImage>('images', guild);
        await services.objects.collect(guild, new Set(images.map(i => i.objectKey)));
    } })().catch(e => report(safeError(e), errorCause(e))).finally(() => { maintenanceRun = null; }); }, 60 * 60000);
    const shutdown = async () => { if (stopping)
        return; stopping = true; clearInterval(maintenance); const hardStop = setTimeout(() => process.exit(1), 30000); hardStop.unref();
        const clean = await gracefulShutdown({ http, leadership, pending: () => [maintenanceRun, http.drain()], pool, report });
        process.exit(clean ? 0 : 1); };
    const stop = () => { shutdown().catch(e => { report('shutdown_failed:' + safeError(e), errorCause(e)); process.exit(1); }); };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
}
void main().catch(e => { report(safeError(e), errorCause(e)); process.exit(1); });
