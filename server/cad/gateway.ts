// server/cad/gateway.ts — the one door to the B-rep engine (docs/16 §3, rules R1–R11)
// The window's CAD panel, the in-app agent and external MCP agents all call these functions: the
// same policy, queue, conflict check, saving, view meshes, audit and live patch for everyone.

import { join } from "jsr:@std/path@^1.0.0";
import { z } from "zod";
import type { ServerFrame } from "../domain/events.ts";
import { CadRpcError } from "./client.ts";
import { auditPath, cadDir, designPath, longPath, versionsDir } from "./paths.ts";
import { type CadActor, isReadOnly, refusedReason, scopePaths } from "./policy.ts";
import type { CadSession, CadSessions } from "./sessions.ts";
import { lodPath, prepareViewMeshes } from "../http/viewMesh.ts";
import { fileUrl } from "../http/geometry.ts";
import { makeLogger } from "../log.ts";

const log = makeLogger("cad.gateway");

/** R8: mutating calls per minute per project. */
export const CAD_CALLS_PER_MINUTE = 60;
const VIEW_BUDGET = 300_000;

export type CadErrorCode =
  | "CAD_OFF"
  | "CAD_DOWN"
  | "FORBIDDEN"
  | "OUT_OF_SCOPE"
  | "STALE_REV"
  | "RATE_LIMIT"
  | "CAD_ERROR"
  | "TIMEOUT"
  | "INVALID_INPUT";

export class CadError extends Error {
  constructor(readonly code: CadErrorCode, message: string, readonly detail?: unknown) {
    super(message);
  }
}

// ─── The design state the window and agents see ──────────────────────────────────────────────────

const Feature = z.object({
  id: z.number(),
  name: z.string(),
  type: z.string(),
  suppressed: z.boolean().default(false),
  rolled_back: z.boolean().default(false),
  error: z.string().nullable().default(null),
  warning: z.string().nullable().default(null),
}).passthrough();

const Param = z.object({ name: z.string() }).passthrough();

const Body = z.object({
  name: z.string(),
  visible: z.boolean().default(true),
  volume_mm3: z.number().optional(),
  mass_g: z.number().optional(),
  material: z.string().optional(),
  closed: z.boolean().optional(),
}).passthrough();

const Inspect = z.object({
  revision: z.number(),
  name: z.string().optional(),
  dirty: z.boolean().optional(),
  undo: z.number().default(0),
  redo: z.number().default(0),
  timeline: z.array(Feature).default([]),
  params: z.array(Param).default([]),
  bodies: z.array(Body).default([]),
}).passthrough();

export interface CadBodyView {
  name: string;
  /** Hidden bodies stay listed (so they can be shown again); only visible ones get a view mesh. */
  visible: boolean;
  material: string | null;
  massG: number | null;
  volumeCm3: number | null;
  closed: boolean | null;
  /** Simplified viewport mesh (PFM2), null while not exported. */
  viewUrl: string | null;
}

export interface CadState {
  projectId: string;
  revision: number;
  undo: number;
  redo: number;
  timeline: Array<z.infer<typeof Feature>>;
  params: Array<Record<string, unknown>>;
  bodies: CadBodyView[];
}

export interface CadDeps {
  sessions: CadSessions | null;
  dataDir: string;
  /** Frame to every open window (the CAD panel and viewport follow cad.patch). */
  emitAll: (frame: ServerFrame) => void;
}

const safeName = (s: string) => s.replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 48) || "body";

export class CadGateway {
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly recent = new Map<string, number[]>();
  /** What the current view files show: revision + the visible bodies (hiding does not bump it). */
  private readonly lastRevision = new Map<string, string>();
  private readonly views = new Map<string, Map<string, string>>(); // project → body → view file stem
  /** The session each project's views belong to: a new session (restart) starts a new epoch. */
  private readonly epochs = new Map<string, { session: CadSession; epoch: string }>();

  constructor(private readonly deps: CadDeps) {}

  get enabled(): boolean {
    return this.deps.sessions !== null;
  }

  private async session(projectId: string): Promise<CadSession> {
    const all = this.deps.sessions;
    if (!all) throw new CadError("CAD_OFF", "The B-rep CAD engine is not installed (docs/16 §2).");
    const s = await all.get(projectId);
    const known = this.epochs.get(projectId);
    if (!known || known.session !== s) {
      // a new engine process may count revisions from the start again: views are rebuilt and
      // named for this epoch, so neither our cache nor the browser's shows an old mesh
      this.epochs.set(projectId, { session: s, epoch: Date.now().toString(36) });
      this.forget(projectId);
    }
    return s;
  }

