// Input validation for values arriving over IPC. The renderer is untrusted input: every handler
// re-checks types at runtime even though the TypeScript contract already describes them.
import type { ListKind } from '@shared/types'
import { AppException } from '@shared/errors'

const SYMBOL_RE = /^[A-Z0-9.\-^=]{1,15}$/
export const MAX_NAME_LENGTH = 100
export const MAX_NOTES_LENGTH = 2000

const invalid = (message: string, details?: unknown): AppException =>
  new AppException('VALIDATION_ERROR', message, details)

/** Trims and uppercases a ticker (symbols are stored uppercase, §5). */
export function normalizeSymbol(symbol: unknown): string {
  const s = typeof symbol === 'string' ? symbol.trim().toUpperCase() : ''
  if (!SYMBOL_RE.test(s)) throw invalid('Invalid symbol', { symbol })
  return s
}

export function requireId(id: unknown, what = 'id'): number {
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) throw invalid(`Invalid ${what}`, { [what]: id })
  return id
}

export function requireKind(kind: unknown): ListKind {
  if (kind !== 'watchlist' && kind !== 'portfolio') throw invalid('Invalid list kind', { kind })
  return kind
}

export function requireName(name: unknown): string {
  const n = typeof name === 'string' ? name.trim() : ''
  if (!n) throw invalid('Name is required')
  if (n.length > MAX_NAME_LENGTH) throw invalid(`Name must be at most ${MAX_NAME_LENGTH} characters`)
  return n
}

export function requireNumber(value: unknown, field: string, opts: { min: number; exclusive?: boolean }): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw invalid(`${field} must be a number`, { [field]: value })
  if (opts.exclusive ? value <= opts.min : value < opts.min) {
    throw invalid(`${field} must be ${opts.exclusive ? 'greater than' : 'at least'} ${opts.min}`, { [field]: value })
  }
  return value
}

/** Epoch milliseconds (UTC). */
export function requireTimestamp(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw invalid(`${field} must be a timestamp in epoch milliseconds`, { [field]: value })
  }
  return value
}

export function optionalNotes(notes: unknown): string | null {
  if (notes === null || notes === undefined) return null
  if (typeof notes !== 'string') throw invalid('Notes must be text')
  const n = notes.trim()
  if (n.length > MAX_NOTES_LENGTH) throw invalid(`Notes must be at most ${MAX_NOTES_LENGTH} characters`)
  return n || null
}
