# PortfolioApp — Architecture

Status: v1 contract (BUF-1). Owner: Warren. Changes to this file or to `src/shared/**` go through a PR reviewed by Warren.

## 1. Goals and non-negotiables

- **One-time install, zero setup.** User installs one package (`.AppImage` or `.deb`), launches it, and it works. No DB server, no CLI, no service to start.
- **Embedded SQLite** created and migrated automatically on first launch in the OS user-data dir.
- **Offline-first.** Every screen renders from SQLite. Network only *refreshes* the cache. When offline, show an "Offline / Cached Data" badge plus the last-synced timestamp.
- **Linux first** (Ubuntu 22.04+/Linux Mint 21+), with nothing in the code that blocks macOS or Windows later.

## 2. Stack decision: Electron

| Concern | Choice |
|---|---|
| Desktop shell | **Electron** (latest stable) |
| Build tooling | **electron-vite** (main / preload / renderer bundles) |
| Language | **TypeScript** (strict) everywhere |
| UI | **React 18** + React Router + Zustand (UI state) |
| Charts | **TradingView Lightweight Charts** (`lightweight-charts` v4+) |
| SQLite | **better-sqlite3**, synchronous, main process only |
| Packaging | **electron-builder** → `AppImage` + `deb` (later: `dmg`, `nsis`) |
| Tests | **Vitest** (unit/integration), **Playwright for Electron** (E2E) |

**Why Electron over Tauri:** the whole team works in TypeScript. With Tauri the SQLite layer, fetcher, and valuation engine would live in Rust, or behind a plugin bridge that only passes SQL strings around. Electron keeps the backend in TypeScript, and `better-sqlite3` is the most mature embedded SQLite binding for Node. electron-builder rebuilds the native module for the Electron ABI automatically (`npmRebuild`), so users never compile anything. The trade-off is a larger binary (~100 MB). That is acceptable for this product.

### Process model

```
┌──────────────── Renderer (React, sandboxed, no Node) ───────────────┐
│  pages/ components/ charts/   → window.api.*  (typed, from preload)  │
└───────────────────────────────▲──────────────────────────────────────┘
                                │ contextBridge + ipcRenderer.invoke
┌──────────────── Preload (src/preload) ──────────────────────────────┐
│  exposes `api: PortfolioApi` exactly as defined in src/shared/api.ts │
└───────────────────────────────▲──────────────────────────────────────┘
                                │ ipcMain.handle("<ns>:<method>")
┌──────────────── Main (Node) ────────────────────────────────────────┐
│ ipc/  → services/ (lists, transactions, market, valuation)          │
│         db/ (better-sqlite3, migrations)   market/providers/ (yahoo, │
│         stooq)  → SQLite file in app.getPath('userData')            │
└──────────────────────────────────────────────────────────────────────┘
```

