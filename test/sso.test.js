import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';
import { test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { assetsScope, characterScopes, corporationScopes, queueScope, scope, searchScope, skillsScope, standingsScope, walletScope } from '../src/config.js';
import { manualCode, Sso } from '../src/sso.js';
import { State } from '../src/state.js';

test('accepts a pasted loopback callback without echoing the authorization code', async () => {
  const callback = new URL('http://127.0.0.1:8765/callback');
  const authorize = new URL('https://login.eveonline.com/v2/oauth/authorize');
  const input = new PassThrough();
  let transcript = '';
  const output = new Writable({ write(chunk, _encoding, done) { transcript += chunk; done(); } });
  const pasted = manualCode(callback, authorize, 'expected-state', input, output);
  input.end(`${callback.href}?state=expected-state&code=sample%2Fcode\n`);

  assert.equal(await pasted, 'sample/code');
  assert.match(transcript, /login\.eveonline\.com/);
  assert.doesNotMatch(transcript, /sample/);

  const cases = [
    ['https://other.invalid/callback?state=expected-state&code=sample', /Unexpected EVE callback/],
    [`${callback.href}?state=wrong&code=sample`, /Invalid EVE login state/],
    [`${callback.href}?state=expected-state&state=wrong&code=sample`, /Invalid EVE login state/],
    [`${callback.href}?state=expected-state&error=access_denied`, /authorization was declined/],
  ];
  for (const [url, error] of cases) {
    await assert.rejects(() => manualCode(callback, authorize, 'expected-state', Readable.from([`${url}\n`]), output), error);
  }
  await assert.rejects(() => manualCode(callback, authorize, 'expected-state', Readable.from([]), output), /before the callback URL/);
});

test('default EVE login requests all supported read scopes together', async (t) => {
  const sso = new Sso({ clientId: 'test-client', port: 8765 }, { exclusive: (work) => work() });
  const input = new PassThrough();
  let authorization;
  const output = new Writable({ write(chunk, _encoding, done) {
    const link = String(chunk).match(/https:\/\/login\.eveonline\.com\/[^\s]+/)?.[0];
    if (link) {
      authorization = new URL(link);
      const callback = new URL(authorization.searchParams.get('redirect_uri'));
      callback.search = new URLSearchParams({ state: authorization.searchParams.get('state'), code: 'test-code' });
      queueMicrotask(() => input.end(`${callback.href}\n`));
    }
    done();
  } });
  const saved = { id: '123', scopes: characterScopes };
  const exchange = t.mock.method(sso, 'exchange', async () => saved);
  assert.deepEqual(await sso.login({ manual: true, input, output }), saved);
  assert.deepEqual(authorization.searchParams.get('scope').split(' '), [scope, skillsScope, assetsScope, walletScope, standingsScope, queueScope, searchScope]);
  assert.equal(exchange.mock.calls[0].arguments[0].code, 'test-code');
  assert.deepEqual(exchange.mock.calls[0].arguments[2], characterScopes);

  const corpInput = new PassThrough();
  const corpOutput = new Writable({ write(chunk, _encoding, done) {
    const link = String(chunk).match(/https:\/\/login\.eveonline\.com\/[^\s]+/)?.[0];
    if (link) {
      authorization = new URL(link);
      const callback = new URL(authorization.searchParams.get('redirect_uri'));
      callback.search = new URLSearchParams({ state: authorization.searchParams.get('state'), code: 'corp-code' });
      queueMicrotask(() => corpInput.end(`${callback.href}\n`));
    }
    done();
  } });
  sso.config.corporationDivision = 2;
  await sso.login({ manual: true, input: corpInput, output: corpOutput });
  assert.ok(authorization.searchParams.get('scope').split(' ').includes('esi-characters.read_corporation_roles.v1'));
  assert.ok(authorization.searchParams.get('scope').split(' ').includes('esi-assets.read_corporation_assets.v1'));
  assert.deepEqual(exchange.mock.calls[1].arguments[2], [...characterScopes, ...corporationScopes]);
});

test('skills-only login requests private skills and queue scopes and keeps the existing trading character active', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'eve-mcp-alt-login-'));
  const store = new State(directory);
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const clientId = 'test-client';
  const trading = { id: '123', name: 'Trader', clientId, scopes: [...characterScopes, ...corporationScopes] };
  store.set('character', trading);
  const sso = new Sso({ clientId, port: 8765, corporationDivision: 5 }, store, async () =>
    Response.json({ access_token: 'alt-access', refresh_token: 'alt-refresh' }));
  const grants = [skillsScope, queueScope];
  const verify = t.mock.method(sso, 'verify', async (token, expectedScopes) => {
    assert.equal(token, 'alt-access');
    assert.deepEqual(expectedScopes, grants);
    return { id: '456', name: 'Skill Pilot', scopes: grants, exp: Date.now() + 60_000 };
  });
  const input = new PassThrough();
  const output = new Writable({ write(chunk, _encoding, done) {
    const link = String(chunk).match(/https:\/\/login\.eveonline\.com\/[^\s]+/)?.[0];
    if (link) {
      const authorize = new URL(link);
      assert.deepEqual(authorize.searchParams.get('scope').split(' '), grants);
      const callback = new URL(authorize.searchParams.get('redirect_uri'));
      callback.search = new URLSearchParams({ state: authorize.searchParams.get('state'), code: 'alt-code' });
      queueMicrotask(() => input.end(`${callback.href}\n`));
    }
    done();
  } });
  const saved = await sso.login({ manual: true, skillsOnly: true, input, output });
  assert.equal(verify.mock.calls.length, 1);
  assert.equal(saved.id, '456');
  assert.deepEqual(sso.session(scope), trading);
  assert.equal(sso.session(skillsScope, '456').name, 'Skill Pilot');
  assert.throws(() => sso.session(scope, '456'), { code: 'MISSING_PERMISSION' });
});

