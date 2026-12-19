import type { AppError, ErrorCode, Result } from './types'

export function ok<T>(data: T): Result<T> {
  return { ok: true, data }
}

export function err<T = never>(code: ErrorCode, message: string, details?: unknown): Result<T> {
  const error: AppError = details === undefined ? { code, message } : { code, message, details }
  return { ok: false, error }
}

/** Error thrown inside main-process services; converted to a Result at the IPC boundary. */
export class AppException extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: unknown
  ) {
    super(message)
    this.name = 'AppException'
  }
}

export function toAppError(e: unknown): AppError {
  if (e instanceof AppException) {
    return e.details === undefined
      ? { code: e.code, message: e.message }
      : { code: e.code, message: e.message, details: e.details }
  }
  const message = e instanceof Error ? e.message : String(e)
  return { code: 'INTERNAL', message }
}
