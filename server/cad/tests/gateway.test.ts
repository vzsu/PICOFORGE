// CAD-GW-01..12 (docs/16 R1–R11): the one door to the B-rep engine. A fake SolidCraft session
// stands in for the CLI; the gateway, policy, queue, saving, view meshes, audit and patch are real.
import { assert, assertEquals, assertMatch, assertRejects } from "jsr:@std/assert@^1.0.0";
import { join } from "jsr:@std/path@^1.0.0";
import { CAD_CALLS_PER_MINUTE, CadError, CadGateway } from "../gateway.ts";
import { CadSessions, IDLE_MS, MAX_SESSIONS } from "../sessions.ts";
import { auditPath, cadDir, longPath } from "../paths.ts";
import { isReadOnly, refusedReason, scopePaths } from "../policy.ts";
import type { CadToolResult, CadTransport } from "../client.ts";
import type { ServerFrame } from "../../domain/events.ts";
import { z } from "zod";

const Params = z.record(z.unknown());
const Steps = z.array(z.object({ command: z.string(), params: Params.default({}) }));
const Found = z.array(z.object({ id: z.string() }).passthrough());
const StaleDetail = z.object({
  current: z.object({
    revision: z.number(),
    timeline: z.array(z.object({ name: z.string() }).passthrough()),
  }),
});

const ok = (v: unknown): CadToolResult => ({ ok: true, text: JSON.stringify(v), json: v });
const err = (msg: string): CadToolResult => ({ ok: false, text: msg, json: null });

/** Binary STL of an axis-aligned box (12 triangles). */
function boxStl(s: number): Uint8Array {
  const v = [[0, 0, 0], [s, 0, 0], [s, s, 0], [0, s, 0], [0, 0, s], [s, 0, s], [s, s, s], [
    0,
    s,
    s,
  ]];
  const f = [
    [0, 2, 1],
    [0, 3, 2],
    [4, 5, 6],
    [4, 6, 7],
    [0, 1, 5],
    [0, 5, 4],
    [1, 2, 6],
    [1, 6, 5],
    [2, 3, 7],
    [
      2,
      7,
      6,
    ],
    [3, 0, 4],
    [3, 4, 7],
  ];
  const buf = new ArrayBuffer(84 + f.length * 50);
  const dv = new DataView(buf);
  dv.setUint32(80, f.length, true);
  f.forEach((t, i) => {
    const o = 84 + i * 50 + 12;
    t.forEach((vi, k) => v[vi].forEach((c, a) => dv.setFloat32(o + k * 12 + a * 4, c, true)));
  });
  return new Uint8Array(buf);
}

interface Body {
  name: string;
  volume_mm3: number;
}

/** A tiny in-memory B-rep engine with SolidCraft's tool surface. */
class FakeCad implements CadTransport {
  revision = 1;
  undo = 0;
  redo = 0;
  bodies: Body[] = [];
  hidden = new Set<string>();
  timeline: Array<{ id: number; name: string; type: string }> = [];
  calls: string[] = [];
  received: Array<{ id: string; params: Record<string, unknown> }> = [];
  saved: string[] = [];
  delayMs = 0;
  active = 0;
  maxActive = 0;

