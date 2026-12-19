import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DB_RECOVERY_SETTING, openDatabase, type Db } from './connection'
import { getSchemaVersion, runMigrations } from './migrate'
import { MIGRATIONS } from './migrations'
import { DEFAULT_WATCHLIST_NAME } from './seed'

const NOW = 1_766_000_000_000
const now = (): number => NOW

let dir: string
let path: string
const open: Db[] = []
function openDb(p = path): ReturnType<typeof openDatabase> {
  const r = openDatabase(p, { now })
  open.push(r.db)
  return r
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'portfolio-db-'))
  path = join(dir, 'portfolio.db')
})
afterEach(() => {
  open.splice(0).forEach((db) => db.open && db.close())
  rmSync(dir, { recursive: true, force: true })
})

const tables = (db: Db): string[] =>
  (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map(
    (r) => r.name
  )

describe('openDatabase', () => {
  it('creates a fresh DB with WAL, foreign keys, schema v1 and the default watchlist', () => {
    const { db, schemaVersion, recoveredFrom } = openDb()
    expect(schemaVersion).toBe(MIGRATIONS.length)
    expect(recoveredFrom).toBeNull()
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal')
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1)
    expect(tables(db)).toEqual(
      ['app_settings', 'candles', 'list_symbols', 'lists', 'quotes', 'symbols', 'sync_state', 'transactions'].sort()
    )
    expect(db.prepare('SELECT kind, name, created_at FROM lists').all()).toEqual([
      { kind: 'watchlist', name: DEFAULT_WATCHLIST_NAME, created_at: NOW }
    ])
  })

  it('keeps data across reopen and does not re-seed or re-migrate', () => {
    const first = openDb()
    first.db.prepare("INSERT INTO lists (kind, name, created_at, updated_at) VALUES ('portfolio', 'P', 1, 1)").run()
    first.db.close()

    const { db, schemaVersion } = openDb()
    expect(schemaVersion).toBe(1)
    expect((db.prepare('SELECT name FROM lists ORDER BY id').all() as { name: string }[]).map((r) => r.name)).toEqual([
      DEFAULT_WATCHLIST_NAME,
      'P'
    ])
  })

  it('re-seeds the default watchlist when every list was deleted', () => {
    openDb().db.exec('DELETE FROM lists')
    const { db } = openDb()
    expect(db.prepare('SELECT name FROM lists').all()).toEqual([{ name: DEFAULT_WATCHLIST_NAME }])
  })

  it('moves a corrupt file aside, starts fresh and records the recovery', () => {
    writeFileSync(path, 'this is definitely not an sqlite database, just some bytes '.repeat(200))
    const { db, recoveredFrom, schemaVersion } = openDb()

    expect(recoveredFrom).toBe(`${path}.corrupt-${NOW}`)
    expect(readdirSync(dir).sort()).toContain(`portfolio.db.corrupt-${NOW}`)
    expect(schemaVersion).toBe(1)
    expect(db.prepare('SELECT COUNT(*) AS n FROM lists').get()).toEqual({ n: 1 })
    const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(DB_RECOVERY_SETTING) as { value: string }
    expect(JSON.parse(row.value)).toMatchObject({ movedTo: recoveredFrom, at: NOW })
  })

  it('refuses (without touching the file) a DB from a newer app version', () => {
    openDb().db.pragma('user_version = 99')
    expect(() => openDb()).toThrow(/newer than this app supports/)
    expect(readdirSync(dir).some((f) => f.includes('corrupt'))).toBe(false)
  })
})

describe('runMigrations', () => {
  it('rolls back a failing migration and leaves user_version unchanged', async () => {
    const Database = (await import('better-sqlite3')).default
    const db = new Database(':memory:')
    open.push(db)
    const broken = [...MIGRATIONS, { version: 2, name: '0002_broken', sql: 'CREATE TABLE t2 (x); SELECT * FROM nope;' }]
    expect(() => runMigrations(db, broken)).toThrow(/no such table: nope/)
    expect(getSchemaVersion(db)).toBe(1)
    expect(tables(db)).not.toContain('t2')
  })

  it('rejects a migration list with a version gap', async () => {
    const Database = (await import('better-sqlite3')).default
    const db = new Database(':memory:')
    open.push(db)
    expect(() => runMigrations(db, [{ version: 2, name: 'x', sql: '' }])).toThrow(/expected 1/)
  })
})
