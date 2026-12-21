import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { compatibilityDate, corporationWalletScope, time, walletScope } from '../src/config.js';
import { Esi } from '../src/esi.js';
import { Market } from '../src/market.js';
import { StaticData } from '../src/static-data.js';
import { State } from '../src/state.js';

const start = Date.parse('2026-12-21T12:00:00Z');
const contact = 'eve-market-mcp/test (test@example.org)';

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const directory = mkdtempSync(join(tmpdir(), 'eve-mcp-esi-'));
  const state = new State(directory);
  const peer = new State(directory);
  t.after(() => {
    state.close();
    peer.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { state, peer, directory };
}

test('shares fresh results across clients and sends only a conditional fetch after Expires', async (t) => {
  const { state, peer } = fixture(t);
  const options = { fallback: 5 * time.minute };
  let requests = 0;
  const fetcher = async (url, request) => {
    requests += 1;
    assert.equal(url.origin, 'https://esi.evetech.net');
    assert.equal(request.headers['User-Agent'], contact);
    assert.equal(request.headers['X-Compatibility-Date'], compatibilityDate);
    assert.equal(request.headers.Authorization, undefined);
    if (requests === 1) {
      assert.equal(request.headers['If-None-Match'], undefined);
      return new Response('[{"order_id":9007199254740993}]', { headers: {
        Expires: new Date(start + 5 * time.minute).toUTCString(),
        'Last-Modified': new Date(start).toUTCString(), ETag: '"first"',
      } });
    }
    assert.equal(request.headers['If-None-Match'], '"first"');
    return new Response(null, { status: 304, headers: { Expires: new Date(start + 10 * time.minute).toUTCString() } });
  };
  const a = new Esi({ userAgent: contact }, state, null, fetcher);
  const b = new Esi({ userAgent: contact }, peer, null, fetcher);
  const read = (client) => client.array('/markets/10000002/orders/', { type_id: 34 }, options);
  const [first, second] = await Promise.all([read(a), read(b)]);
  assert.deepEqual(first, second);
  assert.equal(first.data[0].order_id, '9007199254740993');
  t.mock.timers.tick(5 * time.minute - 1);
  await read(b);
  assert.equal(requests, 1);
  t.mock.timers.tick(1);
  const next = await read(b);
  assert.deepEqual(next.data, first.data);
  assert.equal(next.freshness.last_modified, first.freshness.last_modified);
  assert.equal(next.freshness.next_check_at, new Date(start + 10 * time.minute).toISOString());
  assert.equal(requests, 2);
});

test('shares static records and revalidates the latest release with its ETag', async (t) => {
  const { state, peer } = fixture(t);
  const config = { userAgent: contact };
  let requests = 0;
  const fetcher = async (url, { headers }) => {
    assert.equal(url.href, 'https://sde.evetech.net/tranquility/latest/types/34.json');
    assert.equal(headers.Authorization, undefined);
    requests += 1;
    if (requests === 1) return Response.json({ typeID: 34 }, {
      headers: { ETag: '"record"', 'Cache-Control': 'max-age=31536000' },
    });
    assert.equal(headers['If-None-Match'], '"record"');
    return new Response(null, { status: 304, headers: { 'Cache-Control': 'max-age=31536000' } });
  };
  const a = new StaticData(config, state, fetcher);
  const b = new StaticData(config, peer, fetcher);
  const first = await a.read('types', 34);
  assert.deepEqual(await b.read('types', 34), first);
  assert.equal(first.expires, start + time.hour);
  t.mock.timers.tick(time.hour);
  const second = await b.read('types', 34);
  assert.equal(requests, 2);
  assert.equal(second.fetched, start);
  assert.equal(second.checked, start + time.hour);
  assert.deepEqual(second.body, first.body);
});

test('persists 429 and low error budget cooldowns across clients and serves fresh cached results', async (t) => {
  const { state, peer } = fixture(t);
  const codes = [200, 429, 200, 420, 200];
  const fetcher = async () => {
    const status = codes.shift();
    t.mock.timers.tick(time.second);
    const headers = status === 429 ? { 'Retry-After': '77' } : {};
    if (status === 420) Object.assign(headers, { 'X-ESI-Error-Limit-Remain': '0', 'X-ESI-Error-Limit-Reset': '40' });
    return new Response('[]', { status, headers });
  };
  const a = new Esi({ userAgent: contact }, state, null, fetcher);
  const b = new Esi({ userAgent: contact }, peer, null, fetcher);
  const read = (client, type_id) => client.array('/markets/10000002/orders/', { type_id }, { fallback: 5 * time.minute });
  await read(a, 34);
  await assert.rejects(() => read(a, 35), /rate limited/);
  t.mock.timers.tick(76 * time.second);
  await read(b, 34);
  await assert.rejects(() => read(b, 35), /rate limited/);
  assert.equal(codes.length, 3);
  t.mock.timers.tick(time.second);
  await read(b, 35);
  await assert.rejects(() => read(a, 36), /error budget/);
  t.mock.timers.tick(40 * time.second);
  await assert.rejects(() => read(b, 36), /error budget/);
  assert.equal(codes.length, 1);
  t.mock.timers.tick(time.second);
  await read(b, 36);
  assert.equal(codes.length, 0);
});

test('stops proactively on a low bucket without trying the next ESI route', async (t) => {
  const { state } = fixture(t);
  let requests = 0;
  const esi = new Esi({ userAgent: contact }, state, null, async () => {
    requests += 1;
    return new Response('[]', { headers: { 'X-Ratelimit-Limit': '12000/15m', 'X-Ratelimit-Remaining': '15' } });
  });
  await esi.array('/markets/10000002/orders/', { type_id: 34 }, { fallback: time.minute });
  await assert.rejects(() => esi.array('/markets/10000002/history/', { type_id: 34 }, { fallback: time.day }), /request budget/);
  assert.equal(requests, 1);
});

test('preserves a CCP ban response across a fresh server start', async (t) => {
  const { directory, state } = fixture(t);
  let requests = 0;
  const fetcher = async () => {
    requests += 1;
    return Response.json({ error: 'Contact support.eveonline.com' }, { status: 403 });
  };
  const config = { userAgent: contact };
  const read = (client) => client.array('/markets/10000002/orders/', { type_id: 34 }, { fallback: time.minute });
  await assert.rejects(() => read(new Esi(config, state, null, fetcher)), /contact EVE Support/);
  t.mock.timers.tick(time.day);
  const restarted = new State(directory);
  try {
    await assert.rejects(() => read(new Esi(config, restarted, null, fetcher)), /contact EVE Support/);
  } finally {
    restarted.close();
  }
  assert.equal(requests, 1);
});

test('explains a corporation wallet refusal without blocking the personal wallet', async (t) => {
  const { state } = fixture(t);
  const requests = [];
  const sso = { session: () => ({ id: '123' }), access: () => 'verified-token' };
  const esi = new Esi({ userAgent: contact, clientId: 'test-client' }, state, sso, async (url) => {
    requests.push(url.pathname);
    t.mock.timers.tick(time.second);
    return url.pathname.startsWith('/corporations/')
      ? Response.json({ error: 'Forbidden' }, { status: 403 })
      : Response.json(42);
  });
  const corporate = () => esi.read('/corporations/456/wallets/', {}, {
    characterId: '123', fallback: time.minute, requiredScope: corporationWalletScope,
  });
  const retryAt = new Date(start + time.second + 15 * time.minute).toISOString();
  const checkRefusal = (error) => {
    assert.match(error.message, /HTTP 403.*Accountant or Junior Accountant/);
    assert.ok(error.message.includes(retryAt));
    return true;
  };
  await assert.rejects(corporate, checkRefusal);
  await assert.rejects(corporate, checkRefusal);
  const personal = await esi.read('/characters/123/wallet/', {}, {
    characterId: '123', fallback: time.minute, requiredScope: walletScope,
  });
  assert.equal(personal.body, 42);
  assert.deepEqual(requests, ['/corporations/456/wallets/', '/characters/123/wallet/']);
});

test('preserves useful corporation refusal details without returning bearer credentials', async (t) => {
  const { state } = fixture(t);
  const token = 'mock-esi-access-token';
  const esi = new Esi({ userAgent: contact, clientId: 'test-client' }, state, {
    session: () => ({ id: '123' }), access: () => token,
  }, async () => Response.json({ error: `Character is not in this corporation.\nBearer ${token}` }, { status: 403 }));
  await assert.rejects(() => esi.read('/corporations/456/wallets/', {}, {
    characterId: '123', fallback: time.minute, requiredScope: corporationWalletScope,
  }), (error) => {
    assert.match(error.message, /403 for \/corporations\/456\/wallets\//);
    assert.match(error.message, /CCP reported “Character is not in this corporation/);
    assert.doesNotMatch(error.message, /mock-esi-access-token|\n/);
    return true;
  });
});

test('discards mixed-generation pages and reuses their individual caches', async (t) => {
  const { state } = fixture(t);
  const pages = [];
  const esi = new Esi({ userAgent: contact }, state, null, async (url) => {
    const page = Number(url.searchParams.get('page'));
    pages.push(page);
    t.mock.timers.tick(time.second);
    return new Response(JSON.stringify([{ order_id: page }]), { headers: {
      'X-Pages': '3', 'Last-Modified': new Date(start + page * time.second).toUTCString(),
    } });
  });
  const read = () => esi.array('/markets/10000002/orders/', { type_id: 34 }, { fallback: time.minute, paginated: true });
  await assert.rejects(read, /different snapshots/);
  await assert.rejects(read, /different snapshots/);
  assert.deepEqual(pages, [1, 2]);
});

test('clearing private data preserves the existing ESI cache expiry without storing the orders', async (t) => {
  const { state } = fixture(t);
  const sso = { session: () => ({ id: '123' }), access: () => 'verified-token' };
  let requests = 0;
  const esi = new Esi({ userAgent: contact, clientId: 'test-client' }, state, sso, async (url, request) => {
    requests += 1;
    assert.equal(request.headers.Authorization, 'Bearer verified-token');
    return new Response('[{"order_id":1234}]');
  });
  const read = () => esi.array('/characters/123/orders/', {}, { fallback: time.minute, characterId: '123' });
  await read();
  state.clearCharacter();
  assert.equal(state.get(`private:test-client:123:${compatibilityDate}:/characters/123/orders/`).body, undefined);
  await assert.rejects(read, /local order data was cleared/);
  assert.equal(requests, 1);
  t.mock.timers.tick(time.minute);
  assert.equal((await read()).data[0].order_id, '1234');
  assert.equal(requests, 2);
});

test('a cold regional scan yields to interactive reads and refreshes the last complete snapshot in the background', async (t) => {
  const { state, peer } = fixture(t);
  const started = Promise.withResolvers();
  const unblock = Promise.withResolvers();
  const calls = [];
  let first = true;
  const fetcher = async (url) => {
    const page = Number(url.searchParams.get('page'));
    calls.push(url.pathname.endsWith('/orders/') && url.pathname.startsWith('/markets/') ? `page ${page}` : url.pathname);
    if (url.pathname === '/markets/10000002/orders/') {
      if (first) {
        first = false;
        started.resolve();
        await unblock.promise;
      }
      t.mock.timers.tick(time.second);
      return Response.json([{ order_id: page, type_id: 34 }], { headers: {
        'X-Pages': '2', 'Last-Modified': new Date(start).toUTCString(),
      } });
    }
    t.mock.timers.tick(time.second);
    return Response.json(url.pathname.endsWith('/wallet/') ? 42 : []);
  };
  const config = { userAgent: contact, clientId: 'test-client' };
  const sso = { session: () => ({ id: '123', clientId: 'test-client' }), access: () => 'verified-token' };
  const a = new Esi(config, state, sso, fetcher);
  const b = new Esi(config, peer, sso, fetcher);
  const market = new Market(a, sso, null, state);
  const other = new Market(b, sso, null, peer);
  const wallet = () => b.read('/characters/123/wallet/', {}, { characterId: '123', requiredScope: walletScope, fallback: time.hour });
  const staticData = new StaticData(config, peer, async () => Response.json({ typeID: 34 }));
  await wallet();
  await other.characterOrders({ id: '123' }, false);
  await staticData.read('types', 34);
  const job = market.bulkRegion(10000002);
  await started.promise;
  const localStart = performance.now();
  const [balance, orders, item] = await Promise.all([
    wallet(), other.characterOrders({ id: '123' }, false), staticData.read('types', 34),
  ]);
  assert.ok(performance.now() - localStart < 1_000);
  assert.equal(balance.body, 42);
  assert.deepEqual(orders.data, []);
  assert.equal(item.body.typeID, 34);
  assert.equal(other.scanStatus(10000002).status, 'collecting');
  assert.equal(other.regional.start(10000002), null);
  const interactive = b.read('/markets/prices/', {}, { fallback: time.hour });
  unblock.resolve();
  await interactive;
  assert.equal((await job).data.length, 2);
  assert.deepEqual(calls.slice(-3), ['page 1', '/markets/prices/', 'page 2']);
  assert.equal(other.scanStatus(10000002).snapshot_complete, true);
  assert.equal((await other.bulkRegion(10000002)).data.length, 2);
  t.mock.timers.tick(6 * time.minute);
  const previous = await market.bulkRegion(10000002);
  assert.equal(previous.freshness.stale, true);
  assert.equal(market.scanStatus(10000002).snapshot_stale, true);
  await market.regional.jobs.get(10000002);
  assert.equal(market.scanStatus(10000002).snapshot_stale, false);
});
