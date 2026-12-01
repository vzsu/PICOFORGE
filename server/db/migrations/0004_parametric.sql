-- 0004_parametric.sql — the parametric scene (docs/06 §3, written there as "0002_parametric";
-- 0002 was already taken by run states). Studies, scans and measurements come with P7/P8.

CREATE TABLE variants (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  parent_id   TEXT REFERENCES variants(id),
  name        TEXT NOT NULL,
  rev         INTEGER NOT NULL DEFAULT 0,
  code_version_id TEXT REFERENCES code_versions(id),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX ix_variants_project ON variants(project_id, updated_at DESC);

CREATE TABLE scene_nodes (
  id          TEXT PRIMARY KEY,
  variant_id  TEXT NOT NULL REFERENCES variants(id) ON DELETE CASCADE,
  parent_id   TEXT REFERENCES scene_nodes(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('part','op','group','nurbs_surface','nurbs_curve','reference')),
  name        TEXT NOT NULL,
  generator   TEXT,
  op          TEXT CHECK (op IS NULL OR op IN ('union','subtract','intersect','offset','shell','fillet','mirror','pattern')),
  inputs_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(inputs_json)),
  trs_json    TEXT NOT NULL DEFAULT '{"t":[0,0,0],"r":[0,0,0,1],"s":[1,1,1]}' CHECK (json_valid(trs_json)),
  data_json   TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(data_json)),
  visible     INTEGER NOT NULL DEFAULT 1 CHECK (visible IN (0,1)),
  locked      INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0,1)),
  sort        INTEGER NOT NULL DEFAULT 0,
  UNIQUE (variant_id, name)
);
CREATE INDEX ix_nodes_variant ON scene_nodes(variant_id, sort);

CREATE TABLE params (
  id          TEXT PRIMARY KEY,
  variant_id  TEXT NOT NULL REFERENCES variants(id) ON DELETE CASCADE,
  node_id     TEXT REFERENCES scene_nodes(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  expr        TEXT NOT NULL,
  value       REAL,
  unit        TEXT NOT NULL DEFAULT 'mm',
  min         REAL, max REAL,
  governing   INTEGER NOT NULL DEFAULT 0 CHECK (governing IN (0,1)),
  source      TEXT NOT NULL CHECK (source IN ('brief','user','agent','scan','emitter')),
  rationale   TEXT,
  UNIQUE (variant_id, name)
);

CREATE TABLE edits (
  id          TEXT PRIMARY KEY,
  variant_id  TEXT NOT NULL REFERENCES variants(id) ON DELETE CASCADE,
  rev         INTEGER NOT NULL,
  actor       TEXT NOT NULL,
  group_id    TEXT,
  cmd_json    TEXT NOT NULL CHECK (json_valid(cmd_json)),
  inverse_json TEXT NOT NULL CHECK (json_valid(inverse_json)),
  undone      INTEGER NOT NULL DEFAULT 0 CHECK (undone IN (0,1)),
  created_at  INTEGER NOT NULL,
  UNIQUE (variant_id, rev)
);
CREATE INDEX ix_edits_variant ON edits(variant_id, rev DESC);

CREATE TABLE snapshots (
  variant_id  TEXT NOT NULL REFERENCES variants(id) ON DELETE CASCADE,
  rev         INTEGER NOT NULL,
  state_json  TEXT NOT NULL CHECK (json_valid(state_json)),
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (variant_id, rev)
);

CREATE TABLE cache_entries (
  key         TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('dll','voxels','mesh','mesh_lod','points','ao','thumb','scan_dense','analysis')),
  path        TEXT NOT NULL,
  size_bytes  INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL,
  hits        INTEGER NOT NULL DEFAULT 0,
  pinned      INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0,1))
);
CREATE INDEX ix_cache_lru ON cache_entries(kind, pinned, last_used_at);

CREATE TABLE pins (
  id          TEXT PRIMARY KEY,
  variant_id  TEXT NOT NULL REFERENCES variants(id) ON DELETE CASCADE,
  actor       TEXT NOT NULL,
  target_json TEXT NOT NULL CHECK (json_valid(target_json)),
  rule_json   TEXT NOT NULL CHECK (json_valid(rule_json)),
  created_at  INTEGER NOT NULL
);

CREATE TABLE agent_clients (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  version     TEXT,
  first_seen  INTEGER NOT NULL,
  last_seen   INTEGER NOT NULL,
  revoked     INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0,1))
);
