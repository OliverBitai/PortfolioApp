import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { NewTransaction } from '@shared/types'
import { AppException } from '@shared/errors'
import { openDatabase, type Db } from '../db/connection'
import { ListsService } from './lists'
import { SymbolsService } from './symbols'
import { TransactionsService, findOversell } from './transactions'

const DAY = 86_400_000
const T0 = Date.UTC(2026, 0, 5)

let db: Db
let clock: number
let lists: ListsService
let txs: TransactionsService
let symbols: SymbolsService
let pid: number

beforeEach(() => {
  clock = T0
  const now = (): number => clock++
  db = openDatabase(':memory:', { now }).db
  lists = new ListsService(db, now)
  txs = new TransactionsService(db, lists, now)
  symbols = new SymbolsService(db)
  pid = lists.create('portfolio', 'Main').id
})
afterEach(() => db.close())

function code(fn: () => unknown): string {
  try {
    fn()
  } catch (e) {
    if (e instanceof AppException) return e.code
    throw e
  }
  throw new Error('expected an AppException')
}

const tx = (over: Partial<NewTransaction>): NewTransaction => ({
  portfolioId: pid,
  symbol: 'AAPL',
  side: 'BUY',
  quantity: 10,
  price: 100,
  fee: 0,
  executedAt: T0,
  notes: null,
  ...over
})

describe('ListsService', () => {
  it('returns the seeded watchlist first, then portfolios', () => {
    expect(lists.getAll().map((l) => [l.kind, l.name])).toEqual([
      ['watchlist', 'My Watchlist'],
      ['portfolio', 'Main']
    ])
    expect(lists.getAll('portfolio').map((l) => l.id)).toEqual([pid])
  })

  it('validates names and rejects duplicates per kind with CONFLICT', () => {
    expect(code(() => lists.create('watchlist', '   '))).toBe('VALIDATION_ERROR')
    expect(code(() => lists.create('nope' as never, 'x'))).toBe('VALIDATION_ERROR')
    expect(code(() => lists.create('portfolio', ' Main '))).toBe('CONFLICT')
    expect(lists.create('watchlist', 'Main').kind).toBe('watchlist') // same name, other kind is fine
    const other = lists.create('portfolio', 'Other')
    expect(code(() => lists.rename(other.id, 'Main'))).toBe('CONFLICT')
    expect(lists.rename(other.id, '  Renamed ').name).toBe('Renamed')
  })

  it('adds (normalized, idempotent), removes and reorders symbols', () => {
    const wl = lists.getAll('watchlist')[0]!
    lists.addSymbol(wl.id, ' aapl ')
    lists.addSymbol(wl.id, 'MSFT')
    expect(lists.addSymbol(wl.id, 'AAPL').symbols).toEqual(['AAPL', 'MSFT'])
    expect(lists.reorder(wl.id, ['msft', 'AAPL']).symbols).toEqual(['MSFT', 'AAPL'])
    expect(code(() => lists.reorder(wl.id, ['MSFT']))).toBe('VALIDATION_ERROR')
    expect(code(() => lists.reorder(wl.id, ['MSFT', 'MSFT']))).toBe('VALIDATION_ERROR')
    expect(code(() => lists.addSymbol(wl.id, 'not a ticker!'))).toBe('VALIDATION_ERROR')
    expect(lists.removeSymbol(wl.id, 'msft').symbols).toEqual(['AAPL'])
    // §5: removing from a list keeps the symbols row (and its cached data).
    expect(db.prepare('SELECT COUNT(*) AS n FROM symbols').get()).toEqual({ n: 2 })
  })

  it('bumps updatedAt on change and returns NOT_FOUND for unknown ids', () => {
    const wl = lists.getAll('watchlist')[0]!
    expect(lists.addSymbol(wl.id, 'AAPL').updatedAt).toBeGreaterThan(wl.updatedAt)
    expect(code(() => lists.rename(999, 'x'))).toBe('NOT_FOUND')
    expect(code(() => lists.remove(999))).toBe('NOT_FOUND')
    expect(code(() => lists.addSymbol(-1, 'AAPL'))).toBe('VALIDATION_ERROR')
  })

  it('deleting a portfolio cascades to its transactions but keeps symbols', () => {
    txs.create(tx({}))
    lists.remove(pid)
    expect(db.prepare('SELECT COUNT(*) AS n FROM transactions').get()).toEqual({ n: 0 })
    expect(db.prepare('SELECT symbol FROM symbols').all()).toEqual([{ symbol: 'AAPL' }])
  })
})

