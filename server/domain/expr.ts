// server/domain/expr.ts — parameter expressions (docs/08 §3)
// Grammar: numbers, identifiers, + - * / ^, parentheses, unary minus, function calls; constants
// pi and e. A hand-written Pratt parser: JavaScript eval and Function are never used. Every
// failure is a typed Result (PARAM_SYNTAX / PARAM_UNKNOWN / PARAM_CYCLE / PARAM_RANGE).

import { err, ok, type Result } from "./result.ts";

export type Ast =
  | { k: "num"; v: number }
  | { k: "id"; name: string }
  | { k: "neg"; a: Ast }
  | { k: "bin"; op: "+" | "-" | "*" | "/" | "^"; a: Ast; b: Ast }
  | { k: "call"; fn: string; args: Ast[] };

export type ExprErrorCode = "PARAM_SYNTAX" | "PARAM_UNKNOWN" | "PARAM_CYCLE" | "PARAM_RANGE";

export interface ExprError {
  code: ExprErrorCode;
  message: string;
  /** Parameter or identifier names involved (the loop for PARAM_CYCLE). */
  names: string[];
}

/** Longer input is rejected rather than parsed: a parameter is a formula, not a program. */
export const MAX_EXPR_LENGTH = 1000;
const MAX_DEPTH = 64;

const CONSTANTS: Readonly<Record<string, number>> = { pi: Math.PI, e: Math.E };

/** Arity [min, max] and implementation of each function. Trig takes radians. */
const FUNCTIONS: Readonly<
  Record<string, { arity: [number, number]; f: (xs: number[]) => number }>
> = {
  sin: { arity: [1, 1], f: ([x]) => Math.sin(x) },
  cos: { arity: [1, 1], f: ([x]) => Math.cos(x) },
  tan: { arity: [1, 1], f: ([x]) => Math.tan(x) },
  asin: { arity: [1, 1], f: ([x]) => Math.asin(x) },
  acos: { arity: [1, 1], f: ([x]) => Math.acos(x) },
  atan: { arity: [1, 1], f: ([x]) => Math.atan(x) },
  atan2: { arity: [2, 2], f: ([y, x]) => Math.atan2(y, x) },
  sqrt: { arity: [1, 1], f: ([x]) => Math.sqrt(x) },
  abs: { arity: [1, 1], f: ([x]) => Math.abs(x) },
  min: { arity: [1, 64], f: (xs) => Math.min(...xs) },
  max: { arity: [1, 64], f: (xs) => Math.max(...xs) },
  pow: { arity: [2, 2], f: ([a, b]) => a ** b },
  log: { arity: [1, 1], f: ([x]) => Math.log(x) },
  exp: { arity: [1, 1], f: ([x]) => Math.exp(x) },
  floor: { arity: [1, 1], f: ([x]) => Math.floor(x) },
  ceil: { arity: [1, 1], f: ([x]) => Math.ceil(x) },
  round: { arity: [1, 1], f: ([x]) => Math.round(x) },
  clamp: { arity: [3, 3], f: ([x, lo, hi]) => Math.min(Math.max(x, lo), hi) },
  rad: { arity: [1, 1], f: ([d]) => d * Math.PI / 180 },
  deg: { arity: [1, 1], f: ([r]) => r * 180 / Math.PI },
};

/** Names a parameter may not take: they would shadow a constant or a function. */
export function isReservedName(name: string): boolean {
  return name in CONSTANTS || name in FUNCTIONS;
}

// ─── Tokens ─────────────────────────────────────────────────────────────────────────────────────

type Tok =
  | { t: "num"; v: number; at: number }
  | { t: "id"; v: string; at: number }
  | { t: "op"; v: "+" | "-" | "*" | "/" | "^" | "(" | ")" | ","; at: number }
  | { t: "end"; at: number };

const syntax = (message: string): ExprError => ({ code: "PARAM_SYNTAX", message, names: [] });

function tokenize(src: string): Result<Tok[], ExprError> {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === " " || c === "\t" || c === "\n" || c === "\r") {
      i++;
      continue;
    }
    const num = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(src.slice(i));
    if (num) {
      out.push({ t: "num", v: Number(num[0]), at: i });
      i += num[0].length;
      continue;
    }
    const id = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i));
    if (id) {
      out.push({ t: "id", v: id[0], at: i });
      i += id[0].length;
      continue;
    }
    if (
      c === "+" || c === "-" || c === "*" || c === "/" || c === "^" || c === "(" || c === ")" ||
      c === ","
    ) {
      if (c === "*" && src[i + 1] === "*") return err(syntax(`"**" at ${i}: use ^ for powers`));
      out.push({ t: "op", v: c, at: i });
      i++;
      continue;
    }
    return err(syntax(`unexpected "${c}" at ${i}`));
  }
  out.push({ t: "end", at: src.length });
  return ok(out);
}

