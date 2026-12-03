// server/cad/registry.ts — SolidCraft's command registry with input schemas, read once per version
// `solidcraft-cli commands --schemas` prints the same bytes for the same build, so it is cached in
// <dataDir>/cache/solidcraft-<version>-commands.json and parsed once per server run.

import { join } from "jsr:@std/path@^1.0.0";
import { z } from "zod";

export const CadCommand = z.object({
  id: z.string(),
  label: z.string().default(""),
  panel: z.string().default(""),
  icon: z.string().nullable().optional(),
  params: z.string().default(""),
  input: z.unknown().optional(),
}).passthrough();
export type CadCommand = z.infer<typeof CadCommand>;

export interface CadRegistry {
  version: string;
  list(): CadCommand[];
  get(id: string): CadCommand | undefined;
}

export async function loadRegistry(cli: string, dataDir: string): Promise<CadRegistry> {
  const v = await new Deno.Command(cli, { args: ["--version"], stdout: "piped", stderr: "null" })
    .output();
  const version = new TextDecoder().decode(v.stdout).trim().split(/\s+/).pop() ?? "unknown";
  const cache = join(
    dataDir,
    "cache",
    `solidcraft-${version.replace(/[^0-9.]/g, "")}-commands.json`,
  );
  let text: string | null = null;
  try {
    text = await Deno.readTextFile(cache);
  } catch {
    const out = await new Deno.Command(cli, {
      args: ["commands", "--schemas"],
      stdout: "piped",
      stderr: "null",
    })
      .output();
    if (!out.success) throw new Error("solidcraft-cli commands --schemas failed");
    text = new TextDecoder().decode(out.stdout);
    await Deno.mkdir(join(dataDir, "cache"), { recursive: true });
    await Deno.writeTextFile(cache, text);
  }
  const parsed = z.array(CadCommand).safeParse(JSON.parse(text));
  if (!parsed.success) throw new Error("unexpected command registry format");
  const byId = new Map(parsed.data.map((c) => [c.id, c]));
  return { version, list: () => parsed.data, get: (id) => byId.get(id) };
}
