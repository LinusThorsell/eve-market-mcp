import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { compatibilityDate, corporationWalletScope, time, walletScope } from '../src/config.js';
import { Esi } from '../src/esi.js';
import { Market } from '../src/market.js';
import { Metrics } from '../src/metrics.js';
import { RegionalSnapshots } from '../src/regional-snapshots.js';
import { Scanner } from '../src/scanner.js';
import { StaticData } from '../src/static-data.js';
import { esiStartInterval, State } from '../src/state.js';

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

test('history enrichment records non-tradable types and continues through the batch', async (t) => {
  const { state, peer } = fixture(t);
  const region = 10000002;
  const requests = [];
  const fetcher = async (url) => {
    const type = Number(url.searchParams.get('type_id'));
    requests.push(type);
    t.mock.timers.tick(time.second);
    if (type === 62593) return Response.json({ error: 'Type not tradable on market!' }, { status: 400 });
    if (type === 35) return Response.json({ error: 'Invalid request' }, { status: 400 });
    return Response.json([{ date: '2026-12-20', average: 5, volume: 100 }], {
      headers: { Expires: new Date(start + time.day).toUTCString() },
    });
  };
  const config = { userAgent: contact };
  const market = new Market(new Esi(config, state, null, fetcher), null, null, state);
  const { index } = new Scanner(market, null, null, null);
  index.start(region, [{ type_id: 62593 }, { type_id: 34 }], null);
  await index.jobs.get(region).done;

  assert.deepEqual(requests, [62593, 34]);
  assert.equal(state.marketHistoryEntry(region, 62593).status, 'missing');
  assert.equal(state.marketHistoryEntry(region, 34).status, 'available');
  assert.equal(index.status(region).update.last_error, null);

  const other = new Market(new Esi(config, peer, null, fetcher), null, null, peer);
  await assert.rejects(() => other.history({ region_id: region, type_id: 62593 }),
    { code: 'ESI_NOT_FOUND', retryable: false, context: { path: '/markets/10000002/history/', cached: true, http_status: 400 } });
  assert.deepEqual(requests, [62593, 34]);
  await assert.rejects(() => other.history({ region_id: region, type_id: 35 }), { code: 'ESI_UPSTREAM' });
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

test('one static manifest refresh reuses an unchanged table and fetches changed records from the new release', async (t) => {
  const { state, peer } = fixture(t);
  const old = '20261220T110000Z';
  const latest = '20261221T110000Z';
  state.set('sde:release-manifest', { release: old, tables: { types: 1, mapSolarSystems: 1 }, etag: '"release1"',
    expires: start + time.second, checked: start }, start + time.second);
  const requests = [];
  const fetcher = async (url, { headers }) => {
    requests.push(url.pathname);
    if (url.pathname === '/tranquility/latest/') {
      assert.equal(headers['If-None-Match'], '"release1"');
      return Response.json({ release: latest, tables: [
        { jsonl: { url: `https://sde.evetech.net/tranquility/${latest}/types.jsonl` }, version: 1 },
        { jsonl: { url: `https://sde.evetech.net/tranquility/${latest}/mapSolarSystems.jsonl` }, version: 2 },
      ] });
    }
    return Response.json({ first_release: url.pathname.includes(old) }, { headers: { 'Cache-Control': 'max-age=1' } });
  };
  const a = new StaticData({ userAgent: contact }, state, fetcher);
  await Promise.all([a.read('types', 34), a.read('mapSolarSystems', 30000142)]);
  t.mock.timers.tick(time.second + 1);
  const [type, system] = await Promise.all([a.read('types', 34), a.read('mapSolarSystems', 30000142)]);
  assert.equal(type.release, latest);
  assert.equal(type.body.first_release, true);
  assert.equal(type.fetched, start);
  assert.equal(system.body.first_release, false);
  const restarted = new StaticData({ userAgent: contact }, peer, fetcher);
  assert.deepEqual(await restarted.read('types', 34), type);
  assert.deepEqual(requests, [`/tranquility/${old}/types/34.json`, `/tranquility/${old}/mapSolarSystems/30000142.json`,
    '/tranquility/latest/', `/tranquility/${latest}/mapSolarSystems/30000142.json`]);
});

test('concurrent static lookups share a persisted record across clients', async (t) => {
  const { state, peer } = fixture(t);
  const observed = Promise.withResolvers();
  const release = Promise.withResolvers();
  let fetches = 0;
  const fetcher = async () => {
    fetches++;
    observed.resolve();
    await release.promise;
    return Response.json({ typeID: 34 });
  };
  const a = new StaticData({ userAgent: contact }, state, fetcher);
  const b = new StaticData({ userAgent: contact }, peer, fetcher);
  const first = a.read('types', 34);
  await observed.promise;
  const duplicate = b.read('types', 34);
  release.resolve();
  assert.deepEqual(await first, await duplicate);
  assert.equal(fetches, 1);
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

test('parallel regional reads reject generation mismatches and duplicate IDs', async (t) => {
  const { state } = fixture(t);
  const expiry = start + 5 * time.minute;
  const esi = new Esi({ userAgent: contact }, state, null, async (url) => {
    const page = Number(url.searchParams.get('page'));
    const duplicate = url.pathname.includes('10000003');
    t.mock.timers.tick(time.second);
    return Response.json([{ order_id: duplicate && page === 2 ? 1 : page }], { headers: {
      'X-Pages': '5', 'Last-Modified': new Date(!duplicate && page === 2 ? start + time.second : start).toUTCString(),
      Expires: new Date(expiry).toUTCString(),
    } });
  });
  const collect = (region) => esi.array(`/markets/${region}/orders/`, { order_type: 'all' },
    { fallback: 5 * time.minute, paginated: true, background: true, parallel: 4 });
  await assert.rejects(() => collect(10000002), (error) => {
    assert.equal(error.code, 'ESI_SNAPSHOT_CHANGED');
    assert.equal(error.retryAt, expiry);
    assert.equal(error.context.page, 2);
    assert.equal(error.context.received_last_modified, new Date(start + time.second).toISOString());
    return true;
  });
  await assert.rejects(() => collect(10000003), { code: 'ESI_SNAPSHOT_IDS' });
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

test('collects 427 Forge pages and completes three scheduled refreshes with foreground work and a restart', async (t) => {
  const { state, peer, directory } = fixture(t);
  const region = 10000002;
  const pageCount = 427;
  const interval = 5 * time.minute;
  const station = { location_id: '60003760', system_id: 30000142, region_id: region };
  const quote = (order_id, type_id, is_buy_order, price, location = station.location_id, range = 'station') => ({
    order_id, type_id, is_buy_order, price, location_id: location, range, volume_remain: 100,
    system_id: location === station.location_id ? station.system_id : 30000144, min_volume: 1,
  });
  const firstPage = [
    quote(10, 34, true, 1000), quote(11, 34, false, 5000),
    quote(20, 35, true, 1000), quote(21, 35, false, 2000),
    quote(22, 35, true, 1200, '60000001', 'region'),
    quote(30, 36, true, 1000), quote(31, 36, false, 4000),
    quote(40, 37, true, 1000, '60000001', 'station'), quote(41, 37, false, 4000),
    quote(50, 38, true, 100_000), quote(51, 38, false, 400_000),
    quote(60, 39, true, 1000, '60000001', '2'), quote(61, 39, false, 2000),
  ];
  const held = Promise.withResolvers();
  const release = Promise.withResolvers();
  const metrics = new Metrics();
  const starts = [];
  const pages = [[], [], [], []];
  let generation = 0;
  let active = 0;
  let peak = 0;
  let foregroundCount = 0;
  const config = { userAgent: contact };
  const fetcher = async (url) => {
    starts.push(Date.now());
    t.mock.timers.tick(esiStartInterval);
    if (url.pathname === '/markets/prices/') {
      foregroundCount++;
      return Response.json([{ type_id: 34 }]);
    }
    assert.equal(url.pathname, `/markets/${region}/orders/`);
    const page = Number(url.searchParams.get('page'));
    pages[generation].push(page);
    peak = Math.max(peak, ++active);
    if (generation === 1 && page >= 2 && page <= 5) {
      if (active === 4) held.resolve();
      await release.promise;
    }
    active--;
    const rows = page === 1 ? firstPage : [quote(100_000 * (generation + 1) + page, 999, false, 10, '60000001')];
    return Response.json(rows, { headers: {
      'X-Pages': String(pageCount), 'Last-Modified': new Date(start + generation * interval).toUTCString(),
      Expires: new Date(start + (generation + 1) * interval).toUTCString(), 'X-Ratelimit-Group': 'market',
      'X-Ratelimit-Limit': '12000/15m', 'X-Ratelimit-Remaining': String(12000 - 2 * pages[generation].length),
    } });
  };
  const a = new Esi(config, state, null, fetcher, metrics);
  const b = new Esi(config, peer, null, fetcher);
  const universe = {
    station: async () => station,
    route: async () => ({ jumps: 2 }),
    itemNames: async (ids) => ({ names: new Map(ids.map((id) => [id, String(id)])), error: null }),
  };
  const market = new Market(a, null, universe, state, { scheduledRegions: [region] });
  const other = new Market(b, null, universe, peer);
  market.regional.maintain();
  const cold = await market.regional.jobs.get(region);
  assert.equal(cold.data.length, pageCount - 1 + firstPage.length);
  assert.equal(market.scanStatus(region).pages_completed, pageCount);
  assert.equal(market.scanStatus(region).snapshot_complete, true);

  generation++;
  t.mock.timers.tick(start + interval + 1 - Date.now());
  const stale = await market.bulkRegion(region);
  assert.equal(stale.snapshot_id, cold.snapshot_id);
  assert.equal(stale.freshness.stale, true);
  await held.promise;
  await assert.rejects(() => b.read('/markets/10000002/history/', { type_id: 35 },
    { fallback: time.day, history: true, background: true }), { code: 'ESI_BACKGROUND_DEFERRED' });
  assert.equal(market.scanStatus(region).status, 'collecting');
  assert.equal(market.scanStatus(region).snapshot_complete, true);
  assert.equal(other.regional.start(region), null);
  const requests = [a, a, b].map((esi) => esi.read('/markets/prices/', {}, { fallback: time.hour }));
  assert.deepEqual((await Promise.all(requests)).map(({ body }) => body), Array(3).fill([{ type_id: 34 }]));
  assert.equal(foregroundCount, 1);
  assert.equal(metrics.report().counters.esi_inflight_deduplicated, 1);

  const sampleHistory = (type_id) => ({ freshness: { ...cold.freshness, expires_at: new Date(start + time.day).toISOString() },
    daily: Array.from({ length: 14 }, (_, i) => ({ date: new Date(start - (i + 1) * time.day).toISOString().slice(0, 10),
      average: 1800, volume: type_id === 36 ? 5 : 10_000 })) });
  market.characterOrders = async () => ({ data: [quote(490, 34, true, 1000)], freshness: cold.freshness });
  const scanner = new Scanner(market, {
    fetchTradingAssets: async () => ({ data: [], freshness: cold.freshness }),
    fees: async () => ({ sales_tax_percent: 5, broker_percent: 2 }),
  }, {
    account: async () => ({ id: '123' }), accountBalance: async () => ({ available_isk: 25_000, freshness: cold.freshness }),
    sso: { session() {} },
  }, universe);
  for (const type of [34, 35, 36, 37, 38, 39]) scanner.index.record(region, type, sampleHistory(type));
  try {
    const result = await scanner.scan({ budget: 10_000, limit: 5, min_net_roi: .2, min_daily_volume: 10, max_unit_price: 10_000 });
    assert.equal(result.status, 'stale_snapshot');
    assert.equal(result.collection.status, 'collecting');
    assert.equal(result.budget_isk, 10_000);
    assert.deepEqual(result.items.map(({ type_id }) => type_id).sort(), [35, 39]);
    const item = result.items.find(({ type_id }) => type_id === 35);
    assert.equal(item.best_buy_isk, 1200);
    assert.equal(item.suggested_quantity, 7);
    assert.equal(item.scenarios.base.sales_tax_isk, +(item.gross_sales_isk * .05).toFixed(2));
    assert.equal(item.buy_broker_fee_isk, 168.14);
    assert.equal(item.sell_broker_fee_isk, +(item.gross_sales_isk * .02).toFixed(2));
    assert.ok(item.maximum_total_committed_isk <= 10_000);
  } finally {
    release.resolve();
    await market.regional.jobs.get(region);
  }
  const refreshed = market.bulkCached(region);
  assert.notEqual(refreshed.snapshot_id, cold.snapshot_id);
  assert.equal(refreshed.freshness.last_modified, new Date(start + interval).toISOString());
  assert.equal(refreshed.data.length, cold.data.length);
  assert.equal(refreshed.data.at(-1).order_id, '200427');
  assert.equal(peak, 4);
  let latest = refreshed;
  for (generation = 2; generation <= 3; generation++) {
    t.mock.timers.tick(start + generation * interval + 1 - Date.now());
    market.regional.maintain();
    latest = await market.regional.jobs.get(region);
    assert.equal(latest.data.length, cold.data.length);
    assert.equal(latest.freshness.last_modified, new Date(start + generation * interval).toISOString());
  }
  assert.equal(market.scanStatus(region).consecutive_successful_refreshes, 4);
  assert.ok(starts.every((at, i) => !i || at - starts[i - 1] >= esiStartInterval));
  assert.ok(pages.every((calls) => calls.length === pageCount && new Set(calls).size === pageCount));
  const reopened = new State(directory);
  try {
    const restarted = new Market(new Esi(config, reopened, null, () => assert.fail('Unexpected upstream fetch')), null, universe, reopened);
    const status = restarted.scanStatus(region);
    assert.equal(status.snapshot_complete, true);
    assert.equal(status.snapshot_stale, false);
    assert.equal(status.pages_completed, pageCount);
    assert.ok(status.pages_per_second > 0);
    assert.ok(status.last_successful_snapshot_at);
    const pointBook = await restarted.regionBook(35, region);
    assert.equal(pointBook.snapshot_id, latest.snapshot_id);
    assert.equal(pointBook.data.length, 3);
    assert.deepEqual(await restarted.bulkRegion(region), latest);
  } finally {
    reopened.close();
  }
});

test('a persisted overestimate does not block a full regional cache window', async (t) => {
  const { state, peer } = fixture(t);
  const region = 10000002;
  const pages = 426;
  const boundary = start + 5 * time.minute;
  state.set(`market-scan:job:${region}`, {
    id: 'previous-deferred-job', state: 'failed', pace_per_page_ms: 827, attempt: 15, retry_at: start,
    error: { error_code: 'ESI_SNAPSHOT_WINDOW', retryable: true },
  }, start + time.day);
  let requests = 0;
  const esi = new Esi({ userAgent: contact }, state, null, async (url) => {
    requests++;
    t.mock.timers.tick(esiStartInterval);
    return Response.json([{ order_id: Number(url.searchParams.get('page')), type_id: 34 }], {
      headers: { 'X-Pages': pages, 'Last-Modified': new Date(start).toUTCString(), Expires: new Date(boundary).toUTCString() },
    });
  });
  const market = new Market(esi, null, null, state, { scheduledRegions: [region] });
  t.after(() => { for (const timer of market.regional.retries.values()) clearTimeout(timer); });
  market.regional.maintain();
  const snapshot = await market.regional.jobs.get(region);
  assert.equal(snapshot?.data.length, pages);
  assert.equal(snapshot.freshness.expires_at, new Date(boundary).toISOString());
  assert.equal(market.scanStatus(region).snapshot_stale, false);

  const other = new Market(esi, null, null, peer);
  const book = await other.regionBook(34, region);
  assert.equal(book.snapshot_id, snapshot.snapshot_id);
  assert.equal(book.data.length, pages);
  assert.equal(requests, pages);
});

test('a late regional start waits for the cache boundary and automatically retries after the deadline', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  const directory = mkdtempSync(join(tmpdir(), 'eve-mcp-retry-'));
  const state = new State(directory);
  t.after(() => {
    state.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const boundary = start + 203 * time.second;
  const config = { userAgent: contact };
  let requests = 0;
  const esi = new Esi(config, state, null, async () => {
    requests++;
    const refreshed = Date.now() >= boundary;
    return Response.json([{ order_id: requests }], { headers: {
      'X-Pages': refreshed ? '1' : '427', 'Last-Modified': new Date(refreshed ? boundary : start).toUTCString(),
      Expires: new Date(refreshed ? boundary + 5 * time.minute : boundary).toUTCString(),
    } });
  });
  const region = 10000002;
  const snapshots = new RegionalSnapshots(state, (id, onProgress, plan) => esi.array(`/markets/${id}/orders/`, { order_type: 'all' },
    { fallback: 5 * time.minute, paginated: true, maxPages: 650, parallel: 4, background: true, onProgress, ...plan }));
  assert.equal(await snapshots.start(region), null);
  const failed = snapshots.status(region);
  assert.equal(failed.last_error.error_code, 'ESI_SNAPSHOT_WINDOW');
  assert.equal(failed.next_poll_at, new Date(boundary).toISOString());
  assert.equal(failed.snapshot_complete, false);
  assert.equal(requests, 1);
  assert.ok(failed.estimated_collection_seconds > 203);
  t.mock.timers.tick(202_999);
  assert.equal(requests, 1);
  t.mock.timers.tick(1);
  const result = await snapshots.jobs.get(region);
  assert.equal(result.data[0].order_id, '2');
  assert.equal(snapshots.status(region).refresh_failure_count, 1);
  assert.equal(snapshots.status(region).snapshot_complete, true);
});
