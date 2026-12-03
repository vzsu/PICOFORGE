// server/mcp/cadTools.ts — the B-rep CAD tools agents see on PicoForge's one MCP (docs/16 R1–R3)
// Each forwards to the CAD gateway with the agent as actor; the gateway applies the rules.
// The in-app agent gets the very same tools (server/harness/tools/cad.ts): one handler, two doors.

import { z } from "zod";
import type { AgentTool, McpToolResult } from "./agentTools.ts";
import { CadError, type CadGateway } from "../cad/gateway.ts";
import type { CadRegistry } from "../cad/registry.ts";
import { refusedReason } from "../cad/policy.ts";
import { projectGet } from "../db/repo/projects.ts";

/** Set by the server at boot (null: CAD engine not installed; the tools then say so). */
let gateway: CadGateway | null = null;
let registry: CadRegistry | null = null;
export function setCad(g: CadGateway | null, r: CadRegistry | null): void {
  gateway = g;
  registry = r;
}

function out(v: unknown, isError = false): McpToolResult {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: "text", text: typeof v === "string" ? v : JSON.stringify(v, null, 1) }],
  };
}
const bad = (code: string, message: string, extra: Record<string, unknown> = {}) =>
  out({ ok: false, code, message, ...extra }, true);

type Actor = { kind: "agent"; label: string };
/** An MCP client's actor label: "mcp:<client>" (what the panel shows as "Changed by <client>"). */
export const mcpActor = (origin: string): Actor => ({
  kind: "agent",
  label: `mcp:${origin.replace(/[^\w.-]/g, "-").slice(0, 64)}`,
});

/** Run a gateway call for a known project; typed errors, never a throw. */
async function withProject(
  args: Record<string, unknown>,
  fn: (g: CadGateway, projectId: string) => Promise<unknown>,
): Promise<McpToolResult> {
  if (!gateway) {
    return bad("CAD_OFF", "The B-rep CAD engine is not installed on this machine (docs/16 §2).");
  }
  const p = z.object({ projectId: z.string().min(1) }).safeParse(args);
  if (!p.success) return bad("INVALID_INPUT", "projectId is required; call open_project first.");
  if (!projectGet(p.data.projectId)) {
    return bad("NOT_FOUND", "No such project. Call open_project first.");
  }
  try {
    return out(await fn(gateway, p.data.projectId));
  } catch (e) {
    if (e instanceof z.ZodError) {
      const i = e.issues[0];
      return bad("INVALID_INPUT", `${i?.path.join(".") || "input"}: ${i?.message ?? "invalid"}`);
    }
    if (e instanceof CadError) {
      const next = e.code === "STALE_REV"
        ? "Re-read with cad_inspect and retry with the new revision."
        : e.code === "FORBIDDEN"
        ? "Model with sketch.*, solid.*, surface.*, sheet.*, parameters.*, timeline.* and similar commands."
        : e.code === "CAD_ERROR"
        ? "Read the error, fix the parameters (cad_describe gives the schema) and retry."
        : "Retry later.";
      return bad(e.code, e.message, { detail: e.detail ?? null, next });
    }
    return bad("INTERNAL", "The CAD tool failed unexpectedly.");
  }
}

const P = { projectId: { type: "string", description: "From open_project." } };

/** A CAD tool as both doors use it: `exec` runs it for an actor. */
export interface CadToolSpec {
  name: string;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, unknown>; required: string[] };
  exec(args: Record<string, unknown>, actor: Actor): Promise<McpToolResult>;
}

