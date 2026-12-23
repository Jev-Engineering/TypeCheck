import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { isSensitiveKey, redactLine, redactLogText } from './redact-logs.mjs';

test('redacts JSON strings, nested objects, arrays, escaped JSON, and truncated JSON', () => {
    const cases = [
        ['{"token":"super-secret-value","ok":true}', 'super-secret-value'],
        ['2026-10-17T12:00:00Z INFO {"api_key":"sk_secret_123","nested":{"password":"p\\"quoted\\"w","db_pass":"my-pass"}}', 'sk_secret_123'],
        ['2026-10-17T12:00:00Z ERROR {"credentials":{"user":"admin_u","pass":"admin_p"},"tokens":["tok_one","tok_two"]}', 'admin_p'],
        ['2026-10-17T12:00:00Z ERROR [{"credentials":{"user":"arr_u","pass":"arr_p"}}]', 'arr_u'],
        ['{"event":"err","body":"{\\"token\\":\\"nested_escaped_secret\\"}"}', 'nested_escaped_secret'],
        ['2026-10-17T12:00:00Z ERROR {"token":"truncated_secret_123","extra":"cut off', 'truncated_secret_123'],
        ['2026-10-17T12:00:00Z ERROR {"token":"truncated_secret_no_close', 'truncated_secret_no_close'],
        ['2026-10-17T12:00:00Z ERROR {"token":"truncated_with_trailing_bs\\', 'truncated_with_trailing_bs'],
        ['2026-10-17T12:00:00Z ERROR body="{\\"password\\":\\"p\\\\\\"q\\"}"', 'p\\\\\\"q'],
        ['2026-10-17T12:00:00Z ERROR body="{\\"password\\":\\"a\\\\\\\\\\"}"', 'a\\\\\\\\'],
        ['2026-10-17T12:00:00Z ERROR body="{\\"token\\":\\"truncated_escaped_secret"', 'truncated_escaped_secret'],
        ['2026-10-17T12:00:00Z ERROR {"tokens":["tok_a","tok_b"]} trailing', 'tok_a'],
        ['2026-10-17T12:00:00Z ERROR {"tokens":["tok_a","tok_b"]} trailing', 'tok_b'],
        ['2026-10-17T12:00:00Z ERROR {"tokens":["a]b","tok_after_bracket"]} trailing', 'tok_after_bracket'],
        ['2026-10-17T12:00:00Z ERROR {"tokens":["tok_c","tok_truncated', 'tok_truncated'],
        ['2026-10-17T12:00:00Z ERROR {"secret_pins":[1234,5678]} trailing', '5678'],
        ['2026-10-17T12:00:00Z ERROR {"credentials":{"user":"u_trail","pass":"p_trail"}} trailing', 'u_trail'],
        ['2026-10-17T12:00:00Z ERROR secret={"v":"prefixed_obj_secret"}', 'prefixed_obj_secret'],
        ['2026-10-17T12:00:00Z ERROR credentials: {"u":"prefixed_u","v":"prefixed_v"}', 'prefixed_v'],
        ['{"secret_pin":987654,"hasToken":true,"token":null}', '987654'],
    ];
    for (const [input, secret] of cases) {
        const out = redactLogText(input);
        assert.doesNotMatch(out, new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), input);
        assert.match(out, /<redacted>/, input);
    }
    const nested = redactLine('2026-10-17T12:00:00Z ERROR {"credentials":{"user":"admin_u","pass":"admin_p"},"tokens":["tok_one","tok_two"]}');
    assert.doesNotMatch(nested, /admin_u|admin_p|tok_one|tok_two/);
    const jsonParsed = JSON.parse(nested.slice(nested.indexOf('{')));
    assert.deepEqual(jsonParsed, { credentials: { user: '<redacted>', pass: '<redacted>' }, tokens: ['<redacted>', '<redacted>'] });
});

