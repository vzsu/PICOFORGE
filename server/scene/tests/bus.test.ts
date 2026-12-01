// DATA-REV-01, DATA-UNDO-01/02, DATA-SNAP-01, DATA-AUTOSAVE-01, DATA-PLAN-*, CAD-DANGLING-01 and
// the command-bus permission rules (docs/04 §3, docs/06 §4, docs/11 §2). Real SQLite, fake emit.
import { assert, assertEquals } from "jsr:@std/assert@^1.0.0";
import { closeDb, getDb, openDb } from "../../db/db.ts";
import { projectCreate } from "../../db/repo/projects.ts";
import {
  type Actor,
  type Command,
  IDENTITY_TRS,
  type SceneNode,
  type SceneParam,
} from "../../domain/commands.ts";
import { ServerEventSchema, type ServerFrame } from "../../domain/events.ts";
import { ulid } from "../../domain/ids.ts";
import { type BusDeps, defaultVariant, dispatch, redo, replay, undo } from "../bus.ts";
import { sceneHash } from "../reduce.ts";
import { editsAfter, sceneLoad, snapshotLatest, variantsForProject } from "../store.ts";

const USER: Actor = { kind: "user" };
const AGENT: Actor = { kind: "agent", origin: "mcp:claude-code" };
const SYSTEM: Actor = { kind: "system" };

async function fresh() {
  closeDb();
  const dir = await Deno.makeTempDir({ prefix: "pf_bus_" });
  await openDb(dir);
  const project = projectCreate("bus test");
  const frames: ServerFrame[] = [];
  const deps: BusDeps = { emit: (f) => frames.push(f) };
  return { variant: defaultVariant(project.id), project, frames, deps };
}

function part(name: string, extra: Partial<SceneNode> = {}): SceneNode {
  return {
    id: ulid(),
    parentId: null,
    kind: "part",
    name,
    generator: `Parts.${name}`,
    op: null,
    inputs: [],
    trs: IDENTITY_TRS,
    data: { material: "PETG" },
    visible: true,
    locked: false,
    sort: 0,
    ...extra,
  };
}

function param(name: string, expr: string, extra: Partial<SceneParam> = {}): SceneParam {
  return {
    id: ulid(),
    nodeId: null,
    name,
    expr,
    value: null,
    unit: "mm",
    min: null,
    max: null,
    governing: false,
    source: "brief",
    rationale: null,
    ...extra,
  };
}

function must<T>(
  r: { ok: true; value: T } | { ok: false; error: { code: string; message: string } },
): T {
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.value;
}

function send(
  actor: Actor,
  variantId: string,
  cmd: Command,
  deps: BusDeps,
  extra: { baseRev?: number; groupId?: string } = {},
) {
  return dispatch(actor, { variantId, cmd, ...extra }, deps);
}

async function hashNow(variantId: string): Promise<string> {
  const s = sceneLoad(variantId);
  assert(s);
  return await sceneHash(s);
}

/** A frame plate with arms, standoffs and three parameters (the docs/08 example). */
function seed(variantId: string, deps: BusDeps) {
  const plate = part("plate");
  const arms = part("arms");
  const standoffs = part("standoffs", { data: { material: "Al6061-T6" } });
  for (const n of [plate, arms, standoffs]) {
    must(send(SYSTEM, variantId, { t: "node.add", node: n }, deps));
  }
  const p = [
    param("prop_d", "5", { unit: "in" }),
    param("n_arms", "4", { unit: "count" }),
    param("arm_len", "(prop_d*25.4/2) / sin(pi/n_arms) + 6"),
  ];
  for (const x of p) must(send(SYSTEM, variantId, { t: "param.define", param: x }, deps));
  return { plate, arms, standoffs, params: p };
}

