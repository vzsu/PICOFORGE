// CONNECT-01/02 (UX-4, docs/14 §10): Settings shows where agents can reach the server right now,
// and a copy-paste prompt that teaches an agent to use PicoForge.
import { assert, assertEquals } from "jsr:@std/assert@^1.0.0";
import { connectInfo, lanAddresses } from "../connectInfo.ts";

const IFACES = [
  { name: "lo", family: "IPv4", address: "127.0.0.1" },
  { name: "Wi-Fi", family: "IPv4", address: "192.168.1.23" },
  { name: "Wi-Fi", family: "IPv6", address: "fe80::1" },
  { name: "link-local", family: "IPv4", address: "169.254.10.2" },
];

Deno.test("CONNECT-01 bound to loopback: LAN addresses are listed but not reachable; 0.0.0.0 makes them reachable", () => {
  const lan = lanAddresses(() => IFACES);
  assertEquals(lan.map((i) => i.address), ["192.168.1.23"]);

  const local = connectInfo("127.0.0.1", 7317, "tok", lan);
  assertEquals(local.networkAccess, false);
  assertEquals(local.addresses.map((a) => [a.url, a.scope, a.reachable]), [
    ["http://127.0.0.1:7317/mcp", "this computer", true],
    ["http://192.168.1.23:7317/mcp", "network", false],
  ]);
  const open = connectInfo("0.0.0.0", 7317, "tok", lan);
  assertEquals(open.networkAccess, true);
  assertEquals(open.addresses[1].reachable, true);
  // no OS permission: loopback only, never a throw
  assertEquals(
    lanAddresses(() => {
      throw new Deno.errors.NotCapable("sys");
    }),
    [],
  );
});

Deno.test("CONNECT-02 the agent prompt names the guide, the loop, separate parts and the token placeholder", () => {
  const p = connectInfo("127.0.0.1", 7317, "secret-token", []).agentPrompt;
  for (
    const must of [
      "picoforge://guide",
      "open_project",
      "submit_design_brief",
      "run_picogk",
      "ctx.Part",
      "set_param",
      "{TOKEN}",
    ]
  ) {
    assert(p.includes(must), `prompt lacks ${must}`);
  }
  assert(!p.includes("secret-token"), "the token is substituted by the window, never baked in");
});
