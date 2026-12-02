// app/src/viewport/StudioEngine.ts
// T0 studio renderer for the P0 mock-up (docs/10). Imperative, no React inside.
// - Part geometry + AO + curvature + contact shadow are built and baked ONCE in a worker.
// - Render on demand: nothing is drawn while the camera is still and converged.
// - Interactive frames at a dynamic render scale (0.6–1.0) × pixel ratio capped at 1.25.
// - When idle for 300 ms: 8 Halton-jittered frames accumulate into a half-float target
//   (docs/10 §3), then the GPU stops.

import {
  Box3,
  BufferAttribute,
  BufferGeometry,
  CircleGeometry,
  Color,
  Group,
  type MeshStandardMaterial,
  Points,
  Plane,
  SphereGeometry,
  Line,
  LineBasicMaterial,
  HalfFloatType,
  LinearSRGBColorSpace,
  Matrix4,
  MeshBasicMaterial,
  Mesh,
  NoToneMapping,
  PerspectiveCamera,
  PlaneGeometry,
  PMREMGenerator,
  Quaternion,
  Raycaster,
  Scene,
  Sphere,
  SRGBColorSpace,
  Spherical,
  Vector2,
  Vector3,
  Vector4,
  WebGLRenderer,
  WebGLRenderTarget,
  type Texture,
} from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { TransformControls } from "three/examples/jsm/controls/TransformControls.js";
import CameraControls from "camera-controls";
import type { HeadBuild } from "./studio/proceduralHead.ts";
import {
  cmap,
  makeAluminium,
  makeBackgroundTexture,
  makeBlendMaterial,
  makeBrushTexture,
  makeFieldMaterial,
  makeFloorMaterial,
  makePointDustMaterial,
  makePresentMaterial,
  makeShadowTexture,
  makeXrayMaterial,
  materialLook,
} from "./studio/materials.ts";
import { sampleSurfacePoints, syntheticVelocity } from "./studio/renderStyles.ts";

CameraControls.install({
  THREE: { Vector2, Vector3, Vector4, Quaternion, Matrix4, Spherical, Box3, Sphere, Raycaster },
});

export type StudioView = "home" | "front" | "top" | "right";
export type RenderMode = "loading" | "interactive" | "accumulating" | "converged" | "error";
/**
 * studio: machined aluminium (docs/10). points: loading look, x-ray + surface dust. cfd: scalar
 * field colormap. points/cfd are MOCK-UP looks from the reference images; live mode uses studio.
 */
export type RenderStyle = "studio" | "points" | "cfd";

/** T0 point budget on screen (docs/09 §3). */
const DUST_POINTS = 30_000;

export interface StudioMetrics {
  tier: "T0";
  mode: RenderMode;
  firstFrameMs: number | null;
  buildMs: number | null;
  bakeTimings: HeadBuild["timings"] | null;
  triangles: number;
  vertices: number;
  drawCalls: number;
  renderScale: number;
  pixelRatio: number;
  accumFrames: number;
  interactiveFrames: number;
  frameMsP50: number | null;
  frameMsP95: number | null;
  volumeCm3: number | null;
  errorCode: string | null;
  renderStyle: RenderStyle;
  /** Points on screen in the loading style (0 otherwise). */
  points: number;
  /** Part highlight in the selection colour. */
  highlight: "none" | "hover" | "selected";
  /** Triangles the engine produced vs drawn after budget simplification (null before a load). */
  prep: PrepInfo | null;
  /** Last GPU pick cost in ms (hover/click). */
  pickMs: number | null;
  /** Separate part meshes on screen (0 for a single-mesh design). */
  parts: number;
  hoverPart: string | null;
  selectedPart: string | null;
  /** Exploded-view amount 0..1. */
  explode: number;
}

/** A separate part of the build to show (docs/08 §1). */
export interface PartInput {
  name: string;
  material: string;
  /** Mesh bytes: PFM1 (compact, indexed; preferred) or binary STL (older builds). */
  data: ArrayBuffer;
  format: "pfm" | "stl";
}

/** What the worker did before baking (metrics; docs/12 budgets). */
export interface PrepInfo {
  trianglesIn: number;
  trianglesOut: number;
  simplifyMs: number;
}

interface PartView {
  name: string;
  /** At the part's centre plus the explode offset (studio frame). */
  anchor: Group;
  /** The user's move/rotate/scale about that centre (what the gizmo drags). */
  handle: Group;
  /** Geometry in assembly coordinates, offset by −centre under the handle. */
  mesh: Mesh;
  material: MeshStandardMaterial;
  centre: Vector3;
}

/** A part transform in the engine frame (Z up, mm): scene_nodes.trs (docs/06), about the part centre. */
export interface EngineTrs {
  t: [number, number, number];
  r: [number, number, number, number];
  s: [number, number, number];
}

export type GizmoMode = "none" | "translate" | "rotate" | "scale";

/** Engine frame (Z up) → studio frame (Y up) is a −90° turn about X: (x, y, z) → (x, z, −y). */
const Q_ENGINE_TO_STUDIO = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), -Math.PI / 2);
const Q_STUDIO_TO_ENGINE = Q_ENGINE_TO_STUDIO.clone().invert();

export function trsToStudio(trs: EngineTrs): { t: Vector3; q: Quaternion; s: Vector3 } {
  const t = new Vector3(trs.t[0], trs.t[2], -trs.t[1]);
  const q = Q_ENGINE_TO_STUDIO.clone().multiply(new Quaternion(...trs.r)).multiply(Q_STUDIO_TO_ENGINE);
  return { t, q, s: new Vector3(trs.s[0], trs.s[2], trs.s[1]) };
}

export function trsFromStudio(t: Vector3, q: Quaternion, s: Vector3): EngineTrs {
  const qe = Q_STUDIO_TO_ENGINE.clone().multiply(q).multiply(Q_ENGINE_TO_STUDIO).normalize();
  const r6 = (v: number) => Math.round(v * 1e6) / 1e6;
  return {
    t: [r6(t.x), r6(-t.z), r6(t.y)],
    r: [r6(qe.x), r6(qe.y), r6(qe.z), r6(qe.w)],
    s: [r6(s.x), r6(s.z), r6(s.y)],
  };
}

interface PartRangeMsg {
  name: string;
  vStart: number;
  vCount: number;
  iStart: number;
  iCount: number;
  volumeCm3: number;
}

function prepInfo(x: unknown): PrepInfo | null {
  if (typeof x !== "object" || x === null || !("prep" in x)) return null;
  const p = x.prep;
  if (
    typeof p === "object" && p !== null && "trianglesIn" in p && typeof p.trianglesIn === "number" &&
    "trianglesOut" in p && typeof p.trianglesOut === "number" && "simplifyMs" in p && typeof p.simplifyMs === "number"
  ) return { trianglesIn: p.trianglesIn, trianglesOut: p.trianglesOut, simplifyMs: p.simplifyMs };
  return null;
}

