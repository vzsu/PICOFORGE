// app/src/viewport/studio/meshPrep.ts — get engine meshes ready for the T0 viewport, in a worker.
// - PFM1 (engine Kit/MeshIo.cs) is already indexed: no welding, about a third of the STL bytes.
// - Every mesh is simplified to a triangle budget (meshoptimizer), so drawing, AO, picking and
//   GPU memory cost what the screen can show, not what the 0.25 mm voxel field produced.

// Deno (tests) reads the types from here; Vite/tsc resolve the package export normally.
// @ts-types="../../../node_modules/meshoptimizer/meshopt_simplifier.d.ts"
import { MeshoptSimplifier } from "meshoptimizer/simplifier";

/** A mesh file that is not what it claims to be (the worker reports LOAD_PARSE). */
export class MeshParseError extends Error {}

export interface IndexedMesh {
  /** xyz per vertex, studio frame (Y up), not yet centred. */
  positions: Float32Array;
  indices: Uint32Array;
  /** Unit normals with creases kept (PFM2 from the server); computed here when absent. */
  normals?: Float32Array;
}

/** Triangles on screen for the whole scene on a T0 machine (docs/10 §2). */
export const T0_TRIANGLE_BUDGET = 300_000;
/** A part never drops below this many triangles (small parts keep their shape). */
const MIN_PART_TRIANGLES = 4_000;
/** Largest allowed deviation, relative to the mesh extent (0.2 % of a 70 mm part ≈ 0.14 mm). */
const MAX_RELATIVE_ERROR = 0.002;

/**
 * Triangles each mesh may keep. Meshes whose proportional share falls under the floor keep the
 * floor (small parts keep their shape) and reserve it first; the rest of the budget is split among
 * the others by size, so the total stays within the budget.
 */
function budgetShares(tris: number[], budget: number, floor: number): number[] {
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
    if (shares[i] === 0) shares[i] = Math.min(t, Math.max(floor, Math.round((rest * t) / flexTotal)));
  });
  return shares;
}

/** PFM1 bytes → indexed mesh, Z-up (engine) turned Y-up (studio). */
export function parsePfm(buf: ArrayBuffer): IndexedMesh {
  if (buf.byteLength < 36) throw new MeshParseError("PFM too short");
  const dv = new DataView(buf);
  const magic = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
  if (magic !== "PFM1" && magic !== "PFM2") throw new MeshParseError(`not a PFM mesh (${magic})`);
  const withNormals = magic === "PFM2";
  const nv = dv.getUint32(4, true), nt = dv.getUint32(8, true);
  if (36 + nv * (withNormals ? 24 : 12) + nt * 12 !== buf.byteLength) {
    throw new MeshParseError(`PFM size mismatch (${nv} vertices, ${nt} triangles, ${buf.byteLength} bytes)`);
  }
  const src = new Float32Array(buf, 36, nv * 3);
  const positions = new Float32Array(nv * 3);
  for (let i = 0; i < nv; i++) {
    positions[3 * i] = src[3 * i];
    positions[3 * i + 1] = src[3 * i + 2]; // (x, y, z) → (x, z, −y): a rotation, winding kept
    positions[3 * i + 2] = -src[3 * i + 1];
  }
  const indices = new Uint32Array(buf.slice(36 + nv * (withNormals ? 24 : 12)));
  for (let i = 0; i < indices.length; i++) {
    if (indices[i] >= nv) throw new MeshParseError(`PFM index ${indices[i]} out of range`);
  }
  if (!withNormals) return { positions, indices };
  const ns = new Float32Array(buf, 36 + nv * 12, nv * 3);
  const normals = new Float32Array(nv * 3);
  for (let i = 0; i < nv; i++) {
    normals[3 * i] = ns[3 * i];
    normals[3 * i + 1] = ns[3 * i + 2];
    normals[3 * i + 2] = -ns[3 * i + 1];
  }
  return { positions, indices, normals };
}

/** Drop vertices no triangle uses and renumber (after simplification most are unused). */
export function compact(m: IndexedMesh): IndexedMesh {
  const remap = new Int32Array(m.positions.length / 3).fill(-1);
  let n = 0;
  const indices = new Uint32Array(m.indices.length);
  for (let i = 0; i < m.indices.length; i++) {
    const v = m.indices[i];
    if (remap[v] < 0) remap[v] = n++;
    indices[i] = remap[v];
  }
  const positions = new Float32Array(n * 3);
  for (let v = 0; v < remap.length; v++) {
    const r = remap[v];
    if (r < 0) continue;
    positions[3 * r] = m.positions[3 * v];
    positions[3 * r + 1] = m.positions[3 * v + 1];
    positions[3 * r + 2] = m.positions[3 * v + 2];
  }
  return { positions, indices };
}

/**
 * Split a scene budget across meshes by their size, then simplify each mesh that is over its share.
 * Error-bounded: a mesh that cannot reach its share without visible change keeps more triangles.
 */
