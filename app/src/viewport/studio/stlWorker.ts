// app/src/viewport/studio/stlWorker.ts
// Bakes an engine STL (or the separate part STLs of one build) off the main thread
// (docs/12: no long tasks on the UI thread).

import { bakeParts, bakeStl, StlParseError } from "./stlBake.ts";

function isPartList(v: unknown): v is Array<{ name: string; stl: ArrayBuffer }> {
  return Array.isArray(v) && v.length > 0 && v.every((p) =>
    typeof p === "object" && p !== null && "name" in p && typeof p.name === "string" &&
    "stl" in p && p.stl instanceof ArrayBuffer
  );
}

self.onmessage = (e: MessageEvent<unknown>) => {
  const data = e.data;
  if (typeof data !== "object" || data === null) return;
  const t0 = performance.now();
  try {
    let r;
    if ("parts" in data && isPartList(data.parts)) r = bakeParts(data.parts);
    else if ("stl" in data && data.stl instanceof ArrayBuffer) r = bakeStl(data.stl);
    else return;
    const totalMs = performance.now() - t0;
    const transfer = [r.positions.buffer, r.normals.buffer, r.ao.buffer, r.curv.buffer, r.indices.buffer, r.shadow.buffer];
    self.postMessage({ ...r, totalMs }, { transfer });
  } catch (err) {
    self.postMessage({ error: err instanceof StlParseError ? "LOAD_PARSE" : "BAKE_FAILED", message: String(err) });
  }
};