  private forget(projectId: string): void {
    this.views.delete(projectId);
    this.lastRevision.delete(projectId);
  }

  /** R4: one mutating call at a time per project (FIFO). */
  private queued<T>(projectId: string, job: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(projectId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(job);
    this.queues.set(projectId, next.catch(() => {}));
    return next;
  }

  private rate(projectId: string): void {
    const now = Date.now();
    const list = (this.recent.get(projectId) ?? []).filter((t) => now - t < 60_000);
    if (list.length >= CAD_CALLS_PER_MINUTE) {
      throw new CadError(
        "RATE_LIMIT",
        `More than ${CAD_CALLS_PER_MINUTE} CAD edits in a minute on this project.`,
        {
          options: ["Wait a minute", "Group steps in one cad_batch call"],
        },
      );
    }
    list.push(now);
    this.recent.set(projectId, list);
  }

  private async tool(projectId: string, name: string, args: Record<string, unknown>) {
    const s = await this.session(projectId);
    try {
      return await s.client.callTool(name, args);
    } catch (e) {
      if (e instanceof CadRpcError) {
        // CAD_RPC: the engine answered but refused the call (bad arguments); the rest: no answer
        throw new CadError(
          e.code === "TIMEOUT" ? "TIMEOUT" : e.code === "CAD_RPC" ? "CAD_ERROR" : "CAD_DOWN",
          e.message,
        );
      }
      throw e;
    }
  }

  /** The design as the window and agents see it (no viewport export). */
  async inspect(projectId: string, measure = true): Promise<CadState> {
    const r = await this.tool(projectId, "inspect_design", {
      measure: false,
      sketches: false,
      timeline: "summary",
    });
    const d = Inspect.safeParse(r.json);
    if (!r.ok || !d.success) throw new CadError("CAD_ERROR", r.text.slice(0, 400));
    // inspect_design leaves out mass and material; `measure` has them (with each body's own density)
    const measured = new Map<string, z.infer<typeof Body>>();
    if (measure && d.data.bodies.length > 0) {
      const m = await this.tool(projectId, "measure", {});
      const list = z.object({ bodies: z.array(Body).default([]) }).safeParse(m.json);
      if (m.ok && list.success) { for (const b of list.data.bodies) measured.set(b.name, b); }
    }
    const views = this.views.get(projectId) ?? new Map<string, string>();
    const dir = cadDir(this.deps.dataDir, projectId);
    const root = longPath(this.deps.dataDir); // dir is long-form too, so /files URLs resolve
    const viewUrl = (stem: string | undefined) => {
      if (!stem) return null;
      const p = lodPath(dir, stem);
      try {
        return Deno.statSync(p).isFile ? fileUrl(root, p) : null;
      } catch {
        return null;
      }
    };
    return {
      projectId,
      revision: d.data.revision,
      undo: d.data.undo,
      redo: d.data.redo,
      timeline: d.data.timeline,
      params: d.data.params,
      bodies: d.data.bodies.slice(0, 256).map((seen) => {
        // measured numbers, but visibility from inspect_design (measure has no `visible`: its
        // schema default would show a hidden body again)
        const b = { ...measured.get(seen.name), ...seen };
        return {
          name: b.name,
          material: b.material ?? null,
          massG: b.mass_g ?? null,
          volumeCm3: b.volume_mm3 !== undefined ? b.volume_mm3 / 1000 : null,
          closed: b.closed ?? null,
          visible: b.visible,
          viewUrl: b.visible ? viewUrl(views.get(b.name)) : null,
        };
      }),
    };
  }

  private async checkRevision(projectId: string, baseRevision: number | undefined): Promise<void> {
    if (baseRevision === undefined) return;
    const now = await this.inspect(projectId, false);
    if (now.revision !== baseRevision) {
      throw new CadError(
        "STALE_REV",
        `The design changed since revision ${baseRevision} (now ${now.revision}).`,
        {
          current: { revision: now.revision, timeline: now.timeline, params: now.params },
        },
      );
    }
  }

  private gate(command: string, params: unknown, actor: CadActor, projectId: string): unknown {
    const refused = refusedReason(command, actor);
    if (refused) throw new CadError("FORBIDDEN", refused);
    const scoped = scopePaths(params, cadDir(this.deps.dataDir, projectId));
    if (!scoped.ok) throw new CadError("OUT_OF_SCOPE", scoped.error);
    return scoped.params;
  }

  private async audit(projectId: string, actor: string, command: string, ok: boolean, ms: number) {
    try {
      await Deno.mkdir(cadDir(this.deps.dataDir, projectId), { recursive: true });
      await Deno.writeTextFile(
        auditPath(this.deps.dataDir, projectId),
        JSON.stringify({ t: Date.now(), actor, command, ok, ms: Math.round(ms) }) + "\n",
        { append: true },
      );
    } catch { /* audit is best effort */ }
  }

  /**
   * R10/R11: after a change, save the design, export each visible body, simplify the view meshes
   * once, and tell every window. Nothing happens when the revision did not move.
   */
  private async afterChange(projectId: string, actor: string, save = true): Promise<CadState> {
    const state = await this.inspect(projectId, true);
    const visible = state.bodies.filter((b) => b.visible).map((b) => b.name);
    const shownKey = `${state.revision}|${JSON.stringify(visible)}`;
    if (this.lastRevision.get(projectId) === shownKey) return state;
    const dataDir = this.deps.dataDir;
    const dir = cadDir(dataDir, projectId);
    const epoch = this.epochs.get(projectId)?.epoch ?? "0";
    if (save) {
      await this.tool(projectId, "call_command", {
        id: "file.save",
        params: { path: designPath(dataDir, projectId).replaceAll("\\", "/") },
      });
    }
    // one STL per visible body, named per revision so a cached view mesh is never stale
    const stems = new Map<string, string>();
    const used = new Set<string>();
    await Deno.mkdir(join(dir, "parts"), { recursive: true });
    for (const b of state.bodies.filter((x) => x.visible).slice(0, 64)) {
      let stem = `${safeName(b.name)}-${epoch}r${state.revision}`;
      while (used.has(stem)) stem += "_";
      used.add(stem);
      const stl = join(dir, "parts", `${stem}.stl`);
      await Deno.remove(stl).catch(() => {}); // a restart may export the same revision again
      const r = await this.tool(projectId, "call_command", {
        id: "file.export_stl",
        params: { path: stl.replaceAll("\\", "/"), bodies: [b.name] },
      });
      if (r.ok) stems.set(b.name, stem);
      else log.warn("body export failed", { projectId, error: r.text.slice(0, 160) });
    }
    if (stems.size > 0) await prepareViewMeshes(dir, [...stems.values()], VIEW_BUDGET);
    this.views.set(projectId, stems);
    this.lastRevision.set(projectId, shownKey);
    await this.prune(dir, new Set(stems.values()));
    const fresh = await this.inspect(projectId, true);
    this.deps.emitAll({ type: "cad.patch", actor, ...fresh });
    return fresh;
  }

  /** Keep only the current revision's view files. */
  private async prune(dir: string, keep: Set<string>): Promise<void> {
    for (const sub of ["parts", "view"]) {
      try {
        for await (const e of Deno.readDir(join(dir, sub))) {
          const stem = e.name.replace(/(\.lod)?\.(stl|pfm)$/, "");
          if (e.isFile && !keep.has(stem)) {
            await Deno.remove(join(dir, sub, e.name)).catch(() => {});
          }
        }
      } catch { /* folder not there yet */ }
    }
  }

  /** Run one command (docs/16 R2): policy, queue, conflict check, run, save + patch. */
  async call(
    projectId: string,
    actor: { kind: CadActor; label: string },
    command: string,
    params: unknown,
    baseRevision?: number,
  ): Promise<{ result: unknown; state: CadState | null }> {
    const scoped = this.gate(command, params, actor.kind, projectId);
    const run = async () => {
      const t0 = performance.now();
      await this.checkRevision(projectId, baseRevision);
      const r = await this.tool(projectId, "call_command", { id: command, params: scoped ?? {} });
      await this.audit(projectId, actor.label, command, r.ok, performance.now() - t0);
      if (!r.ok) throw new CadError("CAD_ERROR", r.text.slice(0, 1200));
      if (isReadOnly(command)) return { result: r.json ?? r.text, state: null };
      return { result: r.json ?? r.text, state: await this.afterChange(projectId, actor.label) };
    };
    if (isReadOnly(command)) return await run();
    this.rate(projectId);
    return await this.queued(projectId, run);
  }

  /** Several commands, all or nothing (SolidCraft's batch), as one queued step. */
  async batch(
    projectId: string,
    actor: { kind: CadActor; label: string },
    steps: Array<{ command: string; params?: unknown }>,
    baseRevision?: number,
  ): Promise<{ result: unknown; state: CadState }> {
    if (steps.length === 0 || steps.length > 200) {
      throw new CadError("INVALID_INPUT", "1 to 200 steps");
    }
    const scoped = steps.map((s) => ({
      command: s.command,
      params: this.gate(s.command, s.params ?? {}, actor.kind, projectId),
    }));
    this.rate(projectId);
    return await this.queued(projectId, async () => {
      const t0 = performance.now();
      await this.checkRevision(projectId, baseRevision);
      const r = await this.tool(projectId, "batch", { commands: scoped, verbose: false });
      await this.audit(
        projectId,
        actor.label,
        `batch(${steps.length})`,
        r.ok,
        performance.now() - t0,
      );
      if (!r.ok) throw new CadError("CAD_ERROR", r.text.slice(0, 1600));
      return { result: r.json ?? r.text, state: await this.afterChange(projectId, actor.label) };
    });
  }

  undo(projectId: string, actor: { kind: CadActor; label: string }) {
    return this.call(projectId, actor, "edit.undo", {});
  }

  redo(projectId: string, actor: { kind: CadActor; label: string }) {
    return this.call(projectId, actor, "edit.redo", {});
  }

  /** Commands matching words, without the ones the actor may not run. */
  async find(projectId: string, query: string, actor: CadActor): Promise<unknown> {
    const r = await this.tool(projectId, "find_commands", { query, limit: 15 });
    if (!r.ok) throw new CadError("CAD_ERROR", r.text.slice(0, 400));
    // SolidCraft answers {matches: [...]}; a bare list is accepted too
    const raw = Array.isArray(r.json)
      ? r.json
      : (typeof r.json === "object" && r.json !== null && "matches" in r.json
        ? r.json.matches
        : null);
    const list = z.array(z.object({ id: z.string() }).passthrough()).safeParse(raw);
    if (!list.success) throw new CadError("CAD_ERROR", "unexpected find_commands reply");
    return list.data.filter((c) => !refusedReason(c.id, actor));
  }

  async measure(projectId: string, body?: string): Promise<unknown> {
    const r = await this.tool(projectId, "measure", body ? { body } : {});
    if (!r.ok) throw new CadError("CAD_ERROR", r.text.slice(0, 400));
    return r.json ?? r.text;
  }

  async topology(projectId: string, body: string): Promise<unknown> {
    const r = await this.tool(projectId, "body_topology", { body });
    if (!r.ok) throw new CadError("CAD_ERROR", r.text.slice(0, 400));
    return r.json ?? r.text;
  }

  async skill(projectId: string, skill: string, file?: string): Promise<string> {
    const r = await this.tool(projectId, "skill_reference", { skill, ...(file ? { file } : {}) });
    return r.text;
  }

  /** Keep a numbered copy of the design (Designs panel; R10). */
  async saveVersion(projectId: string): Promise<string> {
    return await this.queued(projectId, async () => {
      const dir = versionsDir(this.deps.dataDir, projectId);
      await Deno.mkdir(dir, { recursive: true });
      let n = 1;
      for await (const e of Deno.readDir(dir)) {
        const m = /^(\d+)\.sc$/.exec(e.name);
        if (m) n = Math.max(n, Number(m[1]) + 1);
      }
      const path = join(dir, `${n}.sc`).replaceAll("\\", "/");
      const r = await this.tool(projectId, "call_command", { id: "file.save", params: { path } });
      if (!r.ok) throw new CadError("CAD_ERROR", r.text.slice(0, 400));
      return path;
    });
  }

  /**
   * Open a project's design for the window: null when it has none yet (no engine started for
   * it); otherwise its state, with view meshes made first when this session has none (restart).
   */
  async open(projectId: string): Promise<CadState | null> {
    const all = this.deps.sessions;
    if (!all) throw new CadError("CAD_OFF", "The B-rep CAD engine is not installed (docs/16 §2).");
    let saved = false;
    try {
      saved = (await Deno.stat(designPath(this.deps.dataDir, projectId))).isFile;
    } catch { /* no design yet */ }
    if (!saved && !all.isOpen(projectId)) return null;
    return await this.queued(projectId, async () => {
      await this.session(projectId); // starts it and sets the epoch
      return this.views.has(projectId)
        ? await this.inspect(projectId, true)
        : await this.afterChange(projectId, "system", false);
    });
  }

  /**
   * Save before a session stops (idle, eviction, shutdown). Called by CadSessions with the session
   * that is closing: it is already out of the session map, so asking for it would start a new one.
   */
  async flush(projectId: string, session: CadSession): Promise<void> {
    await session.client.callTool("call_command", {
      id: "file.save",
      params: { path: designPath(this.deps.dataDir, projectId).replaceAll("\\", "/") },
    }).catch(() => {});
    if (this.epochs.get(projectId)?.session === session) {
      this.epochs.delete(projectId);
      this.forget(projectId);
    }
  }
}
