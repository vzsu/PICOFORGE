// server/scene/bus.ts — the command bus (docs/04 §3)
// dispatch(actor, cmd): validate → permissions → one transaction (apply, append the edit with its
// inverse, bump rev) → commit → broadcast scene.patch → return effects for the scheduler.
// Undo/redo are rows in the same append-only log (docs/06 §4 rule 2).

import {
  type Actor,
  actorLabel,
  type Command,
  type CommandError,
  type CommandResult,
  CommandSchema,
  type Effect,
  isSceneCommand,
  type PatchOp,
  type SceneState,
  SYSTEM_ONLY,
} from "../domain/commands.ts";
import type { ServerFrame } from "../domain/events.ts";
import { ulid } from "../domain/ids.ts";
import { err, ok, type Result } from "../domain/result.ts";
import { withTx } from "../db/db.ts";
import { applyCommand, type ReducibleCommand, touchedKeys } from "./reduce.ts";
import {
  editGet,
  editInsert,
  type EditRow,
  editsAfter,
  editSetUndone,
  editsNewestFirst,
  sceneLoad,
  snapshotInsert,
  snapshotLatest,
  type Variant,
  variantBumpRev,
  variantGet,
  variantInsert,
  variantsForProject,
  writeRows,
} from "./store.ts";

/** docs/06 §4 rule 4: a snapshot every 50 edits (and on every validated build, see snapshotNow). */
export const SNAPSHOT_EVERY = 50;

export interface BusDeps {
  /** Broadcast a frame to every window; returns its seq when it went to a single stream. */
  emit: (frame: ServerFrame) => number | null;
  now?: () => number;
}

export interface DispatchInput {
  /** The variant a scene command edits. Not needed for variant.fork and run.*. */
  variantId?: string;
  /** The rev the actor last saw; older revs touching the same node get STALE_REV. */
  baseRev?: number;
  /** Edits that undo together: one agent turn, one drag (docs/06 edits.group_id). */
  groupId?: string;
  cmd: unknown;
}

const fail = (code: CommandError["code"], message: string, current?: unknown) =>
  err<CommandError>({ code, message, current });

function permitted(actor: Actor, cmd: Command): Result<true, CommandError> {
  if (SYSTEM_ONLY.has(cmd.t) && actor.kind !== "system") {
    return fail("FORBIDDEN", `${cmd.t} is internal; use the public commands`);
  }
  // docs/04 §3: `run.cancel "all"` belongs to the user; it overrides everything.
  if (cmd.t === "run.cancel" && cmd.runId === "all" && actor.kind !== "user") {
    return fail("FORBIDDEN", "only the user can cancel every run");
  }
  return ok(true);
}

/** Keys an edit-log row changed (undo/redo rows change what their targets changed). */
function rowKeys(row: EditRow): string[] {
  if (row.cmd.t === "edit.undo" || row.cmd.t === "edit.redo") {
    return row.cmd.editIds.flatMap((id) => {
      const target = editGet(id);
      return target ? rowKeys(target) : [];
    });
  }
  return isReducible(row.cmd) ? touchedKeys(row.cmd) : [];
}

function isReducible(c: Command): c is ReducibleCommand {
  return isSceneCommand(c) && c.t !== "edit.undo" && c.t !== "edit.redo";
}

function currentOf(state: SceneState, key: string): unknown {
  const [kind, id] = key.split(":");
  return kind === "node"
    ? state.nodes.find((n) => n.id === id)
    : state.params.find((p) => p.id === id);
}

/** Fill the ids the reducer must not invent, so the stored edit replays identically. */
function resolve(cmd: ReducibleCommand, actor: Actor): ReducibleCommand {
  if (cmd.t === "op.add" && !cmd.nodeId) return { ...cmd, nodeId: ulid() };
  if (cmd.t === "param.set" && !cmd.source && actor.kind !== "system") {
    return { ...cmd, source: actor.kind === "user" ? "user" : "agent" };
  }
  if (cmd.t === "pin.add") {
    return { ...cmd, pinId: cmd.pinId ?? ulid(), owner: cmd.owner ?? actorLabel(actor) };
  }
  return cmd;
}

