import { existsSync, mkdirSync, renameSync } from 'node:fs'
import { dirname } from 'node:path'
import Database from 'better-sqlite3'
import { MIGRATIONS, type Migration } from './migrations'
import { runMigrations } from './migrate'
import { seedDefaults } from './seed'

export type Db = Database.Database

export interface OpenDbOptions {
  now?: () => number
  migrations?: readonly Migration[]
}

export interface OpenDbResult {
  db: Db
  schemaVersion: number
  /** Set when the previous file was unreadable and was moved aside to this path (ARCHITECTURE.md §4). */
  recoveredFrom: string | null
}

/** app_settings key recording the last corrupt-DB recovery, so the UI can show a one-time notice. */
export const DB_RECOVERY_SETTING = 'db.recovery'

const CORRUPT_CODES = /^SQLITE_(CORRUPT|NOTADB)/

function isCorruption(e: unknown): boolean {
  if (e instanceof CorruptDatabaseError) return true
  const code = (e as { code?: unknown } | null)?.code
  return typeof code === 'string' && CORRUPT_CODES.test(code)
}

class CorruptDatabaseError extends Error {}

function initialize(path: string, now: () => number, migrations: readonly Migration[]): OpenDbResult {
  const db = new Database(path)
  try {
    // Reading the journal mode is the first access to the file header, so a non-SQLite file fails here.
    db.pragma('journal_mode = WAL')
    db.pragma('foreign_keys = ON')
    const check = db.pragma('quick_check', { simple: true })
    if (check !== 'ok') throw new CorruptDatabaseError(`quick_check failed: ${String(check)}`)
    const schemaVersion = runMigrations(db, migrations)
    seedDefaults(db, now)
    return { db, schemaVersion, recoveredFrom: null }
  } catch (e) {
    db.close()
    throw e
  }
}

/**
 * Opens (creating if needed) the app database and brings it to the latest schema:
 * WAL + foreign keys → pending migrations → default watchlist seed.
 *
 * A corrupt or non-SQLite file is renamed to `<path>.corrupt-<ts>` (with its -wal/-shm sidecars)
 * and a fresh DB is created in its place. Any other failure (permissions, newer schema) is thrown.
 */
export function openDatabase(path: string, opts: OpenDbOptions = {}): OpenDbResult {
  const now = opts.now ?? Date.now
  const migrations = opts.migrations ?? MIGRATIONS
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })

  try {
    return initialize(path, now, migrations)
  } catch (e) {
    if (path === ':memory:' || !isCorruption(e)) throw e
    const movedTo = `${path}.corrupt-${now()}`
    renameSync(path, movedTo)
    for (const suffix of ['-wal', '-shm']) {
      if (existsSync(path + suffix)) renameSync(path + suffix, movedTo + suffix)
    }
    console.warn(`[db] ${path} is corrupt (${(e as Error).message}); moved to ${movedTo}`)

    const result = initialize(path, now, migrations)
    result.db
      .prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
      .run(DB_RECOVERY_SETTING, JSON.stringify({ movedTo, at: now(), reason: (e as Error).message }))
    return { ...result, recoveredFrom: movedTo }
  }
}
