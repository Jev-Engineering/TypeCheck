import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Static checks of the Activity stylesheet, the legal pages' stylesheet and the dashboard markup.
// The test runner has no DOM, so markup checks read the source.
const css = async (path: string) => (await readFile(path, 'utf8')).replaceAll('\r\n', '\n');
type Tokens = Map<string, string>;
function declarations(block: string, into: Tokens = new Map()): Tokens {
    for (const m of block.matchAll(/(--[\w-]+)\s*:\s*([^;}]+)/g))
        into.set(m[1]!, m[2]!.trim());
    return into;
}
// The body of the first rule whose selector is exactly `selector`.
function rule(source: string, selector: string): string {
    const at = source.indexOf(selector + '{');
    assert.notEqual(at, -1, `missing rule ${selector}`);
    const start = at + selector.length + 1;
    let depth = 1, i = start;
    for (; depth && i < source.length; i++)
        depth += source[i] === '{' ? 1 : source[i] === '}' ? -1 : 0;
    return source.slice(start, i - 1);
}
function resolve(tokens: Tokens, value: string): string {
    for (let i = 0; i < 10; i++) {
        const m = /^var\((--[\w-]+)\)$/.exec(value);
        if (!m) return value;
        const next = tokens.get(m[1]!);
        assert.ok(next, `undefined token ${m[1]}`);
        value = next;
    }
    throw new Error('token cycle');
}
function luminance(hex: string) {
    assert.match(hex, /^#[0-9a-f]{6}$/i, `expected an opaque hex colour, got ${hex}`);
    const [r, g, b] = [1, 3, 5].map(i => {
        const c = parseInt(hex.slice(i, i + 2), 16) / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(tokens: Tokens, fg: string, bg: string) {
    const a = luminance(resolve(tokens, fg)), b = luminance(resolve(tokens, bg));
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

async function activitySchemes() {
    const source = await css('activity/style.css');
    const light = declarations(rule(source, ':root'));
    const forced = declarations(rule(source, ':root[data-theme="dark"]'), new Map(light));
    const media = rule(source, '@media (prefers-color-scheme:dark)');
    const followed = declarations(rule(media, ':root:not([data-theme="light"])'), new Map(light));
    return { source, schemes: { light, 'dark (data-theme)': forced, 'dark (system)': followed } };
}

test('error text meets WCAG AA 4.5:1 on every surface it is drawn on, in light and dark schemes', async () => {
    const { schemes } = await activitySchemes();
    for (const [name, tokens] of Object.entries(schemes))
        for (const bg of ['var(--surface)', 'var(--field)', 'var(--bg)']) {
            const ratio = contrast(tokens, 'var(--bad-text)', bg);
            assert.ok(ratio >= 4.5, `${name}: --bad-text on ${bg} is ${ratio.toFixed(2)}:1`);
        }
    // White text on the red fill (danger hover, red badges) keeps passing too.
    assert.ok(contrast(schemes.light, 'var(--paper)', 'var(--bad)') >= 4.5);
});

test('legal page eyebrow meets WCAG AA 4.5:1 in light and dark schemes', async () => {
    const source = await css('activity/legal/legal.css');
    const light = declarations(rule(source, ':root'));
    const dark = declarations(rule(rule(source, '@media (prefers-color-scheme:dark)'), ':root'), new Map(light));
    const color = /color:(var\(--[\w-]+\))/.exec(rule(source, '.eyebrow'))?.[1];
    assert.ok(color, 'eyebrow colour should use a palette token');
    for (const [name, tokens] of Object.entries({ light, dark })) {
        const ratio = contrast(tokens, color, 'var(--bg)');
        assert.ok(ratio >= 4.5, `${name}: eyebrow is ${ratio.toFixed(2)}:1`);
    }
});

test('the Activity stylesheet only references defined tokens and keeps the square, themed look', async () => {
    const { source } = await activitySchemes();
    const defined = declarations(source);
    for (const m of source.matchAll(/var\((--[\w-]+)/g))
        assert.ok(defined.has(m[1]!), `${m[1]} is used but never defined`);
    for (const selector of ['.content-policy ', '.content-sample ', '.content-result ']) {
        const body = rule(source, selector);
        assert.doesNotMatch(body, /#[0-9a-f]{3,6}\b/i, `${selector.trim()} uses a hard-coded colour`);
        assert.doesNotMatch(body, /border-radius/, `${selector.trim()} rounds corners`);
    }
});

test('disabled buttons show not-allowed; only busy buttons show the wait cursor', async () => {
    const { source } = await activitySchemes();
    assert.match(rule(source, 'button:disabled'), /cursor:not-allowed/);
    assert.match(rule(source, 'button[aria-busy="true"]'), /cursor:wait/);
    assert.equal(source.match(/cursor:wait/g)?.length, 1);
    const main = await readFile('activity/src/main.ts', 'utf8');
    assert.ok(/setAttribute\('aria-busy', 'true'\)/.test(main), 'missing busy state set');
    assert.ok(/removeAttribute\('aria-busy'\)/.test(main), 'missing busy state cleared');
});

test('the sidebar scrolls in short Activity panes, meters are styled and dialog close stays in the sticky title bar', async () => {
    const { source } = await activitySchemes();
    assert.match(rule(source, '.sidebar'), /height:100vh;overflow-y:auto/);
    assert.match(rule(source, 'meter'), /border:1px solid var\(--line\)/);
    assert.match(source, /meter::-moz-meter-bar\{background:var\(--text\)\}/);
    assert.match(rule(source, '.modal>.window-bar'), /position:sticky;top:0/);
    assert.doesNotMatch(rule(source, '.window-close'), /position:absolute/);
});

test('dashboard markup exposes the current page, dialog names, a skip link, Enter-submitting forms and legal links', async () => {
    const main = await readFile('activity/src/main.ts', 'utf8');
    assert.ok(/setAttribute\('aria-current', 'page'\)/.test(main), 'missing aria-current on the active page');
    assert.ok(/setAttribute\('aria-labelledby', `\$\{id\}-title`\)/.test(main), 'missing dialog aria-labelledby');
    assert.ok(/setAttribute\('aria-describedby', `\$\{id\}-description`\)/.test(main), 'missing dialog aria-describedby');
    assert.ok(/class: 'skip-link', href: '#main'/.test(main), 'missing skip link');
    // The confirm button joins the dialog's action row instead of trailing after it.
    assert.ok(/querySelector\('\.window-body \.actions'\)!\.prepend\(yes\)/.test(main), 'missing confirm button in the action row');
    for (const row of ["form('form-row', field('Group name'", "form('form-row', field('Record type'", "form('credential-form', field('New or replacement API key'"])
        assert.ok(main.includes(row), `missing form: ${row}`);
    assert.ok(/submit\.type = 'submit'/.test(main), 'missing primary button submits its form');
    assert.ok(/\['Terms of Service', '\/terms'\], \['Privacy Policy', '\/privacy'\]/.test(main), 'missing legal links in the footer');
    assert.ok(/openExternalLink\(\{ url \}\)/.test(main), 'missing legal links open outside Discord');
    assert.ok(!main.includes('NO TEXT MODERATION'), 'stale Overview hero badge');
});

// The source of one top-level function in main.ts, up to the next top-level declaration.
function functionSource(main: string, name: string): string {
    const at = main.indexOf(`\nfunction ${name}(`);
    assert.notEqual(at, -1, `missing function ${name}`);
    const next = main.slice(at + 1).search(/\n(?:async function|function|const|let) /);
    return main.slice(at + 1, next === -1 ? undefined : at + 1 + next);
}

test('dialogs open on the first field of their body, not on the ✕ in the title bar', async () => {
    const main = await readFile('activity/src/main.ts', 'utf8');
    const modal = functionSource(main, 'modal');
    // showModal() focuses the first focusable element, which is now the ✕, so the dialog moves focus straight after it.
    assert.match(modal, /d\.showModal\(\);\s*d\.querySelector<HTMLElement>\(firstField\)\?\.focus\(\);/, 'dialog does not move focus to its first field');
    const selector = /const firstField = '([^']+)';/.exec(main)?.[1];
    assert.ok(selector, 'missing first-field selector');
    assert.match(selector, /^\.window-body /, 'first field must come from the dialog body, not the title bar');
    for (const tag of ['input', 'select', 'textarea'])
        assert.match(selector, new RegExp(`\\b${tag}\\b`), `first field skips ${tag}`);
    assert.match(selector, /:not\(:disabled\)/, 'first field may be disabled');
    // Confirmations have no field, so focus stays on ✕ and never lands on Confirm (a danger button).
    assert.doesNotMatch(selector, /button|\.danger|\[tabindex/, 'first field may be a button');
    assert.match(functionSource(main, 'confirmAction'), /modal\(title, description, h\('div'\), \[\]\)/, 'confirmation dialog gained a body field');
});

test('approving a rule needs a click, and the API key field is kept out of password managers', async () => {
    const main = await readFile('activity/src/main.ts', 'utf8');
    const modal = functionSource(main, 'modal');
    assert.match(modal, /submitOnEnter = true\)/, 'modal cannot opt out of Enter submission');
    assert.match(modal, /const primary = submitOnEnter && /, 'Enter submission ignores the opt-out');
    assert.match(functionSource(main, 'approveRule'), /button\('Approve current configuration'[\s\S]*\}\)\], false\);\s*\}$/, 'approval dialog submits on Enter');
    assert.match(main, /key\.autocomplete = 'off';/, 'API key field invites autofill');
    assert.match(main, /key\.setAttribute\('data-1p-ignore', ''\);/);
    assert.match(main, /key\.setAttribute\('data-lpignore', 'true'\);/);
    assert.ok(!main.includes("'new-password'"), 'API key field still asks to save a new password');
    const { source } = await activitySchemes();
    assert.ok(!source.includes('.modal .window-body>.button'), 'dead dialog button margin rule');
});
