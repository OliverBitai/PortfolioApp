// The PortfolioApi implementation. Lists, symbols and transactions are SQLite-backed (M1), market
// data comes from the cache-first MarketService (M2), and portfolio valuation from the pure engine
// in ../valuation (M3) fed with cached quotes and 1d closes.
import { AppException } from '@shared/errors'
import type { Db } from '../db/connection'
import { getSchemaVersion } from '../db/migrate'
import type { MarketService } from '../market/service'
import { isTimeframe, timeframeStart } from '../market/timeframe'
import { ListsService } from '../services/lists'
import { TransactionsService } from '../services/transactions'
import { normalizeSymbol } from '../services/validate'
import { computeHoldings, computeValueSeries, summarize } from '../valuation/engine'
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
        const txs = transactions.list(portfolioId)
        const symbols = [...new Set(txs.map((t) => t.symbol))]
        // Cached quotes; a symbol without one falls back to its last 1d close (§7), marked stale.
        const quotes = market.getQuotes(symbols)
        const prices = new Map(quotes.map((q) => [q.symbol, { price: q.price, prevClose: q.prevClose }]))
        const holdings = computeHoldings(txs, prices)
        const stale =
          market.getStatus().state !== 'online' ||
          quotes.some((q) => q.stale) ||
          holdings.some((h) => h.quantity > 0 && h.lastPrice === null)
        return summarize(lists.row(portfolioId, 'portfolio').id, holdings, now(), stale)
      },
      getValueSeries: (portfolioId, timeframe) => {
        if (!isTimeframe(timeframe)) throw new AppException('VALIDATION_ERROR', 'Invalid timeframe', { timeframe })
        const txs = transactions.list(portfolioId)
        const t = now()
        const closes = market.getDailyCloses(
          txs.map((x) => x.symbol),
          t
        )
        const { points, hasGaps } = computeValueSeries(txs, closes, timeframeStart(timeframe, t), t)
        return { portfolioId: lists.row(portfolioId, 'portfolio').id, points, hasGaps }
      }
    },
    app: {
      getInfo: () => ({ version, dbPath, schemaVersion: getSchemaVersion(db) })
    }
  }
}
