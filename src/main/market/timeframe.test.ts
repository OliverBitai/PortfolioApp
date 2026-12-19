import { describe, expect, it } from 'vitest'
import { TIMEFRAME_INTERVAL, isTimeframe, timeframeStart } from './timeframe'

describe('timeframe mapping', () => {
  it('maps timeframes to intervals per ARCHITECTURE §8', () => {
    expect(TIMEFRAME_INTERVAL).toEqual({
      '1D': '5m',
      '5D': '15m',
      '1M': '1h',
      '3M': '1d',
      '6M': '1d',
      YTD: '1d',
      '1Y': '1d',
      '5Y': '1wk',
      MAX: '1wk'
    })
  })

  it('validates timeframe strings', () => {
    expect(isTimeframe('1Y')).toBe(true)
    expect(isTimeframe('2Y')).toBe(false)
    expect(isTimeframe('toString')).toBe(false)
  })

  it('computes window starts in UTC', () => {
    const now = Date.UTC(2026, 11, 19, 15, 0, 0)
    expect(timeframeStart('YTD', now)).toBe(Date.UTC(2026, 0, 1))
    expect(timeframeStart('1Y', now)).toBe(Date.UTC(2025, 11, 19))
    expect(timeframeStart('3M', now)).toBe(Date.UTC(2026, 8, 19))
    expect(timeframeStart('MAX', now)).toBe(0)
  })
})
