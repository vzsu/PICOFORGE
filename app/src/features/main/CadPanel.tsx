// CAD tab of the chat column (docs/16 §5): every B-rep command, searchable, with a form built from
// its schema; the design's parameters, timeline and bodies, all editable. Agents edit the same
// design through cad_* tools; their changes arrive as cad.patch and show here at once.

import { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  type CadBody,
  type CadCommandInfo,
  type CadDesign,
  type CadFeature,
  type CadParam,
  cadStore,
  useCad,
} from "../../live/cad.ts";
import { type Field, type FieldValue, fieldsOf, paramsOf } from "./schemaForm.ts";
import { isRecord } from "../../api.ts";

/** Browse groups: id prefixes, in modelling order. The search covers every command. */
const GROUPS: Array<{ label: string; prefixes: string[] }> = [
  { label: "Sketch", prefixes: ["sketch."] },
  { label: "Solid", prefixes: ["solid."] },
  { label: "Surface", prefixes: ["surface.", "form."] },
  { label: "Sheet", prefixes: ["sheet."] },
  { label: "Construct", prefixes: ["construct."] },
  { label: "Assembly", prefixes: ["component.", "joint.", "assembly.", "motion.", "occurrence."] },
  { label: "Material", prefixes: ["material.", "appearance."] },
  { label: "Inspect", prefixes: ["inspect.", "measure."] },
  { label: "Export", prefixes: ["file.export"] },
];

const ago = (t: number | null, now: number) => {
  if (!t) return "";
  const s = Math.max(0, Math.round((now - t) / 1000));
  return s < 5 ? "just now" : s < 60 ? `${s}s ago` : `${Math.round(s / 60)}m ago`;
};
const actorLabel = (a: string | null) => (!a ? "" : a === "studio" ? "you" : a.replace(/^mcp:/, ""));
const fmt = (v: number | null, d: number) => (v === null ? "—" : v.toFixed(d));

function score(c: CadCommandInfo, words: string[]): number {
  const hay = `${c.id} ${c.label}`.toLowerCase();
  let s = 0;
  for (const w of words) {
    if (!hay.includes(w)) return 0;
    s += c.id.startsWith(w) || c.label.toLowerCase().startsWith(w) ? 3 : c.id.includes(`.${w}`) ? 2 : 1;
  }
  return s;
}

/** A command's answer in one line: what it made or changed, else "Done." */
function summarize(result: unknown): string {
  if (typeof result === "string") return result.slice(0, 300);
  if (!isRecord(result)) return "Done.";
  const r = result;
  const names = (v: unknown) => (Array.isArray(v) ? v.filter((x) => typeof x === "string").join(", ") : "");
  const said = [
    typeof r.name === "string" ? `Feature ${r.name}` : "",
    names(r.created_bodies) && `created ${names(r.created_bodies)}`,
    names(r.changed_bodies) && `changed ${names(r.changed_bodies)}`,
    names(r.removed_bodies) && `removed ${names(r.removed_bodies)}`,
    typeof r.path === "string" ? `wrote ${r.path.split(/[\\/]/).pop()}` : "",
  ].filter(Boolean);
  return said.length ? `${said.join(" · ")}.` : "Done.";
}

/** "8 mm" with value 8 and unit mm needs no second column. */
const sameAsValue = (p: CadParam) =>
  typeof p.value === "number" && p.expression.replace(/\s+/g, " ").trim() === `${p.value} ${p.unit}`.trim();

// ─── Command form ─────────────────────────────────────────────────────────────

