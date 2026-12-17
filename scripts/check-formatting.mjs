#!/usr/bin/env node
/**
 * Lightweight zero-dependency formatting & hygiene validator:
 * 1. Verifies LF line endings (no CRLF) across source, script, SQL, config, and workflow files
 *    (exempting immutable legacy migrations db/002_usage.sql and db/mysql/002_usage.sql).
 * 2. Verifies all TypeScript `import` declarations appear at top-of-file.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, posix, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const TEXT_EXTENSIONS = new Set([
    '.ts', '.tsx', '.js', '.mjs', '.cjs',
    '.json', '.sql', '.yml', '.yaml',
    '.css', '.html', '.py', '.sh',
]);

const DEFAULT_TARGETS = [
    'server',
    'shared',
    'activity',
    'scripts',
    'tests',
    'db',
    '.github/workflows',
    'package.json',
    'tsconfig.json',
    '.editorconfig',
    '.gitattributes',
];

const IGNORED_DIRS = new Set(['node_modules', 'dist', '.git', 'evidence', 'starters', 'data']);

// Immutable legacy migrations whose bytes must never be altered (release-guard.mjs).
export const EXEMPT_CRLF_FILES = new Set([
    'db/002_usage.sql',
    'db/mysql/002_usage.sql',
]);

const LF_CHECK_BASENAMES = new Set(['.editorconfig', '.gitattributes']);

let tsModulePromise;
async function loadTypeScript() {
    if (!tsModulePromise) {
        tsModulePromise = import('typescript').then(m => m.default ?? m).catch(() => null);
    }
    return tsModulePromise;
}

function toPosixPath(root, filePath) {
    return relative(root, filePath).split(sep).join(posix.sep);
}

function collectFiles(targetPath, out) {
    const stat = statSync(targetPath, { throwIfNoEntry: false });
    if (!stat)
        return;
    if (stat.isFile()) {
        out.push(targetPath);
        return;
    }
    if (!stat.isDirectory())
        return;
    for (const entry of readdirSync(targetPath, { withFileTypes: true })) {
        if (entry.isDirectory() && IGNORED_DIRS.has(entry.name))
            continue;
        collectFiles(resolve(targetPath, entry.name), out);
    }
}

function findMidFileImportsFallback(source) {
    const lines = source.split('\n');
    const violations = [];
    let seenNonImport = false;
    let inImport = false;
    let inBlockComment = false;
    for (let i = 0; i < lines.length; i++) {
        let trimmed = lines[i].trim();
        if (inBlockComment) {
            const end = trimmed.indexOf('*/');
            if (end === -1)
                continue;
            inBlockComment = false;
            trimmed = trimmed.slice(end + 2).trim();
        }
        while (trimmed.startsWith('/*')) {
            const end = trimmed.indexOf('*/', 2);
            if (end === -1) {
                inBlockComment = true;
                trimmed = '';
                break;
            }
            trimmed = trimmed.slice(end + 2).trim();
        }
        if (!trimmed || trimmed.startsWith('//') || (i === 0 && trimmed.startsWith('#!')))
            continue;
        if (inImport) {
            if (trimmed.includes(';') || /\bfrom\s+['"][^'"]+['"]/.test(trimmed))
                inImport = false;
            continue;
        }
        if (/^import\b(?!\s*\(|\s*\.)/.test(trimmed)) {
            if (seenNonImport)
                violations.push(i + 1);
            if (!trimmed.includes(';') && !/\bfrom\s+['"][^'"]+['"]/.test(trimmed) && !/^import\s+['"][^'"]+['"]/.test(trimmed))
                inImport = true;
        }
        else {
            seenNonImport = true;
        }
    }
    return violations;
}

export async function findMidFileImports(filePath, source) {
    const ts = await loadTypeScript();
    if (!ts)
        return findMidFileImportsFallback(source);
    const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const violations = [];
    let seenNonImport = false;
    for (const stmt of sf.statements) {
        if (ts.isImportDeclaration(stmt)) {
            if (seenNonImport) {
                const { line } = sf.getLineAndCharacterOfPosition(stmt.getStart(sf));
                violations.push(line + 1);
            }
        }
        else {
            seenNonImport = true;
        }
    }
    return violations;
}

export async function checkContent(relPath, content) {
    const errors = [];
    const ext = extname(relPath);
    const base = posix.basename(relPath);
    const shouldCheckLf = TEXT_EXTENSIONS.has(ext) || LF_CHECK_BASENAMES.has(base);

    if (shouldCheckLf && !EXEMPT_CRLF_FILES.has(relPath) && content.includes('\r\n')) {
        errors.push(`${relPath}: contains CRLF line endings (expected LF)`);
    }

    if (ext === '.ts' || ext === '.tsx') {
        const lines = await findMidFileImports(relPath, content);
        for (const line of lines) {
            errors.push(`${relPath}:${line}: mid-file import declaration (move imports to top of file)`);
        }
    }

    return errors;
}

export async function checkFormatting(targets = DEFAULT_TARGETS, root = process.cwd()) {
    const files = [];
    for (const target of targets) {
        collectFiles(resolve(root, target), files);
    }
    files.sort();
    const errors = [];
    for (const filePath of files) {
        const relPath = toPosixPath(root, filePath);
        const ext = extname(relPath);
        const base = posix.basename(relPath);
        if (!TEXT_EXTENSIONS.has(ext) && !LF_CHECK_BASENAMES.has(base))
            continue;
        const content = readFileSync(filePath, 'utf8');
        errors.push(...await checkContent(relPath, content));
    }
    return { checked: files.length, errors };
}

async function main() {
    const args = process.argv.slice(2);
    const targets = args.length > 0 ? args : DEFAULT_TARGETS;
    const { errors } = await checkFormatting(targets);
    if (errors.length > 0) {
        for (const err of errors)
            console.error(err);
        process.exitCode = 1;
        return;
    }
    console.log('Formatting check passed (LF line endings and top-of-file imports verified).');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    main().catch((err) => {
        console.error(err);
        process.exitCode = 1;
    });
}
