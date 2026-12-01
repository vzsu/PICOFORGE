// server/mcp/sceneTools.ts — docs/14 §3 Project/Edit tools over the command bus
// get_scene, set_param, transform_part, add_op, fork_variant. Every edit is a bus command with the
// agent as actor (`mcp:<client>`), so it is permission-checked, logged with its inverse, undoable
// by the user, conflict-checked against `baseRev`, and visible live in every window.

import { z } from "zod";
import type { Actor, Command, CommandError } from "../domain/commands.ts";
import { TrsSchema } from "../domain/commands.ts";
import type { Result } from "../domain/result.ts";
import { type BusDeps, defaultVariant, dispatch } from "../scene/bus.ts";
import { sceneLoad, variantGet, variantsForProject } from "../scene/store.ts";
import type { AgentTool, McpDeps, McpToolResult } from "./agentTools.ts";
import { rebuildLatest } from "./agentTools.ts";

function out(v: unknown, isError = false): McpToolResult {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: "text", text: JSON.stringify(v, null, 1) }],
  };
}
const bad = (code: string, message: string, extra: Record<string, unknown> = {}) =>
  out({ ok: false, code, message, ...extra }, true);

const agent = (origin: string): Actor => ({
  kind: "agent",
  origin: `mcp:${origin.replace(/[^\w.-]/g, "-").slice(0, 64)}`,
});
const busDeps = (deps: McpDeps): BusDeps => ({
  emit: (f) => {
    deps.emitAll(f);
    return null;
  },
});

/** docs/14 §3 takes variantId; projectId still works (its default variant, SPEC-GAP (g)). */
const Target = z.object({ variantId: z.string().optional(), projectId: z.string().optional() });
function resolveVariant(
  args: Record<string, unknown>,
): { variantId: string; projectId: string } | McpToolResult {
  const t = Target.safeParse(args);
  if (!t.success) return bad("INVALID_INPUT", t.error.message);
  if (t.data.variantId) {
    const v = variantGet(t.data.variantId);
    return v ? { variantId: v.id, projectId: v.projectId } : bad("NOT_FOUND", "No such variant.");
  }
  if (t.data.projectId) {
    try {
      const v = defaultVariant(t.data.projectId);
      return { variantId: v.id, projectId: v.projectId };
    } catch {
      return bad("NOT_FOUND", "No such project. Call open_project first.");
    }
  }
  return bad("INVALID_INPUT", "Pass variantId (or projectId) from open_project.");
}
const isResult = (v: unknown): v is McpToolResult =>
  typeof v === "object" && v !== null && "content" in v;

function commandOutcome(
  r: Result<{ rev: number | null; effects: unknown[] }, CommandError>,
): McpToolResult | null {
  if (r.ok) return null;
  const next = r.error.code === "STALE_REV"
    ? "Someone edited this since your baseRev: read `current`, then retry with the new rev (get_scene)."
    : r.error.code === "DANGLING_REF"
    ? "Remap or remove the ops that use it first."
    : "Fix the input and retry.";
  return bad(r.error.code, r.error.message, { current: r.error.current, next });
}

const targetProps = {
  variantId: { type: "string", description: "Variant to edit (from get_scene)." },
  projectId: { type: "string", description: "Or the project: its default variant." },
};

const getScene: AgentTool = {
  name: "get_scene",
  description:
    "The design's scene: parts (name, kind, material, transform, visible), parameters (expr, value, unit, source) and rev. Read it before editing; pass rev as baseRev.",
  inputSchema: { type: "object", properties: targetProps },
  run(args) {
    const t = resolveVariant(args);
    if (isResult(t)) return Promise.resolve(t);
    const s = sceneLoad(t.variantId);
    if (!s) return Promise.resolve(bad("NOT_FOUND", "No such variant."));
    return Promise.resolve(out({
      ok: true,
      variantId: t.variantId,
      variants: variantsForProject(t.projectId).map((v) => ({
        id: v.id,
        name: v.name,
        rev: v.rev,
      })),
      rev: s.rev,
      parts: s.nodes.map((n) => ({
        id: n.id,
        name: n.name,
        kind: n.kind,
        op: n.op,
        inputs: n.inputs.map((i) => s.nodes.find((x) => x.id === i)?.name ?? i),
        material: n.data.material ?? null,
        reads: n.data.reads ?? null,
        trs: n.trs,
        visible: n.visible,
      })),
      params: s.params.map((p) => ({
        id: p.id,
        name: p.name,
        expr: p.expr,
        value: p.value,
        unit: p.unit,
        source: p.source,
      })),
      pins: s.pins,
    }));
  },
};

