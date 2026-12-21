'use client'
/**
 * Browser data layer: the subset of the Firestore web API this app used, backed by POST /api/store (Neon). Replaces firebase/firestore in the client.
 * Real-time listeners become ONE shared poll (every 10 s while the tab is visible, plus right after any local write and when the tab regains focus):
 * all active listeners are sent in a single request, and a listener's callback only fires when its data actually changed.
 */
import { decode, SERVER_TS } from '@/lib/store/codec'

export type Unsubscribe = () => void
export interface Db { readonly __store: true }
export interface DocumentReference { readonly type: 'doc'; readonly path: string; readonly id: string }
export interface CollectionReference { readonly type: 'collection'; readonly path: string }
type Constraint = { kind: 'where'; field: string; op: string; value: unknown } | { kind: 'orderBy'; field: string; dir: 'asc' | 'desc' } | { kind: 'limit'; n: number }
export interface Query { readonly type: 'query'; readonly path: string; readonly constraints: Constraint[] }
export class DocumentSnapshot {
  readonly id: string
  private readonly _exists: boolean
  private readonly _data: Record<string, any> | undefined
  constructor(id: string, exists: boolean, data: Record<string, any> | undefined) { this.id = id; this._exists = exists; this._data = data }
  /** Type guard, like Firestore: after `if (snap.exists())` the data is known to be present. */
  exists(): this is QueryDocumentSnapshot { return this._exists }
  data(): Record<string, any> | undefined { return this._data }
}
export class QueryDocumentSnapshot extends DocumentSnapshot {
  data(): Record<string, any> { return super.data() as Record<string, any> }
}
export class QuerySnapshot {
  readonly docs: QueryDocumentSnapshot[]
  constructor(docs: QueryDocumentSnapshot[]) { this.docs = docs }
  get size() { return this.docs.length }
  get empty() { return this.docs.length === 0 }
  forEach(fn: (d: QueryDocumentSnapshot) => void) { this.docs.forEach(fn) }
}
export type StoreError = Error & { code?: string }

const DB: Db = { __store: true }
export const getDb = (): Db => DB
export const serverTimestamp = () => SERVER_TS

const segs = (parts: string[]) => parts.map((p) => String(p))
export function collection(_db: Db, ...parts: string[]): CollectionReference { return { type: 'collection', path: segs(parts).join('/') } }
export function doc(_db: Db, ...parts: string[]): DocumentReference { const p = segs(parts); return { type: 'doc', path: p.join('/'), id: p[p.length - 1] } }
export const where = (field: string, op: string, value: unknown): Constraint => ({ kind: 'where', field, op, value })
export const orderBy = (field: string, dir: 'asc' | 'desc' = 'asc'): Constraint => ({ kind: 'orderBy', field, dir })
export const limit = (n: number): Constraint => ({ kind: 'limit', n })
export function query(col: CollectionReference | Query, ...constraints: Constraint[]): Query {
  return { type: 'query', path: col.path, constraints: [...(('constraints' in col && col.constraints) || []), ...constraints] }
}

type WireOp = Record<string, unknown>
async function call(ops: WireOp[]): Promise<any[]> {
  const res = await fetch('/api/store', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ops }), credentials: 'same-origin', cache: 'no-store' })
  if (!res.ok) { const e = new Error(`store ${res.status}`) as Error & { status?: number }; e.status = res.status; throw e }
  return (await res.json()).results
}
const listOp = (q: CollectionReference | Query): WireOp => {
  const c = ('constraints' in q && q.constraints) || []
  return { k: 'list', path: q.path, where: c.filter((x) => x.kind === 'where').map((x: any) => ({ field: x.field, op: x.op, value: x.value })), orderBy: c.filter((x) => x.kind === 'orderBy').map((x: any) => ({ field: x.field, dir: x.dir })), limit: (c.find((x) => x.kind === 'limit') as any)?.n }
}
const toDoc = (r: any) => new DocumentSnapshot(r.id, r.exists !== false, r.exists === false || r.data == null ? undefined : (decode(r.data) as Record<string, any>))
const toQuery = (r: any) => new QuerySnapshot((r.docs as any[]).map((d) => new QueryDocumentSnapshot(d.id, true, decode(d.data) as Record<string, any>)))

