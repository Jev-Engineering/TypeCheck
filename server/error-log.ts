import { AppError } from '../shared/domain.js';
import { safeError } from './security.js';

const REDACTED = '<redacted>';
const SAFE_NAME_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const SAFE_DRIVER_CODE_RE = /^[A-Z0-9][A-Z0-9_]{1,63}$/;
const AWS_KEY_RE = /^(?:AKIA|ASIA)[0-9A-Z]{16}$/;
const SQL_STATE_RE = /^[0-9A-Za-z]{5}$/;
const PG_SQL_STATE_RE = /^(?:[0-5][0-9A-Z]|F0|HV|HY|P0|XX)[0-9A-Z]{3}$/;
const SAFE_SYSCALL_RE = /^[a-z][a-z0-9_]{1,31}$/;

const PEM_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[^\r\n]*/g;
const NON_FILE_URL_RE = /\b(?!file:\/\/)[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s)"'`<>]+/gi;
const FILE_URL_RE = /\bfile:\/\/[^\s)"'`<>]+/gi;
const ABS_PATH_RE = /(?:^|(?<=[\s(]))(?:[A-Za-z]:\\|\/)[^\s)"'`<>]+/g;
const AUTH_HEADER_RE = /\b((?:proxy[-_])?authorization)\s*[:=]\s*(?:(?:Bearer|Basic|Bot|Token|ApiKey|Api-Key|sso-key|Digest|OAuth)\s+)?[^\s,;)"'`<>]+/gi;
const COOKIE_HEADER_RE = /\b((?:set-)?cookie)\s*[:=]\s*[^;\r\n)"'`<>]+/gi;
const AUTH_SCHEME_RE = /\b(Bearer|Basic|Bot|sso-key)\s+[^\s,;)"'`<>]+/gi;
const SENSITIVE_KV_RE = /\b(password|passwd|pwd|passphrase|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|master[-_]?key|client[-_]?secret|bot[-_]?token|auth[-_]?token|session[-_]?token|session[-_]?id|credential|database[-_]?url|db[-_]?url|db[-_]?pass|dsn|connection[-_]?string)(\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[^\s,;)"'`<>]+)/gi;
const PROJECT_SEGMENT_RE = /(?:^|[\\/])((?:dist[\\/])?(?:server|shared|scripts|tests|activity|node_modules)[\\/].+)$/;

function sanitizePathLocation(raw: string): string {
    const lineCol = /(:[0-9]+(?::[0-9]+)?)$/.exec(raw)?.[1] ?? '';
    const withoutLineCol = lineCol ? raw.slice(0, -lineCol.length) : raw;
    const withoutQuery = withoutLineCol.split(/[?#]/, 1)[0] ?? '';
    const normalized = withoutQuery.replaceAll('\\', '/');
    const projectMatch = PROJECT_SEGMENT_RE.exec(normalized);
    if (projectMatch) return projectMatch[1]!.replaceAll('\\', '/') + lineCol;
    const base = normalized.split('/').filter(Boolean).pop() ?? 'unknown';
    return base + lineCol;
}

function redactFrameText(input: string): string {
    let out = input.replace(/[\r\n\t]+/g, ' ').trim();
    out = out.replace(PEM_KEY_RE, REDACTED);
    out = out.replace(NON_FILE_URL_RE, '<redacted-url>');
    out = out.replace(FILE_URL_RE, match => sanitizePathLocation(match.replace(/^file:\/\//i, '')));
    out = out.replace(ABS_PATH_RE, match => sanitizePathLocation(match));
    out = out.replace(AUTH_HEADER_RE, `$1=${REDACTED}`);
    out = out.replace(COOKIE_HEADER_RE, `$1=${REDACTED}`);
    out = out.replace(AUTH_SCHEME_RE, `$1 ${REDACTED}`);
    out = out.replace(SENSITIVE_KV_RE, `$1$2${REDACTED}`);
    out = out
        .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, REDACTED)
        .replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, REDACTED)
        .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, REDACTED)
        .replace(/\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g, REDACTED)
        .replace(/\b[MNO][A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{20,}\b/g, REDACTED);
    return out.length > 200 ? out.slice(0, 200) : out;
}

function extractTopFrame(stack: unknown, message?: unknown): string | undefined {
    if (typeof stack !== 'string') return undefined;
    const lines = stack.split(/\r?\n/);
    const start = typeof message === 'string' ? Math.max(1, message.split(/\r?\n/).length) : 1;
    for (let i = start; i < lines.length; i++) {
        const match = /^\s*at\s+(.+)$/.exec(lines[i]!);
        if (match) {
            const redacted = redactFrameText(match[1]!);
            if (redacted) return redacted;
        }
    }
    return undefined;
}

export function safeServerError(error: unknown): Record<string, unknown> {
    const out: Record<string, unknown> = { code: safeError(error) };
    if (!error || typeof error !== 'object') {
        out.name = error === null ? 'null' : typeof error;
        return out;
    }
    const rawName = (error as { name?: unknown }).name;
    out.name = typeof rawName === 'string' && SAFE_NAME_RE.test(rawName) ? rawName : 'Error';

    const seen = new Set<unknown>();
    let current: unknown = error;
    let depth = 0;
    while (current && typeof current === 'object' && !seen.has(current) && depth < 3) {
        seen.add(current);
        const obj = current as { code?: unknown; errno?: unknown; sqlState?: unknown; syscall?: unknown; stack?: unknown; message?: unknown; cause?: unknown };
        if (out.driverCode === undefined && !(current instanceof AppError) && typeof obj.code === 'string' && SAFE_DRIVER_CODE_RE.test(obj.code) && !AWS_KEY_RE.test(obj.code)) {
            out.driverCode = obj.code;
        }
        if (out.errno === undefined && typeof obj.errno === 'number' && Number.isSafeInteger(obj.errno)) {
            out.errno = obj.errno;
        }
        if (out.sqlState === undefined && typeof obj.sqlState === 'string' && SQL_STATE_RE.test(obj.sqlState)) {
            out.sqlState = obj.sqlState;
        }
        if (out.syscall === undefined && typeof obj.syscall === 'string' && SAFE_SYSCALL_RE.test(obj.syscall)) {
            out.syscall = obj.syscall;
        }
        if (out.frame === undefined) {
            const frame = extractTopFrame(obj.stack, obj.message);
            if (frame) out.frame = frame;
        }
        current = obj.cause;
        depth++;
    }
    if (out.sqlState === undefined && typeof out.driverCode === 'string' && PG_SQL_STATE_RE.test(out.driverCode)) {
        out.sqlState = out.driverCode;
    }
    return out;
}
