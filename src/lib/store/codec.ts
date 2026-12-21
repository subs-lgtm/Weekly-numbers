/**
 * Value codec for the Neon document store. Documents are JSONB; a Firestore timestamp is stored as {"__ts": "<ISO>"} so its TYPE survives
 * (server code calls `cachedAt.toDate()`), and `serverTimestamp()` travels from the browser as {"__sv": "ts"} and is resolved to "now" on the server.
 */
export class Ts {
  readonly iso: string
  constructor(iso: string) { this.iso = iso }
  toDate(): Date { return new Date(this.iso) }
  toMillis(): number { return Date.parse(this.iso) }
  get seconds(): number { return Math.floor(Date.parse(this.iso) / 1000) }
  toJSON() { return { __ts: this.iso } }
}

export const SERVER_TS = { __sv: 'ts' } as const
export const isServerTs = (v: unknown): boolean => !!v && typeof v === 'object' && (v as { __sv?: unknown }).__sv === 'ts'

/** Plain JS value -> JSON-safe stored value. Dates and server-timestamp sentinels become {"__ts"}; undefined keys are dropped. */
export function encode(v: unknown, now: () => string = () => new Date().toISOString()): unknown {
  if (v === undefined) return undefined
  if (v === null) return null
  if (v instanceof Date) return { __ts: v.toISOString() }
  if (v instanceof Ts) return { __ts: v.iso }
  if (isServerTs(v)) return { __ts: now() }
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (Array.isArray(v)) return v.map((x) => { const e = encode(x, now); return e === undefined ? null : e })
  if (typeof v === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) { const e = encode(x, now); if (e !== undefined) out[k] = e }
    return out
  }
  return v
}

/** Stored JSON -> value with {"__ts"} turned into Ts objects (toDate / toMillis / seconds). */
export function decode(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(decode)
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    const keys = Object.keys(o)
    if (keys.length === 1 && keys[0] === '__ts' && typeof o.__ts === 'string') return new Ts(o.__ts)
    const out: Record<string, unknown> = {}
    for (const k of keys) out[k] = decode(o[k])
    return out
  }
  return v
}
