// HARNESS-CAD-01 (docs/16 R2): the in-app agent has the same cad_* tools as MCP agents, on its run's
// project (no projectId in its schemas), and without the engine they answer CAD_OFF, never throw.
import { assert, assertEquals } from "jsr:@std/assert@^1.0.0";
import { TOOL_MAP, TOOLS } from "../tools/index.ts";
import { CAD_TOOLS, setCad } from "../../mcp/cadTools.ts";
import { type RunCtx, z } from "../tools/_base.ts";

Deno.test("HARNESS-CAD-01 same cad_* tools as the MCP door, run on this run's project", async () => {
  const mcp = CAD_TOOLS.map((t) => t.name);
  const inApp = TOOLS.map((t) => t.name).filter((n) => n.startsWith("cad_"));
  assertEquals(inApp, mcp);
  for (const n of inApp) {
    const schema = z.object({ properties: z.record(z.unknown()), required: z.array(z.string()) })
      .parse(TOOL_MAP[n].def.input_schema);
    assert(!("projectId" in schema.properties), `${n}: the run's project is implied`);
    assert(!schema.required.includes("projectId"));
  }
  setCad(null, null);
  const ctx: RunCtx = {
    runId: "r",
    projectId: "p",
    conversationId: "c",
    signal: new AbortController().signal,
  };
  const r = await TOOL_MAP.cad_call.execute({
    id: "solid.box",
    params: { length: 1, width: 1, height: 1 },
  }, ctx);
  assert(r.ok);
  assertEquals(z.object({ code: z.string() }).passthrough().parse(r.value).code, "CAD_OFF");
});
