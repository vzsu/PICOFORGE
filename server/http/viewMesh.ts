// server/http/viewMesh.ts — viewport meshes, simplified once per build and cached (docs/10, docs/12)
// The engine writes view/<name>.pfm (indexed, full resolution). Here each build's meshes are
// simplified together to the T0 triangle budget and saved as view/<name>.lod.pfm, so every window
// that opens the part fetches a small mesh and does no simplification of its own. Builds from
// before PFM existed (STL only) get the same treatment on first open.
//
// meshoptimizer (MIT) is loaded from the app's installed copy: no extra download. Without it the
// server serves the full-resolution PFM and the browser worker simplifies instead.

import { join } from "jsr:@std/path@^1.0.0";
import { makeLogger } from "../log.ts";

const log = makeLogger("view-mesh");

/** Triangles on screen for a whole build on a T0 machine (app meshPrep.ts uses the same number). */
export const VIEW_TRIANGLE_BUDGET = 300_000;
const MIN_PART_TRIANGLES = 4_000;
const MAX_RELATIVE_ERROR = 0.002;

interface Simplifier {
  ready: Promise<void>;
  simplify(
    indices: Uint32Array,
    positions: Float32Array,
    stride: number,
    targetIndexCount: number,
    targetError: number,
  ): [Uint32Array, number];
}

function isSimplifier(v: unknown): v is Simplifier {
  return typeof v === "object" && v !== null && "simplify" in v &&
    typeof v.simplify === "function" &&
    "ready" in v && v.ready instanceof Promise;
}

let simplifier: Promise<Simplifier | null> | null = null;
function loadSimplifier(): Promise<Simplifier | null> {
  simplifier ??= (async () => {
    try {
      const url =
        new URL("../../app/node_modules/meshoptimizer/meshopt_simplifier.js", import.meta.url).href;
      const mod: unknown = await import(url);
      const s = typeof mod === "object" && mod !== null && "MeshoptSimplifier" in mod
        ? mod.MeshoptSimplifier
        : null;
      if (!isSimplifier(s)) return null;
      await s.ready;
      return s;
    } catch (e) {
      log.warn("meshoptimizer unavailable; windows simplify on their own", { error: String(e) });
      return null;
    }
  })();
  return simplifier;
}

export interface Mesh {
  positions: Float32Array;
  indices: Uint32Array;
}

/** PFM1 bytes → mesh (engine frame). Throws on a malformed file. */
export function readPfm(bytes: Uint8Array): Mesh {
  const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const dv = new DataView(buf);
  const magic = buf.byteLength >= 36 ? dv.getUint32(0, true) : 0;
  if (magic !== 0x314d4650 && magic !== 0x324d4650) throw new Error("not a PFM mesh");
  const stride = magic === 0x324d4650 ? 24 : 12; // PFM2 carries normals after the positions
  const nv = dv.getUint32(4, true), nt = dv.getUint32(8, true);
  if (36 + stride * nv + 12 * nt !== buf.byteLength) throw new Error("PFM size mismatch");
  return {
    positions: new Float32Array(buf, 36, nv * 3),
    indices: new Uint32Array(buf, 36 + stride * nv, nt * 3),
  };
}

export function encodePfm(m: Mesh): Uint8Array {
  const nv = m.positions.length / 3, nt = m.indices.length / 3;
  const out = new Uint8Array(36 + 12 * nv + 12 * nt);
  const dv = new DataView(out.buffer);
  out.set([0x50, 0x46, 0x4d, 0x31]); // "PFM1"
  dv.setUint32(4, nv, true);
  dv.setUint32(8, nt, true);
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < m.positions.length; i += 3) {
    for (let a = 0; a < 3; a++) {
      min[a] = Math.min(min[a], m.positions[i + a]);
      max[a] = Math.max(max[a], m.positions[i + a]);
    }
  }
  [...min, ...max].forEach((v, i) => dv.setFloat32(12 + 4 * i, nv ? v : 0, true));
  new Float32Array(out.buffer, 36, nv * 3).set(m.positions);
  new Uint32Array(out.buffer, 36 + 12 * nv, nt * 3).set(m.indices);
  return out;
}

/**
 * Normals with sharp edges kept (crease angle): at each corner average only the faces around the
 * vertex within `creaseDeg` of that face; split the vertex where corners disagree. Done once per
 * build here, so windows never pay for it (app meshPrep.ts has the same for old files).
 */
