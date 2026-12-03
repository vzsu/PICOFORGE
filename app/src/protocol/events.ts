// GENERATED from server/domain/events.ts by `deno task gen:protocol`. Do not edit here.
// server/domain/events.ts — Single source of truth for all WS event schemas
// All WS frames validated here on BOTH sides (SYS_DESIGN §3.3)

import { z } from "zod";
import { ModeSchema } from "./modes.ts";
import { CommandErrorCodeSchema, EffectSchema, PatchOpSchema } from "./commands.ts";

// ─── Client → Server ──────────────────────────────────────────────────────────

export const UserMessageEvent = z.object({
  type: z.literal("user.message"),
  text: z.string().min(1).max(32_000),
  /** Composer mode (docs/02 §4); absent → STD. Picks the effort from Settings (docs/13 §2). */
  mode: ModeSchema.optional(),
  attachments: z.array(z.object({ artifactId: z.string() })).optional(),
});

export const RunCancelEvent = z.object({
  type: z.literal("run.cancel"),
  runId: z.string(),
});

export const ViewportCaptureResultEvent = z.object({
  type: z.literal("viewport.capture.result"),
  requestId: z.string(),
  pngBase64: z.string().optional(),
  error: z.string().optional(),
});

export const PingEvent = z.object({
  type: z.literal("ping"),
});

/**
 * docs/04 §4 `cmd {id, cmd}`: any command (docs/04 §3). `cmd` stays unknown here: the bus
 * validates it with CommandSchema and answers cmd.reject INVALID_COMMAND, so one bad command never
 * drops the socket.
 */
export const CmdEvent = z.object({
  type: z.literal("cmd"),
  id: z.string().min(1).max(64),
  variantId: z.string().optional(),
  baseRev: z.number().int().nonnegative().optional(),
  groupId: z.string().max(64).optional(),
  cmd: z.unknown(),
});

/** Undo / redo the newest edit group of a variant (docs/06 §4 rule 2). */
export const UndoEvent = z.object({
  type: z.literal("undo"),
  id: z.string().min(1).max(64),
  variantId: z.string(),
});
export const RedoEvent = z.object({
  type: z.literal("redo"),
  id: z.string().min(1).max(64),
  variantId: z.string(),
});

export const ClientEventSchema = z.discriminatedUnion("type", [
  UserMessageEvent,
  RunCancelEvent,
  ViewportCaptureResultEvent,
  PingEvent,
  CmdEvent,
  UndoEvent,
  RedoEvent,
]);

export type ClientEvent = z.infer<typeof ClientEventSchema>;

// ─── Server → Client ──────────────────────────────────────────────────────────

/** Base: every server frame has a monotonic seq */
const withSeq = <T extends z.ZodRawShape>(shape: T) =>
  z.object({ seq: z.number().int().nonnegative(), ...shape });

export const HelloEvent = withSeq({
  type: z.literal("hello"),
  sessionId: z.string(),
  resumeFrom: z.number().int().nonnegative(),
});

export const ChatDeltaEvent = withSeq({
  type: z.literal("chat.delta"),
  messageId: z.string(),
  textDelta: z.string(),
});

export const ChatBlockEvent = withSeq({
  type: z.literal("chat.block"),
  messageId: z.string(),
  block: z.unknown(), // typed per block kind: brief | note
});

export const ChatDoneEvent = withSeq({
  type: z.literal("chat.done"),
  messageId: z.string(),
  usage: z.object({ inputTokens: z.number(), outputTokens: z.number() }),
});

export const RunState = z.enum([
  "queued",
  "understanding",
  "briefing",
  "building",
  "inspecting",
  "awaiting_user",
  "codegen",
  "compiling",
  "executing",
  "validating",
  "rendering",
  "done",
  "failed",
  "cancelled",
]);
export type RunState = z.infer<typeof RunState>;

export const RunStatusEvent = withSeq({
  type: z.literal("run.status"),
  runId: z.string(),
  state: RunState,
  attempt: z.number().int().nonnegative(),
  stage: z.string().optional(),
});

export const StepStartEvent = withSeq({
  type: z.literal("step.start"),
  runId: z.string(),
  stepId: z.string(),
  tool: z.string(),
  title: z.string(),
});

export const StepLogEvent = withSeq({
  type: z.literal("step.log"),
  runId: z.string(),
  stepId: z.string(),
  line: z.string(),
});

export const StepDoneEvent = withSeq({
  type: z.literal("step.done"),
  runId: z.string(),
  stepId: z.string(),
  ok: z.boolean(),
  summaryJson: z.unknown().optional(),
});

export const GeometryStats = z.object({
  volumeCm3: z.number(),
  bbox: z.object({
    min: z.tuple([z.number(), z.number(), z.number()]),
    max: z.tuple([z.number(), z.number(), z.number()]),
  }),
  triangles: z.number().int(),
  watertight: z.boolean(),
  voxelSizeMm: z.number(),
});
export type GeometryStats = z.infer<typeof GeometryStats>;

/**
 * One registered part of a build (ctx.Part / ctx.Op, docs/08 §1). `display` parts are the separate
 * printable parts: they carry their own mesh `url` and stats; consumed inputs (cutters) do not.
 */