// ─── Pratt parser ───────────────────────────────────────────────────────────────────────────────

/** Binding powers: + - 10, * / 20, unary minus 25, ^ 30 (right-assoc), so -2^2 = -(2^2). */
const INFIX: Record<string, { lbp: number; rbp: number }> = {
  "+": { lbp: 10, rbp: 11 },
  "-": { lbp: 10, rbp: 11 },
  "*": { lbp: 20, rbp: 21 },
  "/": { lbp: 20, rbp: 21 },
  "^": { lbp: 30, rbp: 30 },
};
const UNARY_BP = 25;

class Parser {
  i = 0;
  depth = 0;
  constructor(readonly toks: Tok[]) {}

  peek(): Tok {
    return this.toks[this.i];
  }
  next(): Tok {
    return this.toks[this.i++];
  }

  expr(minBp: number): Result<Ast, ExprError> {
    if (++this.depth > MAX_DEPTH) return err(syntax(`nested deeper than ${MAX_DEPTH}`));
    try {
      let left = this.prefix();
      if (!left.ok) return left;
      for (;;) {
        const t = this.peek();
        if (t.t !== "op" || !(t.v in INFIX)) break;
        const { lbp, rbp } = INFIX[t.v];
        if (lbp < minBp) break;
        this.next();
        const right = this.expr(rbp);
        if (!right.ok) return right;
        if (t.v === "+" || t.v === "-" || t.v === "*" || t.v === "/" || t.v === "^") {
          left = ok({ k: "bin", op: t.v, a: left.value, b: right.value });
        }
      }
      return left;
    } finally {
      this.depth--;
    }
  }

  prefix(): Result<Ast, ExprError> {
    const t = this.next();
    if (t.t === "num") return ok({ k: "num", v: t.v });
    if (t.t === "op" && t.v === "-") {
      const a = this.expr(UNARY_BP);
      return a.ok ? ok({ k: "neg", a: a.value }) : a;
    }
    if (t.t === "op" && t.v === "+") return this.expr(UNARY_BP);
    if (t.t === "op" && t.v === "(") {
      const inner = this.expr(0);
      if (!inner.ok) return inner;
      const close = this.next();
      if (close.t !== "op" || close.v !== ")") return err(syntax(`missing ")" at ${close.at}`));
      return inner;
    }
    if (t.t === "id") {
      const after = this.peek();
      if (after.t === "op" && after.v === "(") {
        this.next();
        const args: Ast[] = [];
        const first = this.peek();
        if (!(first.t === "op" && first.v === ")")) {
          for (;;) {
            const a = this.expr(0);
            if (!a.ok) return a;
            args.push(a.value);
            const sep = this.next();
            if (sep.t === "op" && sep.v === ",") continue;
            if (sep.t === "op" && sep.v === ")") break;
            return err(syntax(`expected "," or ")" at ${sep.at}`));
          }
        } else this.next();
        return ok({ k: "call", fn: t.v, args });
      }
      return ok({ k: "id", name: t.v });
    }
    return err(
      syntax(t.t === "end" ? "unexpected end of expression" : `unexpected token at ${t.at}`),
    );
  }
}

export function parse(src: string): Result<Ast, ExprError> {
  if (src.length > MAX_EXPR_LENGTH) {
    return err(syntax(`expression longer than ${MAX_EXPR_LENGTH} characters`));
  }
  const toks = tokenize(src);
  if (!toks.ok) return toks;
  const p = new Parser(toks.value);
  const ast = p.expr(0);
  if (!ast.ok) return ast;
  const rest = p.peek();
  if (rest.t !== "end") return err(syntax(`unexpected token at ${rest.at}`));
  return ast;
}

/** Parameter names an expression reads (functions and constants excluded). */
export function identifiers(ast: Ast, into: Set<string> = new Set()): Set<string> {
  switch (ast.k) {
    case "num":
      break;
    case "id":
      if (!(ast.name in CONSTANTS)) into.add(ast.name);
      break;
    case "neg":
      identifiers(ast.a, into);
      break;
    case "bin":
      identifiers(ast.a, into);
      identifiers(ast.b, into);
      break;
    case "call":
      for (const a of ast.args) identifiers(a, into);
      break;
  }
  return into;
}

// ─── Evaluation ─────────────────────────────────────────────────────────────────────────────────