interface Commit {
  variant: Variant;
  before: SceneState;
  after: SceneState;
  rows: Array<Omit<EditRow, "undone">>;
  ops: PatchOp[];
  undone?: { ids: string[]; value: boolean };
}

/** Write one commit (rows, new state, rev) inside the caller's transaction. */
function writeCommit(c: Commit, now: number): number {
  writeRows(c.variant.id, c.before, c.after);
  for (const r of c.rows) editInsert(r);
  if (c.undone) editSetUndone(c.undone.ids, c.undone.value);
  const rev = c.rows[c.rows.length - 1].rev;
  variantBumpRev(c.variant.id, rev, now);
  if (rev % SNAPSHOT_EVERY === 0) snapshotInsert(c.variant.id, rev, { ...c.after, rev }, now);
  return rev;
}

export function dispatch(
  actor: Actor,
  input: DispatchInput,
  deps: BusDeps,
): Result<CommandResult, CommandError> {
  const parsed = CommandSchema.safeParse(input.cmd);
  if (!parsed.success) {
    return fail(
      "INVALID_COMMAND",
      parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
    );
  }
  const cmd = parsed.data;
  const allowed = permitted(actor, cmd);
  if (!allowed.ok) return allowed;
  const now = deps.now?.() ?? Date.now();

  if (cmd.t === "run.start") {
    if (!variantGet(cmd.variantId)) return fail("NOT_FOUND", `no variant ${cmd.variantId}`);
    return ok({
      editId: null,
      variantId: cmd.variantId,
      rev: null,
      seq: null,
      effects: [{ t: "run.start", variantId: cmd.variantId, mode: cmd.mode, prompt: cmd.prompt }],
    });
  }
  if (cmd.t === "run.cancel") {
    return ok({
      editId: null,
      variantId: null,
      rev: null,
      seq: null,
      effects: [{ t: "run.cancel", runId: cmd.runId }],
    });
  }
  if (cmd.t === "variant.fork") return fork(cmd.fromVariantId, cmd.name, now);
  if (!isReducible(cmd)) return fail("FORBIDDEN", `${cmd.t} goes through undo()/redo()`);

  const variantId = input.variantId;
  if (!variantId) return fail("INVALID_COMMAND", "a scene command needs variantId");
  const resolved = resolve(cmd, actor);

  let committed: Result<{ result: CommandResult; frame: ServerFrame }, CommandError>;
  try {
    committed = withTx(() => {
      const variant = variantGet(variantId);
      const before = sceneLoad(variantId);
      if (!variant || !before) return fail("NOT_FOUND", `no variant ${variantId}`);

      // docs/04 §3 conflicts: an older base rev that touches what a later edit touched.
      if (input.baseRev !== undefined && input.baseRev < variant.rev) {
        const mine = new Set(touchedKeys(resolved));
        for (const row of editsAfter(variantId, input.baseRev)) {
          const clash = rowKeys(row).find((k) => mine.has(k));
          if (clash) {
            return fail(
              "STALE_REV",
              `changed by ${row.actor} at rev ${row.rev} (you edited rev ${input.baseRev})`,
              { rev: variant.rev, value: currentOf(before, clash) },
            );
          }
        }
      }

      const applied = applyCommand(before, resolved, actorLabel(actor));
      if (!applied.ok) return applied;
      const editId = ulid();
      const rev = variant.rev + 1;
      const label = actorLabel(actor);
      writeCommit({
        variant,
        before,
        after: applied.value.state,
        rows: [{
          id: editId,
          variantId,
          rev,
          actor: label,
          groupId: input.groupId ?? null,
          cmd: resolved,
          inverse: applied.value.inverse,
          createdAt: now,
        }],
        ops: [],
      }, now);
      const effects: Effect[] = applied.value.rebuild.length > 0
        ? [{ t: "rebuild", variantId, nodeIds: applied.value.rebuild }]
        : [];
      return ok({
        result: { editId, variantId, rev, seq: null, effects },
        frame: {
          type: "scene.patch",
          variantId,
          rev,
          ops: [{ editId, actor: label, cmd: resolved }],
        },
      });
    });
  } catch (e) {
    // UNIQUE(variant_id, rev): another writer committed first (docs/06 §4 rule 3).
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes("UNIQUE")) return fail("STALE_REV", "another edit landed first; retry", null);
    throw e;
  }
  return broadcast(committed, deps);
}

