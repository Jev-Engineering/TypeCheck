"""Optional data-use panel in a real browser: compiled UI, actual HTTP handlers, isolated memory store.

Self-contained and offline: starts scripts/pack-ui-server.mjs on a free loopback port and blocks every
other origin. Discord and provider adapters are synthetic. Not live acceptance.
"""
import asyncio
import json
import os
import re
import signal
import socket
import subprocess
from pathlib import Path
from urllib.parse import urlparse

from playwright.async_api import async_playwright

root = Path(__file__).resolve().parents[1]
evidence_dir = Path(os.environ['BROWSER_EVIDENCE_DIR']).resolve() if os.environ.get('BROWSER_EVIDENCE_DIR') else (root / 'evidence' / 'consent49')
evidence_dir.mkdir(parents=True, exist_ok=True)
PROBE = (root / 'scripts' / 'consent-browser-workflow.js').read_text(encoding='utf-8')
PROBE = PROBE[PROBE.index('() => {'):]
EARLIER = '2026-10-17.1'
REVIEW, TRAINING = 'typesafeReviewConsent', 'completeTechTrainingConsent'
LABELS = {REVIEW: re.compile(r'^Allow TypeSafe to review'), TRAINING: re.compile(r'^Allow CompleteTech LLC')}
SETTINGS = '**/api/g/*/settings'


def free_port() -> int:
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def start_harness(port: int) -> subprocess.Popen:
    process = subprocess.Popen(
        ['node', 'scripts/pack-ui-server.mjs'],
        cwd=root,
        env={**os.environ, 'PACK_UI_PORT': str(port)},
        stdout=subprocess.PIPE,
        text=True,
        encoding='utf-8',
    )
    # The harness prints one line once it listens. End of output means it failed to start.
    for line in process.stdout:
        if line.startswith('Offline pack integration UI'):
            return process
    raise RuntimeError(f'harness exited with {process.wait()}; run npm run build first')


class Panel:
    def __init__(self, page, origin: str):
        self.page = page
        self.origin = origin

    async def probe(self) -> dict:
        return await self.page.evaluate(PROBE)

    async def ready(self):
        await self.page.get_by_role('heading', name='Optional data use', exact=True).wait_for()
        # The credential panel is appended last, so the page has settled once it is there.
        await self.page.get_by_role('heading', name='Jev API credential', exact=True).wait_for()

    async def open(self):
        await self.page.goto(self.origin + '/')
        await self.page.get_by_role('button', name='Open offline integration test', exact=True).click()
        await self.page.get_by_role('navigation').get_by_role('button', name='Settings', exact=True).click()
        await self.ready()

    async def refresh(self):
        await self.page.get_by_role('button', name='Refresh', exact=True).click()
        await self.ready()

    def box(self, choice: str):
        return self.page.get_by_role('checkbox', name=LABELS[choice])

    async def press(self, button: str, expected: str, role: str = 'status'):
        # Drop the previous feedback, so the same words from an earlier save cannot satisfy this wait.
        await self.page.locator('main > .notice').first.evaluate("status => { status.textContent = ''; }")
        await self.page.get_by_role('button', name=button, exact=True).click()
        await self.expect_status(expected, role)

    async def expect_status(self, expected: str, role: str = 'status'):
        await self.page.locator('main > .notice').filter(has_text=expected).wait_for()
        seen = await self.probe()
        assert seen['status']['role'] == role, seen['status']
        assert seen['statusFocused'], f'feedback is not focused: {seen["focusedName"]}'

    async def expect(self, review: bool, training: bool):
        seen = await self.probe()
        assert seen['choices'] == {REVIEW: review, TRAINING: training}, seen['choices']
        assert seen['unlabelled'] == 0
        assert not seen['documentOverflow'] and not seen['panelOverflow'], seen

    async def screenshot(self, name: str):
        panel = self.page.locator('section.panel').filter(has=self.page.get_by_role('heading', name='Optional data use', exact=True))
        await panel.screenshot(path=str(evidence_dir / f'consent-{name}.png'))


async def with_earlier_notice(route):
    if route.request.method != 'PUT':
        await route.continue_()
        return
    body = json.loads(route.request.post_data)
    body['noticeVersion'] = EARLIER
    await route.continue_(post_data=json.dumps(body))


