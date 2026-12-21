import { encode } from './codec'
import { collParts } from './paths'
import type { SqlStmt } from './neon-sql'

export type Op = '==' | '!=' | '<' | '<=' | '>' | '>=' | 'in'
export interface Filter { field: string; op: Op; value: unknown }
export interface Order { field: string; dir?: 'asc' | 'desc' }
export interface ListSpec { path: string; where?: Filter[]; orderBy?: Order[]; limit?: number }

const FIELD = /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/
const OPS = new Set<string>(['==', '!=', '<', '<=', '>', '>=', 'in'])
/** Validated field path -> `data #> '{a,b}'`. Only [A-Za-z0-9_.] reaches the SQL text, so it cannot be injected. */
const fieldExpr = (f: string) => { if (!FIELD.test(f)) throw new Error(`bad field: ${f.slice(0, 40)}`); return `data #> '{${f.split('.').join(',')}}'` }

/** Collection query -> parameterised SQL. Like Firestore: only documents of THIS collection, and a field used in orderBy must exist. */
export function buildList(spec: ListSpec): SqlStmt {
  const parent = collParts(spec.path)
  const params: unknown[] = [parent]
  const where: string[] = ['parent = $1']
  for (const f of spec.where || []) {
    if (!OPS.has(f.op)) throw new Error(`bad operator: ${String(f.op).slice(0, 10)}`)
    const col = fieldExpr(f.field)
    if (f.op === 'in') {
      const vals = Array.isArray(f.value) ? f.value.slice(0, 30) : []
      if (!vals.length) { where.push('FALSE'); continue }
      const ph = vals.map((v) => { params.push(JSON.stringify(encode(v))); return `$${params.length}::jsonb` })
      where.push(`${col} IN (${ph.join(', ')})`)
    } else {
      params.push(JSON.stringify(encode(f.value)))
      const sql = f.op === '==' ? '=' : f.op === '!=' ? '<>' : f.op
      where.push(`${col} ${sql} $${params.length}::jsonb`)
    }
  }
  const order: string[] = []
  for (const o of spec.orderBy || []) { const col = fieldExpr(o.field); where.push(`${col} IS NOT NULL`); order.push(`${col} ${o.dir === 'desc' ? 'DESC' : 'ASC'}`) }
  order.push('id ASC')
  const limit = spec.limit && spec.limit > 0 ? ` LIMIT ${Math.min(Math.floor(spec.limit), 5000)}` : ' LIMIT 5000'
  return { query: `SELECT id, path, data FROM wk_docs WHERE ${where.join(' AND ')} ORDER BY ${order.join(', ')}${limit}`, params }
}