  async callTool(name: string, args: Record<string, unknown>): Promise<CadToolResult> {
    this.calls.push(name === "call_command" ? `call:${String(args.id)}` : name);
    switch (name) {
      case "inspect_design":
        return ok({
          revision: this.revision,
          undo: this.undo,
          redo: this.redo,
          timeline: this.timeline,
          params: [{ name: "w", expression: "20 mm" }],
          // as SolidCraft: no mass or material here (measure has them)
          bodies: this.bodies.map((b) => ({ name: b.name, visible: !this.hidden.has(b.name) })),
        });
      case "call_command":
        return await this.command(String(args.id), Params.parse(args.params ?? {}));
      case "batch": {
        const snap = JSON.stringify([this.revision, this.undo, this.bodies, this.timeline]);
        const steps = Steps.parse(args.commands);
        for (let i = 0; i < steps.length; i++) {
          const r = await this.command(steps[i].command, steps[i].params ?? {});
          if (!r.ok) {
            [this.revision, this.undo, this.bodies, this.timeline] = JSON.parse(snap);
            return err(`step ${i} (${steps[i].command}) failed: ${r.text}`);
          }
        }
        return ok({ steps: steps.length });
      }
      case "find_commands":
        return ok({
          matches: [{ id: "solid.box" }, { id: "settings.theme" }, { id: "app.quit" }, {
            id: "sketch.line",
          }],
        });
      case "measure":
        return ok({
          bodies: this.bodies.map((b) => ({
            ...b,
            material: "PLA",
            mass_g: b.volume_mm3 * 0.00124,
            closed: true,
          })),
          total: { volume_mm3: this.bodies.reduce((a, b) => a + b.volume_mm3, 0) },
        });
      case "body_topology":
        return ok({ faces: 6, edges: 12 });
      case "skill_reference":
        return { ok: true, text: "# modelling guide", json: null };
      default:
        return err(`unknown tool ${name}`);
    }
  }

  private async command(id: string, p: Record<string, unknown>): Promise<CadToolResult> {
    this.received.push({ id, params: p });
    switch (id) {
      case "file.save":
        this.saved.push(String(p.path));
        await Deno.mkdir(String(p.path).replace(/\/[^/]+$/, ""), { recursive: true });
        await Deno.writeTextFile(String(p.path), `design r${this.revision}`);
        return ok({ saved: true });
      case "file.export_stl":
        await Deno.writeFile(String(p.path), boxStl(10));
        return ok({ exported: p.bodies });
      case "solid.box": {
        this.active++;
        this.maxActive = Math.max(this.maxActive, this.active);
        if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
        this.active--;
        const name = String(p.name ?? `Box${this.bodies.length + 1}`);
        this.revision++;
        this.undo++;
        this.redo = 0;
        this.bodies.push({ name, volume_mm3: 1000 });
        this.timeline.push({ id: this.timeline.length + 1, name, type: "box" });
        return ok({ body: name });
      }
      case "solid.noop":
        return ok({});
      case "browser.visibility": {
        for (const n of z.array(z.string()).parse(p.items)) {
          if (p.visible) this.hidden.delete(n);
          else this.hidden.add(n);
        }
        this.revision++;
        return ok({ changed: 1 });
      }
      case "solid.fail":
        return err("radius must be greater than 0");
      case "edit.undo":
        if (this.undo === 0) return err("nothing to undo");
        this.undo--;
        this.redo++;
        this.revision++;
        this.bodies.pop();
        this.timeline.pop();
        return ok({});
      case "parameters.list":
        return ok([{ name: "w" }]);
      case "sketch.import":
        return ok({ path: p.path });
      default:
        return err(`unknown command ${id}`);
    }
  }
}

interface Rig {
  dataDir: string;
  fake: FakeCad;
  gw: CadGateway;
  frames: ServerFrame[];
  sessions: CadSessions;
  done(): Promise<void>;
}

async function rig(): Promise<Rig> {
  const dataDir = await Deno.makeTempDir({ prefix: "pf_cadgw_" });
  const fake = new FakeCad();
  const frames: ServerFrame[] = [];
  let gw: CadGateway | null = null;
  const sessions = new CadSessions(
    (projectId) =>
      Promise.resolve({
        projectId,
        client: fake,
        lastUsed: Date.now(),
        isAlive: () => true,
        stop: () => Promise.resolve(),
      }),
    (projectId, s) => gw?.flush(projectId, s) ?? Promise.resolve(),
  );
  gw = new CadGateway({ sessions, dataDir, emitAll: (f) => frames.push(f) });
  return {
    dataDir,
    fake,
    gw,
    frames,
    sessions,
    async done() {
      await sessions.closeAll();
      await Deno.remove(dataDir, { recursive: true }).catch(() => {});
    },
  };
}

