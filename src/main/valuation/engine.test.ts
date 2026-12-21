import { describe, expect, it } from 'vitest'
import { computeHoldings, computeValueSeries, replayPositions, summarize, DAY_MS, type ValuationTx } from './engine'

// Mon 2026-01-05 00:00 UTC
const MON = Date.UTC(2026, 0, 5)
const day = (n: number, hour = 15): number => MON + n * DAY_MS + hour * 3_600_000

let nextId = 1
const tx = (symbol: string, side: 'BUY' | 'SELL', quantity: number, price: number, executedAt: number, fee = 0): ValuationTx => ({
  id: nextId++,
  symbol,
  side,
  quantity,
  price,
  fee,
  executedAt
})

describe('replayPositions (average cost, §7)', () => {
  it('folds fees into cost on BUY and out of proceeds on SELL', () => {
    const p = replayPositions([
      tx('AAPL', 'BUY', 10, 100, day(0), 5), // cost 1005
      tx('AAPL', 'BUY', 10, 120, day(1), 5), // cost 2210, qty 20, avg 110.5
      tx('AAPL', 'SELL', 5, 130, day(2), 2) // realized 650 - 2 - 552.5 = 95.5
    ]).get('AAPL')!
    expect(p.quantity).toBe(15)
    expect(p.costBasis).toBeCloseTo(2210 - 552.5, 9)
    expect(p.realizedPnl).toBeCloseTo(95.5, 9)
  })

  it('applies transactions in time order, then by id, whatever the input order', () => {
    const buy = tx('X', 'BUY', 2, 10, day(0))
    const sell = tx('X', 'SELL', 2, 15, day(1))
    expect(replayPositions([sell, buy]).get('X')).toEqual({ quantity: 0, costBasis: 0, realizedPnl: 10 })
  })

  it('leaves exactly zero shares and cost after closing out with fractional quantities', () => {
    const p = replayPositions([
      tx('F', 'BUY', 0.1, 3, day(0)),
      tx('F', 'BUY', 0.2, 3, day(0)),
      tx('F', 'SELL', 0.3, 4, day(1))
    ]).get('F')!
    expect(p.quantity).toBe(0)
    expect(p.costBasis).toBe(0)
    expect(p.realizedPnl).toBeCloseTo(0.3, 9)
  })
})

describe('computeHoldings / summarize', () => {
  const txs = [tx('AAPL', 'BUY', 10, 100, day(0)), tx('MSFT', 'BUY', 2, 50, day(0)), tx('MSFT', 'SELL', 2, 60, day(1)), tx('ZZZ', 'BUY', 1, 7, day(0))]

  it('derives market value, unrealized P&L and day change from the price', () => {
    const h = computeHoldings(txs, new Map([['AAPL', { price: 110, prevClose: 105 }]]))
    expect(h.map((x) => x.symbol)).toEqual(['AAPL', 'MSFT', 'ZZZ'])
    expect(h[0]).toEqual({
      symbol: 'AAPL',
      quantity: 10,
      avgCost: 100,
      costBasis: 1000,
      lastPrice: 110,
      marketValue: 1100,
      unrealizedPnl: 100,
      unrealizedPnlPct: 10,
      realizedPnl: 0,
      dayChange: 50
    })
  })

  it('keeps closed positions for their realized P&L and nulls price fields when no price is known', () => {
    const [, msft, zzz] = computeHoldings(txs, new Map())
    expect(msft).toMatchObject({ quantity: 0, avgCost: 0, costBasis: 0, realizedPnl: 20, marketValue: null })
    expect(zzz).toMatchObject({ quantity: 1, lastPrice: null, unrealizedPnl: null, unrealizedPnlPct: null, dayChange: null })
  })

  it('totals ignore missing prices', () => {
    const h = computeHoldings(txs, new Map([['AAPL', { price: 110, prevClose: null }]]))
    expect(summarize(7, h, 123, true)).toMatchObject({
      portfolioId: 7,
      totalMarketValue: 1100,
      totalCostBasis: 1007,
      totalUnrealizedPnl: 100,
      totalRealizedPnl: 20,
      dayChange: 0,
      asOf: 123,
      stale: true
    })
  })
})

describe('computeValueSeries (§7)', () => {
  // Candles stamped at the US open (14:30 UTC), as Yahoo does.
  const c = (n: number, close: number): { ts: number; close: number } => ({ ts: day(n, 14.5), close })

  it('values end-of-day holdings, skips weekends and forward-fills a missing close', () => {
    const txs = [tx('A', 'BUY', 2, 10, day(0)), tx('A', 'BUY', 1, 13, day(2))]
    const closes = new Map([['A', [c(0, 11), c(1, 12), /* day 2 missing */ c(3, 14), c(4, 15), c(7, 16)]]])
    const { points, hasGaps } = computeValueSeries(txs, closes, 0, day(7))
    expect(hasGaps).toBe(false)
    expect(points.map((p) => (p.ts - MON) / DAY_MS)).toEqual([0, 1, 2, 3, 4, 7])
    expect(points.map((p) => p.value)).toEqual([22, 24, 36, 42, 45, 48])
    expect(points.map((p) => p.costBasis)).toEqual([20, 20, 33, 33, 33, 33])
  })

  it('contributes 0 and flags hasGaps when a held symbol has no close yet', () => {
    const txs = [tx('A', 'BUY', 1, 10, day(0)), tx('B', 'BUY', 1, 5, day(0))]
    const { points, hasGaps } = computeValueSeries(txs, new Map([['A', [c(0, 10)]], ['B', [c(1, 6)]]]), 0, day(1))
    expect(hasGaps).toBe(true)
    expect(points.map((p) => p.value)).toEqual([10, 16])
  })

  it('does not flag gaps for a symbol that is no longer held', () => {
    const txs = [tx('A', 'BUY', 1, 10, day(0)), tx('B', 'BUY', 1, 5, day(0, 10)), tx('B', 'SELL', 1, 5, day(0, 11))]
    expect(computeValueSeries(txs, new Map([['A', [c(0, 10)]]]), 0, day(0)).hasGaps).toBe(false)
  })

  it('starts at fromMs but still counts earlier transactions and closes', () => {
    const txs = [tx('A', 'BUY', 3, 10, day(0))]
    const { points } = computeValueSeries(txs, new Map([['A', [c(0, 10), c(1, 11)]]]), day(3, 0), day(4))
    expect(points).toEqual([
      { ts: MON + 3 * DAY_MS, value: 33, costBasis: 30 },
      { ts: MON + 4 * DAY_MS, value: 33, costBasis: 30 }
    ])
  })

  it('is empty without transactions or when the window ends before the first one', () => {
    expect(computeValueSeries([], new Map(), 0, day(5))).toEqual({ points: [], hasGaps: false })
    expect(computeValueSeries([tx('A', 'BUY', 1, 1, day(5))], new Map(), 0, day(1)).points).toEqual([])
  })
})
