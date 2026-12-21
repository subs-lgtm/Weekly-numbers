import { describe, it, expect, afterAll } from 'vitest'
import { encode, decode, Ts, SERVER_TS } from './codec'
import { buildList } from './query'
import { docParts, collParts } from './paths'
import { getStoreDb } from './server'
import { sql } from './neon-sql'

describe('codec', () => {
  it('keeps timestamp TYPE through encode/decode (server code calls cachedAt.toDate())', () => {
    const e: any = encode({ cachedAt: new Date('2026-12-21T10:00:00Z'), n: 1, nested: { at: SERVER_TS } }, () => '2026-12-21T11:00:00.000Z')
    expect(e.cachedAt).toEqual({ __ts: '2026-12-21T10:00:00.000Z' })
    expect(e.nested.at).toEqual({ __ts: '2026-12-21T11:00:00.000Z' })
    const d: any = decode(e)
    expect(d.cachedAt).toBeInstanceOf(Ts)
    expect(d.cachedAt.toDate().getTime()).toBe(Date.parse('2026-12-21T10:00:00Z'))
    expect(JSON.parse(JSON.stringify(d.cachedAt))).toEqual({ __ts: '2026-12-21T10:00:00.000Z' })
  })
  it('drops undefined, nulls NaN, keeps null and arrays', () => {
    expect(encode({ a: undefined, b: NaN, c: null, d: [1, undefined] })).toEqual({ b: null, c: null, d: [1, null] })
  })
})

describe('paths', () => {
  it('splits doc and collection paths and rejects bad ones', () => {
    expect(docParts('weekly_metrics/2026-12-14/sections/mqls/entries/x')).toEqual({ path: 'weekly_metrics/2026-12-14/sections/mqls/entries/x', parent: 'weekly_metrics/2026-12-14/sections/mqls/entries', id: 'x' })
    expect(() => docParts('weekly_metrics')).toThrow()
    expect(() => collParts('goals/current')).toThrow()
    expect(() => docParts('a/../b')).toThrow()
  })
})

describe('query builder', () => {
  it('parameterises values and never puts them in the SQL text', () => {
    const q = buildList({ path: 'deletion_requests', where: [{ field: 'status', op: '==', value: "pending'; DROP TABLE wk_docs;--" }] })
    expect(q.query).not.toContain('DROP')
    expect(q.params).toEqual(['deletion_requests', JSON.stringify("pending'; DROP TABLE wk_docs;--")])
  })
  it('rejects hostile field names and operators', () => {
    expect(() => buildList({ path: 'a', where: [{ field: "x'); DELETE FROM wk_docs;--", op: '==', value: 1 }] })).toThrow()
    expect(() => buildList({ path: 'a', where: [{ field: 'x', op: 'LIKE' as any, value: 1 }] })).toThrow()
  })
  it('orderBy requires the field to exist (Firestore semantics) and ties break by id', () => {
    const q = buildList({ path: 'marketing_events', orderBy: [{ field: 'date', dir: 'asc' }] })
    expect(q.query).toContain("data #> '{date}' IS NOT NULL")
    expect(q.query).toMatch(/ORDER BY data #> '\{date\}' ASC, id ASC/)
  })
})

// ---- integration against the real database (skipped when DATABASE_URL is absent) --------------------------------------------------------------------
const run = process.env.DATABASE_URL ? describe : describe.skip
run('document store on Neon (integration, scratch collection)', () => {
  const root = `zz_test_${Date.now()}`
  const db = getStoreDb()
  afterAll(async () => { await sql('DELETE FROM wk_docs WHERE path LIKE $1', [`${root}/%`]) })

  it('set / get / missing', async () => {
    const ref = db.collection(root).doc('a').collection('sections').doc('s').collection('entries').doc('k')
    expect((await ref.get()).exists).toBe(false)
    await ref.set({ value: '5', notes: '', updatedAt: new Date('2026-01-01T00:00:00Z') })
    const s = await ref.get()
    expect(s.exists).toBe(true); expect(s.data()!.value).toBe('5'); expect(s.data()!.updatedAt.toDate().toISOString()).toBe('2026-01-01T00:00:00.000Z')
  })
  it('set without merge replaces, with merge deep-merges objects only', async () => {
    const ref = db.doc(`${root}/m`)
    await ref.set({ a: 1, o: { x: 1, y: 2 }, arr: [1, 2] })
    await ref.set({ o: { y: 9, z: 3 }, arr: [7] }, { merge: true })
    expect((await ref.get()).data()).toEqual({ a: 1, o: { x: 1, y: 9, z: 3 }, arr: [7] })
    await ref.set({ only: true })
    expect((await ref.get()).data()).toEqual({ only: true })
  })
  it('update merges top-level fields and fails NOT_FOUND on a missing doc', async () => {
    const ref = db.doc(`${root}/u`)
    await expect(ref.update({ a: 1 })).rejects.toThrow(/NOT_FOUND/)
    await ref.set({ a: 1, b: 2 }); await ref.update({ b: 3 })
    expect((await ref.get()).data()).toEqual({ a: 1, b: 3 })
  })
  it('add generates ids; list + where + orderBy + limit; collection excludes sub-collection docs', async () => {
    const col = db.collection(root).doc('p').collection('events')
    for (const [d, st] of [['2026-03-01', 'pending'], ['2026-01-01', 'done'], ['2026-02-01', 'pending']] as const) await col.add({ date: d, status: st })
    await db.doc(`${root}/p/events/zzz/child/c1`).set({ date: 'nope' })     // a nested doc must NOT show up in the parent collection
    const all = await col.orderBy('date', 'asc').get()
    expect(all.docs.map((d) => d.data()!.date)).toEqual(['2026-01-01', '2026-02-01', '2026-03-01'])
    expect(all.docs[0].id).toHaveLength(20)
    expect((await col.where('status', '==', 'pending').get()).size).toBe(2)
    expect((await col.orderBy('date', 'desc').limit(1).get()).docs[0].data()!.date).toBe('2026-03-01')
  })
  it('delete, batch and getAll', async () => {
    const a = db.doc(`${root}/b1`), b = db.doc(`${root}/b2`), c = db.doc(`${root}/b3`)
    const batch = db.batch(); batch.set(a, { n: 1 }); batch.set(b, { n: 2 }, { merge: true }); await batch.commit()
    const got = await db.getAll(a, b, c)
    expect(got.map((s) => s.exists)).toEqual([true, true, false])
    await a.delete(); expect((await a.get()).exists).toBe(false)
  })
  it('migrated data is readable through the same API (weekly_metrics sample)', async () => {
    const snap = await db.collection('weekly_metrics').doc('2026-04-20').collection('sections').doc('studio-signups').collection('entries').get()
    expect(snap.size).toBeGreaterThan(0)
    expect(typeof snap.docs[0].data()!.value).toBe('string')
  })
})
