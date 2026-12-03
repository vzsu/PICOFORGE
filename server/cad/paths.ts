// server/cad/paths.ts — where a project's B-rep design lives (docs/16 §4)
// SolidCraft refuses Windows 8.3 short names (C:\Users\ABCDEF~1\…) as agent paths, so every path
// handed to it is resolved to its long form first.

import { join } from "jsr:@std/path@^1.0.0";

/** Long form of a path (realpath when it exists; the parent's long form + name otherwise). */
export function longPath(p: string): string {
  try {
    return Deno.realPathSync(p);
  } catch {
    const i = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
    if (i <= 0) return p;
    return join(longPath(p.slice(0, i)), p.slice(i + 1));
  }
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;

export function cadDir(dataDir: string, projectId: string): string {
  if (!ID.test(projectId)) throw new Error("bad project id");
  return join(longPath(dataDir), "cad", projectId);
}

export const designPath = (dataDir: string, projectId: string) =>
  join(cadDir(dataDir, projectId), "design.sc");
export const viewDir = (dataDir: string, projectId: string) =>
  join(cadDir(dataDir, projectId), "view");
export const viewGlb = (dataDir: string, projectId: string) =>
  join(viewDir(dataDir, projectId), "design.glb");
export const versionsDir = (dataDir: string, projectId: string) =>
  join(cadDir(dataDir, projectId), "versions");
export const auditPath = (dataDir: string, projectId: string) =>
  join(cadDir(dataDir, projectId), "commands.jsonl");

/** The session's url + token file: under private/, which /files never serves. */
export function sessionInfoPath(dataDir: string, projectId: string): string {
  if (!ID.test(projectId)) throw new Error("bad project id");
  return join(longPath(dataDir), "private", "cad", `${projectId}.json`);
}
