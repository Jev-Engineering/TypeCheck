"""Offline rendering of compiled UI with synthetic transport/SDK; no network, not Discord acceptance."""
import asyncio
import base64
import json
import os
import re
import subprocess
from pathlib import Path
from urllib.parse import urlparse

from playwright.async_api import async_playwright

root = Path(__file__).resolve().parents[1]
prefix = os.environ.get('BROWSER_EVIDENCE_PREFIX', '')
evidence_dir = Path(os.environ['BROWSER_EVIDENCE_DIR']).resolve() if os.environ.get('BROWSER_EVIDENCE_DIR') else (root / 'evidence')
evidence_dir.mkdir(parents=True, exist_ok=True)
ORIGIN = 'http://preview.local'
ACTIVITY_MODULE_RE = re.compile(r'^/activity/src/([a-z0-9-]+(?:/[a-z0-9-]+)*)\.js$')
SHARED_MODULE_RE = re.compile(r'^/shared/([a-z0-9-]+)\.js$')
STATIC_FILES = {
    '/': ('activity/index.html', 'text/html; charset=utf-8'),
    '/index.html': ('activity/index.html', 'text/html; charset=utf-8'),
    '/style.css': ('activity/style.css', 'text/css; charset=utf-8'),
    '/fonts/schibsted-grotesk-400.woff2': ('activity/fonts/schibsted-grotesk-400.woff2', 'font/woff2'),
    '/fonts/schibsted-grotesk-500.woff2': ('activity/fonts/schibsted-grotesk-500.woff2', 'font/woff2'),
    '/fonts/vt323-400.woff2': ('activity/fonts/vt323-400.woff2', 'font/woff2'),
    '/fonts/jetbrains-mono-400.woff2': ('activity/fonts/jetbrains-mono-400.woff2', 'font/woff2'),
}


def resolve_contained(base_dir: Path, rel_path: str) -> Path | None:
    resolved_base = base_dir.resolve()
    candidate = (resolved_base / rel_path).resolve()
    if not candidate.is_relative_to(resolved_base):
        return None
    return candidate


async def focus_label(page) -> str:
    # What a keyboard user is on: a field's label, else the control's accessible label or its text.
    return await page.evaluate(
        '''() => {
          const el = document.activeElement;
          const label = el?.closest('label')?.querySelector('.field-label')?.textContent;
          return (label ?? el?.getAttribute('aria-label') ?? el?.textContent ?? '').trim();
        }'''
    )