function evalNode(ast: Ast, env: Readonly<Record<string, number>>): Result<number, ExprError> {
  switch (ast.k) {
    case "num":
      return ok(ast.v);
    case "id": {
      if (ast.name in CONSTANTS) return ok(CONSTANTS[ast.name]);
      if (Object.hasOwn(env, ast.name)) return ok(env[ast.name]);
      return err({
        code: "PARAM_UNKNOWN",
        message: `unknown name "${ast.name}"`,
        names: [ast.name],
      });
    }
    case "neg": {
      const a = evalNode(ast.a, env);
      return a.ok ? ok(-a.value) : a;
    }
    case "bin": {
      const a = evalNode(ast.a, env);
      if (!a.ok) return a;
      const b = evalNode(ast.b, env);
      if (!b.ok) return b;
      const x = a.value, y = b.value;
      return ok(
        ast.op === "+"
          ? x + y
          : ast.op === "-"
          ? x - y
          : ast.op === "*"
          ? x * y
          : ast.op === "/"
          ? x / y
          : x ** y,
      );
    }
    case "call": {
      const fn = Object.hasOwn(FUNCTIONS, ast.fn) ? FUNCTIONS[ast.fn] : undefined;
      if (!fn) {
        return err({ code: "PARAM_SYNTAX", message: `unknown function "${ast.fn}"`, names: [] });
      }
      const [lo, hi] = fn.arity;
      if (ast.args.length < lo || ast.args.length > hi) {
        return err(syntax(`${ast.fn} takes ${lo === hi ? lo : `${lo}–${hi}`} argument(s)`));
      }
      const xs: number[] = [];
      for (const a of ast.args) {
        const v = evalNode(a, env);
        if (!v.ok) return v;
        xs.push(v.value);
      }
      return ok(fn.f(xs));
    }
  }
}

/** Evaluate one expression; a non-finite result (÷0, sqrt of a negative) is PARAM_RANGE. */
export function evaluate(
  ast: Ast,
  env: Readonly<Record<string, number>>,
): Result<number, ExprError> {
  const v = evalNode(ast, env);
  if (!v.ok) return v;
  if (!Number.isFinite(v.value)) {
    return err({ code: "PARAM_RANGE", message: "result is not a finite number", names: [] });
  }
  return v;
}

export interface ParamDef {
  name: string;
  expr: string;
  min?: number | null;
  max?: number | null;
}

/**
 * Evaluate every parameter in dependency order (docs/08 §3). A cycle returns PARAM_CYCLE naming
 * the loop; a value outside min/max returns PARAM_RANGE naming the parameter.
 */
export function evaluateParams(defs: readonly ParamDef[]): Result<Map<string, number>, ExprError> {
  const byName = new Map(defs.map((d) => [d.name, d]));
  const asts = new Map<string, Ast>();
  for (const d of defs) {
    const p = parse(d.expr);
    if (!p.ok) {
      return err({ ...p.error, message: `${d.name}: ${p.error.message}`, names: [d.name] });
    }
    asts.set(d.name, p.value);
    for (const dep of identifiers(p.value)) {
      if (!byName.has(dep)) {
        return err({
          code: "PARAM_UNKNOWN",
          message: `${d.name} reads unknown parameter "${dep}"`,
          names: [dep, d.name],
        });
      }
    }
  }

  // Iterative DFS topological order; a grey node met again closes a cycle.
  const order: string[] = [];
  const state = new Map<string, 1 | 2>(); // 1 = on stack, 2 = done
  for (const root of byName.keys()) {
    if (state.get(root) === 2) continue;
    const stack: Array<{ name: string; deps: string[]; i: number }> = [];
    const push = (name: string) => {
      state.set(name, 1);
      const ast = asts.get(name);
      stack.push({ name, deps: ast ? [...identifiers(ast)] : [], i: 0 });
    };
    push(root);
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (top.i < top.deps.length) {
        const dep = top.deps[top.i++];
        const s = state.get(dep);
        if (s === 1) {
          const from = stack.findIndex((f) => f.name === dep);
          const loop = stack.slice(from).map((f) => f.name);
          return err({
            code: "PARAM_CYCLE",
            message: `parameters depend on each other: ${[...loop, dep].join(" → ")}`,
            names: loop,
          });
        }
        if (s === undefined) push(dep);
      } else {
        state.set(top.name, 2);
        order.push(top.name);
        stack.pop();
      }
    }
  }

  const env: Record<string, number> = {};
  const out = new Map<string, number>();
  for (const name of order) {
    const ast = asts.get(name);
    const def = byName.get(name);
    if (!ast || !def) continue;
    const v = evaluate(ast, env);
    if (!v.ok) return err({ ...v.error, message: `${name}: ${v.error.message}`, names: [name] });
    if (
      (def.min !== undefined && def.min !== null && v.value < def.min) ||
      (def.max !== undefined && def.max !== null && v.value > def.max)
    ) {
      return err({
        code: "PARAM_RANGE",
        message: `${name} = ${v.value} is outside [${def.min ?? "-∞"}, ${def.max ?? "∞"}]`,
        names: [name],
      });
    }
    env[name] = v.value;
    out.set(name, v.value);
  }
  return ok(out);
}
