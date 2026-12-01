// server/scene/reduce.ts — apply one scene command to an in-memory scene (docs/04 §3, docs/08)
// Pure: no DB, no clock, no ids. The bus fills every id into the command before it gets here, so
// replaying the edit log rebuilds exactly the same scene (DATA-SNAP-01, DATA-UNDO-01).

import { z } from "zod";
import {
  type CommandError,
  IDENTITY_TRS,
  type SceneCommand,
  type SceneNode,
  type SceneParam,
  type ScenePin,
  type SceneState,
} from "../domain/commands.ts";
import { evaluateParams, isReservedName } from "../domain/expr.ts";
import { err, ok, type Result } from "../domain/result.ts";

/** Commands the reducer applies directly (undo/redo rows are expanded by the bus first). */
export type ReducibleCommand = Exclude<SceneCommand, { t: "edit.undo" | "edit.redo" }>;

export interface Applied {
  state: SceneState;
  /** The command that exactly reverses this one against the new state. */
  inverse: ReducibleCommand;
  /** Nodes whose geometry must be rebuilt (docs/04 §3 step 5). */
  rebuild: string[];
}

const fail = (code: CommandError["code"], message: string, current?: unknown) =>
  err<CommandError>({ code, message, current });

/** "node:<id>" / "param:<id>" keys this command changes, for STALE_REV checks (docs/04 §3). */
export function touchedKeys(cmd: ReducibleCommand): string[] {
  switch (cmd.t) {
    case "part.transform":
    case "node.delete":
    case "node.hide":
    case "node.show":
    case "nurbs.edit":
    case "node.data":
      return [`node:${cmd.nodeId}`];
    case "param.set":
    case "param.remove":
      return [`param:${cmd.paramId}`];
    case "node.restore":
      return cmd.nodes.map((n) => `node:${n.id}`);
    case "op.add":
    case "node.add":
    case "param.define":
    case "pin.add":
    case "pin.remove":
      return [];
  }
}

/** Re-evaluate every parameter value; any error rejects the whole command. */
function withValues(params: SceneParam[]): Result<SceneParam[], CommandError> {
  const r = evaluateParams(
    params.map((p) => ({ name: p.name, expr: p.expr, min: p.min, max: p.max })),
  );
  if (!r.ok) return fail(r.error.code, r.error.message);
  return ok(params.map((p) => ({ ...p, value: r.value.get(p.name) ?? null })));
}

/** The node and every descendant, parents first. */
function subtree(nodes: SceneNode[], rootId: string): SceneNode[] {
  const out: SceneNode[] = [];
  const queue = [rootId];
  while (queue.length > 0) {
    const id = queue.shift();
    const n = nodes.find((x) => x.id === id);
    if (!n) continue;
    out.push(n);
    for (const c of nodes) if (c.parentId === n.id) queue.push(c.id);
  }
  return out;
}

/**
 * Parts that read any of `names` (ctx.Part records its reads in data.reads), plus the ops built
 * from them. A part without recorded reads rebuilds on every change.
 */
function partsReading(nodes: SceneNode[], names: Set<string>): string[] {
  const hit = new Set<string>();
  for (const n of nodes) {
    if (n.kind !== "part") continue;
    const reads = z.array(z.string()).safeParse(n.data.reads);
    if (!reads.success || reads.data.some((r) => names.has(r))) {
      hit.add(n.id);
      for (const d of dependents(nodes, n.id)) hit.add(d);
    }
  }
  return [...hit];
}

/** Op nodes downstream of `id` (they combine it, directly or through other ops). */
function dependents(nodes: SceneNode[], id: string): string[] {
  const out = new Set<string>();
  const queue = [id];
  while (queue.length > 0) {
    const cur = queue.shift();
    for (const n of nodes) {
      if (n.kind === "op" && cur !== undefined && n.inputs.includes(cur) && !out.has(n.id)) {
        out.add(n.id);
        queue.push(n.id);
      }
    }
  }
  return [...out];
}

