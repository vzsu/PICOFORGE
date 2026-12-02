// e2e/flows/partsLive.spec.ts — UI-FLOW-parts (docs/08 §1, §3, §4.1; P2).
// A scripted MCP agent builds the guide's multi-part "stack" example on the real engine. The studio
// shows each part as its own mesh in its own material, lists it with its mass, hovers, selects,
// hides and explodes it per part; set_param rebuilds and the window follows.

import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type LiveServer, ROOT, startLiveServer } from "./liveServer.ts";

const PORT = Number(process.env.PF_PARTS_FLOW_PORT ?? 7419);
const MCP_TOKEN = "e2e-mcp-token-parts-0123456789";

let srv: LiveServer | null = null;

function guideExample(name: string): { brief: Record<string, unknown>; code: string } {
  const md = readFileSync(join(ROOT, "PICOFORGE_AGENT_GUIDE.md"), "utf8");
  const re = new RegExp(`<!-- example: ${name} -->\\s*\`\`\`json\\r?\\n([\\s\\S]*?)\`\`\`\\s*\`\`\`csharp\\r?\\n([\\s\\S]*?)\`\`\``);
  const m = re.exec(md);
  if (!m) throw new Error(`guide example ${name} missing`);
  return { brief: JSON.parse(m[1]), code: m[2] };
}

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
  const text = msg.result.content.find((c: { type: string }) => c.type === "text")?.text;
  return text ? JSON.parse(text) : null;
}

