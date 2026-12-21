// SQLite access for cached market data: quotes, candles, sync_state (ARCHITECTURE.md §5, §6).
import type { Database } from 'better-sqlite3'
import type { Candle, Interval } from '@shared/types'
import { ensureSymbol } from '../services/lists'
import { DAY_MS, type ProviderQuote } from './provider'

export interface CachedQuote {
  symbol: string
  price: number
  prevClose: number | null
  change: number | null
  changePct: number | null
  marketTime: number
  provider: string
  fetchedAt: number
}

export interface SyncState {
  lastSuccessAt: number | null
  lastAttemptAt: number | null
  lastError: string | null
}

/** §6 retention: 60 days of 5m/15m, 2 years of 1h, 1d/1wk forever. */
export const RETENTION_MS: Readonly<Partial<Record<Interval, number>>> = {
  '5m': 60 * DAY_MS,
  '15m': 60 * DAY_MS,
  '1h': 730 * DAY_MS
}

export const candleDataset = (interval: Interval): string => `candles:${interval}`
export const QUOTE_DATASET = 'quote'

export class MarketCache {
  constructor(private readonly db: Database) {}

  /** Upserts the quote and fills in symbol metadata the provider reported. */
  saveQuote(q: ProviderQuote): void {
    this.db.transaction(() => {
      ensureSymbol(this.db, q.symbol, q.fetchedAt)
      if (q.info) {
        this.db
          .prepare(
            `UPDATE symbols SET name = COALESCE(@name, name), exchange = COALESCE(@exchange, exchange),
             currency = COALESCE(@currency, currency) WHERE symbol = @symbol`
          )
          .run({ symbol: q.symbol, name: q.info.name ?? null, exchange: q.info.exchange ?? null, currency: q.info.currency ?? null })
      }
      this.db
        .prepare(
          `INSERT INTO quotes (symbol, price, prev_close, change, change_pct, market_time, provider, fetched_at)
           VALUES (@symbol, @price, @prevClose, @change, @changePct, @marketTime, @provider, @fetchedAt)
           ON CONFLICT (symbol) DO UPDATE SET price = excluded.price, prev_close = excluded.prev_close,
             change = excluded.change, change_pct = excluded.change_pct, market_time = excluded.market_time,
             provider = excluded.provider, fetched_at = excluded.fetched_at`
        )
        .run({
          symbol: q.symbol,
          price: q.price,
          prevClose: q.prevClose,
          change: q.change,
          changePct: q.changePct,
          marketTime: q.marketTime,
          provider: q.provider,
          fetchedAt: q.fetchedAt
        })
    })()
  }

  getQuotes(symbols: string[]): Map<string, CachedQuote> {
    const out = new Map<string, CachedQuote>()
    if (!symbols.length) return out
    const rows = this.db
      .prepare(
        `SELECT symbol, price, prev_close AS prevClose, change, change_pct AS changePct, market_time AS marketTime,
                provider, fetched_at AS fetchedAt
         FROM quotes WHERE symbol IN (SELECT value FROM json_each(?))`
      )
      .all(JSON.stringify(symbols)) as CachedQuote[]
    for (const r of rows) out.set(r.symbol, r)
    return out
  }

  saveCandles(symbol: string, interval: Interval, candles: Candle[], provider: string, now: number): void {
    const stmt = this.db.prepare(
      `INSERT INTO candles (symbol, interval, ts, open, high, low, close, volume, provider)
       VALUES (@symbol, @interval, @ts, @open, @high, @low, @close, @volume, @provider)
       ON CONFLICT (symbol, interval, ts) DO UPDATE SET open = excluded.open, high = excluded.high,
         low = excluded.low, close = excluded.close, volume = excluded.volume, provider = excluded.provider`
    )
    this.db.transaction(() => {
      ensureSymbol(this.db, symbol, now)
      for (const c of candles) stmt.run({ symbol, interval, provider, ...c })
      const keep = RETENTION_MS[interval]
      if (keep !== undefined) {
        this.db.prepare('DELETE FROM candles WHERE symbol = ? AND interval = ? AND ts < ?').run(symbol, interval, now - keep)
      }
    })()
  }

  getCandles(symbol: string, interval: Interval, fromMs: number, toMs: number): Candle[] {
    return this.db
      .prepare(
        `SELECT ts, open, high, low, close, volume FROM candles
         WHERE symbol = ? AND interval = ? AND ts >= ? AND ts <= ? ORDER BY ts`
      )
      .all(symbol, interval, fromMs, toMs) as Candle[]
  }

  /** The last `count` cached bars (oldest first). */
  lastCandles(symbol: string, interval: Interval, count: number): Candle[] {
    const rows = this.db
      .prepare(
        `SELECT ts, open, high, low, close, volume FROM candles
         WHERE symbol = ? AND interval = ? ORDER BY ts DESC LIMIT ?`
      )
      .all(symbol, interval, count) as Candle[]
    return rows.reverse()
  }

  maxCandleTs(symbol: string, interval: Interval): number | null {
    const v = this.db.prepare('SELECT MAX(ts) FROM candles WHERE symbol = ? AND interval = ?').pluck().get(symbol, interval)
    return typeof v === 'number' ? v : null
  }

  recordSuccess(symbol: string, dataset: string, ts: number): void {
    this.db
      .prepare(
        `INSERT INTO sync_state (symbol, dataset, last_success_at, last_attempt_at, last_error) VALUES (?, ?, ?, ?, NULL)
         ON CONFLICT (symbol, dataset) DO UPDATE SET last_success_at = excluded.last_success_at,
           last_attempt_at = excluded.last_attempt_at, last_error = NULL`
      )
      .run(symbol, dataset, ts, ts)
  }

  /** Records a failed attempt. Skipped for symbols that are not cached at all (e.g. a rejected unknown ticker). */
  recordFailure(symbol: string, dataset: string, ts: number, error: string): void {
    this.db
      .prepare(
        `INSERT INTO sync_state (symbol, dataset, last_success_at, last_attempt_at, last_error)
         SELECT @symbol, @dataset, NULL, @ts, @error WHERE EXISTS (SELECT 1 FROM symbols WHERE symbol = @symbol)
         ON CONFLICT (symbol, dataset) DO UPDATE SET last_attempt_at = excluded.last_attempt_at, last_error = excluded.last_error`
      )
      .run({ symbol, dataset, ts, error: error.slice(0, 500) })
  }

  getSyncState(symbol: string, dataset: string): SyncState {
    const row = this.db
      .prepare(
        `SELECT last_success_at AS lastSuccessAt, last_attempt_at AS lastAttemptAt, last_error AS lastError
         FROM sync_state WHERE symbol = ? AND dataset = ?`
      )
      .get(symbol, dataset) as SyncState | undefined
    return row ?? { lastSuccessAt: null, lastAttemptAt: null, lastError: null }
  }

  /** Most recent successful sync of anything; seeds `MarketStatus.lastSyncedAt` at startup. */
  lastSuccessOverall(): number | null {
    const v = this.db.prepare('SELECT MAX(last_success_at) FROM sync_state').pluck().get()
    return typeof v === 'number' ? v : null
  }

  /** Every symbol on any watchlist or portfolio: the set the scheduler keeps fresh. */
  listedSymbols(): string[] {
    return this.db.prepare('SELECT DISTINCT symbol FROM list_symbols ORDER BY symbol').pluck().all() as string[]
  }
}