export async function getDoc(ref: DocumentReference): Promise<DocumentSnapshot> { return toDoc((await call([{ k: 'get', path: ref.path }]))[0]) }
export async function getDocs(q: CollectionReference | Query): Promise<QuerySnapshot> { return toQuery((await call([listOp(q)]))[0]) }
export async function setDoc(ref: DocumentReference, data: unknown, opts?: { merge?: boolean }): Promise<void> { await call([{ k: 'set', path: ref.path, data, merge: !!opts?.merge }]); refreshSoon() }
export async function addDoc(col: CollectionReference, data: unknown): Promise<DocumentReference> { const r = (await call([{ k: 'add', path: col.path, data }]))[0]; refreshSoon(); return { type: 'doc', path: `${col.path}/${r.id}`, id: r.id } }
export async function updateDoc(ref: DocumentReference, data: Record<string, unknown>): Promise<void> { await call([{ k: 'update', path: ref.path, data }]); refreshSoon() }
export async function deleteDoc(ref: DocumentReference): Promise<void> { await call([{ k: 'delete', path: ref.path }]); refreshSoon() }

// ---- listeners: one shared poll -------------------------------------------------------------------------------------------------------------------
interface Listener { op: WireOp; isDoc: boolean; key: string; last: string | null; next: (s: any) => void; error?: (e: StoreError) => void }
const listeners = new Map<number, Listener>()
let seq = 0, timer: ReturnType<typeof setInterval> | null = null, soon: ReturnType<typeof setTimeout> | null = null, inflight = false, again = false
const POLL_MS = 10_000

async function refreshAll(): Promise<void> {
  if (inflight) { again = true; return }
  if (!listeners.size) return
  inflight = true
  try {
    const all = [...listeners.entries()]
    const keys = [...new Set(all.map(([, l]) => l.key))]
    const results = await call(keys.map((k) => all.find(([, l]) => l.key === k)![1].op))
    const byKey = new Map(keys.map((k, i) => [k, results[i]]))
    for (const [id, l] of all) {
      if (!listeners.has(id)) continue            // unsubscribed while the request was in flight
      const r = byKey.get(l.key); const sig = JSON.stringify(r)
      if (sig === l.last) continue                // nothing changed: do not re-render
      l.last = sig
      try { l.next(l.isDoc ? toDoc(r) : toQuery(r)) } catch (e) { console.error('[store] listener callback threw', e) }
    }
  } catch (e) {
    const status = (e as { status?: number }).status
    if (status === 401 || status === 403) for (const l of listeners.values()) l.error?.(Object.assign(e as Error, { code: status === 401 ? 'unauthenticated' : 'permission-denied' }))
  } finally { inflight = false; if (again) { again = false; void refreshAll() } }
}
export function refreshSoon(ms = 40) { if (soon) return; soon = setTimeout(() => { soon = null; void refreshAll() }, ms) }

function ensureTimer() {
  if (timer || typeof window === 'undefined') return
  timer = setInterval(() => { if (!document.hidden) void refreshAll() }, POLL_MS)
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshSoon(0) })
}

export function onSnapshot(ref: DocumentReference, next: (s: DocumentSnapshot) => void, error?: (e: StoreError) => void): Unsubscribe
export function onSnapshot(ref: CollectionReference | Query, next: (s: QuerySnapshot) => void, error?: (e: StoreError) => void): Unsubscribe
export function onSnapshot(ref: DocumentReference | CollectionReference | Query, next: (s: any) => void, error?: (e: StoreError) => void): Unsubscribe {
  const isDoc = ref.type === 'doc'
  const op: WireOp = isDoc ? { k: 'get', path: ref.path } : listOp(ref as CollectionReference | Query)
  const id = ++seq
  listeners.set(id, { op, isDoc, key: JSON.stringify(op), last: null, next, error })
  ensureTimer(); refreshSoon()
  return () => { listeners.delete(id) }
}
