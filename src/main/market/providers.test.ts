import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createHttpClient, createLimiter, ProviderError, type HttpClient } from './http'
import { StooqProvider, parseStooqCsv, toStooqSymbol } from './stooq'
import { YahooProvider } from './yahoo'

const fixture = (name: string): string => readFileSync(join(__dirname, '__fixtures__', name), 'utf8')
const D = (y: number, m: number, d: number): number => Date.UTC(y, m - 1, d)
const NOW = D(2024, 1, 5) + 12 * 3_600_000

/** Fake HTTP client: answers by URL substring, records every requested URL. */
function fakeHttp(routes: Record<string, string | ProviderError>): HttpClient & { urls: string[] } {
  const urls: string[] = []
  return {
    urls,
    getText: async (url) => {
      urls.push(url)
      const key = Object.keys(routes).find((k) => url.includes(k))
      if (key === undefined) throw new Error(`unexpected URL ${url}`)
      const r = routes[key]!
      if (r instanceof ProviderError) throw r
      return r
    }
  }
}

const expectKind = async (p: Promise<unknown>, kind: string): Promise<void> => {
  await expect(p).rejects.toBeInstanceOf(ProviderError)
  await expect(p).rejects.toMatchObject({ kind })
}

describe('YahooProvider', () => {
  it('maps daily bars to 00:00 UTC of the exchange trading date and drops null bars', async () => {
    const http = fakeHttp({ 'interval=1d&period1': fixture('yahoo-chart-1d.json') })
    const y = new YahooProvider(http, () => NOW)
    const candles = await y.getCandles('AAPL', '1d', D(2024, 1, 1), NOW)
    expect(candles.map((c) => c.ts)).toEqual([D(2024, 1, 2), D(2024, 1, 3), D(2024, 1, 4)])
    expect(candles[0]).toEqual({ ts: D(2024, 1, 2), open: 187.15, high: 188.44, low: 183.89, close: 185.64, volume: 82488700 })
    expect(http.urls[0]).toBe(
      `https://query1.finance.yahoo.com/v8/finance/chart/AAPL?interval=1d&period1=${D(2024, 1, 1) / 1000}&period2=${NOW / 1000}`
    )
  })

  it('keeps intraday timestamps as-is, maps 1h to 60m and defaults a missing volume to 0', async () => {
    const http = fakeHttp({ 'chart/AAPL': fixture('yahoo-chart-5m.json') })
    const y = new YahooProvider(http)
    const candles = await y.getCandles('AAPL', '5m', 0, NOW)
    expect(candles.map((c) => c.ts)).toEqual([1704396900000, 1704397200000, 1704397500000])
    expect(candles[2]!.volume).toBe(0)
    await y.getCandles('AAPL', '1h', 0, NOW)
    expect(http.urls[1]).toContain('interval=60m')
  })

  it('builds a quote with change and symbol metadata from the chart meta', async () => {
    const y = new YahooProvider(fakeHttp({ 'range=1d': fixture('yahoo-quote.json') }), () => NOW)
    const [q] = await y.getQuotes(['AAPL'])
    expect(q).toMatchObject({
      symbol: 'AAPL',
      price: 181.91,
      prevClose: 184.25,
      marketTime: 1704402000000,
      provider: 'yahoo',
      fetchedAt: NOW,
      stale: false,
      info: { name: 'Apple Inc.', exchange: 'NasdaqGS', currency: 'USD' }
    })
    expect(q!.change).toBeCloseTo(-2.34, 9)
    expect(q!.changePct).toBeCloseTo((-2.34 / 184.25) * 100, 9)
  })

  it('reports unknown symbols as not_found and garbage as bad_response', async () => {
    await expectKind(new YahooProvider(fakeHttp({ chart: fixture('yahoo-not-found.json') })).getQuotes(['ZZZZ']), 'not_found')
    await expectKind(new YahooProvider(fakeHttp({ chart: '<html>' })).getCandles('AAPL', '1d', 0, 1), 'bad_response')
  })

  it('searches and drops results that are not valid tickers', async () => {
    const y = new YahooProvider(fakeHttp({ '/v1/finance/search?q=apple': fixture('yahoo-search.json') }))
    expect(await y.searchSymbols('apple')).toEqual([
      { symbol: 'AAPL', name: 'Apple Inc.', exchange: 'NASDAQ', currency: 'USD' },
      { symbol: 'AAPL.NE', name: 'APPLE CDR', exchange: 'NEO', currency: 'USD' }
    ])
  })
})

