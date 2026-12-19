// Migrations are bundled into the main build as strings (ARCHITECTURE.md §4), so a packaged app
// needs no SQL files on disk. Append new files here; never edit a migration that has been merged.
import init0001 from './0001_init.sql?raw'

export interface Migration {
  /** Becomes `PRAGMA user_version` once applied. Strictly increasing from 1 with no gaps. */
  version: number
  name: string
  sql: string
}

export const MIGRATIONS: readonly Migration[] = [{ version: 1, name: '0001_init', sql: init0001 }]
