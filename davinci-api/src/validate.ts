/** Request validation for POST /api/mt5/deals. Pure functions, no I/O. */

export const MAX_DEALS_PER_REQUEST = 500;
export const MAX_BODY_BYTES = 1_000_000;

export interface AccountIn {
  login: number;
  server: string;
  company?: string;
  currency: string;
  currencyDigits: number;
  tradeMode?: number;
  marginMode?: number;
}

export interface DealIn {
  ticket: number;
  order?: number;
  position: number;
  timeMsc: number;
  type: number;
  entry: number;
  reason?: number;
  magic?: number;
  symbol: string;
  volume: number;
  contractSize?: number;
  price?: number;
  profit: number;
  swap: number;
  commission: number;
  fee: number;
  comment?: string;
}

export interface IngestBody {
  account: AccountIn;
  utcOffsetSec: number;
  deals: DealIn[];
}

export class ValidationError extends Error {}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function int(o: Record<string, unknown>, k: string, path: string, opts: { required?: boolean; min?: number; max?: number } = {}): number | undefined {
  const v = o[k];
  if (v === undefined || v === null) {
    if (opts.required) throw new ValidationError(`${path}.${k} is required`);
    return undefined;
  }
  if (typeof v !== 'number' || !Number.isSafeInteger(v)) throw new ValidationError(`${path}.${k} must be an integer`);
  if (opts.min !== undefined && v < opts.min) throw new ValidationError(`${path}.${k} must be ≥ ${opts.min}`);
  if (opts.max !== undefined && v > opts.max) throw new ValidationError(`${path}.${k} must be ≤ ${opts.max}`);
  return v;
}

function num(o: Record<string, unknown>, k: string, path: string, required = false): number | undefined {
  const v = o[k];
  if (v === undefined || v === null) {
    if (required) throw new ValidationError(`${path}.${k} is required`);
    return undefined;
  }
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new ValidationError(`${path}.${k} must be a finite number`);
  return v;
}

function str(o: Record<string, unknown>, k: string, path: string, opts: { required?: boolean; max?: number } = {}): string | undefined {
  const v = o[k];
  if (v === undefined || v === null || v === '') {
    if (opts.required) throw new ValidationError(`${path}.${k} is required`);
    return undefined;
  }
  if (typeof v !== 'string') throw new ValidationError(`${path}.${k} must be a string`);
  if (v.length > (opts.max ?? 256)) throw new ValidationError(`${path}.${k} is too long`);
  return v;
}

export function parseIngest(body: unknown): IngestBody {
  if (!isObj(body)) throw new ValidationError('body must be a JSON object');
  if (!isObj(body.account)) throw new ValidationError('account is required');
  const a = body.account;
  const account: AccountIn = {
    login: int(a, 'login', 'account', { required: true, min: 1 })!,
    server: str(a, 'server', 'account', { required: true, max: 128 })!,
    company: str(a, 'company', 'account', { max: 128 }),
    currency: str(a, 'currency', 'account', { required: true, max: 16 })!,
    currencyDigits: int(a, 'currencyDigits', 'account', { required: true, min: 0, max: 8 })!,
    tradeMode: int(a, 'tradeMode', 'account', { min: 0, max: 10 }),
    marginMode: int(a, 'marginMode', 'account', { min: 0, max: 10 }),
  };
  const utcOffsetSec = int(body, 'utcOffsetSec', 'body', { required: true, min: -14 * 3600, max: 14 * 3600 })!;
  if (!Array.isArray(body.deals)) throw new ValidationError('deals must be an array');
  if (body.deals.length > MAX_DEALS_PER_REQUEST) throw new ValidationError(`at most ${MAX_DEALS_PER_REQUEST} deals per request`);
  const deals = body.deals.map((raw, i): DealIn => {
    const p = `deals[${i}]`;
    if (!isObj(raw)) throw new ValidationError(`${p} must be an object`);
    return {
      ticket: int(raw, 'ticket', p, { required: true, min: 1 })!,
      order: int(raw, 'order', p, { min: 0 }),
      position: int(raw, 'position', p, { required: true, min: 0 })!,
      timeMsc: int(raw, 'timeMsc', p, { required: true, min: 0 })!,
      type: int(raw, 'type', p, { required: true, min: 0, max: 100 })!,
      entry: int(raw, 'entry', p, { required: true, min: 0, max: 10 })!,
      reason: int(raw, 'reason', p, { min: 0, max: 100 }),
      magic: int(raw, 'magic', p),
      symbol: str(raw, 'symbol', p, { max: 64 }) ?? '',
      volume: num(raw, 'volume', p, true)!,
      contractSize: num(raw, 'contractSize', p),
      price: num(raw, 'price', p),
      profit: num(raw, 'profit', p, true)!,
      swap: num(raw, 'swap', p, true)!,
      commission: num(raw, 'commission', p, true)!,
      fee: num(raw, 'fee', p) ?? 0,
      comment: str(raw, 'comment', p, { max: 256 }),
    };
  });
  return { account, utcOffsetSec, deals };
}

/** Money value (already rounded to `digits` by the EA) → exact integer units. */
export function toUnits(value: number, digits: number): number {
  const u = Math.round(value * 10 ** digits);
  if (!Number.isSafeInteger(u)) throw new ValidationError('amount out of range');
  return u;
}