describe('StooqProvider', () => {
  it('maps tickers to Stooq symbols', () => {
    expect(toStooqSymbol('AAPL')).toBe('aapl.us')
    expect(toStooqSymbol('BRK.B')).toBe('brk-b.us')
    expect(toStooqSymbol('^SPX')).toBe('^spx')
  })

  it('parses the daily CSV into 00:00 UTC bars', async () => {
    const http = fakeHttp({ 's=aapl.us&i=d': fixture('stooq-aapl.csv') })
    const s = new StooqProvider(http)
    const candles = await s.getCandles('AAPL', '1d', D(2024, 1, 1), D(2024, 1, 5))
    expect(candles.map((c) => [c.ts, c.close])).toEqual([
      [D(2024, 1, 2), 185.64],
      [D(2024, 1, 3), 184.25],
      [D(2024, 1, 4), 181.91]
    ])
    expect(http.urls[0]).toBe('https://stooq.com/q/d/l/?s=aapl.us&i=d&d1=20240101&d2=20240105')
  })

  it('builds a quote from the last two daily closes', async () => {
    const s = new StooqProvider(fakeHttp({ 'aapl.us': fixture('stooq-aapl.csv') }), () => NOW)
    const [q] = await s.getQuotes(['AAPL'])
    expect(q).toMatchObject({ symbol: 'AAPL', price: 181.91, prevClose: 184.25, marketTime: D(2024, 1, 4), provider: 'stooq', fetchedAt: NOW })
  })

  it('serves daily only and reports "No data" as not_found', async () => {
    const s = new StooqProvider(fakeHttp({ stooq: fixture('stooq-no-data.csv') }))
    expect(s.supportsInterval('5m')).toBe(false)
    await expectKind(s.getCandles('AAPL', '5m', 0, 1), 'unsupported')
    await expectKind(s.getCandles('ZZZZ', '1d', 0, 1), 'not_found')
    expect(() => parseStooqCsv('<html>')).toThrow(ProviderError)
  })
})

describe('createHttpClient', () => {
  const res = (status: number, body = ''): Response => new Response(body, { status })

  it('retries a transient failure once with backoff, then succeeds', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(res(503)).mockResolvedValueOnce(res(200, 'ok'))
    const sleep = vi.fn(async () => {})
    const http = createHttpClient({ fetch, sleep, backoffMs: 100 })
    expect(await http.getText('u')).toBe('ok')
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(sleep).toHaveBeenCalledWith(100)
  })

  it('gives up after one retry with a network error, and never retries a 404', async () => {
    const fetch = vi.fn().mockRejectedValue(new TypeError('fetch failed'))
    const http = createHttpClient({ fetch, sleep: async () => {} })
    await expectKind(http.getText('u'), 'network')
    expect(fetch).toHaveBeenCalledTimes(2)

    const fetch404 = vi.fn().mockResolvedValue(res(404))
    await expectKind(createHttpClient({ fetch: fetch404, sleep: async () => {} }).getText('u'), 'not_found')
    expect(fetch404).toHaveBeenCalledTimes(1)
  })

  it('aborts a request that exceeds the timeout', async () => {
    const fetch = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))))
    )
    const http = createHttpClient({ fetch, timeoutMs: 5, retries: 0 })
    await expect(http.getText('u')).rejects.toMatchObject({ kind: 'network', message: expect.stringContaining('timed out') })
  })

  it('limits concurrency', async () => {
    const limit = createLimiter(2)
    let active = 0
    let peak = 0
    const task = async (): Promise<void> => {
      active++
      peak = Math.max(peak, active)
      await new Promise((r) => setTimeout(r, 5))
      active--
    }
    await Promise.all(Array.from({ length: 6 }, () => limit(task)))
    expect(peak).toBe(2)
  })
})
