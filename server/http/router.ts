// server/http/router.ts — Hono REST routes + WS upgrade
// SYS_DESIGN §3.2 — all routes with zod input parsing + typed errors

import { Hono } from "hono";
import { z } from "zod";
import { makeLogger } from "../log.ts";
import { broadcast, broadcastAll, handleWsUpgrade, resolveCapture, wsHub } from "./ws.ts";
import { handleMcpRequest } from "../mcp/server.ts";
import { rebuildLatest } from "../mcp/agentTools.ts";
import { serveFile } from "./staticFiles.ts";
import { serveStatic } from "npm:hono@^4/deno";
import {
  projectCreate,
  projectDelete,
  projectGet,
  projectList,
  ProjectSettingsSchema,
  projectUpdate,
} from "../db/repo/projects.ts";
import { conversationCreate, conversationGet, conversationList } from "../db/repo/conversations.ts";
import { messageCreate, messageList } from "../db/repo/messages.ts";
import { artifactGet, runCreate, runListForConversation, runUpdateState } from "../db/repo/runs.ts";
import { latestPart, listRunFiles } from "./designFiles.ts";
import { connectInfo, lanAddresses } from "./connectInfo.ts";
import { settingsGet, SettingsPatchSchema, settingsSet } from "../db/repo/settings.ts";
import { clearBaseUrl, ensureMcpToken, getConfig, writeApiKey, writeBaseUrl } from "../config.ts";
import { AVAILABLE_MODELS, testApiKey } from "../harness/anthropic.ts";
import { historyFromMessages, runChat } from "./chatRun.ts";
import { resolveRunSettings } from "./runSettings.ts";
import type { EngineSupervisor } from "../engine/supervisor.ts";
import { getBootToken } from "../config.ts";
import { type BusDeps, defaultVariant, dispatch, redo, undo } from "../scene/bus.ts";
import { sceneLoad, variantGet, variantsForProject } from "../scene/store.ts";
import type { CommandError, CommandResult, Effect } from "../domain/commands.ts";
import type { Result } from "../domain/result.ts";
import { type CadWiring, mountCad } from "./cadRoutes.ts";

const log = makeLogger("http");

/** Built UI, relative to the repo root (must equal app/vite.config.ts build.outDir; STATIC-ROOT-01). */
export const STATIC_ROOT = "./server/public";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function errRes(code: string, message: string) {
  return { error: { code, message } } as const;
}

/** Parse JSON body and validate with zod; returns null on failure (caller sends 422) */
async function parseBody<T>(
  c: { req: { json: () => Promise<unknown> } },
  schema: z.ZodType<T>,
): Promise<{ ok: true; data: T } | { ok: false; issues: z.ZodIssue[] }> {
  try {
    const raw = await c.req.json();
    const parsed = schema.safeParse(raw);
    if (!parsed.success) return { ok: false, issues: parsed.error.issues };
    return { ok: true, data: parsed.data };
  } catch {
    return { ok: false, issues: [{ code: "custom", message: "Invalid JSON body", path: [] }] };
  }
}

// ─── Router factory ──────────────────────────────────────────────────────────

