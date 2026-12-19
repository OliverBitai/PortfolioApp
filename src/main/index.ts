import { join } from 'node:path'
import { app, BrowserWindow, dialog, shell } from 'electron'
import { openDatabase, type Db } from './db/connection'
import { createHandlers } from './ipc/handlers'
import { registerIpc } from './ipc/register'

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
  registerIpc(createHandlers({ db, version: app.getVersion(), dbPath }))

  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('will-quit', () => {
  // Checkpoints the WAL so the main DB file is self-contained after exit.
  db?.close()
  db = null
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
