// MarketService (ARCHITECTURE.md §6, §8): serves cached market data immediately, refreshes the cache
// from providers in the background, and tracks connectivity for the "Offline / Cached Data" badge.
import type { Database } from 'better-sqlite3'
import type { CandleSeries, Interval, MarketDataUpdatedEvent, MarketStatus, Quote, SymbolInfo, Timeframe } from '@shared/types'
import { AppException } from '@shared/errors'
import { SymbolsService } from '../services/symbols'
import { normalizeSymbol } from '../services/validate'
import { MarketCache, QUOTE_DATASET, RETENTION_MS, candleDataset } from './cache'
import { ProviderError } from './http'
import { DAY_MS, quoteChange, type MarketDataProvider } from './provider'
import { INTERVAL_MS, INTRADAY_INTERVALS, TIMEFRAME_INTERVAL, isTimeframe, timeframeStart } from './timeframe'

export interface MarketServiceOptions {
  db: Database
  /** In priority order: primary first, then fallbacks. */
  providers: MarketDataProvider[]
  isOnline: () => boolean
  now?: () => number
  onStatus?: (s: MarketStatus) => void
  onDataUpdated?: (e: MarketDataUpdatedEvent) => void
  /** Cached data older than this is reported as stale / fromCache. */
  staleAfterMs?: number
  /** Scheduler period (§6: every 60 s while online). */
  refreshIntervalMs?: number
}

type Task = { symbol: string; dataset: 'quote' } | { symbol: string; dataset: 'candles'; interval: Interval }

/** Outcome of one sync task. `connectivity` failures are the ones that say something about the network. */
type Outcome =
  | { ok: true; provider: string; symbol: string; dataset: string }
  | { ok: false; connectivity: boolean; notFound: boolean }

export const DEFAULT_STALE_AFTER_MS = 5 * 60_000
export const DEFAULT_REFRESH_INTERVAL_MS = 60_000
/** A dataset requested by the UI within this window counts as visible and is refreshed by the scheduler. */
const WATCH_WINDOW_MS = 10 * 60_000
/** Daily candles of listed symbols are re-synced by the scheduler at most this often. */
const DAILY_RESYNC_MS = 60 * 60_000
/** Bars re-fetched before the cached MAX(ts) to fix up partial bars (§6). */
const REFETCH_BARS = 2

const SYNCABLE_HORIZON_MS: Readonly<Partial<Record<Interval, number>>> = {
  // Yahoo serves 5m/15m for the last 60 days and 1h for the last 730 days.
  '5m': 59 * DAY_MS,
  '15m': 59 * DAY_MS,
  '1h': 729 * DAY_MS
}

const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e))

export class MarketService {
  private readonly cache: MarketCache
  private readonly symbolsService: SymbolsService
  private readonly now: () => number
  private readonly staleAfterMs: number
  private readonly refreshIntervalMs: number
  private readonly inflight = new Map<string, Promise<Outcome>>()
  private readonly watched = new Map<string, { symbol: string; interval: Interval; at: number }>()
  private status: MarketStatus
  private timer: ReturnType<typeof setInterval> | null = null
  private stopped = false

  constructor(private readonly opts: MarketServiceOptions) {
    if (!opts.providers.length) throw new Error('MarketService needs at least one provider')
    this.cache = new MarketCache(opts.db)
    this.symbolsService = new SymbolsService(opts.db)
    this.now = opts.now ?? Date.now
    this.staleAfterMs = opts.staleAfterMs ?? DEFAULT_STALE_AFTER_MS
    this.refreshIntervalMs = opts.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS
    this.status = {
      state: opts.isOnline() ? 'online' : 'offline',
      lastSyncedAt: this.cache.lastSuccessOverall(),
      activeProvider: null,
      pending: 0
    }
  }

  getStatus(): MarketStatus {
    return { ...this.status }
  }

