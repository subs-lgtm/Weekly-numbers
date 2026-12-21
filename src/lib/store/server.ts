/**
 * Server-side document store on Neon with the subset of the Firestore ADMIN API this app uses
 * (collection/doc/get/set/update/delete/add/where/orderBy/limit/getAll/batch), so the API routes keep their shape:
 *   const db = getStoreDb();  await db.collection('weekly_metrics').doc(week).collection('sections').doc(s).collection('entries').doc(k).set({...}, { merge: true })
 * Replaces firebase-admin (Google project abm-agent). Data lives in table wk_docs (see schema.ts).
 */
import { sql, sqlBatch, type SqlStmt } from './neon-sql'
import { STORE_DDL } from './schema'
import { encode, decode } from './codec'
import { docParts, collParts, newId } from './paths'
import { buildList, type Filter, type Order, type ListSpec } from './query'

let ensured: Promise<void> | null = null
export function ensureStore(): Promise<void> {
  if (!ensured) ensured = (async () => { for (const q of STORE_DDL) await sql(q) })().catch((e) => { ensured = null; throw e })
  return ensured
}

const stmtSet = (path: string, data: unknown, merge: boolean): SqlStmt => {
  const d = docParts(path)
  return {
    query: `INSERT INTO wk_docs (path, parent, id, data) VALUES ($1, $2, $3, $4::jsonb)
            ON CONFLICT (path) DO UPDATE SET data = CASE WHEN $5::boolean THEN wk_jsonb_merge(wk_docs.data, EXCLUDED.data) ELSE EXCLUDED.data END, updated_at = now()`,
    params: [d.path, d.parent, d.id, JSON.stringify(encode(data ?? {})), merge],
  }
}
const stmtDelete = (path: string): SqlStmt => ({ query: 'DELETE FROM wk_docs WHERE path = $1', params: [docParts(path).path] })

export class DocSnap {
  readonly id: string
  readonly ref: DocRef
  readonly exists: boolean
  private readonly raw: unknown
  constructor(ref: DocRef, raw: unknown | undefined) { this.ref = ref; this.id = ref.id; this.exists = raw !== undefined; this.raw = raw }
  data(): Record<string, any> | undefined { return this.exists ? (decode(this.raw) as Record<string, any>) : undefined }
}
/** A document that is known to exist (what a query returns): data() is never undefined. */
export class QueryDocSnap extends DocSnap {
  data(): Record<string, any> { return super.data() as Record<string, any> }
}
export class QuerySnap {
  readonly docs: QueryDocSnap[]
  constructor(docs: QueryDocSnap[]) { this.docs = docs }
  get size() { return this.docs.length }
  get empty() { return this.docs.length === 0 }
  forEach(fn: (d: QueryDocSnap) => void) { this.docs.forEach(fn) }
}

export class Query {
  protected spec: ListSpec
  constructor(spec: ListSpec) { this.spec = spec }
  where(field: string, op: Filter['op'], value: unknown): Query { return new Query({ ...this.spec, where: [...(this.spec.where || []), { field, op, value }] }) }
  orderBy(field: string, dir: Order['dir'] = 'asc'): Query { return new Query({ ...this.spec, orderBy: [...(this.spec.orderBy || []), { field, dir }] }) }
  limit(n: number): Query { return new Query({ ...this.spec, limit: n }) }
  async get(): Promise<QuerySnap> {
    await ensureStore()
    const q = buildList(this.spec)
    const rows = await sql(q.query, q.params)
    return new QuerySnap(rows.map((r) => new QueryDocSnap(new DocRef(r.path), r.data)))
  }
}

export class ColRef extends Query {
  readonly path: string
  constructor(path: string) { super({ path: collParts(path) }); this.path = collParts(path) }
  doc(id?: string): DocRef { return new DocRef(`${this.path}/${id || newId()}`) }
  async add(data: unknown): Promise<DocRef> { const ref = this.doc(); await ref.set(data); return ref }
}

export class DocRef {
  readonly path: string
  readonly id: string
  constructor(path: string) { const d = docParts(path); this.path = d.path; this.id = d.id }
  collection(name: string): ColRef { return new ColRef(`${this.path}/${name}`) }
  async get(): Promise<DocSnap> {
    await ensureStore()
    const rows = await sql('SELECT data FROM wk_docs WHERE path = $1', [this.path])
    return new DocSnap(this, rows[0]?.data)
  }
  async set(data: unknown, opts?: { merge?: boolean }): Promise<void> { await ensureStore(); const s = stmtSet(this.path, data, !!opts?.merge); await sql(s.query, s.params) }
  async update(data: Record<string, unknown>): Promise<void> {
    await ensureStore()
    const rows = await sql('UPDATE wk_docs SET data = data || $2::jsonb, updated_at = now() WHERE path = $1 RETURNING path', [this.path, JSON.stringify(encode(data))])
    if (!rows.length) throw Object.assign(new Error(`NOT_FOUND: ${this.path}`), { code: 5 })
  }
  async delete(): Promise<void> { await ensureStore(); const s = stmtDelete(this.path); await sql(s.query, s.params) }
}

export class WriteBatch {
  private stmts: SqlStmt[] = []
  set(ref: DocRef, data: unknown, opts?: { merge?: boolean }) { this.stmts.push(stmtSet(ref.path, data, !!opts?.merge)); return this }
  delete(ref: DocRef) { this.stmts.push(stmtDelete(ref.path)); return this }
  async commit(): Promise<void> { if (!this.stmts.length) return; await ensureStore(); await sqlBatch(this.stmts); this.stmts = [] }
}

export class StoreDb {
  collection(path: string): ColRef { return new ColRef(path) }
  doc(path: string): DocRef { return new DocRef(path) }
  batch(): WriteBatch { return new WriteBatch() }
  /** Reads many documents in one query. Result order follows the refs; missing documents come back with exists === false. */
  async getAll(...refs: DocRef[]): Promise<DocSnap[]> {
    if (!refs.length) return []
    await ensureStore()
    const out = new Map<string, unknown>()
    for (let i = 0; i < refs.length; i += 200) {
      const chunk = refs.slice(i, i + 200)
      const rows = await sql(`SELECT path, data FROM wk_docs WHERE path IN (${chunk.map((_, k) => `$${k + 1}`).join(', ')})`, chunk.map((r) => r.path))
      for (const r of rows) out.set(r.path, r.data)
    }
    return refs.map((r) => new DocSnap(r, out.get(r.path)))
  }
}

let db: StoreDb | null = null
export function getStoreDb(): StoreDb { return (db ||= new StoreDb()) }
