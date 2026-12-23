import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inspect } from 'node:util';
import { mySqlTestPublicKey } from '../server/mysql-pool.js';

// The mysql job logs in to a throwaway MySQL 8 container without TLS, using that container's public key. These tests keep
// that key out of every other login. No MySQL server, network or installed driver is used.

type Env = Record<string, string | undefined>;
const NAME = 'TYPECHECK_MYSQL_TEST_PUBLIC_KEY';
const REFUSED = 'invalid_' + NAME;
const rsa = (modulusLength: number) => generateKeyPairSync('rsa', {
    modulusLength,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const fixture = rsa(2048);
const pem = fixture.publicKey;
const allowed = (extra: Env = {}): Env => ({ ALLOW_DATABASE_TESTS: 'true', [NAME]: pem, ...extra });
const pick = (env: Env = allowed(), host = '127.0.0.1', database = 'guard_test', tls?: { ca?: string }) => mySqlTestPublicKey(host, database, tls, env);

test('the key is used for the throwaway databases on a numeric loopback address', () => {
    for (const host of ['127.0.0.1', '::1'])
        for (const database of ['guard_test', 'cost_test', 'backup_test', 'backup_restore', 'startup_test', 'pack_test'])
            assert.equal(pick(allowed(), host, database), pem, `${host} ${database}`);
    // test-mysql-startup.mjs starts the real server with NODE_ENV=development.
    for (const mode of ['', 'development', 'test']) assert.equal(pick(allowed({ NODE_ENV: mode })), pem, mode);
    // $(...) and .trim() drop the last newline, and a Windows checkout may add carriage returns.
    assert.equal(pick(allowed({ [NAME]: pem.trimEnd() })), pem);
    assert.equal(pick(allowed({ [NAME]: pem.replaceAll('\n', '\r\n') })), pem);
});

test('the key is ignored without the opt-in, in production, with TLS and for any other host or database', () => {
    for (const value of [undefined, '', 'TRUE', '1', 'false']) assert.equal(pick(allowed({ ALLOW_DATABASE_TESTS: value })), undefined, String(value));
    for (const value of ['production', 'Production', 'staging']) assert.equal(pick(allowed({ NODE_ENV: value })), undefined, value);
    for (const tls of [{}, { ca: 'test CA' }]) assert.equal(pick(allowed(), '127.0.0.1', 'guard_test', tls), undefined);
    for (const host of ['localhost', '127.1', '127.0.0.2', '0.0.0.0', '10.0.0.5', '::', '::ffff:127.0.0.1', 'db.example.com', '127.0.0.1.example.com', ''])
        assert.equal(pick(allowed(), host), undefined, host);
    for (const database of ['', 'guard', 'typecheck', 'tls_test', 'GUARD_TEST', 'guard_test ', 'guard_test2', 'mysql'])
        assert.equal(pick(allowed(), '127.0.0.1', database), undefined, database);
    for (const value of [undefined, '']) assert.equal(pick(allowed({ [NAME]: value })), undefined);
    // Outside a test login even an unusable value has no effect.
    assert.equal(pick(allowed({ [NAME]: fixture.privateKey, NODE_ENV: 'production' })), undefined);
});

test('anything but one RSA public key is refused without repeating it', () => {
    const body = pem.split('\n').slice(1, -2).join('\n');
    const pkcs1 = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'pkcs1', format: 'pem' }, privateKeyEncoding: { type: 'pkcs1', format: 'pem' } });
    const bad: Record<string, string> = {
        'private key': fixture.privateKey,
        'PKCS#1 private key': pkcs1.privateKey,
        'private key labelled public': fixture.privateKey.replaceAll('PRIVATE', 'PUBLIC'),
        'public then private key': pem + fixture.privateKey,
        'two public keys': pem + pem,
        'another key format': pkcs1.publicKey,
        'an elliptic curve key': generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ type: 'spki', format: 'pem' }).toString(),
        'a short key': rsa(1024).publicKey,
        'NUL padding': pem + '\0\0',
        'text around the key': `# key\n${pem}`,
        'a damaged key': pem.replace(body, body.slice(0, 200)),
        'escaped newlines': pem.replaceAll('\n', '\\n'),
        'a path': '/var/lib/mysql/public_key.pem',
    };
    for (const [name, value] of Object.entries(bad)) {
        assert.throws(() => pick(allowed({ [NAME]: value })), (error: Error) => {
            assert.equal(error.message, REFUSED, name);
            const shown = inspect(error, { depth: null, showHidden: true });
            for (const line of value.split(/\r?\n/)) if (line.length >= 24 && !line.startsWith('-----')) assert.ok(!shown.includes(line), name);
            return true;
        }, name);
    }
});