const user = { kind: "user" as const, label: "studio" };
const agent = { kind: "agent" as const, label: "mcp:test-agent" };

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof CadError) return e.code;
    throw e;
  }
  return "OK";
}

Deno.test("CAD-GW-01 an edit saves the design, exports simplified view meshes, audits and patches every window", async () => {
  const r = await rig();
  try {
    const out = await r.gw.call("p1", user, "solid.box", { name: "Base" });
    assert(out.state);
    assertEquals(out.state.revision, 2);
    assertEquals(r.frames.length, 1);
    const f = r.frames[0];
    assert(f.type === "cad.patch");
    assertEquals(f.actor, "studio");
    assertEquals(f.bodies.map((b) => b.name), ["Base"]);
    assertMatch(f.bodies[0].viewUrl ?? "", /^\/files\/cad\/p1\/view\/Base-[a-z0-9]+r2\.lod\.pfm$/);
    assertEquals(f.bodies[0].volumeCm3, 1);
    assertEquals(
      [f.bodies[0].material, f.bodies[0].massG],
      ["PLA", 1.24],
      "mass and material from measure",
    );
    const stem = f.bodies[0].viewUrl!.split("/").pop()!;
    assert((await Deno.stat(join(cadDir(r.dataDir, "p1"), "view", stem))).isFile);
    assert(r.fake.saved.some((p) => p.endsWith("/cad/p1/design.sc")), "design.sc saved");
    const lines = (await Deno.readTextFile(auditPath(r.dataDir, "p1"))).trim().split("\n").map((
      l,
    ) => JSON.parse(l));
    assertEquals(lines.length, 1);
    assertEquals([lines[0].actor, lines[0].command, lines[0].ok], ["studio", "solid.box", true]);
    assertEquals(
      Object.keys(lines[0]).sort(),
      ["actor", "command", "ms", "ok", "t"],
      "no params in the audit",
    );
  } finally {
    await r.done();
  }
});

Deno.test("CAD-GW-02 read-only commands skip the queue, the save and the patch", async () => {
  const r = await rig();
  try {
    const out = await r.gw.call("p1", agent, "parameters.list", {});
    assertEquals(out.state, null);
    assertEquals(r.frames.length, 0);
    assertEquals(r.fake.saved.length, 0);
    assert(
      isReadOnly("measure.distance") && isReadOnly("body.list") && !isReadOnly("solid.extrude"),
    );
  } finally {
    await r.done();
  }
});

Deno.test("CAD-GW-03 policy: agents model but never reconfigure; nobody drives windows or plugins", async () => {
  const r = await rig();
  try {
    assertEquals(await code(r.gw.call("p1", agent, "settings.theme", { v: "dark" })), "FORBIDDEN");
    assertEquals(await code(r.gw.call("p1", agent, "config.preferences", {})), "FORBIDDEN");
    assertEquals(await code(r.gw.call("p1", user, "app.quit", {})), "FORBIDDEN");
    assertEquals(await code(r.gw.call("p1", user, "plugin.run", {})), "FORBIDDEN");
    assertEquals(await code(r.gw.call("p1", agent, "Solid Box; rm", {})), "FORBIDDEN");
    assert(
      !r.fake.calls.some((c) => /settings|app\.|plugin|config/.test(c)),
      "refused calls never reach the engine",
    );
    // the user's own panel may change engine settings (it reaches the engine)
    assertEquals(await code(r.gw.call("p1", user, "settings.theme", {})), "CAD_ERROR");
    const found = Found.parse(await r.gw.find("p1", "box", "agent"));
    assertEquals(found.map((c) => c.id), ["solid.box", "sketch.line"]);
    const forUser = Found.parse(await r.gw.find("p1", "box", "user"));
    assertEquals(forUser.map((c) => c.id), ["solid.box", "settings.theme", "sketch.line"]);
    assertEquals(refusedReason("parameters.add", "agent"), null);
    assertEquals(refusedReason("config.add", "agent"), null, "design configurations stay allowed");
  } finally {
    await r.done();
  }
});

