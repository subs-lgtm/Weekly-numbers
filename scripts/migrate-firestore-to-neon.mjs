#!/usr/bin/env node
/**
 * One-time, idempotent copy of the dashboard's Firestore export into Neon (table wk_docs). Dry run by default.
 *   DATABASE_URL=postgres://... node scripts/migrate-firestore-to-neon.mjs <export-dir> [--apply]
 * <export-dir> = the "-typed" JSONL export (timestamps marked {"__ts": ...}). Existing rows are NEVER overwritten (ON CONFLICT DO NOTHING), so it is safe to
 * re-run after the app has started writing. Prints per-collection counts and verifies a random sample of 300 documents by deep comparison.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
const dir = process.argv[2]; const APPLY = process.argv.includes('--apply')
const cs = process.env.DATABASE_URL
if (!dir || !cs) { console.error('usage: DATABASE_URL=... node scripts/migrate-firestore-to-neon.mjs <export-dir> [--apply]'); process.exit(1) }
const url = `https://${new URL(cs).host}/sql`
async function post(body) {
  for (let a = 0; a < 5; a++) {
    const r = await fetch(url, { method: 'POST', headers: { 'Neon-Connection-String': cs, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    if (r.ok) return r.json()
    if (r.status >= 500 || r.status === 429) { await new Promise((x) => setTimeout(x, 800 * (a + 1))); continue }
    throw new Error(`neon ${r.status}: ${(await r.text()).slice(0, 300)}`)
  }
  throw new Error('neon: gave up')
}
const q = async (query, params = []) => (await post({ query, params })).rows
const DDL = [
  `CREATE TABLE IF NOT EXISTS wk_docs (path TEXT PRIMARY KEY, parent TEXT NOT NULL, id TEXT NOT NULL, data JSONB NOT NULL DEFAULT '{}'::jsonb, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
  `CREATE INDEX IF NOT EXISTS wk_docs_parent_idx ON wk_docs (parent)`,
]
const files = readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort()
const docs = []
for (const f of files) for (const line of readFileSync(join(dir, f), 'utf8').split('\n')) { if (!line.trim()) continue; const d = JSON.parse(line); docs.push(d) }
const byColl = {}; for (const d of docs) { const c = d.path.split('/')[0]; byColl[c] = (byColl[c] || 0) + 1 }
console.log(`export: ${docs.length} documents in ${Object.keys(byColl).length} collections`, byColl)
if (!APPLY) { console.log('DRY RUN: nothing written. Re-run with --apply.'); process.exit(0) }
for (const s of DDL) await q(s)
// the merge function is created by the app on first use (src/lib/store/schema.ts); not needed for the copy
let inserted = 0
for (let i = 0; i < docs.length; i += 150) {
  const chunk = docs.slice(i, i + 150)
  const queries = chunk.map((d) => { const segs = d.path.split('/'); return {
    query: `INSERT INTO wk_docs (path, parent, id, data, created_at, updated_at) VALUES ($1,$2,$3,$4::jsonb,COALESCE($5::timestamptz, now()),COALESCE($6::timestamptz, now())) ON CONFLICT (path) DO NOTHING`,
    params: [d.path, segs.slice(0, -1).join('/'), segs[segs.length - 1], JSON.stringify(d.data), d.createTime || null, d.updateTime || null] } })
  const res = await post({ queries })
  inserted += res.results.reduce((n, r) => n + (r.rowCount || 0), 0)
  if ((i / 150) % 5 === 0) process.stdout.write(`  ${Math.min(i + 150, docs.length)}/${docs.length}\r`)
}
console.log(`\ninserted ${inserted}, already present ${docs.length - inserted}`)
// verify: counts per collection, then deep-compare a random sample
let bad = 0
for (const [c, n] of Object.entries(byColl)) {
  const rows = await q(`SELECT count(*)::int AS n FROM wk_docs WHERE path LIKE $1`, [`${c}/%`])
  const ok = rows[0].n >= n; if (!ok) bad++
  console.log(`${ok ? 'OK ' : 'BAD'} ${c.padEnd(26)} export ${String(n).padStart(5)}  neon ${String(rows[0].n).padStart(5)}`)
}
const sample = [...docs].sort(() => Math.random() - 0.5).slice(0, 300)
const stable = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x))
let diff = 0
for (let i = 0; i < sample.length; i += 100) {
  const part = sample.slice(i, i + 100)
  const rows = await q(`SELECT path, data FROM wk_docs WHERE path IN (${part.map((_, k) => `$${k + 1}`).join(',')})`, part.map((d) => d.path))
  const m = new Map(rows.map((r) => [r.path, r.data]))
  for (const d of part) if (stable(m.get(d.path)) !== stable(d.data)) { diff++; if (diff < 4) console.log('DIFF', d.path) }
}
console.log(`sample deep-compare: ${sample.length - diff}/${sample.length} identical`)
if (bad || diff) { console.error('VERIFY FAILED'); process.exit(2) }
console.log('MIGRATION VERIFIED')
