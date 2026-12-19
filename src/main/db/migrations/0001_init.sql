-- Watchlists and portfolios share one table; kind decides behaviour.
CREATE TABLE lists (
  id          INTEGER PRIMARY KEY,
  kind        TEXT    NOT NULL CHECK (kind IN ('watchlist','portfolio')),
  name        TEXT    NOT NULL,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  UNIQUE (kind, name)
);

CREATE TABLE symbols (
  symbol      TEXT PRIMARY KEY,            -- 'AAPL'
  name        TEXT,                        -- 'Apple Inc.'
  exchange    TEXT,
  currency    TEXT NOT NULL DEFAULT 'USD',
  created_at  INTEGER NOT NULL
);

CREATE TABLE list_symbols (
  list_id     INTEGER NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
  symbol      TEXT    NOT NULL REFERENCES symbols(symbol),
  sort_order  INTEGER NOT NULL DEFAULT 0,
  added_at    INTEGER NOT NULL,
  PRIMARY KEY (list_id, symbol)
);

CREATE TABLE transactions (
  id            INTEGER PRIMARY KEY,
  portfolio_id  INTEGER NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
  symbol        TEXT    NOT NULL REFERENCES symbols(symbol),
  side          TEXT    NOT NULL CHECK (side IN ('BUY','SELL')),
  quantity      REAL    NOT NULL CHECK (quantity > 0),
  price         REAL    NOT NULL CHECK (price >= 0),
  fee           REAL    NOT NULL DEFAULT 0 CHECK (fee >= 0),
  executed_at   INTEGER NOT NULL,
  notes         TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX idx_tx_portfolio_time ON transactions(portfolio_id, executed_at);

-- Latest quote per symbol (one row per symbol, upserted).
CREATE TABLE quotes (
  symbol        TEXT PRIMARY KEY REFERENCES symbols(symbol),
  price         REAL    NOT NULL,
  prev_close    REAL,
  change        REAL,
  change_pct    REAL,
  market_time   INTEGER NOT NULL,          -- exchange timestamp of the quote
  provider      TEXT    NOT NULL,          -- 'yahoo' | 'stooq'
  fetched_at    INTEGER NOT NULL
);

-- Historical OHLCV. ts = bar open time (UTC ms). Daily bars: 00:00 UTC of the trading date.
CREATE TABLE candles (
  symbol      TEXT    NOT NULL REFERENCES symbols(symbol),
  interval    TEXT    NOT NULL CHECK (interval IN ('5m','15m','1h','1d','1wk')),
  ts          INTEGER NOT NULL,
  open        REAL    NOT NULL,
  high        REAL    NOT NULL,
  low         REAL    NOT NULL,
  close       REAL    NOT NULL,
  volume      REAL    NOT NULL DEFAULT 0,
  provider    TEXT    NOT NULL,
  PRIMARY KEY (symbol, interval, ts)
) WITHOUT ROWID;

-- Sync bookkeeping per (symbol, dataset) for the "last synced" display and incremental fetches.
CREATE TABLE sync_state (
  symbol          TEXT NOT NULL REFERENCES symbols(symbol),
  dataset         TEXT NOT NULL,           -- 'quote' | 'candles:1d' | 'candles:5m' ...
  last_success_at INTEGER,
  last_attempt_at INTEGER,
  last_error      TEXT,
  PRIMARY KEY (symbol, dataset)
);

CREATE TABLE app_settings (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL                     -- JSON-encoded
);