function FieldInput({ f, value, onChange }: {
  f: Field;
  value: FieldValue | undefined;
  onChange: (v: FieldValue) => void;
}) {
  const id = `cad-f-${f.name}`;
  const list = /bod(y|ies)$/i.test(f.name)
    ? "cad-dl-bodies"
    : /feature/i.test(f.name)
    ? "cad-dl-features"
    : f.kind === "expr"
    ? "cad-dl-params"
    : undefined;
  const text = typeof value === "string" ? value : "";
  if (f.kind === "enum") {
    return (
      <select id={id} className="pf-cad-input" value={text} onChange={(e) => onChange(e.target.value)}>
        <option value="">{f.required ? "choose…" : "default"}</option>
        {f.options?.map((o) => <option key={o} value={o}>{o}</option>)}
      </select>
    );
  }
  if (f.kind === "bool") {
    return (
      <select id={id} className="pf-cad-input" value={text} onChange={(e) => onChange(e.target.value)}>
        <option value="">default</option>
        <option value="true">yes</option>
        <option value="false">no</option>
      </select>
    );
  }
  if (f.kind === "vector") {
    const parts = Array.isArray(value) ? value : Array.from({ length: f.size ?? 3 }, () => "");
    return (
      <div className="pf-cad-vector">
        {parts.map((p, i) => (
          <input
            key={i}
            className="pf-cad-input readout"
            aria-label={`${f.name} ${"xyzw"[i]}`}
            placeholder={"xyzw"[i]}
            value={p}
            list="cad-dl-params"
            onChange={(e) => onChange(parts.map((q, j) => (j === i ? e.target.value : q)))}
          />
        ))}
      </div>
    );
  }
  if (f.kind === "json") {
    return (
      <textarea
        id={id}
        className="pf-cad-input pf-cad-json readout"
        rows={2}
        placeholder="JSON or a name"
        value={text}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  }
  return (
    <input
      id={id}
      className={`pf-cad-input${f.kind === "text" ? "" : " readout"}`}
      value={text}
      list={list}
      placeholder={f.kind === "list" ? "a, b, c" : f.kind === "expr" ? "20 or w / 2" : ""}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

function CommandForm({ cmd, onClose }: { cmd: CadCommandInfo; onClose: () => void }) {
  const [fields, setFields] = useState<Field[] | null>(null);
  const [values, setValues] = useState<Record<string, FieldValue>>({});
  const [more, setMore] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setFields(null);
    setValues({});
    setProblem(null);
    setResult(null);
    cadStore.schema(cmd.id).then((s) => live && setFields(fieldsOf(s)), () => live && setFields([]));
    return () => {
      live = false;
    };
  }, [cmd.id]);

  const required = fields?.filter((f) => f.required) ?? [];
  const optional = fields?.filter((f) => !f.required) ?? [];

  const run = async () => {
    if (!fields) return;
    const p = paramsOf(fields, values);
    if (!p.ok) {
      setProblem(p.error);
      return;
    }
    setProblem(null);
    setRunning(true);
    const r = await cadStore.call(cmd.id, p.params);
    setRunning(false);
    if (r.ok) setResult(summarize(r.result));
    else if (r.error) setProblem(`${r.error.code} · ${r.error.message}`);
  };

  const row = (f: Field) => (
    <label key={f.name} className="pf-cad-field" title={f.description}>
      <span className="pf-cad-field-name">
        {f.name}
        {f.required && <span className="pf-cad-req" aria-label="required">*</span>}
      </span>
      <FieldInput f={f} value={values[f.name]} onChange={(v) => setValues((o) => ({ ...o, [f.name]: v }))} />
      {f.hint && <span className="pf-cad-hint">{f.hint}</span>}
    </label>
  );

  return (
    <form
      className="pf-cad-form"
      data-testid="cad-form"
      data-command={cmd.id}
      onSubmit={(e) => {
        e.preventDefault();
        void run();
      }}
    >
      <div className="pf-cad-form-head">
        <div>
          <div className="pf-cad-form-title">{cmd.label}</div>
          <div className="readout pf-muted">{cmd.id}</div>
        </div>
        <button type="button" className="pf-cad-x" aria-label="Close" onClick={onClose}>×</button>
      </div>
      {fields === null && <div className="pf-cad-hint">Loading the command's inputs…</div>}
      {fields !== null && fields.length === 0 && <div className="pf-cad-hint">This command takes no inputs.</div>}
      {required.map(row)}
      {optional.length > 0 && (
        <button type="button" className="pf-cad-more readout" aria-expanded={more} onClick={() => setMore((m) => !m)}>
          {more ? "Fewer options" : `More options (${optional.length})`}
        </button>
      )}
      {more && optional.map(row)}
      {problem && <div className="pf-cad-problem" data-testid="cad-form-error">{problem}</div>}
      {result && <pre className="pf-cad-result readout" data-testid="cad-form-result">{result}</pre>}
      <div className="pf-cad-form-bar">
        <button type="submit" className="pf-cad-run" data-testid="cad-run" disabled={running || fields === null}>
          {running ? "Running…" : "Run"}
        </button>
      </div>
    </form>
  );
}

// ─── Design sections ──────────────────────────────────────────────────────────

const ParamRow = memo(function ParamRow({ p }: { p: CadParam }) {
  const [draft, setDraft] = useState(p.expression);
  useEffect(() => setDraft(p.expression), [p.expression]);
  const commit = () => {
    const e = draft.trim();
    if (e && e !== p.expression) void cadStore.call("parameters.change", { name: p.name, expression: e });
    else setDraft(p.expression);
  };
  return (
    <li className="pf-cad-row" data-testid={`cad-param-${p.name}`}>
      <span className="pf-param pf-cad-grow" title={p.comment || undefined}>{p.name}</span>
      <input
        className="pf-cad-inline readout"
        aria-label={`${p.name} expression`}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
          if (e.key === "Escape") setDraft(p.expression);
        }}
      />
      <span className="readout pf-muted pf-cad-val">
        {p.error
          ? <span className="pf-fail" title={p.error}>✗</span>
          : typeof p.value === "number" && !sameAsValue(p)
          ? `${+p.value.toFixed(4)} ${p.unit}`
          : ""}
      </span>
    </li>
  );
});