  /** Cached quotes, immediately. A symbol with no cached quote falls back to its last two daily closes. */
  getQuotes(symbols: string[]): Quote[] {
    if (!Array.isArray(symbols)) throw new AppException('VALIDATION_ERROR', 'Symbols must be an array')
    const list = [...new Set(symbols.map(normalizeSymbol))]
    const cached = this.cache.getQuotes(list)
    const now = this.now()
    const out: Quote[] = []
    const refresh: string[] = []
    for (const symbol of list) {
      const q = cached.get(symbol)
      if (q) {
        const stale = this.isStale(q.fetchedAt, now)
        out.push({ ...q, stale })
        if (stale) refresh.push(symbol)
        continue
      }
      refresh.push(symbol)
      const bars = this.cache.lastCandles(symbol, '1d', 2)
      const last = bars[bars.length - 1]
      if (!last) continue
      const prevClose = bars.length > 1 ? bars[0]!.close : null
      out.push({
        symbol,
        price: last.close,
        prevClose,
        ...quoteChange(last.close, prevClose),
        marketTime: last.ts,
        provider: 'cache',
        fetchedAt: this.cache.getSyncState(symbol, candleDataset('1d')).lastSuccessAt ?? last.ts,
        stale: true
      })
    }
    if (refresh.length) this.background(refresh.map((symbol) => ({ symbol, dataset: 'quote' as const })))
    return out
  }

  /**
   * Cached candles for the timeframe's window, immediately; triggers a background refresh of that dataset.
   * Offline with an empty intraday cache, returns 1d candles instead and says so in `interval` (§8).
   */
  getCandles(symbol: string, timeframe: Timeframe): CandleSeries {
    const s = normalizeSymbol(symbol)
    if (!isTimeframe(timeframe)) throw new AppException('VALIDATION_ERROR', 'Invalid timeframe', { timeframe })
    const now = this.now()
    const from = timeframeStart(timeframe, now)
    let interval = TIMEFRAME_INTERVAL[timeframe]
    this.watched.set(`${s}|${interval}`, { symbol: s, interval, at: now })

    let candles = this.cache.getCandles(s, interval, from, now)
    const offline = this.status.state === 'offline' || !this.opts.isOnline()
    if (!candles.length && offline && INTRADAY_INTERVALS.has(interval)) {
      interval = '1d'
      candles = this.cache.getCandles(s, interval, from, now)
    }
    const lastSyncedAt = this.cache.getSyncState(s, candleDataset(interval)).lastSuccessAt
    const fresh = lastSyncedAt !== null && !this.isStale(lastSyncedAt, now)
    if (!offline && !fresh) this.background([{ symbol: s, dataset: 'candles', interval }])
    return { symbol: s, interval, candles, lastSyncedAt, fromCache: offline || !fresh }
  }

  /** Forces a sync of quotes + daily candles (+ any visible intraday series) for `symbols` (default: all listed). */
  async refresh(symbols?: string[]): Promise<MarketStatus> {
    if (symbols !== undefined && !Array.isArray(symbols)) throw new AppException('VALIDATION_ERROR', 'Symbols must be an array')
    const list = symbols ? [...new Set(symbols.map(normalizeSymbol))] : this.cache.listedSymbols()
    const tasks: Task[] = []
    for (const symbol of list) {
      tasks.push({ symbol, dataset: 'quote' }, { symbol, dataset: 'candles', interval: '1d' })
    }
    for (const w of this.visible()) {
      if (list.includes(w.symbol) && w.interval !== '1d') tasks.push({ symbol: w.symbol, dataset: 'candles', interval: w.interval })
    }
    await this.run(tasks)
    return this.getStatus()
  }

  /** One scheduler tick: quotes for listed symbols, visible series, and daily candles that are over an hour old. */
  async tick(): Promise<void> {
    const now = this.now()
    const tasks: Task[] = []
    for (const symbol of this.cache.listedSymbols()) {
      tasks.push({ symbol, dataset: 'quote' })
      const daily = this.cache.getSyncState(symbol, candleDataset('1d')).lastSuccessAt
      if (daily === null || now - daily >= DAILY_RESYNC_MS) tasks.push({ symbol, dataset: 'candles', interval: '1d' })
    }
    for (const w of this.visible()) {
      const last = this.cache.getSyncState(w.symbol, candleDataset(w.interval)).lastSuccessAt
      if (last === null || now - last >= this.refreshIntervalMs) tasks.push({ symbol: w.symbol, dataset: 'candles', interval: w.interval })
    }
    await this.run(tasks)
  }

