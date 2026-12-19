import type { Database } from 'better-sqlite3'
import type { NewTransaction, Transaction } from '@shared/types'
import { AppException } from '@shared/errors'
import type { ListsService } from './lists'
import { normalizeSymbol, optionalNotes, requireId, requireNumber, requireTimestamp } from './validate'

/** Engine comparison tolerance (ARCHITECTURE.md §5). */
export const QTY_EPSILON = 1e-9

interface TxRow {
  id: number
  portfolio_id: number
  symbol: string
  side: 'BUY' | 'SELL'
  quantity: number
  price: number
  fee: number
  executed_at: number
  notes: string | null
}

type ReplayTx = Pick<Transaction, 'id' | 'side' | 'quantity' | 'executedAt'>

/** Replay order for one symbol's transactions: executedAt, then insertion order (id). */
export function compareReplayOrder(a: ReplayTx, b: ReplayTx): number {
  return a.executedAt - b.executedAt || a.id - b.id
}

export interface Oversell {
  transactionId: number
  executedAt: number
  /** Quantity held after the offending SELL (negative). */
  heldAfter: number
}

/** Replays one symbol's transactions in time order and returns the first SELL that pushes the held quantity below 0. */
export function findOversell(txs: readonly ReplayTx[]): Oversell | null {
  let held = 0
  for (const tx of [...txs].sort(compareReplayOrder)) {
    held += tx.side === 'BUY' ? tx.quantity : -tx.quantity
    if (held < -QTY_EPSILON) return { transactionId: tx.id, executedAt: tx.executedAt, heldAfter: held }
  }
  return null
}

function toTransaction(r: TxRow): Transaction {
  return {
    id: r.id,
    portfolioId: r.portfolio_id,
    symbol: r.symbol,
    side: r.side,
    quantity: r.quantity,
    price: r.price,
    fee: r.fee,
    executedAt: r.executed_at,
    notes: r.notes
  }
}

export class TransactionsService {
  constructor(
    private readonly db: Database,
    private readonly lists: ListsService,
    private readonly now: () => number = Date.now
  ) {}

  /** Newest first (executedAt DESC), per §8. */
  list(portfolioId: number, symbol?: string): Transaction[] {
    const pid = this.lists.row(portfolioId, 'portfolio').id
    const s = symbol === undefined || symbol === null ? null : normalizeSymbol(symbol)
    const rows = this.db
      .prepare(
        `SELECT * FROM transactions WHERE portfolio_id = @pid AND (@s IS NULL OR symbol = @s)
         ORDER BY executed_at DESC, id DESC`
      )
      .all({ pid, s }) as TxRow[]
    return rows.map(toTransaction)
  }

  get(id: number): Transaction {
    const txId = requireId(id, 'transaction id')
    const row = this.db.prepare('SELECT * FROM transactions WHERE id = ?').get(txId) as TxRow | undefined
    if (!row) throw new AppException('NOT_FOUND', `Transaction ${txId} not found`)
    return toTransaction(row)
  }

  create(tx: NewTransaction): Transaction {
    const v = this.validate(tx)
    return this.db.transaction(() => {
      const ts = this.now()
      this.lists.attach(v.portfolioId, v.symbol, ts) // a transaction's symbol is always on its portfolio
      const id = Number(
        this.db
          .prepare(
            `INSERT INTO transactions (portfolio_id, symbol, side, quantity, price, fee, executed_at, notes, created_at, updated_at)
             VALUES (@portfolioId, @symbol, @side, @quantity, @price, @fee, @executedAt, @notes, @ts, @ts)`
          )
          .run({ ...v, ts }).lastInsertRowid
      )
      this.assertNoOversell(v.portfolioId, v.symbol)
      return this.get(id)
    })()
  }

  update(id: number, tx: NewTransaction): Transaction {
    const before = this.get(id)
    const v = this.validate(tx)
    return this.db.transaction(() => {
      const ts = this.now()
      this.lists.attach(v.portfolioId, v.symbol, ts) // a transaction's symbol is always on its portfolio
      this.db
        .prepare(
          `UPDATE transactions SET portfolio_id = @portfolioId, symbol = @symbol, side = @side, quantity = @quantity,
             price = @price, fee = @fee, executed_at = @executedAt, notes = @notes, updated_at = @ts
           WHERE id = @id`
        )
        .run({ ...v, ts, id: before.id })
      // Both the edited series and, if the tx moved, the series it left must stay non-negative.
      this.assertNoOversell(v.portfolioId, v.symbol)
      if (before.portfolioId !== v.portfolioId || before.symbol !== v.symbol) {
        this.assertNoOversell(before.portfolioId, before.symbol)
      }
      return this.get(before.id)
    })()
  }

  remove(id: number): void {
    const before = this.get(id)
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM transactions WHERE id = ?').run(before.id)
      this.assertNoOversell(before.portfolioId, before.symbol)
    })()
  }

  /** Runs inside the write transaction; throwing rolls the write back. */
  private assertNoOversell(portfolioId: number, symbol: string): void {
    const rows = this.db
      .prepare('SELECT id, side, quantity, executed_at AS executedAt FROM transactions WHERE portfolio_id = ? AND symbol = ?')
      .all(portfolioId, symbol) as ReplayTx[]
    const bad = findOversell(rows)
    if (bad) {
      throw new AppException(
        'VALIDATION_ERROR',
        `This change would sell more ${symbol} than is held on ${new Date(bad.executedAt).toISOString().slice(0, 10)}`,
        { symbol, ...bad }
      )
    }
  }

  private validate(tx: NewTransaction): NewTransaction {
    if (typeof tx !== 'object' || tx === null) throw new AppException('VALIDATION_ERROR', 'Transaction is required')
    const portfolioId = this.lists.row(tx.portfolioId, 'portfolio').id
    if (tx.side !== 'BUY' && tx.side !== 'SELL') {
      throw new AppException('VALIDATION_ERROR', 'Side must be BUY or SELL', { side: tx.side })
    }
    return {
      portfolioId,
      symbol: normalizeSymbol(tx.symbol),
      side: tx.side,
      quantity: requireNumber(tx.quantity, 'quantity', { min: 0, exclusive: true }),
      price: requireNumber(tx.price, 'price', { min: 0 }),
      fee: requireNumber(tx.fee ?? 0, 'fee', { min: 0 }),
      executedAt: requireTimestamp(tx.executedAt, 'executedAt'),
      notes: optionalNotes(tx.notes)
    }
  }
}
