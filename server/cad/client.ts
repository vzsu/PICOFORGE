// server/cad/client.ts — talk to one SolidCraft MCP session over Streamable HTTP (loopback, bearer)
// The session's token stays in this process; nothing here logs it.

import { z } from "zod";

export interface CadToolResult {
  ok: boolean;
  /** The tool's text (usually JSON). */
  text: string;
  /** Parsed JSON of `text`, when it is JSON. */
  json: unknown;
}

const RpcReply = z.object({
  jsonrpc: z.literal("2.0").optional(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string() }).optional(),
});

const ToolReply = z.object({
  content: z.array(z.object({ type: z.string(), text: z.string().optional() }).passthrough())
    .default([]),
  isError: z.boolean().optional(),
});

export class CadRpcError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export interface CadTransport {
  callTool(name: string, args: Record<string, unknown>, timeoutMs?: number): Promise<CadToolResult>;
  readResource?(uri: string): Promise<string>;
}

export class CadClient implements CadTransport {
  private session = "";
  private nextId = 0;
  private initialized: Promise<void> | null = null;

  constructor(private readonly url: string, private readonly token: string) {}

  private async rpc(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(this.url, {
        method: "POST",
        signal: ctrl.signal,
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${this.token}`,
          "mcp-protocol-version": "2025-06-18",
          ...(this.session ? { "mcp-session-id": this.session } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++this.nextId, method, params }),
      });
      this.session = res.headers.get("mcp-session-id") ?? this.session;
      const text = await res.text();
      if (!res.ok) throw new CadRpcError(`HTTP_${res.status}`, text.slice(0, 200));
      const body = RpcReply.safeParse(JSON.parse(text));
      if (!body.success) {
        throw new CadRpcError("CAD_PROTOCOL", "malformed reply from the CAD engine");
      }
      if (body.data.error) throw new CadRpcError("CAD_RPC", body.data.error.message);
      return body.data.result;
    } catch (e) {
      if (e instanceof CadRpcError) throw e;
      if (e instanceof DOMException && e.name === "AbortError") {
        throw new CadRpcError(
          "TIMEOUT",
          `the CAD engine did not answer within ${Math.round(timeoutMs / 1000)} s`,
        );
      }
      throw new CadRpcError("CAD_DOWN", `the CAD engine is not reachable: ${String(e)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  private init(): Promise<void> {
    this.initialized ??= (async () => {
      await this.rpc("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "picoforge-gateway", version: "1" },
      }, 15_000);
    })().catch((e) => {
      this.initialized = null;
      throw e;
    });
    return this.initialized;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    timeoutMs = 60_000,
  ): Promise<CadToolResult> {
    await this.init();
    const raw = await this.rpc("tools/call", { name, arguments: args }, timeoutMs);
    const r = ToolReply.safeParse(raw);
    if (!r.success) {
      throw new CadRpcError("CAD_PROTOCOL", "malformed tool reply from the CAD engine");
    }
    const text = r.data.content.map((c) => c.text ?? "").join("\n");
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch { /* plain text */ }
    return { ok: !r.data.isError, text, json };
  }

  async readResource(uri: string): Promise<string> {
    await this.init();
    const raw = await this.rpc("resources/read", { uri }, 15_000);
    const r = z.object({
      contents: z.array(z.object({ text: z.string().optional() }).passthrough()),
    }).safeParse(raw);
    return r.success ? r.data.contents.map((c) => c.text ?? "").join("\n") : "";
  }
}
