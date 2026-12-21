import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Candle, Interval, MarketStatus, SymbolInfo } from '@shared/types'
import { openDatabase, type Db } from '../db/connection'
import { ensureSymbol } from '../services/lists'
import { MarketCache } from './cache'
import { ProviderError } from './http'
import { DAY_MS, type MarketDataProvider, type ProviderQuote } from './provider'
import { MarketService } from './service'

const NOW = Date.UTC(2024, 0, 5, 18)
const D = (y: number, m: number, d: number): number => Date.UTC(y, m - 1, d)

type Behaviour = 'ok' | 'network' | 'not_found'

/** Scriptable in-memory provider: no network. */
class FakeProvider implements MarketDataProvider {
  behaviour: Behaviour = 'ok'
  calls: { method: string; symbol: string; interval?: Interval; from?: number }[] = []
  candles: Candle[] = [
    { ts: D(2024, 1, 3), open: 1, high: 2, low: 0.5, close: 184.25, volume: 10 },
    { ts: D(2024, 1, 4), open: 1, high: 2, low: 0.5, close: 181.91, volume: 10 }
  ]
  search: SymbolInfo[] = [{ symbol: 'AAPL', name: 'Apple Inc.', exchange: 'NASDAQ', currency: 'USD' }]

  constructor(
    readonly id: 'yahoo' | 'stooq',
    private readonly intervals: Interval[] = ['5m', '15m', '1h', '1d', '1wk']
  ) {}

  supportsInterval(i: Interval): boolean {
    return this.intervals.includes(i)
  }

  private fail(): void {
    if (this.behaviour === 'network') throw new ProviderError('network', `${this.id} down`)
    if (this.behaviour === 'not_found') throw new ProviderError('not_found', `${this.id}: unknown`)
  }

  async getQuotes(symbols: string[]): Promise<ProviderQuote[]> {
    this.calls.push({ method: 'quote', symbol: symbols[0]! })
    this.fail()
    return symbols.map((symbol) => ({
      symbol,
      price: 181.91,
      prevClose: 184.25,
      change: -2.34,
      changePct: -1.27,
      marketTime: NOW - 1000,
      provider: this.id,
      fetchedAt: NOW,
      stale: false,
      info: { name: 'Apple Inc.', exchange: 'NasdaqGS', currency: 'USD' }
    }))
  }

  async getCandles(symbol: string, interval: Interval, from: number): Promise<Candle[]> {
    this.calls.push({ method: 'candles', symbol, interval, from })
    this.fail()
    return this.candles
  }

  async searchSymbols(): Promise<SymbolInfo[]> {
    this.fail()
    return this.search
  }
}

let db: Db
let yahoo: FakeProvider
let stooq: FakeProvider
let online: boolean
let now: number
let statuses: MarketStatus[]
let updates: { symbols: string[]; datasets: string[] }[]

const make = (): MarketService =>
  new MarketService({
    db,
    providers: [yahoo, stooq],
    isOnline: () => online,
    now: () => now,
    onStatus: (s) => statuses.push(s),
    onDataUpdated: (e) => updates.push(e)
  })

/** Lets fire-and-forget background syncs settle. */
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0))

beforeEach(() => {
  db = openDatabase(':memory:').db
  yahoo = new FakeProvider('yahoo')
  stooq = new FakeProvider('stooq', ['1d'])
  online = true
  now = NOW
  statuses = []
  updates = []
})
afterEach(() => db.close())

describe('MarketService sync and connectivity', () => {
  it('syncs quotes and daily candles from the primary and reports online', async () => {
    const m = make()
    const status = await m.refresh(['aapl'])
    expect(status).toEqual({ state: 'online', lastSyncedAt: NOW, activeProvider: 'yahoo', pending: 0 })
    expect(stooq.calls).toEqual([])
    expect(m.getQuotes(['AAPL'])).toEqual([
      expect.objectContaining({ symbol: 'AAPL', price: 181.91, provider: 'yahoo', stale: false })
    ])
    expect(new MarketCache(db).getCandles('AAPL', '1d', 0, NOW).map((c) => c.close)).toEqual([184.25, 181.91])
    expect(db.prepare("SELECT name, exchange FROM symbols WHERE symbol = 'AAPL'").get()).toEqual({ name: 'Apple Inc.', exchange: 'NasdaqGS' })
    expect(updates).toEqual([{ symbols: ['AAPL'], datasets: ['quote', 'candles:1d'] }])
    expect(statuses.at(-1)).toEqual(status)
  })

  it('falls back to Stooq when Yahoo is down and reports degraded', async () => {
    yahoo.behaviour = 'network'
    const status = await make().refresh(['AAPL'])
    expect(status).toMatchObject({ state: 'degraded', activeProvider: 'stooq', lastSyncedAt: NOW })
    expect(stooq.calls.map((c) => c.method).sort()).toEqual(['candles', 'quote'])
  })

  it('reports offline when every provider fails, records the error, and keeps serving the cache as stale', async () => {
    const m = make()
    await m.refresh(['AAPL'])
    yahoo.behaviour = stooq.behaviour = 'network'
    now += 60_000
    const status = await m.refresh(['AAPL'])
    expect(status).toEqual({ state: 'offline', lastSyncedAt: NOW, activeProvider: null, pending: 0 })
    const err = db.prepare("SELECT last_error FROM sync_state WHERE symbol = 'AAPL' AND dataset = 'quote'").pluck().get()
    expect(err).toBe('yahoo: yahoo down; stooq: stooq down')
    expect(m.getQuotes(['AAPL'])[0]).toMatchObject({ price: 181.91, stale: true })
    expect(m.getCandles('AAPL', '1Y')).toMatchObject({ interval: '1d', fromCache: true, lastSyncedAt: NOW })
  })

  it('makes no requests when the OS says it is offline', async () => {
    online = false
    const m = make()
    expect(m.getStatus().state).toBe('offline')
    expect((await m.refresh(['AAPL'])).state).toBe('offline')
    expect(yahoo.calls).toEqual([])
  })

  it('does not treat an unknown symbol as a connectivity failure', async () => {
    yahoo.behaviour = stooq.behaviour = 'not_found'
    const m = make()
    expect((await m.refresh(['ZZZZ'])).state).toBe('online')
    expect(await m.verifySymbol('ZZZZ')).toBe('unknown')
    expect(db.prepare("SELECT COUNT(*) FROM symbols WHERE symbol = 'ZZZZ'").pluck().get()).toBe(0)
  })

  it('believes a primary "not found" even when the fallback is blocked, but not when the primary is unreachable', async () => {
    const m = make()
    yahoo.behaviour = 'not_found'
    stooq.getQuotes = async () => {
      throw new ProviderError('bad_response', 'HTTP 403')
    }
    expect(await m.verifySymbol('ZZZZ')).toBe('unknown')
    yahoo.behaviour = 'network'
    stooq.behaviour = 'not_found'
    expect(await m.verifySymbol('ZZZZ')).toBe('unverified')
  })
})

