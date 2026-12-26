import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { compatibilityDate, time } from '../src/config.js';
import { Esi } from '../src/esi.js';
import { Market } from '../src/market.js';
import { State } from '../src/state.js';
import { ValkeyHotPath } from '../src/valkey.js';

const endpoint = process.env.EVE_TEST_VALKEY_URL;
const region = 10000043;
const path = `/markets/${region}/orders/`;
const marketKey = `public:${compatibilityDate}:${path}`;

test('Valkey shares paced requests and order pages while SQLite retains complete books', {
  skip: !endpoint && 'Requires a dedicated Valkey test instance',
}, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'eve-mcp-valkey-'));
  const state = new State(directory);
  const peer = new State(directory);
  const first = new ValkeyHotPath(endpoint);
  const second = new ValkeyHotPath(endpoint);
  const unreachable = new ValkeyHotPath('valkey://127.0.0.1:1');
  t.after(() => {
    for (const cache of [first, second, unreachable]) cache.close();
    state.close();
    peer.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const waitUntilPaced = async () => {
    const pace = await first.esiPace();
    await sleep(Math.max(0, pace.global_at - Date.now()) + 15);
  };
  const expires = Date.now() + 30 * time.second;
  const background = await first.enqueueEsi('background', true, true, expires, false);
  const regional = await first.enqueueEsi('regional', true, false, expires, true);
  const foreground = await second.enqueueEsi('foreground', false, false, expires, false);
  assert.equal((await second.queueLengths()).waiting_regional, 1);
  assert.equal(state.queueLengths(Date.now()).foreground, 0);
  await waitUntilPaced();
  assert.equal(await first.claimEsi(regional), false);
  assert.equal(await second.claimEsi(foreground), true);
  assert.equal(await first.claimEsi(regional), false);
  await waitUntilPaced();
  assert.equal(await first.claimEsi(background), false);
  assert.equal(await first.claimEsi(regional), true);
  assert.equal((await second.queueLengths()).in_flight_background, 1);
  await second.validateEsi(regional);
  await second.releaseEsi(foreground);
  await first.releaseEsi(regional);
  await assert.rejects(() => second.validateEsi(regional), { code: 'ESI_CACHE_UNAVAILABLE' });
  await first.dequeueEsi(background);

  const type = 34;
  const key = `${marketKey}?type_id=${type}`;
  const checked = Date.now() - time.minute;
  state.set(key, { body: [{ order_id: '9007199254740993', type_id: type }],
    etag: '"saved"', expires: checked, checked }, checked);
  let requests = 0;
  const fresh = new Date(Date.now() + time.minute).toUTCString();
  const fetcher = async (url, { headers }) => {
    requests++;
    if (url.searchParams.has('type_id')) {
      assert.equal(headers['If-None-Match'], '"saved"');
      return new Response(null, { status: 304, headers: { Expires: fresh } });
    }
    return Response.json([{ order_id: '2', type_id: type }], { headers: { 'X-Pages': '1', Expires: fresh } });
  };
  const config = { userAgent: 'eve-market-mcp/test (test@example.org)' };
  const a = new Esi(config, state, null, fetcher, null, first);
  const b = new Esi(config, peer, null, fetcher, null, second);
  const read = (client) => client.array(path, { type_id: type }, { fallback: time.minute });
  const books = await Promise.all([read(a), read(b)]);
  assert.equal(requests, 1);
  assert.deepEqual(books[0], books[1]);
  assert.equal(books[0].data[0].order_id, '9007199254740993');
  assert.equal(state.get(key).expires, checked);
  assert.equal((await second.order(key)).expires, Date.parse(fresh));

  const market = new Market(a, null, null, state);
  const snapshot = await market.regional.start(region);
  assert.ok(snapshot?.snapshot_id);
  assert.equal(state.get(`${marketKey}?order_type=all&page=1`), undefined);
  const offline = new Esi(config, peer, null, () => assert.fail('Unexpected ESI request'), null, unreachable);
  const restarted = new Market(offline, null, null, peer);
  assert.equal((await restarted.regionBook(type, region)).snapshot_id, snapshot.snapshot_id);
  await assert.rejects(() => read(offline), { code: 'ESI_CACHE_UNAVAILABLE', retryable: true });
  assert.equal(requests, 2);
});
