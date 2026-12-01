// server/scene/sync.ts — a validated build updates the variant's scene (docs/08 §1, §3)
// Parts the code registered (ctx.Part / ctx.Op) become scene nodes; brief parameters become scene
// params. Everything goes through the bus as the `system` actor, so it lands in the edit log, is
// replayable, and reaches every window as scene.patch. User-owned state is never overwritten: a
// node's transform and visibility, and a parameter the user or an agent edited (source ≠ brief).

import { z } from "zod";
import {
  type Actor,
  type Command,
  IDENTITY_TRS,
  type ParamUnitSchema,
  type SceneNode,
  type SceneParam,
} from "../domain/commands.ts";
import { ulid } from "../domain/ids.ts";
import type { GeometryPart } from "../domain/events.ts";
import { type BusDeps, defaultVariant, dispatch, snapshotNow } from "./bus.ts";
import { sceneLoad } from "./store.ts";
import { makeLogger } from "../log.ts";

const log = makeLogger("scene.sync");
const SYSTEM: Actor = { kind: "system" };

const UNITS = new Set<z.infer<typeof ParamUnitSchema>>([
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
function isUnit(u: string): u is z.infer<typeof ParamUnitSchema> {
  return (UNITS as Set<string>).has(u);
}

/** The brief fields sync needs (submit_design_brief's accepted input). */
const BriefParamsSchema = z.object({
  parameters: z.array(z.object({
    name: z.string(),
    value: z.number(),
    unit: z.string(),
    rationale: z.string().optional(),
  })),
}).passthrough();

export interface SyncSummary {
  variantId: string;
  added: string[];
  updated: string[];
  removed: string[];
  params: string[];
  /** Commands the bus refused (logged; a sync never fails a good build). */
  skipped: Array<{ what: string; code: string }>;
}

/**
 * Scene parameters that override the brief in ctx.P: those a user or an agent edited, and any the
 * brief does not define. Brief-sourced values defer to the current brief, so a new brief's numbers
 * are never shadowed by the previous brief's.
 */
export function sceneParamValues(projectId: string): Record<string, number> {
  const out: Record<string, number> = {};
  try {
    const v = defaultVariant(projectId);
    for (const p of sceneLoad(v.id)?.params ?? []) {
      if (p.value !== null && p.source !== "brief") out[p.name] = p.value;
    }
  } catch (e) {
    // No database or no such project (headless runs, tests): the brief's values stand alone.
    log.warn("scene parameters unavailable; using the brief's values", {
      projectId,
      error: String(e),
    });
  }
  return out;
}

/**
 * Bring the project's default variant in line with a finished build. `groupId` (the run id) makes
 * the whole sync one undo step.
 */
export function syncBuild(
  projectId: string,
  parts: GeometryPart[],
  brief: unknown,
  groupId: string,
  deps: BusDeps,
): SyncSummary {
  const variant = defaultVariant(projectId);
  const summary: SyncSummary = {
    variantId: variant.id,
    added: [],
    updated: [],
    removed: [],
    params: [],
    skipped: [],
  };
  const send = (what: string, cmd: Command) => {
    const r = dispatch(SYSTEM, { variantId: variant.id, groupId, cmd }, deps);
    if (!r.ok) {
      summary.skipped.push({ what, code: r.error.code });
      log.warn("scene sync step refused", { what, code: r.error.code, message: r.error.message });
    }
    return r.ok;
  };

  // 1. Brief parameters (docs/08 §3: source "brief"; user/agent edits win).
  const b = BriefParamsSchema.safeParse(brief);
  if (b.success) {
    for (const p of b.data.parameters) {
      const scene = sceneLoad(variant.id);
      const existing = scene?.params.find((x) => x.name === p.name);
      const expr = String(p.value);
      if (!existing) {
        const param: SceneParam = {
          id: ulid(),
          nodeId: null,
          name: p.name,
          expr,
          value: p.value,
          unit: isUnit(p.unit) ? p.unit : "ratio",
          min: null,
          max: null,
          governing: false,
          source: "brief",
          rationale: p.rationale ?? null,
        };
        if (send(`param ${p.name}`, { t: "param.define", param })) summary.params.push(p.name);
      } else if (existing.source === "brief" && existing.expr !== expr) {
        if (send(`param ${p.name}`, { t: "param.set", paramId: existing.id, expr })) {
          summary.params.push(p.name);
        }
      }
    }
  }

  // 2. Parts, in registration order (op inputs always come first).
  const built = new Set(parts.map((p) => p.name));
  for (const p of parts) {
    const scene = sceneLoad(variant.id);
    if (!scene) break;
    const byName = new Map(scene.nodes.map((n) => [n.name, n]));
    const existing = byName.get(p.name);
    const data = { material: p.material, reads: p.reads, display: p.display };
    if (!existing) {
      const inputs = p.inputs.map((i) => byName.get(i)?.id).filter((x): x is string => !!x);
      const node: SceneNode = {
        id: ulid(),
        parentId: null,
        kind: p.kind,
        name: p.name,
        generator: p.kind === "part" ? "ctx.Part" : null,
        op: p.op,
        inputs,
        trs: IDENTITY_TRS,
        data,
        visible: true,
        locked: false,
        sort: Math.max(0, ...scene.nodes.map((n) => n.sort)) + 1,
      };
      if (send(`part ${p.name}`, { t: "node.add", node })) summary.added.push(p.name);
    } else if (JSON.stringify(existing.data) !== JSON.stringify(data)) {
      if (send(`part ${p.name}`, { t: "node.data", nodeId: existing.id, data })) {
        summary.updated.push(p.name);
      }
    }
  }

  // 3. Parts the code no longer registers (only nodes a build created; user ops stay).
  if (parts.length > 0) {
    const scene = sceneLoad(variant.id);
    const stale = (scene?.nodes ?? []).filter((n) =>
      !built.has(n.name) &&
      (n.generator === "ctx.Part" || (n.kind === "op" && n.data.display !== undefined))
    );
    // children of ops first, so DANGLING_REF only stops parts a user op still uses
    for (const n of stale.reverse()) {
      if (send(`remove ${n.name}`, { t: "node.delete", nodeId: n.id })) {
        summary.removed.push(n.name);
      }
    }
  }

  snapshotNow(variant.id); // docs/06 §4 rule 4: a snapshot on every validated build
  return summary;
}