export const CAD_TOOL_SPECS: readonly CadToolSpec[] = [
  {
    name: "cad_skill",
    description:
      "B-rep CAD (exact solids) how-to: the engine's own modelling guide. Read skill solidcraft-modeling (file SKILL.md) before modelling anything beyond one primitive.",
    inputSchema: {
      type: "object",
      properties: { ...P, skill: { type: "string" }, file: { type: "string" } },
      required: ["projectId", "skill"],
    },
    exec: (args) =>
      withProject(args, (g, id) => {
        const a = z.object({
          skill: z.string().min(1).max(80),
          file: z.string().max(120).optional(),
        }).parse(args);
        return g.skill(id, a.skill, a.file);
      }),
  },
  {
    name: "cad_find_commands",
    description:
      "Search the B-rep CAD commands (sketch, solid, surface, sheet metal, assembly, parameters, timeline …) by words; returns ids with their parameters.",
    inputSchema: {
      type: "object",
      properties: { ...P, query: { type: "string" } },
      required: ["projectId", "query"],
    },
    exec: (args) =>
      withProject(
        args,
        (g, id) =>
          g.find(id, z.object({ query: z.string().min(1).max(200) }).parse(args).query, "agent"),
      ),
  },
  {
    name: "cad_describe",
    description:
      "One CAD command's documentation and JSON input schema (use before cad_call when unsure).",
    inputSchema: {
      type: "object",
      properties: { ...P, id: { type: "string" } },
      required: ["projectId", "id"],
    },
    exec: (args) =>
      withProject(args, () => {
        const id = z.object({ id: z.string().min(1).max(120) }).parse(args).id;
        const refused = refusedReason(id, "agent");
        if (refused) throw new CadError("FORBIDDEN", refused);
        const c = registry?.get(id);
        if (!c) throw new CadError("INVALID_INPUT", `No command "${id}". Use cad_find_commands.`);
        return Promise.resolve({
          id: c.id,
          label: c.label,
          panel: c.panel,
          params: c.params,
          input: c.input ?? null,
        });
      }),
  },
  {
    name: "cad_call",
    description:
      "Run one B-rep CAD command with JSON params (exactly as the toolbar does). Name every feature; put sizes that should follow a design value in parameter expressions. Optional baseRevision from cad_inspect guards against concurrent edits.",
    inputSchema: {
      type: "object",
      properties: {
        ...P,
        id: { type: "string" },
        params: { type: "object" },
        baseRevision: { type: "number" },
      },
      required: ["projectId", "id"],
    },
    exec: (args, actor) =>
      withProject(args, (g, id) => {
        const a = z.object({
          id: z.string().min(1).max(120),
          params: z.record(z.unknown()).default({}),
          baseRevision: z.number().int().optional(),
        }).parse(args);
        return g.call(id, actor, a.id, a.params, a.baseRevision);
      }),
  },
  {
    name: "cad_batch",
    description:
      "Run several CAD commands in order, all or nothing (stops at the first error and names it). Steps are {command, params}. Prefer this for a whole stage of a part.",
    inputSchema: {
      type: "object",
      properties: {
        ...P,
        steps: {
          type: "array",
          items: {
            type: "object",
            properties: { command: { type: "string" }, params: { type: "object" } },
            required: ["command"],
          },
        },
        baseRevision: { type: "number" },
      },
      required: ["projectId", "steps"],
    },
    exec: (args, actor) =>
      withProject(args, (g, id) => {
        const a = z.object({
          steps: z.array(
            z.object({
              command: z.string().min(1).max(120),
              params: z.record(z.unknown()).default({}),
            }),
          ).min(1).max(200),
          baseRevision: z.number().int().optional(),
        }).parse(args);
        return g.batch(id, actor, a.steps, a.baseRevision);
      }),
  },
  {
    name: "cad_inspect",
    description:
      "The B-rep design: revision, timeline (features), parameters, and visible bodies with volume and mass. Read it first; pass revision as baseRevision.",
    inputSchema: {
      type: "object",
      properties: { ...P, measure: { type: "boolean" } },
      required: ["projectId"],
    },
    exec: (args) =>
      withProject(
        args,
        (g, id) =>
          g.inspect(id, z.object({ measure: z.boolean().default(true) }).parse(args).measure),
      ),
  },
  {
    name: "cad_measure",
    description:
      "Volume, area, centre of mass and bounding box of one body (or all). Check after every stage.",
    inputSchema: {
      type: "object",
      properties: { ...P, body: { type: "string" } },
      required: ["projectId"],
    },
    exec: (args) =>
      withProject(
        args,
        (g, id) => g.measure(id, z.object({ body: z.string().optional() }).parse(args).body),
      ),
  },
  {
    name: "cad_topology",
    description:
      "A body's faces and edges (index, centroid, normal, length) for picking edges/faces by world point.",
    inputSchema: {
      type: "object",
      properties: { ...P, body: { type: "string" } },
      required: ["projectId", "body"],
    },
    exec: (args) =>
      withProject(
        args,
        (g, id) => g.topology(id, z.object({ body: z.string().min(1) }).parse(args).body),
      ),
  },
  {
    name: "cad_undo",
    description: "Undo the last B-rep CAD change in this project.",
    inputSchema: { type: "object", properties: P, required: ["projectId"] },
    exec: (args, actor) => withProject(args, (g, id) => g.undo(id, actor)),
  },
  {
    name: "cad_redo",
    description: "Redo the last undone B-rep CAD change in this project.",
    inputSchema: { type: "object", properties: P, required: ["projectId"] },
    exec: (args, actor) => withProject(args, (g, id) => g.redo(id, actor)),
  },
];

/** The MCP door: the same tools, the client as actor. */
export const CAD_TOOLS: readonly AgentTool[] = CAD_TOOL_SPECS.map((t) => ({
  name: t.name,
  description: t.description,
  inputSchema: t.inputSchema,
  run: (args, _deps, origin) => t.exec(args, mcpActor(origin)),
}));