describe('TransactionsService', () => {
  it('creates, lists newest first, filters by symbol and attaches the symbol to the portfolio', () => {
    const a = txs.create(tx({ executedAt: T0, notes: '  first  ' }))
    const b = txs.create(tx({ symbol: 'msft', executedAt: T0 + DAY }))
    expect(a).toMatchObject({ portfolioId: pid, symbol: 'AAPL', notes: 'first' })
    expect(txs.list(pid).map((t) => t.id)).toEqual([b.id, a.id])
    expect(txs.list(pid, 'aapl').map((t) => t.id)).toEqual([a.id])
    expect(lists.get(pid).symbols).toEqual(['AAPL', 'MSFT'])
  })

  it('rejects invalid input', () => {
    expect(code(() => txs.create(tx({ quantity: 0 })))).toBe('VALIDATION_ERROR')
    expect(code(() => txs.create(tx({ price: -1 })))).toBe('VALIDATION_ERROR')
    expect(code(() => txs.create(tx({ fee: Number.NaN })))).toBe('VALIDATION_ERROR')
    expect(code(() => txs.create(tx({ side: 'HOLD' as never })))).toBe('VALIDATION_ERROR')
    expect(code(() => txs.create(tx({ executedAt: 1.5 })))).toBe('VALIDATION_ERROR')
    const wl = lists.getAll('watchlist')[0]!
    expect(code(() => txs.create(tx({ portfolioId: wl.id })))).toBe('NOT_FOUND')
    expect(code(() => txs.list(wl.id))).toBe('NOT_FOUND')
    expect(code(() => txs.update(999, tx({})))).toBe('NOT_FOUND')
  })

  it('rejects a SELL that oversells at its executedAt, even if a later BUY would cover it', () => {
    txs.create(tx({ quantity: 10, executedAt: T0 }))
    txs.create(tx({ quantity: 10, executedAt: T0 + 10 * DAY }))
    expect(code(() => txs.create(tx({ side: 'SELL', quantity: 15, executedAt: T0 + DAY })))).toBe('VALIDATION_ERROR')
    expect(txs.create(tx({ side: 'SELL', quantity: 15, executedAt: T0 + 11 * DAY })).side).toBe('SELL')
    expect(txs.list(pid)).toHaveLength(3) // the rejected one was rolled back
  })

  it('applies the 1e-9 tolerance to fractional quantities', () => {
    txs.create(tx({ quantity: 0.1 }))
    txs.create(tx({ quantity: 0.2 }))
    expect(txs.create(tx({ side: 'SELL', quantity: 0.3, executedAt: T0 + DAY })).quantity).toBe(0.3)
  })

  it('re-checks on edit and delete of earlier BUYs, and on moving a tx to another symbol', () => {
    const buy = txs.create(tx({ quantity: 10 }))
    const sell = txs.create(tx({ side: 'SELL', quantity: 8, executedAt: T0 + DAY }))
    expect(code(() => txs.update(buy.id, tx({ quantity: 5 })))).toBe('VALIDATION_ERROR')
    expect(code(() => txs.update(buy.id, tx({ executedAt: T0 + 2 * DAY })))).toBe('VALIDATION_ERROR')
    expect(code(() => txs.update(buy.id, tx({ symbol: 'MSFT' })))).toBe('VALIDATION_ERROR')
    expect(code(() => txs.remove(buy.id))).toBe('VALIDATION_ERROR')
    expect(txs.get(buy.id)).toMatchObject({ quantity: 10, symbol: 'AAPL', executedAt: T0 })

    expect(txs.update(buy.id, tx({ quantity: 8, price: 90, fee: 1 }))).toMatchObject({ quantity: 8, price: 90, fee: 1 })
    txs.remove(sell.id)
    txs.remove(buy.id)
    expect(txs.list(pid)).toEqual([])
  })

  it('reports the offending sell in the error details', () => {
    txs.create(tx({ quantity: 1 }))
    try {
      txs.create(tx({ side: 'SELL', quantity: 3, executedAt: T0 + DAY }))
      expect.unreachable()
    } catch (e) {
      expect((e as AppException).details).toMatchObject({ symbol: 'AAPL', executedAt: T0 + DAY, heldAfter: -2 })
    }
  })
})

describe('findOversell', () => {
  it('replays by executedAt then id', () => {
    const t = (id: number, side: 'BUY' | 'SELL', quantity: number, executedAt: number) => ({ id, side, quantity, executedAt })
    expect(findOversell([t(2, 'SELL', 5, 100), t(1, 'BUY', 5, 100)])).toBeNull()
    expect(findOversell([t(1, 'SELL', 5, 100), t(2, 'BUY', 5, 100)])).toMatchObject({ transactionId: 1 })
    expect(findOversell([])).toBeNull()
  })
})

describe('SymbolsService.searchCached', () => {
  it('matches ticker prefix and name, exact ticker first, and escapes LIKE wildcards', () => {
    const ins = db.prepare('INSERT INTO symbols (symbol, name, exchange, created_at) VALUES (?, ?, ?, 0)')
    ins.run('AA', 'Alcoa', 'NYSE')
    ins.run('AAPL', 'Apple Inc.', 'NASDAQ')
    ins.run('MSFT', 'Microsoft', 'NASDAQ')
    expect(symbols.searchCached('aa').map((s) => s.symbol)).toEqual(['AA', 'AAPL'])
    expect(symbols.searchCached('apple')).toEqual([{ symbol: 'AAPL', name: 'Apple Inc.', exchange: 'NASDAQ', currency: 'USD' }])
    expect(symbols.searchCached('%')).toEqual([])
    expect(symbols.searchCached('  ')).toEqual([])
  })
})