Deno.test("CAD-GW-04 file paths stay inside the project's CAD folder; network locations are refused", async () => {
  const r = await rig();
  try {
    for (
      const params of [
        { path: "../../secret.txt" },
        { path: "C:/Windows/win.ini" },
        { file: "/etc/passwd" },
        { url: "http://example.com/a.step" },
        { source: "https://example.com/a.step" },
        { path: "C:/Users/ABCDEF~1/x.step" },
        { nested: { deeper: [{ out: "../../../x.stl" }] } },
      ]
    ) {
      assertEquals(
        await code(r.gw.call("p1", agent, "sketch.import", params)),
        "OUT_OF_SCOPE",
        JSON.stringify(params),
      );
    }
    assertEquals(r.fake.received.filter((c) => c.id === "sketch.import").length, 0);
    await r.gw.call("p1", agent, "sketch.import", { path: "imports/a.dxf" });
    const got = r.fake.received.find((c) => c.id === "sketch.import");
    assertEquals(
      got?.params.path,
      join(cadDir(r.dataDir, "p1"), "imports", "a.dxf").replaceAll("\\", "/"),
    );
    const s = scopePaths({ name: "../not-a-path" }, longPath(r.dataDir));
    assert(s.ok, "only path-named keys are paths");
  } finally {
    await r.done();
  }
});

Deno.test("CAD-GW-05 a stale baseRevision is refused with the current design, and nothing runs", async () => {
  const r = await rig();
  try {
    await r.gw.call("p1", user, "solid.box", { name: "A" }, 1);
    try {
      await r.gw.call("p1", agent, "solid.box", { name: "B" }, 1);
      throw new Error("expected STALE_REV");
    } catch (e) {
      assert(e instanceof CadError && e.code === "STALE_REV", String(e));
      const d = StaleDetail.parse(e.detail);
      assertEquals(d.current.revision, 2);
      assertEquals(d.current.timeline.map((t) => t.name), ["A"]);
    }
    assertEquals(r.fake.bodies.map((b) => b.name), ["A"]);
  } finally {
    await r.done();
  }
});

Deno.test("CAD-GW-06 edits on one project run one at a time in arrival order (R4)", async () => {
  const r = await rig();
  try {
    r.fake.delayMs = 25;
    const [a, b, c] = await Promise.all([
      r.gw.call("p1", user, "solid.box", { name: "A" }),
      r.gw.call("p1", agent, "solid.box", { name: "B" }),
      r.gw.call("p1", user, "solid.box", { name: "C" }),
    ]);
    assertEquals(r.fake.maxActive, 1);
    assertEquals([a.state?.revision, b.state?.revision, c.state?.revision], [2, 3, 4]);
    assertEquals(r.fake.bodies.map((x) => x.name), ["A", "B", "C"]);
    assertEquals(r.frames.map((f) => f.type === "cad.patch" ? f.actor : ""), [
      "studio",
      "mcp:test-agent",
      "studio",
    ]);
  } finally {
    await r.done();
  }
});

Deno.test("CAD-GW-07 batch: every step is checked first; all or nothing; one patch", async () => {
  const r = await rig();
  try {
    assertEquals(
      await code(
        r.gw.batch("p1", agent, [{ command: "solid.box", params: { name: "A" } }, {
          command: "app.quit",
        }]),
      ),
      "FORBIDDEN",
    );
    assert(!r.fake.calls.includes("batch"), "a refused step stops the whole batch before it runs");
    assertEquals(
      await code(
        r.gw.batch("p1", agent, [{ command: "solid.box", params: { name: "A" } }, {
          command: "solid.fail",
        }]),
      ),
      "CAD_ERROR",
    );
    assertEquals(r.fake.bodies.length, 0, "the failed batch left nothing behind");
    assertEquals(r.frames.length, 0);
    const out = await r.gw.batch("p1", agent, [
      { command: "solid.box", params: { name: "A" } },
      { command: "solid.box", params: { name: "B" } },
    ]);
    assertEquals(out.state.revision, 3);
    assertEquals(r.frames.length, 1);
    const f = r.frames[0];
    assert(f.type === "cad.patch");
    assertEquals(f.bodies.map((b) => [b.name, b.viewUrl !== null]), [["A", true], ["B", true]]);
    assertEquals(await code(r.gw.batch("p1", agent, [])), "INVALID_INPUT");
  } finally {
    await r.done();
  }
});

