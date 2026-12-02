// server/http/geometry.ts — the geometry.ready frame for a finished build (chat runs and MCP runs)
// One place turns engine stats, files and parts into URLs the window may load (only inside
// DATA_DIR, B-014) so the two build paths can never drift apart.

import { z } from "zod";
import { dirname, join, relative } from "jsr:@std/path@^1.0.0";
import type { GeometryPart, ServerFrame } from "../domain/events.ts";
import { enginePartSchema, engineStatsSchema } from "../engine/client.ts";
import { lodPath, prepareViewMeshes } from "./viewMesh.ts";

/** `/files/<rel>` for a path inside dataDir, else null (never serve outside it). */
export function fileUrl(dataDir: string, absPath: string): string | null {
  const rel = relative(dataDir, absPath).replaceAll("\\", "/");
  if (rel.startsWith("..") || /^[A-Za-z]:/.test(rel) || rel.startsWith("/")) return null;
  return `/files/${rel}`;
}

/** URL of an existing file inside dataDir, else null. */
function existingUrl(dataDir: string, absPath: string): string | null {
  try {
    if (!Deno.statSync(absPath).isFile) return null;
  } catch {
    return null;
  }
  return fileUrl(dataDir, absPath);
}

/**
 * The viewport mesh of `name` in a run folder: the budget-simplified copy when it exists, else the
 * engine's full-resolution PFM ("part" = the whole build).
 */
export function viewUrlIn(dataDir: string, runDir: string, name: string): string | null {
  return existingUrl(dataDir, lodPath(runDir, name)) ??
    existingUrl(dataDir, join(runDir, "view", `${name}.pfm`));
}

/** <run>/parts/<name>.stl → its viewport mesh. */
function viewFor(dataDir: string, stlPath: string, name: string): string | null {
  return viewUrlIn(dataDir, dirname(dirname(stlPath)), name);
}

/** Engine part rows → wire parts with served URLs. Display parts whose mesh can't be served are dropped. */
export function wireParts(dataDir: string, raw: unknown): GeometryPart[] {
  const parsed = z.array(enginePartSchema).safeParse(raw ?? []);
  if (!parsed.success) return [];
  const out: GeometryPart[] = [];
  for (const p of parsed.data) {
    const url = p.file ? fileUrl(dataDir, p.file) : null;
    if (p.display && !url) continue;
    out.push({
      name: p.name,
      kind: p.kind,
      material: p.material,
      display: p.display,
      url,
      viewUrl: p.file ? viewFor(dataDir, p.file, p.name) : null,
      op: p.op,
      inputs: p.inputs,
      reads: p.reads,
      stats: p.stats
        ? {
          volumeCm3: p.stats.volumeCm3,
          massG: p.stats.massG,
          bbox: { min: p.stats.bboxMin, max: p.stats.bboxMax },
          triangles: p.stats.triangles,
          watertight: p.stats.watertight,
        }
        : null,
    });
  }
  return out;
}

/**
 * Simplify the build's viewport meshes once (cached next to them), then build the frame, so every
 * window loads the small meshes. A failure here only means the full meshes are served.
 */
export async function geometryReadyFrameWithView(
  dataDir: string,
  runId: string,
  artifactId: string,
  rawStats: unknown,
  files: Record<string, string | null> | undefined,
  rawParts?: unknown,
): Promise<ServerFrame | null> {
  const stl = files?.stl;
  if (stl) {
    const parts = z.array(enginePartSchema).safeParse(rawParts ?? []);
    const names = parts.success && parts.data.some((p) => p.display)
      ? parts.data.filter((p) => p.display).map((p) => p.name)
      : ["part"];
    await prepareViewMeshes(dirname(stl), names);
  }
  return geometryReadyFrame(dataDir, runId, artifactId, rawStats, files, rawParts);
}

/** The geometry.ready frame, or null when the stats are malformed or the mesh is outside dataDir. */
export function geometryReadyFrame(
  dataDir: string,
  runId: string,
  artifactId: string,
  rawStats: unknown,
  files: Record<string, string | null> | undefined,
  rawParts?: unknown,
): ServerFrame | null {
  const stats = engineStatsSchema.safeParse(rawStats);
  const stl = files?.stl;
  const url = stl ? fileUrl(dataDir, stl) : null;
  if (!stats.success || !url) return null;
  const s = stats.data;
  const parts = wireParts(dataDir, rawParts);
  const view = stl ? viewUrlIn(dataDir, dirname(stl), "part") : null;
  return {
    type: "geometry.ready",
    runId,
    artifactId,
    url,
    format: "stl",
    stats: {
      volumeCm3: s.volumeCm3,
      bbox: { min: s.bboxMin, max: s.bboxMax },
      triangles: s.triangles,
      watertight: s.watertight,
      voxelSizeMm: s.voxelSizeMm,
    },
    ...(view ? { viewUrl: view } : {}),
    ...(parts.length > 0 ? { parts } : {}),
  };
}