function AddParam() {
  const [name, setName] = useState("");
  const [expr, setExpr] = useState("");
  const add = async () => {
    if (!name.trim() || !expr.trim()) return;
    const r = await cadStore.call("parameters.add", { name: name.trim(), expression: expr.trim() });
    if (r.ok) {
      setName("");
      setExpr("");
    }
  };
  return (
    <li className="pf-cad-row">
      <input className="pf-cad-inline pf-cad-grow" placeholder="name" aria-label="New parameter name" value={name} onChange={(e) => setName(e.target.value)} />
      <input
        className="pf-cad-inline readout"
        placeholder="20 mm"
        aria-label="New parameter expression"
        value={expr}
        onChange={(e) => setExpr(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && void add()}
      />
      <button type="button" className="pf-cad-act" data-testid="cad-param-add" onClick={() => void add()}>Add</button>
    </li>
  );
}

/** Edit a feature: its named inputs (timeline.inspect) changed in place, rebuilt once. */
function FeatureEditor({ f, onDone }: { f: CadFeature; onDone: () => void }) {
  const [inputs, setInputs] = useState<Array<{ label: string; param: string; expression: string; unit: string }> | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [def, setDef] = useState("");
  const [defOpen, setDefOpen] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    void cadStore.read("timeline.inspect", { feature: f.id }).then((r) => {
      const j = isRecord(r.result) ? r.result : null;
      const list: unknown[] = j && Array.isArray(j.inputs) ? j.inputs : [];
      setInputs(list.flatMap((x) =>
        isRecord(x) && typeof x.param === "string"
          ? [{
            label: String(x.label ?? ""),
            param: x.param,
            expression: String(x.expression ?? ""),
            unit: String(x.unit ?? ""),
          }]
          : []
      ));
      setDef(j?.definition ? JSON.stringify(j.definition, null, 1) : "");
    });
  }, [f.id]);

  const apply = async () => {
    setProblem(null);
    const changes = Object.fromEntries(
      Object.entries(draft).filter(([k, v]) => v.trim() && v.trim() !== inputs?.find((i) => i.param === k)?.expression),
    );
    if (Object.keys(changes).length) {
      const r = await cadStore.call("parameters.change", { changes });
      if (!r.ok) return setProblem(r.error ? `${r.error.code} · ${r.error.message}` : "Not applied.");
    }
    onDone();
  };

  const applyDefinition = async () => {
    let set: unknown;
    try {
      set = JSON.parse(def);
    } catch {
      return setProblem("The definition is not valid JSON.");
    }
    const r = await cadStore.call("timeline.edit", { feature: f.id, set });
    if (!r.ok) setProblem(r.error ? `${r.error.code} · ${r.error.message}` : "Not applied.");
    else onDone();
  };

  return (
    <div className="pf-cad-editor" data-testid={`cad-feature-editor-${f.id}`}>
      {inputs === null && <div className="pf-cad-hint">Reading the feature…</div>}
      {inputs?.length === 0 && <div className="pf-cad-hint">No named inputs; edit the definition below.</div>}
      {inputs?.map((i) => (
        <label key={i.param} className="pf-cad-field">
          <span className="pf-cad-field-name">{i.label || i.param}</span>
          <input
            className="pf-cad-input readout"
            defaultValue={i.expression}
            list="cad-dl-params"
            onChange={(e) => setDraft((d) => ({ ...d, [i.param]: e.target.value }))}
          />
        </label>
      ))}
      <button type="button" className="pf-cad-more readout" aria-expanded={defOpen} onClick={() => setDefOpen((o) => !o)}>
        {defOpen ? "Hide definition" : "Definition (JSON)"}
      </button>
      {defOpen && (
        <>
          <textarea className="pf-cad-input pf-cad-json readout" rows={8} value={def} onChange={(e) => setDef(e.target.value)} />
          <button type="button" className="pf-cad-act" onClick={() => void applyDefinition()}>Apply definition</button>
        </>
      )}
      {problem && <div className="pf-cad-problem">{problem}</div>}
      <div className="pf-cad-form-bar">
        <button type="button" className="pf-cad-act" onClick={onDone}>Cancel</button>
        <button type="button" className="pf-cad-run" onClick={() => void apply()}>Apply</button>
      </div>
    </div>
  );
}

