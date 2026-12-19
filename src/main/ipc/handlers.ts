// The PortfolioApi implementation. Lists, symbols and transactions are SQLite-backed (M1).
// Market data stays on the deterministic stubs until providers land (M2), and the portfolio
// valuation endpoints return empty results for existing portfolios until the engine lands (M3).
import type { Db } from '../db/connection'
import { getSchemaVersion } from '../db/migrate'
import { ListsService } from '../services/lists'
import { SymbolsService } from '../services/symbols'
import { TransactionsService } from '../services/transactions'
import type { ApiHandlers } from './register'
import { createStubHandlers } from './stubHandlers'

export interface HandlerOptions {
  db: Db
  version: string
  dbPath: string
  now?: () => number
}

export function createHandlers({ db, version, dbPath, now = Date.now }: HandlerOptions): ApiHandlers {
  const lists = new ListsService(db, now)
  const transactions = new TransactionsService(db, lists, now)
  const symbols = new SymbolsService(db)
  const stubs = createStubHandlers({ version, dbPath, now })

  return {
    lists: {
      getAll: (kind) => lists.getAll(kind),
      create: (kind, name) => lists.create(kind, name),
      rename: (id, name) => lists.rename(id, name),
      remove: (id) => lists.remove(id),
      addSymbol: (id, symbol) => lists.addSymbol(id, symbol), // provider validation arrives with M2
      removeSymbol: (id, symbol) => lists.removeSymbol(id, symbol),
      reorder: (id, syms) => lists.reorder(id, syms)
    },
    symbols: {
      search: (query) => symbols.searchCached(query) // online provider search arrives with M2
    },
    market: stubs.market,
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