  /** Initial sync on app start, then `tick()` every refreshIntervalMs. */
  start(): void {
    if (this.timer) return
    void this.refresh()
    this.timer = setInterval(() => void this.tick(), this.refreshIntervalMs)
    this.timer.unref?.()
  }

  /** Stops the scheduler; syncs still in flight finish without touching the DB. */
  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.stopped = true
  }

  /** Every cached 1d close up to `toMs` per symbol, for the valuation engine. Cache only; no refresh. */
  getDailyCloses(symbols: string[], toMs: number): Map<string, { ts: number; close: number }[]> {
    const out = new Map<string, { ts: number; close: number }[]>()
    for (const s of new Set(symbols)) {
      out.set(s, this.cache.getCandles(s, '1d', 0, toMs).map(({ ts, close }) => ({ ts, close })))
    }
    return out
  }

  /** Online: provider search (primary first). Offline or on provider failure: cached symbols. */
  async search(query: string): Promise<SymbolInfo[]> {
    const q = typeof query === 'string' ? query.trim() : ''
    if (!q) return []
    if (this.opts.isOnline()) {
      for (const p of this.opts.providers) {
        if (!p.searchSymbols) continue
        try {
          return await p.searchSymbols(q)
        } catch {
          // fall through to the next provider, then to the cache
        }
      }
    }
    return this.symbolsService.searchCached(q)
  }

  /**
   * Checks a ticker before it is added to a list (§8 lists:addSymbol). `unknown` only when a provider
   * positively said so; any network problem gives `unverified` and the symbol is accepted.
   */
  async verifySymbol(symbol: string): Promise<'valid' | 'unknown' | 'unverified'> {
    if (!this.opts.isOnline()) return 'unverified'
    const outcome = await this.sync({ symbol, dataset: 'quote' })
    if (outcome.ok) {
      this.opts.onDataUpdated?.({ symbols: [symbol], datasets: [QUOTE_DATASET] })
      return 'valid'
    }
    return outcome.notFound ? 'unknown' : 'unverified'
  }

  private isStale(ts: number, now: number): boolean {
    return this.status.state === 'offline' || now - ts > this.staleAfterMs
  }

  private visible(): { symbol: string; interval: Interval }[] {
    const cutoff = this.now() - WATCH_WINDOW_MS
    for (const [k, w] of this.watched) if (w.at < cutoff) this.watched.delete(k)
    return [...this.watched.values()]
  }

  /** Fire-and-forget refresh triggered by a read. Skips datasets attempted within the last refresh period. */
  private background(tasks: Task[]): void {
    if (!this.opts.isOnline()) return
    const cutoff = this.now() - this.refreshIntervalMs
    const due = tasks.filter((t) => {
      const dataset = t.dataset === 'quote' ? QUOTE_DATASET : candleDataset(t.interval)
      const attempted = this.cache.getSyncState(t.symbol, dataset).lastAttemptAt
      return attempted === null || attempted < cutoff
    })
    if (due.length) void this.run(due)
  }

  /** Runs sync tasks, then updates connectivity state and notifies the renderer. Never throws. */
  private async run(tasks: Task[]): Promise<void> {
    if (this.stopped) return
    if (!this.opts.isOnline()) {
      this.setStatus({ state: 'offline', activeProvider: null })
      return
    }
    if (!tasks.length) return
    this.setStatus({ pending: this.status.pending + tasks.length })
    const outcomes = await Promise.all(
      tasks.map((t) =>
        this.sync(t).finally(() => {
          this.status = { ...this.status, pending: Math.max(0, this.status.pending - 1) }
        })
      )
    )

    const ok = outcomes.filter((o): o is Extract<Outcome, { ok: true }> => o.ok)
    const connectivityFailures = outcomes.filter((o) => !o.ok && o.connectivity).length
    const primary = this.opts.providers[0]!.id
    const next: Partial<MarketStatus> = {}
    if (!ok.length && connectivityFailures) {
      next.state = 'offline'
      next.activeProvider = null
    } else if (ok.length) {
      const usedFallback = ok.some((o) => o.provider !== primary)
      next.state = usedFallback || connectivityFailures ? 'degraded' : 'online'
      next.activeProvider = ok.some((o) => o.provider === primary) ? primary : ok[0]!.provider
      next.lastSyncedAt = this.now()
    }
    this.setStatus(next, true)
    if (ok.length) {
      this.opts.onDataUpdated?.({
        symbols: [...new Set(ok.map((o) => o.symbol))],
        datasets: [...new Set(ok.map((o) => o.dataset))]
      })
    }
  }

  /** Syncs one dataset, de-duplicating concurrent requests for the same one. */
  private sync(task: Task): Promise<Outcome> {
    const dataset = task.dataset === 'quote' ? QUOTE_DATASET : candleDataset(task.interval)
    const key = `${task.symbol}|${dataset}`
    const existing = this.inflight.get(key)
    if (existing) return existing
    const p = this.syncOnce(task, dataset).finally(() => this.inflight.delete(key))
    this.inflight.set(key, p)
    return p
  }

  private async syncOnce(task: Task, dataset: string): Promise<Outcome> {
    const { symbol } = task
    const providers =
      task.dataset === 'quote' ? this.opts.providers : this.opts.providers.filter((p) => p.supportsInterval(task.interval))
    let connectivity = false
    let notFound = false
    const errors: string[] = []
    for (const p of providers) {
      if (this.stopped) return { ok: false, connectivity: false, notFound: false }
      try {
        if (task.dataset === 'quote') {
          const [q] = await p.getQuotes([symbol])
          if (!q) throw new ProviderError('not_found', `${p.id}: no quote for ${symbol}`)
          if (this.stopped) return { ok: false, connectivity: false, notFound: false }
          this.cache.saveQuote(q)
        } else {
          const now = this.now()
          const range = this.candleRange(symbol, task.interval, now)
          const candles = await p.getCandles(symbol, task.interval, range.from, now)
          if (this.stopped) return { ok: false, connectivity: false, notFound: false }
          this.cache.saveCandles(symbol, task.interval, candles, p.id, now)
        }
        this.cache.recordSuccess(symbol, dataset, this.now())
        return { ok: true, provider: p.id, symbol, dataset }
      } catch (e) {
        const kind = e instanceof ProviderError ? e.kind : 'bad_response'
        if (kind === 'network') connectivity = true
        if (kind === 'not_found') notFound = true
        errors.push(`${p.id}: ${errorMessage(e)}`)
      }
    }
    try {
      this.cache.recordFailure(symbol, dataset, this.now(), errors.join('; ') || 'No provider serves this dataset')
    } catch (e) {
      // The DB may already be closed when a request finishes during shutdown.
      console.warn('[market] could not record sync failure', e)
    }
    // A provider that answered "unknown symbol" is believed unless another one could not be reached;
    // a blocked or garbled fallback (bad_response) does not overrule it.
    return { ok: false, connectivity, notFound: notFound && !connectivity }
  }

  /** Incremental window: from MAX(ts) minus 2 bars, or the provider's full horizon on first sync (§6). */
  private candleRange(symbol: string, interval: Interval, now: number): { from: number } {
    const horizon = SYNCABLE_HORIZON_MS[interval] ?? RETENTION_MS[interval]
    const earliest = horizon === undefined ? 0 : now - horizon
    const max = this.cache.maxCandleTs(symbol, interval)
    return { from: max === null ? earliest : Math.max(earliest, max - REFETCH_BARS * INTERVAL_MS[interval]) }
  }

  private setStatus(patch: Partial<MarketStatus>, force = false): void {
    const next = { ...this.status, ...patch }
    const changed = (Object.keys(next) as (keyof MarketStatus)[]).some((k) => next[k] !== this.status[k])
    this.status = next
    if (changed || force) this.opts.onStatus?.({ ...next })
  }
}