test('redacts quoted and unquoted key=val and key:val assignments', () => {
    const line = [
        'KEY="quoted secret with spaces"',
        "DISCORD_CLIENT_SECRET='single_secret_val'",
        'DISCORD_BOT_TOKEN=plain_bot_tok',
        'MYSQL_PWD=mysql_pwd_secret',
        'pass=short_pass_secret',
        'password: unquoted-pass',
        'x-api-key: header-secret-key',
        'GDDY_PAT=`backtick-pat`',
        'https://api.example.com/hook?token=query_tok&api_key=query_key&page=2',
        "obj={'secret': 'single_map_secret', 'api_key': \"double_map_secret\"}",
    ].join(' ');
    const out = redactLogText(line);
    for (const secret of [
        'quoted secret with spaces',
        'single_secret_val',
        'plain_bot_tok',
        'mysql_pwd_secret',
        'short_pass_secret',
        'unquoted-pass',
        'header-secret-key',
        'backtick-pat',
        'query_tok',
        'query_key',
        'single_map_secret',
        'double_map_secret',
    ]) {
        assert.equal(out.includes(secret), false, `leaked ${secret} in: ${out}`);
    }
    assert.match(out, /KEY="<redacted>"/);
    assert.match(out, /DISCORD_CLIENT_SECRET='<redacted>'/);
    assert.match(out, /DISCORD_BOT_TOKEN=<redacted>/);
    assert.match(out, /page=2/);

    // Truncated/unclosed quoted assignments at EOL (double, single, backtick) must not leak.
    for (const [input, secret] of [
        ['2026-10-17T12:00:00Z ERROR KEY="truncated_double_secret', 'truncated_double_secret'],
        ["2026-10-17T12:00:00Z ERROR KEY='truncated_single_secret", 'truncated_single_secret'],
        ['2026-10-17T12:00:00Z ERROR KEY=`truncated_backtick_secret', 'truncated_backtick_secret'],
        ["2026-10-17T12:00:00Z ERROR {'token': 'truncated_js_single", 'truncated_js_single'],
    ]) {
        const redacted = redactLogText(input);
        assert.equal(redacted.includes(secret), false, `leaked ${secret} in: ${redacted}`);
        assert.match(redacted, /<redacted>/);
    }
});

test('redacts Authorization, Bearer, Basic, Bot, sso-key, Digest, and Cookie headers', () => {
    const lines = [
        'Authorization: Bearer live-bearer-token-123.abc.def',
        'authorization: basic dXNlcjpwYXNz==',
        'Proxy-Authorization: Basic cHJveHk6c2VjcmV0',
        'Authorization: Bot MTIzNDU2.abcdef.ghijkl',
        'Authorization: sso-key gddykey123:gddysec456',
        'Authorization: Digest username="mufasa", response="deadbeef1234"',
        'Authorization: raw-secret-header',
        '{"headers":{"Authorization":"Bearer json-bearer-secret"}}',
        'failed upstream call with Bearer standalone-bearer-tok and Basic c3RhbmRhbG9uZQ==',
        'Cookie: session=cookie-secret-1; csrf=cookie-secret-2',
        '2026-10-17T12:00:00Z ERROR Cookie: sid=prefixed-cookie-1; csrf=prefixed-cookie-2',
        '2026-10-17T12:00:00Z ERROR {Cookie: sid=braced-cookie-1; csrf=braced-cookie-2}',
        '2026-10-17T12:00:00Z ERROR Set-Cookie: sid=set-cookie-secret; Path=/; HttpOnly',
    ].join('\n');
    const out = redactLogText(lines);
    for (const secret of [
        'live-bearer-token-123',
        'dXNlcjpwYXNz',
        'cHJveHk6c2VjcmV0',
        'MTIzNDU2',
        'gddykey123',
        'gddysec456',
        'deadbeef1234',
        'raw-secret-header',
        'json-bearer-secret',
        'standalone-bearer-tok',
        'c3RhbmRhbG9uZQ',
        'cookie-secret-1',
        'cookie-secret-2',
        'prefixed-cookie-1',
        'prefixed-cookie-2',
        'braced-cookie-1',
        'braced-cookie-2',
        'set-cookie-secret',
    ]) {
        assert.equal(out.includes(secret), false, `leaked ${secret} in:\n${out}`);
    }
    assert.match(out, /Authorization: Bearer <redacted>/);
    assert.match(out, /Proxy-Authorization: Basic <redacted>/);
    assert.match(out, /Authorization: Bot <redacted>/);
    assert.match(out, /Authorization: sso-key <redacted>/);
    // Idempotency check
    assert.equal(redactLogText(out), out);
});