export function creaseNormals(m: Mesh, creaseDeg = 55): Mesh & { normals: Float32Array } {
  const { positions, indices } = m;
  const nv = positions.length / 3, nt = indices.length / 3;
  const fn = new Float32Array(nt * 3), un = new Float32Array(nt * 3);
  for (let t = 0; t < nt; t++) {
    const a = 3 * indices[3 * t], b = 3 * indices[3 * t + 1], c = 3 * indices[3 * t + 2];
    const ux = positions[b] - positions[a],
      uy = positions[b + 1] - positions[a + 1],
      uz = positions[b + 2] - positions[a + 2];
    const vx = positions[c] - positions[a],
      vy = positions[c + 1] - positions[a + 1],
      vz = positions[c + 2] - positions[a + 2];
    const x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx;
    const l = Math.hypot(x, y, z) || 1;
    fn[3 * t] = x;
    fn[3 * t + 1] = y;
    fn[3 * t + 2] = z;
    un[3 * t] = x / l;
    un[3 * t + 1] = y / l;
    un[3 * t + 2] = z / l;
  }
  const start = new Uint32Array(nv + 1);
  for (let i = 0; i < indices.length; i++) start[indices[i] + 1]++;
  for (let v = 0; v < nv; v++) start[v + 1] += start[v];
  const fill = start.slice(0, nv);
  const faces = new Uint32Array(indices.length);
  for (let i = 0; i < indices.length; i++) faces[fill[indices[i]]++] = (i / 3) | 0;
  const cos = Math.cos((creaseDeg * Math.PI) / 180);
  const outPos = new Float32Array(indices.length * 3),
    outNrm = new Float32Array(indices.length * 3);
  const outIdx = new Uint32Array(indices.length);
  const head = new Int32Array(nv).fill(-1), next = new Int32Array(indices.length);
  let count = 0;
  for (let t = 0; t < nt; t++) {
    const tx = un[3 * t], ty = un[3 * t + 1], tz = un[3 * t + 2];
    for (let k = 0; k < 3; k++) {
      const v = indices[3 * t + k];
      let x = 0, y = 0, z = 0;
      for (let j = start[v]; j < start[v + 1]; j++) {
        const f = faces[j];
        if (un[3 * f] * tx + un[3 * f + 1] * ty + un[3 * f + 2] * tz >= cos) {
          x += fn[3 * f];
          y += fn[3 * f + 1];
          z += fn[3 * f + 2];
        }
      }
      const l = Math.hypot(x, y, z) || 1;
      x /= l;
      y /= l;
      z /= l;
      let hit = -1;
      for (let c = head[v]; c >= 0; c = next[c]) {
        if (outNrm[3 * c] * x + outNrm[3 * c + 1] * y + outNrm[3 * c + 2] * z > 0.999) {
          hit = c;
          break;
        }
      }
      if (hit < 0) {
        hit = count++;
        outPos.set(positions.subarray(3 * v, 3 * v + 3), 3 * hit);
        outNrm[3 * hit] = x;
        outNrm[3 * hit + 1] = y;
        outNrm[3 * hit + 2] = z;
        next[hit] = head[v];
        head[v] = hit;
      }
      outIdx[3 * t + k] = hit;
    }
  }
  return {
    positions: outPos.slice(0, 3 * count),
    normals: outNrm.slice(0, 3 * count),
    indices: outIdx,
  };
}

/**
 * PFM2 = PFM1 plus unit normals after the positions ("PFM2", same header, then f32 positions,
 * f32 normals, u32 indices): the viewport reads it without computing anything.
 */
export function encodePfm2(m: Mesh & { normals: Float32Array }): Uint8Array {
  const nv = m.positions.length / 3, nt = m.indices.length / 3;
  const base = encodePfm(m);
  const out = new Uint8Array(36 + 24 * nv + 12 * nt);
  out.set(base.subarray(0, 36 + 12 * nv));
  out.set([0x50, 0x46, 0x4d, 0x32]); // "PFM2"
  new Float32Array(out.buffer, 36 + 12 * nv, nv * 3).set(m.normals);
  new Uint32Array(out.buffer, 36 + 24 * nv, nt * 3).set(m.indices);
  return out;
}

/** Binary STL → welded indexed mesh (integer-keyed hash; engine frame kept). */
export function readStl(bytes: Uint8Array): Mesh {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 84) throw new Error("STL too short");
  const n = dv.getUint32(80, true);
  if (84 + 50 * n !== bytes.byteLength) throw new Error("not a binary STL");
  let cap = 1;
  while (cap < n * 3) cap <<= 1;
  const table = new Int32Array(cap).fill(-1);
  const keys = new Int32Array(n * 9);
  const pos = new Float32Array(n * 9);
  const indices = new Uint32Array(n * 3);
  let nv = 0;
  for (let t = 0; t < n; t++) {
    for (let v = 0; v < 3; v++) {
      const o = 84 + 50 * t + 12 + 12 * v;
      const fx = dv.getFloat32(o, true),
        fy = dv.getFloat32(o + 4, true),
        fz = dv.getFloat32(o + 8, true);
      const x = Math.round(fx * 1e4), y = Math.round(fy * 1e4), z = Math.round(fz * 1e4);
      let h = (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) &
        (cap - 1);
      for (;;) {
        const e = table[h];
        if (e < 0) {
          table[h] = nv;
          keys.set([x, y, z], 3 * nv);
          pos.set([fx, fy, fz], 3 * nv);
          indices[3 * t + v] = nv++;
          break;
        }
        if (keys[3 * e] === x && keys[3 * e + 1] === y && keys[3 * e + 2] === z) {
          indices[3 * t + v] = e;
          break;
        }
        h = (h + 1) & (cap - 1);
      }
    }
  }
  return { positions: pos.slice(0, 3 * nv), indices };
}

