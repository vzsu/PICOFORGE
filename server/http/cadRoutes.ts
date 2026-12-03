// server/http/cadRoutes.ts — the window's door to the B-rep CAD engine (docs/16 §3)
// Same gateway as the agents' cad_* tools: one policy, one queue, one audit, one live patch.

import type { Hono } from "hono";
import { z } from "zod";
import { CadError, type CadGateway } from "../cad/gateway.ts";
import type { CadRegistry } from "../cad/registry.ts";
import { refusedReason } from "../cad/policy.ts";
import { projectGet } from "../db/repo/projects.ts";

export interface CadWiring {
  gateway: CadGateway | null;
  registry: CadRegistry | null;
}

const STATUS: Record<string, 400 | 403 | 404 | 409 | 422 | 429 | 502 | 503 | 504> = {
  CAD_OFF: 503,
  CAD_DOWN: 502,
  FORBIDDEN: 403,
  OUT_OF_SCOPE: 403,
  STALE_REV: 409,
  RATE_LIMIT: 429,
  CAD_ERROR: 422,
  TIMEOUT: 504,
  INVALID_INPUT: 400,
};

const user = { kind: "user" as const, label: "studio" };

const CallBody = z.object({
  command: z.string().min(1).max(120),
  params: z.record(z.unknown()).default({}),
  baseRevision: z.number().int().optional(),
});
const BatchBody = z.object({
  steps: z.array(
    z.object({ command: z.string().min(1).max(120), params: z.record(z.unknown()).default({}) }),
  )
    .min(1).max(200),
  baseRevision: z.number().int().optional(),
});

/** One compact entry per command for the panel's search (schemas come per command). */
function summary(r: CadRegistry) {
  return r.list().filter((c) => !refusedReason(c.id, "user")).map((c) => ({
    id: c.id,
    label: c.label,
    panel: c.panel,
    params: c.params,
  }));
}

export function mountCad(app: Hono, cad: CadWiring): void {
  let summaryCache: unknown = null;

  const fail = (e: unknown) => {
    if (e instanceof CadError) {
      return {
        status: STATUS[e.code] ?? 500,
        body: { error: { code: e.code, message: e.message, detail: e.detail ?? null } },
      };
    }
    throw e; // the router's error handler logs it with an errId
  };

  // Whether the engine is installed, and its version (the CAD tab shows an install hint otherwise)
  app.get(
    "/api/cad/status",
    (c) =>
      c.json({
        enabled: cad.gateway !== null && cad.registry !== null,
        version: cad.registry?.version ?? null,
      }),
  );

  app.get("/api/cad/commands", (c) => {
    if (!cad.registry) {
      return c.json({ error: { code: "CAD_OFF", message: "CAD engine not installed" } }, 503);
    }
    summaryCache ??= summary(cad.registry);
    c.header("cache-control", "private, max-age=3600");
    return c.json({ version: cad.registry.version, commands: summaryCache });
  });

  app.get("/api/cad/commands/:id", (c) => {
    const id = c.req.param("id");
    if (!cad.registry) {
      return c.json({ error: { code: "CAD_OFF", message: "CAD engine not installed" } }, 503);
    }
    const refused = refusedReason(id, "user");
    if (refused) return c.json({ error: { code: "FORBIDDEN", message: refused } }, 403);
    const cmd = cad.registry.get(id);
    if (!cmd) return c.json({ error: { code: "NOT_FOUND", message: "No such command" } }, 404);
    c.header("cache-control", "private, max-age=3600");
    return c.json({ command: cmd });
  });

  // Every project route: the project must exist and the engine must be on.
  const withGateway = (id: string): { g: CadGateway } | { status: 404 | 503; body: unknown } => {
    if (!projectGet(id)) {
      return { status: 404, body: { error: { code: "NOT_FOUND", message: "Project not found" } } };
    }
    if (!cad.gateway) {
      return {
        status: 503,
        body: { error: { code: "CAD_OFF", message: "CAD engine not installed" } },
      };
    }
    return { g: cad.gateway };
  };

  app.get("/api/projects/:id/cad", async (c) => {
    const id = c.req.param("id");
    const w = withGateway(id);
    if (!("g" in w)) return c.json(w.body, w.status);
    try {
      return c.json({ cad: await w.g.inspect(id, true) });
    } catch (e) {
      const f = fail(e);
      return c.json(f.body, f.status);
    }
  });

  app.post("/api/projects/:id/cad/call", async (c) => {
    const id = c.req.param("id");
    const w = withGateway(id);
    if (!("g" in w)) return c.json(w.body, w.status);
    let body: z.infer<typeof CallBody>;
    try {
      const p = CallBody.safeParse(await c.req.json());
      if (!p.success) {
        return c.json({
          error: { code: "INVALID_INPUT", message: p.error.issues[0]?.message ?? "bad body" },
        }, 422);
      }
      body = p.data;
    } catch {
      return c.json({ error: { code: "INVALID_INPUT", message: "Invalid JSON body" } }, 422);
    }
    try {
      return c.json(await w.g.call(id, user, body.command, body.params, body.baseRevision));
    } catch (e) {
      const f = fail(e);
      return c.json(f.body, f.status);
    }
  });

  app.post("/api/projects/:id/cad/batch", async (c) => {
    const id = c.req.param("id");
    const w = withGateway(id);
    if (!("g" in w)) return c.json(w.body, w.status);
    let body: z.infer<typeof BatchBody>;
    try {
      const p = BatchBody.safeParse(await c.req.json());
      if (!p.success) {
        return c.json({
          error: { code: "INVALID_INPUT", message: p.error.issues[0]?.message ?? "bad body" },
        }, 422);
      }
      body = p.data;
    } catch {
      return c.json({ error: { code: "INVALID_INPUT", message: "Invalid JSON body" } }, 422);
    }
    try {
      return c.json(await w.g.batch(id, user, body.steps, body.baseRevision));
    } catch (e) {
      const f = fail(e);
      return c.json(f.body, f.status);
    }
  });

  for (const op of ["undo", "redo"] as const) {
    app.post(`/api/projects/:id/cad/${op}`, async (c) => {
      const id = c.req.param("id");
      const w = withGateway(id);
      if (!("g" in w)) return c.json(w.body, w.status);
      try {
        return c.json(await (op === "undo" ? w.g.undo(id, user) : w.g.redo(id, user)));
      } catch (e) {
        const f = fail(e);
        return c.json(f.body, f.status);
      }
    });
  }

  app.post("/api/projects/:id/cad/version", async (c) => {
    const id = c.req.param("id");
    const w = withGateway(id);
    if (!("g" in w)) return c.json(w.body, w.status);
    try {
      const path = await w.g.saveVersion(id);
      return c.json({ version: path.split("/").pop()?.replace(/\.sc$/, "") ?? null });
    } catch (e) {
      const f = fail(e);
      return c.json(f.body, f.status);
    }
  });
}
