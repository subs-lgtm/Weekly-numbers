/** Neon schema of the dashboard's document store. Idempotent; run lazily on first use and by scripts/migrate-firestore-to-neon.mjs. */
export const STORE_DDL: string[] = [
  `CREATE TABLE IF NOT EXISTS wk_docs (
    path TEXT PRIMARY KEY,
    parent TEXT NOT NULL,
    id TEXT NOT NULL,
    data JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS wk_docs_parent_idx ON wk_docs (parent)`,
  // Firestore's set(..., {merge:true}): objects merge recursively, everything else (arrays, scalars, timestamps) is replaced.
  `CREATE OR REPLACE FUNCTION wk_jsonb_merge(a jsonb, b jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE
      WHEN jsonb_typeof(a) = 'object' AND jsonb_typeof(b) = 'object' AND NOT (b ? '__ts') AND NOT (a ? '__ts') THEN
        COALESCE((SELECT jsonb_object_agg(k, CASE WHEN (a ? k) AND (b ? k) THEN wk_jsonb_merge(a -> k, b -> k) WHEN (b ? k) THEN b -> k ELSE a -> k END)
                  FROM (SELECT jsonb_object_keys(a) AS k UNION SELECT jsonb_object_keys(b)) s), '{}'::jsonb)
      ELSE b END
  $$`,
]
