// GENERATED from server/domain/commands.ts by `deno task gen:protocol`. Do not edit here.
// server/domain/commands.ts — the command bus vocabulary (docs/04 §3, docs/08 §1, docs/06 §3)
// Every scene change from any actor is one of these commands. Shared with the app through
// `deno task gen:protocol`, so this file imports only zod and sibling protocol files.

import { z } from "zod";
import { ModeSchema } from "./modes.ts";

// ─── Values ─────────────────────────────────────────────────────────────────────────────────────

const Vec3 = z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]);
const Quat = z.tuple([
  z.number().finite(),
  z.number().finite(),
  z.number().finite(),
  z.number().finite(),
]);

/** Translation (mm), rotation (unit quaternion x y z w), scale — scene_nodes.trs_json. */
export const TrsSchema = z.object({ t: Vec3, r: Quat, s: Vec3 });
export type Trs = z.infer<typeof TrsSchema>;
export const IDENTITY_TRS: Trs = { t: [0, 0, 0], r: [0, 0, 0, 1], s: [1, 1, 1] };

export const BoolOpSchema = z.enum(["union", "subtract", "intersect"]);
export type BoolOp = z.infer<typeof BoolOpSchema>;

/** scene_nodes.op (docs/06 §3): booleans plus the shape ops. */
export const NodeOpSchema = z.enum([
  "union",
  "subtract",
  "intersect",
  "offset",
  "shell",
  "fillet",
  "mirror",
  "pattern",
]);

export const NodeKindSchema = z.enum([
  "part",
  "op",
  "group",
  "nurbs_surface",
  "nurbs_curve",
  "reference",
]);

/** A stable name used in code: ctx.Part("name") (docs/06 scene_nodes.name). */
export const NodeNameSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/);
export const ParamNameSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/);

export const ParamUnitSchema = z.enum([
  "mm",
  "deg",
  "rad",
  "rpm",
  "count",
  "mps",
  "mpa",
  "w",
  "kg",
  "ratio",
  "in",
]);

/**
 * Pin target and rule, from the docs/06 `pins` column comments:
 * target_json {nodeId, feature:'hole'|'face'|'edge', at:[x,y,z]};
 * rule_json {keep:true} | {dim:'d', value:6.2, tol:0.1}.
 */
export const PinTargetSchema = z.object({
  nodeId: z.string().min(1),
  feature: z.enum(["hole", "face", "edge"]),
  at: Vec3,
});
export const PinRuleSchema = z.union([
  z.object({ keep: z.literal(true) }),
  z.object({ dim: z.string().min(1), value: z.number().finite(), tol: z.number().nonnegative() }),
]);

/** One NURBS control-point change (DECISION: docs/04 names ControlPointEdit but leaves it open). */
export const ControlPointEditSchema = z.object({
  u: z.number().int().nonnegative(),
  v: z.number().int().nonnegative(),
  p: Vec3,
  w: z.number().positive().optional(),
});

// ─── Actors ─────────────────────────────────────────────────────────────────────────────────────

/**
 * docs/04 §3 Actor. `system` is the build pipeline registering parts and brief parameters
 * (DECISION: those changes go through the edit log too, so replay and undo see them).
 */
export const ActorSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("user") }),
  z.object({
    kind: z.literal("agent"),
    origin: z.union([z.literal("internal"), z.string().regex(/^mcp:[\w.-]{1,64}$/)]),
  }),
  z.object({ kind: z.literal("system") }),
]);
export type Actor = z.infer<typeof ActorSchema>;

/** edits.actor text: 'user' | 'agent:internal' | 'mcp:claude-code' | 'system'. */
export function actorLabel(a: Actor): string {
  return a.kind === "agent" ? (a.origin === "internal" ? "agent:internal" : a.origin) : a.kind;
}

// ─── Commands any actor may send (docs/04 §3) ───────────────────────────────────────────────────