function partRanges(x: unknown): PartRangeMsg[] | null {
  if (typeof x !== "object" || x === null || !("parts" in x) || !Array.isArray(x.parts)) return null;
  const out: PartRangeMsg[] = [];
  for (const p of x.parts) {
    if (
      typeof p === "object" && p !== null && "name" in p && typeof p.name === "string" &&
      "vStart" in p && typeof p.vStart === "number" && "vCount" in p && typeof p.vCount === "number" &&
      "iStart" in p && typeof p.iStart === "number" && "iCount" in p && typeof p.iCount === "number" &&
      "volumeCm3" in p && typeof p.volumeCm3 === "number"
    ) {
      out.push({ name: p.name, vStart: p.vStart, vCount: p.vCount, iStart: p.iStart, iCount: p.iCount, volumeCm3: p.volumeCm3 });
    }
  }
  return out;
}

export interface StudioCallbacks {
  /** Camera world matrix (column-major 4×4) after each interactive frame, for HUD overlays. */
  onCamera?: (rot: readonly number[]) => void;
  onMode?: (mode: RenderMode) => void;
  /** A part finished loading (procedural head or an engine STL). */
  onPart?: (info: { volumeCm3: number; triangles: number; bakeMs: number }) => void;
  /** While dragging the gizmo: the part's offset from where the drag started (engine frame, mm / deg). */
  onTransformLive?: (name: string, delta: { dx: number; dy: number; dz: number; deg: number }) => void;
  /** Gizmo released: the part's new transform (engine frame), to commit as one part.transform. */
  onTransformEnd?: (name: string, trs: EngineTrs) => void;
  /** Measure tool: the distance between the two picked points changed (null = cleared). */
  onMeasure?: (m: { mm: number; a: [number, number, number]; b: [number, number, number] } | null) => void;
}

export interface StudioOptions {
  /** "head": the procedural mock part (mock-up mode). "empty": wait for loadStl (live mode). */
  initial?: "head" | "empty";
}

const T0 = {
  maxPixelRatio: 1.25,
  minScale: 0.6,
  accumFrames: 8,
  idleMs: 300,
  slowFrameMs: 33,
  envSigma: 0.04,
  voxelMm: 1.5,
};

const HALTON: ReadonlyArray<readonly [number, number]> = (() => {
  const h = (i: number, b: number) => {
    let f = 1, r = 0;
    while (i > 0) { f /= b; r += f * (i % b); i = Math.floor(i / b); }
    return r;
  };
  return Array.from({ length: 16 }, (_, i) => [h(i + 1, 2) - 0.5, h(i + 1, 3) - 0.5] as const);
})();

function isHeadBuild(x: unknown): x is HeadBuild & { totalMs: number } {
  return typeof x === "object" && x !== null &&
    "positions" in x && x.positions instanceof Float32Array &&
    "normals" in x && x.normals instanceof Float32Array &&
    "ao" in x && x.ao instanceof Float32Array &&
    "curv" in x && x.curv instanceof Float32Array &&
    "indices" in x && x.indices instanceof Uint32Array &&
    "shadow" in x && x.shadow instanceof Uint8Array &&
    "totalMs" in x && typeof x.totalMs === "number";
}

export class StudioEngine {
  private readonly canvas: HTMLCanvasElement;
  private readonly cb: StudioCallbacks;
  private readonly renderer: WebGLRenderer;
  private readonly scene = new Scene();
  private readonly camera = new PerspectiveCamera(35, 1, 1, 20000);
  private readonly controls: CameraControls;
  private readonly pmrem: PMREMGenerator;
  private readonly disposables: Array<{ dispose: () => void }> = [];
  private worker: Worker | null = null;
  private readonly t0 = performance.now();

  private part: Mesh | null = null;
  private floor: Mesh | null = null;
  private partDisposables: Array<{ dispose: () => void }> = [];
  private partSphere = new Sphere(new Vector3(0, 26, 0), 130);
  private mode: RenderMode = "loading";
  private raf: number | null = null;
  private lastFrameAt = 0;
  private lastInputAt = 0;
  private renderScale = 1;
  private frameTimes: number[] = [];
  private slowStreak = 0;
  private accumK = 0;
  private accumOk = false;
  private accRT: WebGLRenderTarget | null = null;
  private frameRT: WebGLRenderTarget | null = null;
  private readonly blendMat = makeBlendMaterial();
  private readonly presentMat = makePresentMaterial();
  private readonly quadScene = new Scene();
  private readonly quad: Mesh;
  private readonly quadCam = new PerspectiveCamera();
  private disposed = false;
  private needsDraw = true;
  private metrics: StudioMetrics = {
    tier: "T0", mode: "loading", firstFrameMs: null, buildMs: null, bakeTimings: null,
    triangles: 0, vertices: 0, drawCalls: 0, renderScale: 1, pixelRatio: 1, accumFrames: 0,
    interactiveFrames: 0, frameMsP50: null, frameMsP95: null, volumeCm3: null, errorCode: null,
    renderStyle: "studio", points: 0, highlight: "none", parts: 0, hoverPart: null, selectedPart: null,
    explode: 0, prep: null, pickMs: null,
  };
  /** Picking scene: id-coloured meshes sharing the visible parts' geometry (GPU picking). */
  private readonly pickScene = new Scene();
  private pickMeshes: Array<{ mesh: Mesh; source: Mesh; material: MeshBasicMaterial }> = [];
  private pickRT: WebGLRenderTarget | null = null;
  private readonly pickPx = new Uint8Array(4);
  /** Separate part meshes (empty for a single-mesh design, which uses `part`). */
  private partViews: PartView[] = [];
  private readonly partsGroup = new Group();
  /** Materials by part name for the bake in flight. */
  private pendingMaterials = new Map<string, string>();
  private hoverPart: string | null = null;
  private selectedPart: string | null = null;
  private explode = 0;
  private renderStyle: RenderStyle = "studio";
  private studioMat: MeshStandardMaterial | null = null;
  private fieldMat: MeshStandardMaterial | null = null;
  private xray: Mesh | null = null;
  private dust: Points | null = null;

  constructor(canvas: HTMLCanvasElement, cb: StudioCallbacks = {}, opts: StudioOptions = {}) {
    this.canvas = canvas;
    this.cb = cb;
    this.renderer = new WebGLRenderer({
      canvas,
      antialias: false, // T0: MSAA off, idle accumulation instead (docs/10 §7)
      alpha: false,
      powerPreference: "default",
      preserveDrawingBuffer: false,
    });
    this.renderer.outputColorSpace = SRGBColorSpace;
    // ACES is applied inside the aluminium shader only, so token colours stay exact.
    this.renderer.toneMapping = NoToneMapping;
    this.accumOk = this.renderer.extensions.has("EXT_color_buffer_half_float") ||
      this.renderer.extensions.has("EXT_color_buffer_float");

    // Environment built once (docs/10 §1).
    this.pmrem = new PMREMGenerator(this.renderer);
    const room = new RoomEnvironment();
    const envRT = this.pmrem.fromScene(room, T0.envSigma);
    room.dispose();
    this.scene.environment = envRT.texture;
    this.disposables.push(envRT);

    const bg = makeBackgroundTexture();
    this.scene.background = bg;
    this.disposables.push(bg);

    this.quad = new Mesh(new PlaneGeometry(2, 2), this.presentMat);
    this.quad.frustumCulled = false;
    this.quadScene.add(this.quad);

    // Camera + controls (docs/10 §6: FOV 35°, home azimuth 45°, elevation 30°).
    this.controls = new CameraControls(this.camera, canvas);
    this.controls.smoothTime = 0.12;
    this.controls.draggingSmoothTime = 0.06;
    this.controls.maxPolarAngle = Math.PI / 2 - 0.04;
    this.controls.minDistance = 120;
    this.controls.maxDistance = 3000;
    this.controls.mouseButtons.left = CameraControls.ACTION.ROTATE;
    this.controls.mouseButtons.right = CameraControls.ACTION.TRUCK;
    this.controls.mouseButtons.middle = CameraControls.ACTION.TRUCK;
    this.controls.mouseButtons.wheel = CameraControls.ACTION.DOLLY;
    this.controls.addEventListener("control", () => this.input());
    this.controls.addEventListener("update", () => this.request());
    this.controls.addEventListener("wake", () => this.input());
    this.setView("home", false);

    this.resize();

    // Build + bake the part off the main thread.
    if ((opts.initial ?? "head") === "head") {
      const w = new Worker(new URL("./studio/headWorker.ts", import.meta.url), { type: "module" });
      this.attachWorker(w);
      w.postMessage({ voxelMm: T0.voxelMm });
    }

    canvas.addEventListener("webglcontextlost", this.onContextLost);
  }

