// Formats GoDaddy platform logs for the deployment diagnostics artifact, with secrets redacted.
// Usage: gddy hosting log list ... --output json | node scripts/diagnostic-logs.mjs > out.log
// The artifact is downloadable from a public repository, so redaction errs towards hiding too much.
// Unparseable input prints nothing rather than raw log text.
import { pathToFileURL } from 'node:url';

// A sensitive word anywhere in the key, or a short one as a whole word (pass, DB_PASS, auth, pw, jwt, session, sid)
// so that passed/bypass/author/sessions stay readable.
// Every repeated part of every pattern is bounded or cannot overlap the next one, so a line costs linear time:
// anyone can put text into these logs (for example the path of an unauthenticated request).
const key = String.raw`(?:[A-Za-z0-9_.-]{0,64}(?:token|secret|passw(?:or)?d|passphrase|pwd|authorization|key|credential|cookie|signature)[A-Za-z0-9_.-]{0,64}|(?<![A-Za-z0-9_.-])(?:[A-Za-z0-9_.-]{0,64}[_.-])?(?:pass|auth|pw|jwt|session|sid)(?:[_.-][A-Za-z0-9_.-]{0,64})?(?![A-Za-z0-9_.-]))`;
const value = [
    String.raw`"(?:[^"\\]|\\.)*"`, // "json string"
    String.raw`'[^']*'`, // 'single quoted'
    String.raw`\\"(?:[^\\]|\\(?!"))*\\"`, // \"escaped\" inside a JSON-encoded string
    String.raw`\\?["'][^\n]*`, // a quote that never closes (line cut inside the value): to the end of the line
    String.raw`[{\[][ \t]*\r?\n[\s\S]*`, // object or array opened at the end of a line: the rest of the entry
    String.raw`[{\[][^\n]*`, // object or array: to the end of the line
    String.raw`(?:Bearer|Basic|Bot|Token)\s+[^\s,;"'{}\[\]&]+`, // Authorization: Bearer <token>
    String.raw`[^\s,;"'{}\[\]&]+`, // unquoted
].join('|');
const hide = (k, sep, v) => `${k}${sep}${v.startsWith('\\"') ? '\\"<redacted>\\"' : /^["']/.test(v) ? `${v[0]}<redacted>${v[0]}` : '<redacted>'}`;
// Same matches as /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g on one run, without rescanning the run from
// every `-eyJ` in it (that regex is quadratic on `eyJ-eyJ-eyJ-...`).
function hideJwts(run) {
    const parts = run.split('.'), out = [];
    for (let i = 0; i < parts.length; i++) {
        const at = parts[i + 1] && parts[i + 2] ? parts[i].search(/(?:^|-)eyJ[A-Za-z0-9_-]/) : -1;
        if (at < 0) { out.push(parts[i]); continue; }
        out.push(parts[i].slice(0, parts[i][at] === '-' ? at + 1 : at) + '<redacted>'); // header, payload and signature
        i += 2;
    }
    return out.join('.');
}
const rules = [
    // scheme://user:password@host, including an empty user (redis://:password@host)
    [/\b([a-z][a-z0-9+.-]{0,31}:\/\/)[^\s:@/]*:[^\s@/]*@/gi, '$1<redacted>@'],
    // Cookie / Set-Cookie headers: every cookie on the line
    [/\b(cookies?[ \t]*:[ \t]*)[^\r\n]+/gi, '$1<redacted>'],
    // token=..., "token": "...", KEY="...", 'api_key': '...', \"secret\":\"...\", Authorization: Bearer ..., "secrets": [...]
    // The lookahead (at most the longest key, then a separator) rejects most starts before the key tries its splits.
    [new RegExp(String.raw`(?=[A-Za-z0-9_.-]{1,141}\\?["']?\s*[:=])(${key})(\\?["']?\s*[:=]\s*)(${value})`, 'gi'), (_, k, sep, v) => hide(k, sep, v)],
    // x-api-key <value>: header names separated from their value by spaces only. The lookahead (the longest name the
    // group allows, then a space) rejects most starts in one short scan before the group tries its splits.
    [new RegExp(String.raw`\b(?=x-[a-z0-9-]{0,164}[ \t])(x-[a-z0-9-]{0,64}(?:token|secret|key|signature|auth[a-z]{0,32}|passw(?:or)?d)[a-z0-9-]{0,64})([ \t]+)(${value})`, 'gi'), (_, k, sep, v) => hide(k, sep, v)],
    // Bearer/Basic credentials outside a recognised key
    [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, '$1 <redacted>'],
    // Discord bot tokens and JWTs, wherever they appear
    [/\b[A-Za-z0-9_-]{23,28}\.[A-Za-z0-9_-]{6,7}\.[A-Za-z0-9_-]{27,}/g, '<redacted>'],
    // JWTs: eyJ<header>.<payload>.<signature>, found in each run of dotted base64url text in one pass
    [/(?<![A-Za-z0-9_.-])[A-Za-z0-9_.-]*eyJ[A-Za-z0-9_.-]*/g, hideJwts],
];

export function redact(text) {
    let out = String(text);
    for (const [pattern, replacement] of rules) out = out.replace(pattern, replacement);
    return out;
}

export function formatLogs(response) {
    const entries = Array.isArray(response?.data) ? response.data : [];
    const text = v => v === undefined || v === null ? 'null' : typeof v === 'string' ? v : JSON.stringify(v);
    return entries.map(e => redact(`${text(e?.timestamp)} ${text(e?.level)} ${text(e?.message)}`));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        let input = '';
        for await (const chunk of process.stdin) {
            input += chunk;
            if (Buffer.byteLength(input) > 16 * 1024 * 1024) throw new Error('log_response_too_large');
        }
        for (const line of formatLogs(JSON.parse(input))) console.log(line);
    } catch { console.error('diagnostic_logs_unavailable'); process.exitCode = 1; }
}
