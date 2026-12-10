import { describe, expect, it } from 'vitest';
import worker, { type Env, timingSafeEqual } from '../src/index';
import { parseIngest, toUnits } from '../src/validate';
import { createD1 } from './d1-sqlite';

const INGEST = 'ingest-key-0123456789abcdefghijkl';
const READ = 'read-key-0123456789abcdefghijklmnop';
const ORIGIN = 'https://svartlimited.com';

function env(): Env & { DB: ReturnType<typeof createD1> } {
  return { DB: createD1(), INGEST_KEY: INGEST, READ_KEY: READ, ALLOWED_ORIGINS: `${ORIGIN},http://localhost:5173` };
}

const account = { login: 51234567, server: 'ICMarketsSC-Demo', company: 'Raw Trading Ltd', currency: 'USD', currencyDigits: 2, tradeMode: 0, marginMode: 2 };
const deal = (ticket: number, over: Record<string, unknown> = {}) => ({
  ticket, order: ticket + 1000, position: 900, timeMsc: 1_765_000_000_000 + ticket, type: 0, entry: 0, reason: 0, magic: 0,
  symbol: 'EURUSD', volume: 0.1, contractSize: 100000, price: 1.08512, profit: 0, swap: 0, commission: -0.35, fee: 0, ...over,
});

