import { db } from '../db/db';
import { rebuildPositions, saveSymbols, upsertCashFlows } from '../db/repo';
import { mt5AccountId, isTradeDeal, mt5SymbolId, toAccount, toCashFlow, toRawDeal, DEAL_TYPE, type ApiAccount, type ApiDeal } from './map';

export interface Mt5Config {
  apiUrl: string; // e.g. https://davinci-api.name.workers.dev
  readKey: string;
}

export class Mt5Error extends Error {
  constructor(public code: string) {
    super(code);
  }
}

export async function getMt5Config(): Promise<Mt5Config | null> {
  const c = (await db.kv.get('mt5.config'))?.value as Mt5Config | undefined;
  return c?.apiUrl && c.readKey ? c : null;
}

export async function saveMt5Config(c: Mt5Config) {
  await db.kv.put({ key: 'mt5.config', value: { apiUrl: normalizeBase(c.apiUrl), readKey: c.readKey.trim() } });
}

export async function clearMt5Config() {
  await db.kv.bulkDelete(['mt5.config', 'mt5.cursor']);
}

/** Accepts the bare host, a trailing slash, or the full …/api/mt5/deals address. */
export function normalizeBase(url: string): string {
  return url.trim().replace(/\/+$/, '').replace(/\/api\/mt5\/deals$/, '').replace(/\/api$/, '');
}

async function getJson(url: string, key?: string): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetch(url, { headers: key ? { 'X-Api-Key': key } : {}, cache: 'no-store' });
  } catch {
    throw new Mt5Error('MT5_NETWORK');
  }
  if (res.status === 401) throw new Mt5Error('MT5_UNAUTHORIZED');
  if (!res.ok) throw new Mt5Error(`MT5_HTTP_${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

/** Health check plus an authorized read, for the Settings "test" button. */
export async function testMt5(c: Mt5Config): Promise<void> {
  const base = normalizeBase(c.apiUrl);
  await getJson(`${base}/api/health`);
  await getJson(`${base}/api/mt5/deals?after=0&limit=1`, c.readKey.trim());
}

/**
 * Pull new deals (by server sequence number) and store them like any other deals: upsert by
 * (account, ticket), rebuild only the touched positions. Returns the number of deals received.
 */
export async function syncMt5(onProgress?: (n: number) => void): Promise<number> {
  const cfg = await getMt5Config();
  if (!cfg) return 0;
  let after = Number((await db.kv.get('mt5.cursor'))?.value ?? 0);
  let received = 0;
  for (;;) {
    const page = (await getJson(`${cfg.apiUrl}/api/mt5/deals?after=${after}&limit=1000`, cfg.readKey)) as unknown as { deals: ApiDeal[]; accounts: ApiAccount[]; next: number; hasMore: boolean };
    for (const a of page.accounts) {
      const id = mt5AccountId(a.accountKey);
      await db.accounts.put(toAccount(a, await db.accounts.get(id)));
    }
    const byAccount = new Map<string, ApiDeal[]>();
    for (const d of page.deals) {
      let list = byAccount.get(d.accountKey);
      if (!list) byAccount.set(d.accountKey, (list = []));
      list.push(d);
    }
    for (const [key, deals] of byAccount) {
      const id = mt5AccountId(key);
      const trades = deals.filter(isTradeDeal);
      const other = deals.filter((d) => !isTradeDeal(d) && d.type !== DEAL_TYPE.BUY_CANCELED && d.type !== DEAL_TYPE.SELL_CANCELED);
      await saveSymbols(id, [...new Set(trades.map((d) => d.symbol))].map((name) => ({ symbolId: mt5SymbolId(name), name })));
      await db.deals.bulkPut(trades.map((d) => toRawDeal(id, d)));
      await upsertCashFlows(other.map((d) => toCashFlow(id, d)));
      await rebuildPositions(id, [...new Set(trades.map((d) => d.position))]);
      const latest = Math.max(...deals.map((d) => d.timeUtcMsc));
      const acc = await db.accounts.get(id);
      await db.accounts.update(id, { lastSyncedAt: Date.now(), syncCursor: Math.max(acc?.syncCursor ?? 0, latest) });
    }
    // Mark every MT5 account as synced, even when there was nothing new.
    for (const a of page.accounts) await db.accounts.update(mt5AccountId(a.accountKey), { lastSyncedAt: Date.now() });
    received += page.deals.length;
    onProgress?.(received);
    after = page.next;
    await db.kv.put({ key: 'mt5.cursor', value: after }); // only after the page is stored
    if (!page.hasMore) break;
  }
  return received;
}