/** Broadcast after commit: no network work inside a transaction (docs/06 §4 rule 1). */
function broadcast(
  c: Result<{ result: CommandResult; frame: ServerFrame }, CommandError>,
  deps: BusDeps,
): Result<CommandResult, CommandError> {
  if (!c.ok) return c;
  const seq = deps.emit(c.value.frame);
  return ok({ ...c.value.result, seq });
}

// ─── Undo / redo ────────────────────────────────────────────────────────────────────────────────

function isMeta(row: EditRow): boolean {
  return row.cmd.t === "edit.undo" || row.cmd.t === "edit.redo";
}

/** The newest group of live (not undone) edits: what one undo reverses (DATA-UNDO-02). */
function undoTarget(rows: EditRow[]): EditRow[] {
  const live = rows.filter((r) => !isMeta(r) && !r.undone); // newest first
  if (live.length === 0) return [];
  const top = live[0];
  if (!top.groupId) return [top];
  const out: EditRow[] = [];
  for (const r of live) {
    if (r.groupId !== top.groupId) break;
    out.push(r);
  }
  return out; // newest first: inverses apply in this order
}

/** Undone edits newer than every live edit can be redone; a new edit abandons them (docs/06 §4). */
function redoTarget(rows: EditRow[]): EditRow[] {
  const normal = rows.filter((r) => !isMeta(r));
  const newestLive = normal.find((r) => !r.undone)?.rev ?? -1;
  const redoable = normal.filter((r) => r.undone && r.rev > newestLive).reverse(); // oldest first
  if (redoable.length === 0) return [];
  const first = redoable[0];
  if (!first.groupId) return [first];
  const out: EditRow[] = [];
  for (const r of redoable) {
    if (r.groupId !== first.groupId) break;
    out.push(r);
  }
  return out; // oldest first: commands re-apply in this order
}

function step(
  actor: Actor,
  variantId: string,
  deps: BusDeps,
  dir: "undo" | "redo",
): Result<CommandResult, CommandError> {
  const now = deps.now?.() ?? Date.now();
  return broadcast(
    withTx(() => {
      const variant = variantGet(variantId);
      const before = sceneLoad(variantId);
      if (!variant || !before) return fail("NOT_FOUND", `no variant ${variantId}`);
      const rows = editsNewestFirst(variantId);
      const targets = dir === "undo" ? undoTarget(rows) : redoTarget(rows);
      if (targets.length === 0) {
        return fail(dir === "undo" ? "NOTHING_TO_UNDO" : "NOTHING_TO_REDO", `nothing to ${dir}`);
      }
      let state = before;
      const label = actorLabel(actor);
      const metaId = ulid();
      const ops: PatchOp[] = [];
      const rebuild = new Set<string>();
      for (const t of targets) {
        const c = dir === "undo" ? t.inverse : t.cmd;
        if (!isReducible(c)) return fail("INVALID_COMMAND", `edit ${t.id} cannot be ${dir}ne`);
        const a = applyCommand(state, c, label);
        if (!a.ok) return a;
        state = a.value.state;
        a.value.rebuild.forEach((id) => rebuild.add(id));
        ops.push({ editId: metaId, actor: label, cmd: c });
      }
      const ids = targets.map((t) => t.id);
      const meta: Command = dir === "undo"
        ? { t: "edit.undo", editIds: ids }
        : { t: "edit.redo", editIds: ids };
      const inverse: Command = dir === "undo"
        ? { t: "edit.redo", editIds: ids }
        : { t: "edit.undo", editIds: ids };
      const rev = variant.rev + 1;
      writeCommit({
        variant,
        before,
        after: state,
        rows: [{
          id: metaId,
          variantId,
          rev,
          actor: label,
          groupId: null,
          cmd: meta,
          inverse,
          createdAt: now,
        }],
        ops,
        undone: { ids, value: dir === "undo" },
      }, now);
      const effects: Effect[] = rebuild.size > 0
        ? [{ t: "rebuild", variantId, nodeIds: [...rebuild] }]
        : [];
      return ok({
        result: { editId: metaId, variantId, rev, seq: null, effects },
        frame: { type: "scene.patch", variantId, rev, ops },
      });
    }),
    deps,
  );
}

