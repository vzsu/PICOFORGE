// server/scene/store.ts — variants, scene rows, edit log and snapshots in SQLite (docs/06 §3–§4)
// Every row is zod-validated on the way out (CLAUDE.md #2). Callers own the transaction: the bus
// wraps each user-visible change in one withTx (docs/06 §4 rule 1).

import { z } from "zod";
import {
  CommandSchema,
  ParamSourceSchema,
  ParamUnitSchema,
  PinRuleSchema,
  PinTargetSchema,
  type SceneNode,
  SceneNodeSchema,
  type SceneParam,
  type ScenePin,
  type SceneState,
  SceneStateSchema,
  TrsSchema,
} from "../domain/commands.ts";
import { ulid } from "../domain/ids.ts";
import { getDb } from "../db/db.ts";
import { bool01, jsonCol, textOrNull } from "../db/rows.ts";
import { stableStringify } from "./reduce.ts";

// ─── Variants ───────────────────────────────────────────────────────────────────────────────────

export interface Variant {
  id: string;
  projectId: string;
  parentId: string | null;
  name: string;
  rev: number;
  createdAt: number;
  updatedAt: number;
}

const VariantRow = z.object({
  id: z.string(),
  project_id: z.string(),
  parent_id: textOrNull,
  name: z.string(),
  rev: z.number().int(),
  created_at: z.number(),
  updated_at: z.number(),
}).transform((r): Variant => ({
  id: r.id,
  projectId: r.project_id,
  parentId: r.parent_id,
  name: r.name,
  rev: r.rev,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
}));

export function variantGet(id: string): Variant | undefined {
  const row = getDb().prepare("SELECT * FROM variants WHERE id = ?").get(id);
  return row ? VariantRow.parse(row) : undefined;
}

export function variantsForProject(projectId: string): Variant[] {
  return getDb()
    .prepare("SELECT * FROM variants WHERE project_id = ? ORDER BY created_at ASC, id ASC")
    .all(projectId)
    .map((r) => VariantRow.parse(r));
}

/** Insert a variant with its rev-0 snapshot (the base its edit log replays from). */
export function variantInsert(
  projectId: string,
  name: string,
  parentId: string | null,
  initial: Omit<SceneState, "variantId" | "rev">,
  now = Date.now(),
): Variant {
  const id = ulid();
  const db = getDb();
  db.prepare(
    "INSERT INTO variants(id, project_id, parent_id, name, rev, created_at, updated_at) VALUES (?,?,?,?,0,?,?)",
  ).run(id, projectId, parentId, name, now, now);
  const state: SceneState = { variantId: id, rev: 0, ...initial };
  writeRows(id, { variantId: id, rev: 0, nodes: [], params: [], pins: [] }, state);
  snapshotInsert(id, 0, state, now);
  return { id, projectId, parentId, name, rev: 0, createdAt: now, updatedAt: now };
}

export function variantBumpRev(id: string, rev: number, now = Date.now()): void {
  getDb().prepare("UPDATE variants SET rev = ?, updated_at = ? WHERE id = ?").run(rev, now, id);
}

// ─── Scene rows ─────────────────────────────────────────────────────────────────────────────────

const NodeRow = z.object({
  id: z.string(),
  parent_id: textOrNull,
  kind: SceneNodeSchema.shape.kind,
  name: z.string(),
  generator: textOrNull,
  op: SceneNodeSchema.shape.op,
  inputs_json: jsonCol(z.array(z.string())),
  trs_json: jsonCol(TrsSchema),
  data_json: jsonCol(z.record(z.unknown())),
  visible: bool01,
  locked: bool01,
  sort: z.number().int(),
}).transform((r): SceneNode => ({
  id: r.id,
  parentId: r.parent_id,
  kind: r.kind,
  name: r.name,
  generator: r.generator,
  op: r.op,
  inputs: r.inputs_json,
  trs: r.trs_json,
  data: r.data_json,
  visible: r.visible,
  locked: r.locked,
  sort: r.sort,
}));

const ParamRow = z.object({
  id: z.string(),
  node_id: textOrNull,
  name: z.string(),
  expr: z.string(),
  value: z.number().nullable(),
  unit: ParamUnitSchema,
  min: z.number().nullable(),
  max: z.number().nullable(),
  governing: bool01,
  source: ParamSourceSchema,
  rationale: textOrNull,
}).transform((r): SceneParam => ({
  id: r.id,
  nodeId: r.node_id,
  name: r.name,
  expr: r.expr,
  value: r.value,
  unit: r.unit,
  min: r.min,
  max: r.max,
  governing: r.governing,
  source: r.source,
  rationale: r.rationale,
}));