async def saved_under_earlier_notice(route):
    response = await route.fetch()
    data = await response.json()
    data['value'].update({REVIEW: True, 'typesafeReviewNotice': EARLIER})
    await route.fulfill(response=response, json=data)


async def as_server_manager(route):
    response = await route.fetch()
    await route.fulfill(response=response, json={**await response.json(), 'owner': False, 'administrator': False, 'manageGuild': True})


async def run(browser, origin: str, findings: list, errors: list):
    async def block_other_origins(route):
        url = urlparse(route.request.url)
        if f'{url.scheme}://{url.netloc}' == origin:
            await route.fallback()
        else:
            errors.append(f'unexpected request to {url.netloc}')
            await route.abort()

    async def new_panel(width: int, height: int) -> Panel:
        context = await browser.new_context(viewport={'width': width, 'height': height}, device_scale_factor=1)
        page = await context.new_page()
        page.on('pageerror', lambda e: errors.append(str(e)))
        await page.route('**/*', block_other_origins)
        return Panel(page, origin)

    async def shared_flow(label: str, ui: Panel):
        """Save, reload and withdraw at one viewport. Starts and ends with both choices off."""
        await ui.open()
        await ui.expect(False, False)
        await ui.screenshot(f'{label}-off')
        # Keyboard only: Space toggles, Tab reaches the button, Enter saves.
        await ui.box(REVIEW).focus()
        await ui.page.keyboard.press('Space')
        for _ in range(10):
            await ui.page.keyboard.press('Tab')
            if (await ui.probe())['focusedName'] == 'Save data-use choices':
                break
        else:
            raise AssertionError('Save data-use choices is not reachable by Tab')
        assert (await ui.probe())['focusOutline'] != 'none', 'keyboard focus is not visible'
        await ui.page.keyboard.press('Enter')
        await ui.expect_status('Data-use choices saved in TypeCheck.')
        await ui.expect(True, False)
        await ui.box(TRAINING).check()
        await ui.press('Save data-use choices', 'Data-use choices saved in TypeCheck.')
        await ui.open()
        await ui.expect(True, True)
        await ui.screenshot(f'{label}-on')
        await ui.box(REVIEW).uncheck()
        await ui.press('Save data-use choices', 'Data-use choices saved in TypeCheck.')
        await ui.refresh()
        await ui.expect(False, True)
        await ui.press('Withdraw all data-use permission', 'All data-use permission withdrawn in TypeCheck.')
        await ui.refresh()
        await ui.expect(False, False)
        findings.append({'viewport': label, 'flow': 'both start off; keyboard save; independent save, reload, single and full withdrawal; visible keyboard focus; focused feedback; labels; no overflow'})

    desktop = await new_panel(1440, 1000)
    await shared_flow('desktop', desktop)
    page = desktop.page

    text = await page.locator('section.panel').filter(has=page.get_by_role('heading', name='Optional data use', exact=True)).inner_text()
    for required in ['not used for training', 'cannot change or check', 'entire organization', 'does not override', 'authority to share', 'own rights or consent', 'To withdraw']:
        assert required in text, f'missing from the panel: {required}'
    version = re.search(r'Notice (\d{4}-\d{2}-\d{2}\.\d+)', text).group(1)
    findings.append({'notice': version, 'text': 'purposes, provider limits, authority and withdrawal are visible'})

    # Unsaved edits elsewhere on the page survive a data-use save.
    webhooks = page.get_by_role('checkbox', name=re.compile(r'^Inspect webhook messages'))
    await webhooks.check()
    await desktop.box(REVIEW).check()
    await desktop.press('Save data-use choices', 'Data-use choices saved in TypeCheck.')
    assert await webhooks.is_checked()

    # Another administrator saves first.
    other = await new_panel(1440, 1000)
    await other.open()
    await other.box(TRAINING).check()
    await other.press('Save data-use choices', 'Data-use choices saved in TypeCheck.')
    await other.page.context.close()
    await desktop.box(REVIEW).uncheck()
    await desktop.press('Save data-use choices', 'Nothing was saved: this server’s settings changed', 'alert')
    await desktop.screenshot('desktop-conflict')
    await desktop.refresh()
    await desktop.expect(True, True)
    findings.append({'viewport': 'desktop', 'conflict': 'a stale revision says nothing was saved; Refresh shows the other administrator’s save'})

    # A page still declaring the earlier notice can withdraw, but cannot turn anything on.
    await page.route(SETTINGS, with_earlier_notice)
    await desktop.box(REVIEW).uncheck()
    await desktop.press('Save data-use choices', 'Data-use choices saved in TypeCheck.')
    await desktop.box(REVIEW).check()
    await desktop.press('Save data-use choices', 'Nothing was saved: the data-use notice was updated', 'alert')
    await page.unroute(SETTINGS, with_earlier_notice)
    await desktop.refresh()
    await desktop.expect(False, True)
    findings.append({'viewport': 'desktop', 'notice': 'an earlier notice can withdraw and cannot grant'})

    await page.route(SETTINGS, saved_under_earlier_notice)
    await desktop.refresh()
    await desktop.expect(False, True)
    await page.get_by_text(f'Turned on under an earlier notice ({EARLIER})').wait_for()
    await desktop.screenshot('desktop-earlier-notice')
    await page.unroute(SETTINGS, saved_under_earlier_notice)
    findings.append({'viewport': 'desktop', 'earlierNotice': 'a permission from an earlier notice shows as off and says why'})

    await page.route('**/api/g/*/me', as_server_manager)
    await desktop.refresh()
    seen = await desktop.probe()
    assert seen['disabled'] == [True, True], seen
    assert await page.get_by_role('button', name='Save data-use choices', exact=True).count() == 0
    await page.get_by_text('Manage Server is not enough').wait_for()
    await desktop.screenshot('desktop-manage-server')
    await page.unroute('**/api/g/*/me', as_server_manager)
    await desktop.refresh()
    await desktop.press('Withdraw all data-use permission', 'All data-use permission withdrawn in TypeCheck.')
    findings.append({'viewport': 'desktop', 'authority': 'Manage Server view is read-only (display only; the server refusal is covered by tests/consent.test.ts)'})
    await page.context.close()

    mobile = await new_panel(390, 844)
    await shared_flow('mobile', mobile)
    for path, required in [('/privacy#optional-data-use', f'Data-use notice version: {version}'), ('/terms', 'grants neither of them')]:
        await mobile.page.goto(origin + path)
        body = await mobile.page.locator('body').inner_text()
        for expected in ['CompleteTech LLC', 'TypeSafe', required]:
            assert expected in body, f'missing from {path}: {expected}'
        assert not (await mobile.probe())['documentOverflow'], path
        await mobile.page.screenshot(path=str(evidence_dir / f'consent-mobile-{path.split("#")[0].strip("/")}.png'))
    findings.append({'viewport': 'mobile', 'legal': 'privacy and terms name host and provider, show the same notice version and do not overflow'})
    await mobile.page.context.close()


