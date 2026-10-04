export const LEDGER_SCHEMA_VERSION = 5;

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

CREATE TABLE IF NOT EXISTS asset_reference_history (
  asset_path TEXT NOT NULL,
  source_path TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('markdown', 'html', 'css')),
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  PRIMARY KEY (asset_path, source_path, kind)
);

CREATE INDEX IF NOT EXISTS asset_reference_history_asset_last_seen
ON asset_reference_history(asset_path, last_seen_at DESC, source_path);

CREATE TABLE IF NOT EXISTS asset_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  asset_directory TEXT NOT NULL,
  text_warning_mib REAL NOT NULL DEFAULT 10,
  text_max_mib REAL NOT NULL DEFAULT 50
);

INSERT OR IGNORE INTO asset_settings (id, asset_directory) VALUES (1, '_assets');

CREATE TABLE IF NOT EXISTS asset_directories (
  path TEXT PRIMARY KEY
);

INSERT OR IGNORE INTO asset_directories (path) VALUES ('_assets');

CREATE TABLE IF NOT EXISTS link_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  auto_update_links INTEGER NOT NULL CHECK (auto_update_links IN (0, 1))
);

INSERT OR IGNORE INTO link_settings (id, auto_update_links) VALUES (1, 1);

CREATE TABLE IF NOT EXISTS property_types (
  key TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('text', 'number', 'boolean', 'date', 'datetime', 'link', 'list'))
);

CREATE TABLE IF NOT EXISTS mcp_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  occurred_at TEXT NOT NULL,
  client TEXT NOT NULL,
  operation_id TEXT,
  tool TEXT NOT NULL,
  target TEXT NOT NULL,
  success INTEGER NOT NULL CHECK (success IN (0, 1)),
  revision TEXT
);

CREATE INDEX IF NOT EXISTS mcp_audit_occurred_at ON mcp_audit(occurred_at);
`;
