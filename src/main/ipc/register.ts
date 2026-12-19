import { ipcMain } from 'electron'
import { IPC_CHANNELS, type PortfolioApi, type Result } from '@shared/api'
import { ok, toAppError } from '@shared/errors'

type Unwrap<R> = R extends Promise<Result<infer T>> ? T : never

/** Server-side shape of one API namespace: same args, returns the bare value (or throws). */
type HandlerNamespace<NS> = {
  [K in keyof NS as NS[K] extends (...a: never[]) => Promise<Result<unknown>> ? K : never]: NS[K] extends (
    ...a: infer A
  ) => infer R
    ? (...a: A) => Unwrap<R> | Promise<Unwrap<R>>
    : never
}

/** Every invoke-able PortfolioApi method, implemented in the main process. Event subscriptions are excluded. */
export type ApiHandlers = { [NS in keyof PortfolioApi]: HandlerNamespace<PortfolioApi[NS]> }

const isSqliteError = (e: unknown): e is Error => e instanceof Error && e.name === 'SqliteError'

/** Wraps a handler so it always resolves to a Result and never rejects. */
export async function runHandler<T>(fn: () => T | Promise<T>): Promise<Result<T>> {
  try {
    return ok(await fn())
  } catch (e) {
    const error = isSqliteError(e) ? { code: 'DB_ERROR' as const, message: e.message } : toAppError(e)
    if (error.code === 'DB_ERROR') console.error('[ipc] database error', e)
    if (error.code === 'INTERNAL') console.error('[ipc] unexpected error', e)
    return { ok: false, error }
  }
}

export function registerIpc(handlers: ApiHandlers): () => void {
  const channels: string[] = []
  for (const ns of Object.keys(IPC_CHANNELS) as (keyof typeof IPC_CHANNELS)[]) {
    const methods = IPC_CHANNELS[ns] as Record<string, string>
    const impl = handlers[ns] as unknown as Record<string, (...a: unknown[]) => unknown>
    for (const [method, channel] of Object.entries(methods)) {
      const fn = impl[method]
      if (typeof fn !== 'function') throw new Error(`Missing IPC handler for ${channel}`)
      ipcMain.handle(channel, (_event, ...args: unknown[]) => runHandler(() => fn(...args)))
      channels.push(channel)
    }
  }
  return () => channels.forEach((c) => ipcMain.removeHandler(c))
}
