/**
 * Decides which address a destructive database test may use, before any connection is opened.
 * Shared by the PostgreSQL and MySQL guards. Nothing here writes, and no message carries the URL or password.
 */
import { lookup } from 'node:dns/promises';
import { setTimeout as sleep } from 'node:timers/promises';

/** Databases that CI and the pack runner create for these suites and throw away afterwards. */
export const DISPOSABLE_DATABASES = Object.freeze(['guard_test', 'pack_test']);

/**
 * scripts/test-compose.mjs tests a database named "guard", which is also the name a real docker-compose.yml deployment
 * uses. It is accepted only with that runner's published fixture login, and never on the deployment's port 5432.
 */
const COMPOSE_FIXTURE = Object.freeze({ database: 'guard', username: 'guard', password: 'isolated-test-only-password' });

const ENGINES = Object.freeze({
    postgres: { protocols: ['postgres:', 'postgresql:'], scheme: 'postgresql' },
    mysql: { protocols: ['mysql:'], scheme: 'mysql' },
});

/** Settings that let the environment, rather than the reviewed URL, choose the server, role or session options. */
const PG_REDIRECTS = Object.freeze(['PGHOSTADDR', 'PGSERVICE', 'PGSERVICEFILE', 'PGOPTIONS']);

export class UnsafeTestDatabase extends Error {
    constructor(reasons) {
        super(`database_test_refused: ${reasons.join(', ')}. Nothing was changed. Use an idle, empty, disposable loopback database (${DISPOSABLE_DATABASES.join(' or ')}).`);
        this.name = 'UnsafeTestDatabase';
        this.reasons = Object.freeze([...reasons]);
    }
}

const refuse = (...reasons) => { throw new UnsafeTestDatabase(reasons); };

export function engineOf(raw) {
    const scheme = /^([a-z]+):\/\//.exec(raw ?? '')?.[1];
    if (scheme === 'mysql') return 'mysql';
    if (scheme === 'postgres' || scheme === 'postgresql') return 'postgres';
    return refuse(raw ? 'unsupported_scheme' : 'test_database_url_required');
}

export function isLoopback(address) {
    return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(address) || address === '::1';
}

/** Reads the parsed parts, never a pattern over the whole URL, and refuses whatever a driver could read differently. */
export function parseTarget(env, engine) {
    if (env.ALLOW_DATABASE_TESTS !== 'true') refuse('allow_database_tests_required');
    const raw = env.TEST_DATABASE_URL;
    if (!raw) refuse('test_database_url_required');
    // URL silently drops tabs and newlines and rewrites backslashes for some schemes.
    if (/[\s\\]/.test(raw)) refuse('malformed_url');
    let url;
    // The native error carries the whole input, password included, so it is not passed on.
    try { url = new URL(raw); } catch { return refuse('malformed_url'); }

    const { protocols, scheme } = ENGINES[engine];
    if (!protocols.includes(url.protocol)) refuse('unsupported_scheme');
    // Drivers accept host, port, user, database and options as query parameters that override the visible URL.
    if (url.search || url.hash || raw.includes('?') || raw.includes('#')) refuse('url_parameters_not_allowed');
    // Exact text only: this excludes sockets, host lists, percent-encoding, short IPv4 forms and look-alike domains.
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) refuse('host_not_loopback');
    if (!url.port) refuse('explicit_port_required');
    if (!url.username) refuse('explicit_user_required');

    const database = url.pathname.slice(1);
    let username, password;
    try {
        username = decodeURIComponent(url.username);
        password = decodeURIComponent(url.password);
    } catch { refuse('malformed_url'); }
    const composeFixture = engine === 'postgres'
        && database === COMPOSE_FIXTURE.database
        && username === COMPOSE_FIXTURE.username
        && password === COMPOSE_FIXTURE.password
        && url.port !== '5432';
    if (!DISPOSABLE_DATABASES.includes(database) && !composeFixture) refuse('database_name_not_disposable');

    if (engine === 'postgres') {
        const set = name => env[name] !== undefined && env[name] !== '';
        const conflicts = PG_REDIRECTS.filter(set);
        const explicit = { PGHOST: url.hostname, PGPORT: url.port, PGUSER: username, PGDATABASE: database };
        for (const [name, value] of Object.entries(explicit)) {
            if (set(name) && env[name] !== value) conflicts.push(name);
        }
        if (conflicts.length) refuse(...conflicts.map(name => `environment_override_${name}`));
    }

    return {
        engine,
        host: url.hostname,
        port: Number(url.port),
        username,
        database,
        urlFor: host => `${scheme}://${url.username}${url.password ? `:${url.password}` : ''}@${host}:${url.port}/${database}`,
    };
}

/** Replaces localhost by the loopback address it resolves to, so the checked address is the one every pool dials. */
export async function resolveTarget(env, engine, resolver = lookup) {
    const { urlFor, ...target } = parseTarget(env, engine);
    let host = target.host;
    if (host === 'localhost') {
        const addresses = (await resolver('localhost', { all: true })).map(entry => entry.address);
        if (!addresses.length || !addresses.every(isLoopback)) refuse('localhost_not_loopback');
        const ipv4 = addresses.find(address => address !== '::1');
        host = ipv4 ?? '[::1]';
    }
    return Object.freeze({ ...target, host, url: urlFor(host) });
}

/** A previous test process may still be closing its sessions. Only these reasons are worth a short wait. */
const TRANSIENT = new Set(['other_sessions_active', 'typecheck_lock_held']);

/** Repeats a read-only inspection until it reports nothing. Throws for any lasting reason. */
export async function requireIdle(inspect, env, waitMs = 3000) {
    const deadline = Date.now() + waitMs;
    let reasons = await inspect();
    while (reasons.length && reasons.every(reason => TRANSIENT.has(reason)) && Date.now() < deadline) {
        await sleep(100);
        reasons = await inspect();
    }
    if (reasons.length) refuse(...reasons);
    // Set only by the no-mutation regression: a run it expects to be refused must still stop here if it is not.
    if (env.DATABASE_GUARD_PROBE) refuse('probe_was_approved');
}
