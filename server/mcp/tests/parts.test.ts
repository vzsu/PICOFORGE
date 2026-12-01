// SCENE-SYNC-01/02 (docs/08 §1, §3): a build's ctx.Part rows reach the window as separate meshes
// and the scene as nodes; brief parameters become scene params; a user's edit beats the brief in
// the next build's ctx.P. Fake engine, real DB, real bus.
import { assert, assertEquals } from "jsr:@std/assert@^1.0.0";
import { join } from "jsr:@std/path@^1.0.0";
import { closeDb, openDb } from "../../db/db.ts";
import { callAgentTool, type McpDeps, type McpToolResult, resetWorkspaces } from "../agentTools.ts";
import { loadGuide, parseExamples } from "../guide.ts";
import type { ServerFrame } from "../../domain/events.ts";
import type { EngineApi, EngineRunParams } from "../../engine/client.ts";
import { defaultVariant, dispatch } from "../../scene/bus.ts";
import { sceneLoad } from "../../scene/store.ts";

function fakeEngine(material: () => string) {
  const runs: EngineRunParams[] = [];
  const engine: EngineApi & { runs: EngineRunParams[] } = {
    runs,
    compile: () => Promise.resolve({ ok: true as const, value: { ok: true, diagnostics: [] } }),
    async run(p: EngineRunParams) {
      runs.push(p);
      await Deno.mkdir(join(p.outDir, "parts"), { recursive: true });
      const stl = join(p.outDir, "part.stl");
      await Deno.writeFile(stl, new Uint8Array(84));
      const part = (name: string, display: boolean, extra: Record<string, unknown> = {}) => {
        const file = display ? join(p.outDir, "parts", `${name}.stl`) : null;
        return {
          name,
          kind: "part",
          material: material(),
          reads: ["blade_count"],
          op: null,
          inputs: [],
          display,
          file,
          stats: display
            ? {
              volumeCm3: 1.2,
              massG: 1.5,
              bboxMin: [0, 0, 0],
              bboxMax: [10, 10, 2],
              triangles: 900,
              watertight: true,
            }
            : null,
          ...extra,
        };
      };
      for (const n of ["hub", "blades"]) {
        await Deno.writeFile(join(p.outDir, "parts", `${n}.stl`), new Uint8Array(84));
      }
      return {
        ok: true as const,
        value: {
          ok: true,
          files: { stl },
          stats: {
            volumeCm3: 4.1,
            bboxMin: [-38.1, -38.1, 0],
            bboxMax: [38.1, 38.1, 12],
            triangles: 150_000,
            watertight: true,
            voxelSizeMm: 0.25,
            minWallProbeMm: 1.0,
          },
          parts: [part("hub", true), part("bore", false, { reads: [] }), part("blades", true)],
        },
      };
    },
  };
  return engine;
}

const body = (r: McpToolResult): Record<string, unknown> => {
  const t = r.content[0];
  assert(t.type === "text");
  return JSON.parse(t.text);
};

async function setup() {
  closeDb();
  const dir = await Deno.makeTempDir({ prefix: "pf_parts_" });
  await openDb(dir);
  resetWorkspaces();
  let mat = "PETG";
  const engine = fakeEngine(() => mat);
  const frames: Array<{ to: string; frame: ServerFrame }> = [];
  const deps: McpDeps = {
    engine,
    dataDir: dir,
    emit: (to, frame) => frames.push({ to, frame }),
    emitAll: (frame) => frames.push({ to: "*", frame }),
  };
  const ex = parseExamples(await loadGuide()).find((e) => e.name === "prop3");
  assert(ex);
  return { dir, deps, engine, frames, ex, setMaterial: (m: string) => (mat = m) };
}

Deno.test("SCENE-SYNC-01 a parts build: separate meshes in geometry.ready, nodes and brief params in the scene", async () => {
  const { deps, frames, ex } = await setup();
  const { projectId } = body(
    await callAgentTool("open_project", { projectName: "parts" }, deps, "t"),
  );
  assert(typeof projectId === "string");
  assertEquals(
    body(await callAgentTool("submit_design_brief", { projectId, ...ex.brief }, deps, "t"))
      .accepted,
    true,
  );
  const built = body(await callAgentTool("run_picogk", { projectId, code: ex.code }, deps, "t"));
  assertEquals(built.ok, true, JSON.stringify(built));

  const geo = frames.map((f) => f.frame).find((f) => f.type === "geometry.ready");
  assert(geo?.type === "geometry.ready");
  const parts = geo.parts ?? [];
  assertEquals(parts.map((p) => p.name), ["hub", "bore", "blades"]);
  assertEquals(parts.filter((p) => p.display).map((p) => p.url?.endsWith(`/parts/${p.name}.stl`)), [
    true,
    true,
  ]);
  assertEquals(parts.find((p) => p.name === "bore")?.url, null);
  assertEquals(parts[0].stats?.massG, 1.5);

  const scene = sceneLoad(defaultVariant(projectId).id);
  assert(scene);
  assertEquals(scene.nodes.map((n) => n.name).sort(), ["blades", "bore", "hub"]);
  assertEquals(scene.nodes.find((n) => n.name === "hub")?.data.material, "PETG");
  const briefNames = (ex.brief.parameters as Array<{ name: string }>).map((p) => p.name).sort();
  assertEquals(scene.params.map((p) => p.name).sort(), briefNames);
  assert(scene.params.every((p) => p.source === "brief"));
  assert(frames.some((f) => f.frame.type === "scene.patch"), "windows hear about the scene change");
});

Deno.test("SCENE-SYNC-02 a user's param edit beats the brief in the next build; a material change updates the node", async () => {
  const { deps, engine, ex, setMaterial } = await setup();
  const { projectId } = body(
    await callAgentTool("open_project", { projectName: "edit" }, deps, "t"),
  );
  assert(typeof projectId === "string");
  await callAgentTool("submit_design_brief", { projectId, ...ex.brief }, deps, "t");
  await callAgentTool("run_picogk", { projectId, code: ex.code }, deps, "t");
  assertEquals(engine.runs[0].params?.blade_count, 3);

  const variant = defaultVariant(projectId);
  const bc = sceneLoad(variant.id)?.params.find((p) => p.name === "blade_count");
  assert(bc);
  const edit = dispatch({ kind: "user" }, {
    variantId: variant.id,
    cmd: { t: "param.set", paramId: bc.id, expr: "5" },
  }, { emit: () => null });
  assert(edit.ok);
  // the hub and blades read blade_count, so both rebuild
  const rebuild = edit.value.effects.find((e) => e.t === "rebuild");
  assert(rebuild?.t === "rebuild");
  assertEquals(rebuild.nodeIds.length, 2);

  setMaterial("PA12");
  await callAgentTool("run_picogk", { projectId, code: ex.code }, deps, "t");
  assertEquals(engine.runs[1].params?.blade_count, 5, "the user's value reaches ctx.P");
  const after = sceneLoad(variant.id);
  assertEquals(after?.params.find((p) => p.name === "blade_count")?.source, "user");
  assertEquals(
    after?.params.find((p) => p.name === "blade_count")?.expr,
    "5",
    "the brief did not overwrite it",
  );
  assertEquals(after?.nodes.find((n) => n.name === "hub")?.data.material, "PA12");
});
