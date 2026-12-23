import assert from 'node:assert/strict';
import { test } from 'node:test';
import { databaseConfig } from '../server/config.js';
import { AppError } from '../shared/domain.js';

const env = { DB_USER: 'app', DB_PASSWORD: 'synthetic-password', DB_NAME: 'tc' };
const invalidHost = (e: unknown) => e instanceof AppError && e.code === 'invalid_DB_HOST';

test('DB_HOST keeps accepting plain and bracketed IPv6, IPv4-mapped, IPv4 and host names', () => {
    for (const [host, hostname] of [
        ['::1', '[::1]'],
        ['[::1]', '[::1]'],
        ['::', '[::]'],
        ['2001:db8::10', '[2001:db8::10]'],
        ['[2001:DB8::10]', '[2001:db8::10]'],
        ['2001:db8:1:2:3:4:5:6', '[2001:db8:1:2:3:4:5:6]'],
        ['fe80::1', '[fe80::1]'],
        ['[fe80::1]', '[fe80::1]'],
        ['::ffff:192.0.2.7', '[::ffff:c000:207]'],
        ['[::ffff:192.0.2.7]', '[::ffff:c000:207]'],
        ['::ffff:c000:207', '[::ffff:c000:207]'],
        ['192.0.2.7', '192.0.2.7'],
        ['localhost', 'localhost'],
        ['db', 'db'],
        ['db-1.internal.example', 'db-1.internal.example'],
    ] as const) {
        const url = new URL(databaseConfig({ ...env, DB_HOST: host }).url);
        assert.equal(url.protocol, 'mysql:', host);
        // The WHATWG parser leaves hosts of non-special schemes as written, so compare in canonical form.
        assert.equal(new URL(`http://${url.hostname}`).hostname, hostname, host);
        assert.equal(url.port, '3306', host);
        assert.equal(url.pathname, '/tc', host);
    }
});

test('DB_HOST rejects IPv6 zone IDs in every spelling', () => {
    for (const address of ['fe80::1', '::1', '2001:db8::1', '::ffff:192.0.2.7', 'fe80::1:2:3:4']) {
        for (const zone of ['%eth0', '%25eth0', '%2525eth0', '%1', '%251', '%en0.100', '%', '%25', '%eth0%25', '%65th0']) {
            for (const host of [`${address}${zone}`, `[${address}${zone}]`, `[${address}]${zone}`]) {
                assert.throws(() => databaseConfig({ ...env, DB_HOST: host }), invalidHost, host);
            }
        }
    }
});

test('DB_HOST rejects malformed literals and anything that could change the rest of the URL', () => {
    for (const host of [
        '[]', '[::1', '::1]', '[[::1]]', ':::1', '::g', '[localhost]', '[192.0.2.7]', '::ffff:999.0.2.7',
        'db%2Einternal', 'db%', 'db.example:3307', 'db/x', 'user@db', 'db?x=1', 'db#x', 'db host', ' db', 'db\n', '::1\n', '[::1]\n',
    ]) {
        assert.throws(() => databaseConfig({ ...env, DB_HOST: host }), invalidHost, JSON.stringify(host));
    }
});
