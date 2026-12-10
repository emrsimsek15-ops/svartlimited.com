# DaVinciSync — MT5 Expert Advisor

Sends this MT5 account's completed deals to the Da Vinci API (`../davinci-api`). It **never trades**;
it only reads the account history.

## What it sends

- Every buy/sell deal: **entry and exit**. MT5 books commission on the entry deal as well, so both
  are needed for an exact net P&L. A position's net = Σ (profit + swap + commission + fee) over all
  of its deals.
- Balance operations (deposits, withdrawals, credit, charges…). Da Vinci keeps these separate from
  trade P&L.
- Cancelled deals are skipped.

## How it avoids duplicates and gaps

- The server refuses duplicates by (account, deal ticket).
- The EA keeps a **watermark**: the newest deal time the server confirmed, stored in the terminal
  global variable `DaVinci.wm.<login>` (F3 in MT5). It moves only after the server answers 200.
- Each pass re-sends from `watermark − 10 minutes`, oldest first, in batches. After a restart,
  disconnection or failed request, the next pass picks up where it stopped.
- A pass runs immediately on every new deal (`OnTradeTransaction`) and every `InpTimerSec` seconds.
- First run: sends the last `InpBackfillDays` days. To re-send everything, delete
  `DaVinci.wm.<login>` in F3 and restart the EA. Duplicates are ignored, so this is safe.

## Install

1. In MT5: **File → Open Data Folder → MQL5 → Experts**, copy `DaVinciSync.mq5` there.
2. Open it in **MetaEditor** and press **Compile** (F7).
3. **Tools → Options → Expert Advisors**: tick **Allow WebRequest for listed URL** and add the API
   address, e.g. `https://davinci-api.<subdomain>.workers.dev`.
4. Attach **DaVinciSync** to any one chart (the symbol doesn't matter) and fill in the inputs:
   - `InpEndpoint`: `https://davinci-api.<subdomain>.workers.dev/api/mt5/deals`
   - `InpApiKey`: the `INGEST_KEY`
5. Check the **Experts** tab: it prints `Da Vinci: sent N deal(s) — {...}` after each upload.

The terminal must be running for deals to be sent (a VPS works well). It catches up on its own the
next time it runs.

## Known limits

- MT5 reports deal times in trade-server time. The EA sends the server's current UTC offset. Deals
  backfilled from before a daylight-saving change on the broker's server can show one hour off;
  live deals are exact.
- Netting accounts: a reversal (`DEAL_ENTRY_INOUT`) stays in one trade in Da Vinci.
- Volume uses the symbol's current contract size. If the symbol no longer exists, volume is shown
  in lots.
- Not available in the Strategy Tester (MT5 does not allow WebRequest there).
