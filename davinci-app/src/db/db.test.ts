import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { describe, expect, it } from 'vitest';
import { DaVinciDB } from './db';

describe('schema upgrade', () => {
  it('v1 → v2 adds mt5Deals and keeps existing data', async () => {
    const v1 = new Dexie('upgrade-test');
    v1.version(1).stores({ accounts: 'id', deals: 'key, accountId, [accountId+positionId], executionTimestamp', trades: 'key, accountId, closeTime, openTime, symbol, status', cashflows: 'key, accountId, time', symbols: 'key, accountId', journal: 'id, kind', kv: 'key' });
    await v1.table('journal').put({ id: 'day:2026-12-01', kind: 'day', ref: '2026-12-01', note: 'kept', tags: [], mistakes: [], updatedAt: 1 });
    await v1.table('trades').put({ key: '1:1', accountId: 1, closeTime: 5, openTime: 1, symbol: 'EURUSD', status: 'closed' });
    v1.close();

    const db = new DaVinciDB('upgrade-test');
    await db.open();
    expect(db.verno).toBe(2);
    expect((await db.journal.get('day:2026-12-01'))!.note).toBe('kept');
    expect(await db.trades.count()).toBe(1);
    expect(await db.mt5Deals.count()).toBe(0);
    db.close();
  });
});