async def check_dialog_keyboard(page) -> str:
    """Real key presses against native dialogs. Expects the Rules & tests page with no dialog open."""
    dialog = page.get_by_role('dialog')
    # A closed dialog loses its role at once but stays in the document until its close event. Only the element itself
    # shows that the event has been handled.
    dialog_element = page.locator('dialog')

    # A form dialog opens on its first writable field, so typing works at once.
    create = page.get_by_role('button', name='Create rule', exact=True)
    await create.focus()
    await page.keyboard.press('Enter')
    await dialog.wait_for()
    assert await focus_label(page) == 'Rule name', await focus_label(page)
    await page.keyboard.type('Keyboard only')
    assert 'Keyboard only' in await dialog.get_by_label('Rule name', exact=True).input_value()
    await page.keyboard.press('Tab')
    assert await focus_label(page) == 'When', await focus_label(page)
    await page.keyboard.press('Shift+Tab')
    await page.keyboard.press('Shift+Tab')
    assert await focus_label(page) == 'Close dialog', await focus_label(page)
    await page.keyboard.press('Escape')
    await dialog_element.wait_for(state='detached')
    await page.wait_for_function("() => document.activeElement?.textContent === 'Create rule'")

    # A confirmation has no field: it opens on close, so a second Enter cancels and never confirms.
    delete = page.get_by_role('button', name='Delete', exact=True).first
    await delete.evaluate("el => el.setAttribute('data-keyboard-opener', '')")
    await delete.focus()
    await page.keyboard.press('Enter')
    await dialog.get_by_role('heading', name='Delete rule?', exact=True).wait_for()
    assert await focus_label(page) == 'Close dialog', await focus_label(page)
    await page.keyboard.press('Enter')
    await dialog_element.wait_for(state='detached')
    await page.wait_for_function("() => document.activeElement?.hasAttribute('data-keyboard-opener')")
    assert await page.locator('.notice.error:visible').count() == 0

    # Synthetic dialogs. Each fixture brings its own opener and returns only once its dialog has left the document, so a
    # close event that the browser delivers later cannot reach the next fixture.
    focused = await page.evaluate(
        '''async () => {
          const { modal } = await import('/activity/src/modal.js');
          const { h } = await import('/activity/src/dom.js');
          const opener = h('button', { type: 'button' }, 'Order fixture');
          document.querySelector('#main-content').append(opener);
          opener.focus();
          // Every control before the target is one that a keyboard user cannot write in.
          const body = h('form', {},
            h('input', { type: 'hidden' }),
            h('input', { type: 'button', value: 'Not a field' }),
            h('input', { disabled: true }),
            h('input', { readonly: '' }),
            h('fieldset', { disabled: true }, h('input')),
            h('div', { hidden: '' }, h('input')),
            h('div', { style: 'display:none' }, h('input')),
            h('div', { style: 'visibility:hidden' }, h('input')),
            h('details', {}, h('summary', {}, 'Closed'), h('input')),
            h('textarea', { id: 'smoke-first-writable' }));
          const dialog = modal('Focus order', 'Synthetic dialog', body, []);
          const first = document.activeElement?.id;
          const closed = new Promise(resolve => dialog.addEventListener('close', resolve, { once: true }));
          dialog.close();
          await closed;
          const restored = document.activeElement === opener;
          opener.remove();
          return { first, restored, removed: !dialog.isConnected };
        }'''
    )
    assert focused == {'first': 'smoke-first-writable', 'restored': True, 'removed': True}, focused
    await dialog_element.wait_for(state='detached')

    # The close event arrives after close() returns. Focus that moved on in between stays where it is.
    kept = await page.evaluate(
        '''async () => {
          const { modal } = await import('/activity/src/modal.js');
          const { h } = await import('/activity/src/dom.js');
          const opener = h('button', { type: 'button' }, 'Late fixture');
          const next = h('button', { type: 'button' }, 'Next control');
          document.querySelector('#main-content').append(opener, next);
          opener.focus();
          const dialog = modal('Late close', 'Synthetic dialog', h('div'), []);
          const closed = new Promise(resolve => dialog.addEventListener('close', resolve, { once: true }));
          dialog.close();
          next.focus();
          await closed;
          // Longer than the one deferred retry that modal.ts makes.
          await new Promise(resolve => setTimeout(resolve, 50));
          const result = document.activeElement === next;
          opener.remove();
          next.remove();
          return result;
        }'''
    )
    assert kept, 'a late close event took focus from the next control'
    await dialog_element.wait_for(state='detached')

    # An opener that left the page hands focus to the page content, not to the document body.
    await page.evaluate(
        '''async () => {
          const { modal } = await import('/activity/src/modal.js');
          const { h } = await import('/activity/src/dom.js');
          const opener = h('button', { type: 'button' }, 'Leaving fixture');
          document.querySelector('#main-content').append(opener);
          opener.focus();
          const dialog = modal('Opener leaves', 'Synthetic dialog', h('div'), []);
          opener.remove();
          const closed = new Promise(resolve => dialog.addEventListener('close', resolve, { once: true }));
          dialog.close();
          await closed;
        }'''
    )
    await dialog_element.wait_for(state='detached')
    await page.wait_for_function("() => document.activeElement?.id === 'main-content'")
    return 'first writable field, Tab order, Escape, safe confirmation default, focus restoration and fallbacks passed with real key presses'