const PartTransform = z.object({
  t: z.literal("part.transform"),
  nodeId: z.string().min(1),
  trs: TrsSchema,
});
const ParamSet = z.object({
  t: z.literal("param.set"),
  paramId: z.string().min(1),
  expr: z.string().min(1).max(1000),
  /** Who owns the value afterwards; the bus sets it from the actor (user/agent edits beat the brief). */
  source: z.enum(["brief", "user", "agent", "scan", "emitter"]).optional(),
});
const OpAdd = z.object({
  t: z.literal("op.add"),
  op: BoolOpSchema,
  inputs: z.array(z.string().min(1)).min(2).max(64),
  name: NodeNameSchema.optional(),
  /** Assigned by the bus before the edit is stored, so replay recreates the same id. */
  nodeId: z.string().min(1).optional(),
});
const NodeDelete = z.object({ t: z.literal("node.delete"), nodeId: z.string().min(1) });
const NodeHide = z.object({ t: z.literal("node.hide"), nodeId: z.string().min(1) });
const NodeShow = z.object({ t: z.literal("node.show"), nodeId: z.string().min(1) });
const NurbsEdit = z.object({
  t: z.literal("nurbs.edit"),
  nodeId: z.string().min(1),
  cp: z.array(ControlPointEditSchema).min(1).max(4096),
});
const PinAdd = z.object({
  t: z.literal("pin.add"),
  target: PinTargetSchema,
  rule: PinRuleSchema,
  /** Assigned by the bus. */
  pinId: z.string().min(1).optional(),
  /** Actor label of whoever placed the pin; assigned by the bus, kept through undo/redo. */
  owner: z.string().optional(),
});
const VariantFork = z.object({
  t: z.literal("variant.fork"),
  fromVariantId: z.string().min(1),
  name: z.string().min(1).max(120),
});
const RunStart = z.object({
  t: z.literal("run.start"),
  variantId: z.string().min(1),
  mode: ModeSchema,
  prompt: z.string().max(32_000).optional(),
});
const RunCancel = z.object({
  t: z.literal("run.cancel"),
  runId: z.union([z.literal("all"), z.string().min(1)]),
});

// ─── Commands only the system (build pipeline) and undo use ─────────────────────────────────────

/** A scene node as stored (docs/06 scene_nodes), minus variant_id. */
export const SceneNodeSchema = z.object({
  id: z.string().min(1),
  parentId: z.string().nullable(),
  kind: NodeKindSchema,
  name: NodeNameSchema,
  generator: z.string().nullable(),
  op: NodeOpSchema.nullable(),
  inputs: z.array(z.string()),
  trs: TrsSchema,
  data: z.record(z.unknown()),
  visible: z.boolean(),
  locked: z.boolean(),
  sort: z.number().int(),
});
export type SceneNode = z.infer<typeof SceneNodeSchema>;

export const ParamSourceSchema = z.enum(["brief", "user", "agent", "scan", "emitter"]);

/** A parameter as stored (docs/06 params), minus variant_id. */
export const SceneParamSchema = z.object({
  id: z.string().min(1),
  nodeId: z.string().nullable(),
  name: ParamNameSchema,
  expr: z.string().min(1).max(1000),
  value: z.number().nullable(),
  unit: ParamUnitSchema,
  min: z.number().nullable(),
  max: z.number().nullable(),
  governing: z.boolean(),
  source: ParamSourceSchema,
  rationale: z.string().nullable(),
});
export type SceneParam = z.infer<typeof SceneParamSchema>;

export const ScenePinSchema = z.object({
  id: z.string().min(1),
  actor: z.string(),
  target: PinTargetSchema,
  rule: PinRuleSchema,
});
export type ScenePin = z.infer<typeof ScenePinSchema>;

const NodeAdd = z.object({ t: z.literal("node.add"), node: SceneNodeSchema });
/** A build changed a part's code-owned data (its material); user-owned trs/visible stay. */
const NodeData = z.object({
  t: z.literal("node.data"),
  nodeId: z.string().min(1),
  data: z.record(z.unknown()),
});
/** Inverse of node.delete: the node, its subtree and their parameters come back as they were. */
const NodeRestore = z.object({
  t: z.literal("node.restore"),
  nodes: z.array(SceneNodeSchema).min(1),
  params: z.array(SceneParamSchema),
  pins: z.array(ScenePinSchema),
});
const ParamDefine = z.object({ t: z.literal("param.define"), param: SceneParamSchema });
const ParamRemove = z.object({ t: z.literal("param.remove"), paramId: z.string().min(1) });
const PinRemove = z.object({ t: z.literal("pin.remove"), pinId: z.string().min(1) });
/** Undo / redo rows in the edit log: they name the edits they reverse or re-apply. */
const EditUndo = z.object({ t: z.literal("edit.undo"), editIds: z.array(z.string()).min(1) });
const EditRedo = z.object({ t: z.literal("edit.redo"), editIds: z.array(z.string()).min(1) });

