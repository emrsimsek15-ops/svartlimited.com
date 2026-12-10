# Da Vinci API (MT5 bridge)

A small Cloudflare Worker + D1 database that sits between the **MT5 EA** and the **Da Vinci app**.
The app itself stays a static site; this service only stores MT5 deals until the app pulls them.

```
MT5 terminal ──POST /api/mt5/deals (X-Api-Key: INGEST_KEY)──▶ Worker ──▶ D1
Da Vinci app ◀──GET  /api/mt5/deals?after=SEQ (X-Api-Key: READ_KEY)──┘
```

- **Duplicates:** `UNIQUE(account_key, ticket)` + `INSERT … ON CONFLICT DO NOTHING`. Re-sending is a
  no-op, so the EA can re-send overlapping windows after a restart or a failed request.
  `account_key` is `<server>:<login>`, so equal tickets on different accounts never collide.
- **Keys:** two secrets. `INGEST_KEY` can only write (EA). `READ_KEY` can only read (app).
  Keys shorter than 24 characters are refused, and comparison is constant-time.
- **Money:** stored as integers × 10^currencyDigits, never floats.
- **Time:** MT5 deal times are trade-server time. The EA reports the server's current UTC offset
  and the Worker stores both the raw time and the UTC time. Deals backfilled from before a
  daylight-saving change on the broker's server can be off by one hour; live deals are exact.
- **Limits:** at most 500 deals and 1 MB per request. The whole request is one transaction.
- **CORS:** only origins in `ALLOWED_ORIGINS` (wrangler.toml) can read from a browser.

## Endpoints

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| GET | `/api/health` | none | `{ "ok": true }` |
| POST | `/api/mt5/deals` | `X-Api-Key: INGEST_KEY` | Ingest. Returns `{ received, inserted, duplicates, maxTimeMsc }` |
| GET | `/api/mt5/deals?after=SEQ&limit=N` | `X-Api-Key: READ_KEY` | Deals with `seq > after` (max 1000), plus accounts. Returns `{ deals, accounts, next, hasMore }` |

POST body:

```json
{
  "account": { "login": 51234567, "server": "Broker-Demo", "company": "Broker Ltd", "currency": "USD",
               "currencyDigits": 2, "tradeMode": 0, "marginMode": 2 },
  "utcOffsetSec": 7200,
  "deals": [
    { "ticket": 1003, "order": 2003, "position": 501, "timeMsc": 1765000000000, "type": 1, "entry": 1,
      "reason": 0, "magic": 0, "symbol": "EURUSD", "volume": 1, "contractSize": 100000, "price": 1.08533,
      "profit": 121, "swap": 0, "commission": -3.5, "fee": 0, "comment": "" }
  ]
}
```

`type` and `entry` are MQL5 `ENUM_DEAL_TYPE` / `ENUM_DEAL_ENTRY` values.

## Deploy (once)

Needs a free Cloudflare account and Node 20+.

```bash
cd davinci-api
npm install
npx wrangler login                       # or set CLOUDFLARE_API_TOKEN
npx wrangler d1 create davinci           # copy the printed database_id into wrangler.toml
npm run db:init                          # creates the tables
# two random keys (keep them; they are not shown again)
openssl rand -base64 33 | tr '+/' '-_'   # → INGEST_KEY (for the EA)
openssl rand -base64 33 | tr '+/' '-_'   # → READ_KEY   (for the app)
npx wrangler secret put INGEST_KEY
npx wrangler secret put READ_KEY
npm run deploy                           # prints https://davinci-api.<subdomain>.workers.dev
```

Then:
1. **MT5:** install `../davinci-mt5/DaVinciSync.mq5` (see that folder's README) with the endpoint
   `https://davinci-api.<subdomain>.workers.dev/api/mt5/deals` and the `INGEST_KEY`.
2. **Da Vinci:** Ayarlar → MetaTrader 5 → API adresi + `READ_KEY` → *Bağlantıyı test et*.

To rotate a key: `npx wrangler secret put INGEST_KEY` (or `READ_KEY`) and update the EA or app.

## Develop / test

```bash
npm test                 # vitest: real SQL on Node's built-in SQLite through a D1 adapter
npx wrangler d1 execute davinci --local --file=schema.sql
npx wrangler dev         # local Worker + local D1; put keys in .dev.vars (git-ignored)
```