test('verifies a refreshed EVE token and saves a rotated refresh token before use', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'eve-mcp-sso-'));
  const store = new State(directory);
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const clientId = 'test-client';
  store.set('character', { id: '123', clientId, refreshToken: 'old-refresh-token', exp: 0 });
  const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true });
  const jwk = { ...await exportJWK(publicKey), kid: 'mock-eve-key', alg: 'RS256' };
  const issue = (audience, granted = [scope]) => new SignJWT({ scp: granted, name: 'Market Pilot' })
    .setProtectedHeader({ alg: 'RS256', kid: jwk.kid })
    .setSubject('CHARACTER:EVE:123')
    .setIssuer('https://login.eveonline.com')
    .setAudience(audience)
    .setExpirationTime('20m')
    .sign(privateKey);
  const token = await issue([clientId, 'EVE Online']);
  let tokenRequests = 0;
  const sso = new Sso({ clientId, userAgent: 'eve-market-mcp/test (test@example.org)' }, store, async (value, request) => {
    const url = new URL(value);
    assert.equal(url.origin, 'https://login.eveonline.com');
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      return Response.json({ jwks_uri: `${url.origin}/oauth/jwks` });
    }
    if (url.pathname === '/oauth/jwks') return Response.json({ keys: [jwk] });
    assert.equal(url.pathname, '/v2/oauth/token');
    assert.equal(request.body.get('client_id'), clientId);
    assert.equal(request.body.get('grant_type'), 'refresh_token');
    tokenRequests += 1;
    assert.equal(request.body.get('refresh_token'), tokenRequests === 1 ? 'old-refresh-token' : 'rotated-refresh-token');
    return tokenRequests === 1
      ? Response.json({ access_token: token, refresh_token: 'rotated-refresh-token' })
      : Response.json({ access_token: await issue(['another-app', 'EVE Online']) });
  });
  assert.throws(() => sso.session(skillsScope), /run the EVE login command again/);
  assert.throws(() => sso.session(assetsScope), /run the EVE login command again/);
  assert.equal(await sso.access('123'), token);
  assert.equal(await sso.access('123'), token);
  assert.equal(store.get('character').refreshToken, 'rotated-refresh-token');
  assert.equal(tokenRequests, 1);
  store.set('character', { ...store.get('character'), exp: 0 });
  await assert.rejects(() => sso.access('123'), /Could not verify/);
  await assert.rejects(() => sso.access('123'), /paused/);
  assert.equal(tokenRequests, 2);
  const extended = await issue([clientId, 'EVE Online'], characterScopes);
  assert.deepEqual((await sso.verify(extended, characterScopes)).scopes, characterScopes);
  await assert.rejects(() => sso.verify(extended, [scope]), /Unexpected ESI permissions/);
  await assert.rejects(() => sso.verify(token, characterScopes), /Unexpected ESI permissions/);
});