Deno.test("CAD-GW-08 more than 60 edits a minute on a project is refused with options (R8)", async () => {
  const r = await rig();
  try {
    for (let i = 0; i < CAD_CALLS_PER_MINUTE; i++) await r.gw.call("p1", agent, "solid.noop", {});
    try {
      await r.gw.call("p1", agent, "solid.noop", {});
      throw new Error("expected RATE_LIMIT");
    } catch (e) {
      assert(e instanceof CadError && e.code === "RATE_LIMIT", String(e));
      assert(JSON.stringify(e.detail).includes("cad_batch"));
    }
    // reads are not rate limited
    await r.gw.call("p1", agent, "parameters.list", {});
    // another project has its own budget
    await r.gw.call("p2", agent, "solid.noop", {});
  } finally {
    await r.done();
  }
});

Deno.test("CAD-GW-09 an engine error comes back typed and is audited as failed", async () => {
  const r = await rig();
  try {
    try {
      await r.gw.call("p1", agent, "solid.fail", { radius: 0 });
      throw new Error("expected CAD_ERROR");
    } catch (e) {
      assert(e instanceof CadError && e.code === "CAD_ERROR");
      assert(e.message.includes("radius must be greater than 0"));
    }
    const line = JSON.parse((await Deno.readTextFile(auditPath(r.dataDir, "p1"))).trim());
    assertEquals([line.actor, line.command, line.ok], ["mcp:test-agent", "solid.fail", false]);
    assertEquals(r.frames.length, 0);
  } finally {
    await r.done();
  }
});

Deno.test("CAD-GW-10 only the current revision's view files are kept; undo patches too", async () => {
  const r = await rig();
  try {
    await r.gw.call("p1", user, "solid.box", { name: "A" });
    await r.gw.call("p1", user, "solid.box", { name: "B" });
    const dir = cadDir(r.dataDir, "p1");
    const names = async (sub: string) => {
      const out: string[] = [];
      // names carry the session epoch (Base-<epoch>r3): compare without it
      for await (const e of Deno.readDir(join(dir, sub))) {
        out.push(e.name.replace(/-[a-z0-9]+r(\d+)/, "-r$1"));
      }
      return out.sort();
    };
    assertEquals(await names("parts"), ["A-r3.stl", "B-r3.stl"]);
    assertEquals(await names("view"), ["A-r3.lod.pfm", "B-r3.lod.pfm"]);
    const u = await r.gw.undo("p1", user);
    assertEquals(u.state?.bodies.map((b) => b.name), ["A"]);
    assertEquals(await names("view"), ["A-r4.lod.pfm"]);
    assertEquals(r.frames.length, 3);
  } finally {
    await r.done();
  }
});