function FeatureRow({ f }: { f: CadFeature }) {
  const [editing, setEditing] = useState(false);
  const [confirm, setConfirm] = useState(false);
  return (
    <li className="pf-cad-feature" data-testid={`cad-feature-${f.id}`}>
      <div className={`pf-cad-row${f.suppressed || f.rolledBack ? " is-off" : ""}`}>
        <span className="readout pf-muted pf-cad-idx">{f.id}</span>
        <span className={`pf-param pf-cad-grow${f.suppressed ? " is-suppressed" : ""}`}>{f.name}</span>
        {f.error && <span className="pf-fail readout" title={f.error}>✗</span>}
        {f.warning && <span className="pf-cad-warn readout" title={f.warning}>!</span>}
        <span className="pf-chip pf-cad-type">{f.type.replace(/Feature$/, "")}</span>
        <span className="pf-cad-actions">
          <button type="button" className="pf-cad-act" onClick={() => setEditing((e) => !e)}>Edit</button>
          <button
            type="button"
            className="pf-cad-act"
            onClick={() => void cadStore.call("timeline.suppress", { feature: f.id, suppressed: !f.suppressed })}
          >
            {f.suppressed ? "Resume" : "Suppress"}
          </button>
          <button type="button" className="pf-cad-act" title="Roll the history marker to after this feature" onClick={() => void cadStore.call("timeline.roll_to", { feature: f.id })}>
            Roll here
          </button>
          <button
            type="button"
            className={`pf-cad-act${confirm ? " is-danger" : ""}`}
            onBlur={() => setConfirm(false)}
            onClick={() => {
              if (!confirm) return setConfirm(true);
              setConfirm(false);
              void cadStore.call("timeline.delete", { feature: f.id });
            }}
          >
            {confirm ? "Delete?" : "Delete"}
          </button>
        </span>
      </div>
      {editing && <FeatureEditor f={f} onDone={() => setEditing(false)} />}
    </li>
  );
}

function BodyRow({ b, materials }: { b: CadBody; materials: string[] }) {
  return (
    <li className={`pf-cad-row${b.visible ? "" : " is-off"}`} data-testid={`cad-body-${b.name}`}>
      <button
        type="button"
        className="pf-cad-act pf-cad-eye"
        aria-pressed={b.visible}
        aria-label={b.visible ? `Hide ${b.name}` : `Show ${b.name}`}
        onClick={() => void cadStore.setBodyVisible(b.name, !b.visible)}
      >
        {b.visible ? "Hide" : "Show"}
      </button>
      <span className="pf-param pf-cad-grow">
        {b.name}
        {b.closed === false && <span className="pf-cad-warn readout" title="Open body: not a closed solid"> open</span>}
      </span>
      <select
        className="pf-cad-inline pf-cad-mat"
        aria-label={`${b.name} material`}
        value={b.material ?? ""}
        onChange={(e) => e.target.value && void cadStore.call("material.assign", { bodies: [b.name], material: e.target.value })}
      >
        <option value="">no material</option>
        {[...new Set([...(b.material ? [b.material] : []), ...materials])].map((m) => <option key={m} value={m}>{m}</option>)}
      </select>
      <span className="readout pf-cad-val">{fmt(b.massG, 1)} g</span>
      <span className="readout pf-muted pf-cad-val">{fmt(b.volumeCm3, 2)} cm³</span>
    </li>
  );
}

