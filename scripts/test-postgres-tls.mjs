/**
 * PostgreSQL certificate checks through the app's own openPool() and the real pg driver: a trusted chain with a matching
 * IPv4 or DNS subject alternative name connects, and a wrong name or an untrusted chain is rejected before any login data.
 * Reads only. Needs the openssl command, which GitHub's ubuntu-24.04 image and the existing MySQL TLS step already use.
 */
import assert from 'node:assert/strict';
import { lookup } from 'node:dns/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openPool, pgPoolConfig } from '../dist/server/postgres.js';
import { guardPostgres } from './pg-test-guard.mjs';
import { isLoopback } from './pg-test-target.mjs';
import { issueCertificates, tlsFront } from './pg-test-tls.mjs';

const MISMATCH = 'ERR_TLS_CERT_ALTNAME_INVALID';
const UNTRUSTED = ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY'];

export async function postgresTls(target) {
    const { authorities, certificates } = await issueCertificates({
        address: { issuer: 'trusted', san: 'IP:127.0.0.1' },
        otherAddress: { issuer: 'trusted', san: 'IP:127.0.0.2' },
        hostname: { issuer: 'trusted', san: 'DNS:localhost' },
        otherHostname: { issuer: 'trusted', san: 'DNS:database.invalid' },
        rogue: { issuer: 'untrusted', san: 'IP:127.0.0.1,DNS:localhost' },
    });
    const ca = authorities.trusted;

    /** Dials the front for one certificate and returns the rejection, or null after a real query. */
    const attempt = async (certificate, host) => {
        const front = await tlsFront(certificates[certificate], target);
        try {
            const url = new URL(target.url);
            url.hostname = host;
            url.port = String(front.port);
            const pool = await openPool(url.href, { ca });
            let failure = null;
            try {
                const { rows } = await pool.query('SELECT current_database() AS database');
                assert.equal(rows[0].database, target.database);
            } catch (error) {
                failure = error;
            } finally {
                await pool.end();
            }
            if (failure instanceof assert.AssertionError) throw failure;
            await front.settled();
            assert.equal(front.seen.plaintext, 0, 'TLS must never fall back to plaintext');
            assert.equal(front.seen.tlsRequests, 1);
            assert.equal(front.seen.upstream, failure ? 0 : 1, failure ? 'a rejected server must receive no login data' : 'the query must reach PostgreSQL');
            if (!failure) assert.match(front.seen.protocols[0], /^TLSv1\.[23]$/);
            return failure;
        } finally {
            await front.close();
        }
    };
    const rejectsName = (error, host, name) => {
        assert.equal(error?.code, MISMATCH, error ? `expected a host name rejection, got ${error.code ?? error.message}` : 'a wrong name was accepted');
        assert.equal(error.host, host);
        assert.equal(error.cert.subjectaltname, name);
    };

    const strict = pgPoolConfig(target.url, { ca }).ssl;
    assert.equal(strict.rejectUnauthorized, true);
    assert.equal(strict.ca, ca);
    assert.equal(strict.checkServerIdentity, undefined, 'the standard identity check must stay in place');

    // IPv4 identity: only the dialed address counts, not another address and not the name "localhost".
    assert.ifError(await attempt('address', '127.0.0.1'));
    rejectsName(await attempt('otherAddress', '127.0.0.1'), '127.0.0.1', 'IP Address:127.0.0.2');
    rejectsName(await attempt('hostname', '127.0.0.1'), '127.0.0.1', 'DNS:localhost');

    // DNS identity.
    const local = await lookup('localhost', { all: true });
    assert.ok(local.every(entry => isLoopback(entry.address)), 'localhost must resolve to loopback only');
    assert.ifError(await attempt('hostname', 'localhost'));
    rejectsName(await attempt('otherHostname', 'localhost'), 'localhost', 'DNS:database.invalid');

    // A correct name does not help a chain the client does not trust.
    for (const host of ['127.0.0.1', 'localhost']) {
        const error = await attempt('rogue', host);
        assert.ok(UNTRUSTED.includes(error?.code), `expected an untrusted chain, got ${error?.code ?? error?.message ?? 'a connection'}`);
    }
    console.log('PostgreSQL TLS: trusted IPv4 and DNS names accepted; wrong address, localhost-only certificate on an IP, wrong name and untrusted chain rejected before login passed.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    const target = await guardPostgres(openPool, process.env, { wholeDatabase: false });
    try {
        await postgresTls(target);
    } finally {
        await target.pool.end();
    }
}