  /** Bake and show an engine STL (binary, Z-up, mm). Replaces the current part. */
  loadStl(stl: ArrayBuffer): void {
    this.loadMesh(stl, "stl");
  }

  /**
   * Bake and show one engine mesh. PFM1 is preferred (indexed, no welding); either way the worker
   * simplifies it to the T0 triangle budget before baking. Replaces the current part.
   */
  loadMesh(data: ArrayBuffer, format: "pfm" | "stl"): void {
    if (this.disposed) return;
    this.pendingMaterials = new Map();
    const w = new Worker(new URL("./studio/stlWorker.ts", import.meta.url), { type: "module" });
    this.attachWorker(w);
    w.postMessage({ meshes: [{ name: "result", format, data }], multi: false }, [data]);
  }

  /**
   * Bake and show the separate parts of one build in their assembly positions, each in its own
   * material's look (docs/08 §1). Replaces the current part(s).
   */
  loadParts(parts: PartInput[]): void {
    if (this.disposed || parts.length === 0) return;
    this.pendingMaterials = new Map(parts.map((p) => [p.name, p.material]));
    const w = new Worker(new URL("./studio/stlWorker.ts", import.meta.url), { type: "module" });
    this.attachWorker(w);
    w.postMessage(
      { meshes: parts.map((p) => ({ name: p.name, format: p.format, data: p.data })), multi: true },
      parts.map((p) => p.data),
    );
  }

  /** Hide the named parts (explorer eye button); the rest stay visible. */
  setHiddenParts(names: ReadonlySet<string>): void {
    this.hiddenNames = new Set(names);
    for (const p of this.partViews) p.mesh.visible = !names.has(p.name);
    this.input();
  }
  private hiddenNames = new Set<string>();

  /** Names of the separate parts on screen, in build order (empty for a single mesh). */
  get partNames(): string[] {
    return this.partViews.map((p) => p.name);
  }

  /**
   * Pull the parts apart along the line from the assembly centre to each part's centre.
   * 0 = assembled, 1 = fully exploded. The baked floor shadow stays at the assembled pose.
   */
  setExplode(f: number, refit = true): void {
    const before = this.explode;
    this.explode = Math.min(1, Math.max(0, f));
    this.metrics.explode = this.explode;
    const c = this.partSphere.center;
    const r = this.partSphere.radius;
    const near = (p: PartView) => p.centre.distanceTo(c) < r * 0.08;
    // Concentric designs (hub + blades + bore) have every centre on the middle: spread them by
    // build order along the vertical. Otherwise a part on the middle (a stack's standoffs) stays.
    const allNear = this.partViews.length > 1 && this.partViews.every(near);
    const n = this.partViews.length;
    this.partViews.forEach((p, i) => {
      const d = allNear
        ? new Vector3(0, (i - (n - 1) / 2) * r * 0.7, 0)
        : near(p)
        ? new Vector3()
        : p.centre.clone().sub(c).multiplyScalar(1.6);
      p.anchor.position.copy(p.centre).add(d.multiplyScalar(this.explode));
    });
    // Nothing goes through the floor: raise the whole set so the lowest part rests on y = 0.
    if (this.partViews.length > 0 && this.explode > 0) {
      const low = new Box3();
      for (const p of this.partViews) {
        p.anchor.updateMatrixWorld(true);
        low.expandByObject(p.mesh);
      }
      if (low.min.y < 0) for (const p of this.partViews) p.anchor.position.y -= low.min.y;
    }
    // Keep every part in frame: fit the camera to the exploded bounds (direction kept).
    if (refit && Math.abs(before - this.explode) > 1e-6) {
      this.fitExploded(!matchMedia("(prefers-reduced-motion: reduce)").matches);
    }
    this.input();
  }

  private fitExploded(smooth: boolean): void {
    if (this.partViews.length === 0) return;
    const box = new Box3();
    for (const p of this.partViews) box.expandByObject(p.mesh);
    const s = box.getBoundingSphere(new Sphere());
    s.radius *= 1.05;
    void this.controls.fitToSphere(s, smooth);
  }

  /** Switch the part's look. Built lazily once per part; the studio path is untouched. */
  setRenderStyle(style: RenderStyle): void {
    this.renderStyle = style;
    this.metrics.renderStyle = style;
    this.applyStyle();
    this.input();
  }

  /**
   * Test hook: render one frame straight to the canvas and read the centre 30 % back in the same
   * task (works with preserveDrawingBuffer off). Mean chroma (max−min) and luminance over the
   * pixels brighter than the floor, i.e. the part. Then re-accumulates.
   */
  sampleCentre(): { chroma: number; luminance: number; pixels: number } {
    this.renderer.setRenderTarget(null);
    this.renderer.render(this.scene, this.camera);
    const gl = this.renderer.getContext();
    const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
    const sw = Math.max(1, Math.floor(w * 0.3)), sh = Math.max(1, Math.floor(h * 0.3));
    const px = new Uint8Array(sw * sh * 4);
    gl.readPixels(Math.floor((w - sw) / 2), Math.floor((h - sh) / 2), sw, sh, gl.RGBA, gl.UNSIGNED_BYTE, px);
    let chroma = 0, lum = 0, n = 0;
    for (let i = 0; i < px.length; i += 4) {
      const r = px[i], g = px[i + 1], b = px[i + 2];
      const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      if (l < 48) continue; // floor and background are ~25–40
      chroma += Math.max(r, g, b) - Math.min(r, g, b);
      lum += l;
      n++;
    }
    this.input();
    return { chroma: n ? chroma / n : 0, luminance: n ? lum / n : 0, pixels: n };
  }

