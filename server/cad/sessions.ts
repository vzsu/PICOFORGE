// server/cad/sessions.ts — one warm SolidCraft session per open project (docs/16 §2)
// Started on first use with the project's saved design, stopped after 10 idle minutes (saved first),
// at most MAX_SESSIONS at once; a crashed session restarts from the last saved design.sc.

import { join } from "jsr:@std/path@^1.0.0";
import { CadClient, type CadTransport } from "./client.ts";
import { cadDir, designPath, longPath, sessionInfoPath } from "./paths.ts";
import { makeLogger } from "../log.ts";

const log = makeLogger("cad.sessions");

export const MAX_SESSIONS = 3;
export const IDLE_MS = 10 * 60_000;

export interface CadSession {
  projectId: string;
  client: CadTransport;
  lastUsed: number;
  /** False once the engine process has exited (the manager then starts a fresh one). */
  isAlive(): boolean;
  stop(): Promise<void>;
}

/** Starts sessions; replaced by a fake in tests. */
export type SessionFactory = (projectId: string) => Promise<CadSession>;

/** The SolidCraft CLI: SOLIDCRAFT_CLI, else the newest vendored version, else null (CAD off). */
export function findCli(dataDir: string): string | null {
  const env = Deno.env.get("SOLIDCRAFT_CLI");
  if (env) return env;
  const root = join(dataDir, "vendor", "solidcraft");
  try {
    const versions = [...Deno.readDirSync(root)].filter((e) =>
      e.isDirectory && /^\d+\.\d+\.\d+$/.test(e.name)
    )
      .map((e) => e.name).sort((a, b) => {
        const pa = a.split(".").map(Number), pb = b.split(".").map(Number);
        return pa[0] - pb[0] || pa[1] - pb[1] || pa[2] - pb[2];
      });
    for (const v of versions.reverse()) {
      for (const exe of ["solidcraft-cli.exe", "solidcraft-cli"]) {
        const p = join(root, v, exe);
        try {
          if (Deno.statSync(p).isFile) return p;
        } catch { /* next */ }
      }
    }
  } catch { /* no vendor folder */ }
  return null;
}

/** The real factory: spawn `solidcraft-cli mcp --headless --http 127.0.0.1:0` for a project. */
export function processFactory(cli: string, dataDir: string): SessionFactory {
  return async (projectId) => {
    const dir = cadDir(dataDir, projectId);
    await Deno.mkdir(join(dir, "view"), { recursive: true });
    const info = sessionInfoPath(dataDir, projectId);
    await Deno.mkdir(join(longPath(dataDir), "private", "cad"), { recursive: true });
    try {
      await Deno.remove(info);
    } catch { /* none */ }
    const design = designPath(dataDir, projectId);
    let hasDesign = false;
    try {
      hasDesign = Deno.statSync(design).isFile;
    } catch { /* new project */ }
    const args = [
      "mcp",
      "--headless",
      "--http",
      "127.0.0.1:0",
      "--http-info-file",
      info,
      "--require-allow-path",
      "--allow-path",
      dir,
      "--param-check",
      "warn",
      ...(hasDesign ? ["--in", design] : []),
    ];
    const child = new Deno.Command(cli, { args, stdin: "null", stdout: "null", stderr: "piped" })
      .spawn();
    // stderr is drained (never logged verbatim: it may name paths) so the pipe cannot fill up
    void child.stderr.pipeTo(new WritableStream());
    let conn: { url: string; token: string } | null = null;
    for (let i = 0; i < 150 && !conn; i++) {
      try {
        const j: unknown = JSON.parse(await Deno.readTextFile(info));
        if (
          typeof j === "object" && j !== null && "url" in j && typeof j.url === "string" &&
          "token" in j && typeof j.token === "string" && j.url.startsWith("http://127.0.0.1:")
        ) conn = { url: j.url, token: j.token };
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    if (!conn) {
      try {
        child.kill();
      } catch { /* gone */ }
      throw new Error("the CAD engine did not start within 15 s");
    }
    log.info("CAD session started", { projectId, design: hasDesign });
    let alive = true;
    let stopping = false; // a kill exits with code 1 on Windows: not a crash
    void child.status.then((s) => {
      alive = false;
      if (!stopping && s.code !== 0) log.warn("CAD session exited", { projectId, code: s.code });
    });
    const session: CadSession = {
      projectId,
      client: new CadClient(conn.url, conn.token),
      lastUsed: Date.now(),
      isAlive: () => alive,
      async stop() {
        if (!alive) return;
        stopping = true;
        try {
          child.kill();
        } catch { /* gone */ }
        await child.status;
      },
    };
    return session;
  };
}

export class CadSessions {
  private readonly sessions = new Map<string, Promise<CadSession>>();
  private sweeper: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly factory: SessionFactory,
    private readonly beforeStop: (projectId: string, s: CadSession) => Promise<void> = () =>
      Promise.resolve(),
  ) {}

  /** The project's session, started if needed; the least recently used one makes room. */
  async get(projectId: string): Promise<CadSession> {
    const known = this.sessions.get(projectId);
    if (known) {
      const s = await known.catch(() => null);
      if (s && s.isAlive()) {
        s.lastUsed = Date.now();
        return s;
      }
      this.sessions.delete(projectId);
    }
    if (this.sessions.size >= MAX_SESSIONS) await this.evictOldest();
    const starting = this.factory(projectId);
    this.sessions.set(projectId, starting);
    starting.catch(() => this.sessions.delete(projectId));
    this.sweeper ??= setInterval(() => void this.sweepIdle(), 60_000);
    return await starting;
  }

  private async evictOldest(): Promise<void> {
    let oldest: CadSession | null = null;
    for (const p of this.sessions.values()) {
      const s = await p.catch(() => null);
      if (s && (!oldest || s.lastUsed < oldest.lastUsed)) oldest = s;
    }
    if (oldest) await this.close(oldest.projectId);
  }

  /** A session for the project is running or starting. */
  isOpen(projectId: string): boolean {
    return this.sessions.has(projectId);
  }

  async sweepIdle(now = Date.now()): Promise<void> {
    for (const [id, p] of this.sessions) {
      const s = await p.catch(() => null);
      if (s && now - s.lastUsed > IDLE_MS) await this.close(id);
    }
  }

  async close(projectId: string): Promise<void> {
    const p = this.sessions.get(projectId);
    if (!p) return;
    this.sessions.delete(projectId);
    const s = await p.catch(() => null);
    if (!s) return;
    try {
      await this.beforeStop(projectId, s);
    } catch (e) {
      log.warn("could not save before stopping", { projectId, error: String(e) });
    }
    await s.stop();
  }

  async closeAll(): Promise<void> {
    if (this.sweeper !== null) clearInterval(this.sweeper);
    this.sweeper = null;
    for (const id of [...this.sessions.keys()]) await this.close(id);
  }

  get open(): number {
    return this.sessions.size;
  }
}
