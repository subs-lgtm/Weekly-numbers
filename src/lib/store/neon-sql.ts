/**
 * Minimal Neon client over the documented "SQL over HTTP" endpoint (the same one @neondatabase/serverless uses), so this app needs no new npm dependency.
 * `sqlBatch` sends several statements in ONE round trip inside ONE transaction. Retries transient failures (network, 429, 5xx) with backoff.
 */
export interface SqlStmt { query: string; params?: unknown[] }
export type Row = Record<string, any>

function endpoint(): { url: string; cs: string } {
  const cs = process.env.DATABASE_URL
  if (!cs) throw new Error('DATABASE_URL is not set')
  return { url: `https://${new URL(cs).host}/sql`, cs }
}

async function post(body: unknown): Promise<any> {
  const { url, cs } = endpoint()
  let last: unknown
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Neon-Connection-String': cs, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(25_000),
        cache: 'no-store',
      })
      if (res.ok) return await res.json()
      const text = await res.text()
      if (res.status === 429 || res.status >= 500) { last = new Error(`neon ${res.status}`); }
      else { let msg = text; try { msg = JSON.parse(text).message || text } catch { /* keep text */ } throw Object.assign(new Error(String(msg).slice(0, 300)), { permanent: true }) }
    } catch (e) {
      if ((e as { permanent?: boolean }).permanent) throw e
      last = e
    }
    await new Promise((r) => setTimeout(r, 300 * (attempt + 1) ** 2))
  }
  throw last instanceof Error ? last : new Error('neon request failed')
}

export async function sql(query: string, params: unknown[] = []): Promise<Row[]> {
  const j = await post({ query, params })
  return j.rows || []
}

/** All statements run in one transaction, one HTTP call. Returns the rows of each statement, in order. */
export async function sqlBatch(stmts: SqlStmt[]): Promise<Row[][]> {
  if (!stmts.length) return []
  const j = await post({ queries: stmts.map((s) => ({ query: s.query, params: s.params || [] })) })
  return (j.results || []).map((r: { rows?: Row[] }) => r.rows || [])
}
