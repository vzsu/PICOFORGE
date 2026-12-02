// Viewport column (docs/02 §5). React owns only the canvas element, HUD overlays and commands;
// StudioEngine owns WebGL. Camera-driven HUD (view cube, triad) is updated through refs, not state,
// so orbiting never re-renders React.

import { useEffect, useRef, useState } from "react";
import { Icon, type IconName } from "./Icons.tsx";
import {
  type EngineTrs,
  type GizmoMode,
  type RenderMode,
  type RenderStyle,
  StudioEngine,
  type StudioMetrics,
  type StudioView,
} from "../../viewport/StudioEngine.ts";
import type { ReadoutView } from "./view.ts";
import type { PartSelection } from "./Explorer.tsx";
import { type CaptureView, liveSession } from "../../live/session.ts";

type Tool = "select" | "move" | "rotate" | "scale" | "section" | "measure";

const TOOLS: ReadonlyArray<{ id: Tool | "capture"; icon: IconName; label: string }> = [
  { id: "select", icon: "select", label: "Select (V)" },
  { id: "move", icon: "move", label: "Move (W) · snap 1 mm, Shift 0.1 mm, Ctrl free" },
  { id: "rotate", icon: "rotate", label: "Rotate (E) · snap 15°, Shift 1°, Ctrl free · R scale" },
  { id: "section", icon: "section", label: "Section (S)" },
  { id: "measure", icon: "measure", label: "Measure (M): click two points" },
  { id: "capture", icon: "capture", label: "Capture a PNG of the view" },
];

const GIZMO: Partial<Record<Tool, GizmoMode>> = { move: "translate", rotate: "rotate", scale: "scale" };
const NO_TRS: ReadonlyMap<string, EngineTrs> = new Map();
const NO_NAMES: ReadonlySet<string> = new Set();

interface PfHooks {
  metrics: () => StudioMetrics & { heapMiB: number | null };
  orbitBy: (azimuthRad: number, polarRad?: number) => void;
  resetFrameStats: () => void;
  setView: (v: StudioView) => void;
  sampleCentre: () => { chroma: number; luminance: number; pixels: number };
  /** The part under a canvas point (CSS px), as hover/click would pick it. */
  pick: (x: number, y: number) => string | null;
}

declare global {
  interface Window {
    __pf?: PfHooks;
  }
  interface Performance {
    memory?: { usedJSHeapSize: number };
  }
}

/** Column-major 4×4 camera world matrix → CSS matrix3d for a cube that shows world orientation. */
function cubeTransform(e: readonly number[]): string {
  const s = [1, -1, 1];
  const m: number[] = new Array(16).fill(0);
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) m[j * 4 + i] = s[i] * s[j] * e[i * 4 + j]; // S · Rᵀ · S
  }
  m[15] = 1;
  return `matrix3d(${m.map((v) => v.toFixed(5)).join(",")})`;
}

interface ViewportProps {
  /** Live mode: the engine STL to show (null until the first validated build). */
  stlUrl?: string | null;
  /** Compact indexed mesh of the same part (PFM1); preferred over the STL when present. */
  viewUrl?: string | null;
  /** Separate parts of that build (docs/08 §1); when present they replace the single mesh. */
  parts?: ReadonlyArray<{ name: string; material: string; url: string; viewUrl?: string | null; massG: number | null }>;
  readout: ReadoutView | null;
  live?: boolean;
  /** Hover / selection shared with the explorer; the shown part is "result" (one part per build in P0). */
  sel?: PartSelection;
  /** Settings → Appearance selection colour. */
  selectColor?: string;
  /** Scene transforms by part name (engine frame): parts move to them live (any actor). */
  transforms?: ReadonlyMap<string, EngineTrs>;
  /** Parts the scene knows: only these can be moved (one part.transform per drag). */
  sceneParts?: ReadonlySet<string>;
  /** A drag or typed offset finished: commit it. */
  onTransformEnd?: (name: string, trs: EngineTrs) => void;
  /** A project switch is in flight: the old part leaves at once. */
  switching?: boolean;
}

/** Hover hit tests at most this often: a raycast over a multi-million-triangle part costs milliseconds. */
const HOVER_EVERY_MS = 60;
const PART_ID = "result";

const NO_PARTS: NonNullable<ViewportProps["parts"]> = [];