Security settings: `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, strict CSP. The renderer never touches SQL or `fetch`es market data directly.

## 3. Repository layout and ownership

```
src/
  main/            Charlie   Electron main, IPC handlers, services
    db/            Charlie   connection, migrations/*.sql, repositories
    market/        Charlie   provider interface, yahoo.ts, stooq.ts, sync scheduler
    valuation/     Charlie   holdings, P&L, portfolio value series (pure functions)
  preload/         Charlie   contextBridge → PortfolioApi
  shared/          Warren*   api.ts (PortfolioApi), types.ts, errors.ts — THE CONTRACT
  renderer/        Michael   React app, pages, components, charts, stores
tests/
  e2e/             Peter     Playwright-Electron specs
  fixtures/        Peter     canned provider responses, seed DBs
docs/qa/           Peter     TEST_PLAN.md, CHECKLIST.md, bug reports
ARCHITECTURE.md    Warren
```
\* Charlie drafts `src/shared/*` in the scaffold PR. After that, any change to it needs its own small PR with Warren's approval and a heads-up to Michael.

Unit tests live next to the code they test (`*.test.ts`) and belong to the code owner.

## 4. Data location and bootstrap

- DB path: `path.join(app.getPath('userData'), 'portfolio.db')`
  (Linux: `~/.config/PortfolioApp/portfolio.db`)
- On `app.whenReady()`: open the DB → `PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;` → run pending migrations in a transaction → seed a default watchlist "My Watchlist" if `lists` is empty → create the window.
- Migrations are numbered files `src/main/db/migrations/NNNN_name.sql`, bundled as assets. `PRAGMA user_version` holds the applied version. Migrations only move forward. Never edit a migration that has been merged.
- If the DB file is corrupt: rename it to `portfolio.db.corrupt-<ts>`, create a fresh DB, and show a one-time notice in the UI (`AppInfo.dbRecovery` is non-null until the UI calls `app.dismissDbRecovery()`).

## 5. SQLite schema (migration `0001_init.sql`)

Conventions: timestamps are **Unix epoch milliseconds UTC** (`INTEGER`). Symbols are stored **uppercase**. Prices and quantities are `REAL` (fractional shares allowed). Money is rounded only for display (2 dp). Engine comparisons use a 1e-9 tolerance.

```sql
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
```

Rules:
- Writes to `quotes` and `candles` are `INSERT ... ON CONFLICT DO UPDATE` (idempotent re-sync).
- Removing a symbol from a list never deletes its `symbols` row, candles, or transactions. Cached data stays.
- Deleting a portfolio cascades to its transactions. The UI must confirm first.
- A SELL that would push the held quantity below 0 at its `executed_at` (replaying in time order) is rejected with `VALIDATION_ERROR`. The same check runs on edit and delete of earlier BUYs.

## 6. Market data providers

```ts
// src/main/market/provider.ts
export interface MarketDataProvider {
  readonly id: 'yahoo' | 'stooq';
  getQuotes(symbols: string[]): Promise<Quote[]>;
  getCandles(symbol: string, interval: Interval, fromMs: number, toMs: number): Promise<Candle[]>;
  searchSymbols?(query: string): Promise<SymbolInfo[]>;
}
```
- **Primary: Yahoo Finance** public chart endpoint `https://query1.finance.yahoo.com/v8/finance/chart/{SYMBOL}?interval=..&period1=..&period2=..` (quotes come from `meta.regularMarketPrice`). Search via `/v1/finance/search?q=`.
- **Fallback: Stooq** daily CSV `https://stooq.com/q/d/l/?s={symbol}.us&i=d` (daily only; intraday is not available from the fallback).
- `MarketService` tries providers in order: 10 s timeout per request, 1 retry with backoff, and a max concurrency of 4. Each failure is recorded in `sync_state.last_error`.
- **Sync policy:** on app start, on a manual "Refresh", and every 60 s for visible symbols while online. Candles are fetched incrementally from `MAX(ts)` of the cached series, re-fetching the last 2 bars to fix up partial bars.
- **Connectivity state:** `online` (last sync succeeded), `offline` (`net.isOnline()` is false, or every provider failed), or `degraded` (the primary failed and the fallback served the data). The main process pushes changes over the `market:status` event.
- Intraday retention: keep 60 days of `5m`/`15m` and 2 years of `1h`. Keep `1d`/`1wk` forever.

## 7. Valuation engine (pure, `src/main/valuation/`)

- **Cost basis method:** weighted **average cost**.
  - BUY: `qty += q`; `cost += q*price + fee`.
  - SELL: `avg = cost/qty`; `realized += q*price - fee - q*avg`; `cost -= q*avg`; `qty -= q`.
- **Holding** for each symbol: `quantity`, `avgCost`, `costBasis`, `lastPrice` (from `quotes`, falling back to the last `1d` close), `marketValue = qty*lastPrice`, `unrealizedPnl = marketValue - costBasis`, `unrealizedPnlPct`, `realizedPnl`, `dayChange`.
- **Portfolio value series** (`1d` resolution): for each trading day D from the first transaction to today, `value(D) = Σ qty_held_at_end_of(D) × close(symbol, D)`. A missing close is forward-filled from the previous close. If no close exists before D, the symbol contributes 0 and `hasGaps = true`. A matching `costBasis(D)` series is returned alongside. Cash is **not** modelled in v1.
- Every function is deterministic and takes plain arrays (no DB access), so Peter can test them with fixtures.

## 8. IPC / API contract (`src/shared/api.ts`)

Every call is `ipcRenderer.invoke('<ns>:<method>', args)` and resolves to a `Result<T>`. Calls never reject. The preload wraps the calls into `window.api` with these exact signatures:

```ts
export type Result<T> = { ok: true; data: T } | { ok: false; error: AppError };
export interface AppError { code: 'VALIDATION_ERROR'|'NOT_FOUND'|'CONFLICT'|'NETWORK_ERROR'|'PROVIDER_ERROR'|'DB_ERROR'|'INTERNAL'; message: string; details?: unknown }

export type ListKind = 'watchlist' | 'portfolio';
export type Interval = '5m' | '15m' | '1h' | '1d' | '1wk';
export type Timeframe = '1D' | '5D' | '1M' | '3M' | '6M' | 'YTD' | '1Y' | '5Y' | 'MAX';
export type ConnectivityState = 'online' | 'offline' | 'degraded';

export interface List { id: number; kind: ListKind; name: string; sortOrder: number; symbols: string[]; createdAt: number; updatedAt: number }
export interface SymbolInfo { symbol: string; name: string | null; exchange: string | null; currency: string }
export interface Quote { symbol: string; price: number; prevClose: number | null; change: number | null; changePct: number | null; marketTime: number; provider: string; fetchedAt: number; stale: boolean }
export interface Candle { ts: number; open: number; high: number; low: number; close: number; volume: number }
export interface CandleSeries { symbol: string; interval: Interval; candles: Candle[]; lastSyncedAt: number | null; fromCache: boolean }
export interface Transaction { id: number; portfolioId: number; symbol: string; side: 'BUY'|'SELL'; quantity: number; price: number; fee: number; executedAt: number; notes: string | null }
export type NewTransaction = Omit<Transaction, 'id'>;
export interface Holding { symbol: string; quantity: number; avgCost: number; costBasis: number; lastPrice: number | null; marketValue: number | null; unrealizedPnl: number | null; unrealizedPnlPct: number | null; realizedPnl: number; dayChange: number | null }
export interface PortfolioSummary { portfolioId: number; holdings: Holding[]; totalMarketValue: number; totalCostBasis: number; totalUnrealizedPnl: number; totalRealizedPnl: number; dayChange: number; asOf: number; stale: boolean }
export interface ValuePoint { ts: number; value: number; costBasis: number }
export interface ValueSeries { portfolioId: number; points: ValuePoint[]; hasGaps: boolean }
export interface MarketStatus { state: ConnectivityState; lastSyncedAt: number | null; activeProvider: string | null; pending: number }

export interface PortfolioApi {
  lists: {
    getAll(kind?: ListKind): Promise<Result<List[]>>;                              // lists:getAll
    create(kind: ListKind, name: string): Promise<Result<List>>;                   // lists:create
    rename(id: number, name: string): Promise<Result<List>>;                       // lists:rename
    remove(id: number): Promise<Result<void>>;                                     // lists:remove
    addSymbol(id: number, symbol: string): Promise<Result<List>>;                  // lists:addSymbol (validates via provider when online; offline = accept + mark unverified)
    removeSymbol(id: number, symbol: string): Promise<Result<List>>;               // lists:removeSymbol
    reorder(id: number, symbols: string[]): Promise<Result<List>>;                 // lists:reorder
  };
  symbols: {
    search(query: string): Promise<Result<SymbolInfo[]>>;                          // symbols:search (online; offline searches cached symbols)
  };
  market: {
    getQuotes(symbols: string[]): Promise<Result<Quote[]>>;                        // market:getQuotes — cached data, immediately
    getCandles(symbol: string, timeframe: Timeframe): Promise<Result<CandleSeries>>; // market:getCandles — cached data, triggers a background refresh
    refresh(symbols?: string[]): Promise<Result<MarketStatus>>;                    // market:refresh — forces a sync
    getStatus(): Promise<Result<MarketStatus>>;                                    // market:getStatus
    onStatus(cb: (s: MarketStatus) => void): () => void;                           // event 'market:status' (returns unsubscribe)
    onDataUpdated(cb: (e: { symbols: string[]; datasets: string[] }) => void): () => void; // event 'market:dataUpdated'
  };
  transactions: {
    list(portfolioId: number, symbol?: string): Promise<Result<Transaction[]>>;    // transactions:list (executedAt DESC)
    create(tx: NewTransaction): Promise<Result<Transaction>>;                      // transactions:create
    update(id: number, tx: NewTransaction): Promise<Result<Transaction>>;          // transactions:update
    remove(id: number): Promise<Result<void>>;                                     // transactions:remove
  };
  portfolio: {
    getSummary(portfolioId: number): Promise<Result<PortfolioSummary>>;            // portfolio:getSummary
    getValueSeries(portfolioId: number, timeframe: Timeframe): Promise<Result<ValueSeries>>; // portfolio:getValueSeries
  };
  app: {
    getInfo(): Promise<Result<{ version: string; dbPath: string; schemaVersion: number;
      dbRecovery: { movedTo: string; recoveredAt: number } | null }>>;              // app:getInfo
    dismissDbRecovery(): Promise<Result<void>>;                                    // app:dismissDbRecovery
  };
}
```

Timeframe → interval mapping (main process): `1D→5m`, `5D→15m`, `1M→1h`, `3M/6M/YTD/1Y→1d`, `5Y/MAX→1wk`. When offline and the intraday cache is empty, the main process returns `1d` candles and sets `interval` accordingly. The UI must show the interval it actually got.

Renderer rules: the UI renders cached data straight away, then re-queries on `market:dataUpdated`. The "Offline / Cached Data" badge appears when `MarketStatus.state !== 'online'` or any displayed `Quote.stale`/`CandleSeries.fromCache` is true. It always shows `lastSyncedAt` as a local date-time.

## 9. Git workflow

- `main` is always releasable. **Nobody pushes directly to `main`** (ARCHITECTURE.md bootstrap commit excepted).
- Branch per task: `<name>/<issue-id>-<slug>`, e.g. `charlie/BUF-2-sqlite-layer`, `michael/BUF-3-candles-chart`, `peter/BUF-4-test-plan`.
- Keep PRs small, under ~400 changed lines where possible. Rebase onto `origin/main` before opening a PR and before merging (`git pull --rebase`). Never force-push another person's branch.
- Commits use Conventional Commits: `feat(db): ...`, `fix(chart): ...`, `test(e2e): ...`, `docs: ...`.
- **Ownership (section 3) is the main defence against overwrites.** If you need a change outside your area, open a PR and tag the owner. Don't edit it silently.
- **Contract-first:** changes to `src/shared/**` or the DB schema (new migration) go in a dedicated PR that Warren approves before dependent work merges. `package.json`/lockfile changes are owned by Charlie. Michael asks for renderer deps in his PR, and conflicts in those files are resolved by rebasing, never by overwriting the lockfile.
- **Review:** every PR needs Warren's review. PRs touching `db/`, `valuation/`, or `market/` also need Peter's QA sign-off. CI (once it exists) must pass `typecheck`, `lint`, `vitest`.
- Merge with **squash merge**, then delete the branch.

## 10. Milestones

| M | Content | Owner(s) |
|---|---|---|
| M0 | Scaffold: electron-vite + React + TS, `src/shared/api.ts` as above, preload bridge, empty IPC handlers returning stubs, `npm run dev` / `npm run dist` | Charlie (first PR, unblocks Michael) |
| M1 | DB + migrations + lists/transactions services; renderer list management UI | Charlie, Michael |
| M2 | Providers + sync + offline status; candlestick chart with volume + timeframe selector | Charlie, Michael |
| M3 | Valuation engine; portfolio dashboard (holdings, P&L, value chart) | Charlie, Michael |
| M4 | Packaging (AppImage/deb), first-launch test on a clean Ubuntu/Mint VM, full QA pass | Charlie, Peter |

Definition of done for v1: install the `.deb` or run the AppImage on a clean Ubuntu 22.04 machine → the app launches → the DB is auto-created in `~/.config/PortfolioApp/` → the user creates a watchlist, adds AAPL, and sees the chart → records transactions and sees P&L → disconnects the network, restarts, and sees the same data with the Offline badge.
