import type { Interval, Timeframe } from '@shared/types'

const DAY_MS = 86_400_000

/** ARCHITECTURE.md §8: 1D→5m, 5D→15m, 1M→1h, 3M/6M/YTD/1Y→1d, 5Y/MAX→1wk. */
export const TIMEFRAME_INTERVAL: Readonly<Record<Timeframe, Interval>> = {
  '1D': '5m',
  '5D': '15m',
  '1M': '1h',
  '3M': '1d',
  '6M': '1d',
  YTD: '1d',
  '1Y': '1d',
  '5Y': '1wk',
  MAX: '1wk'
}

export const INTRADAY_INTERVALS: ReadonlySet<Interval> = new Set(['5m', '15m', '1h'])

export const INTERVAL_MS: Readonly<Record<Interval, number>> = {
  '5m': 5 * 60_000,
  '15m': 15 * 60_000,
  '1h': 3_600_000,
  '1d': DAY_MS,
  '1wk': 7 * DAY_MS
}

export function isTimeframe(v: unknown): v is Timeframe {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(TIMEFRAME_INTERVAL, v)
}

/**
 * Start of the window (UTC ms) covered by a timeframe, ending at `nowMs`.
 * 1D/5D look back a few extra calendar days so weekends/holidays still yield bars.
 * MAX returns 0 (all history).
 */
export function timeframeStart(tf: Timeframe, nowMs: number): number {
  const now = new Date(nowMs)
  switch (tf) {
    case '1D':
      return nowMs - 4 * DAY_MS
    case '5D':
      return nowMs - 9 * DAY_MS
    case '1M':
      return Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, now.getUTCDate())
    case '3M':
      return Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 3, now.getUTCDate())
    case '6M':
      return Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 6, now.getUTCDate())
    case 'YTD':
      return Date.UTC(now.getUTCFullYear(), 0, 1)
    case '1Y':
      return Date.UTC(now.getUTCFullYear() - 1, now.getUTCMonth(), now.getUTCDate())
    case '5Y':
      return Date.UTC(now.getUTCFullYear() - 5, now.getUTCMonth(), now.getUTCDate())
    case 'MAX':
      return 0
  }
}
