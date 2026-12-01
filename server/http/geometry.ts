// server/http/geometry.ts — the geometry.ready frame for a finished build (chat runs and MCP runs)
// One place turns engine stats, files and parts into URLs the window may load (only inside
// DATA_DIR, B-014) so the two build paths can never drift apart.

import { z } from "zod";
import { relative } from "jsr:@std/path@^1.0.0";
import type { GeometryPart, ServerFrame } from "../domain/events.ts";
import { enginePartSchema, engineStatsSchema } from "../engine/client.ts";

/** `/files/<rel>` for a path inside dataDir, else null (never serve outside it). */
export function fileUrl(dataDir: string, absPath: string): string | null {
  const rel = relative(dataDir, absPath).replaceAll("\\", "/");
  if (rel.startsWith("..") || /^[A-Za-z]:/.test(rel) || rel.startsWith("/")) return null;
  return `/files/${rel}`;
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
    ...(parts.length > 0 ? { parts } : {}),
  };
}
