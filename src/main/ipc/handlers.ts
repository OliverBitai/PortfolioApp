// The PortfolioApi implementation. Lists, symbols and transactions are SQLite-backed (M1), market
// data comes from the cache-first MarketService (M2). The portfolio valuation endpoints return empty
// results for existing portfolios until the engine lands (M3).
import { AppException } from '@shared/errors'
import type { Db } from '../db/connection'
import { getSchemaVersion } from '../db/migrate'
import type { MarketService } from '../market/service'
import { ListsService } from '../services/lists'
import { TransactionsService } from '../services/transactions'
import { normalizeSymbol } from '../services/validate'
import type { ApiHandlers } from './register'

export interface HandlerOptions {
  db: Db
  market: MarketService
  version: string
  dbPath: string
  now?: () => number
}

export function createHandlers({ db, market, version, dbPath, now = Date.now }: HandlerOptions): ApiHandlers {
  const lists = new ListsService(db, now)
  const transactions = new TransactionsService(db, lists, now)

  return {
    lists: {
      getAll: (kind) => lists.getAll(kind),
      create: (kind, name) => lists.create(kind, name),
      rename: (id, name) => lists.rename(id, name),
      remove: (id) => lists.remove(id),
      // §8: validated via provider when online; offline (or provider unreachable) = accepted unverified.
      addSymbol: async (id, symbol) => {
        lists.row(id)
        const s = normalizeSymbol(symbol)
        if (!lists.get(id).symbols.includes(s) && (await market.verifySymbol(s)) === 'unknown') {
          throw new AppException('VALIDATION_ERROR', `Unknown symbol "${s}"`, { symbol: s })
        }
        return lists.addSymbol(id, s)
      },
      removeSymbol: (id, symbol) => lists.removeSymbol(id, symbol),
      reorder: (id, syms) => lists.reorder(id, syms)
    },
    symbols: {
      search: (query) => market.search(query)
    },
    market: {
      getQuotes: (symbols) => market.getQuotes(symbols),
      getCandles: (symbol, timeframe) => market.getCandles(symbol, timeframe),
      refresh: (symbols) => market.refresh(symbols),
      getStatus: () => market.getStatus()
    },
    transactions: {
      list: (portfolioId, symbol) => transactions.list(portfolioId, symbol),
      create: (tx) => transactions.create(tx),
      update: (id, tx) => transactions.update(id, tx),
      remove: (id) => transactions.remove(id)
    },
    portfolio: {
      getSummary: (portfolioId) => {
        const id = lists.row(portfolioId, 'portfolio').id
        return {
          portfolioId: id,
          holdings: [],
          totalMarketValue: 0,
          totalCostBasis: 0,
          totalUnrealizedPnl: 0,
          totalRealizedPnl: 0,
          dayChange: 0,
          asOf: now(),
          stale: false
        }
      },
      getValueSeries: (portfolioId) => ({
        portfolioId: lists.row(portfolioId, 'portfolio').id,
        points: [],
        hasGaps: false
      })
    },
    app: {
      getInfo: () => ({ version, dbPath, schemaVersion: getSchemaVersion(db) })
    }
  }
}
