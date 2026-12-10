//+------------------------------------------------------------------+
//|                                                 DaVinciSync.mq5 |
//|  Sends this account's completed deals to the Da Vinci API so    |
//|  they appear in the Da Vinci trade journal.                     |
//|                                                                  |
//|  - Sends entry AND exit deals: MT5 books commission on the entry |
//|    deal too, so both are needed for an exact net P&L.            |
//|  - Sends balance operations (deposits, withdrawals, charges).    |
//|  - Never trades; it only reads history.                          |
//|  - Duplicates are blocked by the server (account + deal ticket), |
//|    so after a restart or a failed request it simply re-sends     |
//|    from its last confirmed point with a small overlap.           |
//|                                                                  |
//|  Setup: Tools > Options > Expert Advisors >                      |
//|         "Allow WebRequest for listed URL" > add the API address  |
//|         (e.g. https://davinci-api.<name>.workers.dev).           |
//+------------------------------------------------------------------+
#property copyright "Svart Limited"
#property link      "https://svartlimited.com/davinci/"
#property version   "1.00"
#property description "Sends completed deals to the Da Vinci journal (read-only, never trades)."

//--- inputs
input string InpEndpoint     = "https://davinci-api.YOUR-NAME.workers.dev/api/mt5/deals"; // API endpoint
input string InpApiKey       = "";   // Ingest API key (INGEST_KEY)
input int    InpBackfillDays = 90;   // First run: send this many days of history
input int    InpTimerSec     = 30;   // Retry / poll interval, seconds
input int    InpBatchSize    = 200;  // Deals per request (max 500)

//--- constants
#define DV_OVERLAP_MS   600000       // re-send the last 10 minutes on every pass (server ignores duplicates)
#define DV_TIMEOUT_MS   15000        // WebRequest timeout

//--- one collected deal
struct DvDeal
  {
   ulong             ticket;
   long              time_msc;
  };

//--- state
string   g_wmName = "";              // terminal global variable holding the watermark
long     g_watermark = 0;            // highest DEAL_TIME_MSC the server has confirmed
bool     g_busy = false;
string   g_lastError = "";
datetime g_lastErrorAt = 0;

//+------------------------------------------------------------------+
int OnInit()
  {
   if(MQLInfoInteger(MQL_TESTER))
     {
      Print("Da Vinci: WebRequest is not available in the Strategy Tester; the EA does nothing here.");
      return(INIT_SUCCEEDED);
     }
   if(StringLen(InpApiKey) < 24)
     {
      Alert("Da Vinci: enter the ingest API key (InpApiKey) in the EA inputs.");
      return(INIT_PARAMETERS_INCORRECT);
     }
   if(StringFind(InpEndpoint, "https://") != 0 || StringFind(InpEndpoint, "YOUR-NAME") >= 0)
     {
      Alert("Da Vinci: set InpEndpoint to your API address (https://…/api/mt5/deals).");
      return(INIT_PARAMETERS_INCORRECT);
     }
   if(InpBatchSize < 1 || InpBatchSize > 500 || InpTimerSec < 5 || InpBackfillDays < 1)
     {
      Alert("Da Vinci: check inputs (batch 1–500, timer ≥ 5 s, backfill ≥ 1 day).");
      return(INIT_PARAMETERS_INCORRECT);
     }

   g_wmName = "DaVinci.wm." + IntegerToString(AccountInfoInteger(ACCOUNT_LOGIN));
   if(GlobalVariableCheck(g_wmName))
      g_watermark = (long)GlobalVariableGet(g_wmName);   // ms since 1970 fit exactly in a double

   EventSetTimer(InpTimerSec);
   Flush();
   return(INIT_SUCCEEDED);
  }

//+------------------------------------------------------------------+
void OnDeinit(const int reason)
  {
   EventKillTimer();
  }

//+------------------------------------------------------------------+
void OnTimer()
  {
   Flush();
  }

//+------------------------------------------------------------------+
//| Send right away when a new deal appears (the timer is the backup)|
//+------------------------------------------------------------------+
void OnTradeTransaction(const MqlTradeTransaction &trans,
                        const MqlTradeRequest &request,
                        const MqlTradeResult &result)
  {
   if(trans.type == TRADE_TRANSACTION_DEAL_ADD)
      Flush();
  }

