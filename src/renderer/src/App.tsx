// Placeholder screen from the M0 scaffold (owned by Michael from here on).
// Proves the preload bridge works end to end: renderer → window.api → IPC → main.
import { useEffect, useState } from 'react'
import type { AppInfo, List } from '@shared/types'

export function App(): JSX.Element {
  const [info, setInfo] = useState<AppInfo | null>(null)
  const [lists, setLists] = useState<List[]>([])
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    void window.api.app.getInfo().then((r) => (r.ok ? setInfo(r.data) : setError(r.error.message)))
    void window.api.lists.getAll().then((r) => (r.ok ? setLists(r.data) : setError(r.error.message)))
  }, [])

  return (
    <main style={{ fontFamily: 'system-ui, sans-serif', padding: 24 }}>
      <h1>PortfolioApp</h1>
      {error && <p role="alert">Error: {error}</p>}
      {info && (
        <p>
          v{info.version} · schema {info.schemaVersion} · <code>{info.dbPath}</code>
        </p>
      )}
      <ul>
        {lists.map((l) => (
          <li key={l.id}>
            [{l.kind}] {l.name}: {l.symbols.join(', ') || '—'}
          </li>
        ))}
      </ul>
    </main>
  )
}
