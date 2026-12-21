// Vite inlines `?raw` imports as strings, both in the electron-vite main bundle and under vitest.
declare module '*.sql?raw' {
  const sql: string
  export default sql
}
