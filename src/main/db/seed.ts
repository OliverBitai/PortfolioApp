import type { Database } from 'better-sqlite3'

export const DEFAULT_WATCHLIST_NAME = 'My Watchlist'

/** Seeds the default watchlist when `lists` is empty (ARCHITECTURE.md §4). Safe to run on every start. */
export function seedDefaults(db: Database, now: () => number): void {
  db.transaction(() => {
    const { n } = db.prepare('SELECT COUNT(*) AS n FROM lists').get() as { n: number }
    if (n > 0) return
    const ts = now()
    db.prepare(
      "INSERT INTO lists (kind, name, sort_order, created_at, updated_at) VALUES ('watchlist', ?, 0, ?, ?)"
    ).run(DEFAULT_WATCHLIST_NAME, ts, ts)
  })()
}
