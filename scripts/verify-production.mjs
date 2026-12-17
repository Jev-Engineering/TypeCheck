// Post-deployment checks against the public production origin. Read-only: it issues
// no authenticated, moderation, Discord REST or Jev requests.
// Env: PRODUCTION_URL, EXPECTED_COMMIT, EXPECTED_STORAGE, DISCORD_CLIENT_ID, TIMEOUT_SECONDS.
// Exit 0 = healthy, 1 = failed, 3 = healthy release but the published process is standby.
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const defaultGet = async (url) => {
    const r = await fetch(url, { headers: { 'User-Agent': 'typecheck-deploy-verifier' }, redirect: 'manual', signal: AbortSignal.timeout(20000) });
    return { status: r.status, headers: r.headers, body: await r.text() };
};
const json = (s) => { try { return JSON.parse(s); } catch { return null; } };

// Waits for the expected release, then up to 90 s more for it to win controller election.
export async function waitForRelease({ origin, expected, deadline, get = defaultGet, pollMs = 10000, electionWindowMs = 90000 }) {
    let last = 'no response', servingSince = 0;
    while (Date.now() < deadline) {
        try {
            const h = await get(`${origin}/api/health`), body = json(h.body);
            last = `${h.status} ${h.body.slice(0, 120)}`;
            if (h.status === 200 && body && (!expected || body.release === expected)) {
                servingSince ||= Date.now();
                if (body.status === 'leader' || Date.now() - servingSince > electionWindowMs) return body;
            }
        } catch (e) { last = e?.name ?? 'Error'; }
        await new Promise(r => setTimeout(r, pollMs));
    }
    throw new Error(`release not serving before timeout: ${last}`);
}

// A newly elected leader reports 503 until its Gateway connects; poll briefly instead of failing on the first read.
export async function waitForReady({ origin, deadline, get = defaultGet, pollMs = 5000, windowMs = 90000 }) {
    const until = Math.min(deadline, Date.now() + windowMs);
    let last = { status: 0, headers: new Headers(), body: 'no response' };
    for (;;) {
        try {
            const ready = await get(`${origin}/api/ready`);
            last = ready;
            if (ready.status === 200 && json(ready.body)?.status === 'ready') return ready;
        } catch (e) {
            last = { status: 0, headers: new Headers(), body: e?.name ?? 'Error' };
        }
        if (Date.now() >= until) return last;
        await new Promise(r => setTimeout(r, pollMs));
    }
}

export async function verifyProduction({
    productionUrl = process.env.PRODUCTION_URL ?? '',
    expected = process.env.EXPECTED_COMMIT || null,
    storage = process.env.EXPECTED_STORAGE || null,
    discordClientId = process.env.DISCORD_CLIENT_ID || null,
    timeoutSeconds = Number(process.env.TIMEOUT_SECONDS ?? 600),
    get = defaultGet,
    releasePollMs = 10000,
    electionWindowMs = 90000,
    readyPollMs = 5000,
    readyWindowMs = 90000,
} = {}) {
    const origin = new URL(productionUrl).origin;
    const deadline = Date.now() + timeoutSeconds * 1000;
    const checks = [];
    const check = (name, ok, detail = '') => { checks.push({ name, ok: Boolean(ok), detail: String(detail).slice(0, 200) }); return ok; };

    let health, r = null;
    try { health = await waitForRelease({ origin, expected, deadline, get, pollMs: releasePollMs, electionWindowMs }); }
    catch (e) { check('release serving', false, e.message); }
    if (health) try {
        check('https origin', origin.startsWith('https://'), origin);
        check('release matches CI commit', !expected || health.release === expected, `${health.release} (expected ${expected ?? 'any'})`);
        check('controller state recognized', ['leader', 'standby'].includes(health.status), health.status);
        check('object storage persisted', !storage || health.storage === storage, `${health.storage} (expected ${storage ?? 'new marker'})`);
        check('object storage writable', !expected || /^[0-9a-f]{32}$/.test(health.storage ?? ''), health.storage);
        const ready = await waitForReady({ origin, deadline, get, pollMs: readyPollMs, windowMs: readyWindowMs });
        r = json(ready.body);
        check('readiness (database + controller)', ready.status === 200 && r?.status === 'ready', `${ready.status} ${ready.body.slice(0, 100)}`);
        if (r?.controller !== undefined) check('ready controller state recognized', ['leader', 'standby'].includes(r.controller), r.controller);
        if (health.status === 'leader') check('leader remains ready', r?.controller === 'leader', r?.controller);
        check('api responses not cached', /no-store/.test(ready.headers.get('cache-control') ?? '') && ready.headers.get('cf-cache-status') !== 'HIT', ready.headers.get('cache-control'));
        const auth = await get(`${origin}/api/session`);
        check('unauthenticated api denied and uncached', auth.status === 401 && /no-store/.test(auth.headers.get('cache-control') ?? ''), `${auth.status} ${auth.headers.get('cache-control')}`);
        const page = await get(`${origin}/`);
        const scope = /src="(\/r\/[0-9a-z]+)\/activity\/src\/main\.js"/.exec(page.body)?.[1];
        check('activity page', page.status === 200 && /text\/html/.test(page.headers.get('content-type') ?? '') && /no-store/.test(page.headers.get('cache-control') ?? ''), `${page.status} ${page.headers.get('cache-control')}`);
        check('assets scoped to release', !expected || scope === `/r/${expected.slice(0, 12)}`, scope);
        for (const [path, type] of [['/activity/src/main.js', 'javascript'], ['/style.css', 'css'], ['/shared/domain.js', 'javascript'], ['/vendor/discord-sdk.js', 'javascript']]) {
            const a = await get(`${origin}${scope ?? ''}${path}`);
            check(`asset ${path}`, a.status === 200 && (a.headers.get('content-type') ?? '').includes(type) && a.body.length > 0, `${a.status} ${a.headers.get('content-type')}`);
        }
        if (discordClientId) {
            const proxied = await get(`https://${discordClientId}.discordsays.com/api/health`).catch(e => ({ status: 0, body: e?.name ?? 'Error' }));
            check('discord activity proxy reaches release', proxied.status === 200 && (!expected || json(proxied.body)?.release === expected), `${proxied.status} ${proxied.body.slice(0, 100)}`);
        }
    } catch (e) { check('request completed', false, e?.name ?? 'Error'); }
    const failed = checks.filter(c => !c.ok);
    const controller = r?.controller ?? health?.status;
    const standby = controller === 'standby';
    const controllerLabel = standby ? 'STANDBY' : controller === 'leader' ? 'leader' : 'unknown';
    const summary = ['| Check | Result | Detail |', '|---|---|---|', ...checks.map(c => `| ${c.name} | ${c.ok ? 'pass' : 'FAIL'} | ${c.detail.replace(/\|/g, '/')} |`), `| published controller | ${controllerLabel} | ${controller ?? 'unknown'} |`].join('\n');
    return { origin, checks, failed, controller, standby, summary, exitCode: failed.length ? 1 : standby ? 3 : 0 };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const result = await verifyProduction();
    console.log(result.summary);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n### Production verification (${result.origin})\n\n${result.summary}\n`);
    process.exit(result.exitCode);
}