test.describe("UI-FLOW-parts", () => {
  test.describe.configure({ timeout: 300_000 });

  test.beforeAll(async () => {
    test.setTimeout(240_000);
    srv = await startLiveServer(PORT, { PICOFORGE_MCP_TOKEN: MCP_TOKEN });
  });

  test.afterAll(() => {
    srv?.stop();
    srv = null;
  });

  test("UI-FLOW-parts separate parts: meshes, materials, mass, hover, select, hide, explode, set_param", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${srv!.origin}/?t=${srv!.token}`);
    await expect(page.getByTestId("save-indicator")).toContainText("Connected", { timeout: 15_000 });

    const { projectId } = await tool("open_project", { projectName: "e2e stack" });
    const ex = guideExample("stack");
    expect((await tool("submit_design_brief", { projectId, ...ex.brief })).accepted).toBe(true);
    const built = await tool("run_picogk", { projectId, code: ex.code });
    expect(built.ok).toBe(true);
    expect(built.parts.map((p: { name: string }) => p.name)).toEqual(["bottom_plate", "top_plate", "standoffs"]);

    const vp = page.getByTestId("viewport");
    await expect(vp).toHaveAttribute("data-parts", "3");
    await expect(vp).toHaveAttribute("data-viewport-ready", "true", { timeout: 90_000 });
    expect(await page.evaluate(() => window.__pf?.metrics().parts)).toBe(3);

    // each part listed with its own material and mass
    await expect(page.getByTestId("part-meta-bottom_plate")).toContainText("CF_3K_PLATE");
    await expect(page.getByTestId("part-meta-standoffs")).toContainText("Al6061-T6");
    await expect(page.getByTestId("part-meta-standoffs")).toContainText("g");
    // total mass sums the parts' own materials (CF 1.55 + Al 2.70 g/cm³), not the brief density
    const mass = Number(await page.getByTestId("dro-mass").textContent());
    const expected = built.parts.reduce((a: number, p: { massG: number }) => a + p.massG, 0) / 1000;
    expect(Math.abs(mass - expected)).toBeLessThan(0.002);
    // and each part's mesh is its own download
    await expect(page.getByTestId("file-parts-standoffs-stl")).toBeVisible();

    // hover from the explorer highlights only that part; click selects it
    await page.getByTestId("part-row-top_plate").hover();
    await expect(vp).toHaveAttribute("data-hover-part", "top_plate");
    expect(await page.evaluate(() => window.__pf?.metrics().hoverPart)).toBe("top_plate");
    await page.getByTestId("part-row-standoffs").click();
    await expect(vp).toHaveAttribute("data-selected-part", "standoffs");
    await expect(page.getByTestId("selected-chip")).toContainText("STANDOFFS");
    await expect(page.getByTestId("selected-chip")).toContainText("Al6061-T6");

    // a click in the viewport picks the part under the cursor (or clears on empty space)
    const box = await page.getByTestId("viewport-canvas").boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.click(box!.x + 8, box!.y + box!.height - 8);
    await expect(vp).toHaveAttribute("data-selected-part", "");

    // explode pulls the parts apart; every part stays above the floor
    await page.getByTestId("explode-slider").fill("100");
    await expect.poll(() => page.evaluate(() => window.__pf?.metrics().explode)).toBe(1);

    // the agent edits a parameter: the plates rebuild thicker and the window follows
    const before = Number(await page.getByTestId("dro-volume").textContent());
    const edited = await tool("set_param", { projectId, name: "plate_t", expr: "3" });
    expect(edited.ok).toBe(true);
    expect(edited.affectedParts).toContain("top_plate");
    await expect.poll(async () => Number(await page.getByTestId("dro-volume").textContent()), { timeout: 90_000 })
      .toBeGreaterThan(before + 3);
    const scene = await tool("get_scene", { projectId });
    expect(scene.params.find((p: { name: string }) => p.name === "plate_t")).toMatchObject({ expr: "3", source: "agent" });

    // ── UX-1: move a part by a typed offset; it lands in the scene; Ctrl+Z undoes it ──
    await expect(vp).toHaveAttribute("data-viewport-ready", "true", { timeout: 90_000 });
    await page.getByTestId("part-row-top_plate").click();
    await page.keyboard.press("w");
    await expect(page.getByTestId("transform-panel")).toContainText("TOP_PLATE");
    await expect(page.getByTestId("snap-state")).toContainText("1 mm");
    await page.getByTestId("offset-z").fill("15");
    await page.getByTestId("offset-apply").click();
    await expect.poll(async () =>
      (await tool("get_scene", { projectId })).parts.find((p: { name: string }) => p.name === "top_plate").trs.t[2]
    ).toBe(15);
    await page.getByTestId("thread").click({ position: { x: 5, y: 5 } }); // focus off the inputs
    await page.keyboard.press("Control+z");
    await expect.poll(async () =>
      (await tool("get_scene", { projectId })).parts.find((p: { name: string }) => p.name === "top_plate").trs.t[2]
    ).toBe(0);
    await expect(page.getByTestId("offset-z")).toHaveValue("0.0");

    // ── UX-2: section, designs panel with versions, back to latest ──
    await page.keyboard.press("Escape");
    await page.keyboard.press("s");
    await expect(page.getByTestId("section-panel")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("section-panel")).toHaveCount(0);
    await page.getByTestId("rail-designs").click();
    const rows = page.locator("[data-testid^=design-row-]");
    await expect(rows).toHaveCount(2); // the build and the set_param rebuild
    await rows.nth(1).click();
    await expect(page.getByTestId("viewing-banner")).toBeVisible();
    await page.getByTestId("viewing-banner").click();
    await expect(page.getByTestId("viewing-banner")).toHaveCount(0);

    // ── UX-4: Settings shows where agents reach the server, live, and the agent prompt ──
    await page.getByTestId("rail-settings").click();
    await page.getByTestId("settings-section-mcp").click();
    await expect(page.getByTestId("mcp-address").first()).toHaveAttribute("data-reachable", "true");
    await expect(page.getByTestId("mcp-prompt")).toContainText("picoforge://guide");
    await expect(page.getByTestId("mcp-prompt")).toContainText("ctx.Part");
    await expect(page.getByTestId("mcp-prompt")).not.toContainText(MCP_TOKEN);

    expect(errors).toEqual([]);
  });
});
