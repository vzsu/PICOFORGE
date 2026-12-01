// CAD-EXPR-* (docs/11 §2, docs/08 §3): the parameter expression engine. A hand-written Pratt
// parser; JavaScript eval/Function are never used.
import { assert, assertAlmostEquals, assertEquals } from "jsr:@std/assert@^1.0.0";
import { evaluate, evaluateParams, identifiers, parse } from "../expr.ts";

function val(src: string, env: Record<string, number> = {}): number {
  const ast = parse(src);
  assert(ast.ok, ast.ok ? "" : ast.error.message);
  const v = evaluate(ast.value, env);
  assert(v.ok, v.ok ? "" : v.error.message);
  return v.value;
}

Deno.test("CAD-EXPR-01 precedence and associativity", () => {
  assertEquals(val("1 + 2 * 3"), 7);
  assertEquals(val("(1 + 2) * 3"), 9);
  assertEquals(val("10 - 4 - 3"), 3);
  assertEquals(val("2 ^ 3 ^ 2"), 512); // right-associative
  assertEquals(val("100 / 10 / 5"), 2);
  assertEquals(val("1.5e2 + .5"), 150.5);
});

Deno.test("CAD-EXPR-02 unary minus binds looser than ^", () => {
  assertEquals(val("-2 ^ 2"), -4);
  assertEquals(val("(-2) ^ 2"), 4);
  assertEquals(val("3 - -2"), 5);
  assertEquals(val("-(1 + 2) * 2"), -6);
});

Deno.test("CAD-EXPR-03 functions and constants (trig in radians)", () => {
  assertAlmostEquals(val("sin(pi / 2)"), 1, 1e-12);
  assertAlmostEquals(val("cos(rad(60))"), 0.5, 1e-12);
  assertAlmostEquals(val("deg(atan2(1, 1))"), 45, 1e-12);
  assertEquals(val("max(1, 7, 3)"), 7);
  assertEquals(val("min(4, 2)"), 2);
  assertEquals(val("clamp(12, 0, 10)"), 10);
  assertEquals(val("pow(2, 10)"), 1024);
  assertEquals(val("round(2.5) + floor(1.9) + ceil(1.1)"), 3 + 1 + 2);
  assertAlmostEquals(val("log(e)"), 1, 1e-12);
  assertEquals(val("sqrt(16) + abs(-3)"), 7);
});

Deno.test("CAD-EXPR-04 the docs/08 arm length example evaluates", () => {
  const r = evaluateParams([
    { name: "prop_d", expr: "5" },
    { name: "n_arms", expr: "4" },
    { name: "clearance", expr: "6" },
    { name: "arm_len", expr: "(prop_d*25.4/2) / sin(pi/n_arms) + clearance" },
  ]);
  assert(r.ok);
  assertAlmostEquals(r.value.get("arm_len") ?? 0, (5 * 25.4 / 2) / Math.sin(Math.PI / 4) + 6, 1e-9);
});

Deno.test("CAD-EXPR-05 syntax errors and unknown names are typed, never thrown", () => {
  for (const bad of ["1 +", "(1 + 2", "2 ** 3", "sin(", "1 2", "", "foo(1)", "max()", "3 $ 4"]) {
    const p = parse(bad);
    if (p.ok) {
      const v = evaluate(p.value, {});
      assert(!v.ok, `"${bad}" should fail`);
    } else {
      assertEquals(p.error.code, "PARAM_SYNTAX", bad);
    }
  }
  const unknown = evaluateParams([{ name: "a", expr: "b * 2" }]);
  assert(!unknown.ok);
  assertEquals(unknown.error.code, "PARAM_UNKNOWN");
  assert(unknown.error.names.includes("b"));
});

Deno.test("CAD-EXPR-06 a cycle returns PARAM_CYCLE naming the loop", () => {
  const r = evaluateParams([
    { name: "a", expr: "b + 1" },
    { name: "b", expr: "c * 2" },
    { name: "c", expr: "a - 3" },
    { name: "d", expr: "4" },
  ]);
  assert(!r.ok);
  assertEquals(r.error.code, "PARAM_CYCLE");
  assertEquals([...r.error.names].sort(), ["a", "b", "c"]);
});

