// CAD-LIVE-01/02 (docs/16): the gateway against the real SolidCraft CLI, headless, on loopback.
// Skipped when the CLI is not vendored (CI without the engine); no network beyond 127.0.0.1.
import { assert, assertAlmostEquals, assertEquals, assertMatch } from "jsr:@std/assert@^1.0.0";
import { join } from "jsr:@std/path@^1.0.0";
import { CadGateway, type CadState } from "../gateway.ts";
import { CadSessions, findCli, processFactory } from "../sessions.ts";
import { cadDir, designPath } from "../paths.ts";
import { loadRegistry } from "../registry.ts";
import type { ServerFrame } from "../../domain/events.ts";

const home = Deno.env.get("USERPROFILE") ?? Deno.env.get("HOME") ?? "";
const cli = findCli(join(home, "PicoForge"));

async function withEngine(
  fn: (gw: CadGateway, frames: ServerFrame[], dataDir: string) => Promise<void>,
) {
  const dataDir = await Deno.makeTempDir({ prefix: "pf_cadlive_" });
  const frames: ServerFrame[] = [];
  let gw: CadGateway | null = null;
  const sessions = new CadSessions(
    processFactory(cli!, dataDir),
    (id, s) => gw?.flush(id, s) ?? Promise.resolve(),
  );
  gw = new CadGateway({ sessions, dataDir, emitAll: (f) => frames.push(f) });
  try {
    await fn(gw, frames, dataDir);
  } finally {
    await sessions.closeAll();
    await Deno.remove(dataDir, { recursive: true }).catch(() => {});
  }
}

const body = (s: CadState, name: string) => s.bodies.find((b) => b.name === name);

Deno.test({
  name: "CAD-LIVE-01 a parametric part made, measured, edited, undone and seen in the viewport",
  ignore: !cli,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    await withEngine(async (gw, frames, dataDir) => {
      const agent = { kind: "agent" as const, label: "mcp:live" };
      const made = await gw.batch("live1", agent, [
        { command: "parameters.add", params: { name: "w", expression: "20 mm" } },
        {
          command: "solid.box",
          params: { length: "w", width: 10, height: 5, name: "Plate", body_name: "Plate" },
        },
        { command: "material.assign", params: { bodies: ["Plate"], material: "ABS Plastic" } },
      ]);
      const plate = body(made.state, "Plate");
      assert(plate, JSON.stringify(made.state.bodies));
      assertAlmostEquals(plate.volumeCm3 ?? 0, 1.0, 1e-6);
      assert((plate.massG ?? 0) > 0.9 && (plate.massG ?? 0) < 1.2, `ABS mass ${plate.massG}`);
      assertMatch(
        plate.viewUrl ?? "",
        /^\/files\/cad\/live1\/view\/Plate-[a-z0-9]+r\d+\.lod\.pfm$/,
      );
      const viewFile = join(dataDir, plate.viewUrl!.replace(/^\/files\//, ""));
      assert((await Deno.stat(viewFile)).size > 100, "a real view mesh");
      assertEquals(made.state.params.map((p) => p.name), ["w"]);
      assertEquals(frames.length, 1);

      // a user edit of the parameter rebuilds the box (fully editable: R9)
      const studio = { kind: "user" as const, label: "studio" };
      const edited = await gw.call("live1", studio, "parameters.change", {
        name: "w",
        expression: "40 mm",
      }, made.state.revision);
      assertAlmostEquals(body(edited.state!, "Plate")?.volumeCm3 ?? 0, 2.0, 1e-6);

      const undone = await gw.undo("live1", agent);
      assertAlmostEquals(body(undone.state!, "Plate")?.volumeCm3 ?? 0, 1.0, 1e-6);
      assertEquals(frames.length, 3);
      const measured = JSON.stringify(await gw.measure("live1", "Plate"));
      assert(measured.includes("1000") || measured.includes("1e3"), measured.slice(0, 300));
    });
  },
});

Deno.test({
  name: "CAD-LIVE-02 the design survives a session restart (saved design.sc reopened)",
  ignore: !cli,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const dataDir = await Deno.makeTempDir({ prefix: "pf_cadlive_" });
    try {
      let gw: CadGateway | null = null;
      const s1 = new CadSessions(
        processFactory(cli!, dataDir),
        (id, s) => gw?.flush(id, s) ?? Promise.resolve(),
      );
      gw = new CadGateway({ sessions: s1, dataDir, emitAll: () => {} });
      await gw.call("live2", { kind: "user", label: "studio" }, "solid.cylinder", {
        radius: 5,
        height: 10,
        name: "Pin",
        body_name: "Pin",
      });
      await s1.closeAll();
      assertEquals(s1.open, 0, "saving on stop must not start another engine process");
      assert((await Deno.stat(designPath(dataDir, "live2"))).isFile);

      const s2 = new CadSessions(processFactory(cli!, dataDir));
      const gw2 = new CadGateway({ sessions: s2, dataDir, emitAll: () => {} });
      try {
        const st = await gw2.inspect("live2");
        assertEquals(st.bodies.map((b) => b.name), ["Pin"]);
        assertAlmostEquals(st.bodies[0].volumeCm3 ?? 0, Math.PI * 25 * 10 / 1000, 1e-3);
        assert(cadDir(dataDir, "live2").length > 0);
      } finally {
        await s2.closeAll();
      }
    } finally {
      await Deno.remove(dataDir, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test({
  name: "CAD-LIVE-03 the command registry has schemas and is cached per version",
  ignore: !cli,
  async fn() {
    const dataDir = await Deno.makeTempDir({ prefix: "pf_cadreg_" });
    try {
      const r = await loadRegistry(cli!, dataDir);
      assert(r.list().length > 500, `${r.list().length} commands`);
      const box = r.get("solid.box");
      assert(box && typeof box.input === "object" && box.input !== null);
      const cached = await loadRegistry(cli!, dataDir);
      assertEquals(cached.list().length, r.list().length);
      let files = 0;
      for await (const e of Deno.readDir(join(dataDir, "cache"))) {
        if (e.name.startsWith("solidcraft-")) files++;
      }
      assertEquals(files, 1);
    } finally {
      await Deno.remove(dataDir, { recursive: true }).catch(() => {});
    }
  },
});
