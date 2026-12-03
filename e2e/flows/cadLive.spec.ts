// e2e/flows/cadLive.spec.ts — UI-FLOW-cad (docs/16 §7). The user and a scripted MCP agent edit
// the same B-rep design: commands from the CAD tab's search and schema form, a batch from the agent,
// a parameter edit, undo; every change shows in the panel and the viewport of the open window.
// Needs the SolidCraft CLI (skipped without it). No model, no API key.

import { expect, test } from "@playwright/test";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type LiveServer, startLiveServer } from "./liveServer.ts";

const PORT = Number(process.env.PF_CAD_FLOW_PORT ?? 7421);
const MCP_TOKEN = "e2e-mcp-token-cad-0123456789abcdef";

function findCli(): string | null {
  if (process.env.SOLIDCRAFT_CLI) return process.env.SOLIDCRAFT_CLI;
  const root = join(homedir(), "PicoForge", "vendor", "solidcraft");
  if (!existsSync(root)) return null;
  for (const v of readdirSync(root).sort().reverse()) {
    const exe = join(root, v, process.platform === "win32" ? "solidcraft-cli.exe" : "solidcraft-cli");
    if (existsSync(exe)) return exe;
  }
  return null;
}
const CLI = findCli();

let srv: LiveServer | null = null;
let rpcId = 0;

async function tool(name: string, args: Record<string, unknown>) {
  const res = await fetch(`${srv!.origin}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-11-25",
      "X-PicoForge-Token": MCP_TOKEN,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
  });
  expect(res.status).toBe(200);
  const msg = await res.json();
  const text = msg.result?.content?.find((c: { type: string }) => c.type === "text")?.text;
  return { isError: msg.result?.isError === true, body: text ? JSON.parse(text) : null };
}

test.describe("UI-FLOW-cad", () => {
  test.skip(!CLI, "SolidCraft CLI not vendored");
  test.describe.configure({ timeout: 240_000 });

  test.beforeAll(async () => {
    test.setTimeout(240_000);
    srv = await startLiveServer(PORT, { PICOFORGE_MCP_TOKEN: MCP_TOKEN, SOLIDCRAFT_CLI: CLI! });
  });

  test.afterAll(() => {
    srv?.stop();
    srv = null;
  });

  test("UI-FLOW-cad the user and an agent model one B-rep design together, live", async ({ page }) => {
    await page.goto(`${srv!.origin}/?t=${srv!.token}`);
    await page.getByTestId("chat-tab-cad").click();
    await expect(page.getByTestId("cad-panel")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("cad-status")).toContainText("No B-rep design");

    // 1. the user: search → schema form → run
    await page.getByTestId("cad-search").fill("box");
    await page.getByTestId("cad-cmd-solid.box").click();
    const form = page.getByTestId("cad-form");
    await expect(form).toHaveAttribute("data-command", "solid.box");
    await form.locator("#cad-f-length").fill("20");
    await form.locator("#cad-f-width").fill("10");
    await form.locator("#cad-f-height").fill("5");
    await page.getByTestId("cad-run").click();
    await expect(page.getByTestId("cad-timeline").locator("li")).toHaveCount(1, { timeout: 30_000 });
    await expect(page.getByTestId("cad-bodies").locator("li")).toHaveCount(1);
    await expect(page.getByTestId("cad-status")).toContainText("Changed by you");
    const vp = page.locator("[data-parts]").first();
    await expect(vp).toHaveAttribute("data-parts", "1", { timeout: 30_000 });

    // 2. an MCP agent adds a parameter and a pin driven by it, in one batch
    const init = await fetch(`${srv!.origin}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-11-25",
        "X-PicoForge-Token": MCP_TOKEN,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++rpcId,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "cad-agent", version: "1" } },
      }),
    });
    expect(init.status).toBe(200);
    const opened = await tool("open_project", {});
    const projectId = String(opened.body.projectId);
    const inspect = await tool("cad_inspect", { projectId });
    expect(inspect.isError).toBe(false);
    const batch = await tool("cad_batch", {
      projectId,
      baseRevision: inspect.body.revision,
      steps: [
        { command: "parameters.add", params: { name: "w", expression: "8 mm" } },
        {
          command: "solid.cylinder",
          params: { radius: "w / 2", height: 12, base: [40, 0, 0], name: "Pin", body_name: "Pin" },
        },
        { command: "material.assign", params: { bodies: ["Pin"], material: "Steel" } },
      ],
    });
    expect(batch.isError, JSON.stringify(batch.body)).toBe(false);
    await expect(page.getByTestId("cad-param-w")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("cad-body-Pin")).toContainText("Steel");
    await expect(vp).toHaveAttribute("data-parts", "2", { timeout: 30_000 });
    // agents may model but never reconfigure the app
    const refused = await tool("cad_call", { projectId, id: "settings.theme", params: {} });
    expect(refused.isError).toBe(true);
    expect(refused.body.code).toBe("FORBIDDEN");

    if (process.env.PF_SHOTS) await page.screenshot({ path: "reports/e2e/cad-flow-agent.png" });

    // 3. the user edits the agent's parameter: the pin rebuilds (fully editable)
    const pinVolume = () => page.getByTestId("cad-body-Pin").locator(".pf-cad-val").nth(1).innerText();
    const before = await pinVolume();
    const w = page.getByTestId("cad-param-w").locator("input");
    await w.fill("16 mm");
    await w.press("Enter");
    await expect.poll(pinVolume, { timeout: 30_000 }).not.toBe(before);

    // 4. a stale agent write is refused with the current design
    const stale = await tool("cad_call", {
      projectId,
      id: "solid.box",
      params: { length: 1, width: 1, height: 1 },
      baseRevision: inspect.body.revision,
    });
    expect(stale.isError).toBe(true);
    expect(stale.body.code).toBe("STALE_REV");

    // 5. the explorer eye hides the pin for everyone (browser.visibility), and shows it again
    await page.getByRole("button", { name: "Hide Pin" }).first().click();
    await expect(vp).toHaveAttribute("data-parts", "1", { timeout: 30_000 });
    await expect(page.getByTestId("cad-body-Pin").getByRole("button", { name: "Show Pin" })).toBeVisible();
    await page.getByTestId("cad-body-Pin").getByRole("button", { name: "Show Pin" }).click();
    await expect(vp).toHaveAttribute("data-parts", "2", { timeout: 30_000 });

    // 6. undo (anyone's last change) twice: the show, the hide, then the pin edit is the next one
    await page.getByTestId("cad-undo").click();
    await expect(vp).toHaveAttribute("data-parts", "1", { timeout: 30_000 });
    await page.getByTestId("cad-undo").click();
    await expect(vp).toHaveAttribute("data-parts", "2", { timeout: 30_000 });
    await page.getByTestId("cad-undo").click();
    await expect.poll(pinVolume, { timeout: 30_000 }).toBe(before);
    if (process.env.PF_SHOTS) {
      await page.getByTestId("cad-feature-2").hover();
      await page.screenshot({ path: "reports/e2e/cad-flow-end.png" });
      await page.getByTestId("cad-search").fill("fillet");
      await page.getByTestId("cad-cmd-solid.fillet").click();
      await page.getByTestId("cad-form").getByRole("button", { name: /More options/ }).click();
      await page.screenshot({ path: "reports/e2e/cad-flow-form.png" });
    }
  });
});
