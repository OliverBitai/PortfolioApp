// Shared HTTP plumbing for market data providers (ARCHITECTURE.md §6):
// 10 s timeout per request, 1 retry with backoff, and at most 4 requests in flight across all providers.

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>

/**
 * - `network`: no usable answer (timeout, DNS, connection refused, 5xx, 429). Counts against connectivity.
 * - `not_found`: the provider answered and does not know the symbol. Not a connectivity problem.
 * - `bad_response`: the provider answered with something we cannot parse.
 * - `unsupported`: the provider cannot serve this request at all (e.g. intraday from Stooq).
 */
export type ProviderErrorKind = 'network' | 'not_found' | 'bad_response' | 'unsupported'

export class ProviderError extends Error {
  constructor(
    readonly kind: ProviderErrorKind,
    message: string,
    readonly status?: number
  ) {
    super(message)
    this.name = 'ProviderError'
  }
}

export interface HttpClient {
  getText(url: string): Promise<string>
}

export interface HttpClientOptions {
  fetch: FetchFn
  timeoutMs?: number
  retries?: number
  backoffMs?: number
  concurrency?: number
  sleep?: (ms: number) => Promise<void>
  headers?: Record<string, string>
}

export const DEFAULT_TIMEOUT_MS = 10_000
export const DEFAULT_RETRIES = 1
export const DEFAULT_BACKOFF_MS = 500
export const DEFAULT_CONCURRENCY = 4

const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** Runs at most `max` tasks at once; the rest wait in FIFO order. */
export function createLimiter(max: number): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0
  const queue: (() => void)[] = []
  const release = (): void => {
    active--
    queue.shift()?.()
  }
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active >= max) await new Promise<void>((resolve) => queue.push(resolve))
    active++
    try {
      return await task()
    } finally {
      release()
    }
  }
}

function classifyStatus(status: number, url: string): ProviderError {
  if (status === 404) return new ProviderError('not_found', `Not found (HTTP 404): ${url}`, status)
  if (status === 429 || status >= 500) return new ProviderError('network', `HTTP ${status}: ${url}`, status)
  return new ProviderError('bad_response', `HTTP ${status}: ${url}`, status)
}

export function createHttpClient(opts: HttpClientOptions): HttpClient {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const retries = opts.retries ?? DEFAULT_RETRIES
  const backoffMs = opts.backoffMs ?? DEFAULT_BACKOFF_MS
  const sleep = opts.sleep ?? realSleep
  const limit = createLimiter(opts.concurrency ?? DEFAULT_CONCURRENCY)

  const once = async (url: string): Promise<string> => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const res = await opts.fetch(url, { signal: controller.signal, headers: opts.headers })
      if (!res.ok) throw classifyStatus(res.status, url)
      return await res.text()
    } catch (e) {
      if (e instanceof ProviderError) throw e
      const reason = controller.signal.aborted ? `timed out after ${timeoutMs} ms` : e instanceof Error ? e.message : String(e)
      throw new ProviderError('network', `Request failed (${reason}): ${url}`)
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    getText: (url) =>
      limit(async () => {
        for (let attempt = 0; ; attempt++) {
          try {
            return await once(url)
          } catch (e) {
            // Only transient failures are worth a retry; a 404 or a parse problem will not change.
            if (!(e instanceof ProviderError) || e.kind !== 'network' || attempt >= retries) throw e
            await sleep(backoffMs * 2 ** attempt)
          }
        }
      })
  }
}