  private applyStyle(): void {
    const part = this.part;
    if (!part || !this.studioMat) return;
    const s = this.renderStyle;
    // Separate parts draw themselves in the studio look; the combined mesh serves the mock looks.
    const multi = this.partViews.length > 0;
    this.partsGroup.visible = multi && s === "studio";
    if (s === "points") {
      this.ensureLoadingLook(part.geometry);
    } else if (s === "cfd") {
      this.ensureFieldLook(part.geometry);
    }
    part.visible = s !== "points" && !(multi && s === "studio");
    part.material = s === "cfd" && this.fieldMat ? this.fieldMat : this.studioMat;
    if (this.xray) this.xray.visible = s === "points";
    if (this.dust) this.dust.visible = s === "points";
    this.metrics.points = s === "points" && this.dust ? this.dust.geometry.getAttribute("position").count : 0;
  }

  private ensureLoadingLook(geom: BufferGeometry): void {
    if (!this.xray) {
      const xm = makeXrayMaterial();
      this.xray = new Mesh(geom, xm);
      this.xray.renderOrder = 1;
      this.scene.add(this.xray);
      this.partDisposables.push(xm);
    }
    if (!this.dust) {
      const pos = geom.getAttribute("position");
      const idx = geom.getIndex();
      if (!(pos.array instanceof Float32Array) || !idx || !(idx.array instanceof Uint32Array)) return;
      const pg = new BufferGeometry();
      pg.setAttribute("position", new BufferAttribute(sampleSurfacePoints(pos.array, idx.array, DUST_POINTS), 3));
      const pm = makePointDustMaterial(this.renderer.getPixelRatio());
      this.dust = new Points(pg, pm);
      this.dust.renderOrder = 2;
      this.scene.add(this.dust);
      this.partDisposables.push(pg, pm);
    }
  }

  private ensureFieldLook(geom: BufferGeometry): void {
    if (this.fieldMat) return;
    const pos = geom.getAttribute("position"), nrm = geom.getAttribute("normal"), ao = geom.getAttribute("aAo");
    if (!(pos.array instanceof Float32Array) || !(nrm.array instanceof Float32Array) || !(ao.array instanceof Float32Array)) {
      return;
    }
    const v = syntheticVelocity(pos.array, nrm.array, ao.array);
    const colors = new Float32Array(v.length * 3);
    const c = new Color();
    for (let i = 0; i < v.length; i++) {
      const [r, g, b] = cmap(v[i]);
      c.setRGB(r, g, b, SRGBColorSpace); // stored linear, as three expects for vertex colours
      colors[3 * i] = c.r;
      colors[3 * i + 1] = c.g;
      colors[3 * i + 2] = c.b;
    }
    geom.setAttribute("color", new BufferAttribute(colors, 3));
    this.fieldMat = makeFieldMaterial();
    this.partDisposables.push(this.fieldMat);
  }

  private attachWorker(w: Worker): void {
    this.worker?.terminate();
    this.worker = w;
    w.onmessage = (e: MessageEvent<unknown>) => {
      this.onBuilt(e.data);
      w.terminate(); // one bake per worker; frees its heap on T0
      if (this.worker === w) this.worker = null;
    };
    w.onerror = () => this.fail("BUILD_WORKER");
  }

  // ─── Public API ──────────────────────────────────────────────────────────────

  /** A part is being baked off the main thread. */
  get busy(): boolean {
    return this.worker !== null;
  }

  setView(v: StudioView, tween = true): void {
    // Aim a little below the part centre so it sits above the bottom readout pill.
    const c = this.partSphere.center.clone();
    c.y -= this.partSphere.radius * 0.12;
    const r = this.fitDistance();
    const dir: Record<StudioView, [number, number]> = {
      home: [Math.PI / 4, Math.PI / 6],
      front: [0, 0.02],
      right: [Math.PI / 2, 0.02],
      top: [0, Math.PI / 2 - 0.001],
    };
    const [az, el] = dir[v];
    const smooth = tween && !matchMedia("(prefers-reduced-motion: reduce)").matches;
    void this.controls.setLookAt(
      c.x + r * Math.cos(el) * Math.sin(az), c.y + r * Math.sin(el), c.z + r * Math.cos(el) * Math.cos(az),
      c.x, c.y, c.z, smooth,
    );
    this.input();
  }

