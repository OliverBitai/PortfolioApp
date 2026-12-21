import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() } }))

import { openDatabase, type Db } from '../db/connection'
import { ProviderError } from '../market/http'
import type { MarketDataProvider } from '../market/provider'
import { MarketService } from '../market/service'
import { createHandlers } from './handlers'
import { runHandler } from './register'

let db: Db
let online: boolean
let known: Set<string>
let market: MarketService

/** Provider that knows only the symbols in `known`; never touches the network. */
const provider: MarketDataProvider = {
  id: 'yahoo',
  supportsInterval: () => true,
  getQuotes: async ([symbol]) => {
    if (!known.has(symbol!)) throw new ProviderError('not_found', 'unknown')
    return [{ symbol: symbol!, price: 1, prevClose: null, change: null, changePct: null, marketTime: 1, provider: 'yahoo', fetchedAt: 1, stale: false }]
  },
  getCandles: async () => []
}

const make = (version = '0', dbPath = ''): ReturnType<typeof createHandlers> => createHandlers({ db, market, version, dbPath })

beforeEach(() => {
  db = openDatabase(':memory:').db
  online = true
  known = new Set(['AAPL'])
  market = new MarketService({ db, providers: [provider], isOnline: () => online })
})
afterEach(() => {
  market.stop()
  db.close()
})

describe('createHandlers (SQLite-backed)', () => {
  it('reports the applied schema version and serves lists from the DB', async () => {
    const h = make('0.1.0', '/tmp/x.db')
    expect(h.app.getInfo()).toEqual({ version: '0.1.0', dbPath: '/tmp/x.db', schemaVersion: 1 })
    const p = await h.lists.create('portfolio', 'P')
    await h.transactions.create({ portfolioId: p.id, symbol: 'aapl', side: 'BUY', quantity: 1, price: 1, fee: 0, executedAt: 1, notes: null })
    expect((await h.lists.getAll()).map((l) => [l.name, l.symbols])).toEqual([
      ['My Watchlist', []],
      ['P', ['AAPL']]
    ])
    expect(await h.portfolio.getValueSeries(p.id, '1Y')).toEqual({ portfolioId: p.id, points: [], hasGaps: false })
  })

  it('returns NOT_FOUND for portfolio endpoints on a watchlist id', async () => {
    const h = make()
    const wl = (await h.lists.getAll('watchlist'))[0]!
    expect(await runHandler(() => h.portfolio.getSummary(wl.id))).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
  })
})

describe('lists:addSymbol validation', () => {
  it('rejects a symbol the provider does not know, accepts a known one', async () => {
    const h = make()
    const wl = (await h.lists.getAll('watchlist'))[0]!
    expect((await h.lists.addSymbol(wl.id, 'aapl')).symbols).toEqual(['AAPL'])
    expect(await runHandler(() => h.lists.addSymbol(wl.id, 'ZZZZ'))).toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR' } })
  })

  it('accepts any well-formed symbol unverified while offline', async () => {
    online = false
    const h = make()
    const wl = (await h.lists.getAll('watchlist'))[0]!
    expect((await h.lists.addSymbol(wl.id, 'ZZZZ')).symbols).toEqual(['ZZZZ'])
  })
})

describe('runHandler', () => {
  it('maps SQLite errors to DB_ERROR instead of INTERNAL', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const r = await runHandler(() => db.prepare('SELECT * FROM missing_table').all())
    expect(r).toMatchObject({ ok: false, error: { code: 'DB_ERROR' } })
  })
})
