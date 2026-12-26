import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, X509Certificate } from 'node:crypto';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { createSecureContext, TLSSocket } from 'node:tls';
import { openMySqlPool } from '../server/mysql-pool.js';
import { formatMySqlTlsProbe } from '../server/main.js';
import { needsMySqlTls, probeMySqlTls, probeMySqlUrl } from '../server/mysql-tls-probe.js';

/** One DER element. Everything here is shorter than 64 KiB. */
function der(tag: number, ...parts: Buffer[]): Buffer {
    const body = Buffer.concat(parts);
    const length = body.length < 128 ? [body.length] : body.length < 256 ? [0x81, body.length] : [0x82, body.length >> 8, body.length & 255];
    return Buffer.concat([Buffer.from([tag, ...length]), body]);
}
const hex = (value: string) => Buffer.from(value, 'hex');
/** A self-signed certificate for 127.0.0.1 and db.probe.test, built here because the image that runs these tests has no openssl command. */
function selfSigned(name: string): { key: string; cert: string } {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const ecdsaSha256 = der(0x30, hex('06082a8648ce3d040302'));
    const subject = der(0x30, der(0x31, der(0x30, hex('0603550403'), der(0x0c, Buffer.from(name)))));
    const time = (offset: number) => der(0x17, Buffer.from(new Date(Date.now() + offset).toISOString().replace(/[-:T]|\.\d+/g, '').slice(2)));
    const altName = der(0x30, hex('0603551d11'), der(0x04, der(0x30, der(0x87, hex('7f000001')), der(0x82, Buffer.from('db.probe.test')))));
    const isCa = der(0x30, hex('0603551d13'), hex('0101ff'), der(0x04, der(0x30, hex('0101ff'))));
    const body = der(0x30, hex('a003020102'), hex('020101'), ecdsaSha256, subject, der(0x30, time(-86400000), time(86400000)), subject,
        publicKey.export({ type: 'spki', format: 'der' }), der(0xa3, der(0x30, altName, isCa)));
    const raw = der(0x30, body, ecdsaSha256, der(0x03, hex('00'), sign('sha256', body, privateKey)));
    return { key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), cert: new X509Certificate(raw).toString() };
}
const { key, cert } = selfSigned('Probe Test CA');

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
function tlsServer(t: TestContext, seen: { plain: Buffer[]; secure: Buffer[] }, onLogin: (secure: TLSSocket) => void = () => {}): Promise<number> {
    return listen(t, socket => {
        const hello = greeting(0xffff);
        // Split across writes: the greeting may arrive in pieces.
        socket.write(hello.subarray(0, 6));
        setTimeout(() => socket.write(hello.subarray(6)), 20);
        socket.once('readable', () => {
            seen.plain.push(socket.read(36) as Buffer);
            const secure = new TLSSocket(socket, { isServer: true, secureContext: createSecureContext({ key, cert }) });
            secure.on('data', d => { seen.secure.push(d); onLogin(secure); });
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
    assert.deepEqual(wrongName.names, ['db.probe.test']);
    assert.ok(!('names' in trusted));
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

test('the real driver sends the login only to a server whose certificate carries the expected name', async t => {
    for (const [servername, code] of [['db.probe.test', undefined], ['db.wrong.test', 'HANDSHAKE_SSL_ERROR']] as const) {
        const seen = { plain: [] as Buffer[], secure: [] as Buffer[] };
        const port = await tlsServer(t, seen, s => s.destroy());
        const error = await openMySqlPool(`mysql://probe_user:hunter2-secret@127.0.0.1:${port}/app`, { ca: cert, servername }).then(() => undefined, e => e);
        assert.ok(error, 'the stand-in never accepts a login');
        assert.equal(seen.plain.length, 1, 'the real address was dialled');
        assert.ok(!Buffer.concat(seen.plain).includes('probe_user'));
        if (code) {
            assert.equal(error.code, code);
            assert.match(error.message, /does not match certificate's altnames/);
            assert.deepEqual(seen.secure, [], 'nothing is sent to a server with the wrong name');
        }
        else assert.ok(Buffer.concat(seen.secure).includes('probe_user'), 'the login goes through the verified connection');
    }
});

test('the real driver can open a second connection that resumes the first TLS session', async t => {
    const secureContext = createSecureContext({ key, cert });
    const reused: boolean[] = [];
    const reply = (sequence: number, payload: Buffer) => { const p = packet(payload); p[3] = sequence; return p; };
    const text = (value: string) => Buffer.concat([Buffer.from([value.length]), Buffer.from(value)]);
    const ok = hex('00000002000000'), eof = hex('fe00000200');
    const column = Buffer.concat([text('def'), text(''), text(''), text(''), text('version'), text(''), hex('0c2d00ff000000fd00001f0000')]);
    const port = await listen(t, socket => {
        socket.write(greeting(0xffff));
        socket.once('readable', () => {
            socket.read(36);
            const secure = new TLSSocket(socket, { isServer: true, secureContext });
            let loggedIn = false;
            secure.on('error', () => {});
            secure.on('data', d => {
                if (!loggedIn) {
                    loggedIn = true;
                    reused.push(secure.isSessionReused());
                    secure.write(reply(d[3]! + 1, ok));
                }
                else if (d.includes('SELECT VERSION()'))
                    secure.write(Buffer.concat([hex('01'), column, eof, text('8.0.46'), eof].map((payload, i) => reply(i + 1, payload))));
                else if (d[4] === 3) secure.write(reply(1, ok));
            });
        });
    });
    const pool = await openMySqlPool(`mysql://probe_user:hunter2-secret@127.0.0.1:${port}/app`, { ca: cert, servername: 'db.probe.test' });
    try {
        const held = [await pool.connect(), await pool.connect()];
        assert.deepEqual(reused, [false, true]);
        for (const c of held) c.release();
    }
    finally { await pool.end(); }
});