async function post(e: Env, body: unknown, key = INGEST) {
  const res = await worker.fetch(new Request('https://api.test/api/mt5/deals', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Api-Key': key }, body: JSON.stringify(body) }), e);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
async function get(e: Env, qs = '', key = READ, origin = ORIGIN) {
  const res = await worker.fetch(new Request(`https://api.test/api/mt5/deals${qs}`, { headers: { 'X-Api-Key': key, Origin: origin } }), e);
  return { status: res.status, headers: res.headers, body: (await res.json()) as Record<string, any> };
}

describe('POST /api/mt5/deals', () => {
  it('rejects a missing or wrong key, and the read key', async () => {
    const e = env();
    expect((await post(e, { account, utcOffsetSec: 7200, deals: [] }, '')).status).toBe(401);
    expect((await post(e, { account, utcOffsetSec: 7200, deals: [] }, 'nope')).status).toBe(401);
    expect((await post(e, { account, utcOffsetSec: 7200, deals: [] }, READ)).status).toBe(401);
  });

  it('refuses every request when the server key is missing or too short', async () => {
    const e = { ...env(), INGEST_KEY: 'short' };
    expect((await post(e, { account, utcOffsetSec: 0, deals: [] }, 'short')).status).toBe(401);
  });

  it('stores deals and ignores duplicates by (account, ticket)', async () => {
    const e = env();
    const first = await post(e, { account, utcOffsetSec: 7200, deals: [deal(1), deal(2, { entry: 1, type: 1, profit: 12.5 })] });
    expect(first).toEqual({ status: 200, body: { received: 2, inserted: 2, duplicates: 0, maxTimeMsc: 1_765_000_000_002 } });
    // Overlapping re-send after an EA restart: ticket 2 again plus a new ticket 3.
    const second = await post(e, { account, utcOffsetSec: 7200, deals: [deal(2, { profit: 999 }), deal(3)] });
    expect(second.body).toMatchObject({ received: 2, inserted: 1, duplicates: 1 });
    const rows = e.DB.raw.prepare('SELECT ticket, profit_u FROM mt5_deals ORDER BY ticket').all();
    expect(rows).toEqual([{ ticket: 1, profit_u: 0 }, { ticket: 2, profit_u: 1250 }, { ticket: 3, profit_u: 0 }]); // first write wins
  });

  it('keeps the same ticket on different accounts apart', async () => {
    const e = env();
    await post(e, { account, utcOffsetSec: 0, deals: [deal(7)] });
    const r = await post(e, { account: { ...account, login: 999 }, utcOffsetSec: 0, deals: [deal(7)] });
    expect(r.body).toMatchObject({ inserted: 1, duplicates: 0 });
  });

  it('stores money as exact integer units and converts time to UTC', async () => {
    const e = env();
    await post(e, { account, utcOffsetSec: 7200, deals: [deal(5, { profit: 1234.56, swap: -0.07, commission: -3.5, fee: -0.01, timeMsc: 1_765_007_200_000 })] });
    const row = e.DB.raw.prepare('SELECT profit_u, swap_u, commission_u, fee_u, time_utc_msc FROM mt5_deals').get();
    expect(row).toEqual({ profit_u: 123456, swap_u: -7, commission_u: -350, fee_u: -1, time_utc_msc: 1_765_000_000_000 });
  });

  it('validates input and rolls back the whole batch on a bad row', async () => {
    const e = env();
    expect((await post(e, { account, utcOffsetSec: 0, deals: [deal(1, { ticket: 'x' })] })).status).toBe(400);
    expect((await post(e, { account: { ...account, login: undefined }, utcOffsetSec: 0, deals: [] })).status).toBe(400);
    expect((await post(e, { account, utcOffsetSec: 0, deals: Array.from({ length: 501 }, (_, i) => deal(i + 1)) })).status).toBe(400);
    expect((await post(e, { account, utcOffsetSec: 0, deals: [deal(1, { profit: Number.MAX_VALUE })] })).status).toBe(400);
    expect(e.DB.raw.prepare('SELECT count(*) AS n FROM mt5_deals').get()).toEqual({ n: 0 });
    const bad = await worker.fetch(new Request('https://api.test/api/mt5/deals', { method: 'POST', headers: { 'X-Api-Key': INGEST }, body: '{not json' }), e);
    expect(bad.status).toBe(400);
  });

  it('accepts balance deals without a symbol', async () => {
    const e = env();
    const r = await post(e, { account, utcOffsetSec: 0, deals: [deal(10, { type: 2, entry: 0, symbol: '', volume: 0, profit: 5000, commission: 0, contractSize: undefined, price: undefined })] });
    expect(r.body).toMatchObject({ inserted: 1 });
  });
});

describe('GET /api/mt5/deals', () => {
  it('pages by seq with the read key only, with CORS for allowed origins', async () => {
    const e = env();
    await post(e, { account, utcOffsetSec: 3600, deals: [deal(1), deal(2), deal(3)] });
    expect((await get(e, '', INGEST)).status).toBe(401);
    const p1 = await get(e, '?limit=2');
    expect(p1.status).toBe(200);
    expect(p1.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect(p1.body.deals.map((d: { ticket: number }) => d.ticket)).toEqual([1, 2]);
    expect(p1.body.hasMore).toBe(true);
    expect(p1.body.accounts[0]).toMatchObject({ accountKey: 'ICMarketsSC-Demo:51234567', currency: 'USD', currencyDigits: 2, utcOffsetSec: 3600 });
    expect(p1.body.deals[0]).toMatchObject({ order: 1001, position: 900, commissionU: -35, moneyDigits: 2, symbol: 'EURUSD' });
    const p2 = await get(e, `?after=${p1.body.next}`);
    expect(p2.body.deals.map((d: { ticket: number }) => d.ticket)).toEqual([3]);
    expect(p2.body.hasMore).toBe(false);
    const p3 = await get(e, `?after=${p2.body.next}`);
    expect(p3.body).toMatchObject({ deals: [], hasMore: false, next: p2.body.next });
  });

  it('sends no CORS headers to other origins', async () => {
    const r = await get(env(), '', READ, 'https://evil.example');
    expect(r.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('answers preflight and health', async () => {
    const e = env();
    const pre = await worker.fetch(new Request('https://api.test/api/mt5/deals', { method: 'OPTIONS', headers: { Origin: ORIGIN } }), e);
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-headers')).toBe('X-Api-Key');
    const h = await worker.fetch(new Request('https://api.test/api/health'), e);
    expect(await h.json()).toEqual({ ok: true });
    expect((await worker.fetch(new Request('https://api.test/nope'), e)).status).toBe(404);
  });
});

describe('helpers', () => {
  it('timingSafeEqual', () => {
    expect(timingSafeEqual('abc', 'abc')).toBe(true);
    expect(timingSafeEqual('abc', 'abd')).toBe(false);
    expect(timingSafeEqual('abc', 'abcd')).toBe(false);
  });
  it('toUnits is exact for values already rounded to the currency digits', () => {
    expect(toUnits(1.01, 2)).toBe(101);
    expect(toUnits(-0.07, 2)).toBe(-7);
    expect(toUnits(0.12345678, 8)).toBe(12_345_678);
    expect(toUnits(1_000_000.29, 2)).toBe(100_000_029);
  });
  it('parseIngest defaults fee to 0', () => {
    const { fee, ...rest } = deal(1);
    void fee;
    expect(parseIngest({ account, utcOffsetSec: 0, deals: [rest] }).deals[0]!.fee).toBe(0);
  });
});
