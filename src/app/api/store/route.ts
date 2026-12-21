/**
 * POST /api/store — the browser's door to the Neon document store (replaces direct Firestore access from the client SDK).
 * Behind the global session gate (src/proxy.ts): no valid wnd_session cookie, no access. On top of that: an allow-list of collections (read and
 * write are separate), size limits, and server-resolved timestamps. Body: { ops: Op[] } (<= 60 ops); reads run in one SQL transaction.
 */
import { NextRequest, NextResponse } from 'next/server'
import { sql, sqlBatch, type SqlStmt } from '@/lib/store/neon-sql'
import { ensureStore } from '@/lib/store/server'
import { encode } from '@/lib/store/codec'
import { docParts, splitPath, newId } from '@/lib/store/paths'
import { buildList, type Filter, type Order } from '@/lib/store/query'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const READ = new Set(['weekly_metrics', 'goals', 'custom_metrics', 'label_overrides', 'deletion_requests', 'marketing_events', 'webinars', 'activity_summary', 'g2_click_breakdown', 'g2_buyer_intent', 'g2_influence', 'rag_flags', 'weekly_summaries', 'channel_scores', 'scorecard_config'])
const WRITE = new Set(['weekly_metrics', 'goals', 'custom_metrics', 'label_overrides', 'deletion_requests', 'marketing_events', 'webinars', 'activity_summary', 'g2_click_breakdown', 'rag_flags'])
const MAX_BODY = 256_000, MAX_OPS = 60, MAX_DOC = 100_000

type Op =
  | { k: 'get'; path: string }
  | { k: 'list'; path: string; where?: Filter[]; orderBy?: Order[]; limit?: number }
  | { k: 'set'; path: string; data: unknown; merge?: boolean }
  | { k: 'add'; path: string; data: unknown }
  | { k: 'update'; path: string; data: Record<string, unknown> }
  | { k: 'delete'; path: string }

const root = (path: string) => splitPath(path)[0]
const bad = (msg: string, status = 400) => NextResponse.json({ error: msg }, { status })

export async function POST(req: NextRequest) {
  const text = await req.text()
  if (text.length > MAX_BODY) return bad('too large', 413)
  let ops: Op[]
  try { ops = JSON.parse(text).ops } catch { return bad('bad json') }
  if (!Array.isArray(ops) || !ops.length || ops.length > MAX_OPS) return bad('bad ops')

  try {
    for (const op of ops) {
      if (!op || typeof op.path !== 'string') return bad('bad op')
      const r = root(op.path)
      if (op.k === 'get' || op.k === 'list') { if (!READ.has(r)) return bad(`collection not readable: ${r}`, 403) }
      else if (!WRITE.has(r)) return bad(`collection not writable: ${r}`, 403)
    }
    await ensureStore()
    const results: unknown[] = new Array(ops.length).fill(null)
    const now = new Date().toISOString()

    // Operations run strictly in request order. Consecutive reads share one SQL transaction; every write is applied before the next op starts.
    let pending: Array<{ i: number; stmt: SqlStmt }> = []
    const flushReads = async () => {
      if (!pending.length) return
      const batch = pending; pending = []
      const out = await sqlBatch(batch.map((p) => p.stmt))
      batch.forEach(({ i }, n) => {
        const rows = out[n] || []
        results[i] = ops[i].k === 'get'
          ? { exists: rows.length > 0, id: docParts(ops[i].path).id, data: rows[0]?.data ?? null }
          : { docs: rows.map((r) => ({ id: r.id, data: r.data })) }
      })
    }
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i]
      if (op.k === 'get') { pending.push({ i, stmt: { query: 'SELECT id, path, data FROM wk_docs WHERE path = $1', params: [docParts(op.path).path] } }); continue }
      if (op.k === 'list') { pending.push({ i, stmt: buildList(op) }); continue }
      await flushReads()
      if (op.k === 'delete') { await sql('DELETE FROM wk_docs WHERE path = $1', [docParts(op.path).path]); results[i] = { ok: true }; continue }
      const json = JSON.stringify(encode(op.data ?? {}, () => now))
      if (json.length > MAX_DOC) return bad('document too large', 413)
      if (op.k === 'add') {
        const id = newId(); const d = docParts(`${op.path}/${id}`)
        await sql('INSERT INTO wk_docs (path, parent, id, data) VALUES ($1, $2, $3, $4::jsonb)', [d.path, d.parent, d.id, json]); results[i] = { id }
      } else if (op.k === 'set') {
        const d = docParts(op.path)
        await sql(`INSERT INTO wk_docs (path, parent, id, data) VALUES ($1, $2, $3, $4::jsonb)
                   ON CONFLICT (path) DO UPDATE SET data = CASE WHEN $5::boolean THEN wk_jsonb_merge(wk_docs.data, EXCLUDED.data) ELSE EXCLUDED.data END, updated_at = now()`, [d.path, d.parent, d.id, json, !!op.merge])
        results[i] = { ok: true }
      } else if (op.k === 'update') {
        const rows = await sql('UPDATE wk_docs SET data = data || $2::jsonb, updated_at = now() WHERE path = $1 RETURNING path', [docParts(op.path).path, json])
        if (!rows.length) return bad(`not found: ${op.path}`, 404)
        results[i] = { ok: true }
      }
    }
    await flushReads()
    return NextResponse.json({ results }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (/^bad (path|field|operator)|^not a (document|collection) path/.test(msg)) return bad(msg)   // caller mistakes are 400s, never 500s
    console.error('[store]', msg)
    return bad('store error', 500)
  }
}
