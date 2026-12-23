import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';

// These checks read the source tree from the repository root, where npm test runs. The Docker build runs
// the same compiled tests on a partial copy without .git, workflows or Docker files, so they skip there.
// In a Git checkout a missing file or a failing git is an error, never a skip.
const IN_CHECKOUT = existsSync('.git');
const HAS_SOURCE = IN_CHECKOUT || existsSync('.github/workflows/ci.yml');

const lines = (text: string) => text.split(/\r?\n/);
const read = (file: string) => readFileSync(file, 'utf8');

function trackedFiles(): string[] {
    const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean);
    assert.ok(files.includes('package.json'), 'git ls-files must run at the repository root');
    return files;
}

function skipOutside(t: TestContext, available: boolean): boolean {
    if (!available) t.skip('needs the source checkout');
    return !available;
}

// Files that AI coding tools write for one person's session. Shared configuration such as AGENTS.md,
// CLAUDE.md or .claude/settings.json is deliberate and stays allowed.
const TOOLS = '(?:claude|codex|chatgpt|copilot|cursor|gemini|aider|windsurf)';
const SESSION_ARTIFACTS: RegExp[] = [
    /^evidence\/claude-/i, // session notes removed by #132
    new RegExp(`(?:^|/)[^/]*${TOOLS}[-_. ]?(?:session|transcript|conversation|chat|scratch(?:pad)?|handoff)s?(?:[-_. /][^/]*|$)`, 'i'),
    /(?:^|\/)CLAUDE\.local\.md$/i,
    /(?:^|\/)\.claude\/(?:settings\.local\.json$|(?:projects|todos|shell-snapshots|file-history|worktrees)\/|history\.jsonl$)/i,
    /(?:^|\/)\.codex\/(?:sessions\/|history\.jsonl$|auth\.json$)/i,
    /(?:^|\/)\.cursor\/(?:chats|sessions)\//i,
    /(?:^|\/)\.aider\.(?:chat\.history|input\.history|llm\.history|tags\.cache)/i,
    /(?:^|\/)\.specstory\/history\//i,
];
const isSessionArtifact = (file: string) => SESSION_ARTIFACTS.some(p => p.test(file));

interface IgnoreRule {
    pattern: RegExp;
    keep: boolean;
}

// .dockerignore as Docker reads it: the last matching rule wins, a rule also covers everything below the
// directory it matches, and patterns are anchored at the context root.
function parseDockerignore(text: string): IgnoreRule[] {
    const rules: IgnoreRule[] = [];
    for (const raw of lines(text)) {
        let line = raw.trim();
        if (!line || raw.startsWith('#')) continue;
        const keep = line.startsWith('!');
        if (keep) line = line.slice(1).trim();
        line = line.replace(/^(?:\.?\/)+/, '').replace(/\/+$/, '');
        if (!line || line === '.') continue;
        let source = '';
        for (let i = 0; i < line.length; i++) {
            const ch = line[i]!;
            if (line.startsWith('**/', i)) {
                source += '(?:.*/)?';
                i += 2;
            } else if (line.startsWith('**', i)) {
                source += '.*';
                i += 1;
            } else if (ch === '*') source += '[^/]*';
            else if (ch === '?') source += '[^/]';
            else source += ch.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
        }
        rules.push({ pattern: new RegExp(`^${source}(?:/.*)?$`), keep });
    }
    return rules;
}
const isIgnored = (rules: IgnoreRule[], path: string) =>
    rules.reduce((ignored, rule) => (rule.pattern.test(path) ? !rule.keep : ignored), false);

