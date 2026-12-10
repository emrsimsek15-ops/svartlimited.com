import { db } from '../db/db';
import { rebuildPositions, saveSymbols, upsertCashFlows } from '../db/repo';
import { DEAL_TYPE, isTradeDeal, mt5AccountId, mt5SymbolId, toAccount, toCashFlow, toRawDeal, type Mt5AccountInfo, type Mt5Deal } from './map';

/** A deal as MT5 reports it (money as decimals in the account currency). */
export interface Mt5DealInput {
  ticket: number;
  order?: number;
  position: number;
  timeMsc: number; // DEAL_TIME_MSC, trade-server time
  type: number;
  entry: number;
  reason?: number;
  magic?: number;
  symbol?: string;
  volume: number;
  contractSize?: number;
  price?: number;
  sl?: number;
  tp?: number;
  profit: number;
  swap: number;
  commission: number;
  fee?: number;
  comment?: string;
  externalId?: string;
}

export interface Mt5ImportResult {
  received: number;
  inserted: number;
  duplicates: number;
}

const units = (v: number | undefined, digits: number) => Math.round((v ?? 0) * 10 ** digits);

/** Decimal input → stored row. `utcOffsetSec` = trade-server time minus UTC. */
export function toRow(a: Mt5AccountInfo, d: Mt5DealInput, utcOffsetSec: number, now = Date.now()): Mt5Deal {
  const accountKey = `${a.server}:${a.login}`;
  const md = a.currencyDigits;
  return {
    key: `${accountKey}:${d.ticket}`,
    accountKey,
    login: a.login,
    server: a.server,
    ticket: d.ticket,
    order: d.order ?? null,
    position: d.position,
    timeMsc: d.timeMsc,
    timeUtcMsc: d.timeMsc - utcOffsetSec * 1000,
    type: d.type,
    entry: d.entry,
    reason: d.reason ?? null,
    magic: d.magic ?? null,
    symbol: d.symbol ?? '',
    volume: d.volume,
    contractSize: d.contractSize ?? null,
    price: d.price ?? null,
    sl: d.sl ?? null,
    tp: d.tp ?? null,
    moneyDigits: md,
    profitU: units(d.profit, md),
    swapU: units(d.swap, md),
    commissionU: units(d.commission, md),
    feeU: units(d.fee, md),
    comment: d.comment ?? null,
    externalId: d.externalId ?? null,
    importedAt: now,
  };
}

/**
 * Store MT5 deals and update trades, calendar and stats. Idempotent: a deal whose ticket is already
 * stored for that account is skipped (first write wins), so the same batch can be imported again.
 * Trade deals feed trades; balance and other non-trade deals become cash flows (never P&L).
 */
export async function importMt5Deals(account: Mt5AccountInfo, deals: Mt5DealInput[], utcOffsetSec = 0): Promise<Mt5ImportResult> {
  const id = mt5AccountId(`${account.server}:${account.login}`);
  await db.accounts.put(toAccount(account, await db.accounts.get(id)));

  const rows = deals.map((d) => toRow(account, d, utcOffsetSec));
  const existing = await db.mt5Deals.bulkGet(rows.map((r) => r.key));
  const seen = new Set<string>();
  const fresh = rows.filter((r, i) => !existing[i] && !seen.has(r.key) && seen.add(r.key));
  if (fresh.length) await db.mt5Deals.bulkAdd(fresh);

  const trades = fresh.filter(isTradeDeal);
  const other = fresh.filter((d) => !isTradeDeal(d) && d.type !== DEAL_TYPE.BUY_CANCELED && d.type !== DEAL_TYPE.SELL_CANCELED);
  if (trades.length) {
    await saveSymbols(id, [...new Set(trades.map((d) => d.symbol))].map((name) => ({ symbolId: mt5SymbolId(name), name })));
    await db.deals.bulkPut(trades.map((d) => toRawDeal(id, d)));
    await rebuildPositions(id, [...new Set(trades.map((d) => d.position))]);
  }
  await upsertCashFlows(other.map((d) => toCashFlow(id, d)));
  const latest = Math.max(0, ...rows.map((r) => r.timeUtcMsc));
  const acc = await db.accounts.get(id);
  await db.accounts.update(id, { lastSyncedAt: Date.now(), syncCursor: Math.max(acc?.syncCursor ?? 0, latest) });
  return { received: deals.length, inserted: fresh.length, duplicates: deals.length - fresh.length };
}
