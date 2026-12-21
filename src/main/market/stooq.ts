// Fallback provider: Stooq daily CSV (ARCHITECTURE.md §6). Daily bars only, US listings only.
import type { Candle, Interval } from '@shared/types'
import { ProviderError, type HttpClient } from './http'
import { DAY_MS, quoteChange, type MarketDataProvider, type ProviderQuote } from './provider'

export const STOOQ_BASE = 'https://stooq.com'

/** Days of history requested to build a quote (last close + previous close across weekends/holidays). */
const QUOTE_LOOKBACK_DAYS = 14

/** AAPL → aapl.us, BRK.B → brk-b.us; index tickers (^SPX) pass through lowercased. */
export function toStooqSymbol(symbol: string): string {
  const s = symbol.toLowerCase()
  return s.startsWith('^') ? s : `${s.replace(/\./g, '-')}.us`
}

const yyyymmdd = (ms: number): string => new Date(ms).toISOString().slice(0, 10).replace(/-/g, '')

/** Parses `Date,Open,High,Low,Close[,Volume]`. Stooq answers "No data" (HTTP 200) for unknown symbols. */
export function parseStooqCsv(text: string): Candle[] {
  const lines = text.trim().split(/\r?\n/)
  const header = lines[0]?.trim().toLowerCase() ?? ''
  if (!header.startsWith('date,open,high,low,close')) {
    if (/no data/i.test(text)) throw new ProviderError('not_found', 'Stooq: no data for symbol')
    throw new ProviderError('bad_response', 'Stooq returned an unexpected response')
  }
  const out: Candle[] = []
  for (const line of lines.slice(1)) {
    const [date, o, h, l, c, v] = line.split(',')
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date?.trim() ?? '')
    if (!m) continue
    const nums = [o, h, l, c].map(Number)
    if (nums.some((n) => !Number.isFinite(n))) continue
    const volume = Number(v)
    out.push({
      ts: Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])),
      open: nums[0]!,
      high: nums[1]!,
      low: nums[2]!,
      close: nums[3]!,
      volume: Number.isFinite(volume) ? volume : 0
    })
  }
  return out.sort((a, b) => a.ts - b.ts)
}

export class StooqProvider implements MarketDataProvider {
  readonly id = 'stooq' as const

  constructor(
    private readonly http: HttpClient,
    private readonly now: () => number = Date.now,
    private readonly base = STOOQ_BASE
  ) {}

  supportsInterval(interval: Interval): boolean {
    return interval === '1d'
  }

  private async daily(symbol: string, fromMs: number, toMs: number): Promise<Candle[]> {
    const url = `${this.base}/q/d/l/?s=${encodeURIComponent(toStooqSymbol(symbol))}&i=d&d1=${yyyymmdd(Math.max(0, fromMs))}&d2=${yyyymmdd(toMs)}`
    return parseStooqCsv(await this.http.getText(url))
  }

  async getQuotes(symbols: string[]): Promise<ProviderQuote[]> {
    const now = this.now()
    return Promise.all(
      symbols.map(async (symbol) => {
        const bars = await this.daily(symbol, now - QUOTE_LOOKBACK_DAYS * DAY_MS, now)
        const last = bars[bars.length - 1]
        if (!last) throw new ProviderError('not_found', `Stooq: no recent data for ${symbol}`)
        const prevClose = bars[bars.length - 2]?.close ?? null
        return {
          symbol,
          price: last.close,
          prevClose,
          ...quoteChange(last.close, prevClose),
          marketTime: last.ts,
          provider: 'stooq',
          fetchedAt: now,
          stale: false
        }
      })
    )
  }

  async getCandles(symbol: string, interval: Interval, fromMs: number, toMs: number): Promise<Candle[]> {
    if (!this.supportsInterval(interval)) throw new ProviderError('unsupported', `Stooq does not serve ${interval} candles`)
    return this.daily(symbol, fromMs, toMs)
  }
}