// The compiled pool, unchanged, next to a stand-in for mysql2 that records what it is given.
interface Seen { pools: Record<string, any>[]; plugins: Record<string, unknown>[]; }
const seen: Seen = { pools: [], plugins: [] };
const slot = 'mysqlFixture' + randomBytes(8).toString('hex');
let root = '', open: (url: string, tls?: { ca?: string }) => Promise<{ end(): Promise<void> }>;

before(async () => {
    root = await mkdtemp(join(tmpdir(), 'typecheck-mysql-fixture-'));
    const driver = join(root, 'node_modules', 'mysql2');
    await mkdir(join(root, 'dist', 'server'), { recursive: true });
    await mkdir(driver, { recursive: true });
    await cp(fileURLToPath(new URL('../server/mysql-pool.js', import.meta.url)), join(root, 'dist', 'server', 'mysql-pool.js'));
    await cp(fileURLToPath(new URL('../shared', import.meta.url)), join(root, 'dist', 'shared'), { recursive: true });
    await writeFile(join(root, 'package.json'), '{"type":"module"}');
    await writeFile(join(driver, 'package.json'), JSON.stringify({ name: 'mysql2', version: '0.0.0', exports: { '.': './index.js', './promise': './promise.js' } }));
    await writeFile(join(driver, 'index.js'), `
        exports.authPlugins = { caching_sha2_password: options => { const plugin = () => {}; globalThis.${slot}.plugins.push(options); return plugin; } };`);
    await writeFile(join(driver, 'promise.js'), `
        const connection = { query: async ({ sql }) => [/VERSION/.test(sql) ? [{ version: '8.0.46' }] : { affectedRows: 0 }], release() {}, destroy() {}, on() {}, removeListener() {} };
        exports.createPool = options => { globalThis.${slot}.pools.push(options); return { getConnection: async () => connection, end: async () => {}, on() {} }; };`);
    (globalThis as Record<string, unknown>)[slot] = seen;
    ({ openMySqlPool: open } = await import(pathToFileURL(join(root, 'dist', 'server', 'mysql-pool.js')).href));
});
after(async () => {
    delete (globalThis as Record<string, unknown>)[slot];
    if (root) await rm(root, { recursive: true, force: true });
});

/** Opens a pool with exactly these variables set, and returns what reached the driver and the console. */
async function handed(url: string, env: Env, tls?: { ca?: string }) {
    const names = ['ALLOW_DATABASE_TESTS', 'NODE_ENV', NAME], saved = names.map(name => process.env[name]);
    const set = (name: string, value?: string) => { if (value === undefined) delete process.env[name]; else process.env[name] = value; };
    const writes = [process.stdout, process.stderr].map(stream => ({ stream, write: stream.write }));
    let output = '', error: Error | undefined;
    seen.pools = [];
    seen.plugins = [];
    for (const name of names) set(name, env[name]);
    for (const { stream, write } of writes)
        stream.write = function (this: unknown, ...args: any[]) { output += args[0]; return (write as any).apply(stream, args); } as typeof stream.write;
    try { await (await open(url, tls)).end(); }
    catch (e) { error = e as Error; }
    finally {
        for (const { stream, write } of writes) stream.write = write;
        names.forEach((name, i) => set(name, saved[i]));
    }
    return { pools: seen.pools, plugins: seen.plugins, output, error };
}
const URL_FOR = (host: string, database: string) => `mysql://guard:test-only-password@${host}:3306/${database}`;

test("the driver gets the key through its own login plugin's serverPublicKey option, for a test login only", async () => {
    const ordinary = await handed(URL_FOR('127.0.0.1', 'guard_test'), {});
    assert.equal(ordinary.error, undefined);
    assert.ok(!('authPlugins' in ordinary.pools[0]!));

    for (const [host, database] of [['127.0.0.1', 'guard_test'], ['127.0.0.1', 'backup_restore'], ['[::1]', 'startup_test']] as const) {
        const { pools, plugins, output, error } = await handed(URL_FOR(host, database), allowed());
        assert.equal(error, undefined);
        assert.equal(pools.length, 1);
        assert.deepEqual(plugins, [{ serverPublicKey: pem }]);
        const { authPlugins, ...rest } = pools[0]!;
        assert.deepEqual(Object.keys(authPlugins), ['caching_sha2_password']);
        // Nothing else changes: no key retrieval, no TLS setting and no other option.
        assert.deepEqual(rest, { ...ordinary.pools[0], host: host.replace(/[[\]]/g, ''), database });
        assert.ok(!output.includes(pem.split('\n')[1]!));
    }

    const untouched: [string, Env][] = [
        [URL_FOR('127.0.0.1', 'guard_test'), allowed({ NODE_ENV: 'production' })],
        [URL_FOR('127.0.0.1', 'guard_test'), allowed({ ALLOW_DATABASE_TESTS: undefined })],
        [URL_FOR('127.0.0.1', 'typecheck'), allowed()],
        [URL_FOR('localhost', 'guard_test'), allowed()],
        [URL_FOR('db.example.com', 'guard_test'), allowed()],
    ];
    for (const [url, env] of untouched) {
        const { pools, plugins, error } = await handed(url, env);
        assert.equal(error, undefined);
        const { hostname, pathname } = new URL(url);
        assert.deepEqual(pools, [{ ...ordinary.pools[0], host: hostname, database: pathname.slice(1) }]);
        assert.deepEqual(plugins, []);
    }
});

