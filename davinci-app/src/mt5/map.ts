import type { Account, CashFlow, RawDeal } from '../lib/types';

/**
 * `mt5Deals` table — one row per MetaTrader 5 deal (HistoryDealGet* properties).
 * Money is stored as integer units × 10^moneyDigits so sums stay exact.
 */
export interface Mt5Deal {
  /** Primary key `${server}:${login}:${ticket}`. Writing the same deal again never creates a second row. */
  key: string;
  /** `${server}:${login}` — identifies the MT5 account. */
  accountKey: string;
  login: number; // ACCOUNT_LOGIN
  server: string; // ACCOUNT_SERVER
  ticket: number; // deal ticket
  order: number | null; // DEAL_ORDER
  position: number; // DEAL_POSITION_ID
  timeMsc: number; // DEAL_TIME_MSC (trade-server time)
  timeUtcMsc: number; // DEAL_TIME_MSC converted to UTC
  type: number; // DEAL_TYPE (0 buy, 1 sell, 2 balance, …)
  entry: number; // DEAL_ENTRY (0 in, 1 out, 2 in/out, 3 out by)
  reason: number | null; // DEAL_REASON
  magic: number | null; // DEAL_MAGIC
  symbol: string; // DEAL_SYMBOL ('' for balance operations)
  volume: number; // DEAL_VOLUME, lots
  contractSize: number | null; // SYMBOL_TRADE_CONTRACT_SIZE
  price: number | null; // DEAL_PRICE
  sl: number | null; // DEAL_SL
  tp: number | null; // DEAL_TP
  moneyDigits: number; // ACCOUNT_CURRENCY_DIGITS
  profitU: number; // DEAL_PROFIT
  swapU: number; // DEAL_SWAP
  commissionU: number; // DEAL_COMMISSION
  feeU: number; // DEAL_FEE
  comment: string | null; // DEAL_COMMENT
  externalId: string | null; // DEAL_EXTERNAL_ID
  importedAt: number;
}

/** Account-level info (ACCOUNT_* properties) that comes with a set of deals. */
export interface Mt5AccountInfo {
  login: number;
  server: string;
  company?: string; // ACCOUNT_COMPANY
  currency: string; // ACCOUNT_CURRENCY
  currencyDigits: number; // ACCOUNT_CURRENCY_DIGITS
  tradeMode?: number; // ACCOUNT_TRADE_MODE (0 demo, 1 contest, 2 real)
  marginMode?: number; // ACCOUNT_MARGIN_MODE (0 netting, 1 exchange, 2 hedging)
}

// MQL5 enums (ENUM_DEAL_TYPE, ENUM_DEAL_ENTRY)
export const DEAL_TYPE = { BUY: 0, SELL: 1, BALANCE: 2, BUY_CANCELED: 13, SELL_CANCELED: 14 } as const;
export const DEAL_ENTRY = { IN: 0, OUT: 1, INOUT: 2, OUT_BY: 3 } as const;

/** FNV-1a 32-bit — stable small ids for names. */
export function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

/** Local account id for an MT5 account, kept far away from cTrader ids. */
export const mt5AccountId = (accountKey: string) => 4_000_000_000_000 + fnv1a(accountKey);
export const mt5SymbolId = (symbol: string) => fnv1a(symbol);

export function isTradeDeal(d: Mt5Deal): boolean {
  return d.type === DEAL_TYPE.BUY || d.type === DEAL_TYPE.SELL;
}

/** Volume in cents of units (the app's convention): lots × contract size × 100. */
export function volumeCents(d: Mt5Deal): number {
  const units = d.contractSize && d.contractSize > 0 ? d.volume * d.contractSize : d.volume;
  return Math.round(units * 100);
}

/**
 * An MT5 trade deal → the app's RawDeal. Exit deals (OUT, OUT_BY, INOUT) carry a
 * closePositionDetail so the trade builder can see closed volume and exit price; the money that
 * counts for P&L is in `realized`, summed over every deal of the position.
 */
export function toRawDeal(accountId: number, d: Mt5Deal): RawDeal {
  const cents = volumeCents(d);
  const exit = d.entry === DEAL_ENTRY.OUT || d.entry === DEAL_ENTRY.OUT_BY || d.entry === DEAL_ENTRY.INOUT;
  return {
    key: `${accountId}:${d.ticket}`,
    accountId,
    dealId: d.ticket,
    orderId: d.order ?? 0,
    positionId: d.position,
    volume: cents,
    filledVolume: cents,
    symbolId: mt5SymbolId(d.symbol),
    createTimestamp: d.timeUtcMsc,
    executionTimestamp: d.timeUtcMsc,
    executionPrice: d.price ?? undefined,
    tradeSide: d.type === DEAL_TYPE.BUY ? 1 : 2,
    dealStatus: 2, // filled
    commission: d.commissionU,
    moneyDigits: d.moneyDigits,
    comment: d.comment ?? undefined,
    realized: { profit: d.profitU, swap: d.swapU, commission: d.commissionU, fee: d.feeU },
    closePositionDetail: exit
      ? { entryPrice: 0, grossProfit: d.profitU, swap: d.swapU, commission: d.commissionU, balance: 0, closedVolume: cents, moneyDigits: d.moneyDigits, pnlConversionFee: d.feeU }
      : undefined,
  };
}

/**
 * Non-trade deals (balance, credit, charges, interest, …) → cash flows: never trade P&L.
 * Deposits/withdrawals map to 0/1 like cTrader; other kinds keep `100 + DEAL_TYPE`.
 */
export function toCashFlow(accountId: number, d: Mt5Deal): CashFlow {
  const delta = d.profitU + d.swapU + d.commissionU + d.feeU;
  return {
    key: `${accountId}:${d.ticket}`,
    accountId,
    id: d.ticket,
    type: d.type === DEAL_TYPE.BALANCE ? (delta >= 0 ? 0 : 1) : 100 + d.type,
    deltaU: delta,
    balanceU: 0,
    moneyDigits: d.moneyDigits,
    time: d.timeUtcMsc,
    note: d.comment ?? undefined,
  };
}

export function toAccount(a: Mt5AccountInfo, existing?: Account): Account {
  return {
    ...existing,
    id: mt5AccountId(`${a.server}:${a.login}`),
    traderLogin: a.login,
    broker: a.company || a.server,
    environment: 'mt5',
    currency: a.currency,
    moneyDigits: a.currencyDigits,
    firstSyncDone: true,
    enabled: existing?.enabled ?? true,
  };
}
