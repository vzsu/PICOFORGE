// P1 gate (docs/01 §4): schema round-trips, and fuzzed frames never crash the client.
// PROTO-CMD-01 every command round-trips through JSON + CommandSchema unchanged.
// PROTO-FRAME-01 every server frame type round-trips through the client's decodeFrame.
// PROTO-FUZZ-01/02 10k mutated text frames and 5k mutated PTS1 chunks: decoders never throw.
import { assert, assertEquals } from "jsr:@std/assert@^1.0.0";
import { type Command, CommandSchema, IDENTITY_TRS } from "../commands.ts";
import { ClientEventSchema, type ServerEvent, ServerEventSchema } from "../events.ts";
import { decodePts1, encodePts1 } from "../pts1.ts";
import { decodeFrame } from "../../../app/src/ws/decode.ts";

const node = {
  id: "n1",
  parentId: null,
  kind: "part" as const,
  name: "arms",
  generator: "Parts.Arms",
  op: null,
  inputs: [],
  trs: IDENTITY_TRS,
  data: { material: "PETG" },
  visible: true,
  locked: false,
  sort: 1,
};
const param = {
  id: "p1",
  nodeId: null,
  name: "arm_w",
  expr: "8.5",
  value: 8.5,
  unit: "mm" as const,
  min: 4,
  max: 20,
  governing: true,
  source: "brief" as const,
  rationale: "fits the motor",
};

export const COMMANDS: Command[] = [
  {
    t: "part.transform",
    nodeId: "n1",
    trs: { t: [1, 2, 3], r: [0, 0, 0.7071, 0.7071], s: [1, 1, 1] },
  },
  { t: "param.set", paramId: "p1", expr: "(prop_d*25.4/2)/sin(pi/n_arms)+6" },
  { t: "op.add", op: "subtract", inputs: ["n1", "n2"], name: "vented", nodeId: "n3" },
  { t: "node.delete", nodeId: "n1" },
  { t: "node.hide", nodeId: "n1" },
  { t: "node.show", nodeId: "n1" },
  { t: "nurbs.edit", nodeId: "s1", cp: [{ u: 1, v: 2, p: [0, 1, 2], w: 1.5 }] },
  {
    t: "pin.add",
    target: { nodeId: "n1", feature: "hole", at: [0, 0, 0] },
    rule: { dim: "d", value: 6.2, tol: 0.1 },
    pinId: "pin1",
    owner: "user",
  },
  { t: "pin.add", target: { nodeId: "n1", feature: "face", at: [1, 0, 0] }, rule: { keep: true } },
  { t: "variant.fork", fromVariantId: "v1", name: "lighter" },
  { t: "run.start", variantId: "v1", mode: "std", prompt: "make it lighter" },
  { t: "run.cancel", runId: "all" },
  { t: "node.add", node },
  { t: "node.data", nodeId: "n1", data: { material: "CF_3K_PLATE" } },
  { t: "node.restore", nodes: [node], params: [param], pins: [] },
  { t: "param.define", param },
  { t: "param.remove", paramId: "p1" },
  { t: "pin.remove", pinId: "pin1" },
  { t: "edit.undo", editIds: ["e1", "e2"] },
  { t: "edit.redo", editIds: ["e1"] },
];

Deno.test("PROTO-CMD-01 every command round-trips through JSON and CommandSchema", () => {
  const kinds = new Set<string>();
  for (const c of COMMANDS) {
    const back = CommandSchema.parse(JSON.parse(JSON.stringify(c)));
    assertEquals(back, c);
    kinds.add(c.t);
  }
  // every variant of the union is covered
  assertEquals(kinds.size, CommandSchema.options.length);
});

Deno.test("PROTO-CMD-02 malformed commands are rejected, not coerced", () => {
  const bad: unknown[] = [
    { t: "part.transform", nodeId: "n1", trs: { t: [0, 0], r: [0, 0, 0, 1], s: [1, 1, 1] } },
    { t: "part.transform", nodeId: "n1", trs: { t: [NaN, 0, 0], r: [0, 0, 0, 1], s: [1, 1, 1] } },
    { t: "op.add", op: "xor", inputs: ["a", "b"] },
    { t: "op.add", op: "union", inputs: ["a"] },
    { t: "param.set", paramId: "p", expr: "" },
    { t: "node.add", node: { ...node, name: "1bad" } },
    { t: "rm.rf", path: "/" },
    null,
    "node.delete",
  ];
  for (const b of bad) assert(!CommandSchema.safeParse(b).success, JSON.stringify(b));
});

const FRAMES: ServerEvent[] = [
  { seq: 1, type: "hello", sessionId: "s", resumeFrom: 0 },
  {
    seq: 2,
    type: "message.created",
    message: { id: "m", role: "user", content: "hi", createdAt: 1, origin: "mcp:claude-code" },
  },
  {
    seq: 3,
    type: "session.focus",
    projectId: "p",
    projectName: "n",
    conversationId: "c",
    origin: "mcp:x",
  },
  {
    seq: 4,
    type: "cmd.ack",
    id: "c1",
    editId: "e1",
    variantId: "v1",
    rev: 7,
    effects: [{ t: "rebuild", variantId: "v1", nodeIds: ["n1"] }],
  },
  {
    seq: 5,
    type: "cmd.reject",
    id: "c2",
    code: "STALE_REV",
    message: "changed",
    current: { rev: 8, value: node },
  },
  {
    seq: 6,
    type: "scene.patch",
    variantId: "v1",
    rev: 8,
    ops: [{ editId: "e2", actor: "user", cmd: COMMANDS[0] }],
  },
  { seq: 7, type: "error", errId: "x", code: "F5", message: "engine restarted", recoverable: true },
  { seq: 8, type: "pong" },
];