export async function simplifyToBudget(meshes: IndexedMesh[], budget = T0_TRIANGLE_BUDGET): Promise<{
  meshes: IndexedMesh[];
  trianglesIn: number;
  trianglesOut: number;
  ms: number;
}> {
  const t0 = performance.now();
  const total = meshes.reduce((a, m) => a + m.indices.length / 3, 0);
  if (total <= budget) return { meshes, trianglesIn: total, trianglesOut: total, ms: 0 };
  await MeshoptSimplifier.ready;
  const shares = budgetShares(meshes.map((m) => m.indices.length / 3), budget, MIN_PART_TRIANGLES);
  const out = meshes.map((m, i) => {
    const tris = m.indices.length / 3;
    const share = shares[i];
    if (tris <= share) return m;
    // simplification invalidates precomputed normals; they are recomputed with creases later
    const [idx] = MeshoptSimplifier.simplify(m.indices, m.positions, 3, share * 3, MAX_RELATIVE_ERROR);
    return compact({ positions: m.positions, indices: idx }); // no normals: recomputed
  });
  const trianglesOut = out.reduce((a, m) => a + m.indices.length / 3, 0);
  return { meshes: out, trianglesIn: total, trianglesOut, ms: performance.now() - t0 };
}

/**
 * Weld a triangle soup with an integer-keyed open-addressing table (the string-keyed Map spent
 * ~0.8 s on 723 k triangles). Only the STL fallback needs this; PFM arrives indexed.
 */
export function weldFast(soup: Float32Array): IndexedMesh {
  const nIn = soup.length / 3;
  let cap = 1;
  while (cap < nIn * 2) cap <<= 1;
  const table = new Int32Array(cap).fill(-1);
  const keys = new Int32Array(nIn * 3);
  const pos = new Float32Array(nIn * 3);
  const indices = new Uint32Array(nIn);
  let n = 0;
  for (let i = 0; i < nIn; i++) {
    const x = Math.round(soup[3 * i] * 1e4), y = Math.round(soup[3 * i + 1] * 1e4), z = Math.round(soup[3 * i + 2] * 1e4);
    let h = (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) & (cap - 1);
    for (;;) {
      const e = table[h];
      if (e < 0) {
        table[h] = n;
        keys[3 * n] = x;
        keys[3 * n + 1] = y;
        keys[3 * n + 2] = z;
        pos[3 * n] = soup[3 * i];
        pos[3 * n + 1] = soup[3 * i + 1];
        pos[3 * n + 2] = soup[3 * i + 2];
        indices[i] = n++;
        break;
      }
      if (keys[3 * e] === x && keys[3 * e + 1] === y && keys[3 * e + 2] === z) {
        indices[i] = e;
        break;
      }
      h = (h + 1) & (cap - 1);
    }
  }
  return { positions: pos.slice(0, n * 3), indices };
}

/**
 * Vertex normals with sharp edges kept: at each corner, average only the faces around the vertex
 * that are within `creaseDeg` of this face, and split the vertex where corners disagree.
 * Simplified meshes have large triangles meeting at 90° edges; one averaged normal per vertex there
 * bends the shading across whole faces (light streaks along plate edges).
 */
export function creaseNormals(m: IndexedMesh, creaseDeg = 55): IndexedMesh & { normals: Float32Array } {
  if (m.normals) return { positions: m.positions, indices: m.indices, normals: m.normals };
  const { positions, indices } = m;
  const nv = positions.length / 3, nt = indices.length / 3;
  const fn = new Float32Array(nt * 3); // area-weighted face normals
  const un = new Float32Array(nt * 3); // unit face normals
  for (let t = 0; t < nt; t++) {
    const a = 3 * indices[3 * t], b = 3 * indices[3 * t + 1], c = 3 * indices[3 * t + 2];
    const ux = positions[b] - positions[a], uy = positions[b + 1] - positions[a + 1], uz = positions[b + 2] - positions[a + 2];
    const vx = positions[c] - positions[a], vy = positions[c + 1] - positions[a + 1], vz = positions[c + 2] - positions[a + 2];
    const x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx;
    const l = Math.hypot(x, y, z) || 1;
    fn[3 * t] = x;
    fn[3 * t + 1] = y;
    fn[3 * t + 2] = z;
    un[3 * t] = x / l;
    un[3 * t + 1] = y / l;
    un[3 * t + 2] = z / l;
  }
  // vertex → faces (CSR)
  const start = new Uint32Array(nv + 1);
  for (let i = 0; i < indices.length; i++) start[indices[i] + 1]++;
  for (let v = 0; v < nv; v++) start[v + 1] += start[v];
  const fill = start.slice(0, nv);
  const faces = new Uint32Array(indices.length);
  for (let i = 0; i < indices.length; i++) faces[fill[indices[i]]++] = (i / 3) | 0;

  const cos = Math.cos((creaseDeg * Math.PI) / 180);
  const maxOut = indices.length; // at most one copy per corner
  const outPos = new Float32Array(maxOut * 3);
  const outNrm = new Float32Array(maxOut * 3);
  const outIdx = new Uint32Array(indices.length);
  // per original vertex: a chain of the split copies made so far (typed arrays, no objects)
  const head = new Int32Array(nv).fill(-1);
  const next = new Int32Array(maxOut);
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
        outPos[3 * hit] = positions[3 * v];
        outPos[3 * hit + 1] = positions[3 * v + 1];
        outPos[3 * hit + 2] = positions[3 * v + 2];
        outNrm[3 * hit] = x;
        outNrm[3 * hit + 1] = y;
        outNrm[3 * hit + 2] = z;
        next[hit] = head[v];
        head[v] = hit;
      }
      outIdx[3 * t + k] = hit;
    }
  }
  return { positions: outPos.slice(0, count * 3), normals: outNrm.slice(0, count * 3), indices: outIdx };
}
