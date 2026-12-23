/**
 * Crash takeover between two processes. pgCrashTakeover() starts this same file as the other owner and sends it the
 * approved URL over the process channel. Started by hand, the file has no channel and does nothing.
 */
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openPool, PostgresStore } from '../dist/server/postgres.js';
import { parseTarget } from './pg-test-target.mjs';

const LOCK_OWNER_SQL = "SELECT pid FROM pg_locks WHERE locktype='advisory' AND classid=21474199 AND objid=1 AND objsubid=2 AND granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())";

async function ownAndHang() {
    const [{ url, action }] = await once(process, 'message');
    parseTarget({ ALLOW_DATABASE_TESTS: 'true', TEST_DATABASE_URL: url }, 'postgres');
    const pool = await openPool(url);
    const store = new PostgresStore(pool);
    assert.ok(await store.acquireLeader(), 'the separate process must win the election');
    const job = await store.claim();
    assert.equal(await store.beginAction(action), true);
    process.send({ jobId: job.id, backend: (await pool.query(LOCK_OWNER_SQL)).rows[0].pid });
    // Holds the lock, the job and the action until the parent kills this process.
    setInterval(() => {}, 1000);
}

/** A separate process leads and dies without cleaning up; this process must wait for it and then recover its work. */
export async function pgCrashTakeover({ pool, store, url, message, action }) {
    const owner = fork(fileURLToPath(import.meta.url), [], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    const exited = once(owner, 'exit');
    try {
        assert.equal(await store.enqueue(message), true);
        const ready = once(owner, 'message');
        owner.send({ url, action });
        const [{ jobId, backend }] = await Promise.race([
            ready,
            exited.then(([code]) => { throw new Error(`leader_process_exited_early: ${code}`); }),
            sleep(20000, undefined, { ref: false }).then(() => { throw new Error('leader_process_timeout'); }),
        ]);
        const ownBackends = (await Promise.all(Array.from({ length: 4 }, () => pool.query('SELECT pg_backend_pid() AS pid')))).map(result => result.rows[0].pid);
        assert.ok(!ownBackends.includes(backend), 'the lock must belong to the other process');
        const jobStatus = async () => (await pool.query('SELECT status FROM jobs WHERE id=$1', [jobId])).rows[0].status;
        const actionStatus = async () => (await store.actions(action.guildId)).find(row => row.messageId === action.messageId && row.slot === action.slot).status;

        // While the owner lives, a standby neither leads nor touches its work.
        assert.equal(await store.acquireLeader(), null);
        assert.equal(await store.claim(), null);
        assert.equal(await jobStatus(), 'processing');
        assert.equal(await actionStatus(), 'attempting');

        owner.kill('SIGKILL');
        const [, signal] = await exited;
        assert.equal(signal, 'SIGKILL');
        let release = null;
        for (let i = 0; i < 100 && !release; i++) {
            release = await store.acquireLeader();
            if (!release) await sleep(100);
        }
        assert.ok(release, 'the standby must take over after the owner dies');
        try {
            assert.equal((await store.claim())?.id, jobId);
            assert.equal(await actionStatus(), 'unknown');
            assert.equal(await store.beginAction(action), false, 'an interrupted action must not be replayed');
            await store.finish(jobId, null);
        } finally {
            await release();
        }
    } finally {
        if (owner.exitCode === null && owner.signalCode === null) {
            owner.kill('SIGKILL');
            await exited;
        }
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    if (process.send) {
        await ownAndHang();
    } else {
        console.error('scripts/pg-test-owner.mjs is started by scripts/test-postgres.mjs only.');
        process.exitCode = 2;
    }
}