  /**
   * PNG (base64, no data: prefix) of the part from a canonical view, for an agent's capture_viewport
   * (docs/14 §3). The user's camera is restored before returning: agents never move it (docs/14 §1).
   * Null when no part is loaded.
   */
  capture(view: "iso" | "front" | "top" | "right" | "current", w = 1024, h = 768): string | null {
    if (this.disposed || !this.part) return null;
    // Offscreen at a fixed size: a hidden or tiny window canvas gave 1–2 px blank captures.
    const pos = this.controls.getPosition(new Vector3());
    const target = this.controls.getTarget(new Vector3());
    const aspect = this.camera.aspect;
    this.camera.aspect = w / h;
    this.camera.clearViewOffset();
    this.camera.updateProjectionMatrix();
    if (view !== "current") this.setView(view === "iso" ? "home" : view, false);
    this.controls.update(0);
    const rt = new WebGLRenderTarget(w, h, { samples: 4 });
    const px = new Uint8Array(w * h * 4);
    try {
      this.renderer.setRenderTarget(rt);
      this.renderer.clear();
      this.renderer.render(this.scene, this.camera);
      this.renderer.readRenderTargetPixels(rt, 0, 0, w, h, px);
    } finally {
      this.renderer.setRenderTarget(null);
      rt.dispose();
      this.camera.aspect = aspect;
      this.camera.updateProjectionMatrix();
      void this.controls.setLookAt(pos.x, pos.y, pos.z, target.x, target.y, target.z, false);
      this.controls.update(0);
      this.input(); // redraw the user's own view
    }
    // render targets are linear: encode sRGB like the screen path, and flip rows (GL is bottom-up)
    const lut = new Uint8ClampedArray(256);
    for (let i = 0; i < 256; i++) {
      const c = i / 255;
      lut[i] = Math.round(255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055));
    }
    const img = new ImageData(w, h);
    for (let y = 0; y < h; y++) {
      const src = (h - 1 - y) * w * 4, dst = y * w * 4;
      for (let x = 0; x < w * 4; x += 4) {
        img.data[dst + x] = lut[px[src + x]];
        img.data[dst + x + 1] = lut[px[src + x + 1]];
        img.data[dst + x + 2] = lut[px[src + x + 2]];
        img.data[dst + x + 3] = 255;
      }
    }
    const out = document.createElement("canvas");
    out.width = w;
    out.height = h;
    out.getContext("2d")?.putImageData(img, 0, 0);
    return out.toDataURL("image/png").replace(/^data:image\/png;base64,/, "");
  }

  // ─── Hover and selection (docs/02 §5, Settings → Appearance "selection colour") ─────────────────

  private highlight: "none" | "hover" | "selected" = "none";
  private readonly selectColor = new Color("#0A84FF");
  private readonly raycaster = new Raycaster();

  /** The selection colour (hex). Not the red live accent: that stays reserved for live state. */
  setSelectColor(hex: string): void {
    if (!/^#[0-9a-fA-F]{6}$/.test(hex)) return;
    this.selectColor.set(hex);
    this.applyHighlight();
  }

  /** Tint the part: a slight wash on hover, stronger when selected. */
  setHighlight(h: "none" | "hover" | "selected"): void {
    if (h === this.highlight) return;
    this.highlight = h;
    this.metrics.highlight = h;
    this.applyHighlight();
  }

  private applyHighlight(): void {
    const k = this.highlight === "selected" ? 0.32 : this.highlight === "hover" ? 0.16 : 0;
    for (const m of [this.studioMat, this.fieldMat]) {
      if (!m) continue;
      m.emissive.copy(this.selectColor);
      m.emissiveIntensity = k;
    }
    for (const p of this.partViews) {
      const pk = p.name === this.selectedPart ? 0.32 : p.name === this.hoverPart ? 0.16 : 0;
      p.material.emissive.copy(this.selectColor);
      p.material.emissiveIntensity = pk;
    }
    this.input();
  }

  /**
   * Per-part highlight (docs/08 §4.1): hover wash on one part, stronger tint on the selected one.
   * For a single-mesh design any name highlights the whole part.
   */
  setPartHighlight(hover: string | null, selected: string | null): void {
    this.hoverPart = hover;
    this.selectedPart = selected;
    this.metrics.hoverPart = hover;
    this.metrics.selectedPart = selected;
    const h: "none" | "hover" | "selected" = this.partViews.length > 0
      ? "none"
      : selected ? "selected" : hover ? "hover" : "none";
    this.highlight = h;
    this.metrics.highlight = this.partViews.length > 0 ? (selected ? "selected" : hover ? "hover" : "none") : h;
    this.applyHighlight();
  }

  /**
   * The part under this point (CSS px relative to the canvas): its name, "result" for a
   * single-mesh design, or null. Bounding-sphere reject first; nearest hit wins.
   */
  pick(x: number, y: number): string | null {
    if (!this.part || this.disposed) return null;
    const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
    if (w < 2 || h < 2) return null;
    const multi = this.partViews.length > 0 && this.partsGroup.visible;
    const id = this.gpuPick(x, y, w, h);
    if (id === null) {
      // No GPU readback (context trouble): fall back to a CPU raycast.
      this.raycaster.setFromCamera(new Vector2((x / w) * 2 - 1, -(y / h) * 2 + 1), this.camera);
      if (multi) {
        const hit = this.raycaster.intersectObjects(this.partViews.map((p) => p.mesh), false)[0]?.object;
        return hit ? this.partViews.find((p) => p.mesh === hit)?.name ?? null : null;
      }
      return this.raycaster.intersectObject(this.part, false).length > 0 ? "result" : null;
    }
    if (id === 0) return null;
    return multi ? this.partViews[id - 1]?.name ?? null : "result";
  }

  /**
   * GPU picking: render the id-coloured pick scene for the one pixel under the cursor into a 1×1
   * target and read it back. Cost is one tiny draw, independent of triangle count (a CPU raycast
   * over a 700 k-triangle part took milliseconds per hover). 0 = background, k = part k (1-based).
   */
  private gpuPick(x: number, y: number, w: number, h: number): number | null {
    const t0 = performance.now();
    const gl = this.renderer.getContext();
    if (gl.isContextLost()) return null;
    const multi = this.partViews.length > 0 && this.partsGroup.visible;
    const sources = multi ? this.partViews.map((p) => p.mesh) : this.part ? [this.part] : [];
    if (this.pickMeshes.length !== sources.length || this.pickMeshes.some((p, i) => p.source !== sources[i])) {
      for (const p of this.pickMeshes) {
        this.pickScene.remove(p.mesh);
        p.material.dispose();
      }
      this.pickMeshes = sources.map((source, i) => {
        // ids are exact bytes: a linear colour is written to the 8-bit target unconverted
        const material = new MeshBasicMaterial();
        material.color.setRGB((i + 1) / 255, 0, 0, LinearSRGBColorSpace);
        const mesh = new Mesh(source.geometry, material);
        mesh.matrixAutoUpdate = false;
        this.pickScene.add(mesh);
        return { mesh, source, material };
      });
    }
    for (const p of this.pickMeshes) {
      p.source.updateWorldMatrix(true, false);
      p.mesh.matrix.copy(p.source.matrixWorld);
      p.mesh.matrixWorld.copy(p.source.matrixWorld);
      p.mesh.visible = p.source.visible || (!multi && p.source === this.part);
    }
    this.pickRT ??= new WebGLRenderTarget(1, 1);
    const clear = this.renderer.getClearColor(new Color()), alpha = this.renderer.getClearAlpha();
    try {
      this.camera.setViewOffset(w, h, Math.floor(x), Math.floor(y), 1, 1);
      this.renderer.setRenderTarget(this.pickRT);
      this.renderer.setClearColor(0x000000, 0);
      this.renderer.clear();
      this.renderer.render(this.pickScene, this.camera);
      this.renderer.readRenderTargetPixels(this.pickRT, 0, 0, 1, 1, this.pickPx);
    } catch {
      return null;
    } finally {
      this.renderer.setRenderTarget(null);
      this.renderer.setClearColor(clear, alpha);
      this.camera.clearViewOffset();
    }
    this.metrics.pickMs = performance.now() - t0;
    return this.pickPx[3] === 0 ? 0 : this.pickPx[0];
  }

  /** Is any part under this point (CSS px relative to the canvas)? */
  hitTest(x: number, y: number): boolean {
    return this.pick(x, y) !== null;
  }

  resize(): void {
    const w = Math.max(1, this.canvas.clientWidth);
    const h = Math.max(1, this.canvas.clientHeight);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.applyPixelRatio();
    this.input();
  }

  getMetrics(): StudioMetrics {
    const sorted = [...this.frameTimes].sort((a, b) => a - b);
    const pct = (p: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : null);
    return {
      ...this.metrics,
      mode: this.mode,
      renderScale: this.renderScale,
      pixelRatio: this.renderer.getPixelRatio(),
      frameMsP50: pct(0.5),
      frameMsP95: pct(0.95),
    };
  }

  resetFrameStats(): void {
    this.frameTimes = [];
    this.metrics.interactiveFrames = 0;
  }

  /** Programmatic orbit for tests and turntable: rotate by radians, instantly. */
  orbitBy(azimuthRad: number, polarRad = 0): void {
    void this.controls.rotate(azimuthRad, polarRad, false);
    this.input();
  }

  dispose(): void {
    this.disposed = true;
    if (this.raf !== null) cancelAnimationFrame(this.raf);
    this.worker?.terminate();
    this.canvas.removeEventListener("webglcontextlost", this.onContextLost);
    this.controls.dispose();
    this.part?.geometry.dispose();
    this.clearPartViews();
    for (const p of this.pickMeshes) p.material.dispose();
    this.pickRT?.dispose();
    this.gizmo?.dispose();
    for (const d of this.partDisposables) d.dispose();
    for (const d of this.disposables) d.dispose();
    this.accRT?.dispose();
    this.frameRT?.dispose();
    this.blendMat.dispose();
    this.presentMat.dispose();
    this.quad.geometry.dispose();
    this.pmrem.dispose();
    this.renderer.dispose();
  }

  /** Distance that frames the part's bounding sphere in the narrower FOV axis. */
  private fitDistance(): number {
    const halfV = (this.camera.fov * Math.PI) / 360;
    const halfH = Math.atan(Math.tan(halfV) * this.camera.aspect);
    return (this.partSphere.radius * 0.98) / Math.sin(Math.min(halfV, halfH));
  }

  // ─── Build result ────────────────────────────────────────────────────────────

  private clearPartViews(): void {
    this.gizmo?.detach();
    for (const p of this.partViews) {
      this.partsGroup.remove(p.anchor);
      p.mesh.geometry.dispose();
      p.material.dispose();
    }
    this.partViews = [];
    this.metrics.parts = 0;
  }

  /**
   * Show nothing (a project switch, a project without parts): parts, floor and looks go, the
   * camera stays. The next load fills the view again.
   */
  clear(): void {
    if (this.disposed) return;
    this.worker?.terminate();
    this.worker = null;
    this.clearPartViews();
    this.clearMeasure();
    for (const o of [this.part, this.floor, this.xray, this.dust]) if (o) this.scene.remove(o);
    this.part?.geometry.dispose();
    this.part = null;
    this.floor = null;
    this.xray = null;
    this.dust = null;
    this.studioMat = null;
    this.fieldMat = null;
    for (const d of this.partDisposables) d.dispose();
    this.partDisposables = [];
    this.metrics.triangles = 0;
    this.metrics.vertices = 0;
    this.metrics.volumeCm3 = null;
    this.setMode("loading");
    this.input();
  }

  // ─── Part transforms (docs/08 §4.2) ───────────────────────────────────────────

  /** Last known transform per part (engine frame), applied to new meshes as they load. */
  private partTrs = new Map<string, EngineTrs>();

  private applyTrs(p: PartView, trs: EngineTrs): void {
    const s = trsToStudio(trs);
    p.handle.position.copy(s.t);
    p.handle.quaternion.copy(s.q);
    p.handle.scale.copy(s.s);
  }

  /** The scene's transforms (scene.patch from any actor): parts move to them at once. */
  setPartTransforms(map: ReadonlyMap<string, EngineTrs>): void {
    this.partTrs = new Map(map);
    if (this.gizmoDragging) return; // the user's drag wins until release
    for (const p of this.partViews) {
      const trs = map.get(p.name);
      if (trs) this.applyTrs(p, trs);
      else {
        p.handle.position.set(0, 0, 0);
        p.handle.quaternion.identity();
        p.handle.scale.set(1, 1, 1);
      }
    }
    this.input();
  }

  private gizmo: TransformControls | null = null;
  private gizmoDragging = false;
  private gizmoStart: { t: Vector3; q: Quaternion } | null = null;
  private gizmoSnap = { translate: 1, rotateDeg: 15, scale: 0.05 };
  private gizmoTarget: string | null = null;

  /**
   * Show the move / rotate / scale gizmo on a part (null or "none" hides it). Snapping: translate
   * in mm, rotate in degrees, scale as a fraction; null turns that snap off (docs/08 §4.2).
   */
  setGizmo(mode: GizmoMode, partName: string | null): void {
    const view = partName ? this.partViews.find((p) => p.name === partName) : undefined;
    if (mode === "none" || !view) {
      this.gizmo?.detach();
      this.gizmoTarget = null;
      this.input();
      return;
    }
    if (!this.gizmo) {
      const g = new TransformControls(this.camera, this.canvas);
      g.setSize(0.9);
      g.addEventListener("dragging-changed", (e) => {
        const dragging = e.value === true;
        this.gizmoDragging = dragging;
        this.controls.enabled = !dragging; // the camera must not orbit while a part is dragged
        const target = this.partViews.find((p) => p.name === this.gizmoTarget);
        if (!target) return;
        if (dragging) {
          this.gizmoStart = { t: target.handle.position.clone(), q: target.handle.quaternion.clone() };
        } else {
          const trs = trsFromStudio(target.handle.position, target.handle.quaternion, target.handle.scale);
          this.partTrs.set(target.name, trs);
          this.cb.onTransformEnd?.(target.name, trs);
          this.gizmoStart = null;
        }
      });
      g.addEventListener("objectChange", () => {
        const target = this.partViews.find((p) => p.name === this.gizmoTarget);
        if (target && this.gizmoStart) {
          const d = target.handle.position.clone().sub(this.gizmoStart.t);
          const deg = (target.handle.quaternion.angleTo(this.gizmoStart.q) * 180) / Math.PI;
          this.cb.onTransformLive?.(target.name, { dx: d.x, dy: -d.z, dz: d.y, deg });
        }
        this.input();
      });
      g.addEventListener("change", () => this.input());
      this.scene.add(g.getHelper());
      this.gizmo = g;
    }
    this.gizmo.setMode(mode);
    this.applySnap();
    if (this.gizmo.object !== view.handle) this.gizmo.attach(view.handle);
    this.gizmoTarget = view.name;
    this.input();
  }

  /** The pointer is on a gizmo handle (or dragging it): clicks there are not selections. */
  gizmoHot(): boolean {
    return !!this.gizmo && this.gizmoTarget !== null && (this.gizmoDragging || this.gizmo.axis !== null);
  }

  /** Snapping: fine = Shift (0.1 mm, 1°), off = Ctrl, else 1 mm / 15° (docs/08 §4.2). */
  setSnapping(level: "normal" | "fine" | "off"): void {
    this.gizmoSnap = level === "off"
      ? { translate: 0, rotateDeg: 0, scale: 0 }
      : level === "fine"
      ? { translate: 0.1, rotateDeg: 1, scale: 0.01 }
      : { translate: 1, rotateDeg: 15, scale: 0.05 };
    this.applySnap();
  }

  /** Gizmo axes along the world or along the part (Q toggles, docs/08 §4.2). */
  setGizmoSpace(space: "world" | "local"): void {
    this.gizmo?.setSpace(space);
    this.input();
  }

  private applySnap(): void {
    if (!this.gizmo) return;
    const s = this.gizmoSnap;
    this.gizmo.setTranslationSnap(s.translate || null);
    this.gizmo.setRotationSnap(s.rotateDeg ? (s.rotateDeg * Math.PI) / 180 : null);
    this.gizmo.setScaleSnap(s.scale || null);
  }

  /** Set a part's offset exactly (numeric entry), keeping its rotation and scale. Engine frame, mm. */
  setPartOffset(name: string, t: [number, number, number]): EngineTrs | null {
    const p = this.partViews.find((v) => v.name === name);
    if (!p) return null;
    p.handle.position.set(t[0], t[2], -t[1]);
    const trs = trsFromStudio(p.handle.position, p.handle.quaternion, p.handle.scale);
    this.partTrs.set(name, trs);
    this.input();
    return trs;
  }

  /** A part's current transform (engine frame), or null. */
  partTransform(name: string): EngineTrs | null {
    const p = this.partViews.find((v) => v.name === name);
    return p ? trsFromStudio(p.handle.position, p.handle.quaternion, p.handle.scale) : null;
  }

  // ─── Section (docs/02 §5 tools) ───────────────────────────────────────────────

  private sectionPlane: Plane | null = null;

  /**
   * Cut every part with a horizontal plane at `frac` of the part height (0 = floor, 1 = top);
   * null removes the cut. Shows wall thicknesses and inner channels.
   */
  setSection(frac: number | null): void {
    const mats = [this.studioMat, this.fieldMat, ...this.partViews.map((p) => p.material)]
      .filter((m): m is MeshStandardMaterial => m !== null);
    if (frac === null) {
      this.sectionPlane = null;
      this.renderer.localClippingEnabled = false;
      for (const m of mats) m.clippingPlanes = null;
    } else {
      const box = new Box3();
      if (this.partViews.length > 0) for (const p of this.partViews) box.expandByObject(p.mesh);
      else if (this.part) box.expandByObject(this.part);
      const y = box.min.y + (box.max.y - box.min.y) * Math.min(1, Math.max(0, frac));
      this.sectionPlane ??= new Plane(new Vector3(0, -1, 0), y);
      this.sectionPlane.constant = y;
      this.renderer.localClippingEnabled = true;
      for (const m of mats) {
        m.clippingPlanes = [this.sectionPlane];
        m.clipShadows = true;
        m.side = 2; // DoubleSide: the inside walls show through the cut
      }
    }
    for (const m of mats) m.needsUpdate = true;
    this.input();
  }

  // ─── Measure (two points, mm) ─────────────────────────────────────────────────

  private measurePts: Vector3[] = [];
  private measureObjs: Array<Mesh | Line> = [];

  private clearMeasure(): void {
    for (const o of this.measureObjs) {
      this.scene.remove(o);
      o.geometry.dispose();
      const m = o.material;
      if (!Array.isArray(m)) m.dispose();
    }
    this.measureObjs = [];
    this.measurePts = [];
  }

  /** The surface point under the cursor (CPU raycast once per click; GPU picking only gives ids). */
  surfacePoint(x: number, y: number): Vector3 | null {
    const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
    if (w < 2 || h < 2) return null;
    this.raycaster.setFromCamera(new Vector2((x / w) * 2 - 1, -(y / h) * 2 + 1), this.camera);
    const targets = this.partViews.length > 0 ? this.partViews.filter((p) => p.mesh.visible).map((p) => p.mesh) : this.part ? [this.part] : [];
    const hit = this.raycaster.intersectObjects(targets, false)[0];
    return hit ? hit.point.clone() : null;
  }

  /** Measure tool click: first point, second point (distance), third starts over. */
  measureAt(x: number, y: number): void {
    const p = this.surfacePoint(x, y);
    if (!p) return;
    if (this.measurePts.length >= 2) this.clearMeasure();
    this.measurePts.push(p);
    const r = Math.max(0.4, this.partSphere.radius * 0.012);
    const dot = new Mesh(new SphereGeometry(r, 12, 8), new MeshBasicMaterial({ color: this.selectColor, depthTest: false }));
    dot.position.copy(p);
    dot.renderOrder = 10;
    this.scene.add(dot);
    this.measureObjs.push(dot);
    if (this.measurePts.length === 2) {
      const [a, b] = this.measurePts;
      const line = new Line(new BufferGeometry().setFromPoints([a, b]), new LineBasicMaterial({ color: this.selectColor, depthTest: false }));
      line.renderOrder = 10;
      this.scene.add(line);
      this.measureObjs.push(line);
      const toEngine = (v: Vector3): [number, number, number] => [v.x, -v.z, v.y];
      this.cb.onMeasure?.({ mm: a.distanceTo(b), a: toEngine(a), b: toEngine(b) });
    }
    this.input();
  }

  /** Leave the measure tool: markers go. */
  endMeasure(): void {
    this.clearMeasure();
    this.cb.onMeasure?.(null);
    this.input();
  }

  /** One mesh per part over views of the combined baked buffers (no copies except rebased indices). */
  private buildPartViews(geom: BufferGeometry, ranges: PartRangeMsg[], brush: Texture): void {
    const pos = geom.getAttribute("position").array;
    const nrm = geom.getAttribute("normal").array;
    const ao = geom.getAttribute("aAo").array;
    const curv = geom.getAttribute("aCurv").array;
    const idx = geom.getIndex()?.array;
    if (!(pos instanceof Float32Array) || !(nrm instanceof Float32Array) || !(ao instanceof Float32Array) ||
      !(curv instanceof Float32Array) || !(idx instanceof Uint32Array)) return;
    for (const r of ranges) {
      const g = new BufferGeometry();
      g.setAttribute("position", new BufferAttribute(pos.subarray(r.vStart * 3, (r.vStart + r.vCount) * 3), 3));
      g.setAttribute("normal", new BufferAttribute(nrm.subarray(r.vStart * 3, (r.vStart + r.vCount) * 3), 3));
      g.setAttribute("aAo", new BufferAttribute(ao.subarray(r.vStart, r.vStart + r.vCount), 1));
      g.setAttribute("aCurv", new BufferAttribute(curv.subarray(r.vStart, r.vStart + r.vCount), 1));
      const local = new Uint32Array(r.iCount);
      for (let i = 0; i < r.iCount; i++) local[i] = idx[r.iStart + i] - r.vStart;
      g.setIndex(new BufferAttribute(local, 1));
      g.computeBoundingSphere();
      g.computeBoundingBox();
      const { material } = makeAluminium(brush);
      const look = materialLook(this.pendingMaterials.get(r.name) ?? "");
      material.color.setHex(look.color);
      material.metalness = look.metalness;
      material.roughness = look.roughness;
      const mesh = new Mesh(g, material);
      mesh.name = r.name;
      const centre = (g.boundingBox ?? new Box3()).getCenter(new Vector3());
      const anchor = new Group(), handle = new Group();
      anchor.position.copy(centre);
      mesh.position.copy(centre).negate();
      handle.add(mesh);
      anchor.add(handle);
      this.partsGroup.add(anchor);
      const view: PartView = { name: r.name, anchor, handle, mesh, material, centre };
      this.partViews.push(view);
      const trs = this.partTrs.get(r.name);
      if (trs) this.applyTrs(view, trs);
    }
    this.metrics.parts = this.partViews.length;
  }

  private onBuilt(data: unknown): void {
    if (this.disposed) return;
    if (!isHeadBuild(data)) { this.fail("LOAD_PARSE"); return; }
    const ranges = partRanges(data);
    // Replace any previous part (live mode loads one mesh per validated build).
    if (this.part) { this.scene.remove(this.part); this.part.geometry.dispose(); this.part = null; }
    if (this.floor) { this.scene.remove(this.floor); this.floor = null; }
    if (this.xray) { this.scene.remove(this.xray); this.xray = null; }
    if (this.dust) { this.scene.remove(this.dust); this.dust = null; }
    this.clearPartViews();
    this.fieldMat = null;
    this.studioMat = null;
    for (const d of this.partDisposables) d.dispose();
    this.partDisposables = [];
    if (this.mode === "error") { this.metrics.errorCode = null; this.setMode("loading"); }
    const geom = new BufferGeometry();
    geom.setAttribute("position", new BufferAttribute(data.positions, 3));
    geom.setAttribute("normal", new BufferAttribute(data.normals, 3));
    geom.setAttribute("aAo", new BufferAttribute(data.ao, 1));
    geom.setAttribute("aCurv", new BufferAttribute(data.curv, 1));
    geom.setIndex(new BufferAttribute(data.indices, 1));
    geom.computeBoundingSphere();
    geom.computeBoundingBox();

    const brush = makeBrushTexture();
    const { material } = makeAluminium(brush);
    this.partDisposables.push(brush, material);
    this.studioMat = material;
    this.part = new Mesh(geom, material);
    this.scene.add(this.part);
    if (!this.partsGroup.parent) this.scene.add(this.partsGroup);
    if (ranges && ranges.length > 0) {
      this.buildPartViews(geom, ranges, brush);
      for (const p of this.partViews) p.mesh.visible = !this.hiddenNames.has(p.name);
    }

    const box = geom.boundingBox ?? new Box3();
    box.getBoundingSphere(this.partSphere);
    const diag = box.min.distanceTo(box.max);

    const shadowTex: Texture = makeShadowTexture(data.shadow, data.shadowW, data.shadowH);
    const floorMat = makeFloorMaterial({
      shadow: shadowTex,
      shadowMin: new Vector2(data.shadowMinX, data.shadowMinZ),
      shadowSize: new Vector2(data.shadowSizeX, data.shadowSizeZ),
      radius: 6 * diag,
    });
    const floorGeom = new CircleGeometry(6 * diag, 96);
    floorGeom.rotateX(-Math.PI / 2);
    const floor = new Mesh(floorGeom, floorMat);
    floor.renderOrder = -1;
    this.scene.add(floor);
    this.floor = floor;
    this.partDisposables.push(shadowTex, floorMat, floorGeom);

    this.camera.near = diag * 0.02;
    this.camera.far = diag * 40;
    this.camera.updateProjectionMatrix();

    this.metrics.buildMs = data.totalMs;
    this.metrics.bakeTimings = data.timings;
    this.metrics.prep = prepInfo(data);
    this.metrics.triangles = data.indices.length / 3;
    this.metrics.vertices = data.positions.length / 3;
    this.metrics.volumeCm3 = data.volumeCm3;
    this.applyStyle(); // a style chosen before the part arrived applies now
    this.setExplode(this.explode, false); // keep the exploded view across rebuilds
    this.applyHighlight(); // keep hover/selection tint across rebuilds
    this.setView("home", false);
    if (this.explode > 0) this.fitExploded(false); // a rebuild keeps the exploded parts in frame
    this.cb.onPart?.({ volumeCm3: data.volumeCm3, triangles: this.metrics.triangles, bakeMs: data.totalMs });
  }

  private fail(code: string): void {
    this.metrics.errorCode = code;
    this.setMode("error");
  }

  private readonly onContextLost = (e: Event) => {
    e.preventDefault();
    this.fail("CONTEXT_LOST");
  };

  // ─── Frame loop (render on demand) ──────────────────────────────────────────

  private input(): void {
    this.lastInputAt = performance.now();
    this.accumK = 0;
    this.needsDraw = true;
    this.request();
  }

  private request(): void {
    if (this.raf !== null || this.disposed) return;
    this.raf = requestAnimationFrame(this.frame);
  }

  private readonly frame = (now: number) => {
    this.raf = null;
    if (this.disposed || this.mode === "error") return;
    const dt = this.lastFrameAt ? Math.min(0.1, (now - this.lastFrameAt) / 1000) : 1 / 60;
    const moved = this.controls.update(dt);
    if (moved) { this.needsDraw = true; this.accumK = 0; this.lastInputAt = now; }

    if (this.needsDraw) {
      this.drawInteractive(now);
      this.needsDraw = false;
      this.request();
    } else if (this.part && now - this.lastInputAt >= T0.idleMs) {
      if (this.renderScale < 1) { this.renderScale = 1; this.applyPixelRatio(); }
      if (this.accumOk && this.accumK < T0.accumFrames) {
        this.drawAccum();
        this.request();
      } else {
        this.setMode("converged"); // GPU idle from here
      }
    } else {
      this.request(); // waiting for idle threshold
    }
    this.lastFrameAt = now;
  };

  private drawInteractive(now: number): void {
    // Dynamic resolution (docs/10 §3): frames over 33 ms lower the render scale.
    if (this.lastFrameAt && this.mode === "interactive") {
      const ft = now - this.lastFrameAt;
      if (ft < 250) {
        this.frameTimes.push(ft);
        if (this.frameTimes.length > 600) this.frameTimes.shift();
        this.metrics.interactiveFrames++;
        this.slowStreak = ft > T0.slowFrameMs ? this.slowStreak + 1 : 0;
        if (this.slowStreak >= 8 && this.renderScale > T0.minScale) {
          this.renderScale = Math.max(T0.minScale, this.renderScale - 0.1);
          this.slowStreak = 0;
          this.applyPixelRatio();
        }
      }
    }
    this.renderer.setRenderTarget(null);
    this.renderer.render(this.scene, this.camera);
    this.metrics.drawCalls = this.renderer.info.render.calls;
    this.afterDraw();
    this.setMode(this.part ? "interactive" : "loading");
  }

  private ensureTargets(): void {
    const size = this.renderer.getDrawingBufferSize(new Vector2());
    if (this.accRT && this.accRT.width === size.x && this.accRT.height === size.y) return;
    this.accRT?.dispose();
    this.frameRT?.dispose();
    this.accRT = new WebGLRenderTarget(size.x, size.y, { type: HalfFloatType, depthBuffer: false });
    this.frameRT = new WebGLRenderTarget(size.x, size.y, { type: HalfFloatType, depthBuffer: true });
  }

  private drawAccum(): void {
    this.ensureTargets();
    if (!this.accRT || !this.frameRT) return;
    const k = this.accumK + 1;
    const size = this.renderer.getDrawingBufferSize(new Vector2());
    const [jx, jy] = HALTON[this.accumK % HALTON.length];
    this.camera.setViewOffset(size.x, size.y, jx, jy, size.x, size.y);
    this.renderer.setRenderTarget(this.frameRT);
    this.renderer.render(this.scene, this.camera);
    this.camera.clearViewOffset();

    this.blendMat.uniforms.tFrame.value = this.frameRT.texture;
    this.blendMat.uniforms.uWeight.value = 1 / k;
    this.quad.material = this.blendMat;
    this.renderer.setRenderTarget(this.accRT);
    this.renderer.autoClear = false;
    this.renderer.render(this.quadScene, this.quadCam);
    this.renderer.autoClear = true;

    this.presentMat.uniforms.tAcc.value = this.accRT.texture;
    this.quad.material = this.presentMat;
    this.renderer.setRenderTarget(null);
    this.renderer.render(this.quadScene, this.quadCam);

    this.accumK = k;
    this.metrics.accumFrames = k;
    this.setMode(k >= T0.accumFrames ? "converged" : "accumulating");
  }

  private afterDraw(): void {
    if (this.metrics.firstFrameMs === null && this.part) {
      this.metrics.firstFrameMs = performance.now() - this.t0;
    }
    if (this.cb.onCamera) this.cb.onCamera(this.camera.matrixWorld.elements);
  }

  private applyPixelRatio(): void {
    const pr = Math.min(window.devicePixelRatio || 1, T0.maxPixelRatio) * this.renderScale;
    this.renderer.setPixelRatio(pr);
    this.renderer.setSize(Math.max(1, this.canvas.clientWidth), Math.max(1, this.canvas.clientHeight), false);
  }

  private setMode(m: RenderMode): void {
    if (m === this.mode) return;
    this.mode = m;
    this.metrics.mode = m;
    this.cb.onMode?.(m);
  }
}
