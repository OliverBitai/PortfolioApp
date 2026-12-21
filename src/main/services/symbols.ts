import type { Database } from 'better-sqlite3'
import type { SymbolInfo } from '@shared/types'

const MAX_RESULTS = 20

/** Cached-symbol search (the offline path of symbols:search). Provider search is added with market data (M2). */
export class SymbolsService {
  constructor(private readonly db: Database) {}

  searchCached(query: string): SymbolInfo[] {
    const q = typeof query === 'string' ? query.trim() : ''
    if (!q) return []
    const like = q.replace(/[\\%_]/g, (c) => `\\${c}`)
    // Exact ticker first, then ticker prefix, then name substring.
    return this.db
      .prepare(
        `SELECT symbol, name, exchange, currency FROM symbols
         WHERE symbol LIKE @prefix ESCAPE '\\' OR name LIKE @contains ESCAPE '\\'
         ORDER BY CASE WHEN symbol = @upper THEN 0 WHEN symbol LIKE @prefix ESCAPE '\\' THEN 1 ELSE 2 END, symbol
         LIMIT ${MAX_RESULTS}`
      )
      .all({ prefix: `${like.toUpperCase()}%`, contains: `%${like}%`, upper: q.toUpperCase() }) as SymbolInfo[]
  }
}
