// CAD-FORM-01..03 (docs/16 §5): the CAD panel builds a form from any command's input schema and
// turns the typed text back into params the engine accepts.
import { assert, assertEquals } from "jsr:@std/assert@^1.0.0";
import { join } from "jsr:@std/path@^1.0.0";
import { exprValue, fieldsOf, paramsOf } from "../../app/src/features/main/schemaForm.ts";

// The shapes SolidCraft uses (solid.box, solid.fillet, parameters.add, material.assign)
const LENGTH = {
  anyOf: [{ type: "number" }, { type: "string", minLength: 1 }],
  description: 'A length: a number in the design\'s length unit, or an expression such as "w / 2".',
};
const BOX = {
  $defs: {
    LengthExpr: LENGTH,
    Operation: {
      enum: ["new", "join", "cut", "intersect"],
      description: "How the feature combines.",
    },
    Point3: { type: "array", items: { $ref: "#/$defs/LengthExpr" }, minItems: 3, maxItems: 3 },
  },
  type: "object",
  additionalProperties: false,
  properties: {
    corner: {
      anyOf: [{ $ref: "#/$defs/Point3" }, { type: "null" }],
      description: "Corner [x,y,z].",
    },
    length: { $ref: "#/$defs/LengthExpr" },
    width: { $ref: "#/$defs/LengthExpr" },
    height: { $ref: "#/$defs/LengthExpr" },
    operation: { anyOf: [{ $ref: "#/$defs/Operation" }, { type: "null" }] },
    name: { type: ["string", "null"], description: "Feature name. Shown in the timeline." },
    touching: { type: "boolean" },
    targets: { type: "array", items: { type: "string" } },
    options: { type: "object" },
  },
  required: ["length", "width", "height"],
};

Deno.test("CAD-FORM-01 schema → fields: required first; expr, enum, vector, bool, list, json", () => {
  const f = fieldsOf(BOX);
  assertEquals(f.map((x) => x.name), [
    "length",
    "width",
    "height",
    "corner",
    "operation",
    "name",
    "touching",
    "targets",
    "options",
  ]);
  const by = Object.fromEntries(f.map((x) => [x.name, x]));
  assertEquals(by.length.kind, "expr");
  assert(by.length.required && !by.corner.required);
  assertEquals(
    by.length.hint,
    'A length: a number in the design\'s length unit, or an expression such as "w / 2".',
  );
  assertEquals([by.corner.kind, by.corner.size], ["vector", 3]);
  assertEquals([by.operation.kind, by.operation.options], ["enum", [
    "new",
    "join",
    "cut",
    "intersect",
  ]]);
  assertEquals(by.name.kind, "text");
  assertEquals(by.touching.kind, "bool");
  assertEquals([by.targets.kind, by.targets.itemKind], ["list", "text"]);
  assertEquals(by.options.kind, "json");
});

Deno.test("CAD-FORM-02 fields → params: numbers stay numbers, expressions stay text, empties are left out", () => {
  const f = fieldsOf(BOX);
  const r = paramsOf(f, {
    length: "w",
    width: "10",
    height: " 5.5 ",
    corner: ["0", "-2", "h / 2"],
    operation: "cut",
    name: "",
    touching: "true",
    targets: "Plate, Lid",
    options: '{"a": 1}',
  });
  assert(r.ok, !r.ok ? r.error : "");
  assertEquals(r.params, {
    length: "w",
    width: 10,
    height: 5.5,
    corner: [0, -2, "h / 2"],
    operation: "cut",
    touching: true,
    targets: ["Plate", "Lid"],
    options: { a: 1 },
  });
  const missing = paramsOf(f, { length: "10", width: "", height: "3" });
  assertEquals(missing.ok ? "" : missing.error, "width is required");
  const partial = paramsOf(f, { length: "1", width: "1", height: "1", corner: ["1", "", ""] });
  assertEquals(partial.ok ? "" : partial.error, "corner: fill every component");
  assertEquals([exprValue("1e3"), exprValue("-.5"), exprValue("30 mm"), exprValue("2*w")], [
    1000,
    -0.5,
    "30 mm",
    "2*w",
  ]);
});

const home = Deno.env.get("USERPROFILE") ?? Deno.env.get("HOME") ?? "";
async function realCommands(): Promise<Array<{ id: string; input?: unknown }> | null> {
  const root = join(home, "PicoForge", "vendor", "solidcraft");
  try {
    for await (const v of Deno.readDir(root)) {
      const cli = join(
        root,
        v.name,
        Deno.build.os === "windows" ? "solidcraft-cli.exe" : "solidcraft-cli",
      );
      const out = await new Deno.Command(cli, {
        args: ["commands", "--schemas"],
        stdout: "piped",
        stderr: "null",
      }).output();
      if (out.success) return JSON.parse(new TextDecoder().decode(out.stdout));
    }
  } catch { /* not vendored */ }
  return null;
}

Deno.test("CAD-FORM-03 every real SolidCraft command yields a form (skipped without the CLI)", async () => {
  const cmds = await realCommands();
  if (!cmds) return;
  let fields = 0;
  for (const c of cmds) {
    const f = fieldsOf(c.input ?? {});
    fields += f.length;
    for (const x of f) assert(x.name && x.kind, `${c.id}.${x.name}`);
  }
  assert(fields > 2000, `${fields} fields`);
  const box = fieldsOf(cmds.find((c) => c.id === "solid.box")?.input);
  const by = Object.fromEntries(box.map((x) => [x.name, x]));
  assertEquals([by.length?.kind, by.length?.required], ["expr", true]);
  const fillet = fieldsOf(cmds.find((c) => c.id === "solid.fillet")?.input);
  assert(
    fillet.some((x) => x.name === "radius" && x.required),
    JSON.stringify(fillet.map((x) => x.name)),
  );
});
