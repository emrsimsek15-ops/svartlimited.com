import { describe, expect, it } from 'vitest';
import { mt5AccountId, toCashFlow, toRawDeal, volumeCents, type Mt5Deal } from './map';
import { buildTrades } from '../lib/pnl';
import { computeStats } from '../lib/aggregate';

const ACC = mt5AccountId('ICMarketsSC-Demo:51234567');
const T0 = Date.UTC(2026, 11, 1, 9, 0);
let seq = 0;
const d = (over: Partial<Mt5Deal>): Mt5Deal => ({
  key: `ICMarketsSC-Demo:51234567:${++seq}`, accountKey: 'ICMarketsSC-Demo:51234567', login: 51234567, server: 'ICMarketsSC-Demo', ticket: seq, order: null, position: 1, timeMsc: T0 + 7_200_000, timeUtcMsc: T0, type: 0, entry: 0,
  reason: 0, magic: 0, symbol: 'EURUSD', volume: 0.1, contractSize: 100_000, price: 1.085, sl: null, tp: null, moneyDigits: 2, profitU: 0, swapU: 0, commissionU: 0, feeU: 0, comment: null, externalId: null, importedAt: 0, ...over,
});
const build = (deals: Mt5Deal[]) => buildTrades(deals.map((x) => toRawDeal(ACC, x)), { symbols: new Map([[0, 'EURUSD']]) });

describe('MT5 deals → trades', () => {
  it('net includes the entry commission (MT5 books it at entry)', () => {
    const [t] = build([
      d({ position: 10, type: 0, entry: 0, commissionU: -350, timeUtcMsc: T0 }),
      d({ position: 10, type: 1, entry: 1, profitU: 2000, swapU: -100, commissionU: -350, timeUtcMsc: T0 + 3_600_000, price: 1.087 }),
    ]);
    expect(t).toMatchObject({ status: 'closed', side: 'buy', grossU: 2000, swapU: -100, commissionU: -700, netU: 1200, volume: 10_000, durationMs: 3_600_000 });
  });

  it('partial closes: open until all volume is out, then the sum of every deal', () => {
    const open = d({ position: 20, type: 1, entry: 0, volume: 1, commissionU: -700 });
    const half = d({ position: 20, type: 0, entry: 1, volume: 0.5, profitU: 1500, commissionU: -350, timeUtcMsc: T0 + 1000 });
    expect(build([open, half])[0]!.status).toBe('open');
    const rest = d({ position: 20, type: 0, entry: 1, volume: 0.5, profitU: -400, commissionU: -350, feeU: -10, timeUtcMsc: T0 + 2000 });
    const [t] = build([open, half, rest]);
    expect(t).toMatchObject({ status: 'closed', side: 'sell', netU: 1500 - 400 - 1400 - 10, partialCloses: 1, closeTime: T0 + 2000 });
  });

  it('a breakeven trade nets exactly zero and counts as breakeven', () => {
    const trades = build([d({ position: 30, entry: 0, commissionU: -200 }), d({ position: 30, type: 1, entry: 1, profitU: 400, commissionU: -200, timeUtcMsc: T0 + 5 })]);
    expect(trades[0]!.netU).toBe(0);
    expect(computeStats(trades, 2).breakeven).toBe(1);
  });

  it('volume uses the contract size (lots → units)', () => {
    expect(volumeCents(d({ volume: 0.1, contractSize: 100_000 }))).toBe(1_000_000);
    expect(volumeCents(d({ volume: 2, contractSize: 1 }))).toBe(200);
    expect(volumeCents(d({ volume: 0.5, contractSize: null }))).toBe(50);
  });

  it('balance deals become deposits/withdrawals, never P&L', () => {
    expect(toCashFlow(ACC, d({ type: 2, symbol: '', profitU: 500_000 }))).toMatchObject({ type: 0, deltaU: 500_000 });
    expect(toCashFlow(ACC, d({ type: 2, symbol: '', profitU: -20_000 }))).toMatchObject({ type: 1, deltaU: -20_000 });
    expect(toCashFlow(ACC, d({ type: 4, symbol: '', profitU: -150 }))).toMatchObject({ type: 104 });
  });

  it('account ids are stable and separate per server', () => {
    expect(mt5AccountId('A:1')).toBe(mt5AccountId('A:1'));
    expect(mt5AccountId('A:1')).not.toBe(mt5AccountId('B:1'));
    expect(mt5AccountId('A:1')).toBeGreaterThan(4e12);
  });
});
