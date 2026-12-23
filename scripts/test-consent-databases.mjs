/** Creates and removes only its own disposable containers. Never reads .env or touches another workload. */
import { execFileSync, spawnSync } from 'node:child_process';
import { setTimeout } from 'node:timers/promises';

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const password = 'consent-test-only';
// The images .github/workflows/ci.yml pins. Change both together.
const IMAGES = {
    postgres: 'postgres:16.16-bookworm@sha256:8689d381567b857f523c0ec651a5b9143b352dc8b6c96c6823c566ba54a7458a',
    mysql: 'mysql:8.0.46@sha256:7dcddc01f13bab2f15cde676d44d01f61fc9f99fe7785e86196dfc07d358ae2b',
};

for (const kind of ['postgres', 'mysql']) {
    const pg = kind === 'postgres', name = `typecheck-consent49-${kind}-${process.pid}-${Date.now()}`;
    const env = pg
        ? ['-e', 'POSTGRES_PASSWORD=' + password, '-e', 'POSTGRES_DB=guard_test']
        : ['-e', 'MYSQL_ROOT_PASSWORD=' + password, '-e', 'MYSQL_DATABASE=guard_test'];
    docker('run', '-d', '--name', name, '-p', '127.0.0.1::' + (pg ? '5432' : '3306'), ...env, IMAGES[kind]);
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
        // MySQL 8 accounts log in without TLS only to a server whose public key the client holds, so read it from the container
        // just created. The image pads the file with trailing NUL bytes, which an environment variable cannot hold.
        const publicKey = pg ? undefined : docker('exec', name, 'cat', '/var/lib/mysql/public_key.pem').replace(/\0+$/, '');
        // In the order CI runs them: the engine suite needs an empty database, and consent follows shared leftovers.
        const scripts = [
            pg ? 'scripts/test-postgres.mjs' : 'scripts/test-mysql.mjs',
            'scripts/test-onboarding-databases.mjs',
            'scripts/test-pack-persistence.mjs',
            'scripts/test-auth-persistence.mjs',
            'scripts/test-consent-persistence.mjs',
        ];
        for (const script of scripts) {
            const result = spawnSync(process.execPath, [script], {
                // An undefined value is left out, so PostgreSQL never sees a key from the caller's environment.
                env: { ...process.env, TEST_DATABASE_URL: url, ALLOW_DATABASE_TESTS: 'true', TYPECHECK_MYSQL_TEST_PUBLIC_KEY: publicKey },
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
