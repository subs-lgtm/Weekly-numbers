/** Path rules shared by every adapter: collection paths have an odd number of segments, document paths an even number. */
const SEG = /^[^/\u0000-\u001f]{1,300}$/
export function splitPath(path: string): string[] {
  const parts = path.split('/')
  if (!parts.length || parts.some((p) => !SEG.test(p) || p === '.' || p === '..')) throw new Error(`bad path: ${path.slice(0, 80)}`)
  return parts
}
export function docParts(path: string): { path: string; parent: string; id: string } {
  const p = splitPath(path)
  if (p.length % 2 !== 0) throw new Error(`not a document path: ${path.slice(0, 80)}`)
  return { path: p.join('/'), parent: p.slice(0, -1).join('/'), id: p[p.length - 1] }
}
export function collParts(path: string): string {
  const p = splitPath(path)
  if (p.length % 2 !== 1) throw new Error(`not a collection path: ${path.slice(0, 80)}`)
  return p.join('/')
}
export function newId(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
  const b = new Uint8Array(20); crypto.getRandomValues(b)
  return Array.from(b, (x) => chars[x % chars.length]).join('')
}
