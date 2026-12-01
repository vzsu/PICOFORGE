// app/src/ws/decode.ts — one server text frame → a validated ServerEvent, or null.
// Total: never throws, whatever arrives (P1 gate, PROTO-FUZZ-01). The WS client and the fuzz test
// share this function, so the test exercises exactly what the window runs.
import { type ServerEvent, ServerEventSchema } from "../protocol/events.ts";

export type FrameResult =
  | { ok: true; event: ServerEvent }
  | { ok: false; reason: string };

export function decodeFrame(data: unknown): FrameResult {
  if (typeof data !== "string") return { ok: false, reason: "not a text frame" };
  let raw: unknown;
  try {
    raw = JSON.parse(data);
  } catch {
    return { ok: false, reason: "not JSON" };
  }
  const parsed = ServerEventSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return { ok: false, reason: `${first?.path.join(".") ?? ""}: ${first?.message ?? "invalid"}` };
  }
  return { ok: true, event: parsed.data };
}