const DesignSections = memo(function DesignSections({ design }: { design: CadDesign }) {
  const [materials, setMaterials] = useState<string[]>([]);
  useEffect(() => {
    void cadStore.read("material.list", {}).then((r) => {
      const j = r.result;
      const list: unknown[] = Array.isArray(j) ? j : isRecord(j) && Array.isArray(j.materials) ? j.materials : [];
      setMaterials(list.flatMap((m) => (typeof m === "string" ? [m] : isRecord(m) && typeof m.name === "string" ? [m.name] : [])));
    });
  }, []);
  const rolled = design.timeline.some((t) => t.rolledBack);
  return (
    <>
      <div className="pf-cad-section-head">
        <span className="micro-label">Parameters</span>
        <span className="readout pf-muted">{design.params.length}</span>
      </div>
      <ul className="pf-group pf-cad-list" data-testid="cad-params">
        {design.params.map((p) => <ParamRow key={p.name} p={p} />)}
        <AddParam />
      </ul>

      <div className="pf-cad-section-head">
        <span className="micro-label">Timeline</span>
        {rolled
          ? <button type="button" className="pf-cad-act" onClick={() => void cadStore.call("timeline.roll_to_end", {})}>Roll to end</button>
          : <span className="readout pf-muted">{design.timeline.length}</span>}
      </div>
      {design.timeline.length === 0
        ? <div className="pf-cad-empty">No features yet. Run a command above, or ask the agent below.</div>
        : (
          <ul className="pf-group pf-cad-list" data-testid="cad-timeline">
            {design.timeline.map((f) => <FeatureRow key={f.id} f={f} />)}
          </ul>
        )}

      <div className="pf-cad-section-head">
        <span className="micro-label">Bodies</span>
        <span className="readout pf-muted">
          {fmt(design.bodies.reduce((a, b) => a + (b.massG ?? 0), 0), 1)} g total
        </span>
      </div>
      {design.bodies.length === 0
        ? <div className="pf-cad-empty">No bodies.</div>
        : (
          <ul className="pf-group pf-cad-list" data-testid="cad-bodies">
            {design.bodies.map((b) => <BodyRow key={b.name} b={b} materials={materials} />)}
          </ul>
        )}

      <datalist id="cad-dl-bodies">{design.bodies.map((b) => <option key={b.name} value={b.name} />)}</datalist>
      <datalist id="cad-dl-features">{design.timeline.map((t) => <option key={t.id} value={t.name} />)}</datalist>
      <datalist id="cad-dl-params">{design.params.map((p) => <option key={p.name} value={p.name} />)}</datalist>
    </>
  );
});

// ─── Panel ────────────────────────────────────────────────────────────────────

