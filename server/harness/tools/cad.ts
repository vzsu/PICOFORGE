// server/harness/tools/cad.ts — the in-app agent's B-rep CAD tools (docs/16 R2: same tools for
// everyone). Each wraps the MCP door's handler with this run's project and the actor "agent", so
// the policy, queue, conflict check, audit and live patch are exactly what external agents get.

import { err, makeDef, ok, type RunCtx, type ToolModule, z } from "./_base.ts";
import { CAD_TOOL_SPECS, type CadToolSpec } from "../../mcp/cadTools.ts";

const IN_APP = { kind: "agent" as const, label: "agent" };

const zodInput = z.record(z.unknown());
type Input = z.infer<typeof zodInput>;

/** The MCP schema without projectId: the run's project is implied. */
function withoutProject(schema: CadToolSpec["inputSchema"]): Record<string, unknown> {
  const { projectId: _drop, ...properties } = schema.properties;
  return { type: "object", properties, required: schema.required.filter((r) => r !== "projectId") };
}

function cadTool(spec: CadToolSpec): ToolModule<Input> {
  const jsonSchema = withoutProject(spec.inputSchema);
  return {
    name: spec.name,
    description: spec.description,
    zodInput,
    jsonSchema,
    def: makeDef(spec.name, spec.description, jsonSchema),
    async execute(input, ctx: RunCtx) {
      const parsed = zodInput.safeParse(input);
      if (!parsed.success) {
        return err(new Error(`${spec.name} validation: ${parsed.error.message}`));
      }
      const r = await spec.exec({ ...parsed.data, projectId: ctx.projectId }, IN_APP);
      const text = r.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
      try {
        return ok(JSON.parse(text));
      } catch {
        return ok({ text: text.slice(0, 20_000) });
      }
    },
  };
}

export const CAD_HARNESS_TOOLS: readonly ToolModule<Input>[] = CAD_TOOL_SPECS.map(cadTool);
