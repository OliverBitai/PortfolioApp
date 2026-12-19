// M0 stub implementation of the PortfolioApi: in-memory, deterministic data with the
// exact contract shapes. Replaced service-by-service by the SQLite-backed implementation (M1–M3).
import type { Candle, List, ListKind, MarketStatus, Quote, Transaction } from '@shared/types'
import { AppException } from '@shared/errors'
import { INTERVAL_MS, TIMEFRAME_INTERVAL, isTimeframe, timeframeStart } from '../market/timeframe'
import type { ApiHandlers } from './register'

export interface StubOptions {
  version: string
  dbPath: string
  now?: () => number
}

/** Small deterministic PRNG so stub charts look the same on every launch. */
function seeded(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 2 ** 32
  }
}

function hash(str: string): number {
  let h = 2166136261
  for (const ch of str) h = Math.imul(h ^ ch.charCodeAt(0), 16777619)
  return h >>> 0
}

function basePrice(symbol: string): number {
  return 50 + (hash(symbol) % 400)
}

function stubCandles(symbol: string, intervalMs: number, from: number, to: number): Candle[] {
  const rnd = seeded(hash(symbol) ^ intervalMs)
  const start = Math.floor(from / intervalMs) * intervalMs
  const count = Math.min(Math.floor((to - start) / intervalMs) + 1, 2000)
  const first = to - (count - 1) * intervalMs
  const out: Candle[] = []
  let close = basePrice(symbol)
  for (let i = 0; i < count; i++) {
    const open = close
    close = Math.max(1, open * (1 + (rnd() - 0.5) * 0.04))
    const high = Math.max(open, close) * (1 + rnd() * 0.01)
    const low = Math.min(open, close) * (1 - rnd() * 0.01)
    const ts = Math.floor((first + i * intervalMs) / intervalMs) * intervalMs
    out.push({ ts, open, high, low, close, volume: Math.round(1e5 + rnd() * 1e6) })
  }
  return out
}

function normalizeSymbol(symbol: unknown): string {
  if (typeof symbol !== 'string' || !/^[A-Za-z0-9.\-^=]{1,15}$/.test(symbol.trim())) {
    throw new AppException('VALIDATION_ERROR', 'Invalid symbol')
  }
  return symbol.trim().toUpperCase()
}