export const undo = (actor: Actor, variantId: string, deps: BusDeps) =>
  step(actor, variantId, deps, "undo");
export const redo = (actor: Actor, variantId: string, deps: BusDeps) =>
  step(actor, variantId, deps, "redo");

// ─── Replay, snapshots, forks ───────────────────────────────────────────────────────────────────

/**
 * Rebuild a variant's scene from a snapshot plus the edit log after it. `fromRev` picks the
 * snapshot (0 = the variant's base, i.e. a full replay). DATA-SNAP-01 compares the two.
 */
export function replay(
  variantId: string,
  fromRev = Number.MAX_SAFE_INTEGER,
): Result<SceneState, CommandError> {
  const snap = snapshotLatest(variantId, fromRev);
  if (!snap) return fail("NOT_FOUND", `no snapshot for ${variantId}`);
  let state = snap.state;
  const byId = new Map<string, EditRow>();
  for (const row of editsAfter(variantId, snap.rev)) {
    byId.set(row.id, row);
    const label = row.actor;
    const steps: ReducibleCommand[] = [];
    if (row.cmd.t === "edit.undo" || row.cmd.t === "edit.redo") {
      for (const id of row.cmd.editIds) {
        const t = byId.get(id) ?? editGet(id);
        if (!t) return fail("NOT_FOUND", `edit ${id} is missing from the log`);
        const c = row.cmd.t === "edit.undo" ? t.inverse : t.cmd;
        if (isReducible(c)) steps.push(c);
      }
    } else if (isReducible(row.cmd)) steps.push(row.cmd);
    for (const c of steps) {
      const a = applyCommand(state, c, label);
      if (!a.ok) return a;
      state = a.value.state;
    }
    state = { ...state, rev: row.rev };
  }
  return ok(state);
}

/** Snapshot the current scene now (docs/06 §4 rule 4: also on every validated build). */
export function snapshotNow(variantId: string): void {
  const s = sceneLoad(variantId);
  if (s) snapshotInsert(variantId, s.rev, s);
}

/** A new variant whose scene copies the source with fresh ids (references remapped). */
function fork(
  fromVariantId: string,
  name: string,
  now: number,
): Result<CommandResult, CommandError> {
  return withTx(() => {
    const src = variantGet(fromVariantId);
    const s = sceneLoad(fromVariantId);
    if (!src || !s) return fail("NOT_FOUND", `no variant ${fromVariantId}`);
    const map = new Map<string, string>(s.nodes.map((n) => [n.id, ulid()]));
    const re = (id: string) => map.get(id) ?? id;
    const v = variantInsert(src.projectId, name, src.id, {
      nodes: s.nodes.map((n) => ({
        ...n,
        id: re(n.id),
        parentId: n.parentId ? re(n.parentId) : null,
        inputs: n.inputs.map(re),
      })),
      params: s.params.map((p) => ({ ...p, id: ulid(), nodeId: p.nodeId ? re(p.nodeId) : null })),
      pins: s.pins.map((p) => ({
        ...p,
        id: ulid(),
        target: { ...p.target, nodeId: re(p.target.nodeId) },
      })),
    }, now);
    return ok({
      editId: null,
      variantId: v.id,
      rev: 0,
      seq: null,
      effects: [{ t: "variant.created", variantId: v.id }],
    });
  });
}

/** The project's first variant, created empty on first use ("main"; docs/14 §3 default variant). */
export function defaultVariant(projectId: string, now = Date.now()): Variant {
  return withTx(() => {
    const existing = variantsForProjectFirst(projectId);
    return existing ??
      variantInsert(projectId, "main", null, { nodes: [], params: [], pins: [] }, now);
  });
}

function variantsForProjectFirst(projectId: string): Variant | undefined {
  return variantsForProject(projectId)[0];
}
