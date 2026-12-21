// THE CONTRACT — see ARCHITECTURE.md §8. Changes need a dedicated PR approved by Warren.
import type {
  AppInfo,
  CandleSeries,
  List,
  ListKind,
  MarketDataUpdatedEvent,
  MarketStatus,
  NewTransaction,
  PortfolioSummary,
  Quote,
  Result,
  SymbolInfo,
  Timeframe,
  Transaction,
  ValueSeries
} from './types'

export * from './types'

export interface PortfolioApi {
  lists: {
    getAll(kind?: ListKind): Promise<Result<List[]>>
    create(kind: ListKind, name: string): Promise<Result<List>>
    rename(id: number, name: string): Promise<Result<List>>
    remove(id: number): Promise<Result<void>>
    /** Validates via provider when online; offline = accept + mark unverified. */
    addSymbol(id: number, symbol: string): Promise<Result<List>>
    removeSymbol(id: number, symbol: string): Promise<Result<List>>
    reorder(id: number, symbols: string[]): Promise<Result<List>>
  }
  symbols: {
    /** Online search; offline searches cached symbols. */
    search(query: string): Promise<Result<SymbolInfo[]>>
  }
  market: {
    /** Cached data, immediately. */
    getQuotes(symbols: string[]): Promise<Result<Quote[]>>
    /** Cached data; triggers a background refresh. */
    getCandles(symbol: string, timeframe: Timeframe): Promise<Result<CandleSeries>>
    /** Forces a sync. */
    refresh(symbols?: string[]): Promise<Result<MarketStatus>>
    getStatus(): Promise<Result<MarketStatus>>
    /** Subscribes to 'market:status'. Returns an unsubscribe function. */
    onStatus(cb: (s: MarketStatus) => void): () => void
    /** Subscribes to 'market:dataUpdated'. Returns an unsubscribe function. */
    onDataUpdated(cb: (e: MarketDataUpdatedEvent) => void): () => void
  }
  transactions: {
    /** Ordered by executedAt DESC. */
    list(portfolioId: number, symbol?: string): Promise<Result<Transaction[]>>
    create(tx: NewTransaction): Promise<Result<Transaction>>
    update(id: number, tx: NewTransaction): Promise<Result<Transaction>>
    remove(id: number): Promise<Result<void>>
  }
  portfolio: {
    getSummary(portfolioId: number): Promise<Result<PortfolioSummary>>
    getValueSeries(portfolioId: number, timeframe: Timeframe): Promise<Result<ValueSeries>>
  }
  app: {
    getInfo(): Promise<Result<AppInfo>>
    /** Clears `AppInfo.dbRecovery` so the notice is shown only once. Idempotent. */
    dismissDbRecovery(): Promise<Result<void>>
  }
}

/** IPC channel names for every invoke call: '<ns>:<method>'. */
export const IPC_CHANNELS = {
  lists: {
    getAll: 'lists:getAll',
    create: 'lists:create',
    rename: 'lists:rename',
    remove: 'lists:remove',
    addSymbol: 'lists:addSymbol',
    removeSymbol: 'lists:removeSymbol',
    reorder: 'lists:reorder'
  },
  symbols: {
    search: 'symbols:search'
  },
  market: {
    getQuotes: 'market:getQuotes',
    getCandles: 'market:getCandles',
    refresh: 'market:refresh',
    getStatus: 'market:getStatus'
  },
  transactions: {
    list: 'transactions:list',
    create: 'transactions:create',
    update: 'transactions:update',
    remove: 'transactions:remove'
  },
  portfolio: {
    getSummary: 'portfolio:getSummary',
    getValueSeries: 'portfolio:getValueSeries'
  },
  app: {
    getInfo: 'app:getInfo',
    dismissDbRecovery: 'app:dismissDbRecovery'
  }
} as const

/** Main → renderer push events. */
export const IPC_EVENTS = {
  marketStatus: 'market:status',
  marketDataUpdated: 'market:dataUpdated'
} as const

declare global {
  interface Window {
    api: PortfolioApi
  }
}
