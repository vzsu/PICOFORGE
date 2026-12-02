// app/src/viewport/studio/stlWorker.ts
// Prepares engine meshes off the main thread (docs/12: no long tasks on the UI thread):
// read (PFM1 indexed, or STL as a fallback) → simplify to the T0 triangle budget → bake AO,
// curvature and contact shadow once.

import { bakeMesh, bakeMeshes, bakeParts, bakeStl, parseBinaryStlRaw, StlParseError } from "./stlBake.ts";
import { type IndexedMesh, MeshParseError, parsePfm, simplifyToBudget, weldFast } from "./meshPrep.ts";

interface MeshIn {
  name: string;
  format: "pfm" | "stl";
  data: ArrayBuffer;
}

function isMeshList(v: unknown): v is MeshIn[] {
  return Array.isArray(v) && v.length > 0 && v.every((p) =>
    typeof p === "object" && p !== null && "name" in p && typeof p.name === "string" &&
    "format" in p && (p.format === "pfm" || p.format === "stl") &&
    "data" in p && p.data instanceof ArrayBuffer
  );
}

function isPartList(v: unknown): v is Array<{ name: string; stl: ArrayBuffer }> {
  return Array.isArray(v) && v.length > 0 && v.every((p) =>
    typeof p === "object" && p !== null && "name" in p && typeof p.name === "string" &&
    "stl" in p && p.stl instanceof ArrayBuffer
  );
}

const read = (m: MeshIn): IndexedMesh => (m.format === "pfm" ? parsePfm(m.data) : weldFast(parseBinaryStlRaw(m.data)));

self.onmessage = async (e: MessageEvent<unknown>) => {
  const data = e.data;
  if (typeof data !== "object" || data === null) return;
  const t0 = performance.now();
  try {
    let r;
    let prep: { trianglesIn: number; trianglesOut: number; simplifyMs: number } | null = null;
    if ("meshes" in data && isMeshList(data.meshes)) {
      const budget = "budget" in data && typeof data.budget === "number" ? data.budget : undefined;
      const multi = "multi" in data && data.multi === true;
      const meshes = data.meshes;
      const raw = meshes.map(read);
      const s = await simplifyToBudget(raw, budget);
      prep = { trianglesIn: s.trianglesIn, trianglesOut: s.trianglesOut, simplifyMs: s.ms };
      const prepMs = performance.now() - t0;
      r = multi
        ? bakeMeshes(s.meshes.map((mesh, i) => ({ name: meshes[i].name, mesh })), prepMs)
        : bakeMesh(s.meshes[0], prepMs);
    } else if ("parts" in data && isPartList(data.parts)) r = bakeParts(data.parts);
    else if ("stl" in data && data.stl instanceof ArrayBuffer) r = bakeStl(data.stl);
    else return;
    const totalMs = performance.now() - t0;
    const transfer = [r.positions.buffer, r.normals.buffer, r.ao.buffer, r.curv.buffer, r.indices.buffer, r.shadow.buffer];
    self.postMessage({ ...r, totalMs, prep }, { transfer });
  } catch (err) {
    const parse = err instanceof StlParseError || err instanceof MeshParseError;
    self.postMessage({ error: parse ? "LOAD_PARSE" : "BAKE_FAILED", message: String(err) });
  }
};
