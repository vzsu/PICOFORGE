// app/src/live/cad.ts — the window's B-rep CAD state (docs/16 §5). The CAD tab and the viewport
// read it. It follows the open project, takes cad.patch frames from any actor (the user here, the
// in-app agent, an MCP agent) and sends the user's commands through the same gateway they use.

import { useSyncExternalStore } from "react";
import { apiFetch, isRecord, readJson } from "../api.ts";
import { liveSession } from "./session.ts";

export interface CadFeature {
  id: number;
  name: string;
  type: string;
  suppressed: boolean;
  rolledBack: boolean;
  error: string | null;
  warning: string | null;
}

export interface CadParam {
  name: string;
  expression: string;
  value: number | string | null;
  unit: string;
  comment: string;
  error: string | null;
}

export interface CadBody {
  name: string;
  material: string | null;
  massG: number | null;
  volumeCm3: number | null;
  closed: boolean | null;
  visible: boolean;
  viewUrl: string | null;
}

export interface CadDesign {
  revision: number;
  undo: number;
  redo: number;
  timeline: CadFeature[];
  params: CadParam[];
  bodies: CadBody[];
}

export interface CadCommandInfo {
  id: string;
  label: string;
  panel: string;
  params: string;
}

export interface CadError {
  code: string;
  message: string;
}

export interface CadState {
  /** null until /api/cad/status answered. */
  enabled: boolean | null;
  version: string | null;
  projectId: string | null;
  /** null: this project has no B-rep design yet (the first command starts one). */
  design: CadDesign | null;
  loading: boolean;
  /** The command running now (its id), for the live dot. */
  busy: string | null;
  error: CadError | null;
  /** Who made the last change ("studio", "mcp:claude" …) and when. */
  lastActor: string | null;
  lastAt: number | null;
}

const INITIAL: CadState = {
  enabled: null,
  version: null,
  projectId: null,
  design: null,
  loading: false,
  busy: null,
  error: null,
  lastActor: null,
  lastAt: null,
};

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** Parse a design from the REST answer or a cad.patch frame (same shape). */
export function parseDesign(j: unknown): CadDesign | null {
  if (!isRecord(j)) return null;
  const revision = num(j.revision);
  if (revision === null) return null;
  const timeline = Array.isArray(j.timeline)
    ? j.timeline.flatMap((f): CadFeature[] => {
      if (!isRecord(f)) return [];
      const id = num(f.id), name = str(f.name);
      if (id === null || name === null) return [];
      return [{
        id,
        name,
        type: str(f.type) ?? "",
        suppressed: f.suppressed === true,
        rolledBack: f.rolled_back === true,
        error: str(f.error),
        warning: str(f.warning),
      }];
    })
    : [];
  const params = Array.isArray(j.params)
    ? j.params.flatMap((p): CadParam[] => {
      if (!isRecord(p)) return [];
      const name = str(p.name);
      if (!name) return [];
      const v = p.value;
      return [{
        name,
        expression: str(p.expression) ??
          (typeof p.expression === "number" ? String(p.expression) : ""),
        value: typeof v === "number" || typeof v === "string" ? v : null,
        unit: str(p.unit) ?? "",
        comment: str(p.comment) ?? "",
        error: str(p.error),
      }];
    })
    : [];
  const bodies = Array.isArray(j.bodies)
    ? j.bodies.flatMap((b): CadBody[] => {
      if (!isRecord(b)) return [];
      const name = str(b.name);
      if (!name) return [];
      return [{
        name,
        material: str(b.material),
        massG: num(b.massG),
        volumeCm3: num(b.volumeCm3),
        closed: typeof b.closed === "boolean" ? b.closed : null,
        visible: b.visible !== false,
        viewUrl: str(b.viewUrl),
      }];
    })
    : [];
  return { revision, undo: num(j.undo) ?? 0, redo: num(j.redo) ?? 0, timeline, params, bodies };
}

function errorOf(j: unknown, status: number): CadError {
  const e = isRecord(j) && isRecord(j.error) ? j.error : null;
  return {
    code: str(e?.code) ?? `HTTP_${status}`,
    message: str(e?.message) ?? "The CAD engine did not answer.",
  };
}

type Listener = () => void;

class CadStore {
  private state: CadState = INITIAL;
  private readonly listeners = new Set<Listener>();
  private started = false;
  private commandsJob: Promise<CadCommandInfo[]> | null = null;
  private readonly schemas = new Map<string, Promise<unknown>>();

  subscribe = (l: Listener) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  getSnapshot = () => this.state;

  private set(patch: Partial<CadState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }

  /** Follow the window's project and every cad.patch frame (idempotent). */
  start(): void {
    if (this.started) return;
    this.started = true;
    void this.status();
    let last: string | null = null;
    const follow = () => {
      const pid = liveSession.getSnapshot().projectId;
      if (pid === last) return;
      last = pid;
      this.set({
        projectId: pid,
        design: null,
        error: null,
        busy: null,
        lastActor: null,
        lastAt: null,
      });
      void this.load();
    };
    liveSession.subscribe(follow);
    follow();
    liveSession.onEvent((ev) => {
      if (ev.type !== "cad.patch" || ev.projectId !== this.state.projectId) return;
      const design = parseDesign(ev);
      if (
        design &&
        (!this.state.design || design.revision !== this.state.design.revision ||
          ev.actor !== "studio")
      ) {
        this.set({ design, lastActor: ev.actor, lastAt: Date.now() });
      }
    });
  }

  private async status(): Promise<void> {
    try {
      const j = await readJson(await apiFetch("/api/cad/status"));
      this.set({
        enabled: isRecord(j) && j.enabled === true,
        version: isRecord(j) ? str(j.version) : null,
      });
      if (this.state.enabled) void this.load();
    } catch {
      this.set({ enabled: false });
    }
  }

