import type { Database } from 'better-sqlite3'
import type { List, ListKind } from '@shared/types'
import { AppException } from '@shared/errors'
import { normalizeSymbol, requireId, requireKind, requireName } from './validate'

interface ListRow {
  id: number
  kind: ListKind
  name: string
  sort_order: number
  created_at: number
  updated_at: number
}

const isUniqueViolation = (e: unknown): boolean =>
  (e as { code?: unknown } | null)?.code === 'SQLITE_CONSTRAINT_UNIQUE'

/** Inserts the symbols row if missing. Symbol metadata (name, exchange) is filled in by market sync. */
export function ensureSymbol(db: Database, symbol: string, now: number): void {
  db.prepare('INSERT INTO symbols (symbol, created_at) VALUES (?, ?) ON CONFLICT (symbol) DO NOTHING').run(symbol, now)
}

export class ListsService {
  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now
  ) {}

  getAll(kind?: ListKind): List[] {
    if (kind !== undefined) requireKind(kind)
    const rows = this.db
      .prepare(
        `SELECT * FROM lists WHERE (@kind IS NULL OR kind = @kind)
         ORDER BY CASE kind WHEN 'watchlist' THEN 0 ELSE 1 END, sort_order, id`
      )
      .all({ kind: kind ?? null }) as ListRow[]
    const symbols = this.db
      .prepare('SELECT list_id, symbol FROM list_symbols ORDER BY list_id, sort_order, added_at, symbol')
      .all() as { list_id: number; symbol: string }[]
    const byList = new Map<number, string[]>()
    for (const r of symbols) {
      const arr = byList.get(r.list_id)
      if (arr) arr.push(r.symbol)
      else byList.set(r.list_id, [r.symbol])
    }
    return rows.map((r) => toList(r, byList.get(r.id) ?? []))
  }

  get(id: number): List {
    const row = this.row(id)
    const symbols = this.db
      .prepare('SELECT symbol FROM list_symbols WHERE list_id = ? ORDER BY sort_order, added_at, symbol')
      .pluck()
      .all(row.id) as string[]
    return toList(row, symbols)
  }

  create(kind: ListKind, name: string): List {
    const k = requireKind(kind)
    const n = requireName(name)
    const ts = this.now()
    try {
      const id = this.db
        .prepare(
          `INSERT INTO lists (kind, name, sort_order, created_at, updated_at)
           VALUES (@k, @n, (SELECT COALESCE(MAX(sort_order) + 1, 0) FROM lists WHERE kind = @k), @ts, @ts)`
        )
        .run({ k, n, ts }).lastInsertRowid
      return this.get(Number(id))
    } catch (e) {
      if (isUniqueViolation(e)) throw new AppException('CONFLICT', `A ${k} named "${n}" already exists`)
      throw e
    }
  }

  rename(id: number, name: string): List {
    const row = this.row(id)
    const n = requireName(name)
    try {
      this.db.prepare('UPDATE lists SET name = ?, updated_at = ? WHERE id = ?').run(n, this.now(), row.id)
    } catch (e) {
      if (isUniqueViolation(e)) throw new AppException('CONFLICT', `A ${row.kind} named "${n}" already exists`)
      throw e
    }
    return this.get(row.id)
  }

  /** Deletes the list; a portfolio's transactions cascade (§5). Symbols and cached market data stay. */
  remove(id: number): void {
    const row = this.row(id)
    this.db.prepare('DELETE FROM lists WHERE id = ?').run(row.id)
  }

  /** Idempotent: adding a symbol that is already on the list returns the list unchanged. */
  addSymbol(id: number, symbol: string): List {
    const row = this.row(id)
    const s = normalizeSymbol(symbol)
    this.db.transaction(() => this.attach(row.id, s, this.now()))()
    return this.get(row.id)
  }

  /**
   * Appends an already-normalized symbol to a list if it is not on it yet (creating the symbols row).
   * Returns whether it was added. The caller validates and owns the transaction.
   */
  attach(listId: number, symbol: string, ts: number): boolean {
    ensureSymbol(this.db, symbol, ts)
    const added = this.db
      .prepare(
        `INSERT INTO list_symbols (list_id, symbol, sort_order, added_at)
         VALUES (@listId, @symbol, (SELECT COALESCE(MAX(sort_order) + 1, 0) FROM list_symbols WHERE list_id = @listId), @ts)
         ON CONFLICT (list_id, symbol) DO NOTHING`
      )
      .run({ listId, symbol, ts }).changes
    if (added) this.touch(listId, ts)
    return added > 0
  }

  /** Removes the symbol from the list only; its symbols row, candles and transactions stay (§5). */
  removeSymbol(id: number, symbol: string): List {
    const row = this.row(id)
    const s = normalizeSymbol(symbol)
    this.db.transaction(() => {
      const removed = this.db.prepare('DELETE FROM list_symbols WHERE list_id = ? AND symbol = ?').run(row.id, s).changes
      if (removed) this.touch(row.id, this.now())
    })()
    return this.get(row.id)
  }

  /** `symbols` must be exactly the list's current symbols in the new order. */
  reorder(id: number, symbols: string[]): List {
    const current = this.get(id)
    if (!Array.isArray(symbols)) throw new AppException('VALIDATION_ERROR', 'Symbols must be an array')
    const next = symbols.map(normalizeSymbol)
    const same =
      next.length === current.symbols.length &&
      new Set(next).size === next.length &&
      next.every((s) => current.symbols.includes(s))
    if (!same) {
      throw new AppException('VALIDATION_ERROR', 'Reorder must contain exactly the current symbols', {
        expected: current.symbols
      })
    }
    this.db.transaction(() => {
      const upd = this.db.prepare('UPDATE list_symbols SET sort_order = ? WHERE list_id = ? AND symbol = ?')
      next.forEach((s, i) => upd.run(i, current.id, s))
      this.touch(current.id, this.now())
    })()
    return this.get(current.id)
  }

  /** Throws NOT_FOUND unless the list exists (and has the given kind, when specified). */
  row(id: number, kind?: ListKind): ListRow {
    const listId = requireId(id, 'list id')
    const row = this.db.prepare('SELECT * FROM lists WHERE id = ?').get(listId) as ListRow | undefined
    if (!row || (kind && row.kind !== kind)) {
      throw new AppException('NOT_FOUND', `${kind === 'portfolio' ? 'Portfolio' : 'List'} ${listId} not found`)
    }
    return row
  }

  private touch(id: number, ts: number): void {
    this.db.prepare('UPDATE lists SET updated_at = ? WHERE id = ?').run(ts, id)
  }
}

function toList(r: ListRow, symbols: string[]): List {
  return {
    id: r.id,
    kind: r.kind,
    name: r.name,
    sortOrder: r.sort_order,
    symbols,
    createdAt: r.created_at,
    updatedAt: r.updated_at
  }
}
