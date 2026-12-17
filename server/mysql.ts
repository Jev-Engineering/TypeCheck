import { assert, DEFAULT_SETTINGS, type Job } from '../shared/domain.js';
import type { Store } from './store.js';
import { SqlStore, type SqlClient } from './sql-store.js';
import type { MySqlPool } from './mysql-pool.js';

export { openMySqlPool } from './mysql-pool.js';

export class MySqlStore extends SqlStore<MySqlPool> {
    constructor(pool: MySqlPool, connection?: SqlClient, defaultModel = DEFAULT_SETTINGS.model) {
        super(pool, 'mysql', connection, defaultModel);
    }

    async withGuild<T>(guild: string, work: (s: Store) => Promise<T>): Promise<T> {
        if (this.connection) return work(this);
        return this.runInTx(
            async c => {
                const locked = await c.query('SELECT id FROM guilds WHERE id=? FOR UPDATE', [guild]);
                if (!locked.rowCount) {
                    await c.query(
                        'INSERT INTO guilds(id,settings) VALUES(?,?) ON DUPLICATE KEY UPDATE id=id',
                        [guild, JSON.stringify({ ...DEFAULT_SETTINGS, model: this.defaultModel })],
                    );
                    await c.query('SELECT id FROM guilds WHERE id=? FOR UPDATE', [guild]);
                }
                return work(new MySqlStore(this.pool, c, this.defaultModel));
            },
            async c => {
                const existing = await c.query('SELECT id FROM guilds WHERE id=?', [guild]);
                if (!existing.rowCount) {
                    await c.query(
                        'INSERT INTO guilds(id,settings) VALUES(?,?) ON DUPLICATE KEY UPDATE id=id',
                        [guild, JSON.stringify({ ...DEFAULT_SETTINGS, model: this.defaultModel })],
                    );
                }
            },
        );
    }

    async claim(): Promise<Job | null> {
        return this.runInTx(async c => {
            let selected = (await c.query(
                "SELECT id FROM jobs WHERE status='queued' AND NOT EXISTS (SELECT 1 FROM durable_work d WHERE d.id=CONCAT('job:',jobs.id) AND d.due>UNIX_TIMESTAMP(NOW(3))*1000) ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED",
            )).rows[0];
            if (!selected) {
                selected = (await c.query(
                    "SELECT id FROM jobs WHERE status='processing' AND updated_at<NOW(3)-INTERVAL 5 MINUTE AND NOT EXISTS (SELECT 1 FROM durable_work d WHERE d.id=CONCAT('job:',jobs.id) AND d.due>UNIX_TIMESTAMP(NOW(3))*1000) ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED",
                )).rows[0];
            }
            if (!selected) return null;
            await c.query("UPDATE jobs SET status='processing',updated_at=NOW(3) WHERE id=?", [selected.id]);
            const r = (await c.query('SELECT * FROM jobs WHERE id=?', [selected.id])).rows[0];
            return {
                id: r.id,
                guildId: r.guild_id,
                message: r.message,
                signature: r.signature,
                status: r.status,
                error: r.error,
                createdAt: this.toIso(r.created_at),
            };
        });
    }

    async acquireLeader(onLost: () => void = () => {}, heartbeatMs = 5000): Promise<(() => Promise<void>) | null> {
        const c = await this.pool.connect();
        let timer: ReturnType<typeof setTimeout> | undefined;
        let closed = false;

        const lost = () => {
            if (closed) return;
            closed = true;
            clearTimeout(timer);
            c.removeListener?.('error', lost);
            c.removeListener?.('end', lost);
            // Stop the controller synchronously before disposing of its lock connection.
            try { onLost(); } finally { c.destroy(); }
        };

        const heartbeat = async () => {
            try {
                const r = (await c.query("SELECT IS_USED_LOCK('typecheck:leader')=CONNECTION_ID() AS owned")).rows[0];
                if (Number(r.owned) !== 1) { lost(); return; }
                if (!closed) { timer = setTimeout(() => void heartbeat(), heartbeatMs); timer.unref(); }
            } catch {
                lost();
            }
        };

        try {
            const r = await c.query("SELECT GET_LOCK('typecheck:leader',0) AS locked");
            const rawLocked = r.rows[0]?.locked;
            if (rawLocked === 0 || rawLocked === '0') {
                c.release?.();
                return null;
            }
            if (rawLocked !== 1 && rawLocked !== '1') {
                c.destroy();
                return null;
            }
            c.on?.('error', lost);
            c.on?.('end', lost);
            // Bound idle disconnect exposure even on hosts with a short default wait_timeout.
            await c.query('SET SESSION wait_timeout=120');
            await c.query("UPDATE jobs SET status='queued',updated_at=NOW(3) WHERE status='processing'");
            await c.query("UPDATE action_ledger SET status='unknown',detail='process_interrupted_do_not_replay' WHERE status='attempting'");
            assert(!closed, 'worker_leadership_lost');
            timer = setTimeout(() => void heartbeat(), heartbeatMs);
            timer.unref();
            return async () => {
                if (closed) return;
                closed = true;
                clearTimeout(timer);
                c.removeListener?.('error', lost);
                c.removeListener?.('end', lost);
                try { await c.query("SELECT RELEASE_LOCK('typecheck:leader')"); } finally { c.destroy(); }
            };
        } catch (e) {
            closed = true;
            clearTimeout(timer);
            c.removeListener?.('error', lost);
            c.removeListener?.('end', lost);
            c.destroy();
            throw e;
        }
    }
}