describe('MarketService candles', () => {
  it('fetches incrementally from MAX(ts) minus two bars', async () => {
    const m = make()
    await m.refresh(['AAPL'])
    expect(yahoo.calls.find((c) => c.method === 'candles')!.from).toBe(0)
    yahoo.calls = []
    await m.refresh(['AAPL'])
    expect(yahoo.calls.find((c) => c.method === 'candles')!.from).toBe(D(2024, 1, 4) - 2 * DAY_MS)
  })

  it('serves cached candles immediately and refreshes in the background', async () => {
    const m = make()
    const first = m.getCandles('AAPL', '1Y')
    expect(first).toEqual({ symbol: 'AAPL', interval: '1d', candles: [], lastSyncedAt: null, fromCache: true })
    await settle()
    expect(updates).toEqual([{ symbols: ['AAPL'], datasets: ['candles:1d'] }])
    const second = m.getCandles('AAPL', '1Y')
    expect(second).toMatchObject({ interval: '1d', fromCache: false, lastSyncedAt: NOW })
    expect(second.candles).toHaveLength(2)
  })

  it('falls back to daily candles offline when the intraday cache is empty', async () => {
    const m = make()
    await m.refresh(['AAPL'])
    online = false
    const series = m.getCandles('AAPL', '1D')
    expect(series.interval).toBe('1d')
    expect(series.candles.map((c) => c.ts)).toEqual([D(2024, 1, 3), D(2024, 1, 4)])
    expect(series.fromCache).toBe(true)
  })

  it('keeps only 60 days of 5m candles', async () => {
    yahoo.candles = [
      { ts: NOW - 61 * DAY_MS, open: 1, high: 1, low: 1, close: 1, volume: 0 },
      { ts: NOW - 5 * 60_000, open: 1, high: 1, low: 1, close: 1, volume: 0 }
    ]
    const m = make()
    m.getCandles('AAPL', '1D')
    await settle()
    expect(new MarketCache(db).getCandles('AAPL', '5m', 0, NOW).map((c) => c.ts)).toEqual([NOW - 5 * 60_000])
  })

  it('refreshes visible intraday series on the scheduler tick', async () => {
    const m = make()
    ensureSymbol(db, 'AAPL', NOW)
    db.prepare("INSERT INTO list_symbols (list_id, symbol, added_at) SELECT id, 'AAPL', 0 FROM lists LIMIT 1").run()
    m.getCandles('AAPL', '5D')
    await settle()
    yahoo.calls = []
    now += 61_000
    await m.tick()
    expect(yahoo.calls.map((c) => `${c.method}:${c.interval ?? ''}`).sort()).toEqual(['candles:15m', 'candles:1d', 'quote:'])
  })
})

describe('MarketService search and quotes', () => {
  it('searches the provider online and the cache when the provider fails', async () => {
    const m = make()
    expect(await m.search('apple')).toEqual(yahoo.search)
    ensureSymbol(db, 'AAPL', NOW)
    yahoo.behaviour = stooq.behaviour = 'network'
    expect(await m.search('aap')).toEqual([{ symbol: 'AAPL', name: null, exchange: null, currency: 'USD' }])
  })

  it('builds a stale quote from the last two daily closes when no quote is cached', async () => {
    yahoo.behaviour = 'network'
    stooq.behaviour = 'ok'
    const m = make()
    await m.refresh(['AAPL'])
    db.prepare('DELETE FROM quotes').run()
    online = false
    expect(m.getQuotes(['AAPL'])).toEqual([
      expect.objectContaining({ symbol: 'AAPL', price: 181.91, prevClose: 184.25, provider: 'cache', stale: true })
    ])
  })

  it('stops writing to the DB once stopped', async () => {
    const m = make()
    m.stop()
    await m.refresh(['AAPL'])
    expect(db.prepare('SELECT COUNT(*) FROM quotes').pluck().get()).toBe(0)
  })
})
