import type { Candle, Interval, Quote, SymbolInfo } from '@shared/types'

/** A quote as returned by a provider, optionally carrying symbol metadata learned along the way. */
export interface ProviderQuote extends Quote {
  info?: Partial<Omit<SymbolInfo, 'symbol'>>
}

/** ARCHITECTURE.md §6. Providers throw `ProviderError` (see ./http) on failure. */
export interface MarketDataProvider {
  readonly id: 'yahoo' | 'stooq'
  getQuotes(symbols: string[]): Promise<ProviderQuote[]>
  getCandles(symbol: string, interval: Interval, fromMs: number, toMs: number): Promise<Candle[]>
  searchSymbols?(query: string): Promise<SymbolInfo[]>
  /** Whether `getCandles` can serve this interval at all. */
  supportsInterval(interval: Interval): boolean
}

export const DAY_MS = 86_400_000

/** 00:00 UTC of the calendar day containing `ms`. */
export const utcDayStart = (ms: number): number => Math.floor(ms / DAY_MS) * DAY_MS

export function quoteChange(price: number, prevClose: number | null): Pick<Quote, 'change' | 'changePct'> {
  if (prevClose === null) return { change: null, changePct: null }
  const change = price - prevClose
  return { change, changePct: prevClose === 0 ? null : (change / prevClose) * 100 }
}