test('a TLS login never gets the key and keeps its certificate and host checks', async () => {
    for (const tls of [{}, { ca: 'test CA' }]) {
        const { pools, plugins, error } = await handed(URL_FOR('127.0.0.1', 'guard_test'), allowed(), tls);
        assert.ok(!('authPlugins' in pools[0]!));
        assert.deepEqual(plugins, []);
        assert.deepEqual(pools[0]!.ssl, { ...tls, rejectUnauthorized: true, verifyIdentity: true });
        // The stand-in has no TLS socket, so the identity check still has to stop it.
        assert.equal(error?.message, 'mysql_tls_identity_failed');
    }
});

test('an unusable key stops a test login before the driver is called', async () => {
    const { pools, plugins, output, error } = await handed(URL_FOR('127.0.0.1', 'guard_test'), allowed({ [NAME]: fixture.privateKey }));
    assert.equal(error?.message, REFUSED);
    assert.deepEqual([pools, plugins, output], [[], [], '']);
});

// The Docker build runs these tests on a partial copy without workflows or most scripts, so the checks below skip there.
// In a Git checkout a missing file is an error, never a skip.
const HAS_SOURCE = existsSync('.git') || existsSync('.github/workflows/ci.yml');
const source = (t: TestContext, file: string) => {
    if (HAS_SOURCE) return readFileSync(file, 'utf8');
    t.skip('needs the source checkout');
    return undefined;
};

test('ci.yml gives the key to every plaintext MySQL step and to no other step', t => {
    const ci = source(t, '.github/workflows/ci.yml');
    if (ci === undefined) return;
    const job = /^ {2}mysql:\n([\s\S]*?)(?=^ {2}\S)/m.exec(ci)?.[1] ?? '';
    const steps = job.split(/^ {6}- /m).slice(1);
    const reader = steps.findIndex(step => /^ {8}id: mysql_public_key$/m.test(step));
    assert.match(steps[reader] ?? '', /docker exec \$\{\{ job\.services\.mysql\.id \}\} cat \/var\/lib\/mysql\/public_key\.pem \| tr -d '\\000'/);
    const wiring = `          ${NAME}: \${{ steps.mysql_public_key.outputs.pem }}\n`;
    const databases: string[] = [];
    steps.forEach((step, i) => {
        const urls = [...step.matchAll(/^ {10}\w+_DATABASE_URL: (mysql:\S+)$/gm)].map(match => new URL(match[1]!));
        assert.equal(step.includes(wiring), urls.length > 0, step.split('\n')[0]);
        assert.ok(!urls.length || i > reader, 'the key is read before it is used');
        for (const url of urls) {
            databases.push(url.pathname.slice(1));
            assert.equal(pick(allowed(), url.hostname, databases.at(-1)), pem, url.pathname);
        }
    });
    assert.deepEqual(databases.sort(), ['backup_restore', 'backup_test', 'cost_test', 'guard_test', 'startup_test']);
    // Exactly those four steps: not the TLS step, not another job, and not the whole job through GITHUB_ENV.
    assert.equal(ci.split(NAME).length - 1, 4);
    const tls = steps.find(step => step.includes('scripts/test-mysql-tls.mjs')) ?? '';
    assert.match(tls, /--require-secure-transport=ON/);
    assert.ok(!tls.includes('public_key'));
    assert.doesNotMatch(ci, /private_key\.pem|GITHUB_ENV|allowPublicKeyRetrieval|get-server-public-key|mysql_native_password/);
});

test('the consent container runner reads the key from the container it just started', t => {
    const runner = source(t, 'scripts/test-consent-databases.mjs');
    if (runner === undefined) return;
    assert.match(runner, /publicKey = pg \? undefined : docker\('exec', name, 'cat', '\/var\/lib\/mysql\/public_key\.pem'\)\.replace\(\/\\0\+\$\/, ''\)/);
    assert.match(runner, new RegExp(`${NAME}: publicKey\\b`));
    assert.ok(!runner.includes('private_key.pem'));
});