test('redacts credentialed URIs while preserving non-credentialed URLs and plain emails', () => {
    const lines = [
        'mysql://guard:super-secret-db-pass@127.0.0.1:3306/guard_test',
        'postgresql://admin:p@ss:w0rd!@db.internal:5432/prod?sslmode=require',
        'redis://:redis-secret@cache.internal:6379/0',
        'https://ghp_inline_uri_token@github.com/Jev-Engineering/TypeCheck.git',
        'https://u2:p2@api.example.com/hook?token=combo_tok&api_key=combo_key&ok=1',
        '{"event":"db_error","url":"mysql://u1:p1@db.example.com/app"}',
        'safe url https://mxa13say2y.c24.airoapp.ai/@user/profile and email ops@example.com',
    ].join('\n');
    const out = redactLogText(lines);
    for (const secret of ['super-secret-db-pass', 'p@ss:w0rd!', 'redis-secret', 'ghp_inline_uri_token', 'u2:p2', 'combo_tok', 'combo_key', 'u1:p1']) {
        assert.equal(out.includes(secret), false, `leaked ${secret} in:\n${out}`);
    }
    assert.match(out, /https:\/\/<redacted>@api\.example\.com\/hook\?token=<redacted>&api_key=<redacted>&ok=1/);
    assert.match(out, /mysql:\/\/<redacted>@127\.0\.0\.1:3306\/guard_test/);
    assert.match(out, /postgresql:\/\/<redacted>@db\.internal:5432\/prod\?sslmode=require/);
    assert.match(out, /redis:\/\/<redacted>@cache\.internal:6379\/0/);
    assert.match(out, /https:\/\/<redacted>@github\.com\/Jev-Engineering\/TypeCheck\.git/);
    assert.match(out, /https:\/\/mxa13say2y\.c24\.airoapp\.ai\/@user\/profile/);
    assert.match(out, /ops@example\.com/);
});

test('redacts multi-line PEM private keys and standalone known token formats', () => {
    const pem = [
        '2026-10-17T12:00:00Z ERROR key dump:',
        '-----BEGIN RSA PRIVATE KEY-----',
        'MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB7M',
        '-----END RSA PRIVATE KEY-----',
        '2026-10-17T12:00:01Z INFO recovered',
    ].join('\n');
    const pemOut = redactLogText(pem);
    assert.doesNotMatch(pemOut, /MIIEowIBAAKCAQEA/);
    assert.match(pemOut, /<redacted-private-key>/);
    assert.match(pemOut, /INFO recovered/);

    const fakeJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    const fakeGh = 'ghp_' + 'A1b2C3d4E5'.repeat(4);
    const fakeAws = 'AKIAIOSFODNN7EXAMPLE';
    const fakeSk = 'sk-proj-' + 'abcdefghij0123456789abcd';
    const fakeDiscord = 'MTIzNDU2Nzg5MDEyMzQ1Njc4OTAxMjM0.AbCdEf.0123456789abcdef0123456789abc';
    const naked = redactLogText(`leaked ${fakeJwt} ${fakeGh} ${fakeAws} ${fakeSk} ${fakeDiscord}`);
    for (const s of [fakeJwt, fakeGh, fakeAws, fakeSk, fakeDiscord]) {
        assert.equal(naked.includes(s), false, `leaked standalone token: ${s}`);
    }
});

