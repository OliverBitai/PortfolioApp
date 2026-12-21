import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() } }))

import { openDatabase, type Db } from '../db/connection'
import { MarketCache } from '../market/cache'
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
    expect(h.app.getInfo()).toEqual({ version: '0.1.0', dbPath: '/tmp/x.db', schemaVersion: 1, dbRecovery: null })
    const p = await h.lists.create('portfolio', 'P')
    await h.transactions.create({ portfolioId: p.id, symbol: 'aapl', side: 'BUY', quantity: 1, price: 1, fee: 0, executedAt: 1, notes: null })
    expect((await h.lists.getAll()).map((l) => [l.name, l.symbols])).toEqual([
      ['My Watchlist', []],
      ['P', ['AAPL']]
    ])
    // No cached closes: every point is 0 and the series says it has gaps.
    const v = await h.portfolio.getValueSeries(p.id, '1Y')
    expect(v).toMatchObject({ portfolioId: p.id, hasGaps: true })
    expect(v.points.length).toBeGreaterThan(200)
    expect(v.points.every((x) => x.value === 0 && x.costBasis === 1)).toBe(true)
  })

  it('returns NOT_FOUND for portfolio endpoints on a watchlist id', async () => {
    const h = make()
    const wl = (await h.lists.getAll('watchlist'))[0]!
    expect(await runHandler(() => h.portfolio.getSummary(wl.id))).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
  })
})

describe('portfolio valuation from the cache', () => {
  const DAY = 86_400_000
  const MON = Date.UTC(2026, 0, 5)

  it('values holdings with cached quotes and builds the daily series from cached closes', async () => {
    const t = MON + 2 * DAY + 20 * 3_600_000 // Wed evening
    market.stop() // keep background syncs out of this test
    market = new MarketService({ db, providers: [provider], isOnline: () => true, now: () => t })
    const h = createHandlers({ db, market, version: '0', dbPath: '', now: () => t })
    const p = await h.lists.create('portfolio', 'P')
    await h.transactions.create({ portfolioId: p.id, symbol: 'AAPL', side: 'BUY', quantity: 2, price: 100, fee: 0, executedAt: MON + 15 * 3_600_000, notes: null })

    const cache = new MarketCache(db)
    const bar = (n: number, close: number) => ({ ts: MON + n * DAY + 14.5 * 3_600_000, open: close, high: close, low: close, close, volume: 1 })
    cache.saveCandles('AAPL', '1d', [bar(0, 101), bar(1, 103)], 'yahoo', t)
    cache.saveQuote({ symbol: 'AAPL', price: 110, prevClose: 103, change: 7, changePct: 6.8, marketTime: t, provider: 'yahoo', fetchedAt: t, stale: false })

    const s = await h.portfolio.getSummary(p.id)
    expect(s).toMatchObject({ totalMarketValue: 220, totalCostBasis: 200, totalUnrealizedPnl: 20, dayChange: 14, stale: false })
    expect(s.holdings[0]).toMatchObject({ symbol: 'AAPL', quantity: 2, lastPrice: 110 })

    const v = await h.portfolio.getValueSeries(p.id, '1M')
    expect(v).toEqual({
      portfolioId: p.id,
      hasGaps: false,
      points: [
        { ts: MON, value: 202, costBasis: 200 },
        { ts: MON + DAY, value: 206, costBasis: 200 },
        { ts: MON + 2 * DAY, value: 206, costBasis: 200 } // Wednesday's close not cached yet: forward-filled
      ]
    })
    expect(await runHandler(() => h.portfolio.getValueSeries(p.id, 'nope' as never))).toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR' } })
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

describe('corrupt-DB recovery notice', () => {
  it('surfaces a real recovery in getInfo until dismissed, and survives a restart until then', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'portfolio-recovery-'))
    const path = join(dir, 'portfolio.db')
    const T = 1_766_000_000_000
    try {
      writeFileSync(path, 'not an sqlite database '.repeat(200))
      const opened = openDatabase(path, { now: () => T })
      const m = new MarketService({ db: opened.db, providers: [provider], isOnline: () => false })
      const h = createHandlers({ db: opened.db, market: m, version: '0', dbPath: path })
      expect((await h.app.getInfo()).dbRecovery).toEqual({ movedTo: `${path}.corrupt-${T}`, recoveredAt: T })
      m.stop()
      opened.db.close()

      // Not dismissed yet: still shown after a restart on the (now healthy) file.
      const reopened = openDatabase(path, { now: () => T + 1 })
      expect(reopened.recoveredFrom).toBeNull()
      const m2 = new MarketService({ db: reopened.db, providers: [provider], isOnline: () => false })
      const h2 = createHandlers({ db: reopened.db, market: m2, version: '0', dbPath: path })
      expect((await h2.app.getInfo()).dbRecovery).toEqual({ movedTo: `${path}.corrupt-${T}`, recoveredAt: T })
      await h2.app.dismissDbRecovery()
      expect((await h2.app.getInfo()).dbRecovery).toBeNull()
      await h2.app.dismissDbRecovery() // idempotent
      m2.stop()
      reopened.db.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