//+------------------------------------------------------------------+
//| Collect deals newer than (watermark − overlap) and POST them in  |
//| batches, oldest first. The watermark only moves after the server |
//| confirms a batch, so nothing is skipped if a request fails.      |
//+------------------------------------------------------------------+
void Flush()
  {
   if(g_busy || MQLInfoInteger(MQL_TESTER))
      return;
   g_busy = true;

   long fromMsc = (g_watermark > 0)
                  ? g_watermark - DV_OVERLAP_MS
                  : ((long)TimeCurrent() - (long)InpBackfillDays * 86400) * 1000;
   if(fromMsc < 0)
      fromMsc = 0;

   // HistorySelect works in seconds; widen by one second each side, filter precisely by ms below.
   if(!HistorySelect((datetime)(fromMsc / 1000 - 1), TimeCurrent() + 86400))
     {
      ReportError("HistorySelect failed, error " + IntegerToString(GetLastError()));
      g_busy = false;
      return;
     }

   DvDeal deals[];
   int total = HistoryDealsTotal();
   ArrayResize(deals, 0, total);
   for(int i = 0; i < total; i++)
     {
      ulong ticket = HistoryDealGetTicket(i);
      if(ticket == 0)
         continue;
      long t = HistoryDealGetInteger(ticket, DEAL_TIME_MSC);
      if(t < fromMsc)
         continue;
      long type = HistoryDealGetInteger(ticket, DEAL_TYPE);
      if(type == DEAL_TYPE_BUY_CANCELED || type == DEAL_TYPE_SELL_CANCELED)
         continue;
      int n = ArraySize(deals);
      ArrayResize(deals, n + 1, total);
      deals[n].ticket = ticket;
      deals[n].time_msc = t;
     }
   SortByTime(deals);

   int count = ArraySize(deals);
   for(int start = 0; start < count; start += InpBatchSize)
     {
      int end = MathMin(start + InpBatchSize, count);
      if(!SendBatch(deals, start, end))
         break;                              // retry from the watermark on the next timer tick
      long newWm = deals[end - 1].time_msc;
      if(newWm > g_watermark)
        {
         g_watermark = newWm;
         GlobalVariableSet(g_wmName, (double)g_watermark);
        }
     }
   g_busy = false;
  }

//+------------------------------------------------------------------+
bool SendBatch(DvDeal &deals[], int start, int end)
  {
   int currencyDigits = (int)AccountInfoInteger(ACCOUNT_CURRENCY_DIGITS);
   string body = "{\"account\":{"
                 + "\"login\":" + IntegerToString(AccountInfoInteger(ACCOUNT_LOGIN))
                 + ",\"server\":" + JsonString(AccountInfoString(ACCOUNT_SERVER))
                 + ",\"company\":" + JsonString(AccountInfoString(ACCOUNT_COMPANY))
                 + ",\"currency\":" + JsonString(AccountInfoString(ACCOUNT_CURRENCY))
                 + ",\"currencyDigits\":" + IntegerToString(currencyDigits)
                 + ",\"tradeMode\":" + IntegerToString(AccountInfoInteger(ACCOUNT_TRADE_MODE))
                 + ",\"marginMode\":" + IntegerToString(AccountInfoInteger(ACCOUNT_MARGIN_MODE))
                 + "},\"utcOffsetSec\":" + IntegerToString(ServerUtcOffsetSec())
                 + ",\"deals\":[";
   for(int i = start; i < end; i++)
     {
      if(i > start)
         body += ",";
      body += DealJson(deals[i].ticket, currencyDigits);
     }
   body += "]}";

   uchar data[];
   int len = StringToCharArray(body, data, 0, WHOLE_ARRAY, CP_UTF8);
   ArrayResize(data, len - 1);               // drop the terminating zero

   uchar response[];
   string responseHeaders;
   string headers = "Content-Type: application/json\r\nX-Api-Key: " + InpApiKey + "\r\n";
   ResetLastError();
   int status = WebRequest("POST", InpEndpoint, headers, DV_TIMEOUT_MS, data, response, responseHeaders);
   if(status == -1)
     {
      int err = GetLastError();
      if(err == 4014)
         ReportError("WebRequest is not allowed for this URL. Add it in Tools > Options > Expert Advisors > Allow WebRequest for listed URL.");
      else
         ReportError("WebRequest failed, error " + IntegerToString(err));
      return(false);
     }
   string reply = CharArrayToString(response, 0, WHOLE_ARRAY, CP_UTF8);
   if(status == 401)
     {
      ReportError("API key rejected (401). Check InpApiKey.");
      return(false);
     }
   if(status != 200)
     {
      ReportError("Server answered " + IntegerToString(status) + ": " + StringSubstr(reply, 0, 300));
      return(false);
     }
   if(end - start > 0)
      PrintFormat("Da Vinci: sent %d deal(s) — %s", end - start, reply);
   g_lastError = "";
   return(true);
  }