export function buildRouter(
  supervisor?: EngineSupervisor,
  cad: CadWiring = { gateway: null, registry: null },
): Hono {
  const app = new Hono();

  // ── Security token middleware (SYS_DESIGN §10) ──────────────────────────
  // Skip for: health check, static frontend, WS upgrade (token in query)
  app.use("/api/*", async (c, next) => {
    const path = c.req.path;
    // Health endpoint is always public
    if (path === "/api/health") return await next();
    const token = c.req.header("X-PicoForge-Token") ?? new URL(c.req.url).searchParams.get("t");
    if (token !== getBootToken()) {
      return c.json({ error: { code: "UNAUTHORIZED", message: "Invalid or missing token" } }, 401);
    }
    return await next();
  });

  // ── GET /api/health ────────────────────────────────────────────────────────
  app.get("/api/health", (c) => {
    log.debug("health check");
    const engineState = supervisor?.state ?? {
      status: "down",
      pid: null,
      version: null,
      restarts: 0,
      lastHeartbeat: null,
    };
    return c.json({
      ok: engineState.status === "ok" || engineState.status === "degraded",
      engine: {
        status: engineState.status,
        pid: engineState.pid,
        version: engineState.version,
      },
      db: { ok: true },
      gpuHintsCached: false,
    });
  });

  // ── POST /api/selftest ──────────────────────────────────────────────────
  // F0 first-run wizard: runs a mini engine connectivity check
  app.post("/api/selftest", async (c) => {
    if (!supervisor?.client) {
      return c.json({ ok: false, error: "Engine supervisor not connected" }, 503);
    }
    try {
      const pingResult = await supervisor.client.ping();
      if (pingResult.ok) {
        return c.json({ ok: true, engine: pingResult.value });
      } else {
        return c.json({ ok: false, error: String(pingResult.error) }, 503);
      }
    } catch (err) {
      return c.json({ ok: false, error: String(err) }, 503);
    }
  });

  // ── Projects ───────────────────────────────────────────────────────────────

  app.get("/api/projects", (c) => {
    return c.json({ projects: projectList() });
  });

  app.post("/api/projects", async (c) => {
    const parsed = await parseBody(
      c,
      z.object({
        name: z.string().min(1).max(200),
        settings: ProjectSettingsSchema.optional(),
      }),
    );
    if (!parsed.ok) return c.json(errRes("INVALID_INPUT", "Validation failed"), 422);
    const project = projectCreate(parsed.data.name, parsed.data.settings ?? {});
    return c.json({ project }, 201);
  });

  // ── Rebuilds after scene edits (docs/04 §3 step 5), coalesced per project ──
  // A slider dragged through ten values builds at most twice: the one running and the latest.
  const rebuilds = new Map<string, { running: boolean; again: boolean }>();
  const requestRebuild = (projectId: string) => {
    const st = rebuilds.get(projectId) ?? { running: false, again: false };
    rebuilds.set(projectId, st);
    if (st.running) {
      st.again = true;
      return;
    }
    st.running = true;
    const loop = async () => {
      do {
        st.again = false;
        const r = await rebuildLatest(projectId, {
          ...(supervisor?.client ? { engine: supervisor.client } : {}),
          hub: wsHub,
          dataDir: getConfig().DATA_DIR,
          emit: broadcast,
          emitAll: broadcastAll,
        }, "studio");
        if (r.isError) log.warn("rebuild after edit did not build", { projectId });
      } while (st.again);
      st.running = false;
    };
    loop().catch((e) => {
      st.running = false;
      log.error("rebuild failed", { projectId, error: String(e) });
    });
  };

  // ── Scene (docs/04 §3, docs/14 get_scene) ─────────────────────────────────
  app.get("/api/projects/:id/variants", (c) => {
    const project = projectGet(c.req.param("id"));
    if (!project) return c.json(errRes("NOT_FOUND", "Project not found"), 404);
    defaultVariant(project.id);
    return c.json({ variants: variantsForProject(project.id) });
  });

  app.get("/api/variants/:id/scene", (c) => {
    const id = c.req.param("id");
    const v = variantGet(id);
    const scene = sceneLoad(id);
    if (!v || !scene) return c.json(errRes("NOT_FOUND", "Variant not found"), 404);
    return c.json({ variant: v, scene });
  });

  app.get("/api/projects/:id", (c) => {
    const project = projectGet(c.req.param("id"));
    if (!project) return c.json(errRes("NOT_FOUND", "Project not found"), 404);
    return c.json({ project });
  });

  app.patch("/api/projects/:id", async (c) => {
    const parsed = await parseBody(
      c,
      z.object({
        name: z.string().min(1).max(200).optional(),
        archived: z.boolean().optional(),
        settings: ProjectSettingsSchema.partial().optional(),
      }),
    );
    if (!parsed.ok) return c.json(errRes("INVALID_INPUT", "Validation failed"), 422);
    const updated = projectUpdate(c.req.param("id"), parsed.data);
    if (!updated) return c.json(errRes("NOT_FOUND", "Project not found"), 404);
    return c.json({ project: updated });
  });

  app.delete("/api/projects/:id", (c) => {
    const deleted = projectDelete(c.req.param("id"));
    if (!deleted) return c.json(errRes("NOT_FOUND", "Project not found"), 404);
    return c.json({ ok: true });
  });

  // ── Conversations ──────────────────────────────────────────────────────────

  app.get("/api/projects/:id/conversations", (c) => {
    const project = projectGet(c.req.param("id"));
    if (!project) return c.json(errRes("NOT_FOUND", "Project not found"), 404);
    return c.json({ conversations: conversationList(c.req.param("id")) });
  });

  app.post("/api/projects/:id/conversations", async (c) => {
    const project = projectGet(c.req.param("id"));
    if (!project) return c.json(errRes("NOT_FOUND", "Project not found"), 404);
    const parsed = await parseBody(c, z.object({ title: z.string().max(300).optional() }));
    if (!parsed.ok) return c.json(errRes("INVALID_INPUT", "Validation failed"), 422);
    const conversation = conversationCreate(c.req.param("id"), parsed.data.title);
    return c.json({ conversation }, 201);
  });

  // ── Messages ───────────────────────────────────────────────────────────────

  app.get("/api/conversations/:id/messages", (c) => {
    const conv = conversationGet(c.req.param("id"));
    if (!conv) return c.json(errRes("NOT_FOUND", "Conversation not found"), 404);
    const after = c.req.query("after") ? Number(c.req.query("after")) : undefined;
    return c.json({ messages: messageList(c.req.param("id"), after) });
  });

  // ── Cancel run ─────────────────────────────────────────────────────────────

  app.post("/api/conversations/:id/cancel", async (c) => {
    const parsed = await parseBody(c, z.object({ runId: z.string() }));
    if (!parsed.ok) return c.json(errRes("INVALID_INPUT", "runId required"), 422);
    await supervisor?.client?.cancel(parsed.data.runId);
    return c.json({ ok: true });
  });

  // ── Artifacts ──────────────────────────────────────────────────────────────

  app.get("/api/artifacts/:id", (c) => {
    const artifact = artifactGet(c.req.param("id"));
    if (!artifact) return c.json(errRes("NOT_FOUND", "Artifact not found"), 404);
    return c.json({ artifact });
  });

  // ── Runs and saved design files (SAVE-RUN-01, SAVE-OPEN-01) ──────────────────

  app.get("/api/conversations/:id/runs", (c) => {
    const conv = conversationGet(c.req.param("id"));
    if (!conv) return c.json(errRes("NOT_FOUND", "Conversation not found"), 404);
    const runs = runListForConversation(conv.id).slice(0, 100).map((r) => ({
      id: r.id,
      state: r.state,
      model: r.model,
      startedAt: r.startedAt,
      totalMs: r.totalMs,
      errorCode: r.errorCode,
    }));
    return c.json({ runs });
  });

  app.get("/api/conversations/:id/latest-part", async (c) => {
    const conv = conversationGet(c.req.param("id"));
    if (!conv) return c.json(errRes("NOT_FOUND", "Conversation not found"), 404);
    const ids = runListForConversation(conv.id).filter((r) => r.state === "done").map((r) => r.id);
    return c.json({ part: await latestPart(getConfig().DATA_DIR, ids) });
  });

  app.get("/api/runs/:id/files", async (c) => {
    return c.json({ files: await listRunFiles(getConfig().DATA_DIR, c.req.param("id")) });
  });

  // ── MCP connection info for Settings (boot-token protected; agents never see it) ──

  // UX-4: the addresses the server is reachable at right now (re-read on every request, so the
  // window sees a new Wi-Fi address live) and the copy-paste agent prompt.
  app.get("/api/mcp/connect", async (c) => {
    const cfg = getConfig();
    const token = await ensureMcpToken(cfg.DATA_DIR);
    return c.json(connectInfo(cfg.HOST, cfg.PORT, token, lanAddresses()));
  });

  // A past build's part, to look at an earlier design version (Designs / Runs panels)
  app.get("/api/runs/:id/part", async (c) => {
    const part = await latestPart(getConfig().DATA_DIR, [c.req.param("id")]);
    if (!part) return c.json(errRes("NOT_FOUND", "That run has no saved part"), 404);
    return c.json({ part });
  });

  // ── Models (available models list for UI) ──────────────────────────────────

  app.get("/api/models", (c) => {
    return c.json({ models: AVAILABLE_MODELS });
  });

  // ── Settings ───────────────────────────────────────────────────────────────

  app.get("/api/settings", (c) => {
    const settings = settingsGet();
    // Include provider info (never expose actual key value)
    let hasApiKey = false;
    let apiBaseUrl: string | undefined;
    try {
      const cfg = getConfig();
      hasApiKey = !!cfg.ANTHROPIC_API_KEY;
      apiBaseUrl = cfg.ANTHROPIC_BASE_URL;
    } catch { /* config not loaded yet */ }
    return c.json({ settings, provider: { hasApiKey, apiBaseUrl } });
  });

  app.put("/api/settings", async (c) => {
    // Allow apiKey + apiBaseUrl in PUT body — written to keystore, never to DB
    const BodySchema = SettingsPatchSchema.extend({
      apiKey: z.string().min(10).optional(),
      apiBaseUrl: z.string().url().optional().or(z.literal("")),
    });
    const parsed = await parseBody(c, BodySchema);
    if (!parsed.ok) return c.json(errRes("INVALID_INPUT", "Validation failed"), 422);
    const { apiKey, apiBaseUrl, ...patch } = parsed.data;
    // Persist API key to keystore (never DB, never logged)
    if (apiKey) {
      const ok = await writeApiKey(apiKey);
      if (!ok) {
        return c.json(errRes("KEYSTORE_WRITE_FAILED", "Could not write key to keystore"), 500);
      }
    }
    // Persist base URL to keystore (or clear if empty)
    if (apiBaseUrl !== undefined) {
      const ok = apiBaseUrl ? await writeBaseUrl(apiBaseUrl) : await clearBaseUrl();
      if (!ok) {
        return c.json(errRes("KEYSTORE_WRITE_FAILED", "Could not write base URL to keystore"), 500);
      }
    }
    const settings = settingsSet(patch);
    return c.json({ settings });
  });

  // ── Test API key ──────────────────────────────────────────────────────────

  app.post("/api/settings/test-key", async (c) => {
    const parsed = await parseBody(
      c,
      z.object({
        key: z.string().min(10),
        baseUrl: z.string().url().optional(),
      }),
    );
    if (!parsed.ok) return c.json(errRes("INVALID_INPUT", "key required"), 422);
    // Free check (models.retrieve, no tokens) through the only SDK module (CLAUDE.md #5).
    const r = await testApiKey(parsed.data.key, parsed.data.baseUrl);
    if (r.ok) return c.json({ ok: true });
    const errId = crypto.randomUUID();
    log.warn("API key test failed", { errId, code: r.error.code }); // never the key
    return c.json(
      { ok: false, errId, code: r.error.code, message: r.error.message },
      r.error.code === "API_KEY_INVALID" ? 401 : 400,
    );
  });

  // ── Self-test ──────────────────────────────────────────────────────────────

  app.post("/api/selftest", async (c) => {
    if (!supervisor?.client?.isReady) {
      return new Response(JSON.stringify(errRes("ENGINE_NOT_READY", "Engine not running")), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      });
    }
    const result = await supervisor.client.run({
      code: `
using PicoGK;
public class Design {
  public static Voxels voxBuild(Library.Config cfg) {
    var b = new BBox3((float)cfg.fVoxelSizeMm*2,(float)cfg.fVoxelSizeMm*2,(float)cfg.fVoxelSizeMm*2,
                      20f-((float)cfg.fVoxelSizeMm*2),20f-((float)cfg.fVoxelSizeMm*2),20f-((float)cfg.fVoxelSizeMm*2));
    return Voxels.CreateFromMesh(Mesh.CreateBox(b), cfg.fVoxelSizeMm);
  }
}`,
      outDir: "",
      exports: ["stl"],
    });
    if (result.ok) return c.json({ ok: true, stats: result.value.stats });
    return new Response(JSON.stringify({ ok: false, error: result.error.message }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  });

  // ── WebSocket upgrade ──────────────────────────────────────────────────────

  app.get("/ws", (c) => {
    const convId = c.req.query("conversationId");
    if (!convId) return c.json(errRes("MISSING_PARAM", "conversationId required"), 400);
    const conv = conversationGet(convId);
    if (!conv) return c.json(errRes("NOT_FOUND", "Conversation not found"), 404);

    /** docs/04 §3 step 5: derived work. Rebuilds wait for P2 per-part builds (logged for now). */
    const runEffects = (effects: Effect[], conversationId: string) => {
      for (const e of effects) {
        if (e.t === "run.cancel" && e.runId !== "all") {
          supervisor?.client?.cancel(e.runId);
          runUpdateState(e.runId, "cancelled");
          broadcast(conversationId, {
            type: "run.status",
            runId: e.runId,
            state: "cancelled",
            attempt: 1,
          });
        } else if (e.t === "run.cancel") {
          for (const run of runListForConversation(conversationId)) {
            if (["done", "failed", "cancelled"].includes(run.state)) continue;
            supervisor?.client?.cancel(run.id);
            runUpdateState(run.id, "cancelled");
            broadcast(conversationId, {
              type: "run.status",
              runId: run.id,
              state: "cancelled",
              attempt: 1,
            });
          }
        } else if (e.t === "rebuild") {
          const v = variantGet(e.variantId);
          if (v) requestRebuild(v.projectId);
        } else log.info("scene effect queued", { effect: e.t });
      }
    };

    return handleWsUpgrade(c.req.raw, convId, (conversationId, _sessionId, ev) => {
      log.debug("WS client event", { conversationId, type: ev.type });

      if (ev.type === "run.cancel") {
        supervisor?.client?.cancel(ev.runId);
        runUpdateState(ev.runId, "cancelled");
        broadcast(
          conversationId,
          { type: "run.status", runId: ev.runId, state: "cancelled", attempt: 1 },
        );
      }

      if (ev.type === "viewport.capture.result") {
        resolveCapture(ev.requestId, ev.pngBase64);
      }

      // docs/04 §3–4: commands from this window go through the bus; the sender gets
      // cmd.ack / cmd.reject, every window gets scene.patch.
      if (ev.type === "cmd" || ev.type === "undo" || ev.type === "redo") {
        const deps: BusDeps = {
          emit: (frame) => {
            broadcastAll(frame);
            return null;
          },
        };
        let r: Result<CommandResult, CommandError>;
        try {
          r = ev.type === "cmd"
            ? dispatch({ kind: "user" }, {
              variantId: ev.variantId,
              baseRev: ev.baseRev,
              groupId: ev.groupId,
              cmd: ev.cmd,
            }, deps)
            : (ev.type === "undo" ? undo : redo)({ kind: "user" }, ev.variantId, deps);
        } catch (e) {
          log.error("command failed", { error: String(e) });
          r = {
            ok: false,
            error: { code: "INVALID_COMMAND", message: "the command could not be stored" },
          };
        }
        if (r.ok) {
          broadcast(conversationId, {
            type: "cmd.ack",
            id: ev.id,
            editId: r.value.editId,
            variantId: r.value.variantId,
            rev: r.value.rev,
            effects: r.value.effects,
          });
          runEffects(r.value.effects, conversationId);
        } else {
          broadcast(conversationId, {
            type: "cmd.reject",
            id: ev.id,
            code: r.error.code,
            message: r.error.message,
            current: r.error.current,
          });
        }
      }

      if (ev.type === "user.message") {
        // 1. Create DB message
        const msg = messageCreate(conversationId, "user", [{ t: "text", text: ev.text }]);
        broadcast(
          conversationId,
          {
            type: "message.created",
            message: {
              id: msg.id,
              role: msg.role,
              // MessageCreatedEvent carries the text; block structure stays server-side
              content: msg.content.map((b) => (b.t === "text" ? b.text : "")).join(""),
              createdAt: msg.createdAt,
            },
          },
        );

        // 2. Create DB run
        const projectId = conversationGet(conversationId)?.projectId;
        if (!projectId) return;

        // Model, effort (from the composer's mode) and speed come from Settings (docs/13 §2)
        const settings = resolveRunSettings(settingsGet(), ev.mode);
        const run = runCreate(conversationId, settings.model, { messageId: msg.id });
        broadcast(
          conversationId,
          { type: "run.status", runId: run.id, state: "queued", attempt: 1 },
        );

        // 3. Launch headless orchestrator in background
        const text = ev.text;
        setTimeout(async () => {
          const controller = new AbortController();
          const history = historyFromMessages(messageList(conversationId), msg.id);

          // B-003: the run gets the engine and data dir; frames are schema-typed (chatRun.ts)
          await runChat(
            {
              emit: (frame) => broadcast(conversationId, frame),
              ...(supervisor?.client ? { engine: supervisor.client } : {}),
              hub: wsHub,
              dataDir: getConfig().DATA_DIR,
              signal: controller.signal,
              onState: (rId, state, failure) =>
                runUpdateState(
                  rId,
                  state,
                  failure ? { errorCode: failure.code, errorDetail: failure.detail } : undefined,
                ),
              onAssistant: (blocks) => messageCreate(conversationId, "assistant", blocks),
            },
            { runId: run.id, projectId, conversationId, text, history, settings },
          );
        }, 0);
      }
    });
  });

  // ── B-rep CAD (docs/16): the panel's door; agents use the same gateway via cad_* tools ──
  mountCad(app, cad);

  // ── MCP (docs/14): agents drive the studio; the open window shows their work live ──────────

  app.all("/mcp", async (c) => {
    const cfg = getConfig();
    const token = c.req.header("X-PicoForge-Token") ??
      c.req.header("Authorization")?.replace(/^Bearer\s+/i, "");
    if (!token || (token !== await ensureMcpToken(cfg.DATA_DIR) && token !== getBootToken())) {
      log.warn("MCP request rejected: bad or missing token");
      return c.json(errRes("UNAUTHORIZED", "Send X-PicoForge-Token (deno task mcp:connect)"), 401);
    }
    return await handleMcpRequest(c.req.raw, {
      ...(supervisor?.client ? { engine: supervisor.client } : {}),
      hub: wsHub,
      dataDir: cfg.DATA_DIR,
      emit: broadcast,
      emitAll: broadcastAll,
    });
  });

  // ── Static files ──────────────────────────────────────────────────────────

  app.get("/files/:path{.+}", serveFile);

  // ── Frontend App ──────────────────────────────────────────────────────────

  app.get("/*", serveStatic({ root: STATIC_ROOT }));

  // ── 404 fallback ──────────────────────────────────────────────────────────

  app.notFound((c) => {
    return c.json({ error: { code: "NOT_FOUND", message: "Route not found" } }, 404);
  });

  // ── Error handler ─────────────────────────────────────────────────────────

  app.onError((err, c) => {
    const errId = crypto.randomUUID();
    log.error("Unhandled request error", { errId, message: err.message, stack: err.stack });
    return c.json(
      { error: { code: "INTERNAL", message: "An internal error occurred", errId } },
      500,
    );
  });

  return app;
}

export { broadcast };
