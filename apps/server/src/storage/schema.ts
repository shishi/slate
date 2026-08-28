export const LEDGER_SCHEMA = `
CREATE TABLE IF NOT EXISTS operations (
  operation_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'completed', 'rolled_back', 'conflict')),
  source_path TEXT,
  destination_path TEXT,
  temp_path TEXT,
  trash_path TEXT,
  base_revision TEXT,
  intended_revision TEXT,
  actor TEXT NOT NULL,
  client TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  request_fingerprint TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  warnings_json TEXT NOT NULL DEFAULT '[]',
  result_json TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE TABLE IF NOT EXISTS revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL,
  revision TEXT NOT NULL,
  operation_id TEXT NOT NULL REFERENCES operations(operation_id) ON DELETE RESTRICT,
  actor TEXT NOT NULL,
  client TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  UNIQUE(operation_id, path)
);

CREATE INDEX IF NOT EXISTS revisions_path_id
ON revisions(path, id DESC);
`;