export function ViewportPanel(
  {
    stlUrl = null,
    viewUrl = null,
    parts = NO_PARTS,
    readout,
    live = false,
    sel,
    selectColor,
    transforms = NO_TRS,
    sceneParts = NO_NAMES,
    onTransformEnd,
    switching = false,
  }: ViewportProps,
) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const cubeRef = useRef<HTMLDivElement>(null);
  const triadRef = useRef<SVGSVGElement>(null);
  const engineRef = useRef<StudioEngine | null>(null);
  /** True while a new STL is being fetched (before the engine starts baking it). */
  const fetchingRef = useRef(false);
  const lastHitAt = useRef(0);
  const downAt = useRef<{ x: number; y: number } | null>(null);
  const hasPart = live && !!stlUrl && !!readout;
  const [mode, setMode] = useState<RenderMode>("loading");
  const [ready, setReady] = useState(false);
  const [tool, setTool] = useState<Tool>("select");
  const [section, setSection] = useState(0.5);
  const [measure, setMeasure] = useState<number | null>(null);
  const [space, setSpace] = useState<"world" | "local">("world");
  const [snap, setSnap] = useState<"normal" | "fine" | "off">("normal");
  const [offset, setOffset] = useState<[string, string, string]>(["0", "0", "0"]);
  /** Live drag readout, written straight to the DOM (no React render per pointer move). */
  const deltaRef = useRef<HTMLSpanElement>(null);
  const onTransformEndRef = useRef(onTransformEnd);
  onTransformEndRef.current = onTransformEnd;
  const [accum, setAccum] = useState(0);
  // Mock-up only: render looks learned from the reference images (loading point cloud, CFD view).
  const [style, setStyle] = useState<RenderStyle>("studio");
  const [explode, setExplode] = useState(0);
  const multi = parts.length > 1;
  // One key per set of meshes: a rebuild with the same part names still reloads (new run URLs).
  const partsKey = parts.map((p) => `${p.name}@${p.viewUrl ?? p.url}#${p.material}`).join("|");

  const chooseStyle = (s: RenderStyle) => {
    if (s === style) return;
    setReady(false); // re-converges in the new look before data-viewport-ready flips back
    setStyle(s);
    engineRef.current?.setRenderStyle(s);
  };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const engine = new StudioEngine(canvas, {
      onCamera: (e) => {
        if (cubeRef.current) cubeRef.current.style.transform = cubeTransform(e);
        const svg = triadRef.current;
        if (svg) {
          // World axis i in view space = row i of the rotation (column-major elements).
          (["x", "y", "z"] as const).forEach((axis, i) => {
            const vx = e[i], vy = e[4 + i];
            const line = svg.querySelector<SVGLineElement>(`[data-axis="${axis}"]`);
            const label = svg.querySelector<SVGTextElement>(`[data-axis-label="${axis}"]`);
            const x = 30 + vx * 20, y = 30 - vy * 20;
            line?.setAttribute("x2", x.toFixed(2));
            line?.setAttribute("y2", y.toFixed(2));
            label?.setAttribute("x", (30 + vx * 27).toFixed(2));
            label?.setAttribute("y", (30 - vy * 27 + 3).toFixed(2));
          });
        }
      },
      onMode: (m) => {
        setMode(m);
        setAccum(engine.getMetrics().accumFrames);
        if (m === "converged") setReady(true);
      },
      onTransformLive: (_name, d) => {
        const el = deltaRef.current;
        if (el) {
          el.textContent = `Δx ${d.dx.toFixed(1)}  Δy ${d.dy.toFixed(1)}  Δz ${d.dz.toFixed(1)} mm` +
            (d.deg > 0.05 ? `  ∠ ${d.deg.toFixed(1)}°` : "");
        }
      },
      onTransformEnd: (name, trs) => {
        if (deltaRef.current) deltaRef.current.textContent = "";
        setOffset([trs.t[0].toFixed(1), trs.t[1].toFixed(1), trs.t[2].toFixed(1)]);
        onTransformEndRef.current?.(name, trs);
      },
      onMeasure: (m) => setMeasure(m ? m.mm : null),
    }, { initial: live ? "empty" : "head" });
    engineRef.current = engine;
    const ro = new ResizeObserver(() => engine.resize());
    ro.observe(canvas);

    window.__pf = {
      metrics: () => ({
        ...engine.getMetrics(),
        heapMiB: performance.memory ? performance.memory.usedJSHeapSize / 1048576 : null,
      }),
      orbitBy: (a, p) => engine.orbitBy(a, p),
      resetFrameStats: () => engine.resetFrameStats(),
      setView: (v) => engine.setView(v),
      sampleCentre: () => engine.sampleCentre(),
      pick: (x, y) => engine.pick(x, y),
    };

    // An agent's capture_viewport (docs/14 §3): wait for the newest part to finish baking, then
    // photograph it without moving the user's camera.
    const unregister = live
      ? liveSession.setCapture(async (v: CaptureView) => {
        const until = Date.now() + 9_000;
        while (Date.now() < until) {
          if (!fetchingRef.current && !engine.busy) {
            const png = engine.capture(v);
            if (png) return png;
          }
          await new Promise((r) => setTimeout(r, 100));
        }
        return null;
      })
      : null;

    return () => {
      unregister?.();
      ro.disconnect();
      engine.dispose();
      engineRef.current = null;
      if (window.__pf) delete window.__pf;
    };
    // `live` is fixed for the page's lifetime (isLiveMode reads the URL once), so the engine is
    // created once; listing it keeps the dependency honest without re-creating anything.
  }, [live]);

  // UX-3: a project switch or a project without a part empties the view at once (no stale part).
  useEffect(() => {
    if (live && (switching || !stlUrl)) {
      engineRef.current?.clear();
      setReady(false);
    }
  }, [live, switching, stlUrl]);

  // Scene transforms from any actor (the user's drags, an agent's transform_part, undo) apply live.
  useEffect(() => {
    engineRef.current?.setPartTransforms(transforms);
  }, [transforms, partsKey]);

  // Live mode: fetch and bake each new validated STL (the engine keeps T0 render-on-demand rules).
  // A build with separate parts loads every part mesh and bakes them together.
  useEffect(() => {
    const engine = engineRef.current;
    if (!live || !stlUrl || !engine) return;
    let cancelled = false;
    setReady(false);
    fetchingRef.current = true;
    const get = (url: string) =>
      fetch(url).then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(`HTTP ${r.status}`))));
    // PFM1 (compact, already indexed) when the build has it; the STL otherwise.
    const job = parts.length > 0
      ? Promise.all(parts.map((p) => get(p.viewUrl ?? p.url))).then((bufs) => {
        if (cancelled) return;
        engine.loadParts(parts.map((p, i) => ({
          name: p.name,
          material: p.material,
          data: bufs[i],
          format: p.viewUrl ? "pfm" : "stl",
        })));
      })
      : get(viewUrl ?? stlUrl).then((buf) => {
        if (!cancelled) engine.loadMesh(buf, viewUrl ? "pfm" : "stl");
      });
    void job
      .catch(() => {
        if (!cancelled) setMode("error");
      })
      .finally(() => {
        fetchingRef.current = false;
      });
    return () => {
      cancelled = true;
    };
    // partsKey stands for `parts` (a new array every render)
  }, [live, stlUrl, viewUrl, partsKey]);

  useEffect(() => {
    engineRef.current?.setExplode(explode);
  }, [explode]);
  const hiddenKey = [...(sel?.hidden ?? [])].sort().join("|");
  useEffect(() => {
    engineRef.current?.setHiddenParts(sel?.hidden ?? new Set());
    // hiddenKey stands for the set's contents
  }, [hiddenKey]);

  // Selection colour and tint follow the shared selection state (explorer row or viewport).
  useEffect(() => {
    if (selectColor) engineRef.current?.setSelectColor(selectColor);
  }, [selectColor]);
  // Part ids: each part's name for a multi-part build, "result" for a single mesh.
  const known = (id: string | null | undefined) =>
    !!id && (parts.length > 0 ? parts.some((p) => p.name === id) : id === PART_ID);
  const hoverId = known(sel?.hover) ? sel?.hover ?? null : null;
  const selectedId = known(sel?.selected) ? sel?.selected ?? null : null;
  const hovered = hoverId !== null, selected = selectedId !== null;
  useEffect(() => {
    engineRef.current?.setPartHighlight(hoverId, selectedId);
  }, [hoverId, selectedId, partsKey]);
  const selectedPart = parts.find((p) => p.name === selectedId) ?? null;
  const movable = !!selectedId && sceneParts.has(selectedId);

  // Gizmo on the selected part while a transform tool is active (docs/08 §4.2)
  useEffect(() => {
    const g = GIZMO[tool];
    engineRef.current?.setGizmo(g && movable ? g : "none", movable ? selectedId : null);
    if (movable && selectedId) {
      const t = engineRef.current?.partTransform(selectedId)?.t;
      if (t) setOffset([t[0].toFixed(1), t[1].toFixed(1), t[2].toFixed(1)]);
    }
  }, [tool, movable, selectedId, partsKey]);
  // The typed-offset fields follow the scene (undo, another actor's move)
  useEffect(() => {
    const t = selectedId ? transforms.get(selectedId)?.t : undefined;
    setOffset(t ? [t[0].toFixed(1), t[1].toFixed(1), t[2].toFixed(1)] : ["0.0", "0.0", "0.0"]);
  }, [transforms, selectedId]);
  useEffect(() => {
    engineRef.current?.setSnapping(snap);
  }, [snap]);
  useEffect(() => {
    engineRef.current?.setGizmoSpace(space);
  }, [space]);
  // Section plane while the section tool is on
  useEffect(() => {
    engineRef.current?.setSection(tool === "section" ? section : null);
  }, [tool, section, partsKey]);
  // Leaving the measure tool removes its markers
  useEffect(() => {
    if (tool !== "measure") {
      engineRef.current?.endMeasure();
      setMeasure(null);
    }
  }, [tool]);

  // Tool keys (not while typing): V select, W move, E rotate, R scale, S section, M measure, Q space;
  // Shift = fine snapping, Ctrl = free while held.
  useEffect(() => {
    if (!live) return;
    const typing = (e: KeyboardEvent) =>
      e.target instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName);
    const down = (e: KeyboardEvent) => {
      if (e.key === "Shift") setSnap("fine");
      if (e.key === "Control") setSnap("off");
      if (typing(e) || e.ctrlKey || e.metaKey || e.altKey) return;
      const k = e.key.toLowerCase();
      const map: Record<string, Tool> = { v: "select", w: "move", e: "rotate", r: "scale", s: "section", m: "measure" };
      if (map[k]) setTool(map[k]);
      if (k === "q") setSpace((sp) => (sp === "world" ? "local" : "world"));
      if (k === "escape") setTool("select");
    };
    const up = (e: KeyboardEvent) => {
      if (e.key === "Shift" || e.key === "Control") setSnap("normal");
    };
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
    };
  }, [live]);

  const capture = () => {
    const png = engineRef.current?.capture("current", 1600, 1200);
    if (!png) return;
    const a = document.createElement("a");
    a.href = `data:image/png;base64,${png}`;
    a.download = `picoforge-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}.png`;
    a.click();
  };

  const applyOffset = () => {
    if (!selectedId) return;
    const t = offset.map((v) => Number(v)) as [number, number, number];
    if (t.some((v) => !Number.isFinite(v))) return;
    const trs = engineRef.current?.setPartOffset(selectedId, t);
    if (trs) onTransformEnd?.(selectedId, trs);
  };

  const pointerPos = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const onCanvasMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!sel || !hasPart || e.buttons !== 0) return; // no hover while orbiting
    const now = performance.now();
    if (now - lastHitAt.current < HOVER_EVERY_MS) return;
    lastHitAt.current = now;
    if (tool === "measure" || engineRef.current?.gizmoHot()) return;
    const { x, y } = pointerPos(e);
    const hit = engineRef.current?.pick(x, y) ?? null;
    if (hit !== hoverId) sel.onHover(hit);
  };
  const onCanvasDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    downAt.current = pointerPos(e);
  };
  const onCanvasUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const d = downAt.current;
    downAt.current = null;
    if (!sel || !hasPart || !d) return;
    const p = pointerPos(e);
    if (Math.hypot(p.x - d.x, p.y - d.y) > 4) return; // a drag orbits; only a click selects
    if (tool === "measure") {
      engineRef.current?.measureAt(p.x, p.y);
      return;
    }
    if (engineRef.current?.gizmoHot()) return; // a click on a gizmo handle keeps the selection
    sel.onSelect(engineRef.current?.pick(p.x, p.y) ?? null);
  };

  const view = (v: StudioView) => engineRef.current?.setView(v);
  const stage = style === "points" ? "VALIDATING" : style === "cfd" ? "SIMULATION COMPLETE" : readout?.stage;
  const stageLine = mode === "error"
    ? "IMAGE MODE · WEBGL UNAVAILABLE"
    : readout
    ? `${stage} · T0 · ${mode === "converged" ? "8/8" : `${accum}/8`}`
    : "WAITING FOR FIRST BUILD · T0";

  return (
    <section
      className="pf-viewport"
      data-testid="viewport"
      data-viewport-ready={ready ? "true" : "false"}
      data-viewport-mode={mode}
      data-render-style={style}
      data-hover={hovered ? "true" : "false"}
      data-selected={selected ? "true" : "false"}
      data-parts={parts.length}
      data-hover-part={hoverId ?? ""}
      data-selected-part={selectedId ?? ""}
      aria-label="3D viewport"
    >
      <canvas
        ref={canvasRef}
        className={`pf-canvas${hovered ? " is-hover" : ""}`}
        data-testid="viewport-canvas"
        onPointerMove={onCanvasMove}
        onPointerDown={onCanvasDown}
        onPointerUp={onCanvasUp}
        onPointerLeave={() => hovered && sel?.onHover(null)}
      />
      {selected && (
        <div className="pf-selchip readout" data-testid="selected-chip">
          {selectedPart
            ? `${selectedPart.name.toUpperCase()} · ${selectedPart.material}${
              selectedPart.massG !== null ? ` · ${selectedPart.massG.toFixed(1)} g` : ""
            } · Esc to clear`
            : `SELECTED · ${readout ? `${readout.volumeCm3.toFixed(1)} cm³` : "part"} · Esc to clear`}
        </div>
      )}

      <div className="pf-toolbar" role="toolbar" aria-label="Viewport tools">
        {TOOLS.map((t) => (
          <button
            key={t.id}
            className={`pf-tool${tool === t.id || (t.id === "rotate" && tool === "scale") ? " is-on" : ""}`}
            data-testid={`tool-${t.id}`}
            aria-label={t.label}
            aria-pressed={tool === t.id}
            title={t.label}
            disabled={live && !hasPart && t.id !== "select"}
            onClick={() => (t.id === "capture" ? capture() : setTool(tool === t.id ? "select" : t.id))}
          >
            <Icon name={t.icon} size={18} />
          </button>
        ))}
      </div>

      {live && hasPart && GIZMO[tool] && (
        <div className="pf-toolpanel readout" data-testid="transform-panel">
          {!selectedId && <span>Select a part to {tool}</span>}
          {selectedId && !movable && (
            <span>Moving needs separate parts: ask the agent to register them with ctx.Part</span>
          )}
          {movable && (
            <>
              <span className="pf-toolpanel-name">{selectedId?.toUpperCase()} · {tool}</span>
              <span data-testid="snap-state">
                snap {snap === "off" ? "off" : snap === "fine" ? "0.1 mm · 1°" : "1 mm · 15°"} · {space}
              </span>
              <span ref={deltaRef} data-testid="transform-delta" />
              {tool === "move" && (
                <form
                  className="pf-offset"
                  onSubmit={(e) => {
                    e.preventDefault();
                    applyOffset();
                  }}
                >
                  {(["x", "y", "z"] as const).map((ax, i) => (
                    <label key={ax}>
                      {ax}
                      <input
                        inputMode="decimal"
                        value={offset[i]}
                        data-testid={`offset-${ax}`}
                        aria-label={`Offset ${ax} in mm`}
                        onChange={(e) => {
                          const v = e.currentTarget.value;
                          setOffset((o) => o.map((x, j) => (j === i ? v : x)) as [string, string, string]);
                        }}
                      />
                    </label>
                  ))}
                  <button type="submit" className="pf-settings-btn" data-testid="offset-apply">Set mm</button>
                </form>
              )}
            </>
          )}
        </div>
      )}
      {live && hasPart && tool === "section" && (
        <label className="pf-toolpanel readout" data-testid="section-panel">
          Section height
          <input
            type="range"
            min={0}
            max={100}
            value={Math.round(section * 100)}
            data-testid="section-slider"
            aria-label="Section height"
            onChange={(e) => setSection(Number(e.currentTarget.value) / 100)}
          />
          {Math.round(section * 100)} %
        </label>
      )}
      {live && hasPart && tool === "measure" && (
        <div className="pf-toolpanel readout" data-testid="measure-panel">
          {measure === null ? "Click two points on the part" : `Distance ${measure.toFixed(2)} mm`}
        </div>
      )}

      <div className="pf-viewcube" data-testid="view-cube" aria-label="View cube">
        <div className="pf-cube" ref={cubeRef}>
          <button className="pf-face pf-face-front" data-testid="viewcube-front" onClick={() => view("front")}>Front</button>
          <button className="pf-face pf-face-top" data-testid="viewcube-top" onClick={() => view("top")}>Top</button>
          <button className="pf-face pf-face-right" data-testid="viewcube-right" onClick={() => view("right")}>Right</button>
          <div className="pf-face pf-face-back" aria-hidden="true" />
          <div className="pf-face pf-face-left" aria-hidden="true" />
          <div className="pf-face pf-face-bottom" aria-hidden="true" />
        </div>
        <button className="pf-home" data-testid="viewcube-home" aria-label="Home view" onClick={() => view("home")}>
          <Icon name="home" size={12} />
        </button>
      </div>

      <svg className="pf-triad" data-testid="axis-triad" ref={triadRef} width="60" height="60" viewBox="0 0 60 60" aria-label="Axis triad">
        <line data-axis="x" x1="30" y1="30" x2="50" y2="30" stroke="var(--axis-x)" strokeWidth="1.5" strokeLinecap="round" />
        <line data-axis="y" x1="30" y1="30" x2="30" y2="10" stroke="var(--axis-y)" strokeWidth="1.5" strokeLinecap="round" />
        <line data-axis="z" x1="30" y1="30" x2="20" y2="40" stroke="var(--axis-z)" strokeWidth="1.5" strokeLinecap="round" />
        <text data-axis-label="x" x="55" y="33" fill="var(--axis-x)">x</text>
        <text data-axis-label="y" x="30" y="6" fill="var(--axis-y)">y</text>
        <text data-axis-label="z" x="14" y="46" fill="var(--axis-z)">z</text>
      </svg>

      <div className="pf-readout" data-testid="readout">
        {readout && (
          <div className="pf-readout-main">
            <span className="pf-ro-label">VOL</span>
            <span className="pf-ro-num" data-testid="dro-volume">{readout.volumeCm3.toFixed(1)}</span>
            <span className="pf-ro-unit">cm³</span>
            {readout.massKg !== null && (
              <>
                <span className="pf-ro-sep">·</span>
                <span className="pf-ro-label">MASS</span>
                <span className="pf-ro-num" data-testid="dro-mass">
                  {readout.massKg < 1 ? readout.massKg.toFixed(3) : readout.massKg.toFixed(2)}
                </span>
                <span className="pf-ro-unit">kg</span>
              </>
            )}
            {readout.valid && <span className="pf-ro-check" data-testid="dro-check" aria-label="validated">✓</span>}
          </div>
        )}
        <div className="pf-ro-stage micro-label" data-testid="preview-stage">{stageLine}</div>
      </div>

      {style === "cfd" && (
        <div className="pf-legend" data-testid="cfd-legend" aria-label="Velocity magnitude legend">
          <div className="pf-legend-title">Velocity Magnitude<br />(m/s)</div>
          <div className="pf-legend-body">
            <div className="pf-legend-bar" aria-hidden="true" />
            <ol className="pf-legend-ticks readout">
              {["60.0", "48.0", "36.0", "24.0", "12.0", "0.0"].map((t) => <li key={t}>{t}</li>)}
            </ol>
          </div>
        </div>
      )}

      {live && multi && (
        <label className="pf-explode" data-testid="explode">
          <span className="micro-label">Explode</span>
          <input
            type="range"
            min={0}
            max={100}
            step={1}
            value={Math.round(explode * 100)}
            aria-label="Explode parts"
            data-testid="explode-slider"
            onChange={(e) => setExplode(Number(e.currentTarget.value) / 100)}
          />
          <span className="readout pf-muted">{parts.length} parts</span>
        </label>
      )}

      {!live && (
        <div className="pf-styles" role="radiogroup" aria-label="Render style (mock-up)">
          {([["studio", "Studio"], ["points", "Loading"], ["cfd", "CFD"]] as const).map(([s, label]) => (
            <button
              key={s}
              type="button"
              role="radio"
              aria-checked={style === s}
              className={`pf-style${style === s ? " is-on" : ""}`}
              data-testid={`render-style-${s}`}
              title={s === "studio" ? "Studio render" : s === "points" ? "Loading look (mock)" : "CFD analysis look (mock)"}
              onClick={() => chooseStyle(s)}
            >
              {label}
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
