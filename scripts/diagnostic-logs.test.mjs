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
        // Short sensitive keys as whole words
        `auth=${secret}`,
        `{"pw":"${secret}"}`,
        `USER_PW=${secret}`,
        `jwt: ${secret}`,
        `session=${secret}`,
        `session.id=${secret}`,
        `{"sid":"${secret}"}`,
        `{'auth': {'user': 'u', 'value': '${secret}'}}`,
        // Header names longer than the bounded pattern still have their value hidden
        `${'x-key-'.repeat(2700)} ${secret}`,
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
    for (const line of ['tests passed=12 bypass=on compass: north', '{"passed":true,"applied":["002"]}', 'http://[::1]:3000/health', 'x-request-id abc',
        'author=bob sessions=3 sidebar=on oauth2=enabled'])
        assert.equal(redact(line), line);
});

test('Discord bot tokens and JWTs are redacted wherever they appear', () => {
    // Fake values, joined at run time so secret scanners do not mistake the fixture for a credential.
    const discord = ['MTIzNDU2Nzg5MDEyMzQ1Njc4', 'GaBcDe', 'abcdefghijklmnopqrstuvwxyz0123'].join('.');
    const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxIn0', 'c2lnbmF0dXJlX3ZhbHVl'].join('.');
    assert.equal(redact(`gateway login with ${discord} failed`), 'gateway login with <redacted> failed');
    assert.equal(redact(`got ${jwt}`), 'got <redacted>');
    assert.equal(redact(`id-${jwt}.tail ok`), 'id-<redacted>.tail ok');
    assert.equal(redact(`a.${jwt}.${jwt}`), 'a.<redacted>.<redacted>');
    assert.equal(redact('not_eyJabc.def.ghi'), 'not_eyJabc.def.ghi');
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

test('redaction time grows linearly on worst-case lines anyone can log', () => {
    // Each line is about 16 KB, the most a request path can carry. Before the patterns were bounded,
    // the first took about 23 s; each now takes a few milliseconds.
    for (const line of [
        `{"path":"/api/auth/${'x-key-'.repeat(2700)}"}`, // header-style names with no value
        `GET /api/auth/${'x-auth'}${'a'.repeat(16000)}`,
        ('x-key-'.repeat(11) + ' '.repeat(200) + ',').repeat(60), // names followed by spaces but no value
        'tokentoken'.repeat(1600), // sensitive words with no separator
        ('token'.repeat(28) + ' '.repeat(200) + ',').repeat(48),
        'pass.'.repeat(3200), 'session-'.repeat(2000),
        'a.'.repeat(8000), 'a-'.repeat(8000), // URL scheme look-alikes
        'eyJ-'.repeat(4000), 'eyJa.'.repeat(3200), // JWT look-alikes
        '{"token":"' + '\\'.repeat(16000),
    ]) {
        const started = process.hrtime.bigint();
        redact(line);
        const ms = Number(process.hrtime.bigint() - started) / 1e6;
        assert.ok(ms < 250, `${line.slice(0, 40)}... took ${ms.toFixed(0)} ms`);
    }
    // 64 times the input takes about 64 times as long; quadratic patterns would take about 4096 times as long.
    const time = line => { const started = process.hrtime.bigint(); redact(line); return Number(process.hrtime.bigint() - started) / 1e6; };
    for (const [unit, count] of [['x-key-', 1000], ['a.', 3000], ['eyJ-', 1500], ['tokentoken', 600]]) {
        const small = Math.max(0.5, Math.min(...[1, 2, 3].map(() => time(unit.repeat(count))))), large = time(unit.repeat(count * 64));
        assert.ok(large < small * 640, `${unit}: 64x the input took ${(large / small).toFixed(0)}x as long`);
    }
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