const PinRow = z.object({
  id: z.string(),
  actor: z.string(),
  target_json: jsonCol(PinTargetSchema),
  rule_json: jsonCol(PinRuleSchema),
}).transform((r): ScenePin => ({
  id: r.id,
  actor: r.actor,
  target: r.target_json,
  rule: r.rule_json,
}));

/** The variant's scene as stored (uses ix_nodes_variant, docs/06 §5). */
export function sceneLoad(variantId: string): SceneState | undefined {
  const v = variantGet(variantId);
  if (!v) return undefined;
  const db = getDb();
  return {
    variantId,
    rev: v.rev,
    nodes: db.prepare("SELECT * FROM scene_nodes WHERE variant_id = ? ORDER BY sort, id")
      .all(variantId).map((r) => NodeRow.parse(r)),
    params: db.prepare("SELECT * FROM params WHERE variant_id = ? ORDER BY name").all(variantId)
      .map((r) => ParamRow.parse(r)),
    pins: db.prepare("SELECT * FROM pins WHERE variant_id = ? ORDER BY created_at, id").all(
      variantId,
    )
      .map((r) => PinRow.parse(r)),
  };
}

function nodeArgs(variantId: string, n: SceneNode): Array<string | number | null> {
  return [
    n.id,
    variantId,
    n.parentId,
    n.kind,
    n.name,
    n.generator,
    n.op,
    JSON.stringify(n.inputs),
    JSON.stringify(n.trs),
    JSON.stringify(n.data),
    n.visible ? 1 : 0,
    n.locked ? 1 : 0,
    n.sort,
  ];
}

/** Parents before children, so the parent_id foreign key always holds. */
function parentsFirst(nodes: SceneNode[]): SceneNode[] {
  const ids = new Set(nodes.map((n) => n.id));
  const out: SceneNode[] = [];
  const placed = new Set<string>();
  let pending = [...nodes];
  while (pending.length > 0) {
    const next = pending.filter((n) =>
      !n.parentId || !ids.has(n.parentId) || placed.has(n.parentId)
    );
    if (next.length === 0) break; // a parent cycle: the reducer never creates one
    for (const n of next) {
      out.push(n);
      placed.add(n.id);
    }
    pending = pending.filter((n) => !placed.has(n.id));
  }
  return out;
}

/** Write the difference between two scenes of one variant: upsert changed rows, delete removed. */
export function writeRows(variantId: string, before: SceneState, after: SceneState): void {
  const db = getDb();
  const same = (a: unknown, b: unknown) => stableStringify(a) === stableStringify(b);

  const oldPins = new Map(before.pins.map((p) => [p.id, p]));
  const newPins = new Map(after.pins.map((p) => [p.id, p]));
  const oldParams = new Map(before.params.map((p) => [p.id, p]));
  const newParams = new Map(after.params.map((p) => [p.id, p]));
  const oldNodes = new Map(before.nodes.map((n) => [n.id, n]));
  const newNodes = new Map(after.nodes.map((n) => [n.id, n]));

  // Deletes: pins and params first, then nodes children first (cascades would also do it).
  for (const id of oldPins.keys()) {
    if (!newPins.has(id)) db.prepare("DELETE FROM pins WHERE id = ?").run(id);
  }
  for (const id of oldParams.keys()) {
    if (!newParams.has(id)) db.prepare("DELETE FROM params WHERE id = ?").run(id);
  }
  for (const n of parentsFirst(before.nodes).reverse()) {
    if (!newNodes.has(n.id)) db.prepare("DELETE FROM scene_nodes WHERE id = ?").run(n.id);
  }

  // Upserts: nodes parents first, then params, then pins.
  for (const n of parentsFirst(after.nodes)) {
    const old = oldNodes.get(n.id);
    if (old && same(old, n)) continue;
    db.prepare(
      `INSERT INTO scene_nodes(id, variant_id, parent_id, kind, name, generator, op, inputs_json, trs_json,
         data_json, visible, locked, sort) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET parent_id=excluded.parent_id, kind=excluded.kind, name=excluded.name,
         generator=excluded.generator, op=excluded.op, inputs_json=excluded.inputs_json,
         trs_json=excluded.trs_json, data_json=excluded.data_json, visible=excluded.visible,
         locked=excluded.locked, sort=excluded.sort`,
    ).run(...nodeArgs(variantId, n));
  }
  for (const p of after.params) {
    const old = oldParams.get(p.id);
    if (old && same(old, p)) continue;
    db.prepare(
      `INSERT INTO params(id, variant_id, node_id, name, expr, value, unit, min, max, governing, source, rationale)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET node_id=excluded.node_id, name=excluded.name, expr=excluded.expr,
         value=excluded.value, unit=excluded.unit, min=excluded.min, max=excluded.max,
         governing=excluded.governing, source=excluded.source, rationale=excluded.rationale`,
    ).run(
      p.id,
      variantId,
      p.nodeId,
      p.name,
      p.expr,
      p.value,
      p.unit,
      p.min,
      p.max,
      p.governing ? 1 : 0,
      p.source,
      p.rationale,
    );
  }
  let order = Date.now();
  for (const p of after.pins) {
    if (oldPins.has(p.id)) continue; // pins never change in place
    db.prepare(
      "INSERT INTO pins(id, variant_id, actor, target_json, rule_json, created_at) VALUES (?,?,?,?,?,?)",
    ).run(p.id, variantId, p.actor, JSON.stringify(p.target), JSON.stringify(p.rule), order++);
  }
}

