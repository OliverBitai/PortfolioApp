import type { Database } from 'better-sqlite3'
import { AppException } from '@shared/errors'
import type { Migration } from './migrations'

export function getSchemaVersion(db: Database): number {
  return db.pragma('user_version', { simple: true }) as number
}

/**
 * Applies every migration newer than `PRAGMA user_version`, each in its own transaction together
 * with its version bump, so a failing migration leaves the DB at the previous version.
 * Migrations only move forward: a DB written by a newer app version is refused, not touched.
 */
export function runMigrations(db: Database, migrations: readonly Migration[]): number {
  migrations.forEach((m, i) => {
    if (m.version !== i + 1) throw new Error(`Migration ${m.name} has version ${m.version}, expected ${i + 1}`)
  })
  const latest = migrations.length
  const current = getSchemaVersion(db)
  if (current > latest) {
    throw new AppException(
      'DB_ERROR',
      `Database schema version ${current} is newer than this app supports (${latest}). Update the app.`
    )
  }
  for (const m of migrations.slice(current)) {
    db.transaction(() => {
      db.exec(m.sql)
      db.pragma(`user_version = ${m.version}`)
    })()
  }
  return getSchemaVersion(db)
}