//+------------------------------------------------------------------+
string DealJson(ulong ticket, int currencyDigits)
  {
   string symbol = HistoryDealGetString(ticket, DEAL_SYMBOL);
   int    priceDigits = 5;
   double contractSize = 0.0;
   if(symbol != "")
     {
      priceDigits = (int)SymbolInfoInteger(symbol, SYMBOL_DIGITS);
      contractSize = SymbolInfoDouble(symbol, SYMBOL_TRADE_CONTRACT_SIZE);
     }
   string s = "{\"ticket\":" + IntegerToString((long)ticket)
              + ",\"order\":" + IntegerToString(HistoryDealGetInteger(ticket, DEAL_ORDER))
              + ",\"position\":" + IntegerToString(HistoryDealGetInteger(ticket, DEAL_POSITION_ID))
              + ",\"timeMsc\":" + IntegerToString(HistoryDealGetInteger(ticket, DEAL_TIME_MSC))
              + ",\"type\":" + IntegerToString(HistoryDealGetInteger(ticket, DEAL_TYPE))
              + ",\"entry\":" + IntegerToString(HistoryDealGetInteger(ticket, DEAL_ENTRY))
              + ",\"reason\":" + IntegerToString(HistoryDealGetInteger(ticket, DEAL_REASON))
              + ",\"magic\":" + IntegerToString(HistoryDealGetInteger(ticket, DEAL_MAGIC))
              + ",\"symbol\":" + JsonString(symbol)
              + ",\"volume\":" + JsonNumber(HistoryDealGetDouble(ticket, DEAL_VOLUME), 8)
              + ",\"contractSize\":" + JsonNumber(contractSize, 8)
              + ",\"price\":" + JsonNumber(HistoryDealGetDouble(ticket, DEAL_PRICE), priceDigits)
              + ",\"profit\":" + JsonNumber(HistoryDealGetDouble(ticket, DEAL_PROFIT), currencyDigits)
              + ",\"swap\":" + JsonNumber(HistoryDealGetDouble(ticket, DEAL_SWAP), currencyDigits)
              + ",\"commission\":" + JsonNumber(HistoryDealGetDouble(ticket, DEAL_COMMISSION), currencyDigits)
              + ",\"fee\":" + JsonNumber(HistoryDealGetDouble(ticket, DEAL_FEE), currencyDigits)
              + ",\"comment\":" + JsonString(HistoryDealGetString(ticket, DEAL_COMMENT))
              + "}";
   return(s);
  }

//+------------------------------------------------------------------+
//| Trade-server time minus UTC, rounded to 15 minutes. Deal times   |
//| are in server time; the server converts them to UTC with this.   |
//+------------------------------------------------------------------+
long ServerUtcOffsetSec()
  {
   long diff = (long)TimeTradeServer() - (long)TimeGMT();
   return((long)MathRound(diff / 900.0) * 900);
  }

//+------------------------------------------------------------------+
string JsonNumber(double v, int digits)
  {
   if(!MathIsValidNumber(v))
      return("0");
   string s = DoubleToString(v, digits);
   if(StringFind(s, ".") >= 0)
     {
      // trim trailing zeros and a trailing dot: 0.10000000 -> 0.1
      int n = StringLen(s);
      while(n > 0 && StringGetCharacter(s, n - 1) == '0')
         n--;
      if(n > 0 && StringGetCharacter(s, n - 1) == '.')
         n--;
      s = StringSubstr(s, 0, n);
     }
   if(s == "-0")
      s = "0";
   return(s);
  }

//+------------------------------------------------------------------+
string JsonString(string v)
  {
   string out = "\"";
   int n = StringLen(v);
   for(int i = 0; i < n; i++)
     {
      ushort c = StringGetCharacter(v, i);
      if(c == '"')
         out += "\\\"";
      else
         if(c == '\\')
            out += "\\\\";
         else
            if(c < 0x20)
               out += StringFormat("\\u%04x", c);
            else
               out += ShortToString(c);
     }
   return(out + "\"");
  }

//+------------------------------------------------------------------+
//| Insertion sort by time, then ticket (history is nearly sorted).  |
//+------------------------------------------------------------------+
void SortByTime(DvDeal &a[])
  {
   int n = ArraySize(a);
   for(int i = 1; i < n; i++)
     {
      DvDeal x = a[i];
      int j = i - 1;
      while(j >= 0 && (a[j].time_msc > x.time_msc || (a[j].time_msc == x.time_msc && a[j].ticket > x.ticket)))
        {
         a[j + 1] = a[j];
         j--;
        }
      a[j + 1] = x;
     }
  }

//+------------------------------------------------------------------+
//| Log each distinct error, and the same error at most every 10 min |
//+------------------------------------------------------------------+
void ReportError(string msg)
  {
   if(msg != g_lastError || TimeLocal() - g_lastErrorAt > 600)
     {
      Print("Da Vinci: ", msg);
      g_lastError = msg;
      g_lastErrorAt = TimeLocal();
     }
  }
//+------------------------------------------------------------------+
