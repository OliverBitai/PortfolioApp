import { join } from 'node:path'
import { app, BrowserWindow, dialog, net, shell } from 'electron'
import { IPC_EVENTS } from '@shared/api'
import { openDatabase, type Db } from './db/connection'
import { createHandlers } from './ipc/handlers'
import { registerIpc } from './ipc/register'
import { createHttpClient } from './market/http'
import { MarketService } from './market/service'
import { StooqProvider } from './market/stooq'
import { YahooProvider } from './market/yahoo'

// Linux: ~/.config/PortfolioApp (ARCHITECTURE.md §4). Set before 'ready' so userData resolves consistently.
app.setName('PortfolioApp')

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    show: false,
    title: 'PortfolioApp',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false
    }
  })

  win.once('ready-to-show', () => win.show())

  // Never navigate the app window or open new windows in-app; hand http(s) links to the OS browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (e) => e.preventDefault())

  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (!app.isPackaged && devUrl) {
    void win.loadURL(devUrl)
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'))
  }
  return win
}

let db: Db | null = null
let market: MarketService | null = null

/** Pushes a main → renderer event to every open window. */
function broadcast(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload)
  }
}

void app.whenReady().then(() => {
  // §4 bootstrap: open → WAL/FKs → migrate → seed, before any window exists.
  const dbPath = join(app.getPath('userData'), 'portfolio.db')
  try {
    db = openDatabase(dbPath).db
  } catch (e) {
    dialog.showErrorBox(
      'PortfolioApp cannot open its database',
      `${e instanceof Error ? e.message : String(e)}\n\nDatabase file: ${dbPath}`
    )
    app.exit(1)
    return
  }
  // net.fetch uses Chromium's network stack, so system proxy settings apply.
  const http = createHttpClient({
    fetch: (url, init) => net.fetch(url, init),
    headers: { 'User-Agent': `Mozilla/5.0 (X11; Linux x86_64) PortfolioApp/${app.getVersion()}` }
  })
  market = new MarketService({
    db,
    providers: [new YahooProvider(http), new StooqProvider(http)],
    isOnline: () => net.isOnline(),
    onStatus: (s) => broadcast(IPC_EVENTS.marketStatus, s),
    onDataUpdated: (e) => broadcast(IPC_EVENTS.marketDataUpdated, e)
  })
  registerIpc(createHandlers({ db, market, version: app.getVersion(), dbPath }))

  createWindow()
  market.start()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('will-quit', () => {
  market?.stop()
  market = null
  // Checkpoints the WAL so the main DB file is self-contained after exit.
  db?.close()
  db = null
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