const setParam: AgentTool = {
  name: "set_param",
  description:
    'Set a parameter to a number or an expression over other parameters (e.g. "(prop_d*25.4/2)/sin(pi/n_arms)+6"). Your value then beats the brief\'s. By default the last design rebuilds and the result is returned.',
  inputSchema: {
    type: "object",
    properties: {
      ...targetProps,
      name: { type: "string" },
      expr: { type: "string" },
      baseRev: {
        type: "number",
        description: "rev from get_scene; an older rev touching the same parameter gets STALE_REV.",
      },
      rebuild: { type: "boolean", description: "Rebuild now (default true)." },
    },
    required: ["name", "expr"],
  },
  async run(args, deps, origin) {
    const t = resolveVariant(args);
    if (isResult(t)) return t;
    const a = z.object({
      name: z.string().min(1),
      expr: z.string().min(1).max(1000),
      baseRev: z.number().int().nonnegative().optional(),
      rebuild: z.boolean().default(true),
    }).safeParse(args);
    if (!a.success) return bad("INVALID_INPUT", a.error.message);
    const p = sceneLoad(t.variantId)?.params.find((x) => x.name === a.data.name);
    if (!p) return bad("NOT_FOUND", `No parameter "${a.data.name}". get_scene lists them.`);
    const cmd: Command = { t: "param.set", paramId: p.id, expr: a.data.expr };
    const r = dispatch(
      agent(origin),
      { variantId: t.variantId, baseRev: a.data.baseRev, cmd },
      busDeps(deps),
    );
    const refused = commandOutcome(r);
    if (refused || !r.ok) return refused ?? bad("INTERNAL", "unreachable");
    const value = sceneLoad(t.variantId)?.params.find((x) => x.id === p.id)?.value;
    const affected = r.value.effects.flatMap((e) => (e.t === "rebuild" ? e.nodeIds : []));
    const s = sceneLoad(t.variantId);
    const names = affected.map((id) => s?.nodes.find((n) => n.id === id)?.name ?? id);
    if (!a.data.rebuild || affected.length === 0) {
      return out({ ok: true, rev: r.value.rev, value, affectedParts: names, rebuilt: false });
    }
    const built = await rebuildLatest(t.projectId, deps, origin);
    const b = built.content[0]?.type === "text" ? JSON.parse(built.content[0].text) : null;
    return out({
      ok: !built.isError,
      rev: r.value.rev,
      value,
      affectedParts: names,
      rebuilt: !built.isError,
      build: b,
    }, !!built.isError);
  },
};

const transformPart: AgentTool = {
  name: "transform_part",
  description:
    "Move/rotate/scale a part in the assembly: trs = {t:[x,y,z] mm, r:[qx,qy,qz,qw] unit quaternion, s:[sx,sy,sz]}. Ops built from it rebuild.",
  inputSchema: {
    type: "object",
    properties: {
      ...targetProps,
      node: { type: "string", description: "Part name or id." },
      trs: { type: "object" },
      baseRev: { type: "number" },
    },
    required: ["node", "trs"],
  },
  run(args, deps, origin) {
    const t = resolveVariant(args);
    if (isResult(t)) return Promise.resolve(t);
    const a = z.object({ node: z.string(), trs: TrsSchema, baseRev: z.number().int().optional() })
      .safeParse(args);
    if (!a.success) return Promise.resolve(bad("INVALID_INPUT", a.error.message));
    const n = sceneLoad(t.variantId)?.nodes.find((x) =>
      x.id === a.data.node || x.name === a.data.node
    );
    if (!n) return Promise.resolve(bad("NOT_FOUND", `No part "${a.data.node}".`));
    const r = dispatch(agent(origin), {
      variantId: t.variantId,
      baseRev: a.data.baseRev,
      cmd: { t: "part.transform", nodeId: n.id, trs: a.data.trs },
    }, busDeps(deps));
    return Promise.resolve(commandOutcome(r) ?? out({ ok: true, rev: r.ok ? r.value.rev : null }));
  },
};

const addOp: AgentTool = {
  name: "add_op",
  description:
    "Combine parts with a boolean: union, subtract (first minus the rest) or intersect. Inputs are part names or ids. Returns the new node and rev.",
  inputSchema: {
    type: "object",
    properties: {
      ...targetProps,
      op: { type: "string", enum: ["union", "subtract", "intersect"] },
      inputs: { type: "array", items: { type: "string" } },
      name: { type: "string" },
      baseRev: { type: "number" },
    },
    required: ["op", "inputs"],
  },
  run(args, deps, origin) {
    const t = resolveVariant(args);
    if (isResult(t)) return Promise.resolve(t);
    const a = z.object({
      op: z.enum(["union", "subtract", "intersect"]),
      inputs: z.array(z.string()).min(2),
      name: z.string().optional(),
      baseRev: z.number().int().optional(),
    }).safeParse(args);
    if (!a.success) return Promise.resolve(bad("INVALID_INPUT", a.error.message));
    const nodes = sceneLoad(t.variantId)?.nodes ?? [];
    const ids = a.data.inputs.map((i) => nodes.find((n) => n.id === i || n.name === i)?.id ?? i);
    const r = dispatch(agent(origin), {
      variantId: t.variantId,
      baseRev: a.data.baseRev,
      cmd: {
        t: "op.add",
        op: a.data.op,
        inputs: ids,
        ...(a.data.name ? { name: a.data.name } : {}),
      },
    }, busDeps(deps));
    const refused = commandOutcome(r);
    if (refused || !r.ok) return Promise.resolve(refused ?? bad("INTERNAL", "unreachable"));
    const created = sceneLoad(t.variantId)?.nodes.at(-1);
    return Promise.resolve(
      out({
        ok: true,
        rev: r.value.rev,
        node: created ? { id: created.id, name: created.name } : null,
      }),
    );
  },
};

const forkVariant: AgentTool = {
  name: "fork_variant",
  description:
    "Copy the variant's scene into a new variant to try an alternative without touching the original. Returns the new variantId.",
  inputSchema: {
    type: "object",
    properties: { ...targetProps, name: { type: "string" } },
    required: ["name"],
  },
  run(args, deps, origin) {
    const t = resolveVariant(args);
    if (isResult(t)) return Promise.resolve(t);
    const a = z.object({ name: z.string().min(1).max(120) }).safeParse(args);
    if (!a.success) return Promise.resolve(bad("INVALID_INPUT", a.error.message));
    const r = dispatch(agent(origin), {
      cmd: { t: "variant.fork", fromVariantId: t.variantId, name: a.data.name },
    }, busDeps(deps));
    return Promise.resolve(
      commandOutcome(r) ?? out({ ok: true, variantId: r.ok ? r.value.variantId : null }),
    );
  },
};

export const SCENE_TOOLS: readonly AgentTool[] = [
  getScene,
  setParam,
  transformPart,
  addOp,
  forkVariant,
];
