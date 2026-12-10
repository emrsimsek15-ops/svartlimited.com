import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../db/db';
import { importMt5Deals, type Mt5DealInput } from './import';
import { mt5AccountId } from './map';
import { removeAccountData } from '../db/repo';

const account = { login: 51234567, server: 'Broker-Demo', company: 'Example Markets Ltd', currency: 'USD', currencyDigits: 2, tradeMode: 0, marginMode: 2 };
const ID = mt5AccountId('Broker-Demo:51234567');
const H = 3_600_000;
const T = Date.UTC(2026, 11, 8, 12, 0) + 2 * H; // server time, UTC+2
const OFF = 7200;

const deals: Mt5DealInput[] = [
  { ticket: 1001, position: 0, timeMsc: T - 30 * H, type: 2, entry: 0, volume: 0, profit: 10_000, swap: 0, commission: 0, comment: 'Deposit' },
  { ticket: 1002, order: 2002, position: 501, timeMsc: T - 5 * H, type: 0, entry: 0, symbol: 'EURUSD', volume: 1, contractSize: 100_000, price: 1.08412, profit: 0, swap: 0, commission: -3.5 },
  { ticket: 1003, order: 2003, position: 501, timeMsc: T - 4 * H, type: 1, entry: 1, symbol: 'EURUSD', volume: 1, contractSize: 100_000, price: 1.08533, profit: 121, swap: 0, commission: -3.5 },
  { ticket: 1004, position: 502, timeMsc: T - 3 * H, type: 1, entry: 0, symbol: 'XAUUSD', volume: 0.5, contractSize: 100, price: 2650.1, profit: 0, swap: 0, commission: -2.75 },
  { ticket: 1005, position: 502, timeMsc: T - 2.5 * H, type: 0, entry: 1, symbol: 'XAUUSD', volume: 0.2, contractSize: 100, price: 2652.3, profit: -44, swap: 0, commission: -1.1 },
  { ticket: 1006, position: 502, timeMsc: T - 2 * H, type: 0, entry: 1, symbol: 'XAUUSD', volume: 0.3, contractSize: 100, price: 2651, profit: -27, swap: -0.83, commission: -1.65 },
  { ticket: 1007, position: 503, timeMsc: T - H, type: 0, entry: 0, symbol: 'US30', volume: 2, contractSize: 1, price: 43_210.5, profit: 0, swap: 0, commission: 0 },
];

beforeEach(async () => {
  await db.delete();
  await db.open();
});

describe('importMt5Deals', () => {
  it('stores rows with the MT5 columns, then trades with exact nets', async () => {
    const r = await importMt5Deals(account, deals, OFF);
    expect(r).toEqual({ received: 7, inserted: 7, duplicates: 0 });

    const row = await db.mt5Deals.get('Broker-Demo:51234567:1003');
    expect(row).toMatchObject({ accountKey: 'Broker-Demo:51234567', login: 51234567, ticket: 1003, position: 501, type: 1, entry: 1, symbol: 'EURUSD', profitU: 12100, commissionU: -350, moneyDigits: 2 });
    expect(row!.timeUtcMsc).toBe(row!.timeMsc - OFF * 1000);

    const trades = await db.trades.where('accountId').equals(ID).toArray();
    const by = (p: number) => trades.find((t) => t.positionId === p)!;
    expect(by(501)).toMatchObject({ status: 'closed', side: 'buy', symbol: 'EURUSD', netU: 11400 });
    expect(by(502)).toMatchObject({ status: 'closed', side: 'sell', netU: -7733, partialCloses: 1 });
    expect(by(503)).toMatchObject({ status: 'open' });

    const cash = await db.cashflows.where('accountId').equals(ID).toArray();
    expect(cash).toMatchObject([{ type: 0, deltaU: 1_000_000 }]);
    expect(await db.accounts.get(ID)).toMatchObject({ environment: 'mt5', currency: 'USD', moneyDigits: 2, broker: 'Example Markets Ltd', enabled: true });
  });

  it('blocks duplicates by (server, login, ticket); first write wins', async () => {
    await importMt5Deals(account, deals, OFF);
    const again = await importMt5Deals(account, [...deals, { ...deals[2]!, profit: 999 }], OFF);
    expect(again).toEqual({ received: 8, inserted: 0, duplicates: 8 });
    expect(await db.mt5Deals.count()).toBe(7);
    expect((await db.mt5Deals.get('Broker-Demo:51234567:1003'))!.profitU).toBe(12100);
    expect((await db.trades.where('accountId').equals(ID).toArray()).find((t) => t.positionId === 501)!.netU).toBe(11400);
  });

  it('keeps equal tickets on different accounts apart', async () => {
    await importMt5Deals(account, deals.slice(1, 3), OFF);
    const r = await importMt5Deals({ ...account, login: 999 }, deals.slice(1, 3), OFF);
    expect(r.inserted).toBe(2);
    expect(await db.mt5Deals.count()).toBe(4);
  });

  it('a position closed in a later import is rebuilt as closed', async () => {
    await importMt5Deals(account, deals.slice(1, 2), OFF);
    expect((await db.trades.toArray())[0]!.status).toBe('open');
    await importMt5Deals(account, deals.slice(2, 3), OFF);
    expect((await db.trades.toArray())[0]).toMatchObject({ status: 'closed', netU: 11400 });
  });

  it('removing the account removes its MT5 rows too', async () => {
    await importMt5Deals(account, deals, OFF);
    await removeAccountData(ID);
    expect(await db.mt5Deals.count()).toBe(0);
    expect(await db.trades.count()).toBe(0);
  });
});
