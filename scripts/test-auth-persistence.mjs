/** Runs only against the disposable database selected by the integration runners. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHttp } from '../dist/server/http.js';
import { Services } from '../dist/server/services.js';
import { ObjectStore } from '../dist/server/images.js';
import { Vault, digest } from '../dist/server/security.js';
import { AppError } from '../dist/shared/domain.js';
// First sign-in on a guild with no row, against the real foreign keys and locks.
// Browser and Activity sessions reference guilds(id); unauthorized attempts must not create that row.
export async function authPersistence(store, pool, dialect, guild) {
  const bind = dialect === 'mysql' ? '?' : '$1', outsider = guild + '1', user = '123456789012345678', origin = 'http://localhost:3000';
  const exists = async id => (await pool.query(`SELECT id FROM guilds WHERE id=${bind}`, [id])).rows.length === 1;
  // The constraint this protects against: a session for a guild with no row is rejected by the database.
  await assert.rejects(store.createSession(digest('orphan-' + guild), { userId: user, guildId: guild, expiresAt: Date.now() + 60000 }), e => e.code === '23503' || e.errno === 1452);
  const root = await mkdtemp(join(tmpdir(), 'typecheck-auth-'));
  const discord = {
    online: false, botId: '123456789012345679',
    exchange: async code => { assert.equal(code, 'browser-code'); return { accessToken: 'synthetic-access', userId: user }; },
    oauthIdentity: async () => user,
    memberInfo: async (g, u) => { if (g !== guild || u !== user) throw new AppError('not_a_guild_member', 403); return { guildId: g, userId: u, owner: false, administrator: true, roles: [] }; }
  };
  // An empty root has no starter images, so background seeding fails fast after sign-in and writes nothing.
  const services = new Services(store, new ObjectStore(root), new Vault(randomBytes(32).toString('base64')), null, discord);
  const config = { port: 0, production: false, publicOrigin: origin, clientId: '123456789012345670', clientSecret: 'synthetic-secret', botToken: 'synthetic-token', databaseUrl: 'not-used', masterKey: 'not-used', objectDir: 'not-used', model: 'jev-1.14.0', apiOnly: true };
  const server = createHttp(services, config, root);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body, headers = {}) => fetch(base + path, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const pair = (response, name) => response.headers.getSetCookie().find(c => c.startsWith(name + '=')).split(';')[0];
  try {
    assert.equal(await exists(guild), false);
    const start = await post('/api/auth/browser/start', { guildId: guild });
    assert.equal(start.status, 200);
    const state = new URL((await start.json()).authorizeUrl).searchParams.get('state');
    const callback = await fetch(base + `/api/auth/browser/callback?code=browser-code&state=${state}`, { headers: { Cookie: pair(start, 'tc_oauth') }, redirect: 'manual' });
    assert.equal(callback.status, 303);
    const bootstrap = await post('/api/auth/browser/session', {}, { Cookie: pair(callback, 'tc_boot') });
    assert.equal(bootstrap.status, 200);
    const session = await bootstrap.json();
    assert.equal(await exists(guild), true);
    assert.equal((await fetch(base + `/api/g/${guild}/me`, { headers: { Authorization: `Bearer ${session.sessionToken}` } })).status, 200);
    assert.ok((await store.all('audit', guild)).some(e => e.event === 'session.browser_created'));
    // Renewal and exchange for a guild the user cannot access leave no guild row behind.
    const nonce = async () => (await (await post('/api/auth/start', {})).json()).nonce;
    assert.equal((await post('/api/auth/renew', { accessToken: 'synthetic-access', guildId: outsider, nonce: await nonce() })).status, 403);
    assert.equal((await post('/api/auth/exchange', { code: 'browser-code', guildId: outsider, nonce: await nonce() })).status, 403);
    assert.equal(await exists(outsider), false);
    // Let the background starter copy finish (it stops at the missing manifest) before cleanup.
    await new Promise(r => setTimeout(r, 500));
    console.log(`${dialect === 'mysql' ? 'MySQL' : 'PostgreSQL'} auth: first browser sign-in on an empty guild, session FK order and unauthorized guild-row rejection passed.`);
  } finally {
    server.closeAllConnections(); await new Promise(r => server.close(() => r()));
    await pool.query(`DELETE FROM guilds WHERE id=${bind}`, [guild]);
    await rm(root, { recursive: true, force: true });
  }
}