Deno.test("DATA-REV-01 two actors on the same node: the second gets STALE_REV with the current value", async () => {
  const { variant, deps } = await fresh();
  const { plate, arms } = seed(variant.id, deps);
  const seen = must(send(USER, variant.id, { t: "node.hide", nodeId: arms.id }, deps)).rev ?? 0;

  const moved = { ...IDENTITY_TRS, t: [10, 0, 0] as [number, number, number] };
  must(
    send(AGENT, variant.id, { t: "part.transform", nodeId: plate.id, trs: moved }, deps, {
      baseRev: seen,
    }),
  );

  const late = send(
    USER,
    variant.id,
    {
      t: "part.transform",
      nodeId: plate.id,
      trs: { ...IDENTITY_TRS, t: [0, 5, 0] },
    },
    deps,
    { baseRev: seen },
  );
  assert(!late.ok);
  assertEquals(late.error.code, "STALE_REV");
  const current = late.error.current;
  assert(typeof current === "object" && current !== null && "value" in current);
  assertEquals(JSON.stringify(current.value), JSON.stringify({ ...plate, trs: moved }));

  // A different node at the same old rev is not a conflict.
  must(send(USER, variant.id, { t: "node.show", nodeId: arms.id }, deps, { baseRev: seen }));
});

Deno.test("DATA-UNDO-01 undo/redo across 50 mixed edits returns the identical scene hash at every step", async () => {
  const { variant, deps } = await fresh();
  const { plate, arms, standoffs, params } = seed(variant.id, deps);
  let s = 7;
  const r = () => (s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const hashes = [await hashNow(variant.id)];
  const parts = [plate, arms, standoffs];
  for (let i = 0; i < 50; i++) {
    const pick = Math.floor(r() * 5);
    const node = parts[Math.floor(r() * parts.length)];
    const cmd: Command = pick === 0
      ? { t: "part.transform", nodeId: node.id, trs: { ...IDENTITY_TRS, t: [i, r() * 10, 0] } }
      : pick === 1
      ? { t: "param.set", paramId: params[0].id, expr: String(3 + (i % 5)) }
      : pick === 2
      ? { t: i % 2 ? "node.hide" : "node.show", nodeId: node.id }
      : pick === 3
      ? {
        t: "pin.add",
        target: { nodeId: node.id, feature: "hole", at: [i, 0, 0] },
        rule: { keep: true },
      }
      : { t: "op.add", op: "union", inputs: [plate.id, arms.id] };
    must(send(i % 3 ? USER : AGENT, variant.id, cmd, deps));
    hashes.push(await hashNow(variant.id));
  }
  for (let i = 50; i > 0; i--) {
    must(undo(USER, variant.id, deps));
    assertEquals(await hashNow(variant.id), hashes[i - 1], `after undo back to step ${i - 1}`);
  }
  for (let i = 1; i <= 50; i++) {
    must(redo(USER, variant.id, deps));
    assertEquals(await hashNow(variant.id), hashes[i], `after redo to step ${i}`);
  }
  const rr = redo(USER, variant.id, deps);
  assert(!rr.ok);
  assertEquals(rr.error.code, "NOTHING_TO_REDO");
});

Deno.test("DATA-UNDO-02 an agent turn of 7 commands undoes as one step", async () => {
  const { variant, deps } = await fresh();
  const { plate, arms, params } = seed(variant.id, deps);
  must(send(USER, variant.id, { t: "node.hide", nodeId: arms.id }, deps));
  const beforeTurn = await hashNow(variant.id);
  const turn = ulid();
  const cmds: Command[] = [
    { t: "param.set", paramId: params[0].id, expr: "6" },
    { t: "part.transform", nodeId: plate.id, trs: { ...IDENTITY_TRS, t: [1, 2, 3] } },
    { t: "node.show", nodeId: arms.id },
    { t: "op.add", op: "union", inputs: [plate.id, arms.id], name: "frame" },
    {
      t: "pin.add",
      target: { nodeId: plate.id, feature: "face", at: [0, 0, 0] },
      rule: { keep: true },
    },
    { t: "param.set", paramId: params[1].id, expr: "6" },
    { t: "part.transform", nodeId: arms.id, trs: { ...IDENTITY_TRS, s: [1, 1, 2] } },
  ];
  for (const c of cmds) must(send(AGENT, variant.id, c, deps, { groupId: turn }));
  const u = must(undo(USER, variant.id, deps));
  assertEquals(await hashNow(variant.id), beforeTurn);
  assert(u.effects.some((e) => e.t === "rebuild"));
  // the user's own hide is the next undo, not part of the turn
  must(undo(USER, variant.id, deps));
  assertEquals(sceneLoad(variant.id)?.nodes.find((n) => n.id === arms.id)?.visible, true);
});

Deno.test("DATA-SNAP-01 load from snapshot + replay equals full replay (and the stored rows)", async () => {
  const { variant, deps } = await fresh();
  const { plate, params } = seed(variant.id, deps);
  for (let i = 0; i < 70; i++) {
    must(
      send(USER, variant.id, {
        t: "part.transform",
        nodeId: plate.id,
        trs: { ...IDENTITY_TRS, t: [i, 0, 0] },
      }, deps),
    );
    if (i % 9 === 0) {
      must(
        send(
          AGENT,
          variant.id,
          { t: "param.set", paramId: params[0].id, expr: `${4 + i % 3}` },
          deps,
        ),
      );
    }
  }
  for (let i = 0; i < 5; i++) must(undo(USER, variant.id, deps)); // undo rows after the snapshot
  must(redo(USER, variant.id, deps));
  const snap = snapshotLatest(variant.id);
  assert(snap && snap.rev >= 50, `snapshot at ${snap?.rev}`);
  const fromSnap = must(replay(variant.id));
  const full = must(replay(variant.id, 0));
  const stored = sceneLoad(variant.id);
  assert(stored);
  assertEquals(await sceneHash(fromSnap), await sceneHash(full));
  assertEquals(await sceneHash(full), await sceneHash(stored));
  assertEquals(full.rev, stored.rev);
});

Deno.test("DATA-AUTOSAVE-01 every command commits within 300 ms with its edit row", async () => {
  const { variant, deps } = await fresh();
  const { plate } = seed(variant.id, deps);
  const t0 = performance.now();
  const r = must(
    send(USER, variant.id, {
      t: "part.transform",
      nodeId: plate.id,
      trs: { ...IDENTITY_TRS, t: [3, 0, 0] },
    }, deps),
  );
  const ms = performance.now() - t0;
  assert(ms < 300, `${ms.toFixed(1)} ms`);
  const rows = editsAfter(variant.id, (r.rev ?? 1) - 1);
  assertEquals(rows.length, 1);
  assertEquals(rows[0].actor, "user");
  assert(Date.now() - rows[0].createdAt < 300);
});

Deno.test("CAD-DANGLING-01 deleting a part a user op uses gives DANGLING_REF; undo of a delete restores it", async () => {
  const { variant, deps } = await fresh();
  const { plate, arms, standoffs } = seed(variant.id, deps);
  const frame = must(
    send(
      USER,
      variant.id,
      { t: "op.add", op: "union", inputs: [plate.id, arms.id], name: "frame" },
      deps,
    ),
  );
  assert(frame.effects.some((e) => e.t === "rebuild"));
  const del = send(AGENT, variant.id, { t: "node.delete", nodeId: arms.id }, deps);
  assert(!del.ok);
  assertEquals(del.error.code, "DANGLING_REF");
  assert(del.error.message.includes("frame"));

  must(
    send(USER, variant.id, {
      t: "pin.add",
      target: { nodeId: standoffs.id, feature: "hole", at: [0, 0, 0] },
      rule: { dim: "d", value: 3.2, tol: 0.1 },
    }, deps),
  );
  const before = await hashNow(variant.id);
  must(send(USER, variant.id, { t: "node.delete", nodeId: standoffs.id }, deps));
  assertEquals(sceneLoad(variant.id)?.pins.length, 0);
  must(undo(USER, variant.id, deps));
  assertEquals(await hashNow(variant.id), before);
});

Deno.test("BUS-PERM-01 internal commands and run.cancel all are refused for agents; frames are valid", async () => {
  const { variant, deps, frames } = await fresh();
  const add = send(AGENT, variant.id, { t: "node.add", node: part("sneaky") }, deps);
  assert(!add.ok);
  assertEquals(add.error.code, "FORBIDDEN");
  const all = dispatch(AGENT, { cmd: { t: "run.cancel", runId: "all" } }, deps);
  assert(!all.ok);
  assertEquals(all.error.code, "FORBIDDEN");
  const mine = must(dispatch(USER, { cmd: { t: "run.cancel", runId: "all" } }, deps));
  assertEquals(mine.effects, [{ t: "run.cancel", runId: "all" }]);
  const bad = dispatch(
    USER,
    { variantId: variant.id, cmd: { t: "part.transform", nodeId: 7 } },
    deps,
  );
  assert(!bad.ok);
  assertEquals(bad.error.code, "INVALID_COMMAND");
  seed(variant.id, deps);
  frames.forEach((f, i) => assert(ServerEventSchema.safeParse({ ...f, seq: i }).success, f.type));
  assert(frames.every((f) => f.type === "scene.patch"));
});

Deno.test("BUS-PARAM-01 param.set re-evaluates dependents; a cycle is refused and nothing commits", async () => {
  const { variant, deps } = await fresh();
  const { params } = seed(variant.id, deps);
  const armLen = () => sceneLoad(variant.id)?.params.find((p) => p.name === "arm_len")?.value ?? 0;
  const before = armLen();
  must(send(USER, variant.id, { t: "param.set", paramId: params[1].id, expr: "6" }, deps)); // 6 arms
  assert(Math.abs(armLen() - ((5 * 25.4 / 2) / Math.sin(Math.PI / 6) + 6)) < 1e-9);
  assert(armLen() > before);
  const rev = sceneLoad(variant.id)?.rev;
  const cyc = send(USER, variant.id, {
    t: "param.set",
    paramId: params[0].id,
    expr: "arm_len / 10",
  }, deps);
  assert(!cyc.ok);
  assertEquals(cyc.error.code, "PARAM_CYCLE");
  assertEquals(sceneLoad(variant.id)?.rev, rev);
});

Deno.test("BUS-FORK-01 variant.fork copies the scene with fresh ids; edits stay separate", async () => {
  const { variant, deps, project } = await fresh();
  const { plate, arms } = seed(variant.id, deps);
  must(
    send(USER, variant.id, {
      t: "op.add",
      op: "subtract",
      inputs: [plate.id, arms.id],
      name: "vented",
    }, deps),
  );
  const forked = must(
    dispatch(USER, { cmd: { t: "variant.fork", fromVariantId: variant.id, name: "light" } }, deps),
  );
  assert(forked.variantId);
  const a = sceneLoad(variant.id), b = sceneLoad(forked.variantId);
  assert(a && b);
  assertEquals(b.nodes.length, a.nodes.length);
  assert(b.nodes.every((n) => !a.nodes.some((m) => m.id === n.id)));
  const vented = b.nodes.find((n) => n.name === "vented");
  assert(vented && vented.inputs.every((id) => b.nodes.some((n) => n.id === id)));
  assertEquals(variantsForProject(project.id).length, 2);
  const bArms = b.nodes.find((n) => n.name === "arms");
  assert(bArms);
  must(send(USER, forked.variantId, { t: "node.hide", nodeId: bArms.id }, deps));
  assertEquals(sceneLoad(variant.id)?.nodes.find((n) => n.name === "arms")?.visible, true);
});

Deno.test("DATA-PLAN-01..04 hot queries use their index (docs/06 §5)", async () => {
  await fresh();
  const plan = (sql: string, ...args: Array<string | number>) =>
    getDb().prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((r) =>
      typeof r === "object" && r !== null && "detail" in r ? String(r.detail) : ""
    ).join(" | ");
  const nodes = plan("SELECT * FROM scene_nodes WHERE variant_id = ? ORDER BY sort, id", "v");
  assert(nodes.includes("ix_nodes_variant"), nodes);
  const snap = plan(
    "SELECT rev, state_json FROM snapshots WHERE variant_id = ? AND rev <= ? ORDER BY rev DESC LIMIT 1",
    "v",
    9,
  );
  assert(/sqlite_autoindex_snapshots_1|PRIMARY KEY/.test(snap), snap);
  const edits = plan(
    "SELECT * FROM edits WHERE variant_id = ? AND rev > ? ORDER BY rev ASC",
    "v",
    3,
  );
  assert(
    /ix_edits_variant|sqlite_autoindex_edits_1/.test(edits) &&
      !/SCAN edits\b(?! USING)/.test(edits),
    edits,
  );
  const lru = plan(
    "SELECT key FROM cache_entries WHERE kind = ? AND pinned = 0 ORDER BY last_used_at LIMIT 50",
    "mesh",
  );
  assert(lru.includes("ix_cache_lru"), lru);
});