  /** The open project's design (null when it has none; no engine is started for it then). */
  async load(): Promise<void> {
    const pid = this.state.projectId;
    if (!pid || this.state.enabled !== true) return;
    this.set({ loading: true });
    try {
      const res = await apiFetch(`/api/projects/${pid}/cad`);
      const j = await readJson(res);
      if (this.state.projectId !== pid) return;
      if (!res.ok) {
        this.set({ loading: false, error: errorOf(j, res.status) });
        return;
      }
      this.set({ loading: false, design: isRecord(j) ? parseDesign(j.cad) : null });
    } catch {
      if (this.state.projectId === pid) {
        this.set({
          loading: false,
          error: { code: "CAD_DOWN", message: "The server did not answer." },
        });
      }
    }
  }

  private async post(
    path: string,
    body: unknown,
    label: string,
  ): Promise<{ ok: boolean; result?: unknown; error?: CadError }> {
    const pid = this.state.projectId;
    if (!pid) return { ok: false, error: { code: "NO_PROJECT", message: "Open a project first." } };
    this.set({ busy: label, error: null });
    try {
      const res = await apiFetch(`/api/projects/${pid}/cad/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const j = await readJson(res);
      if (this.state.projectId !== pid) return { ok: false };
      if (!res.ok) {
        const error = errorOf(j, res.status);
        this.set({ busy: null, error });
        if (error.code === "STALE_REV") void this.load(); // show what changed; the user retries on it
        return { ok: false, error };
      }
      const state = isRecord(j) && isRecord(j.state) ? parseDesign(j.state) : null;
      this.set({
        busy: null,
        ...(state ? { design: state, lastActor: "studio", lastAt: Date.now() } : {}),
      });
      return { ok: true, result: isRecord(j) ? j.result : null };
    } catch {
      const error = { code: "CAD_DOWN", message: "The server did not answer." };
      this.set({ busy: null, error });
      return { ok: false, error };
    }
  }

  /** Run one command as the user (the same door agents use). */
  call(command: string, params: Record<string, unknown>) {
    return this.post(
      "call",
      { command, params, baseRevision: this.state.design?.revision },
      command,
    );
  }

  batch(steps: Array<{ command: string; params: Record<string, unknown> }>) {
    return this.post(
      "batch",
      { steps, baseRevision: this.state.design?.revision },
      `batch(${steps.length})`,
    );
  }

  /** A read-only command (timeline.inspect, material.list …) without touching the busy state. */
  async read(command: string, params: Record<string, unknown>): Promise<{ ok: boolean; result?: unknown }> {
    const pid = this.state.projectId;
    if (!pid) return { ok: false };
    try {
      const res = await apiFetch(`/api/projects/${pid}/cad/call`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ command, params }),
      });
      const j = await readJson(res);
      return res.ok ? { ok: true, result: isRecord(j) ? j.result : null } : { ok: false };
    } catch {
      return { ok: false };
    }
  }

  undo() {
    return this.post("undo", {}, "edit.undo");
  }

  redo() {
    return this.post("redo", {}, "edit.redo");
  }

  /** Hide or show a body for everyone (browser.visibility, undoable, saved with the design). */
  setBodyVisible(name: string, visible: boolean) {
    return this.post("call", {
      command: "browser.visibility",
      params: { visible, items: [name] },
      baseRevision: this.state.design?.revision,
    }, "browser.visibility");
  }

  saveVersion() {
    return this.post("version", {}, "file.save");
  }

  dismissError(): void {
    if (this.state.error) this.set({ error: null });
  }

  /** Every command the user may run (loaded once, on first use). */
  commands(): Promise<CadCommandInfo[]> {
    this.commandsJob ??= (async () => {
      const j = await readJson(await apiFetch("/api/cad/commands"));
      return isRecord(j) && Array.isArray(j.commands)
        ? j.commands.flatMap((c): CadCommandInfo[] => {
          if (!isRecord(c)) return [];
          const id = str(c.id);
          return id
            ? [{
              id,
              label: str(c.label) ?? id,
              panel: str(c.panel) ?? "",
              params: str(c.params) ?? "",
            }]
            : [];
        })
        : [];
    })().catch((e) => {
      this.commandsJob = null;
      throw e;
    });
    return this.commandsJob;
  }

  /** One command's JSON input schema (cached). */
  schema(id: string): Promise<unknown> {
    let job = this.schemas.get(id);
    if (!job) {
      job = (async () => {
        const j = await readJson(await apiFetch(`/api/cad/commands/${encodeURIComponent(id)}`));
        return isRecord(j) && isRecord(j.command) ? j.command.input ?? null : null;
      })();
      job.catch(() => this.schemas.delete(id));
      this.schemas.set(id, job);
    }
    return job;
  }
}

export const cadStore = new CadStore();

export function useCad(): CadState {
  return useSyncExternalStore(cadStore.subscribe, cadStore.getSnapshot);
}

/** How a B-rep material reads in the studio look (materials.ts knows PicoForge's names). */
export function cadLook(material: string | null): string {
  const m = (material ?? "").toLowerCase();
  if (/alumin/.test(m)) return "AL6061-T6";
  if (/stainless|steel|iron|titan/.test(m)) return "SS316L";
  if (/carbon/.test(m)) return "CF_3K_PLATE";
  if (/petg/.test(m)) return "PETG";
  if (/pla\b|^pla/.test(m)) return "PLA";
  if (/abs/.test(m)) return "ABS";
  if (/nylon|pa ?12|polyamide/.test(m)) return "PA12";
  if (/resin|epoxy/.test(m)) return "RESIN";
  return m ? "PETG" : "PLA"; // other plastics and an unassigned body read as a quiet polymer
}