test('preserves operational telemetry and non-secret keys', () => {
    const benign = [
        '2026-10-17T12:00:00Z INFO {"event":"http_listening","port":3000,"version":"0.1.0","release":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","enforcementDefault":false}',
        '2026-10-17T12:00:00Z INFO TYPECHECK_MIGRATION_RECEIPT_V1 {"event":"database_migration","release":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","applied":["002"],"backup":{"file":"2026-10-17T12-00-00-000Z-pre-migration.sql","sha256":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","tables":8,"rows":10,"takenAt":"2026-10-17T12:00:00.000Z"}}',
        '2026-10-17T12:00:00Z INFO {"event":"usage","input_tokens":150,"author":"alice","path":"/api/health","monkey":"ok"}',
    ].join('\n');
    assert.equal(redactLogText(benign), benign);
    assert.equal(isSensitiveKey('input_tokens'), false);
    assert.equal(isSensitiveKey('monkey'), false);
    assert.equal(isSensitiveKey('author'), false);
    assert.equal(isSensitiveKey('token'), true);
    assert.equal(isSensitiveKey('apiKey'), true);
    assert.equal(isSensitiveKey('CREDENTIAL_MASTER_KEY'), true);
});

test('CLI reads stdin and writes redacted output to stdout', () => {
    const input = '2026-10-17T12:00:00Z ERROR {"token":"cli-secret"} mysql://u:cli-pass@host/db Authorization: Bearer cli-bearer\n';
    const r = spawnSync(process.execPath, [resolve('scripts/redact-logs.mjs')], { input, encoding: 'utf8', timeout: 5000 });
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /cli-secret|cli-pass|cli-bearer/);
    assert.match(r.stdout, /"token":"<redacted>"/);
    assert.match(r.stdout, /mysql:\/\/<redacted>@host\/db/);
    assert.match(r.stdout, /Authorization: Bearer <redacted>/);
});

// Anyone can put text into the platform logs, for example the path of an unauthenticated request, so a crafted line
// must not stall the deployment diagnostics. Everything below is synthetic.
test('redaction time grows in proportion to the input on repeated unclosed and look-alike fragments', () => {
    const time = text => {
        const started = process.hrtime.bigint();
        redactLogText(text);
        return Number(process.hrtime.bigint() - started) / 1e6;
    };
    const fastest = (runs, text) => Math.min(...Array.from({ length: runs }, () => time(text)));
    const SMALL = 16 * 1024;
    const FACTOR = 16;
    for (const unit of [
        'token="', "token='", 'token=`', 'token=', 'token   ', 'tokentoken', 'a=b ', // assignments with no end or no value
        '{"token":"a\\"', '\\"token\\":\\"', '"token":[', '"token":{', '"token":1 ', // JSON cut off inside a value
        'Bearer ', 'authorization: ', 'cookie: a;', 'a://b:', 'ghp_', // headers, credentialed URLs and token prefixes
    ]) {
        const small = unit.repeat(Math.ceil(SMALL / unit.length));
        const large = small.repeat(FACTOR);
        // Linear work takes about 16 times as long and quadratic work about 256 times. The limit sits between the two,
        // and a slow or busy runner gets three attempts, because noise can only make one of them look worse.
        const ratios = [];
        for (let attempt = 0; attempt < 3 && !ratios.some(r => r < FACTOR * 5); attempt++)
            ratios.push(fastest(2, large) / Math.max(0.5, fastest(5, small)));
        assert.ok(ratios.some(r => r < FACTOR * 5), `${JSON.stringify(unit)}: ${FACTOR}x the input took ${ratios.map(r => r.toFixed(0)).join(', ')}x as long`);
    }
});

test('CLI redacts the longest worst-case lines anyone can log within a fixed time, and leaks nothing', () => {
    // Node caps a request line and its headers at 16 KB, so a logged path cannot be longer than this.
    const LINE = 16 * 1024;
    const units = ['x-key-', 'a.', 'a-', 'eyJ-', 'eyJa.', 'sk-', 'pass.', 'session-', 'token="', '{"token":"a\\"', '"token":[', '-----BEGIN PRIVATE KEY----- '];
    const input = units.map((unit, i) => `GET /${unit.repeat(Math.ceil(LINE / unit.length))} DB_PASSWORD=synthetic-${i}-secret`).join('\n') + '\n';
    // A separate process, so a pattern that never finishes fails this test instead of hanging the run.
    const r = spawnSync(process.execPath, [resolve('scripts/redact-logs.mjs')], { input, encoding: 'utf8', timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
    assert.equal(r.error, undefined, 'redaction did not finish in time');
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /synthetic-\d+-secret/);
    assert.equal(r.stdout.split('\n').length, input.split('\n').length);
});