export const CommandSchema = z.discriminatedUnion("t", [
  PartTransform,
  ParamSet,
  OpAdd,
  NodeDelete,
  NodeHide,
  NodeShow,
  NurbsEdit,
  PinAdd,
  VariantFork,
  RunStart,
  RunCancel,
  NodeAdd,
  NodeData,
  NodeRestore,
  ParamDefine,
  ParamRemove,
  PinRemove,
  EditUndo,
  EditRedo,
]);
export type Command = z.infer<typeof CommandSchema>;

/** Commands only the system may dispatch (users and agents get FORBIDDEN). */
export const SYSTEM_ONLY: ReadonlySet<Command["t"]> = new Set([
  "node.add",
  "node.data",
  "node.restore",
  "param.define",
  "param.remove",
  "pin.remove",
  "edit.undo",
  "edit.redo",
]);

/** Commands that change a variant's scene and land in its edit log. */
export type SceneCommand = Exclude<Command, { t: "variant.fork" | "run.start" | "run.cancel" }>;
export function isSceneCommand(c: Command): c is SceneCommand {
  return c.t !== "variant.fork" && c.t !== "run.start" && c.t !== "run.cancel";
}

// ─── Results ────────────────────────────────────────────────────────────────────────────────────

/** Derived work a command asks for (docs/04 §3 step 5). */
export const EffectSchema = z.discriminatedUnion("t", [
  z.object({ t: z.literal("rebuild"), variantId: z.string(), nodeIds: z.array(z.string()) }),
  z.object({
    t: z.literal("run.start"),
    variantId: z.string(),
    mode: ModeSchema,
    prompt: z.string().optional(),
  }),
  z.object({ t: z.literal("run.cancel"), runId: z.string() }),
  z.object({ t: z.literal("variant.created"), variantId: z.string() }),
]);
export type Effect = z.infer<typeof EffectSchema>;

export const CommandErrorCodeSchema = z.enum([
  "INVALID_COMMAND",
  "FORBIDDEN",
  "NOT_FOUND",
  "STALE_REV",
  "DANGLING_REF",
  "NAME_TAKEN",
  "NOTHING_TO_UNDO",
  "NOTHING_TO_REDO",
  "PARAM_SYNTAX",
  "PARAM_UNKNOWN",
  "PARAM_CYCLE",
  "PARAM_RANGE",
  "WRONG_KIND",
]);
export type CommandErrorCode = z.infer<typeof CommandErrorCodeSchema>;

export interface CommandError {
  code: CommandErrorCode;
  message: string;
  /** STALE_REV: the current value of what the command touched (docs/04 §3). */
  current?: unknown;
}

/** docs/04 §3 CommandResult. editId is null for commands that do not edit a scene (run.*, fork). */
export interface CommandResult {
  editId: string | null;
  variantId: string | null;
  rev: number | null;
  seq: number | null;
  effects: Effect[];
}

/** One entry of scene.patch ops[]: the committed command (SPEC-GAP (e) proposal, devlog 11-26). */
export const PatchOpSchema = z.object({
  editId: z.string(),
  actor: z.string(),
  cmd: CommandSchema,
});
export type PatchOp = z.infer<typeof PatchOpSchema>;

/** A whole variant scene: what get_scene returns and what snapshots store. */
export const SceneStateSchema = z.object({
  variantId: z.string(),
  rev: z.number().int().nonnegative(),
  nodes: z.array(SceneNodeSchema),
  params: z.array(SceneParamSchema),
  pins: z.array(ScenePinSchema),
});
export type SceneState = z.infer<typeof SceneStateSchema>;
