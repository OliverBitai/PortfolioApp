// Valuation engine (ARCHITECTURE.md §7). Pure and deterministic: plain arrays in, plain objects out,
// no DB or clock access, so it can be tested with fixtures.
import type { Holding, PortfolioSummary, Transaction, ValuePoint } from '@shared/types'

export const DAY_MS = 86_400_000
/** Quantities within this of 0 count as a closed position (matches the oversell tolerance, §5). */
const QTY_EPSILON = 1e-9

export type ValuationTx = Pick<Transaction, 'id' | 'symbol' | 'side' | 'quantity' | 'price' | 'fee' | 'executedAt'>

export interface Position {
  quantity: number
  /** Total cost of the shares still held (fees on buys included). */
  costBasis: number
  realizedPnl: number
}

export interface PriceInfo {
  /** Latest quote price, or the last 1d close when no quote is cached. */
  price: number
  prevClose: number | null
}

export interface DailyClose {
  ts: number
  close: number
}

/** Replay order: executedAt, then insertion order (id). */
const byReplayOrder = (a: ValuationTx, b: ValuationTx): number => a.executedAt - b.executedAt || a.id - b.id

const emptyPosition = (): Position => ({ quantity: 0, costBasis: 0, realizedPnl: 0 })

/** Applies one transaction to a position with the weighted-average-cost method (§7). Mutates `p`. */
export function applyTransaction(p: Position, tx: ValuationTx): void {
  if (tx.side === 'BUY') {
    p.quantity += tx.quantity
    p.costBasis += tx.quantity * tx.price + tx.fee
    return
  }
  const avg = p.quantity > QTY_EPSILON ? p.costBasis / p.quantity : 0
  p.realizedPnl += tx.quantity * tx.price - tx.fee - tx.quantity * avg
  p.costBasis -= tx.quantity * avg
  p.quantity -= tx.quantity
  if (Math.abs(p.quantity) <= QTY_EPSILON) {
    // Drop float dust so a fully closed position has exactly 0 shares and 0 cost.
    p.quantity = 0
    p.costBasis = 0
  }
}

/** Replays every transaction (any order in, time order applied) into one position per symbol. */
export function replayPositions(txs: readonly ValuationTx[]): Map<string, Position> {
  const out = new Map<string, Position>()
  for (const tx of [...txs].sort(byReplayOrder)) {
    let p = out.get(tx.symbol)
    if (!p) out.set(tx.symbol, (p = emptyPosition()))
    applyTransaction(p, tx)
  }
  return out
}

/**
 * One Holding per symbol ever traded, sorted by symbol. Fully closed positions are included with
 * quantity 0 so their realized P&L stays visible. Price-derived fields are null when no price is known.
 */
export function computeHoldings(txs: readonly ValuationTx[], prices: ReadonlyMap<string, PriceInfo>): Holding[] {
  const positions = replayPositions(txs)
  return [...positions.keys()].sort().map((symbol) => {
    const p = positions.get(symbol)!
    const px = prices.get(symbol)
    const lastPrice = px ? px.price : null
    const marketValue = lastPrice === null ? null : p.quantity * lastPrice
    const unrealizedPnl = marketValue === null ? null : marketValue - p.costBasis
    return {
      symbol,
      quantity: p.quantity,
      avgCost: p.quantity > 0 ? p.costBasis / p.quantity : 0,
      costBasis: p.costBasis,
      lastPrice,
      marketValue,
      unrealizedPnl,
      unrealizedPnlPct: unrealizedPnl === null || p.costBasis <= 0 ? null : (unrealizedPnl / p.costBasis) * 100,
      realizedPnl: p.realizedPnl,
      dayChange: px && px.prevClose !== null ? p.quantity * (px.price - px.prevClose) : null
    }
  })
}

