import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import { IPC_CHANNELS as C, IPC_EVENTS, type PortfolioApi } from '@shared/api'

// Main always resolves to a Result<T> (never rejects); the PortfolioApi type pins T per method.
const invoke = (channel: string, ...args: unknown[]): Promise<never> =>
  ipcRenderer.invoke(channel, ...args) as Promise<never>

function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_e: IpcRendererEvent, payload: T): void => cb(payload)
  ipcRenderer.on(channel, listener)
  return () => {
    ipcRenderer.removeListener(channel, listener)
  }
}

const api: PortfolioApi = {
  lists: {
    getAll: (kind) => invoke(C.lists.getAll, kind),
    create: (kind, name) => invoke(C.lists.create, kind, name),
    rename: (id, name) => invoke(C.lists.rename, id, name),
    remove: (id) => invoke(C.lists.remove, id),
    addSymbol: (id, symbol) => invoke(C.lists.addSymbol, id, symbol),
    removeSymbol: (id, symbol) => invoke(C.lists.removeSymbol, id, symbol),
    reorder: (id, symbols) => invoke(C.lists.reorder, id, symbols)
  },
  symbols: {
    search: (query) => invoke(C.symbols.search, query)
  },
  market: {
    getQuotes: (symbols) => invoke(C.market.getQuotes, symbols),
    getCandles: (symbol, timeframe) => invoke(C.market.getCandles, symbol, timeframe),
    refresh: (symbols) => invoke(C.market.refresh, symbols),
    getStatus: () => invoke(C.market.getStatus),
    onStatus: (cb) => subscribe(IPC_EVENTS.marketStatus, cb),
    onDataUpdated: (cb) => subscribe(IPC_EVENTS.marketDataUpdated, cb)
  },
  transactions: {
    list: (portfolioId, symbol) => invoke(C.transactions.list, portfolioId, symbol),
    create: (tx) => invoke(C.transactions.create, tx),
    update: (id, tx) => invoke(C.transactions.update, id, tx),
    remove: (id) => invoke(C.transactions.remove, id)
  },
  portfolio: {
    getSummary: (portfolioId) => invoke(C.portfolio.getSummary, portfolioId),
    getValueSeries: (portfolioId, timeframe) =>
      invoke(C.portfolio.getValueSeries, portfolioId, timeframe)
  },
  app: {
    getInfo: () => invoke(C.app.getInfo),
    dismissDbRecovery: () => invoke(C.app.dismissDbRecovery)
  }
}

contextBridge.exposeInMainWorld('api', api)
