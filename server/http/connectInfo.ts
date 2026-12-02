// server/http/connectInfo.ts — what Settings → MCP connections shows (docs/14 §10, UX-4)
// The addresses the server is actually reachable at right now, and a copy-paste prompt that tells an
// agent how to connect and how to use PicoForge properly. The token is in the payload (Settings is
// behind the boot token); the window masks it until the user reveals it.

export interface Address {
  url: string;
  /** "this computer" (loopback) or "network" (another machine on the LAN). */
  scope: "this computer" | "network";
  /** False when the server is bound to loopback: listed so the user sees what enabling would give. */
  reachable: boolean;
  iface?: string;
}

export interface ConnectInfo {
  url: string;
  token: string;
  claudeCode: string;
  bind: { host: string; port: number };
  networkAccess: boolean;
  addresses: Address[];
  /** The agent prompt with the token as {TOKEN} (the window substitutes masked or real). */
  agentPrompt: string;
  checkedAt: number;
}

interface Iface {
  name: string;
  family: string;
  address: string;
}

/** Non-internal IPv4 addresses of this machine; [] when the OS view is not permitted. */
export function lanAddresses(read: () => Iface[] = () => Deno.networkInterfaces()): Iface[] {
  try {
    return read().filter((i) =>
      i.family === "IPv4" && !i.address.startsWith("127.") && !i.address.startsWith("169.254.")
    );
  } catch {
    return []; // started without --allow-sys=networkInterfaces: loopback only
  }
}

export function agentPrompt(url: string): string {
  return [
    "You can use PicoForge, a local computational-engineering studio (PicoGK voxel CAD), through its MCP server.",
    `Connect: claude mcp add --transport http picoforge ${url} --header "X-PicoForge-Token: {TOKEN}"`,
    "",
    "How to work with it:",
    "1. Read the resource picoforge://guide first, completely: tools, the code contract, materials, worked examples.",
    "2. open_project {projectName}: the user's PicoForge window switches to it and shows your work live.",
    '3. post_message {kind:"request"} with the user\'s words, then {kind:"plan"} with your plan.',
    "4. submit_design_brief: real parameters with units and the physics checks of the category; fix any violation it returns.",
    "5. run_picogk with ONE complete C# file (public static class Design, public static Voxels voxBuild(Ctx ctx)).",
    '   Read every dimension with ctx.P("name"). Register each separate printable part with',
    '   ctx.Part("name", () => ..., "Material") and combine parts with ctx.Op(...); return ctx.UnionOfParts().',
    "6. Check what you built: inspect_geometry (sections, walls, rays) and capture_viewport (iso/front/top/right).",
    "   Repair with the repairHint a failed build returns. Stop and ask the user on NEEDS_DECISION.",
    "7. Tune with get_scene and set_param (numbers or expressions); only the parts that read a parameter rebuild.",
    '8. Finish with post_message {kind:"report"}: parts, materials, masses, checks, and what to print or machine.',
    "Rules: never guess an API (search_docs), keep the envelope within 400 mm (scale models: *_full values and a",
    "scale parameter), and keep walls at least the material minimum and 3 voxels.",
  ].join("\n");
}

export function connectInfo(
  host: string,
  port: number,
  token: string,
  ifaces: Iface[],
  now = Date.now(),
): ConnectInfo {
  const networkAccess = host === "0.0.0.0" || (!host.startsWith("127.") && host !== "localhost");
  const local = `http://127.0.0.1:${port}/mcp`;
  const addresses: Address[] = [{ url: local, scope: "this computer", reachable: true }];
  for (const i of ifaces) {
    addresses.push({
      url: `http://${i.address}:${port}/mcp`,
      scope: "network",
      reachable: networkAccess && (host === "0.0.0.0" || host === i.address),
      iface: i.name,
    });
  }
  return {
    url: local,
    token,
    claudeCode:
      `claude mcp add --transport http picoforge ${local} --header "X-PicoForge-Token: ${token}"`,
    bind: { host, port },
    networkAccess,
    addresses,
    agentPrompt: agentPrompt(local),
    checkedAt: now,
  };
}
