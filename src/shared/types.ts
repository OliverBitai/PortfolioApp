// THE CONTRACT — see ARCHITECTURE.md §8. Changes need a dedicated PR approved by Warren.
// All timestamps are Unix epoch milliseconds UTC. Symbols are uppercase.

export type Result<T> = { ok: true; data: T } | { ok: false; error: AppError }

export type ErrorCode =
  | 'VALIDATION_ERROR'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'NETWORK_ERROR'
  | 'PROVIDER_ERROR'
  | 'DB_ERROR'
  | 'INTERNAL'

export interface AppError {
  code: ErrorCode
  message: string
  details?: unknown
}

export type ListKind = 'watchlist' | 'portfolio'
export type Interval = '5m' | '15m' | '1h' | '1d' | '1wk'
export type Timeframe = '1D' | '5D' | '1M' | '3M' | '6M' | 'YTD' | '1Y' | '5Y' | 'MAX'
export type ConnectivityState = 'online' | 'offline' | 'degraded'

export interface List {
  id: number
  kind: ListKind
  name: string
  sortOrder: number
  symbols: string[]
  createdAt: number
  updatedAt: number
}

export interface SymbolInfo {
  symbol: string
  name: string | null
  exchange: string | null
  currency: string
}

export interface Quote {
  symbol: string
  price: number
  prevClose: number | null
  change: number | null
  changePct: number | null
  marketTime: number
  provider: string
  fetchedAt: number
  stale: boolean
}

export interface Candle {
  ts: number
  open: number
  high: number
  low: number
  close: number
  volume: number
}

export interface CandleSeries {
  symbol: string
  interval: Interval
  candles: Candle[]
  lastSyncedAt: number | null
  fromCache: boolean
}

export interface Transaction {
  id: number
  portfolioId: number
  symbol: string
  side: 'BUY' | 'SELL'
  quantity: number
  price: number
  fee: number
  executedAt: number
  notes: string | null
}

export type NewTransaction = Omit<Transaction, 'id'>

export interface Holding {
  symbol: string
  quantity: number
  avgCost: number
  costBasis: number
  lastPrice: number | null
  marketValue: number | null
  unrealizedPnl: number | null
  unrealizedPnlPct: number | null
  realizedPnl: number
  dayChange: number | null
}

export interface PortfolioSummary {
  portfolioId: number
  holdings: Holding[]
  totalMarketValue: number
  totalCostBasis: number
  totalUnrealizedPnl: number
  totalRealizedPnl: number
  dayChange: number
  asOf: number
  stale: boolean
}

export interface ValuePoint {
  ts: number
  value: number
  costBasis: number
}

export interface ValueSeries {
  portfolioId: number
  points: ValuePoint[]
  hasGaps: boolean
}

export interface MarketStatus {
  state: ConnectivityState
  lastSyncedAt: number | null
  activeProvider: string | null
  pending: number
}

export interface MarketDataUpdatedEvent {
  symbols: string[]
  datasets: string[]
}

/** Set when the DB file was unreadable at startup and was moved aside (ARCHITECTURE.md §4). */
export interface DbRecoveryNotice {
  /** Where the corrupt file was moved, e.g. `.../portfolio.db.corrupt-<ts>`. */
  movedTo: string
  recoveredAt: number
}

export interface AppInfo {
  version: string
  dbPath: string
  schemaVersion: number
  /** Non-null until the user dismisses the notice via `app.dismissDbRecovery()`. */
  dbRecovery: DbRecoveryNotice | null
}