/** Portfolio totals. Holdings without a price add nothing to market value, unrealized P&L or day change. */
export function summarize(
  portfolioId: number,
  holdings: Holding[],
  asOf: number,
  stale: boolean
): PortfolioSummary {
  let totalMarketValue = 0
  let totalCostBasis = 0
  let totalUnrealizedPnl = 0
  let totalRealizedPnl = 0
  let dayChange = 0
  for (const h of holdings) {
    totalMarketValue += h.marketValue ?? 0
    totalCostBasis += h.costBasis
    totalUnrealizedPnl += h.unrealizedPnl ?? 0
    totalRealizedPnl += h.realizedPnl
    dayChange += h.dayChange ?? 0
  }
  return { portfolioId, holdings, totalMarketValue, totalCostBasis, totalUnrealizedPnl, totalRealizedPnl, dayChange, asOf, stale }
}

/** Start of the UTC day containing `ts`. */
export const utcDay = (ts: number): number => Math.floor(ts / DAY_MS) * DAY_MS

const isWeekend = (day: number): boolean => {
  const dow = new Date(day).getUTCDay()
  return dow === 0 || dow === 6
}

/**
 * Daily portfolio value series (§7). One point per UTC weekday from the day of the first transaction
 * (or `fromMs`, whichever is later) through the day of `toMs`; each point's `ts` is the start of that day.
 *
 * value(D) = Σ quantity held at end of D × close(symbol, D). A missing close is forward-filled from the
 * previous close; a held symbol with no close on or before D contributes 0 and sets `hasGaps`.
 * costBasis(D) is the cost of the shares held at end of D.
 *
 * `closes` holds each symbol's 1d candles (any order); a candle belongs to the UTC day of its `ts`.
 */
export function computeValueSeries(
  txs: readonly ValuationTx[],
  closes: ReadonlyMap<string, readonly DailyClose[]>,
  fromMs: number,
  toMs: number
): { points: ValuePoint[]; hasGaps: boolean } {
  const sorted = [...txs].sort(byReplayOrder)
  if (!sorted.length) return { points: [], hasGaps: false }

  const lastDay = utcDay(toMs)
  const firstDay = Math.max(utcDay(sorted[0]!.executedAt), utcDay(fromMs))
  if (firstDay > lastDay) return { points: [], hasGaps: false }

  // Per symbol: closes sorted by day, with a cursor that advances as days go by (forward-fill).
  const series = new Map<string, { days: number[]; values: number[]; i: number; last: number | null }>()
  for (const [symbol, list] of closes) {
    const byDay = new Map<number, number>()
    for (const c of [...list].sort((a, b) => a.ts - b.ts)) byDay.set(utcDay(c.ts), c.close)
    const days = [...byDay.keys()].sort((a, b) => a - b)
    series.set(symbol, { days, values: days.map((d) => byDay.get(d)!), i: 0, last: null })
  }
  const closeOn = (symbol: string, day: number): number | null => {
    const s = series.get(symbol)
    if (!s) return null
    while (s.i < s.days.length && s.days[s.i]! <= day) s.last = s.values[s.i++]!
    return s.last
  }

  const positions = new Map<string, Position>()
  let t = 0
  let hasGaps = false
  const points: ValuePoint[] = []
  for (let day = firstDay; day <= lastDay; day += DAY_MS) {
    const endOfDay = day + DAY_MS - 1
    while (t < sorted.length && sorted[t]!.executedAt <= endOfDay) {
      const tx = sorted[t++]!
      let p = positions.get(tx.symbol)
      if (!p) positions.set(tx.symbol, (p = emptyPosition()))
      applyTransaction(p, tx)
    }
    // Advance every cursor, so weekend closes (rare, but some feeds have them) still forward-fill.
    const prices = new Map<string, number | null>()
    for (const symbol of positions.keys()) prices.set(symbol, closeOn(symbol, day))
    if (isWeekend(day)) continue

    let value = 0
    let costBasis = 0
    for (const [symbol, p] of positions) {
      costBasis += p.costBasis
      if (p.quantity <= 0) continue
      const close = prices.get(symbol) ?? null
      if (close === null) hasGaps = true
      else value += p.quantity * close
    }
    points.push({ ts: day, value, costBasis })
  }
  return { points, hasGaps }
}
