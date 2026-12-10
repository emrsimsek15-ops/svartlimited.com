import Dexie, { type Table } from 'dexie';
import type { Account, CashFlow, JournalEntry, RawDeal, Trade } from '../lib/types';
import type { Mt5Deal } from '../mt5/map';

export interface SymbolRow {
  key: string; // `${accountId}:${symbolId}`
  accountId: number;
  symbolId: number;
  name: string;
}

export interface KV {
  key: string;
  value: unknown;
}

export interface AccountRow extends Account {
  openPositionIds?: number[];
}

export class DaVinciDB extends Dexie {
  accounts!: Table<AccountRow, number>;
  deals!: Table<RawDeal, string>;
  trades!: Table<Trade, string>;
  cashflows!: Table<CashFlow, string>;
  symbols!: Table<SymbolRow, string>;
  journal!: Table<JournalEntry, string>;
  kv!: Table<KV, string>;
  mt5Deals!: Table<Mt5Deal, string>;

  constructor(name = 'davinci') {
    super(name);
    this.version(1).stores({
      accounts: 'id',
      deals: 'key, accountId, [accountId+positionId], executionTimestamp',
      trades: 'key, accountId, closeTime, openTime, symbol, status',
      cashflows: 'key, accountId, time',
      symbols: 'key, accountId',
      journal: 'id, kind',
      kv: 'key',
    });
    // v2: raw MetaTrader 5 deals. Existing data is kept; Dexie adds the table on upgrade.
    this.version(2).stores({
      mt5Deals: 'key, accountKey, [accountKey+position], timeUtcMsc',
    });
  }
}

export const db = new DaVinciDB();
