// Redacts credentials and sensitive fields from platform diagnostic logs before
// they are written to CI artifacts. Reads stdin and writes redacted text to stdout.
import { pathToFileURL } from 'node:url';

export const REDACTED = '<redacted>';
const MAX_INPUT_BYTES = 16 * 1024 * 1024;

const SENSITIVE_WORDS = new Set([
    'token', 'secret', 'secrets', 'password', 'passwords', 'passwd', 'passphrase', 'pass',
    'authorization', 'auth', 'credential', 'credentials', 'cookie', 'cookies',
    'key', 'apikey', 'pat', 'jwt', 'dsn', 'bearer',
]);

const NON_SECRET_TOKEN_COUNT_KEY = /^(?:input|output|total|max|prompt|completion)[_-]?tokens$|^token[_-]?(?:count|limit|budget|usage)$/i;
const SENSITIVE_COMPOUND = /(?:token|secret|password|passwd|passphrase|authorization|credential|apikey|accesskey|privatekey|masterkey|secretkey|signingkey|clientsecret|bottoken|authtoken|dbpass|databaseurl|connectionstring|sessionid)/;
const AUTH_SCHEMES = /^(?:Bearer|Basic|Bot|Token|ApiKey|Api-Key|sso-key|Digest|OAuth)$/i;
const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:(?:\\r?\\n|[\r\n])+[A-Za-z0-9+/=]{16,})*/g;

export function isSensitiveKey(rawKey) {
    if (typeof rawKey !== 'string' || !rawKey) return false;
    const key = rawKey.trim();
    if (!key || NON_SECRET_TOKEN_COUNT_KEY.test(key)) return false;
    const words = key
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(Boolean);
    if (!words.length) return false;
    for (const w of words) {
        if (SENSITIVE_WORDS.has(w)) return true;
    }
    for (let i = 0; i < words.length - 1; i++) {
        const pair = `${words[i]}_${words[i + 1]}`;
        if (
            pair === 'db_pass' ||
            pair === 'db_pwd' ||
            pair === 'mysql_pwd' ||
            pair === 'pg_pwd' ||
            pair === 'user_pwd' ||
            pair === 'database_url' ||
            pair === 'db_url' ||
            pair === 'connection_string' ||
            pair === 'conn_str' ||
            pair === 'session_id'
        ) {
            return true;
        }
    }
    return SENSITIVE_COMPOUND.test(words.join(''));
}