async def main():
    findings, errors, failure = [], [], None
    port = free_port()
    harness = await asyncio.to_thread(start_harness, port)
    try:
        async with async_playwright() as p:
            launch = {'headless': True, 'args': ['--no-sandbox']}
            if os.environ.get('CHROMIUM_EXECUTABLE'):
                launch['executable_path'] = os.environ['CHROMIUM_EXECUTABLE']
            elif not Path(p.chromium.executable_path).exists():
                for candidate in ('/usr/bin/chromium', '/usr/bin/google-chrome'):
                    if Path(candidate).exists():
                        launch['executable_path'] = candidate
                        break
            browser = await p.chromium.launch(**launch)
            try:
                await run(browser, f'http://127.0.0.1:{port}', findings, errors)
            except Exception as e:
                failure = f'{type(e).__name__}: {e}'
            finally:
                await browser.close()
    finally:
        harness.send_signal(signal.SIGTERM)
        try:
            harness.wait(timeout=10)
        except subprocess.TimeoutExpired:
            harness.kill()
    result = {
        'scope': 'Compiled Activity and actual HTTP handlers; synthetic Discord/provider adapters; isolated memory store. No live acceptance claimed.',
        'viewports': ['1440x1000', '390x844'],
        'checks': findings,
        'pageErrors': errors,
        'failure': failure,
        'passed': failure is None and not errors,
    }
    (evidence_dir / 'consent-browser.json').write_text(json.dumps(result, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
    print(json.dumps(result, indent=2))
    if not result['passed']:
        raise SystemExit(1)


asyncio.run(main())
