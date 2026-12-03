// server/cad/policy.ts — what may run on a project's B-rep session (docs/16 R7, R12)
// Pure functions: the gateway calls them before anything reaches SolidCraft.

import { isAbsolute, relative, resolve } from "jsr:@std/path@^1.0.0";

export type CadActor = "user" | "agent";

/** Command families that change the app, its windows or run code: never for agents. */
const AGENT_REFUSED_PREFIXES = [
  "plugin.",
  "settings.",
  "storage.",
  "ui.",
  "window.",
  "tab.",
  "panel.",
  "canvas.",
  "layout.",
  "app.",
];

/** App-level config ids (design configurations, `config.*` in the timeline sense, stay allowed). */
const AGENT_REFUSED_IDS = new Set([
  "config.preferences",
  "config.reset",
  "config.import",
  "config.export",
]);

/** Families the user's own panel may not run either in a headless session (no window to drive). */
const ALWAYS_REFUSED_PREFIXES = ["plugin.", "window.", "app."];

export function refusedReason(command: string, actor: CadActor): string | null {
  const id = command.trim();
  if (!/^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/.test(id)) return `"${id}" is not a command id`;
  if (ALWAYS_REFUSED_PREFIXES.some((p) => id.startsWith(p))) {
    return `${id} changes the application or runs code; PicoForge does not allow it`;
  }
  if (actor === "agent") {
    if (AGENT_REFUSED_PREFIXES.some((p) => id.startsWith(p)) || AGENT_REFUSED_IDS.has(id)) {
      return `${id} changes the app or its windows; agents may model, not reconfigure (docs/16 R7)`;
    }
  }
  return null;
}

/** Parameter names that carry file system paths in SolidCraft commands. */
const PATH_KEYS = /^(path|paths|file|files|in|out|dir|folder|output|target_path|source)$/i;

/**
 * Every path-like parameter must resolve inside the project's CAD folder (R7); a `url` anywhere is
 * refused (R12 backstop). Relative paths are taken relative to that folder and rewritten absolute.
 * Returns the (possibly rewritten) params, or an error.
 */
class ScopeError extends Error {}

export function scopePaths(
  params: unknown,
  root: string,
): { ok: true; params: unknown } | { ok: false; error: string } {
  const walk = (v: unknown, key: string | null, depth: number): unknown => {
    if (depth > 12) throw new ScopeError("parameters nested too deep");
    if (typeof v === "string") {
      if (key && /url|uri|href/i.test(key)) {
        throw new ScopeError(`"${key}": network locations are not allowed`);
      }
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) {
        throw new ScopeError(`"${key ?? "value"}": network locations are not allowed`);
      }
      if (key && PATH_KEYS.test(key)) {
        if (/~\d/.test(v)) {
          throw new ScopeError(`"${key}": use the full folder name, not a short (8.3) name`);
        }
        const abs = resolve(root, v);
        const inside = relative(root, abs);
        if (inside.startsWith("..") || isAbsolute(inside)) {
          throw new ScopeError(`"${key}": files must stay in the project's folder`);
        }
        return abs.replaceAll("\\", "/");
      }
      return v;
    }
    if (Array.isArray(v)) return v.map((x) => walk(x, key, depth + 1));
    if (v !== null && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) out[k] = walk(x, k, depth + 1);
      return out;
    }
    return v;
  };
  try {
    return { ok: true, params: walk(params ?? {}, null, 0) };
  } catch (e) {
    if (e instanceof ScopeError) return { ok: false, error: e.message };
    throw e;
  }
}

/** Commands that only read: they skip the write queue and the save/export step. */
export function isReadOnly(command: string): boolean {
  return /^(inspect|measure|diagnostics|parameters\.(list|users|graph|complete)|timeline\.(list|dependents)|document\.inspect|body\.list|select\.)/
    .test(command) ||
    command.endsWith(".list") || command.endsWith(".get") || command.endsWith(".inspect");
}
