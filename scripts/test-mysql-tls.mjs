import assert from 'node:assert/strict';
import { openMySqlPool } from '../dist/server/mysql.js';
import { probeMySqlTls } from '../dist/server/mysql-tls-probe.js';
assert.equal(process.env.ALLOW_DATABASE_TESTS, 'true');
const url = new URL(process.env.TEST_DATABASE_URL);
assert.equal(url.protocol, 'mysql:');
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));
assert.ok(process.env.TEST_MYSQL_TLS_CA, 'Supply the disposable server public CA certificate.');
await assert.rejects(openMySqlPool(url.href, {}));
console.log('PASS: untrusted TLS certificate rejected.');
const pool = await openMySqlPool(url.href, { ca: process.env.TEST_MYSQL_TLS_CA });
try {
    const r = await pool.query("SHOW SESSION STATUS LIKE 'Ssl_cipher'");
    assert.ok(r.rows[0].Value);
    console.log('PASS: trusted TLS connection with matching host identity and encrypted query.');
} finally { await pool.end(); }
// The container's certificate is valid for localhost and 127.0.0.1.
const named = await openMySqlPool(url.href, { ca: process.env.TEST_MYSQL_TLS_CA, servername: 'localhost' });
try {
    // Held together, so the second one is a new connection that resumes the first one's TLS session.
    const held = [await named.connect(), await named.connect()];
    const status = async (c, name) => (await c.query(`SHOW SESSION STATUS LIKE '${name}'`)).rows[0].Value;
    for (const c of held) assert.ok(await status(c, 'Ssl_cipher'));
    assert.equal(Number(await status(held[1], 'Ssl_sessions_reused')), 1);
    for (const c of held) c.release();
} finally { await named.end(); }
console.log('PASS: a second connection that resumes the TLS session is accepted.');
await assert.rejects(openMySqlPool(url.href, { ca: process.env.TEST_MYSQL_TLS_CA, servername: 'db.wrong.test' }), { code: 'HANDSHAKE_SSL_ERROR', message: /does not match certificate's altnames/ });
console.log('PASS: TLS connection verified against a separate server name, and refused for a wrong one.');
const host = url.hostname.replace(/^\[|\]$/g, ''), port = Number(url.port || 3306);
const untrusted = await probeMySqlTls(host, port);
assert.equal(untrusted.result, 'tls');
assert.equal(untrusted.trusted, false);
const trusted = await probeMySqlTls(host, port, { ca: process.env.TEST_MYSQL_TLS_CA });
assert.equal(trusted.result, 'tls');
assert.equal(trusted.trusted, true);
assert.equal(trusted.hostMatches, true);
console.log('PASS: TLS probe reports certificate trust and host identity without logging in.');