function compact(positions: Float32Array, indices: Uint32Array): Mesh {
  const remap = new Int32Array(positions.length / 3).fill(-1);
  let n = 0;
  const idx = new Uint32Array(indices.length);
  for (let i = 0; i < indices.length; i++) {
    const v = indices[i];
    if (remap[v] < 0) remap[v] = n++;
    idx[i] = remap[v];
  }
  const pos = new Float32Array(3 * n);
  for (let v = 0; v < remap.length; v++) {
    if (remap[v] >= 0) pos.set(positions.subarray(3 * v, 3 * v + 3), 3 * remap[v]);
  }
  return { positions: pos, indices: idx };
}

/**
 * Triangles each mesh may keep. Meshes whose proportional share falls under the floor keep the
 * floor (small parts keep their shape) and reserve it first; the rest of the budget is split among
 * the others by size, so the total stays within the budget.
 */
export function budgetShares(tris: number[], budget: number, floor: number): number[] {
  const total = tris.reduce((a, t) => a + t, 0);
  if (total <= budget) return [...tris];
  const shares = new Array<number>(tris.length).fill(0);
  let reserved = 0, flexTotal = 0;
  tris.forEach((t, i) => {
    if ((budget * t) / total < floor) {
      shares[i] = Math.min(t, floor);
      reserved += shares[i];
    } else flexTotal += t;
  });
  const rest = Math.max(0, budget - reserved);
  tris.forEach((t, i) => {
    if (shares[i] === 0) {
      shares[i] = Math.min(t, Math.max(floor, Math.round((rest * t) / flexTotal)));
    }
  });
  return shares;
}

/** Where a build's viewport mesh for `name` lives ("part" = the whole build). */
export const lodPath = (runDir: string, name: string) => join(runDir, "view", `${name}.lod.pfm`);

async function exists(p: string): Promise<boolean> {
  try {
    return (await Deno.stat(p)).isFile;
  } catch {
    return false;
  }
}

const inFlight = new Map<string, Promise<void>>();

/**
 * Write view/<name>.lod.pfm for each name (part names, or ["part"] for a single-mesh build),
 * simplifying them together to the budget. Source: view/<name>.pfm, else the STL (old builds).
 * Idempotent and deduplicated per run; failures are logged and leave the full mesh in place.
 */
export function prepareViewMeshes(
  runDir: string,
  names: string[],
  budget = VIEW_TRIANGLE_BUDGET,
): Promise<void> {
  const key = `${runDir}|${names.join(",")}`;
  const running = inFlight.get(key);
  if (running) return running;
  const job = (async () => {
    const t0 = performance.now();
    try {
      if ((await Promise.all(names.map((n) => exists(lodPath(runDir, n))))).every(Boolean)) return;
      const s = await loadSimplifier();
      if (!s) return;
      const meshes: Mesh[] = [];
      for (const n of names) {
        const pfm = join(runDir, "view", `${n}.pfm`);
        const stl = n === "part" ? join(runDir, "part.stl") : join(runDir, "parts", `${n}.stl`);
        meshes.push(
          (await exists(pfm))
            ? readPfm(await Deno.readFile(pfm))
            : readStl(await Deno.readFile(stl)),
        );
      }
      const total = meshes.reduce((a, m) => a + m.indices.length / 3, 0);
      const shares = budgetShares(
        meshes.map((m) => m.indices.length / 3),
        budget,
        MIN_PART_TRIANGLES,
      );
      await Deno.mkdir(join(runDir, "view"), { recursive: true });
      let out = 0;
      for (let i = 0; i < names.length; i++) {
        const m = meshes[i];
        const tris = m.indices.length / 3;
        const share = shares[i];
        const lod = tris <= share ? m : compact(
          m.positions,
          s.simplify(m.indices, m.positions, 3, share * 3, MAX_RELATIVE_ERROR)[0],
        );
        out += lod.indices.length / 3;
        // write to a temp name, then rename: a window never reads a half-written mesh
        const final = lodPath(runDir, names[i]);
        await Deno.writeFile(`${final}.tmp`, encodePfm2(creaseNormals(lod)));
        await Deno.rename(`${final}.tmp`, final);
      }
      log.info("viewport meshes ready", {
        names: names.length,
        trianglesIn: total,
        trianglesOut: out,
        ms: Math.round(performance.now() - t0),
      });
    } catch (e) {
      log.warn("viewport mesh simplification failed; full meshes stay", { error: String(e) });
    } finally {
      inFlight.delete(key);
    }
  })();
  inFlight.set(key, job);
  return job;
}