Deno.test("CAD-EXPR-07 a value outside min/max returns PARAM_RANGE; non-finite too", () => {
  const r = evaluateParams([
    { name: "w", expr: "8" },
    { name: "h", expr: "w * 3", min: 1, max: 20 },
  ]);
  assert(!r.ok);
  assertEquals(r.error.code, "PARAM_RANGE");
  assertEquals(r.error.names, ["h"]);
  const nan = evaluateParams([{ name: "x", expr: "sqrt(-1)" }]);
  assert(!nan.ok);
  assertEquals(nan.error.code, "PARAM_RANGE");
});

Deno.test("CAD-EXPR-08 identifiers() lists the dependencies, not functions or constants", () => {
  const p = parse("max(arm_w, 2*pi*r) + sin(theta) - e");
  assert(p.ok);
  assertEquals([...identifiers(p.value)].sort(), ["arm_w", "r", "theta"]);
});

// ─── Property test: random trees vs a reference evaluator ───────────────────────────────────────

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

type Ref =
  | { k: "n"; v: number }
  | { k: "id"; name: string }
  | { k: "neg"; a: Ref }
  | { k: "bin"; op: "+" | "-" | "*" | "/" | "^"; a: Ref; b: Ref }
  | { k: "fn"; name: "sin" | "cos" | "abs" | "max" | "min"; args: Ref[] };

function gen(r: () => number, depth: number): Ref {
  const pick = r();
  if (depth <= 0 || pick < 0.25) {
    return r() < 0.6
      ? { k: "n", v: Math.round(r() * 1000) / 100 }
      : { k: "id", name: ["x", "y", "z"][Math.floor(r() * 3)] };
  }
  if (pick < 0.35) return { k: "neg", a: gen(r, depth - 1) };
  if (pick < 0.85) {
    const op = (["+", "-", "*", "/", "^"] as const)[Math.floor(r() * 5)];
    return { k: "bin", op, a: gen(r, depth - 1), b: gen(r, depth - 1) };
  }
  const name = (["sin", "cos", "abs", "max", "min"] as const)[Math.floor(r() * 5)];
  const n = name === "max" || name === "min" ? 2 : 1;
  return { k: "fn", name, args: Array.from({ length: n }, () => gen(r, depth - 1)) };
}

function show(t: Ref): string {
  switch (t.k) {
    case "n":
      return String(t.v);
    case "id":
      return t.name;
    case "neg":
      return `(-(${show(t.a)}))`; // -a ^ b would parse as -(a ^ b)
    case "bin":
      return `(${show(t.a)} ${t.op} ${show(t.b)})`;
    case "fn":
      return `${t.name}(${t.args.map(show).join(", ")})`;
  }
}

function ref(t: Ref, env: Record<string, number>): number {
  switch (t.k) {
    case "n":
      return t.v;
    case "id":
      return env[t.name];
    case "neg":
      return -ref(t.a, env);
    case "bin": {
      const a = ref(t.a, env), b = ref(t.b, env);
      return t.op === "+"
        ? a + b
        : t.op === "-"
        ? a - b
        : t.op === "*"
        ? a * b
        : t.op === "/"
        ? a / b
        : a ** b;
    }
    case "fn": {
      const xs = t.args.map((x) => ref(x, env));
      return t.name === "max"
        ? Math.max(...xs)
        : t.name === "min"
        ? Math.min(...xs)
        : Math[t.name](xs[0]);
    }
  }
}

Deno.test("CAD-EXPR-09 property: 500 random trees match the reference evaluator", () => {
  const r = rng(42);
  const env = { x: 1.25, y: -2.5, z: 3 };
  let compared = 0;
  for (let i = 0; i < 500; i++) {
    const tree = gen(r, 5);
    const expected = ref(tree, env);
    const p = parse(show(tree));
    assert(p.ok, show(tree));
    const got = evaluate(p.value, env);
    if (!Number.isFinite(expected)) {
      assert(!got.ok, `non-finite should be an error: ${show(tree)}`);
      continue;
    }
    assert(got.ok, show(tree));
    const tol = Math.max(1e-9, Math.abs(expected) * 1e-12);
    assertAlmostEquals(got.value, expected, tol, show(tree));
    compared++;
  }
  assert(compared > 300, `only ${compared} finite cases`);
});

Deno.test("CAD-EXPR-10 deep nesting and long input are bounded, not a stack overflow", () => {
  const deep = "(".repeat(5000) + "1" + ")".repeat(5000);
  const p = parse(deep);
  assert(!p.ok);
  assertEquals(p.error.code, "PARAM_SYNTAX");
  const long = parse("1+".repeat(3000) + "1");
  assert(!long.ok);
});
