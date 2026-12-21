import assert from 'node:assert/strict';

const sell = {
  order_id: 87654, type_id: 34, location_id: 60003760, region_id: 10000002,
  price: 5, volume_total: 250, volume_remain: 200, issued: '2026-12-19T12:00:00Z',
  is_buy_order: false, range: 'station',
};
const bid = { ...sell, order_id: 87655, price: 4, is_buy_order: true, min_volume: 1, volume_remain: 50 };
const otherSell = { ...sell, order_id: 87656, price: 4.5, volume_remain: 400 };
const pyerite = { ...sell, type_id: 35, price: 25, volume_remain: 400 };
const boughtAt = new Date(Date.now() - 3_600_000).toISOString();
const soldAt = new Date(Date.now() - 1_800_000).toISOString();
const commonTrade = { type_id: 34, location_id: 60003760, is_personal: true };

globalThis.fetch = async (url, options) => {
  assert.equal(url.origin, 'https://esi.evetech.net');
  if (url.pathname === '/universe/ids/') {
    assert.equal(options.method, 'POST');
    assert.deepEqual(JSON.parse(options.body), ['Tritanium']);
    return Response.json({ inventory_types: [{ id: 34, name: 'Tritanium' }] });
  }
  if (url.pathname === '/universe/names/') {
    assert.equal(options.method, 'POST');
    assert.equal(options.headers.Authorization, undefined);
    const ids = JSON.parse(options.body);
    return Response.json([
      { id: 34, name: 'Tritanium', category: 'inventory_type' },
      { id: 35, name: 'Pyerite', category: 'inventory_type' },
      { id: 3465, name: 'Large Secure Container', category: 'inventory_type' },
    ].filter(({ id }) => ids.includes(id)));
  }
  if (url.pathname === '/universe/types/34/') return Response.json({ name: 'Tritanium', market_group_id: 18, group_id: 18, volume: 0.01 });
  if (url.pathname === '/universe/groups/18/') return Response.json({ name: 'Mineral', category_id: 4 });
  if (url.pathname === '/universe/categories/4/') return Response.json({ name: 'Material' });
  if (/\/universe\/stations\/(60003760|60008494)\/$/.test(url.pathname)) {
    const jita = url.pathname.includes('60003760');
    return Response.json({ name: jita ? 'Jita 4-4' : 'Amarr VIII', system_id: jita ? 30000142 : 30002187, owner: 1000035 });
  }
  if (url.pathname === '/universe/systems/30000142/') return Response.json({ constellation_id: 20000020 });
  if (url.pathname === '/universe/systems/30002187/') return Response.json({ constellation_id: 20000021 });
  if (url.pathname === '/universe/constellations/20000020/') return Response.json({ region_id: 10000002 });
  if (url.pathname === '/universe/constellations/20000021/') return Response.json({ region_id: 10000043 });
  if (url.pathname === '/universe/system_jumps/') return Response.json([{ system_id: 30000142, ship_jumps: 1200 }]);
  if (url.pathname === '/universe/system_kills/') return Response.json([{ system_id: 30000142, ship_kills: 6, pod_kills: 2 }]);
  if (url.pathname === '/characters/affiliation') {
    assert.equal(options.method, 'POST');
    assert.equal(options.headers.Authorization, undefined);
    assert.deepEqual(JSON.parse(options.body), [123]);
    return Response.json([{ character_id: 123, corporation_id: 90000001 }]);
  }
  if (url.pathname === '/route/30000142/30002187') {
    assert.equal(options.method, 'POST');
    assert.equal(JSON.parse(options.body).preference, 'Shorter');
    return Response.json([30000142, 30002187]);
  }
  if (url.pathname === '/markets/prices/') return Response.json([{ type_id: 34, average_price: 4.7 }]);
  if (url.pathname.startsWith('/markets/')) {
    assert.equal(options.headers.Authorization, undefined);
    const type = url.searchParams.get('type_id');
    if (url.pathname === '/markets/10000043/orders/') return Response.json([{ ...sell, location_id: 60008494, region_id: 10000043 }]);
    if (url.pathname === '/markets/10000002/orders/') {
      assert.equal(url.searchParams.get('page'), '1');
      assert.equal(url.searchParams.get('order_type'), 'all');
      const bids = [bid,
        { ...bid, order_id: 87657, price: 3.9, volume_remain: 200, min_volume: 60 },
        { ...bid, order_id: 87658, price: 3.5, volume_remain: 200 },
      ];
      return Response.json(type ? [sell, otherSell, ...bids] : [sell, otherSell, ...bids,
        { ...pyerite, order_id: 99000 }, { ...pyerite, order_id: 99001, is_buy_order: true, price: 10 },
      ]);
    }
    assert.equal(url.pathname, '/markets/10000002/history/');
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    return Response.json([{ date: yesterday, order_count: 7, volume: type === '35' ? 10000 : 200, average: type === '35' ? 16 : 4.7 }]);
  }
  assert.equal(options.headers.Authorization, 'Bearer simulated-esi-token');
  if (url.pathname === '/corporations/90000001/wallets/') return Response.json([{ division: 1, balance: 9000000 }, { division: 2, balance: 2500000 }]);
  if (url.pathname === '/corporations/90000001/wallets/2/transactions/') {
    return Response.json([
      { ...commonTrade, transaction_id: 7000, journal_ref_id: 8000, date: soldAt, is_buy: false, quantity: 20, unit_price: 5 },
      { ...commonTrade, transaction_id: 6999, journal_ref_id: 7999, date: boughtAt, is_buy: true, quantity: 100, unit_price: 2 },
    ]);
  }
  if (url.pathname === '/corporations/90000001/wallets/2/journal/') {
    return Response.json([{ id: 8001, date: soldAt, ref_type: 'transaction_tax', context_id_type: 'market_transaction_id', context_id: 8000, amount: -4 }]);
  }
  if (url.pathname === '/corporations/90000001/orders/' || url.pathname === '/corporations/90000001/orders/history/') {
    const mine = { ...otherSell, issued_by: 123, wallet_division: 2 };
    if (url.pathname.endsWith('/history/')) {
      return Response.json([{ ...mine, order_id: 9991, state: 'cancelled' }, { ...mine, order_id: 9992, issued_by: 456, state: 'expired' }]);
    }
    return Response.json([mine, { ...mine, order_id: 9881, issued_by: 456 }, { ...mine, order_id: 9882, wallet_division: 1 }]);
  }
  if (url.pathname === '/characters/123/wallet/') return Response.json(1234567.89);
  if (url.pathname === '/characters/123/wallet/transactions/') {
    assert.equal(url.searchParams.has('from_id'), false);
    return Response.json([
      { ...commonTrade, transaction_id: 2000, journal_ref_id: 3000, date: soldAt, is_buy: false, quantity: 20, unit_price: 5 },
      { ...commonTrade, transaction_id: 1999, journal_ref_id: 2999, date: boughtAt, is_buy: true, quantity: 120, unit_price: 3 },
    ]);
  }
  if (url.pathname === '/characters/123/wallet/journal/') {
    assert.equal(url.searchParams.get('page'), '1');
    return Response.json([
      { id: 3001, date: soldAt, ref_type: 'transaction_tax', context_id_type: 'market_transaction_id', context_id: 3000, amount: -4 },
      { id: 3002, date: soldAt, ref_type: 'brokers_fee', description: 'Order relisting', amount: -100 },
    ]);
  }
  if (url.pathname === '/characters/123/standings/') return Response.json([{ from_type: 'npc_corp', from_id: 1000035, standing: 0 }]);
  if (url.pathname === '/characters/123/roles/') return Response.json({ roles: ['Director'], roles_at_hq: ['Account_Take_5'] });
  if (url.pathname === '/characters/789/roles/') return Response.json({ error: 'Forbidden' }, { status: 403 });
  if (url.pathname === '/characters/123/skillqueue/') return Response.json([{ queue_position: 0, skill_id: 3443, finished_level: 5 }]);
  if (url.pathname === '/characters/123/search/') return Response.json({ inventory_type: [34] });
  if (url.pathname === '/characters/123/skills/') {
    return Response.json({ total_sp: 1000000, skills: [
      { skill_id: 16622, active_skill_level: 4, trained_skill_level: 5, skillpoints_in_skill: 100000 },
      { skill_id: 3446, active_skill_level: 3, trained_skill_level: 3, skillpoints_in_skill: 10000 },
      { skill_id: 16597, active_skill_level: 2, trained_skill_level: 2, skillpoints_in_skill: 1000 },
    ] });
  }
  if (url.pathname === '/characters/123/assets/') {
    const stock = {
      type_id: 34, quantity: 100, location_id: 60003760, location_flag: 'Hangar', location_type: 'station', is_singleton: false,
    };
    const container = '9007199254740993';
    const page = url.searchParams.get('page');
    const headers = { 'X-Pages': '2', 'Last-Modified': 'Mon, 21 Dec 2026 12:00:00 GMT' };
    if (page === '1') {
      return new Response(`[{"item_id":1001,${JSON.stringify(stock).slice(1)},{"item_id":${container},${JSON.stringify({
        ...stock, type_id: 3465, quantity: 1, is_singleton: true,
      }).slice(1)}]`, { headers });
    }
    assert.equal(page, '2');
    return new Response(`[{"location_id":${container},${JSON.stringify({
      item_id: 1002, type_id: 34, quantity: 200, location_flag: 'Unlocked', location_type: 'item', is_singleton: false,
    }).slice(1)}]`, { headers });
  }
  if (url.pathname === '/characters/123/orders/history/') return Response.json([{ ...sell, order_id: 12345, state: 'cancelled' }]);
  assert.equal(url.pathname, '/characters/123/orders/');
  return Response.json([sell]);
};