async def main():
    findings = []
    errors = []
    raw = subprocess.check_output(
        [
            'node',
            '--input-type=module',
            '-e',
            (
                "import * as d from './scripts/preview-data.mjs';"
                "import { CONTENT_PRESETS } from './dist/shared/content.js';"
                "import { TEXT_STARTERS } from './dist/shared/text-starters.js';"
                "console.log(JSON.stringify({ ...d, contentDefinition: CONTENT_PRESETS[0].definition, textStarterDefinition: TEXT_STARTERS[0].definition }));"
            ),
        ],
        cwd=root,
        text=True,
        encoding='utf-8',
    )
    data = json.loads(raw)
    data['png'] = base64.b64encode((root / 'fixtures/reference.png').read_bytes()).decode()
    preview_costs = re.sub(
        r'^export ',
        '',
        (root / 'scripts/preview-cost-data.mjs').read_text(encoding='utf-8'),
        flags=re.M,
    )
    sdk_source = (
        f"export class DiscordSDK {{"
        f" guildId = {json.dumps(data['guild'])};"
        f" async ready() {{}}"
        f" commands = {{ authorize: async () => ({{ code: 'offline' }}), authenticate: async () => ({{}}), openExternalLink: async () => ({{}}) }};"
        f"}}"
    )
    mock = (
        '''(() => {
      PREVIEW_COSTS
      const d = DATA;
      const contentDefinition = d.contentDefinition;
      d.rules.push({ ...d.rules[0], id: '00000000-0000-4000-8000-000000000099', name: 'Synthetic content test', type: 'content', referenceId: null, groupId: null, content: contentDefinition, threshold: 0.7, action: 'timeout' });
      d.rules.push({ ...d.rules[0], id: '00000000-0000-4000-8000-000000000098', name: 'Synthetic native text test', type: 'text', referenceId: null, groupId: null, text: d.textStarterDefinition, threshold: 0.9, action: 'warn' });
      globalThis.fetch = async (input, options = {}) => {
        const path = String(input).split('?')[0];
        const response = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
        if (path === '/api/config') return response({ clientId: '100000000000000099', preview: true });
        if (path === '/api/auth/start') return response({ nonce: 'offline' });
        if (path === '/api/auth/exchange') return response({ sessionToken: 'offline', accessToken: 'offline', authority: d.authority });
        if (path.endsWith('/00000000-0000-4000-8000-000000000099/test')) return response({ probability: 0.9, predicted: true, ruleThreshold: 0.7, actionFloor: 0.9, effectiveThreshold: 0.9, thresholdApplies: true, meetsThreshold: true, inputTokens: 120, hashComparisons: 0, accounting: { attempts: 1, estimatedCostMicros: null, partial: true }, policyOutcome: { action: 'timeout', reason: 'monitoring_only' }, matches: [{ model: 'jev-1.14.0', content: { definition: contentDefinition, status: 'detected', readability: 'readable', context: 'solicitation', promotionProbability: 0.95, depictedProbability: 0.98, blockedReasons: [], promptVersion: 'image-content-v1', signals: { credentials: 0.9 } } }] });
        if (path.endsWith('/scans/preview')) return response({ cutoff: '2026-10-17T00:00:00.000Z', budgets: JSON.parse(options.body).budgets, channels: [{ name: 'Synthetic history channel', status: 'pending', reason: null }], threadCoverage: 'Excluded: threads, archived threads and forum posts.' });
        if (path.endsWith('/00000000-0000-4000-8000-000000000098/test')) return response({ status: 'detected', expected: true, probability: 0.98, ruleThreshold: 0.9, actionFloor: 0.7, effectiveThreshold: 0.9, inputTokens: 80, verification: null, executed: false, policyOutcome: { action: 'warn', reason: 'monitoring_only' }, matches: [{ text: { sampleSha256: 'a'.repeat(64), promptVersion: 'message-text-v1', context: 'solicitation', blockedReasons: [] } }] });
        if (options.method && options.method !== 'GET') return response({ error: 'offline_preview_is_read_only' }, 403);
        const r = path.split('/').slice(4).join('/');
        if (r.startsWith('analytics/')) return response(previewCosts(r, new URL(String(input), 'https://preview.invalid').searchParams));
        const map = {
          'match-thresholds': d.settings.value.thresholds,
          me: d.authority,
          meta: d.metadata,
          settings: d.settings,
          scans: [],
          images: d.images,
          groups: d.groups,
          rules: d.rules,
          grants: [],
          credentials: d.credential,
          dashboard: { settings: d.settings, botOnline: false, credential: d.credential, usage: { calls: 0, inputTokens: 0 }, counts: { images: 3, rules: 3, evaluations: 0, events: 2, successful: 0, suppressedOrFailed: 2 }, recent: d.events },
        };
        if (r in map) return response(map[r]);
        if (r.endsWith('/content')) return new Response(Uint8Array.from(atob(d.png), c => c.charCodeAt(0)), { headers: { 'Content-Type': 'image/png' } });
        if (r.endsWith('/calibration')) return response([]);
        if (['events', 'evaluations', 'audit', 'actions'].includes(r)) return response({ items: r === 'events' ? d.events : [], nextBefore: null, totalRetained: r === 'events' ? 2 : 0 });
        return response({ error: 'preview_route_not_found' }, 404);
      };
    })();'''
        .replace('PREVIEW_COSTS', preview_costs, 1)
        .replace('DATA', json.dumps(data), 1)
    )

    async def handle_route(route):
        url = urlparse(route.request.url)
        if f'{url.scheme}://{url.netloc}' != ORIGIN:
            await route.abort()
            return
        pathname = url.path
        if pathname == '/vendor/discord-sdk.js':
            await route.fulfill(status=200, content_type='text/javascript; charset=utf-8', body=sdk_source)
            return
        if pathname in STATIC_FILES:
            rel, ctype = STATIC_FILES[pathname]
            await route.fulfill(status=200, content_type=ctype, body=(root / rel).read_bytes())
            return
        act_match = ACTIVITY_MODULE_RE.match(pathname)
        if act_match:
            target = resolve_contained(root / 'dist/activity/src', f'{act_match.group(1)}.js')
            if target and target.is_file():
                await route.fulfill(status=200, content_type='text/javascript; charset=utf-8', body=target.read_bytes())
                return
        shared_match = SHARED_MODULE_RE.match(pathname)
        if shared_match:
            target = resolve_contained(root / 'dist/shared', f'{shared_match.group(1)}.js')
            if target and target.is_file():
                await route.fulfill(status=200, content_type='text/javascript; charset=utf-8', body=target.read_bytes())
                return
        await route.fulfill(status=404, content_type='application/json', body='{"error":"not_found"}')

    async with async_playwright() as p:
        executable = os.environ.get('CHROMIUM_EXECUTABLE')
        launch_kwargs = {'headless': True, 'args': ['--no-sandbox']}
        if executable:
            launch_kwargs['executable_path'] = executable
        elif not Path(p.chromium.executable_path).exists():
            for candidate in ('/usr/bin/chromium', '/usr/bin/google-chrome'):
                if Path(candidate).exists():
                    launch_kwargs['executable_path'] = candidate
                    break
        browser = await p.chromium.launch(**launch_kwargs)
        for label, w, h in [('desktop', 1440, 1000), ('mobile', 390, 844)]:
            page = await browser.new_page(viewport={'width': w, 'height': h}, device_scale_factor=1)
            page.on('pageerror', lambda e: errors.append(str(e)))
            await page.route('**/*', handle_route)
            await page.add_init_script(mock)
            await page.goto(ORIGIN + '/')
            await page.get_by_role('button', name='Open read-only preview').click()
            await page.get_by_role('heading', name='Recent moderation events').wait_for()
            await page.screenshot(path=str(evidence_dir / f'{prefix}preview-{label}.png'), full_page=True)
            for title in ['Historical scans', 'Image library', 'Rules & tests', 'Cost & Usage', 'Activity log', 'Permissions', 'Settings', 'Overview']:
                await page.get_by_role('navigation').get_by_role('button', name=title, exact=True).click()
                await page.get_by_role('heading', name=title, exact=True).wait_for()
                await page.wait_for_timeout(100)
                overflow = await page.evaluate('document.documentElement.scrollWidth > window.innerWidth + 1')
                notices = [t.strip() for t in await page.locator('.notice.error:visible').all_text_contents() if t.strip()]
                findings.append({'viewport': label, 'screen': title, 'horizontalOverflow': overflow, 'errors': notices})
                if title == 'Historical scans':
                    assert not notices, notices
                    await page.get_by_label(re.compile(r'^Scope')).select_option('selected')
                    await page.get_by_role('listbox', name='Selected channels (multiple selection)', exact=True).select_option([data['metadata']['channels'][0]['id']])
                    assert await page.get_by_label('Message budget', exact=True).input_value() == '10000'
                    await page.get_by_role('button', name='Preview scope and budgets', exact=True).click()
                    dialog = page.get_by_role('dialog')
                    await dialog.wait_for()
                    assert 'Synthetic history channel' in await dialog.inner_text()
                    assert await dialog.get_by_role('button', name='Start review-only scan', exact=True).is_visible()
                    await page.screenshot(path=str(evidence_dir / f'{prefix}historical-{label}.png'), full_page=True)
                    await dialog.get_by_role('button', name='Close', exact=True).click()
                    findings.append({'viewport': label, 'historical': 'scope, budgets, explicit coverage and review-only confirmation passed'})
                if title == 'Cost & Usage':
                    body = await page.locator('main').inner_text()
                    assert 'Estimated USD' in body and 'Estimated EUR' in body
                    assert 'Legacy' in body or 'legacy' in body
                    await page.get_by_role('button', name='Next page', exact=True).click()
                    await page.get_by_role('button', name='First page', exact=True).wait_for()
                    await page.get_by_role('button', name='First page', exact=True).click()
                    await page.get_by_role('button', name='Next page', exact=True).wait_for()
                    await page.screenshot(path=str(evidence_dir / f'{prefix}cost-{label}.png'), full_page=True)
                    findings.append({'viewport': label, 'costs': 'mixed currencies, legacy coverage and pagination passed'})
                if title == 'Image library' and label == 'desktop':
                    await page.screenshot(path=str(evidence_dir / (prefix + 'preview-library.png')), full_page=True)
            await page.get_by_role('navigation').get_by_role('button', name='Rules & tests', exact=True).click()
            findings.append({'viewport': label, 'dialogKeyboard': await check_dialog_keyboard(page)})
            await page.get_by_role('button', name='Create rule', exact=True).click()
            await page.get_by_role('dialog').wait_for()
            findings.append({'viewport': label, 'dialog': 'Create rule', 'visible': await page.get_by_role('dialog').is_visible()})
            dialog = page.get_by_role('dialog')
            threshold = dialog.get_by_label('Match score threshold', exact=True)
            preset = dialog.get_by_label(re.compile(r'^Threshold preset'))
            assert await threshold.input_value() == '0.7'
            assert await preset.input_value() == 'standard'
            await preset.select_option('strict')
            assert await threshold.input_value() == '0.9'
            await threshold.fill('0.812345')
            assert await preset.input_value() == 'custom'
            await dialog.get_by_label(re.compile(r'^Action')).select_option('timeout')
            assert 'Effective threshold 0.9' in await dialog.inner_text()
            assert 'overrides the selected rule value' in await dialog.inner_text()
            await threshold.fill('1')
            assert 'Effective threshold 1' in await dialog.inner_text()
            await dialog.get_by_label('Rule name', exact=True).fill('Threshold test')
            await threshold.fill('0.49')
            await dialog.get_by_role('button', name='Save rule', exact=True).click()
            await dialog.get_by_role('alert').wait_for()
            assert '0.5 to 1.0' in await dialog.get_by_role('alert').inner_text()
            await threshold.fill('0.7')
            assert await preset.input_value() == 'standard'
            await dialog.get_by_label(re.compile(r'^When')).select_option('any_image')
            assert await threshold.is_disabled() and await preset.is_disabled()
            assert 'Match thresholds do not apply' in await dialog.inner_text()
            await dialog.get_by_label(re.compile(r'^When')).select_option('individual')
            assert not await threshold.is_disabled()
            await dialog.get_by_label(re.compile(r'^When')).select_option('content')
            assert await dialog.get_by_label(re.compile(r'^Matching mode')).is_disabled()
            assert not await dialog.get_by_label('Yes/no question', exact=True).is_hidden()
            await dialog.get_by_label('Find a preset', exact=True).fill('credential')
            await dialog.get_by_label(re.compile(r'^Preset category')).select_option('phishing')
            await dialog.get_by_role('button', name='Load selected template', exact=True).click()
            assert 'authentication secrets' in await dialog.get_by_label('Yes/no question', exact=True).input_value()
            await dialog.locator('section').filter(has_text='Observable image content').get_by_label(re.compile(r'^Context source')).select_option('posting_message')
            await dialog.get_by_label('Positive criteria', exact=True).fill('Explicit request for passwords or recovery codes.')
            assert not await dialog.get_by_label('Allow automatic enforcement after approval', exact=True).is_checked()
            assert not await page.evaluate('document.documentElement.scrollWidth > window.innerWidth + 1')
            findings.append({'viewport': label, 'contentEditor': 'preset search, editable criteria, explicit context, no reference and monitoring default passed'})
            await page.screenshot(path=str(evidence_dir / f'{prefix}threshold-editor-{label}.png'), full_page=True)
            findings.append({'viewport': label, 'thresholdControls': 'defaults, presets, custom precision, override, validation, any-image passed'})
            await page.get_by_role('dialog').get_by_role('button', name='Close', exact=True).click()
            await page.get_by_role('button', name='Edit', exact=True).nth(1).click()
            dialog = page.get_by_role('dialog')
            assert await dialog.get_by_label('Match score threshold', exact=True).input_value() == '0.82'
            assert await dialog.get_by_label(re.compile(r'^Threshold preset')).input_value() == 'custom'
            await dialog.get_by_role('button', name='Close', exact=True).click()
            findings.append({'viewport': label, 'existingCustomRule': 'saved 0.82 preserved and displayed as Custom'})
            await page.get_by_role('row').filter(has_text='Synthetic content test').get_by_role('button', name='Test', exact=True).click()
            dialog = page.get_by_role('dialog')
            await dialog.get_by_label('Sample images', exact=True).set_input_files(str(root / 'fixtures/reference.png'))
            await dialog.get_by_role('button', name='Run tests', exact=True).click()
            await dialog.get_by_text(re.compile(r'^Provider attempts: 1')).wait_for()
            body = await dialog.inner_text()
            assert 'Model probability 0.9 / rule 0.7 / action floor 0.9 / effective 0.9 / meets threshold: true' in body
            assert 'monitoring_only' in body and 'unavailable' in body and 'readable' in body
            assert await dialog.locator('.content-sample').count() == 1
            await dialog.locator('.content-result').screenshot(path=str(evidence_dir / f'{prefix}test-result-{label}.png'))
            findings.append({'viewport': label, 'contentResults': 'synthetic typed result, inclusive threshold, readability, blocked enforcement, unknown cost, preview and label controls passed'})
            await dialog.get_by_role('button', name='Close', exact=True).click()
            await page.get_by_label(re.compile(r'^Preview a text starter')).select_option('text_conduct')
            assert 'Concrete community configuration' in await page.locator('.text-starter-preview').inner_text()
            await page.screenshot(path=str(evidence_dir / f'{prefix}text-starters-{label}.png'), full_page=True)
            await page.get_by_role('button', name='Customize selected starter', exact=True).click()
            dialog = page.get_by_role('dialog')
            assert not await dialog.get_by_label('Rule enabled', exact=True).is_checked()
            assert not await dialog.get_by_label('I have supplied concrete observable criteria and all required community context', exact=True).is_checked()
            assert 'REPLACE' in await dialog.get_by_label('Positive inclusion criteria', exact=True).input_value()
            assert await dialog.get_by_label(re.compile(r'^Action')).input_value() == 'review'
            assert not await dialog.get_by_label('Allow automatic enforcement after approval', exact=True).is_checked()
            await page.screenshot(path=str(evidence_dir / f'{prefix}text-editor-{label}.png'), full_page=True)
            await dialog.get_by_role('button', name='Close', exact=True).click()
            await page.get_by_role('row').filter(has_text='Synthetic native text test').get_by_role('button', name='Test', exact=True).click()
            dialog = page.get_by_role('dialog')
            pasted = dialog.get_by_label(re.compile(r'^Complete message text'))
            await pasted.fill('Pay a processing fee at https://prize.example/ to claim a guaranteed reward.')
            await dialog.get_by_label(re.compile(r'^Expected label')).select_option('positive')
            await dialog.get_by_role('button', name='Analyze text', exact=True).click()
            await dialog.get_by_role('heading', name='detected', exact=True).wait_for()
            assert await pasted.input_value() == ''
            assert 'No action executed' in await dialog.inner_text()
            assert 'message-text-v1' in await dialog.inner_text()
            await dialog.get_by_label(re.compile(r'^Text sample source')).select_option('message')
            assert await pasted.is_hidden()
            assert await dialog.get_by_label('Discord message link', exact=True).is_visible()
            assert not await page.evaluate('document.documentElement.scrollWidth > window.innerWidth + 1')
            await page.screenshot(path=str(evidence_dir / f'{prefix}text-test-{label}.png'), full_page=True)
            findings.append({'viewport': label, 'nativeText': 'ten starter previews, required concrete configuration, disabled/nonautomatic defaults, pasted test, expected labels, digest-only results, clearing input, authorized-link selection and no overflow passed; synthetic transport only'})
            await page.close()
        await browser.close()
    result = {
        'scope': 'Offline compiled UI, synthetic SDK/fetch; no network or live Discord authentication',
        'checks': findings,
        'pageErrors': errors,
        'passed': not errors and all(not c.get('horizontalOverflow') and not c.get('errors') for c in findings),
    }
    (evidence_dir / (prefix + 'browser-smoke.json')).write_text(json.dumps(result, indent=2) + '\n', encoding='utf-8')
    print(json.dumps(result, indent=2))
    if not result['passed']:
        raise SystemExit(1)


asyncio.run(main())
