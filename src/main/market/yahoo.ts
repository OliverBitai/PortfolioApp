// Primary provider: Yahoo Finance public chart + search endpoints (ARCHITECTURE.md §6).
import type { Candle, Interval, SymbolInfo } from '@shared/types'
import { ProviderError, type HttpClient } from './http'
import { quoteChange, utcDayStart, type MarketDataProvider, type ProviderQuote } from './provider'

export const YAHOO_BASE = 'https://query1.finance.yahoo.com'

const YAHOO_INTERVAL: Readonly<Record<Interval, string>> = {
  '5m': '5m',
  '15m': '15m',
  '1h': '60m',
  '1d': '1d',
  '1wk': '1wk'
}

const SYMBOL_RE = /^[A-Z0-9.\-^=]{1,15}$/

interface ChartMeta {
  symbol?: string
  currency?: string | null
  exchangeName?: string
  fullExchangeName?: string
  longName?: string
  shortName?: string
  regularMarketPrice?: number
  regularMarketTime?: number
  previousClose?: number
  chartPreviousClose?: number
  gmtoffset?: number
}

interface ChartResult {
  meta: ChartMeta
  timestamp?: number[]
  indicators?: {
    quote?: {
      open?: (number | null)[]
      high?: (number | null)[]
      low?: (number | null)[]
      close?: (number | null)[]
      volume?: (number | null)[]
    }[]
  }
}

interface ChartResponse {
  chart?: { result?: ChartResult[] | null; error?: { code?: string; description?: string } | null }
}

interface SearchResponse {
  quotes?: { symbol?: string; shortname?: string; longname?: string; exchDisp?: string; exchange?: string; quoteType?: string }[]
}

function parseJson<T>(text: string, url: string): T {
  try {
    return JSON.parse(text) as T
  } catch {
    throw new ProviderError('bad_response', `Yahoo returned invalid JSON: ${url}`)
  }
}

/** Unwraps a chart response; Yahoo reports unknown symbols as `chart.error.code = "Not Found"`. */
export function parseChart(text: string, url = 'chart'): ChartResult {
  const json = parseJson<ChartResponse>(text, url)
  const error = json.chart?.error
  if (error) {
    const kind = /not found/i.test(error.code ?? '') ? 'not_found' : 'bad_response'
    throw new ProviderError(kind, `Yahoo: ${error.description ?? error.code ?? 'error'}`)
  }
  const result = json.chart?.result?.[0]
  if (!result?.meta) throw new ProviderError('bad_response', `Yahoo returned no chart data: ${url}`)
  return result
}

/**
 * Converts a chart result to candles. Bars with a missing OHLC value are dropped.
 * Daily/weekly bars are stamped 00:00 UTC of the exchange-local trading date (§5).
 */
export function chartToCandles(result: ChartResult, interval: Interval): Candle[] {
  const ts = result.timestamp ?? []
  const q = result.indicators?.quote?.[0]
  if (!q) return []
  const daily = interval === '1d' || interval === '1wk'
  const offsetMs = (result.meta.gmtoffset ?? 0) * 1000
  const byTs = new Map<number, Candle>()
  ts.forEach((t, i) => {
    const open = q.open?.[i]
    const high = q.high?.[i]
    const low = q.low?.[i]
    const close = q.close?.[i]
    if (open == null || high == null || low == null || close == null) return
    const ms = daily ? utcDayStart(t * 1000 + offsetMs) : t * 1000
    byTs.set(ms, { ts: ms, open, high, low, close, volume: q.volume?.[i] ?? 0 })
  })
  return [...byTs.values()].sort((a, b) => a.ts - b.ts)
}

export function chartToQuote(symbol: string, result: ChartResult, fetchedAt: number): ProviderQuote {
  const m = result.meta
  if (typeof m.regularMarketPrice !== 'number') throw new ProviderError('bad_response', `Yahoo returned no price for ${symbol}`)
  const prevClose = m.previousClose ?? m.chartPreviousClose ?? null
  return {
    symbol,
    price: m.regularMarketPrice,
    prevClose,
    ...quoteChange(m.regularMarketPrice, prevClose),
    marketTime: typeof m.regularMarketTime === 'number' ? m.regularMarketTime * 1000 : fetchedAt,
    provider: 'yahoo',
    fetchedAt,
    stale: false,
    info: {
      name: m.longName ?? m.shortName ?? null,
      exchange: m.fullExchangeName ?? m.exchangeName ?? null,
      ...(m.currency ? { currency: m.currency } : {})
    }
  }
}

export function parseSearch(text: string): SymbolInfo[] {
  const json = parseJson<SearchResponse>(text, 'search')
  const out: SymbolInfo[] = []
  for (const r of json.quotes ?? []) {
    const symbol = r.symbol?.toUpperCase()
    if (!symbol || !SYMBOL_RE.test(symbol)) continue
    out.push({ symbol, name: r.longname ?? r.shortname ?? null, exchange: r.exchDisp ?? r.exchange ?? null, currency: 'USD' })
  }
  return out
}

export class YahooProvider implements MarketDataProvider {
  readonly id = 'yahoo' as const

  constructor(
    private readonly http: HttpClient,
    private readonly now: () => number = Date.now,
    private readonly base = YAHOO_BASE
  ) {}

  supportsInterval(): boolean {
    return true
  }

  async getQuotes(symbols: string[]): Promise<ProviderQuote[]> {
    return Promise.all(
      symbols.map(async (symbol) => {
        const url = `${this.base}/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=1d`
        return chartToQuote(symbol, parseChart(await this.http.getText(url), url), this.now())
      })
    )
  }

  async getCandles(symbol: string, interval: Interval, fromMs: number, toMs: number): Promise<Candle[]> {
    const p1 = Math.max(0, Math.floor(fromMs / 1000))
    const p2 = Math.ceil(toMs / 1000)
    const url = `${this.base}/v8/finance/chart/${encodeURIComponent(symbol)}?interval=${YAHOO_INTERVAL[interval]}&period1=${p1}&period2=${p2}`
    return chartToCandles(parseChart(await this.http.getText(url), url), interval)
  }

  async searchSymbols(query: string): Promise<SymbolInfo[]> {
    const url = `${this.base}/v1/finance/search?q=${encodeURIComponent(query)}&quotesCount=10&newsCount=0`
    return parseSearch(await this.http.getText(url))
  }
}
