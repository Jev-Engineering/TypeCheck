import test, { after, before, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSecureContext, TLSSocket } from 'node:tls';
import { formatMySqlTlsProbe } from '../server/main.js';
import { needsMySqlTls, probeMySqlTls, probeMySqlUrl } from '../server/mysql-tls-probe.js';

let dir = '', key = '', cert = '';
before(() => {
    dir = mkdtempSync(join(tmpdir(), 'mysql-tls-probe-'));
    writeFileSync(join(dir, 'cnf'), '[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=Probe Test CA\n[ext]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\n');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-config', join(dir, 'cnf'),
        '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')], { stdio: 'ignore' });
    key = readFileSync(join(dir, 'key.pem'), 'utf8');
    cert = readFileSync(join(dir, 'cert.pem'), 'utf8');
});
after(() => rmSync(dir, { recursive: true, force: true }));

function packet(payload: Buffer): Buffer {
    const header = Buffer.alloc(4);
    header.writeUIntLE(payload.length, 0, 3);
    return Buffer.concat([header, payload]);
}
function greeting(capabilities: number): Buffer {
    const low = Buffer.alloc(2);
    low.writeUInt16LE(capabilities);
    return packet(Buffer.concat([Buffer.from('\x0a8.0.40\0'), Buffer.alloc(13), low, Buffer.alloc(30)]));
}
async function listen(t: TestContext, onSocket: (socket: Socket) => void): Promise<number> {
    const sockets = new Set<Socket>();
    const server = createServer(socket => { sockets.add(socket); socket.on('error', () => {}); onSocket(socket); });
    await new Promise<void>(ready => server.listen(0, '127.0.0.1', ready));
    t.after(() => { for (const s of sockets) s.destroy(); server.close(); });
    return (server.address() as AddressInfo).port;
}
/** A MySQL server up to the TLS handshake. Records everything the client sends before and after it. */
function tlsServer(t: TestContext, seen: { plain: Buffer[]; secure: Buffer[] }): Promise<number> {
    return listen(t, socket => {
        const hello = greeting(0xffff);
        // Split across writes: the greeting may arrive in pieces.
        socket.write(hello.subarray(0, 6));
        setTimeout(() => socket.write(hello.subarray(6)), 20);
        socket.once('readable', () => {
            seen.plain.push(socket.read(36) as Buffer);
            const secure = new TLSSocket(socket, { isServer: true, secureContext: createSecureContext({ key, cert }) });
            secure.on('data', d => seen.secure.push(d));
            secure.on('error', () => {});
        });
    });
}

test('the probe reports an untrusted certificate and sends nothing but the TLS request', async t => {
    const seen = { plain: [] as Buffer[], secure: [] as Buffer[] };
    const port = await tlsServer(t, seen);
    const probe = await probeMySqlUrl(`mysql://guard:hunter2-secret@127.0.0.1:${port}/app`);
    assert.deepEqual(probe, { result: 'tls', protocol: 'TLSv1.3', trusted: false, trustError: 'DEPTH_ZERO_SELF_SIGNED_CERT',
        hostMatches: true, issuer: 'Probe Test CA' });
    await new Promise(r => setTimeout(r, 50));
    assert.equal(seen.plain.length, 1);
    assert.equal(seen.plain[0]!.readUIntLE(0, 3), 32);
    assert.ok(seen.plain[0]!.readUInt32LE(4) & 0x800);
    assert.ok(seen.plain[0]!.subarray(13).every(b => b === 0), 'no user name or password follows the header');
    assert.deepEqual(seen.secure, []);
    assert.doesNotMatch(formatMySqlTlsProbe(probe), /guard|hunter2|127\.0\.0\.1/);
});

test('the probe reports trust and host name separately', async t => {
    const port = await tlsServer(t, { plain: [], secure: [] });
    const trusted = await probeMySqlTls('127.0.0.1', port, { ca: cert });
    assert.ok(trusted.result === 'tls' && trusted.trusted && trusted.hostMatches && !('trustError' in trusted));
    const wrongName = await probeMySqlTls('localhost', port, { ca: cert });
    assert.ok(wrongName.result === 'tls' && wrongName.trusted && !wrongName.hostMatches);
});

test('the probe never rejects when the server has no TLS, refuses, hangs up, stalls or is absent', async t => {
    const probe = (port: number) => probeMySqlTls('127.0.0.1', port, { timeoutMs: 300 });
    assert.deepEqual(await probe(await listen(t, s => s.write(greeting(0xffff & ~0x800)))), { result: 'tls_not_offered' });
    assert.deepEqual(await probe(await listen(t, s => s.write(packet(Buffer.from('\xff\x10\x04Too many connections', 'latin1'))))),
        { result: 'failed', code: 'UNEXPECTED_GREETING' });
    assert.deepEqual(await probe(await listen(t, s => s.write('HTTP/1.1 400 Bad Request\r\n\r\n'))), { result: 'failed', code: 'UNEXPECTED_GREETING' });
    assert.deepEqual(await probe(await listen(t, s => s.end())), { result: 'failed', code: 'CONNECTION_CLOSED' });
    assert.deepEqual(await probe(await listen(t, () => {})), { result: 'failed', code: 'TIMEOUT' });
    const closed = createServer();
    await new Promise<void>(ready => closed.listen(0, '127.0.0.1', ready));
    const { port } = closed.address() as AddressInfo;
    await new Promise(done => closed.close(done));
    assert.deepEqual(await probe(port), { result: 'failed', code: 'ECONNREFUSED' });
});

test('only the driver refusing to request the server key starts a probe', () => {
    assert.ok(needsMySqlTls(Object.assign(new Error('x'), { code: 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED' })));
    for (const other of [Object.assign(new Error('x'), { code: 'ER_ACCESS_DENIED_ERROR' }), new Error('x'), null, undefined])
        assert.equal(needsMySqlTls(other), false);
});
