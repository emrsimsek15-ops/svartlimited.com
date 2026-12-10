/**
 * Da Vinci API — Cloudflare Worker.
 *
 *   GET  /api/health              → { ok: true }                       (no auth)
 *   POST /api/mt5/deals           → ingest deals from the MT5 EA       (X-Api-Key: INGEST_KEY)
 *   GET  /api/mt5/deals?after=SEQ → deals for the Da Vinci app         (X-Api-Key: READ_KEY)
 *
 * Duplicates are rejected by the database: UNIQUE(account_key, ticket) + ON CONFLICT DO NOTHING,
 * so the EA can safely re-send overlapping windows after a restart or a failed request.
 */
import { MAX_BODY_BYTES, ValidationError, parseIngest, toUnits, type IngestBody } from './validate';

// --- Minimal D1 surface (matches Cloudflare's D1Database; also implemented by the test adapter) ---
export interface D1Result<T = unknown> {
  results: T[];
  meta: { changes: number };
}
export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  run(): Promise<D1Result>;
  all<T = unknown>(): Promise<D1Result<T>>;
}
export interface D1Database {
  prepare(sql: string): D1PreparedStatement;
  batch(statements: D1PreparedStatement[]): Promise<D1Result[]>;
}

export interface Env {
  DB: D1Database;
  /** Secret: key the MT5 EA sends. Write-only. */
  INGEST_KEY: string;
  /** Secret: key the Da Vinci app sends. Read-only. */
  READ_KEY: string;
  /** Comma-separated origins allowed to read from a browser, e.g. "https://svartlimited.com". */
  ALLOWED_ORIGINS?: string;
}

const READ_PAGE_MAX = 1000;

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const cors = corsHeaders(req, env);
    try {
      if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
      if (url.pathname === '/api/health' && req.method === 'GET') return json({ ok: true }, 200, cors);
      if (url.pathname === '/api/mt5/deals') {
        if (req.method === 'POST') return await ingest(req, env);
        if (req.method === 'GET') return await read(req, url, env, cors);
        return json({ error: 'method_not_allowed' }, 405, { ...cors, Allow: 'GET, POST, OPTIONS' });
      }
      return json({ error: 'not_found' }, 404, cors);
    } catch (e) {
      if (e instanceof ValidationError) return json({ error: 'invalid_request', detail: e.message }, 400, cors);
      console.error(e);
      return json({ error: 'internal_error' }, 500, cors);
    }
  },
};

// --- POST: ingest from the EA ---------------------------------------------------------------
async function ingest(req: Request, env: Env): Promise<Response> {
  if (!authorized(req, env.INGEST_KEY)) return json({ error: 'unauthorized' }, 401);
  const len = Number(req.headers.get('content-length') ?? 0);
  if (len > MAX_BODY_BYTES) return json({ error: 'payload_too_large' }, 413);
  const text = await req.text();
  if (text.length > MAX_BODY_BYTES) return json({ error: 'payload_too_large' }, 413);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ValidationError('body is not valid JSON');
  }
  const body = parseIngest(raw);
  const result = await store(env.DB, body, Date.now());
  return json(result, 200);
}

export interface IngestResult {
  received: number;
  inserted: number;
  duplicates: number;
  /** Highest DEAL_TIME_MSC in this request (trade-server time) — the EA's new watermark. */
  maxTimeMsc: number | null;
}

