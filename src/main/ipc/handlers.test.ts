import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() } }))

import { openDatabase, type Db } from '../db/connection'
import { createHandlers } from './handlers'
import { runHandler } from './register'

let db: Db
beforeEach(() => {
  db = openDatabase(':memory:').db
})
afterEach(() => db.close())

describe('createHandlers (SQLite-backed)', () => {
  it('reports the applied schema version and serves lists from the DB', async () => {
    const h = createHandlers({ db, version: '0.1.0', dbPath: '/tmp/x.db' })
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
    const h = createHandlers({ db, version: '0', dbPath: '' })
    const wl = (await h.lists.getAll('watchlist'))[0]!
    expect(await runHandler(() => h.portfolio.getSummary(wl.id))).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
  })
})

describe('runHandler', () => {
  it('maps SQLite errors to DB_ERROR instead of INTERNAL', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const r = await runHandler(() => db.prepare('SELECT * FROM missing_table').all())
    expect(r).toMatchObject({ ok: false, error: { code: 'DB_ERROR' } })
  })
})