export function redactTextPatterns(text) {
    if (typeof text !== 'string' || !text) return text;
    let out = text;

    // 1. Multi-line or inline-escaped PEM private key blocks.
    out = out.replace(PEM_PRIVATE_KEY_RE, '<redacted-private-key>');

    // 2. Credentialed URIs: scheme://user:pass@host, scheme://:pass@host, scheme://token@host.
    out = out.replace(
        /\b([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)(?:[^:/\s"'`<>?#\\,)\]}]+(?::[^/\s"'`<>?#\\]*)?|:[^/\s"'`<>?#\\]+)@/g,
        `$1${REDACTED}@`
    );

    // 3. Escaped JSON key/value strings (e.g. JSON serialized inside a log string, closed or truncated).
    out = out.replace(
        /\\"([A-Za-z0-9_.-]+)\\"([ \t]*:[ \t]*)\\"((?:\\\\\\\\|\\\\\\"|\\\\[^"\\]|\\[^"\\]|[^"\\])*)\\"/g,
        (match, key, sep) => (isSensitiveKey(key) ? `\\"${key}\\"${sep}\\"${REDACTED}\\"` : match)
    );
    out = out.replace(
        /\\"([A-Za-z0-9_.-]+)\\"([ \t]*:[ \t]*)\\"((?:\\\\\\\\|\\\\\\"|\\\\[^"\\\r\n]|\\[^"\\\r\n]|[^"\\\r\n])*)(?="$|$)/gm,
        (match, key, sep) => (isSensitiveKey(key) ? `\\"${key}\\"${sep}\\"${REDACTED}\\"` : match)
    );

    // 3b. Sensitive JSON/JS arrays and nested objects on non-JSON, trailing-text, or truncated lines.
    out = redactSensitiveContainers(out);

    // 4. JSON strings, single-quoted maps, and quoted key=val / key:val assignments (closed, then unclosed/truncated).
    out = out.replace(
        /"([A-Za-z0-9_.-]+)"([ \t]*[:=][ \t]*)"((?:\\.|[^"\\])*)"/g,
        (match, key, sep) => (isSensitiveKey(key) ? `"${key}"${sep}"${REDACTED}"` : match)
    );
    out = out.replace(
        /'([A-Za-z0-9_.-]+)'([ \t]*[:=][ \t]*)'((?:\\.|[^'\\])*)'/g,
        (match, key, sep) => (isSensitiveKey(key) ? `'${key}'${sep}'${REDACTED}'` : match)
    );
    out = out.replace(
        /'([A-Za-z0-9_.-]+)'([ \t]*[:=][ \t]*)"((?:\\.|[^"\\])*)"/g,
        (match, key, sep) => (isSensitiveKey(key) ? `'${key}'${sep}"${REDACTED}"` : match)
    );
    out = out.replace(
        /(?<=^|[^A-Za-z0-9_.-])([A-Za-z0-9_.-]+)([ \t]*[:=][ \t]*)"((?:\\.|[^"\\])*)"/g,
        (match, key, sep) => (isSensitiveKey(key) ? `${key}${sep}"${REDACTED}"` : match)
    );
    out = out.replace(
        /(?<=^|[^A-Za-z0-9_.-])([A-Za-z0-9_.-]+)([ \t]*[:=][ \t]*)'((?:\\.|[^'\\])*)'/g,
        (match, key, sep) => (isSensitiveKey(key) ? `${key}${sep}'${REDACTED}'` : match)
    );
    out = out.replace(
        /(?<=^|[^A-Za-z0-9_.-])([A-Za-z0-9_.-]+)([ \t]*[:=][ \t]*)`((?:\\.|[^`\\])*)`/g,
        (match, key, sep) => (isSensitiveKey(key) ? `${key}${sep}\`${REDACTED}\`` : match)
    );
    out = out.replace(
        /"([A-Za-z0-9_.-]+)"([ \t]*[:=][ \t]*)"((?:\\.|[^"\\\r\n])*)\\?$/gm,
        (match, key, sep) => (isSensitiveKey(key) ? `"${key}"${sep}"${REDACTED}"` : match)
    );
    out = out.replace(
        /'([A-Za-z0-9_.-]+)'([ \t]*[:=][ \t]*)'((?:\\.|[^'\\\r\n])*)\\?$/gm,
        (match, key, sep) => (isSensitiveKey(key) ? `'${key}'${sep}'${REDACTED}'` : match)
    );
    out = out.replace(
        /'([A-Za-z0-9_.-]+)'([ \t]*[:=][ \t]*)"((?:\\.|[^"\\\r\n])*)\\?$/gm,
        (match, key, sep) => (isSensitiveKey(key) ? `'${key}'${sep}"${REDACTED}"` : match)
    );
    out = out.replace(
        /(?<=^|[^A-Za-z0-9_.-])([A-Za-z0-9_.-]+)([ \t]*[:=][ \t]*)"((?:\\.|[^"\\\r\n])*)\\?$/gm,
        (match, key, sep) => (isSensitiveKey(key) ? `${key}${sep}"${REDACTED}"` : match)
    );
    out = out.replace(
        /(?<=^|[^A-Za-z0-9_.-])([A-Za-z0-9_.-]+)([ \t]*[:=][ \t]*)'((?:\\.|[^'\\\r\n])*)\\?$/gm,
        (match, key, sep) => (isSensitiveKey(key) ? `${key}${sep}'${REDACTED}'` : match)
    );
    out = out.replace(
        /(?<=^|[^A-Za-z0-9_.-])([A-Za-z0-9_.-]+)([ \t]*[:=][ \t]*)`((?:\\.|[^`\\\r\n])*)\\?$/gm,
        (match, key, sep) => (isSensitiveKey(key) ? `${key}${sep}\`${REDACTED}\`` : match)
    );
    out = out.replace(
        /"([A-Za-z0-9_.-]+)"([ \t]*:[ \t]*)(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)(?=[ \t,}\]])/g,
        (match, key, sep) => (isSensitiveKey(key) ? `"${key}"${sep}"${REDACTED}"` : match)
    );

    // 5. Authorization / Proxy-Authorization / Cookie headers and Bearer / Basic / sso-key schemes.
    out = out.replace(
        /(?<=^|[^A-Za-z0-9_.-])((?:proxy[-_])?authorization)([ \t]*[:=][ \t]*)(?:(Bearer|Basic|Bot|Token|ApiKey|Api-Key|sso-key)([ \t]+)([^\s"'`\\,;}\])]+)|(Digest|OAuth)([ \t]+)([^\r\n]+)|([^\s"'`\\,;}\])]+))/gi,
        (match, header, sep, scheme, sp1, _cred1, complexScheme, sp2, _cred2, rawVal) => {
            if (scheme) return `${header}${sep}${scheme}${sp1}${REDACTED}`;
            if (complexScheme) return `${header}${sep}${complexScheme}${sp2}${REDACTED}`;
            if (rawVal === REDACTED) return match;
            return `${header}${sep}${REDACTED}`;
        }
    );
    out = out.replace(
        /(?<=^|[\s,({\[])((?:set-)?cookie)([ \t]*:[ \t]*)([^\r\n}\]]+)/gi,
        (match, header, sep, val) => (val.trim() === REDACTED ? match : `${header}${sep}${REDACTED}`)
    );
    out = out.replace(
        /(?<=^|[\s"'`({\[=:,])(Bearer|Basic|sso-key)([ \t]+)([^\s"'`\\,;}\])]+)/gi,
        (match, scheme, sp, val) => (val === REDACTED ? match : `${scheme}${sp}${REDACTED}`)
    );

    // 6. Unquoted sensitive key=val / key:val assignments (env dumps, query strings, logfmt, headers).
    out = out.replace(
        /(?<=^|[^A-Za-z0-9_.-])([A-Za-z0-9_.-]+)([ \t]*(?:=|:(?!\/\/))[ \t]*)(?![{\[])([^\s"'`\\,&;}\])]+)/g,
        (match, key, sep, val, offset, full) => {
            if (!isSensitiveKey(key) || val === REDACTED) return match;
            if (/^(?:proxy[-_])?authorization$/i.test(key) && AUTH_SCHEMES.test(val)) {
                const after = full.slice(offset + match.length);
                if (/^[ \t]+<redacted>/.test(after)) return match;
            }
            return `${key}${sep}${REDACTED}`;
        }
    );

    // 7. Standalone high-confidence credential formats (even without an accompanying key name).
    out = out
        .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,})\b/g, REDACTED)
        .replace(/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, REDACTED)
        .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, REDACTED)
        .replace(/\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g, REDACTED)
        .replace(/\b[MNO][A-Za-z0-9]{23,}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}\b/g, REDACTED);

    return out;
}

function redactFallbackContainer(body, isArray) {
    let out = body
        .replace(/"((?:\\.|[^"\\\r\n])*)"/g, `"${REDACTED}"`)
        .replace(/'((?:\\.|[^'\\\r\n])*)'/g, `'${REDACTED}'`)
        .replace(/(?<=^|[\s,:=])"((?:\\.|[^"\\\r\n])*)\\?$/gm, `"${REDACTED}"`)
        .replace(/(?<=^|[\s,:=])'((?:\\.|[^'\\\r\n])*)\\?$/gm, `'${REDACTED}'`)
        .replace(/(?<=^|[\s,\[{:=-])(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)(?=$|[\s,\]}])/g, `"${REDACTED}"`);
    if (isArray) {
        out = out.replace(/(?<=^|[\s,\[])(?!(?:true|false|null|<redacted>)(?=$|[\s,\]]))([^\s,"'\[\]{}]+)/g, REDACTED);
    }
    return out;
}

function redactSensitiveContainers(text) {
    const keyRe = /(?:"([A-Za-z0-9_.-]+)"|'([A-Za-z0-9_.-]+)'|(?<=^|[^A-Za-z0-9_.-])([A-Za-z0-9_.-]+))([ \t]*[:=][ \t]*)([\[{])/g;
    let out = '';
    let cursor = 0;
    let m;
    while ((m = keyRe.exec(text)) !== null) {
        const key = m[1] ?? m[2] ?? m[3];
        if (!isSensitiveKey(key)) continue;
        const openIdx = m.index + m[0].length - 1;
        const openCh = m[5];
        const closeCh = openCh === '[' ? ']' : '}';
        let depth = 1;
        let quote = '';
        let escaped = false;
        let i = openIdx + 1;
        while (i < text.length && depth > 0) {
            const ch = text[i];
            if (ch === '\n' || ch === '\r') break;
            if (quote) {
                if (escaped) escaped = false;
                else if (ch === '\\') escaped = true;
                else if (ch === quote) quote = '';
            } else {
                if (ch === '"' || ch === "'") quote = ch;
                else if (ch === openCh) depth++;
                else if (ch === closeCh) depth--;
            }
            i++;
        }
        const closed = depth === 0;
        const slice = text.slice(openIdx, i);
        let replacement = null;
        if (closed) {
            try {
                const parsed = JSON.parse(slice);
                replacement = JSON.stringify(redactJsonValue(parsed, true).value);
            } catch {
                // Fall back to pattern redaction inside the container slice.
            }
        }
        if (replacement === null) {
            replacement = closed
                ? openCh + redactFallbackContainer(slice.slice(1, -1), openCh === '[') + closeCh
                : openCh + redactFallbackContainer(slice.slice(1), openCh === '[');
        }
        out += text.slice(cursor, openIdx) + replacement;
        cursor = i;
        keyRe.lastIndex = i;
    }
    return cursor === 0 ? text : out + text.slice(cursor);
}

function redactJsonValue(value, forceRedact) {
    if (value === null || value === undefined || typeof value === 'boolean') {
        return { value, changed: false };
    }
    if (typeof value === 'string') {
        if (forceRedact) return { value: REDACTED, changed: value !== REDACTED };
        const next = redactTextPatterns(value);
        return { value: next, changed: next !== value };
    }
    if (typeof value === 'number') {
        if (forceRedact) return { value: REDACTED, changed: true };
        return { value, changed: false };
    }
    if (Array.isArray(value)) {
        let changed = false;
        const out = value.map(item => {
            const r = redactJsonValue(item, forceRedact);
            if (r.changed) changed = true;
            return r.value;
        });
        return { value: changed ? out : value, changed };
    }
    if (typeof value === 'object') {
        let changed = false;
        const out = {};
        for (const [k, v] of Object.entries(value)) {
            const r = redactJsonValue(v, forceRedact || isSensitiveKey(k));
            if (r.changed) changed = true;
            out[k] = r.value;
        }
        return { value: changed ? out : value, changed };
    }
    return { value, changed: false };
}

export function redactLine(line) {
    if (typeof line !== 'string' || !line) return line;
    const trimmedEnd = line.trimEnd();
    const opener = trimmedEnd.endsWith('}') ? '{' : trimmedEnd.endsWith(']') ? '[' : '';
    if (opener) {
        let searchFrom = 0;
        for (let tries = 0; tries < 10; tries++) {
            const idx = line.indexOf(opener, searchFrom);
            if (idx === -1) break;
            searchFrom = idx + 1;
            try {
                const parsed = JSON.parse(line.slice(idx));
                if (parsed && typeof parsed === 'object') {
                    const rawPrefix = line.slice(0, idx);
                    const trailingKeyMatch = /(?:^|[^A-Za-z0-9_.-])["']?([A-Za-z0-9_.-]+)["']?[ \t]*[:=][ \t]*$/.exec(rawPrefix);
                    const forceRedact = Boolean(trailingKeyMatch && isSensitiveKey(trailingKeyMatch[1]));
                    const prefix = redactTextPatterns(rawPrefix);
                    const res = redactJsonValue(parsed, forceRedact);
                    if (prefix !== rawPrefix || res.changed) {
                        return prefix + JSON.stringify(res.value);
                    }
                    return line;
                }
            } catch {
                // Try next opener or fall through to text pattern redaction.
            }
        }
    }
    return redactTextPatterns(line);
}

export function redactLogText(input) {
    if (typeof input !== 'string' || !input) return '';
    // Redact multi-line PEM blocks first before per-line JSON/text processing.
    const noPem = input.replace(PEM_PRIVATE_KEY_RE, '<redacted-private-key>');
    const parts = noPem.split(/(\r?\n)/);
    for (let i = 0; i < parts.length; i += 2) {
        parts[i] = redactLine(parts[i]);
    }
    return parts.join('');
}

async function main() {
    const chunks = [];
    let bytes = 0;
    let truncated = false;
    for await (const chunk of process.stdin) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (bytes + buf.length > MAX_INPUT_BYTES) {
            const remaining = MAX_INPUT_BYTES - bytes;
            if (remaining > 0) chunks.push(buf.subarray(0, remaining));
            truncated = true;
            break;
        }
        chunks.push(buf);
        bytes += buf.length;
    }
    const input = Buffer.concat(chunks).toString('utf8');
    const redacted = redactLogText(input);
    process.stdout.write(truncated ? `${redacted}\n<truncated>\n` : redacted);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch(() => {
        process.stderr.write('log_redaction_failed\n');
        process.exit(1);
    });
}
