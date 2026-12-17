import test from 'node:test';
import assert from 'node:assert/strict';
import { redact, formatLogs } from './diagnostic-logs.mjs';

const secret = 's3cr3t-Value_123';

test('credentials in common log shapes are redacted', () => {
    for (const line of [
        `{"token":"${secret}","ok":1}`,
        `{"client_secret": "${secret}"}`,
        `KEY="${secret}" next`,
        `api_key='${secret}'`,
        `DISCORD_BOT_TOKEN=${secret}`,
        `password=${secret}&user=bob`,
        `token = ${secret}, other`,
        `Authorization: Bearer ${secret}`,
        `authorization=Basic ${secret}`,
        `"authorization":"Bot ${secret}"`,
        `sent header Bearer ${secret}`,
        `{"msg":"{\\"client_secret\\":\\"${secret}\\",\\"a\\":1}"}`,
        `secret: "a \\" ${secret}"`,
        `connect mysql://typecheck:${secret}@db.example:3306/app failed`,
        `DATABASE_URL=postgres://user:${secret}@host/db`,
        `cookie: session=${secret}`,
    ]) assert.doesNotMatch(redact(line), new RegExp(secret), line);
});

test('Discord bot tokens and JWTs are redacted wherever they appear', () => {
    // Fake values, joined at run time so secret scanners do not mistake the fixture for a credential.
    const discord = ['MTIzNDU2Nzg5MDEyMzQ1Njc4', 'GaBcDe', 'abcdefghijklmnopqrstuvwxyz0123'].join('.');
    const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxIn0', 'c2lnbmF0dXJlX3ZhbHVl'].join('.');
    assert.equal(redact(`gateway login with ${discord} failed`), 'gateway login with <redacted> failed');
    assert.equal(redact(`got ${jwt}`), 'got <redacted>');
});

test('redaction keeps the shape and leaves ordinary diagnostics readable', () => {
    assert.equal(redact('{"token":"x","ok":1}'), '{"token":"<redacted>","ok":1}');
    assert.equal(redact('Authorization: Bearer abc.def'), 'Authorization: <redacted>');
    assert.equal(redact('mysql://user:pass@db:3306/app'), 'mysql://<redacted>@db:3306/app');
    assert.equal(redact('password=x&user=bob'), 'password=<redacted>&user=bob');
    for (const line of ['Server listening on port 3000', 'GET /api/health 200 12ms', '{"event":"database_migration","applied":["002"]}', 'https://example.com/api/ready'])
        assert.equal(redact(line), line);
});

test('redaction stays fast on long lines', () => {
    const started = Date.now();
    redact('a'.repeat(200000)); redact('token'.repeat(40000));
    assert.ok(Date.now() - started < 5000);
});

test('platform log entries are formatted as timestamp, level and redacted message', () => {
    const lines = formatLogs({ data: [
        { timestamp: '2026-10-17T00:00:00Z', level: 'INFO', message: `ready token=${secret}` },
        { timestamp: '2026-10-17T00:00:01Z', level: 'ERROR', message: { password: secret } },
        { message: 'no metadata' },
    ] });
    assert.deepEqual(lines, [
        '2026-10-17T00:00:00Z INFO ready token=<redacted>',
        '2026-10-17T00:00:01Z ERROR {"password":"<redacted>"}',
        'null null no metadata',
    ]);
    assert.deepEqual(formatLogs({}), []);
    assert.deepEqual(formatLogs(null), []);
});