Deno.test("CAD-GW-11 sessions: at most 3 warm, least recently used saved and stopped; idle ones too; dead ones restart", async () => {
  const started: string[] = [];
  const stopped: string[] = [];
  const saved: string[] = [];
  const alive = new Map<string, boolean>();
  const sessions = new CadSessions((projectId) => {
    started.push(projectId);
    alive.set(projectId, true);
    return Promise.resolve({
      projectId,
      client: new FakeCad(),
      lastUsed: Date.now(),
      isAlive: () => alive.get(projectId) ?? false,
      stop: () => {
        stopped.push(projectId);
        return Promise.resolve();
      },
    });
  }, (projectId) => {
    saved.push(projectId);
    return Promise.resolve();
  });
  try {
    assertEquals(MAX_SESSIONS, 3);
    const s1 = await sessions.get("p1");
    s1.lastUsed = 1; // oldest
    await sessions.get("p2");
    await sessions.get("p3");
    await sessions.get("p4");
    assertEquals(stopped, ["p1"]);
    assertEquals(saved, ["p1"], "saved before it stopped");
    assertEquals(sessions.open, 3);
    // a crashed session is replaced on next use
    alive.set("p2", false);
    await sessions.get("p2");
    assertEquals(started.filter((p) => p === "p2").length, 2);
    await sessions.sweepIdle(Date.now() + IDLE_MS + 1);
    assertEquals(sessions.open, 0);
    assertEquals(saved.sort(), ["p1", "p2", "p3", "p4"]);
  } finally {
    await sessions.closeAll();
  }
});

Deno.test("CAD-GW-12 without the engine every call says CAD_OFF", async () => {
  const gw = new CadGateway({ sessions: null, dataDir: ".", emitAll: () => {} });
  assertEquals(gw.enabled, false);
  await assertRejects(() => gw.inspect("p1"), CadError, "not installed");
  assertEquals(await code(gw.call("p1", user, "solid.box", {})), "CAD_OFF");
});

Deno.test("CAD-GW-13 open: nothing started for a project without a design; after a restart the views are rebuilt under a new name", async () => {
  const r = await rig();
  try {
    assertEquals(await r.gw.open("p1"), null);
    assertEquals(
      r.sessions.isOpen("p1"),
      false,
      "no engine process for a project without a design",
    );
    const first = await r.gw.call("p1", user, "solid.box", { name: "A" });
    const before = first.state!.bodies[0].viewUrl!;
    // the session stops (idle): saved through the closing session, no new process started for it
    await r.sessions.close("p1");
    assertEquals(r.sessions.isOpen("p1"), false);
    const reopened = await r.gw.open("p1");
    assert(reopened);
    const after = reopened.bodies[0].viewUrl!;
    assert(after !== before, `a new session names its view files anew (${before} → ${after})`);
    assertEquals(after.replace(/-[a-z0-9]+r/, "-r"), before.replace(/-[a-z0-9]+r/, "-r"));
    const view: string[] = [];
    for await (const e of Deno.readDir(join(cadDir(r.dataDir, "p1"), "view"))) view.push(e.name);
    assertEquals(view, [after.split("/").pop()], "the old session's files are pruned");
    assertEquals(
      r.fake.saved.filter((p) => p.endsWith("design.sc")).length,
      2,
      "saved once per change and once on stop",
    );
  } finally {
    await r.done();
  }
});

Deno.test("CAD-GW-14 a hidden body stays listed (to show it again) without a view mesh; showing it brings one back", async () => {
  const r = await rig();
  try {
    await r.gw.batch("p1", user, [{ command: "solid.box", params: { name: "A" } }, {
      command: "solid.box",
      params: { name: "B" },
    }]);
    const hid = await r.gw.call("p1", user, "browser.visibility", { visible: false, items: ["B"] });
    const b = hid.state!.bodies.find((x) => x.name === "B")!;
    assertEquals(
      [b.visible, b.viewUrl],
      [false, null],
      "measure's reply has no `visible`: the hidden flag must survive",
    );
    assertEquals(hid.state!.bodies.find((x) => x.name === "A")!.visible, true);
    const view: string[] = [];
    for await (const e of Deno.readDir(join(cadDir(r.dataDir, "p1"), "view"))) {
      view.push(e.name.replace(/-[a-z0-9]+r/, "-r"));
    }
    assertEquals(view, ["A-r4.lod.pfm"]);
    const shown = await r.gw.call("p1", user, "browser.visibility", {
      visible: true,
      items: ["B"],
    });
    assert(shown.state!.bodies.every((x) => x.visible && x.viewUrl));
    const last = r.frames.at(-1)!;
    assert(last.type === "cad.patch" && last.bodies.length === 2);
  } finally {
    await r.done();
  }
});
