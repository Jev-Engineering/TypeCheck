/** Throwaway certificates and a loopback TLS front for the PostgreSQL certificate checks. Uses the openssl command. */
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createSecureContext, TLSSocket } from 'node:tls';
import { promisify } from 'node:util';

const run = promisify(execFile);
const SSL_REQUEST = Buffer.from([0x00, 0x00, 0x00, 0x08, 0x04, 0xd2, 0x16, 0x2f]);
// A private file replaces the system openssl.cnf, so local defaults cannot change what is issued.
const CONFIG = `[req]
prompt=no
distinguished_name=dn
[dn]
CN=TypeCheck throwaway test certificate
[ca]
basicConstraints=critical,CA:TRUE
keyUsage=critical,keyCertSign,cRLSign
subjectKeyIdentifier=hash
`;
const leafExtensions = san => `[leaf]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=serverAuth
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid
subjectAltName=${san}
`;

/**
 * Issues one leaf per entry of `leaves` ({ issuer, san }) from freshly made authorities and returns PEM text only.
 * Keys touch the disk just while openssl runs, in a mode 0700 folder that is removed on success and on failure.
 */
export async function issueCertificates(leaves) {
    const directory = await mkdtemp(join(tmpdir(), 'typecheck-pg-tls-'));
    const file = name => join(directory, name);
    const openssl = args => run('openssl', args, { cwd: directory, timeout: 30000, env: { PATH: process.env.PATH, OPENSSL_CONF: file('openssl.cnf') } });
    const newKey = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'];
    try {
        await writeFile(file('openssl.cnf'), CONFIG, { mode: 0o600 });
        const authorities = {};
        for (const issuer of new Set(Object.values(leaves).map(leaf => leaf.issuer))) {
            await openssl(['req', '-x509', ...newKey, '-days', '1', '-extensions', 'ca', '-keyout', `${issuer}.key`, '-out', `${issuer}.pem`]);
            authorities[issuer] = await readFile(file(`${issuer}.pem`), 'utf8');
        }
        const certificates = {};
        let serial = 1;
        for (const [name, { issuer, san }] of Object.entries(leaves)) {
            await writeFile(file('leaf.cnf'), leafExtensions(san), { mode: 0o600 });
            await openssl(['req', '-new', ...newKey, '-keyout', 'leaf.key', '-out', 'leaf.csr']);
            await openssl(['x509', '-req', '-in', 'leaf.csr', '-CA', `${issuer}.pem`, '-CAkey', `${issuer}.key`, '-set_serial', String(serial++),
                '-days', '1', '-extfile', 'leaf.cnf', '-extensions', 'leaf', '-out', 'leaf.pem']);
            certificates[name] = { cert: await readFile(file('leaf.pem'), 'utf8'), key: await readFile(file('leaf.key'), 'utf8') };
        }
        return { authorities, certificates };
    } catch (error) {
        throw new Error(`throwaway_certificate_failed: ${error.code === 'ENOENT' ? 'the openssl command is required' : error.stderr || error.message}`);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

/**
 * Answers PostgreSQL's SSLRequest on loopback with the given certificate, then relays to the already approved server.
 * The relay opens only when decrypted bytes arrive, so `upstream` stays 0 while a client rejects the certificate.
 */
export async function tlsFront({ cert, key }, target) {
    const secureContext = createSecureContext({ cert, key, minVersion: 'TLSv1.2' });
    const seen = { tlsRequests: 0, plaintext: 0, upstream: 0, protocols: [] };
    const sockets = new Set();
    const track = socket => {
        sockets.add(socket);
        socket.on('error', () => socket.destroy());
        socket.on('close', () => sockets.delete(socket));
        return socket;
    };
    const server = createServer(socket => {
        track(socket);
        socket.once('data', first => {
            if (!first.equals(SSL_REQUEST)) {
                seen.plaintext++;
                socket.destroy();
                return;
            }
            seen.tlsRequests++;
            socket.pause();
            socket.write('S');
            const secure = track(new TLSSocket(socket, { isServer: true, secureContext }));
            secure.once('data', startup => {
                seen.upstream++;
                seen.protocols.push(secure.getProtocol());
                secure.pause();
                const relay = track(connect(target.port, target.host.replace(/^\[|\]$/g, '')));
                relay.once('connect', () => {
                    relay.write(startup);
                    secure.pipe(relay).pipe(secure);
                });
                relay.on('close', () => secure.destroy());
                secure.on('close', () => relay.destroy());
            });
        });
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    return {
        port: server.address().port,
        seen,
        /** Resolves once every connection has closed, so `seen` includes the last bytes a client sent. */
        settled: async () => {
            for (let i = 0; sockets.size && i < 200; i++) await sleep(10);
            if (sockets.size) throw new Error('tls_front_connections_still_open');
        },
        close: async () => {
            const closed = new Promise(resolve => server.close(resolve));
            for (const socket of sockets) socket.destroy();
            await closed;
        },
    };
}