// Sources the Dockerfile copies from the build context (copies between stages are left out).
function contextSources(dockerfile: string): string[] {
    const sources: string[] = [];
    for (const line of lines(dockerfile.replace(/\\\r?\n/g, ' '))) {
        if (!/^\s*(?:COPY|ADD)\s/i.test(line)) continue;
        assert.match(line, /^\s*COPY\s/i, `use COPY, which cannot download or unpack: ${line.trim()}`);
        const words = line.trim().split(/\s+/).slice(1);
        if (words.some(w => w.startsWith('--from='))) continue;
        for (const source of words.filter(w => !w.startsWith('--')).slice(0, -1)) {
            const path = source.replace(/^\.\//, '').replace(/\/+$/, '');
            assert.match(path, /^[A-Za-z0-9_@-][A-Za-z0-9_.@/-]*$/, `copy explicit paths, not the whole context or a pattern: ${line.trim()}`);
            sources.push(path);
        }
    }
    return sources;
}
const covers = (source: string, path: string) => path === source || path.startsWith(`${source}/`);

// What the image build compiles, tests, serves or reads. Other files below a copied directory may be ignored.
const IMAGE_INPUTS = /\.(?:ts|json|sql|html|css|js|mjs|jpe?g|png|webp|gif|svg|woff2?|ttf|otf)$/i;
const isImageInput = (path: string) => (path.startsWith('tests/') ? path.endsWith('.ts') : IMAGE_INPUTS.test(path));

test('no AI session notes, transcripts or personal tool state are tracked', t => {
    if (skipOutside(t, IN_CHECKOUT)) return;
    assert.deepEqual(trackedFiles().filter(isSessionArtifact), [], 'remove these with git rm; keep session files outside the repository');
});

test('the session artifact patterns match session files and leave shared files alone', () => {
    for (const file of [
        'evidence/claude-issue44-notes.md', 'evidence/claude-build.log', 'claude-session.md', 'docs/codex_transcript_2026-10-01.json',
        'notes/ChatGPT Conversation.txt', 'planning/cursor-chat/part-1.md', 'claude-scratchpad/notes.md', 'CLAUDE.local.md',
        '.claude/settings.local.json', '.claude/projects/a/b.jsonl', 'activity/.claude/todos/1.json', '.codex/sessions/1.jsonl',
        '.cursor/chats/1.json', '.aider.chat.history.md', '.aider.tags.cache.v4/cache.db', '.specstory/history/1.md',
    ]) assert.equal(isSessionArtifact(file), true, file);
    for (const file of [
        'CLAUDE.md', 'AGENTS.md', 'GEMINI.md', '.github/copilot-instructions.md', '.claude/settings.json', '.claude/skills/review/SKILL.md',
        '.cursor/rules/style.mdc', '.aider.conf.yml', 'docs/AGENT_ONBOARDING.md', 'evidence/issue44-validation.md', 'evidence/packs-local-tests.txt',
        'activity/src/session.ts', 'tests/wave5b-session.test.ts', 'server/cursor.ts', 'scripts/kaggle-benchmark.mjs', 'data/scams/manifest.json',
    ]) assert.equal(isSessionArtifact(file), false, file);
});

test('.dockerignore does not hide a file the Dockerfile copies', t => {
    if (skipOutside(t, IN_CHECKOUT)) return;
    const rules = parseDockerignore(read('.dockerignore'));
    const sources = contextSources(read('Dockerfile'));
    const tracked = trackedFiles();
    for (const source of sources) {
        const files = tracked.filter(f => covers(source, f));
        assert.ok(files.length > 0, `the Dockerfile copies ${source}, which is not tracked`);
        // A directory may be ignored and partly restored with ! rules, so only the files decide.
        assert.deepEqual(files.filter(f => (f === source || isImageInput(f)) && isIgnored(rules, f)), [], `${source} is copied by the Dockerfile but .dockerignore leaves these out`);
        assert.ok(files.some(f => !isIgnored(rules, f)), `.dockerignore leaves out all of ${source}`);
    }
});

test('the Dockerfile copies explicit paths and everything the build script and compiler need', t => {
    if (skipOutside(t, HAS_SOURCE)) return;
    const sources = contextSources(read('Dockerfile'));
    const needed = ['package.json', 'package-lock.json', 'tsconfig.json', 'server', 'shared', 'activity/src', 'tests', 'db', 'data/scams'];
    const scripts = (JSON.parse(read('package.json')) as { scripts: Record<string, string> }).scripts;
    needed.push(...[...scripts.build!.matchAll(/\bnode (scripts\/\S+)/g)].map(m => m[1]!));
    const include = (JSON.parse(read('tsconfig.json')) as { include: string[] }).include;
    needed.push(...include.map(glob => glob.replace(/\/\*\*.*$/, '')));
    assert.ok(needed.includes('scripts/bundle-sdk.mjs'));
    for (const path of needed) assert.ok(sources.some(s => covers(s, path)), `the Dockerfile does not copy ${path}`);
});

test('the .dockerignore and COPY readers follow Docker', () => {
    const rules = parseDockerignore(['# comment', '', 'docs', '/evidence/', '**/*.log', 'activity/*.md', 'scripts/*', '!scripts/bundle-sdk.mjs', 'a?c', 'tests/**/tmp', '*.pem'].join('\r\n'));
    for (const path of ['docs', 'docs/API.md', 'evidence/x/y.json', 'x.log', 'server/deep/x.log', 'activity/README.md', 'scripts/preview.mjs', 'abc', 'tests/tmp/a', 'tests/a/b/tmp/c', 'key.pem'])
        assert.equal(isIgnored(rules, path), true, path);
    for (const path of ['server/docs/a.ts', 'docs2', 'activity/src/a.md', 'scripts/bundle-sdk.mjs', 'ac', 'abbc', 'server/key.pem', 'x.logs', '#'])
        assert.equal(isIgnored(rules, path), false, path);
    // Order matters: a later rule overrides an earlier exception.
    assert.equal(isIgnored(parseDockerignore('*\n!server\nserver/secret.ts'), 'server/config.ts'), false);
    assert.equal(isIgnored(parseDockerignore('*\n!server\nserver/secret.ts'), 'server/secret.ts'), true);
    assert.equal(isIgnored(parseDockerignore('!server\n*'), 'server/config.ts'), true);

    assert.deepEqual(contextSources('FROM x AS build\nCOPY a.json b.json ./\nCOPY --chown=node:node \\\n    ./server/ /app/server\nCOPY --from=build /app/dist ./dist\n'), ['a.json', 'b.json', 'server']);
    for (const bad of ['COPY . .', 'COPY * ./', 'COPY ../x ./', 'ADD https://example.com/x ./', 'COPY ["a", "b"]']) assert.throws(() => contextSources(bad), assert.AssertionError, bad);
});

interface Job {
    name: string;
    body: string;
}

function workflowJobs(text: string): Job[] {
    const all = lines(text);
    const start = all.findIndex(l => /^jobs:\s*$/.test(l));
    assert.notEqual(start, -1, 'a workflow has a jobs section');
    const jobs: { name: string; body: string[] }[] = [];
    for (const line of all.slice(start + 1)) {
        if (/^[^\s#]/.test(line)) break;
        const name = /^ {2}([A-Za-z0-9_-]+):\s*(?:#.*)?$/.exec(line)?.[1];
        if (name) jobs.push({ name, body: [] });
        else jobs.at(-1)?.body.push(line);
    }
    return jobs.map(j => ({ name: j.name, body: j.body.join('\n') }));
}

const WORKFLOW_DIR = '.github/workflows';
const workflows = () => readdirSync(WORKFLOW_DIR).filter(f => /\.ya?ml$/.test(f)).sort().map(file => ({ file, text: read(`${WORKFLOW_DIR}/${file}`) }));
const images = (text: string) => [...text.matchAll(/^\s*(?:-\s+)?image:\s*["']?([^\s"'#]+)/gm)].map(m => m[1]!);
const PINNED_IMAGE = /^[^\s@]+@sha256:[0-9a-f]{64}$/;

// The body of one service: every line below its key that is indented further than the key.
function serviceBlock(text: string, service: string): string {
    const all = lines(text);
    const start = all.findIndex(l => new RegExp(`^\\s+${service}:\\s*$`).test(l));
    assert.notEqual(start, -1, `service ${service} not found`);
    const indent = all[start]!.search(/\S/);
    const length = all.slice(start + 1).findIndex(l => l.trim() !== '' && l.search(/\S/) <= indent);
    return all.slice(start + 1, length === -1 ? undefined : start + 1 + length).join('\n');
}

test('every workflow pins its actions and images, fixes its runners and bounds every job', t => {
    if (skipOutside(t, HAS_SOURCE)) return;
    const found = workflows();
    for (const required of ['ci.yml', 'deploy.yml']) assert.ok(found.some(w => w.file === required), `${required} is missing`);
    for (const { file, text } of found) {
        for (const [, ref] of text.matchAll(/^\s*(?:-\s+)?uses:\s*["']?([^\s"'#]+)/gm))
            assert.match(ref!, /^(?:\.\/\S+|[\w.-]+\/[\w./-]+@[0-9a-f]{40}|docker:\/\/\S+@sha256:[0-9a-f]{64})$/, `${file}: pin ${ref} to a full commit SHA`);
        for (const image of images(text)) assert.match(image, PINNED_IMAGE, `${file}: pin ${image} by digest`);
        const jobs = workflowJobs(text);
        assert.ok(jobs.length > 0, `${file} has no jobs`);
        for (const { name, body } of jobs) {
            const runner = /^ {4}runs-on:\s*(\S+)\s*(?:#.*)?$/m.exec(body)?.[1];
            assert.match(runner ?? '', /^ubuntu-\d{2}\.\d{2}$/, `${file}: job ${name} needs a fixed runner version`);
            const minutes = Number(/^ {4}timeout-minutes:\s*(\d+)\s*(?:#.*)?$/m.exec(body)?.[1]);
            assert.ok(minutes >= 1 && minutes <= 120, `${file}: job ${name} needs its own timeout-minutes`);
        }
        // Containers started by a step are reachable from the runner itself only.
        for (const [, port] of text.matchAll(/(?:^|\s)(?:-p|--publish)[ =]["']?(\S+?:\d+)["']?(?=\s|$)/gm))
            assert.match(port!, /^127\.0\.0\.1:\d*:\d+$/, `${file}: publish ${port} on loopback`);
    }
});

test('CI database services listen where the test URLs point', t => {
    if (skipOutside(t, HAS_SOURCE)) return;
    const ci = read(`${WORKFLOW_DIR}/ci.yml`);
    for (const [service, port] of [['mysql', 3306], ['postgres', 5432]] as const) {
        const job = workflowJobs(ci).find(j => new RegExp(`^ {6}${service}:\\s*$`, 'm').test(j.body));
        assert.ok(job, `no job runs a ${service} service`);
        assert.match(serviceBlock(job.body, service), new RegExp(`^\\s+ports:\\s*\\[${port}:${port}\\]\\s*$`, 'm'));
        assert.match(job.body, new RegExp(`TEST_DATABASE_URL: ${service}(?:ql)?://\\S+:${port}/`));
    }
});

test('Compose runs the exact PostgreSQL image that CI validates and publishes ports on loopback only', t => {
    if (skipOutside(t, HAS_SOURCE)) return;
    const compose = read('docker-compose.yml');
    const [validated, ...others] = images(serviceBlock(read(`${WORKFLOW_DIR}/ci.yml`), 'postgres'));
    assert.deepEqual(others, []);
    assert.match(validated ?? '', PINNED_IMAGE);
    assert.deepEqual(images(serviceBlock(compose, 'db')), [validated], 'update docker-compose.yml and ci.yml together');
    for (const image of images(compose)) assert.match(image, PINNED_IMAGE);

    for (const file of ['docker-compose.yml', 'tests/compose.validation.yml']) {
        const text = read(file);
        const entries = lines(text).flatMap((line, i, all) => {
            if (!/^\s+ports:/.test(line)) return [];
            assert.match(line, /^\s+ports:\s*(?:!override\s*)?$/, `${file}: list one port per line`);
            const rest = all.slice(i + 1);
            const end = rest.findIndex(l => !/^\s+-\s/.test(l));
            return rest.slice(0, end === -1 ? undefined : end);
        });
        assert.equal(entries.length, 2, `${file}: db and app each publish one port`);
        for (const entry of entries) assert.match(entry, /^\s+- "127\.0\.0\.1:\d*:\d+"\s*$/, `${file}: ${entry.trim()}`);
    }

    // The container must outlive the 30-second hard stop in createShutdown().
    const grace = Number(/^\s+stop_grace_period:\s*(\d+)s\s*$/m.exec(serviceBlock(compose, 'app'))?.[1]);
    assert.ok(grace > 30, 'stop_grace_period must be longer than the shutdown hard stop');
});
