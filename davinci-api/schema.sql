-- Da Vinci API — Cloudflare D1 schema.
-- Apply: npx wrangler d1 execute davinci --remote --file=schema.sql

-- One row per MetaTrader 5 account (trade server + login).
CREATE TABLE IF NOT EXISTS mt5_accounts (
  account_key     TEXT PRIMARY KEY,          -- "<server>:<login>"
  login           INTEGER NOT NULL,
  server          TEXT    NOT NULL,
  company         TEXT,
  currency        TEXT    NOT NULL,
  currency_digits INTEGER NOT NULL,
  trade_mode      INTEGER,                   -- ACCOUNT_TRADE_MODE: 0 demo, 1 contest, 2 real
  margin_mode     INTEGER,                   -- ACCOUNT_MARGIN_MODE: 0 netting, 1 exchange, 2 hedging
  utc_offset_sec  INTEGER NOT NULL,          -- trade-server time minus UTC, as last reported by the EA
  updated_at      INTEGER NOT NULL
);

-- One row per MT5 deal. UNIQUE(account_key, ticket) is what makes ingestion idempotent:
-- re-sending a deal is a no-op (INSERT … ON CONFLICT DO NOTHING).
CREATE TABLE IF NOT EXISTS mt5_deals (
  seq            INTEGER PRIMARY KEY AUTOINCREMENT, -- monotonic cursor for readers
  account_key    TEXT    NOT NULL REFERENCES mt5_accounts(account_key),
  ticket         INTEGER NOT NULL,
  order_ticket   INTEGER,
  position_id    INTEGER NOT NULL,
  time_msc       INTEGER NOT NULL,            -- DEAL_TIME_MSC (trade-server time)
  time_utc_msc   INTEGER NOT NULL,            -- time_msc − utc_offset_sec at ingestion
  type           INTEGER NOT NULL,            -- DEAL_TYPE
  entry          INTEGER NOT NULL,            -- DEAL_ENTRY
  reason         INTEGER,
  magic          INTEGER,
  symbol         TEXT    NOT NULL,
  volume         REAL    NOT NULL,            -- lots
  contract_size  REAL,
  price          REAL,
  money_digits   INTEGER NOT NULL,
  profit_u       INTEGER NOT NULL,            -- money fields: integer units × 10^money_digits
  swap_u         INTEGER NOT NULL,
  commission_u   INTEGER NOT NULL,
  fee_u          INTEGER NOT NULL,
  comment        TEXT,
  received_at    INTEGER NOT NULL,
  UNIQUE (account_key, ticket)
);

CREATE INDEX IF NOT EXISTS mt5_deals_account_time ON mt5_deals (account_key, time_msc);