Deno.test("PROTO-FRAME-01 server frames round-trip through the client's decodeFrame", () => {
  for (const f of FRAMES) {
    const d = decodeFrame(JSON.stringify(f));
    assert(d.ok, `${f.type}: ${d.ok ? "" : d.reason}`);
    assertEquals(d.event, ServerEventSchema.parse(f));
  }
  // client → server frames carrying commands parse too
  for (const c of COMMANDS.slice(0, 3)) {
    assert(
      ClientEventSchema.safeParse({ type: "cmd", id: "x", variantId: "v", baseRev: 3, cmd: c })
        .success,
    );
  }
  assert(ClientEventSchema.safeParse({ type: "undo", id: "u", variantId: "v" }).success);
});

// ─── Fuzzing ────────────────────────────────────────────────────────────────────────────────────

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 2 ** 32;
  };
}

const WEIRD: unknown[] = [
  null,
  true,
  -1,
  0,
  1e308,
  -1e308,
  "",
  "x".repeat(5000),
  [],
  {},
  [[[[]]]],
  { seq: -1 },
  "__proto__",
  { __proto__: { seq: 1 } },
  Number.MAX_SAFE_INTEGER + 2,
];

function mutate(v: unknown, r: () => number, depth = 0): unknown {
  if (depth > 6 || r() < 0.15) return WEIRD[Math.floor(r() * WEIRD.length)];
  if (Array.isArray(v)) {
    const out = v.map((x) => (r() < 0.3 ? mutate(x, r, depth + 1) : x));
    if (r() < 0.2) out.push(mutate(v[0], r, depth + 1));
    if (r() < 0.2) out.pop();
    return out;
  }
  if (v !== null && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      const p = r();
      if (p < 0.1) continue; // drop a key
      out[p < 0.15 ? `${k}_` : k] = p < 0.45 ? mutate(x, r, depth + 1) : x;
    }
    if (r() < 0.1) {
      out["type"] = ["scene.patch", "cmd.ack", "geometry.ready", "nope"][Math.floor(r() * 4)];
    }
    return out;
  }
  return r() < 0.5 ? v : WEIRD[Math.floor(r() * WEIRD.length)];
}

Deno.test("PROTO-FUZZ-01 10k mutated text frames: decodeFrame never throws", () => {
  const r = rng(1234);
  let accepted = 0, rejected = 0;
  for (let i = 0; i < 10_000; i++) {
    const base = FRAMES[i % FRAMES.length];
    let text: string;
    const mode = r();
    if (mode < 0.7) text = JSON.stringify(mutate(base, r));
    else if (mode < 0.85) {
      const s = JSON.stringify(base);
      const cut = Math.floor(r() * s.length);
      text = s.slice(0, cut) + String.fromCharCode(Math.floor(r() * 0xffff)) + s.slice(cut + 1);
    } else if (mode < 0.95) {
      text = Array.from(
        { length: Math.floor(r() * 200) },
        () => String.fromCharCode(Math.floor(r() * 256)),
      ).join("");
    } else text = "[".repeat(Math.floor(r() * 3000)) + "]".repeat(Math.floor(r() * 3000));
    const d = decodeFrame(text);
    if (d.ok) {
      accepted++;
      assert(typeof d.event.seq === "number" && typeof d.event.type === "string");
    } else rejected++;
  }
  assert(rejected > 5000, `rejected only ${rejected}`);
  assert(accepted > 0, "some mutations should stay valid");
  for (const x of [undefined, 42, new ArrayBuffer(8), null]) assert(!decodeFrame(x).ok);
});

Deno.test("PROTO-FUZZ-02 5k mutated PTS1 chunks: decodePts1 never throws", () => {
  const r = rng(99);
  const valid = encodePts1({
    stage: 3,
    runId: "run1",
    nodeId: "arms",
    bboxMin: [0, 0, 0],
    bboxMax: [10, 10, 10],
    positions: new Float32Array([1, 2, 3, 4, 5, 6]),
    last: true,
  });
  assert(decodePts1(valid).ok);
  let rejected = 0;
  for (let i = 0; i < 5000; i++) {
    let buf: Uint8Array;
    if (r() < 0.6) {
      buf = valid.slice();
      const flips = 1 + Math.floor(r() * 6);
      for (let k = 0; k < flips; k++) buf[Math.floor(r() * buf.length)] = Math.floor(r() * 256);
      if (r() < 0.3) buf = buf.slice(0, Math.floor(r() * buf.length));
    } else {
      buf = new Uint8Array(Math.floor(r() * 300));
      for (let k = 0; k < buf.length; k++) buf[k] = Math.floor(r() * 256);
    }
    const d = decodePts1(buf);
    if (!d.ok) rejected++;
  }
  assert(rejected > 2500, `rejected only ${rejected}`);
});
