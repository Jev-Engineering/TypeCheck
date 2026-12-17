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

test('nested, cut-off and header-style credentials fail closed', () => {
    for (const line of [
        // Objects and arrays under a sensitive key, in JSON, escaped JSON and single-quote forms
        `{"credentials":{"user":"u","pass":"${secret}"}}`,
        `{"secrets":["${secret}"]}`,
        `{"msg":"{\\"credentials\\":{\\"user\\":\\"u\\",\\"value\\":\\"${secret}\\"}}"}`,
        `{"msg":"{\\"secrets\\":[\\"${secret}\\"]}"}`,
        `{'credentials': {'value': '${secret}'}}`,
        `{'secrets': ['${secret}']}`,
        `{\n  "secrets": [\n    "${secret}"\n  ]\n}`,
        // A log line cut inside the value
        `{"token":"${secret}`,
        `"password": "${secret}`,
        `{"msg":"{\\"token\\":\\"${secret}`,
        `api_key='${secret}`,
        `secret: "a \\" ${secret}`,
        // pass keys, empty URL users, every cookie, space-separated API key headers
        `pass=${secret}`,
        `DB_PASS=${secret} next`,
        `{"pass":"${secret}"}`,
        `redis://:${secret}@cache:6379/0`,
        `Cookie: theme=dark; sid=${secret}; csrf=${secret}`,
        `Set-Cookie: sid=${secret}; Path=/; HttpOnly`,
        `x-api-key ${secret}`,
        `X-Auth-Token  ${secret} rest`,
    ]) assert.doesNotMatch(redact(line), new RegExp(secret), line);
});

test('fail-closed redaction stops at the end of the line and spares look-alike words', () => {
    assert.equal(redact('{"credentials":{"user":"u","pass":"x"}}'), '{"credentials":<redacted>');
    assert.equal(redact('{"token":"x'), '{"token":"<redacted>"');
    assert.equal(redact('token="x\nnext line ok'), 'token="<redacted>"\nnext line ok');
    assert.equal(redact('{"secrets":["x"]\nnext line ok'), '{"secrets":<redacted>\nnext line ok');
    assert.equal(redact('redis://:pw@cache:6379/0'), 'redis://<redacted>@cache:6379/0');
    assert.equal(redact('Cookie: a=1; b=2\nnext line ok'), 'Cookie: <redacted>\nnext line ok');
    assert.equal(redact('{"headers":{"cookie":"a=1; b=2"},"ok":1}'), '{"headers":{"cookie":"<redacted>"},"ok":1}');
    assert.equal(redact('x-api-key abc rest'), 'x-api-key <redacted> rest');
    for (const line of ['tests passed=12 bypass=on compass: north', '{"passed":true,"applied":["002"]}', 'http://[::1]:3000/health', 'x-request-id abc'])
        assert.equal(redact(line), line);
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
    redact('a'.repeat(200000)); redact('token'.repeat(40000)); redact('_pass'.repeat(40000)); redact('{"token":"a\\"'.repeat(20000)); redact('x-api-key '.repeat(20000));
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
