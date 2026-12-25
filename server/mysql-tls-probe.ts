import { connect as connectTcp, isIP } from 'node:net';
import { checkServerIdentity, connect as connectTls, type PeerCertificate } from 'node:tls';

export type MySqlTlsProbe =
    | { result: 'tls'; protocol: string | null; trusted: boolean; trustError?: string; hostMatches: boolean; names?: string[]; issuer?: string }
    | { result: 'tls_not_offered' }
    | { result: 'failed'; code: string };

const CLIENT_PROTOCOL_41 = 0x200;
const CLIENT_SSL = 0x800;
const CLIENT_SECURE_CONNECTION = 0x8000;
const MAX_GREETING = 4096;

/** The driver refused to ask for the server's RSA key over a connection without TLS. */
export function needsMySqlTls(error: unknown): boolean {
    return (error as { code?: unknown } | null)?.code === 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED';
}

/** Low capability bits of a version 10 greeting, or undefined for an error packet or another protocol. */
function capabilities(payload: Buffer): number | undefined {
    if (payload[0] !== 10) return undefined;
    const end = payload.indexOf(0, 1);
    // After the version: thread id (4), scramble (8), filler (1), then the low capability bits.
    const at = end + 14;
    return end < 0 || at + 2 > payload.length ? undefined : payload.readUInt16LE(at);
}

function sslRequest(): Buffer {
    const packet = Buffer.alloc(36);
    packet.writeUIntLE(32, 0, 3);
    packet[3] = 1;
    packet.writeUInt32LE(CLIENT_PROTOCOL_41 | CLIENT_SSL | CLIENT_SECURE_CONNECTION, 4);
    packet.writeUInt32LE(0x1000000, 8);
    packet[12] = 45; // utf8mb4
    return packet;
}

const printable = (text: string) => text.replace(/[^A-Za-z0-9 .*_-]/g, '?').slice(0, 100);
/** The DNS names a certificate is valid for. Its common name counts only when it lists no alternative names. */
function certificateNames(cert: PeerCertificate): string[] {
    const listed = (cert.subjectaltname ?? '').split(', ').filter(n => n.startsWith('DNS:')).map(n => n.slice(4));
    const common = cert.subject?.CN;
    return (listed.length ? listed : typeof common === 'string' ? [common] : []).slice(0, 10).map(printable);
}

const errorCode = (error: unknown): string => {
    const code = (error as { code?: unknown } | null)?.code;
    return typeof code === 'string' && /^[A-Z0-9_]{2,64}$/.test(code) ? code : 'UNKNOWN';
};

/**
 * Reports what TLS setting would work: does the server offer TLS, is its certificate trusted, and does it name this host?
 * Takes no credentials and closes the socket after the TLS handshake, before any login packet, so accepting an
 * untrusted certificate here exposes nothing. Never rejects.
 */
export function probeMySqlTls(host: string, port: number, options: { ca?: string; timeoutMs?: number } = {}): Promise<MySqlTlsProbe> {
    return new Promise(done => {
        const socket = connectTcp({ host, port });
        const finish = (outcome: MySqlTlsProbe) => {
            clearTimeout(timer);
            done(outcome);
            socket.destroy();
        };
        const fail = (error: unknown) => finish({ result: 'failed', code: errorCode(error) });
        const timer = setTimeout(() => finish({ result: 'failed', code: 'TIMEOUT' }), options.timeoutMs ?? 10000);
        let greeting: Buffer = Buffer.alloc(0);
        const onData = (chunk: Buffer) => {
            greeting = Buffer.concat([greeting, chunk]);
            const length = greeting.length < 4 ? 0 : greeting.readUIntLE(0, 3);
            if (length > MAX_GREETING) return finish({ result: 'failed', code: 'UNEXPECTED_GREETING' });
            if (greeting.length < 4 || greeting.length < 4 + length) return;
            socket.off('data', onData);
            const offered = capabilities(greeting.subarray(4, 4 + length));
            if (offered === undefined) return finish({ result: 'failed', code: 'UNEXPECTED_GREETING' });
            if (!(offered & CLIENT_SSL)) return finish({ result: 'tls_not_offered' });
            socket.write(sslRequest());
            // Chain and host name are reported separately, so neither may end the handshake.
            const secure = connectTls({ socket, ca: options.ca, rejectUnauthorized: false, checkServerIdentity: () => undefined,
                ...(isIP(host) ? {} : { servername: host }) }, () => {
                const cert = secure.getPeerCertificate();
                const issuer = cert.issuer?.CN;
                const hostMatches = !checkServerIdentity(host, cert);
                finish({
                    result: 'tls',
                    protocol: secure.getProtocol(),
                    trusted: secure.authorized,
                    ...(secure.authorized ? {} : { trustError: errorCode({ code: secure.authorizationError }) }),
                    hostMatches,
                    // A certificate for another host needs its name in DB_SSL_SERVERNAME.
                    ...(hostMatches ? {} : { names: certificateNames(cert) }),
                    ...(typeof issuer === 'string' ? { issuer: printable(issuer) } : {}),
                });
            });
            secure.on('error', fail);
        };
        socket.on('data', onData);
        socket.on('error', fail);
        socket.on('close', () => finish({ result: 'failed', code: 'CONNECTION_CLOSED' }));
    });
}

export async function probeMySqlUrl(url: string, timeoutMs?: number): Promise<MySqlTlsProbe> {
    const { hostname, port } = new URL(url);
    return probeMySqlTls(hostname.replace(/^\[|\]$/g, ''), Number(port || 3306), { timeoutMs });
}
