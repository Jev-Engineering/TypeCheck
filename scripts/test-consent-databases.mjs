/** Creates and removes only its own disposable containers. Never reads .env or touches another workload. */
import { execFileSync, spawnSync } from 'node:child_process';
import { setTimeout } from 'node:timers/promises';

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const password = 'consent-test-only';

for (const kind of ['postgres', 'mysql']) {
    const pg = kind === 'postgres', name = `typecheck-consent49-${kind}-${process.pid}-${Date.now()}`;
    const env = pg
        ? ['-e', 'POSTGRES_PASSWORD=' + password, '-e', 'POSTGRES_DB=guard_test']
        : ['-e', 'MYSQL_ROOT_PASSWORD=' + password, '-e', 'MYSQL_DATABASE=guard_test'];
    docker('run', '-d', '--name', name, '-p', '127.0.0.1::' + (pg ? '5432' : '3306'), ...env, pg ? 'postgres:16' : 'mysql:8.0');
    try {
        // Over TCP, so neither image's socket-only initialization server counts as ready.
        const probe = pg
            ? ['pg_isready', '-h', '127.0.0.1', '-U', 'postgres']
            : ['mysql', '-h127.0.0.1', '-uroot', '-p' + password, '-e', 'SELECT 1'];
        let ready = false;
        for (let n = 0; n < 90 && !ready; n++) {
            try {
                docker('exec', name, ...probe);
                ready = true;
            }
            catch {
                await setTimeout(1000);
            }
        }
        if (!ready)
            throw Error(name + ' not ready');
        const port = JSON.parse(docker('inspect', name))[0].NetworkSettings.Ports[pg ? '5432/tcp' : '3306/tcp'][0].HostPort;
        const url = `${pg ? 'postgresql://postgres' : 'mysql://root'}:${password}@127.0.0.1:${port}/guard_test`;
        const scripts = [
            'scripts/test-consent-persistence.mjs',
            'scripts/test-pack-persistence.mjs',
            'scripts/test-onboarding-databases.mjs',
            pg ? 'scripts/test-postgres.mjs' : 'scripts/test-mysql.mjs',
        ];
        for (const script of scripts) {
            const result = spawnSync(process.execPath, [script], {
                env: { ...process.env, TEST_DATABASE_URL: url, ALLOW_DATABASE_TESTS: 'true' },
                stdio: 'inherit',
            });
            if (result.status !== 0)
                throw Error(`${kind}: ${script} failed`);
        }
    }
    finally {
        docker('rm', '-f', name);
    }
}