const NurbsDataSchema = z.object({
  cp: z.array(z.array(z.tuple([z.number(), z.number(), z.number()]))),
  w: z.array(z.array(z.number())).optional(),
}).passthrough();

function nodeById(s: SceneState, id: string): SceneNode | undefined {
  return s.nodes.find((n) => n.id === id);
}

export function applyCommand(
  s: SceneState,
  cmd: ReducibleCommand,
  actorLabel: string,
): Result<Applied, CommandError> {
  switch (cmd.t) {
    case "part.transform": {
      const n = nodeById(s, cmd.nodeId);
      if (!n) return fail("NOT_FOUND", `no node ${cmd.nodeId}`);
      if (n.kind === "op") return fail("WRONG_KIND", `"${n.name}" is an operation, not a part`);
      const nodes = s.nodes.map((x) => (x.id === n.id ? { ...x, trs: cmd.trs } : x));
      return ok({
        state: { ...s, nodes },
        inverse: { t: "part.transform", nodeId: n.id, trs: n.trs },
        rebuild: dependents(s.nodes, n.id),
      });
    }

    case "node.hide":
    case "node.show": {
      const n = nodeById(s, cmd.nodeId);
      if (!n) return fail("NOT_FOUND", `no node ${cmd.nodeId}`);
      const visible = cmd.t === "node.show";
      const nodes = s.nodes.map((x) => (x.id === n.id ? { ...x, visible } : x));
      return ok({
        state: { ...s, nodes },
        inverse: { t: n.visible ? "node.show" : "node.hide", nodeId: n.id },
        rebuild: [],
      });
    }

    case "op.add": {
      if (!cmd.nodeId) {
        return fail("INVALID_COMMAND", "op.add reached the reducer without a node id");
      }
      if (nodeById(s, cmd.nodeId)) return fail("NAME_TAKEN", `node ${cmd.nodeId} exists`);
      for (const id of cmd.inputs) {
        if (!nodeById(s, id)) return fail("NOT_FOUND", `op input ${id} is not in this variant`);
      }
      const taken = new Set(s.nodes.map((n) => n.name));
      let name = cmd.name;
      if (name && taken.has(name)) return fail("NAME_TAKEN", `a node named "${name}" exists`);
      if (!name) {
        let i = 1;
        while (taken.has(`${cmd.op}_${i}`)) i++;
        name = `${cmd.op}_${i}`;
      }
      const node: SceneNode = {
        id: cmd.nodeId,
        parentId: null,
        kind: "op",
        name,
        generator: null,
        op: cmd.op,
        inputs: cmd.inputs,
        trs: IDENTITY_TRS,
        data: {},
        visible: true,
        locked: false,
        sort: Math.max(0, ...s.nodes.map((n) => n.sort)) + 1,
      };
      return ok({
        state: { ...s, nodes: [...s.nodes, node] },
        inverse: { t: "node.delete", nodeId: node.id },
        rebuild: [node.id],
      });
    }

    case "node.add": {
      const n = cmd.node;
      if (nodeById(s, n.id)) return fail("NAME_TAKEN", `node ${n.id} exists`);
      if (s.nodes.some((x) => x.name === n.name)) {
        return fail("NAME_TAKEN", `a node named "${n.name}" exists`);
      }
      if (n.parentId && !nodeById(s, n.parentId)) {
        return fail("NOT_FOUND", `no parent ${n.parentId}`);
      }
      for (const id of n.inputs) {
        if (!nodeById(s, id)) return fail("NOT_FOUND", `input ${id} is not in this variant`);
      }
      return ok({
        state: { ...s, nodes: [...s.nodes, n] },
        inverse: { t: "node.delete", nodeId: n.id },
        rebuild: n.kind === "part" || n.kind === "op" ? [n.id] : [],
      });
    }

    case "node.data": {
      const n = nodeById(s, cmd.nodeId);
      if (!n) return fail("NOT_FOUND", `no node ${cmd.nodeId}`);
      const nodes = s.nodes.map((x) => (x.id === n.id ? { ...x, data: cmd.data } : x));
      return ok({
        state: { ...s, nodes },
        inverse: { t: "node.data", nodeId: n.id, data: n.data },
        rebuild: [],
      });
    }

    case "node.delete": {
      const root = nodeById(s, cmd.nodeId);
      if (!root) return fail("NOT_FOUND", `no node ${cmd.nodeId}`);
      const gone = subtree(s.nodes, root.id);
      const goneIds = new Set(gone.map((n) => n.id));
      const users = s.nodes.filter((n) =>
        !goneIds.has(n.id) && n.inputs.some((i) => goneIds.has(i))
      );
      if (users.length > 0) {
        return fail(
          "DANGLING_REF",
          `"${root.name}" is used by ${
            users.map((u) => `"${u.name}"`).join(", ")
          }; remap or delete those first`,
          users.map((u) => ({ id: u.id, name: u.name, inputs: u.inputs })),
        );
      }
      const goneParams = s.params.filter((p) => p.nodeId !== null && goneIds.has(p.nodeId));
      const gonePins = s.pins.filter((p) => goneIds.has(p.target.nodeId));
      const params = withValues(s.params.filter((p) => !goneParams.includes(p)));
      if (!params.ok) return params;
      return ok({
        state: {
          ...s,
          nodes: s.nodes.filter((n) => !goneIds.has(n.id)),
          params: params.value,
          pins: s.pins.filter((p) => !gonePins.includes(p)),
        },
        inverse: { t: "node.restore", nodes: gone, params: goneParams, pins: gonePins },
        rebuild: [],
      });
    }

    case "node.restore": {
      for (const n of cmd.nodes) {
        if (nodeById(s, n.id)) return fail("NAME_TAKEN", `node ${n.id} exists`);
        if (s.nodes.some((x) => x.name === n.name)) {
          return fail("NAME_TAKEN", `a node named "${n.name}" exists`);
        }
      }
      const params = withValues([...s.params, ...cmd.params]);
      if (!params.ok) return params;
      return ok({
        state: {
          ...s,
          nodes: [...s.nodes, ...cmd.nodes],
          params: params.value,
          pins: [...s.pins, ...cmd.pins],
        },
        inverse: { t: "node.delete", nodeId: cmd.nodes[0].id },
        rebuild: cmd.nodes.filter((n) => n.kind === "part" || n.kind === "op").map((n) => n.id),
      });
    }

    case "param.set": {
      const p = s.params.find((x) => x.id === cmd.paramId);
      if (!p) return fail("NOT_FOUND", `no parameter ${cmd.paramId}`);
      const source = cmd.source ?? p.source;
      const params = withValues(
        s.params.map((x) => (x.id === p.id ? { ...x, expr: cmd.expr, source } : x)),
      );
      if (!params.ok) return params;
      // Changed values: this parameter and every one whose expression depends on it.
      const changed = new Set(
        params.value.filter((x) => x.value !== s.params.find((o) => o.id === x.id)?.value)
          .map((x) => x.name),
      );
      changed.add(p.name);
      return ok({
        state: { ...s, params: params.value },
        inverse: { t: "param.set", paramId: p.id, expr: p.expr, source: p.source },
        rebuild: partsReading(s.nodes, changed),
      });
    }

    case "param.define": {
      const p = cmd.param;
      if (isReservedName(p.name)) return fail("NAME_TAKEN", `"${p.name}" is a reserved name`);
      if (s.params.some((x) => x.id === p.id || x.name === p.name)) {
        return fail("NAME_TAKEN", `a parameter named "${p.name}" exists`);
      }
      if (p.nodeId && !nodeById(s, p.nodeId)) return fail("NOT_FOUND", `no node ${p.nodeId}`);
      const params = withValues([...s.params, p]);
      if (!params.ok) return params;
      return ok({
        state: { ...s, params: params.value },
        inverse: { t: "param.remove", paramId: p.id },
        rebuild: [],
      });
    }

    case "param.remove": {
      const p = s.params.find((x) => x.id === cmd.paramId);
      if (!p) return fail("NOT_FOUND", `no parameter ${cmd.paramId}`);
      const params = withValues(s.params.filter((x) => x.id !== p.id));
      if (!params.ok) return params;
      return ok({
        state: { ...s, params: params.value },
        inverse: { t: "param.define", param: p },
        rebuild: [],
      });
    }

    case "nurbs.edit": {
      const n = nodeById(s, cmd.nodeId);
      if (!n) return fail("NOT_FOUND", `no node ${cmd.nodeId}`);
      if (n.kind !== "nurbs_surface" && n.kind !== "nurbs_curve") {
        return fail("WRONG_KIND", `"${n.name}" is not a NURBS node`);
      }
      const data = NurbsDataSchema.safeParse(n.data);
      if (!data.success) return fail("INVALID_COMMAND", `"${n.name}" has no control net`);
      const cp = data.data.cp.map((row) => row.map((p): [number, number, number] => [...p]));
      const w = data.data.w?.map((row) => [...row]);
      const undo: typeof cmd.cp = [];
      for (const e of cmd.cp) {
        const old = cp[e.u]?.[e.v];
        if (!old) return fail("NOT_FOUND", `control point (${e.u}, ${e.v}) is outside the net`);
        undo.push({ u: e.u, v: e.v, p: old, ...(w ? { w: w[e.u]?.[e.v] ?? 1 } : {}) });
        cp[e.u][e.v] = e.p;
        if (e.w !== undefined && w?.[e.u]) w[e.u][e.v] = e.w;
      }
      const nodes = s.nodes.map((x) =>
        x.id === n.id ? { ...x, data: { ...x.data, cp, ...(w ? { w } : {}) } } : x
      );
      return ok({
        state: { ...s, nodes },
        inverse: { t: "nurbs.edit", nodeId: n.id, cp: undo.reverse() },
        rebuild: [n.id, ...dependents(s.nodes, n.id)],
      });
    }

    case "pin.add": {
      if (!cmd.pinId) {
        return fail("INVALID_COMMAND", "pin.add reached the reducer without a pin id");
      }
      if (!nodeById(s, cmd.target.nodeId)) return fail("NOT_FOUND", `no node ${cmd.target.nodeId}`);
      const pin: ScenePin = {
        id: cmd.pinId,
        actor: cmd.owner ?? actorLabel,
        target: cmd.target,
        rule: cmd.rule,
      };
      return ok({
        state: { ...s, pins: [...s.pins, pin] },
        inverse: { t: "pin.remove", pinId: pin.id },
        rebuild: [],
      });
    }

    case "pin.remove": {
      const pin = s.pins.find((p) => p.id === cmd.pinId);
      if (!pin) return fail("NOT_FOUND", `no pin ${cmd.pinId}`);
      return ok({
        state: { ...s, pins: s.pins.filter((p) => p.id !== pin.id) },
        inverse: {
          t: "pin.add",
          target: pin.target,
          rule: pin.rule,
          pinId: pin.id,
          owner: pin.actor,
        },
        rebuild: [],
      });
    }
  }
}

/** Canonical form for hashing and comparing scenes: everything sorted by id. */
export function canonicalScene(s: SceneState): SceneState {
  const byId = <T extends { id: string }>(xs: T[]) => [...xs].sort((a, b) => a.id < b.id ? -1 : 1);
  return {
    variantId: s.variantId,
    rev: s.rev,
    nodes: byId(s.nodes),
    params: byId(s.params),
    pins: byId(s.pins),
  };
}

/** JSON with object keys sorted at every level, so key order never changes a hash. */
export function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const entries = Object.entries(v).filter(([, x]) => x !== undefined).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0
    );
    return `{${entries.map(([k, x]) => `${JSON.stringify(k)}:${stableStringify(x)}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

/** sha256 of the canonical scene without its rev: equal content gives an equal hash. */
export async function sceneHash(s: SceneState): Promise<string> {
  const c = canonicalScene(s);
  const json = stableStringify({ nodes: c.nodes, params: c.params, pins: c.pins });
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(json));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