export function createStubHandlers(opts: StubOptions): ApiHandlers {
  const now = opts.now ?? Date.now
  const t0 = now()
  let nextListId = 3
  let nextTxId = 1
  const lists: List[] = [
    { id: 1, kind: 'watchlist', name: 'My Watchlist', sortOrder: 0, symbols: ['AAPL', 'MSFT', 'NVDA'], createdAt: t0, updatedAt: t0 },
    { id: 2, kind: 'portfolio', name: 'My Portfolio', sortOrder: 0, symbols: ['AAPL'], createdAt: t0, updatedAt: t0 }
  ]
  const transactions: Transaction[] = [
    { id: nextTxId++, portfolioId: 2, symbol: 'AAPL', side: 'BUY', quantity: 10, price: 150, fee: 1, executedAt: t0 - 90 * 86_400_000, notes: null }
  ]
  const status: MarketStatus = { state: 'online', lastSyncedAt: t0, activeProvider: 'stub', pending: 0 }

  const getList = (id: number): List => {
    const list = lists.find((l) => l.id === id)
    if (!list) throw new AppException('NOT_FOUND', `List ${id} not found`)
    return list
  }
  const touch = (list: List): List => {
    list.updatedAt = now()
    return { ...list, symbols: [...list.symbols] }
  }
  const quoteFor = (symbol: string): Quote => {
    const day = stubCandles(symbol, INTERVAL_MS['1d'], now() - 2 * 86_400_000, now())
    const last = day[day.length - 1]!
    const prev = day[day.length - 2]?.close ?? null
    const change = prev === null ? null : last.close - prev
    return {
      symbol,
      price: last.close,
      prevClose: prev,
      change,
      changePct: change === null || !prev ? null : (change / prev) * 100,
      marketTime: last.ts,
      provider: 'stub',
      fetchedAt: now(),
      stale: false
    }
  }

  return {
    lists: {
      getAll: (kind?: ListKind) =>
        lists.filter((l) => !kind || l.kind === kind).map((l) => ({ ...l, symbols: [...l.symbols] })),
      create: (kind, name) => {
        if (kind !== 'watchlist' && kind !== 'portfolio') throw new AppException('VALIDATION_ERROR', 'Invalid list kind')
        const trimmed = typeof name === 'string' ? name.trim() : ''
        if (!trimmed) throw new AppException('VALIDATION_ERROR', 'Name is required')
        if (lists.some((l) => l.kind === kind && l.name === trimmed)) {
          throw new AppException('CONFLICT', `A ${kind} named "${trimmed}" already exists`)
        }
        const ts = now()
        const list: List = { id: nextListId++, kind, name: trimmed, sortOrder: lists.length, symbols: [], createdAt: ts, updatedAt: ts }
        lists.push(list)
        return { ...list, symbols: [] }
      },
      rename: (id, name) => {
        const list = getList(id)
        const trimmed = typeof name === 'string' ? name.trim() : ''
        if (!trimmed) throw new AppException('VALIDATION_ERROR', 'Name is required')
        list.name = trimmed
        return touch(list)
      },
      remove: (id) => {
        getList(id)
        lists.splice(lists.findIndex((l) => l.id === id), 1)
        for (let i = transactions.length - 1; i >= 0; i--) if (transactions[i]!.portfolioId === id) transactions.splice(i, 1)
      },
      addSymbol: (id, symbol) => {
        const list = getList(id)
        const s = normalizeSymbol(symbol)
        if (!list.symbols.includes(s)) list.symbols.push(s)
        return touch(list)
      },
      removeSymbol: (id, symbol) => {
        const list = getList(id)
        const s = normalizeSymbol(symbol)
        list.symbols = list.symbols.filter((x) => x !== s)
        return touch(list)
      },
      reorder: (id, symbols) => {
        const list = getList(id)
        const next = symbols.map(normalizeSymbol)
        if (next.length !== list.symbols.length || next.some((s) => !list.symbols.includes(s))) {
          throw new AppException('VALIDATION_ERROR', 'Reorder must contain exactly the current symbols')
        }
        list.symbols = next
        return touch(list)
      }
    },
    symbols: {
      search: (query) => {
        const q = String(query ?? '').trim().toUpperCase()
        if (!q) return []
        return [{ symbol: q, name: `${q} (stub)`, exchange: 'NASDAQ', currency: 'USD' }]
      }
    },
    market: {
      getQuotes: (symbols) => symbols.map(normalizeSymbol).map(quoteFor),
      getCandles: (symbol, timeframe) => {
        const s = normalizeSymbol(symbol)
        if (!isTimeframe(timeframe)) throw new AppException('VALIDATION_ERROR', 'Invalid timeframe')
        const interval = TIMEFRAME_INTERVAL[timeframe]
        const to = now()
        const from = Math.max(timeframeStart(timeframe, to), to - 2000 * INTERVAL_MS[interval])
        return { symbol: s, interval, candles: stubCandles(s, INTERVAL_MS[interval], from, to), lastSyncedAt: status.lastSyncedAt, fromCache: false }
      },
      refresh: () => {
        status.lastSyncedAt = now()
        return { ...status }
      },
      getStatus: () => ({ ...status })
    },
    transactions: {
      list: (portfolioId, symbol) => {
        const s = symbol === undefined ? undefined : normalizeSymbol(symbol)
        return transactions
          .filter((t) => t.portfolioId === portfolioId && (!s || t.symbol === s))
          .sort((a, b) => b.executedAt - a.executedAt)
          .map((t) => ({ ...t }))
      },
      create: (tx) => {
        const list = getList(tx.portfolioId)
        if (list.kind !== 'portfolio') throw new AppException('VALIDATION_ERROR', 'Transactions require a portfolio')
        const created: Transaction = { ...tx, symbol: normalizeSymbol(tx.symbol), id: nextTxId++ }
        transactions.push(created)
        if (!list.symbols.includes(created.symbol)) list.symbols.push(created.symbol)
        return { ...created }
      },
      update: (id, tx) => {
        const idx = transactions.findIndex((t) => t.id === id)
        if (idx < 0) throw new AppException('NOT_FOUND', `Transaction ${id} not found`)
        const updated: Transaction = { ...tx, symbol: normalizeSymbol(tx.symbol), id }
        transactions[idx] = updated
        return { ...updated }
      },
      remove: (id) => {
        const idx = transactions.findIndex((t) => t.id === id)
        if (idx < 0) throw new AppException('NOT_FOUND', `Transaction ${id} not found`)
        transactions.splice(idx, 1)
      }
    },
    portfolio: {
      getSummary: (portfolioId) => {
        getList(portfolioId)
        return {
          portfolioId,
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
      getValueSeries: (portfolioId) => {
        getList(portfolioId)
        return { portfolioId, points: [], hasGaps: false }
      }
    },
    app: {
      getInfo: () => ({ version: opts.version, dbPath: opts.dbPath, schemaVersion: 0 })
    }
  }
}
