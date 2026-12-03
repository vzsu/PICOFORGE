// app/src/features/main/schemaForm.ts — a CAD command's JSON input schema as form fields, and the
// fields' text back as the command's params. Pure (tested in scripts/tests/cadForm.test.ts).
// SolidCraft schemas use $defs/$ref, anyOf for "number or expression" and similar unions; anything
// this does not recognise becomes a JSON field, so every command stays runnable from the panel.

export type FieldKind = "expr" | "number" | "text" | "enum" | "bool" | "vector" | "list" | "json";

export interface Field {
  name: string;
  kind: FieldKind;
  required: boolean;
  /** First sentence of the description (the full text goes in the tooltip). */
  hint: string;
  description: string;
  options?: string[];
  /** vector: number of components ([x,y] or [x,y,z]). */
  size?: number;
  /** list: what each comma-separated item is. */
  itemKind?: "expr" | "number" | "text";
}

/** Form state per field: text, or one text per vector component. Booleans are "", "true", "false". */
export type FieldValue = string | string[];

type Schema = Record<string, unknown>;
const isObj = (v: unknown): v is Schema => typeof v === "object" && v !== null && !Array.isArray(v);

function deref(s: unknown, defs: Schema, depth = 0): Schema {
  if (!isObj(s)) return {};
  if (typeof s.$ref === "string" && depth < 8) {
    const name = s.$ref.replace(/^#\/(\$defs|definitions)\//, "");
    const target = deref(defs[name], defs, depth + 1);
    return {
      ...target,
      ...(typeof s.description === "string" ? { description: s.description } : {}),
    };
  }
  return s;
}

type Shape = Pick<Field, "kind" | "options" | "size" | "itemKind">;

function classify(raw: unknown, defs: Schema, depth = 0): Shape {
  const s = deref(raw, defs);
  if (depth > 6) return { kind: "json" };
  if (Array.isArray(s.enum)) {
    const options = s.enum.filter((x): x is string => typeof x === "string");
    if (options.length) return { kind: "enum", options };
  }
  if (typeof s.const === "string") return { kind: "enum", options: [s.const] };
  const variants = (Array.isArray(s.anyOf) ? s.anyOf : Array.isArray(s.oneOf) ? s.oneOf : null)
    ?.map((v) => deref(v, defs)).filter((v) => v.type !== "null");
  if (variants && variants.length) {
    const shapes = variants.map((v) => classify(v, defs, depth + 1));
    if (shapes.every((x) => x.kind === "enum")) {
      return { kind: "enum", options: [...new Set(shapes.flatMap((x) => x.options ?? []))] };
    }
    const has = (k: FieldKind) => shapes.find((x) => x.kind === k);
    const vector = has("vector");
    if (vector) return vector;
    const list = has("list");
    if (list && (has("text") || has("expr"))) return list; // "name or [names]"
    if ((has("number") || has("expr")) && (has("text") || has("expr"))) return { kind: "expr" };
    return shapes[0];
  }
  const types = Array.isArray(s.type) ? s.type.filter((t) => t !== "null") : [s.type];
  if (types.includes("number") && types.includes("string")) return { kind: "expr" };
  switch (types[0]) {
    case "number":
    case "integer":
      return { kind: "number" };
    case "string":
      return { kind: "text" };
    case "boolean":
      return { kind: "bool" };
    case "array": {
      const item = classify(s.items, defs, depth + 1);
      const min = typeof s.minItems === "number" ? s.minItems : null;
      const max = typeof s.maxItems === "number" ? s.maxItems : null;
      if (
        (item.kind === "number" || item.kind === "expr") && min !== null && min === max &&
        min >= 2 && min <= 4
      ) {
        return { kind: "vector", size: min };
      }
      if (item.kind === "number" || item.kind === "expr" || item.kind === "text") {
        return { kind: "list", itemKind: item.kind };
      }
      return { kind: "json" };
    }
    default:
      return { kind: "json" };
  }
}

const firstSentence = (d: string) => {
  const t = d.replace(/\s+/g, " ").trim();
  // a sentence ends at ". " (not at ":" or ";", which SolidCraft uses inside its first sentence)
  const m = /^(.{1,160}?\.)(\s|$)/.exec(t);
  return m ? m[1] : t.length > 160 ? `${t.slice(0, 159)}…` : t;
};

/** The command's fields, required ones first, each in schema order. */
export function fieldsOf(input: unknown): Field[] {
  const root = isObj(input) ? input : {};
  const defs = isObj(root.$defs) ? root.$defs : isObj(root.definitions) ? root.definitions : {};
  const s = deref(root, defs);
  const props = isObj(s.properties) ? s.properties : {};
  const required = new Set(
    Array.isArray(s.required) ? s.required.filter((x): x is string => typeof x === "string") : [],
  );
  const fields = Object.entries(props).map(([name, p]): Field => {
    const description = String(deref(p, defs).description ?? (isObj(p) ? p.description ?? "" : ""));
    return {
      name,
      required: required.has(name),
      description,
      hint: firstSentence(description),
      ...classify(p, defs),
    };
  });
  return [...fields.filter((f) => f.required), ...fields.filter((f) => !f.required)];
}

const NUMBER = /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/;

/** A number when the text is one, else the text itself (an expression such as "w / 2" or "30 mm"). */
export function exprValue(t: string): number | string {
  const v = t.trim();
  return NUMBER.test(v) ? Number(v) : v;
}

/** The form's values as the command's params, or the first problem in words. */
export function paramsOf(
  fields: readonly Field[],
  values: Readonly<Record<string, FieldValue>>,
): { ok: true; params: Record<string, unknown> } | { ok: false; error: string } {
  const params: Record<string, unknown> = {};
  for (const f of fields) {
    const v = values[f.name];
    const parts = Array.isArray(v) ? v.map((x) => x.trim()) : null;
    const text = typeof v === "string" ? v.trim() : "";
    const empty = parts ? parts.every((x) => x === "") : text === "";
    if (empty) {
      if (f.required) return { ok: false, error: `${f.name} is required` };
      continue;
    }
    switch (f.kind) {
      case "expr":
        params[f.name] = exprValue(text);
        break;
      case "number": {
        if (!NUMBER.test(text)) return { ok: false, error: `${f.name}: a number` };
        params[f.name] = Number(text);
        break;
      }
      case "text":
      case "enum":
        params[f.name] = text;
        break;
      case "bool":
        params[f.name] = text === "true";
        break;
      case "vector": {
        const xs = parts ?? text.split(",").map((x) => x.trim());
        if (xs.some((x) => x === "")) {
          return { ok: false, error: `${f.name}: fill every component` };
        }
        params[f.name] = xs.map(exprValue);
        break;
      }
      case "list": {
        const items = text.split(",").map((x) => x.trim()).filter(Boolean);
        params[f.name] = items.map((x) => (f.itemKind === "text" ? x : exprValue(x)));
        break;
      }
      case "json": {
        try {
          params[f.name] = JSON.parse(text);
        } catch {
          params[f.name] = text; // a plain word (a body or feature name) is fine as text
        }
        break;
      }
    }
  }
  return { ok: true, params };
}