export function CadPanel({ live }: { live: boolean }) {
  const cad = useCad();
  const [query, setQuery] = useState("");
  const [group, setGroup] = useState<string | null>(null);
  const [commands, setCommands] = useState<CadCommandInfo[] | null>(null);
  const [open, setOpen] = useState<CadCommandInfo | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (live) cadStore.start();
  }, [live]);
  useEffect(() => {
    if (cad.enabled) void cadStore.commands().then(setCommands, () => setCommands([]));
  }, [cad.enabled]);
  // "2s ago" stays true without re-rendering on every frame: a slow tick only while it matters
  useEffect(() => {
    if (!cad.lastAt) return;
    const t = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(t);
  }, [cad.lastAt]);

  const results = useMemo(() => {
    if (!commands) return [];
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const g = GROUPS.find((x) => x.label === group);
    const pool = g ? commands.filter((c) => g.prefixes.some((p) => c.id.startsWith(p))) : commands;
    if (!words.length) return g ? pool.slice(0, 60) : [];
    return pool.map((c) => ({ c, s: score(c, words) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s).slice(0, 40)
      .map((x) => x.c);
  }, [commands, query, group]);

  if (!live) return <div className="pf-cad-empty" data-testid="cad-off">The CAD panel works in the live studio (opened by the server).</div>;
  if (cad.enabled === false) {
    return (
      <div className="pf-cad-empty" data-testid="cad-off">
        The B-rep CAD engine is not installed on this machine. Put the SolidCraft CLI in
        <span className="readout"> ~/PicoForge/vendor/solidcraft/&lt;version&gt;/</span> and restart PicoForge.
      </div>
    );
  }
  if (cad.enabled === null || !cad.projectId) return <div className="pf-cad-empty">Connecting to the CAD engine…</div>;

  const d = cad.design;
  return (
    <div className="pf-cad" data-testid="cad-panel">
      <div className="pf-cad-head">
        <span className="micro-label">B-rep CAD</span>
        {d && <span className="pf-chip readout" data-testid="cad-revision">rev {d.revision}</span>}
        <span className="pf-cad-head-actions">
          <button type="button" className="pf-cad-act" data-testid="cad-undo" disabled={!d || d.undo === 0 || !!cad.busy} onClick={() => void cadStore.undo()} title="Undo the last CAD change (anyone's)">
            Undo
          </button>
          <button type="button" className="pf-cad-act" data-testid="cad-redo" disabled={!d || d.redo === 0 || !!cad.busy} onClick={() => void cadStore.redo()}>
            Redo
          </button>
          <button type="button" className="pf-cad-act" disabled={!d || !!cad.busy} onClick={() => void cadStore.saveVersion()} title="Keep a numbered copy of the design">
            Save version
          </button>
        </span>
      </div>
      <div className="pf-cad-status readout" data-testid="cad-status" role="status" aria-live="polite">
        {cad.busy
          ? (
            <>
              <span className="pf-status-dot" /> Running {cad.busy}
            </>
          )
          : cad.lastActor
          ? `Changed by ${actorLabel(cad.lastActor)} · ${ago(cad.lastAt, now)}`
          : cad.loading
          ? "Opening the design…"
          : d
          ? `${d.timeline.length} features · ${d.bodies.length} bodies`
          : "No B-rep design in this project yet: the first command starts one."}
      </div>
      {cad.error && (
        <div className="pf-cad-problem pf-cad-banner" data-testid="cad-error" role="alert">
          <span>
            <span className="readout">{cad.error.code}</span> · {cad.error.message}
          </span>
          <button type="button" className="pf-cad-x" aria-label="Dismiss" onClick={() => cadStore.dismissError()}>×</button>
        </div>
      )}

      <div className="pf-cad-searchbar">
        <input
        ref={searchRef}
        className="pf-cad-search"
        data-testid="cad-search"
        type="search"
        placeholder={commands ? `Search ${commands.length} CAD commands: fillet, sketch circle, shell…` : "Loading commands…"}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        aria-label="Search CAD commands"
        />
      </div>
      <div className="pf-cad-groups" role="toolbar" aria-label="Command groups">
        {GROUPS.map((g) => (
          <button
            key={g.label}
            type="button"
            className={`pf-mode${group === g.label ? " is-on" : ""}`}
            aria-pressed={group === g.label}
            onClick={() => setGroup((x) => (x === g.label ? null : g.label))}
          >
            {g.label.toUpperCase()}
          </button>
        ))}
      </div>
      {results.length > 0 && (
        <ul className="pf-group pf-cad-list pf-cad-results" data-testid="cad-results">
          {results.map((c) => (
            <li key={c.id}>
              <button
                type="button"
                className={`pf-cad-row pf-cad-cmd${open?.id === c.id ? " is-on" : ""}`}
                data-testid={`cad-cmd-${c.id}`}
                title={c.params}
                onClick={() => setOpen(c)}
              >
                <span className="pf-param pf-cad-grow">{c.label}</span>
                <span className="readout pf-muted">{c.id}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {open && <CommandForm cmd={open} onClose={() => setOpen(null)} />}

      {d && <DesignSections design={d} />}
    </div>
  );
}