export async function store(db: D1Database, b: IngestBody, now: number): Promise<IngestResult> {
  const a = b.account;
  const key = `${a.server}:${a.login}`;
  const d = a.currencyDigits;
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO mt5_accounts (account_key, login, server, company, currency, currency_digits, trade_mode, margin_mode, utc_offset_sec, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(account_key) DO UPDATE SET company = excluded.company, currency = excluded.currency, currency_digits = excluded.currency_digits,
           trade_mode = excluded.trade_mode, margin_mode = excluded.margin_mode, utc_offset_sec = excluded.utc_offset_sec, updated_at = excluded.updated_at`,
      )
      .bind(key, a.login, a.server, a.company ?? null, a.currency, d, a.tradeMode ?? null, a.marginMode ?? null, b.utcOffsetSec, now),
  ];
  const insert = db.prepare(
    `INSERT INTO mt5_deals (account_key, ticket, order_ticket, position_id, time_msc, time_utc_msc, type, entry, reason, magic, symbol, volume, contract_size, price,
       money_digits, profit_u, swap_u, commission_u, fee_u, comment, received_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(account_key, ticket) DO NOTHING`,
  );
  for (const x of b.deals) {
    stmts.push(
      insert.bind(
        key, x.ticket, x.order ?? null, x.position, x.timeMsc, x.timeMsc - b.utcOffsetSec * 1000, x.type, x.entry, x.reason ?? null, x.magic ?? null, x.symbol,
        x.volume, x.contractSize ?? null, x.price ?? null, d, toUnits(x.profit, d), toUnits(x.swap, d), toUnits(x.commission, d), toUnits(x.fee, d), x.comment ?? null, now,
      ),
    );
  }
  const results = await db.batch(stmts); // one transaction: all or nothing
  const inserted = results.slice(1).reduce((s, r) => s + (r.meta.changes > 0 ? 1 : 0), 0);
  const maxTimeMsc = b.deals.length ? Math.max(...b.deals.map((x) => x.timeMsc)) : null;
  return { received: b.deals.length, inserted, duplicates: b.deals.length - inserted, maxTimeMsc };
}

// --- GET: read for the app --------------------------------------------------------------------
async function read(req: Request, url: URL, env: Env, cors: Record<string, string>): Promise<Response> {
  if (!authorized(req, env.READ_KEY)) return json({ error: 'unauthorized' }, 401, cors);
  const after = Number(url.searchParams.get('after') ?? 0);
  const limit = Math.min(READ_PAGE_MAX, Math.max(1, Number(url.searchParams.get('limit') ?? READ_PAGE_MAX)));
  if (!Number.isSafeInteger(after) || after < 0 || !Number.isFinite(limit)) throw new ValidationError('after/limit must be non-negative integers');
  const deals = await env.DB.prepare(
    `SELECT seq, account_key AS accountKey, ticket, order_ticket AS "order", position_id AS position, time_msc AS timeMsc, time_utc_msc AS timeUtcMsc,
       type, entry, reason, magic, symbol, volume, contract_size AS contractSize, price, money_digits AS moneyDigits,
       profit_u AS profitU, swap_u AS swapU, commission_u AS commissionU, fee_u AS feeU, comment
     FROM mt5_deals WHERE seq > ? ORDER BY seq LIMIT ?`,
  )
    .bind(after, limit + 1)
    .all<Record<string, unknown> & { seq: number }>();
  const rows = deals.results;
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const accounts = await env.DB.prepare(
    `SELECT account_key AS accountKey, login, server, company, currency, currency_digits AS currencyDigits, trade_mode AS tradeMode,
       margin_mode AS marginMode, utc_offset_sec AS utcOffsetSec, updated_at AS updatedAt FROM mt5_accounts`,
  ).all();
  return json({ deals: page, accounts: accounts.results, next: page.length ? page[page.length - 1]!.seq : after, hasMore }, 200, { ...cors, 'Cache-Control': 'no-store' });
}

// --- helpers -----------------------------------------------------------------------------------
function authorized(req: Request, expected: string | undefined): boolean {
  const got = req.headers.get('x-api-key') ?? '';
  if (!expected || expected.length < 24) return false; // refuse to run with a missing or weak key
  return timingSafeEqual(got, expected);
}

/** Constant-time string comparison (length is not secret). */
export function timingSafeEqual(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

function corsHeaders(req: Request, env: Env): Record<string, string> {
  const origin = req.headers.get('origin');
  const allowed = (env.ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!origin || !allowed.includes(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'X-Api-Key',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers } });
}