// ─── Edit log ───────────────────────────────────────────────────────────────────────────────────

export interface EditRow {
  id: string;
  variantId: string;
  rev: number;
  actor: string;
  groupId: string | null;
  cmd: z.infer<typeof CommandSchema>;
  inverse: z.infer<typeof CommandSchema>;
  undone: boolean;
  createdAt: number;
}

const EditRowSchema = z.object({
  id: z.string(),
  variant_id: z.string(),
  rev: z.number().int(),
  actor: z.string(),
  group_id: textOrNull,
  cmd_json: jsonCol(CommandSchema),
  inverse_json: jsonCol(CommandSchema),
  undone: bool01,
  created_at: z.number(),
}).transform((r): EditRow => ({
  id: r.id,
  variantId: r.variant_id,
  rev: r.rev,
  actor: r.actor,
  groupId: r.group_id,
  cmd: r.cmd_json,
  inverse: r.inverse_json,
  undone: r.undone,
  createdAt: r.created_at,
}));

export function editInsert(e: Omit<EditRow, "undone">): void {
  getDb().prepare(
    `INSERT INTO edits(id, variant_id, rev, actor, group_id, cmd_json, inverse_json, undone, created_at)
     VALUES (?,?,?,?,?,?,?,0,?)`,
  ).run(
    e.id,
    e.variantId,
    e.rev,
    e.actor,
    e.groupId,
    JSON.stringify(e.cmd),
    JSON.stringify(e.inverse),
    e.createdAt,
  );
}

export function editSetUndone(ids: string[], undone: boolean): void {
  const db = getDb();
  for (const id of ids) {
    db.prepare("UPDATE edits SET undone = ? WHERE id = ?").run(undone ? 1 : 0, id);
  }
}

/** Edits after `rev`, oldest first (uses ix_edits_variant). */
export function editsAfter(variantId: string, rev: number): EditRow[] {
  return getDb()
    .prepare("SELECT * FROM edits WHERE variant_id = ? AND rev > ? ORDER BY rev ASC")
    .all(variantId, rev)
    .map((r) => EditRowSchema.parse(r));
}

/** Newest first, for undo/redo. */
export function editsNewestFirst(variantId: string, limit = 500): EditRow[] {
  return getDb()
    .prepare("SELECT * FROM edits WHERE variant_id = ? ORDER BY rev DESC LIMIT ?")
    .all(variantId, limit)
    .map((r) => EditRowSchema.parse(r));
}

export function editGet(id: string): EditRow | undefined {
  const row = getDb().prepare("SELECT * FROM edits WHERE id = ?").get(id);
  return row ? EditRowSchema.parse(row) : undefined;
}

// ─── Snapshots ──────────────────────────────────────────────────────────────────────────────────

export function snapshotInsert(
  variantId: string,
  rev: number,
  state: SceneState,
  now = Date.now(),
): void {
  getDb().prepare(
    "INSERT OR REPLACE INTO snapshots(variant_id, rev, state_json, created_at) VALUES (?,?,?,?)",
  ).run(variantId, rev, JSON.stringify(state), now);
}

const SnapshotRow = z.object({ rev: z.number().int(), state_json: jsonCol(SceneStateSchema) });

/** Latest snapshot at or below `rev` (primary key (variant_id, rev), docs/06 §5). */
export function snapshotLatest(
  variantId: string,
  atOrBelow = Number.MAX_SAFE_INTEGER,
): { rev: number; state: SceneState } | undefined {
  const row = getDb()
    .prepare(
      "SELECT rev, state_json FROM snapshots WHERE variant_id = ? AND rev <= ? ORDER BY rev DESC LIMIT 1",
    )
    .get(variantId, atOrBelow);
  if (!row) return undefined;
  const r = SnapshotRow.parse(row);
  return { rev: r.rev, state: r.state_json };
}
