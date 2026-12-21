import { describe, expect, it } from 'vitest'
import { IPC_CHANNELS } from '@shared/api'
import { createStubHandlers } from './stubHandlers'
import { runHandler } from './register'

const make = () => createStubHandlers({ version: '0.0.0-test', dbPath: '/tmp/x.db', now: () => Date.UTC(2026, 11, 19) })

describe('stub IPC handlers', () => {
  it('implements every IPC channel', () => {
    const h = make() as unknown as Record<string, Record<string, unknown>>
    for (const [ns, methods] of Object.entries(IPC_CHANNELS)) {
      for (const m of Object.keys(methods)) expect(typeof h[ns]?.[m], `${ns}.${m}`).toBe('function')
    }
  })

  it('reports no DB recovery and accepts a dismiss', async () => {
    const h = make()
    expect(await runHandler(() => h.app.getInfo())).toEqual({
      ok: true,
      data: { version: '0.0.0-test', dbPath: '/tmp/x.db', schemaVersion: 0, dbRecovery: null }
    })
    expect(await runHandler(() => h.app.dismissDbRecovery())).toEqual({ ok: true, data: undefined })
  })

  it('wraps thrown AppExceptions into Result errors and never rejects', async () => {
    const h = make()
    const r = await runHandler(() => h.lists.rename(999, 'x'))
    expect(r).toEqual({ ok: false, error: { code: 'NOT_FOUND', message: 'List 999 not found' } })
    const dup = await runHandler(() => h.lists.create('watchlist', 'My Watchlist'))
    expect(dup.ok === false && dup.error.code).toBe('CONFLICT')
  })

  it('returns contract-shaped candle series', async () => {
    const r = await runHandler(() => make().market.getCandles('aapl', '1Y'))
    if (!r.ok) throw new Error(r.error.message)
    expect(r.data.symbol).toBe('AAPL')
    expect(r.data.interval).toBe('1d')
    expect(r.data.candles.length).toBeGreaterThan(300)
    const ts = r.data.candles.map((c) => c.ts)
    expect([...ts].sort((a, b) => a - b)).toEqual(ts)
  })
})