export const GeometryPart = z.object({
  name: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/),
  kind: z.enum(["part", "op"]),
  material: z.string(),
  display: z.boolean(),
  url: z.string().nullable(),
  /** Compact indexed mesh for the viewport (PFM1); null for builds before it existed. */
  viewUrl: z.string().nullable().optional(),
  op: z.enum(["union", "subtract", "intersect"]).nullable(),
  inputs: z.array(z.string()),
  reads: z.array(z.string()),
  stats: z.object({
    volumeCm3: z.number(),
    massG: z.number(),
    bbox: z.object({
      min: z.tuple([z.number(), z.number(), z.number()]),
      max: z.tuple([z.number(), z.number(), z.number()]),
    }),
    triangles: z.number().int(),
    watertight: z.boolean(),
  }).nullable(),
});
export type GeometryPart = z.infer<typeof GeometryPart>;

export const GeometryReadyEvent = withSeq({
  type: z.literal("geometry.ready"),
  runId: z.string(),
  artifactId: z.string(),
  url: z.string(),
  format: z.enum(["glb", "stl"]),
  stats: GeometryStats,
  /** Compact indexed mesh of the whole part for the viewport (PFM1); STL stays for downloads. */
  viewUrl: z.string().optional(),
  /** Separate parts of the build; absent for single-mesh designs (no ctx.Part). */
  parts: z.array(GeometryPart).max(64).optional(),
});

export const ViewportCaptureRequestEvent = withSeq({
  type: z.literal("viewport.capture.request"),
  requestId: z.string(),
  view: z.enum(["iso", "front", "top", "right", "current"]),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});

export const ErrorEvent = withSeq({
  type: z.literal("error"),
  errId: z.string(),
  code: z.string(),
  message: z.string(),
  recoverable: z.boolean(),
});

export const PongEvent = withSeq({
  type: z.literal("pong"),
});

export const AskUserEvent = withSeq({
  type: z.literal("ask_user"),
  runId: z.string(),
  question: z.string(),
  options: z.array(z.string()),
});

export const MessageCreatedEvent = withSeq({
  type: z.literal("message.created"),
  message: z.object({
    id: z.string(),
    role: z.string(),
    content: z.string(),
    createdAt: z.number(),
    /** Who wrote it when not the human at this window: "mcp:<client>" (docs/14 §10). */
    origin: z.string().optional(),
  }),
});

/** An MCP agent opened another project: the open window switches to it (docs/14 §10). */
export const SessionFocusEvent = withSeq({
  type: z.literal("session.focus"),
  projectId: z.string(),
  projectName: z.string(),
  conversationId: z.string(),
  origin: z.string(),
});

/**
 * docs/16 R11: a project's B-rep design changed (any actor). The CAD panel and the viewport follow:
 * timeline, parameters, and each visible body with its simplified viewport mesh.
 */
export const CadPatchEvent = withSeq({
  type: z.literal("cad.patch"),
  projectId: z.string(),
  actor: z.string(),
  revision: z.number().int(),
  undo: z.number().int(),
  redo: z.number().int(),
  timeline: z.array(
    z.object({
      id: z.number(),
      name: z.string(),
      type: z.string(),
      suppressed: z.boolean(),
      rolled_back: z.boolean(),
      error: z.string().nullable(),
      warning: z.string().nullable(),
    }).passthrough(),
  ).max(5000),
  params: z.array(z.record(z.unknown())).max(5000),
  bodies: z.array(z.object({
    name: z.string(),
    material: z.string().nullable(),
    massG: z.number().nullable(),
    volumeCm3: z.number().nullable(),
    closed: z.boolean().nullable(),
    visible: z.boolean(),
    viewUrl: z.string().nullable(),
  })).max(256),
});

/** docs/04 §4 cmd.ack: the command committed (editId null for run.* and variant.fork). */
export const CmdAckEvent = withSeq({
  type: z.literal("cmd.ack"),
  id: z.string(),
  editId: z.string().nullable(),
  variantId: z.string().nullable(),
  rev: z.number().int().nullable(),
  effects: z.array(EffectSchema),
});

/** docs/04 §4 cmd.reject: typed refusal; `current` carries the live value for STALE_REV. */
export const CmdRejectEvent = withSeq({
  type: z.literal("cmd.reject"),
  id: z.string(),
  code: CommandErrorCodeSchema,
  message: z.string(),
  current: z.unknown().optional(),
});

/** docs/04 §4 scene.patch: a variant changed (any actor). ops[] = the committed commands. */
export const ScenePatchEvent = withSeq({
  type: z.literal("scene.patch"),
  variantId: z.string(),
  rev: z.number().int().nonnegative(),
  ops: z.array(PatchOpSchema),
});

export const ServerEventSchema = z.discriminatedUnion("type", [
  HelloEvent,
  MessageCreatedEvent,
  ChatDeltaEvent,
  ChatBlockEvent,
  ChatDoneEvent,
  RunStatusEvent,
  StepStartEvent,
  StepLogEvent,
  StepDoneEvent,
  GeometryReadyEvent,
  ViewportCaptureRequestEvent,
  AskUserEvent,
  ErrorEvent,
  PongEvent,
  SessionFocusEvent,
  CadPatchEvent,
  CmdAckEvent,
  CmdRejectEvent,
  ScenePatchEvent,
]);

export type ServerEvent = z.infer<typeof ServerEventSchema>;

/**
 * A server frame before the hub stamps its seq. Distributive over the union, so an object
 * literal is checked against its own variant (`Omit<ServerEvent, "seq">` is not, and needed casts).
 */
export type ServerFrame = ServerEvent extends infer E ? E extends { seq: number } ? Omit<E, "seq">
  : never
  : never;
