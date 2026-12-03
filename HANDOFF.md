# HANDOFF · 2026-12-03 · Claude (lead)

## Phase
- P0 gate: green except `smoke:live` (a real model costs money; it needs your approval and key).
- **P1 Contracts: gate green.** Schema round-trips pass, and fuzzed frames never crash the client.
- **P2 Parts and autosave: in progress.** Done so far:
  - parametric tables, expression engine, edit log with undo/redo and snapshots;
  - `ctx.Part` / `ctx.Op` separate parts end to end, with scene sync and parameter-edit rebuilds.
- P6 MCP was pulled forward and is done, plus the scene tools.
- **P2-CAD (new, 2026-12-03): B-rep CAD (SolidCraft) next to PicoGK behind PicoForge's one MCP.**
  - The server gateway, `cad_*` tools (MCP and the in-app agent) and the CAD tab with B-rep bodies in
    the viewport are working and tested.
  - ADR-004 and docs/16 are proposed; they await your accept.
- Branch `p1-contracts`.
- Print profiles, printability checks and the print animation are P10, after P9 (your 2026-12-01 call).

## Works now
- `deno task check`: 212 passed / 0 failed. `npx playwright test`: 10/10 (adds UI-FLOW-cad).
- **B-rep CAD (docs/16):**
  - Chat column → **CAD** tab: search any of the engine's commands and fill a form built from its
    schema; edit parameters in place; Edit, Suppress, Roll here or Delete timeline features; hide or
    show bodies and set their material.
  - Agents use `cad_*` on the same design through `/mcp`, and the in-app agent uses the same tools.
    Every change shows live in the panel and the viewport with "Changed by <actor>".
  - Rules: agents model but never reconfigure the app; files stay in `cad/<project>/`; there is a
    one-writer queue; a stale write is refused; 60 edits/min; an audit line per call.
  - The engine binary is `~/PicoForge/vendor/solidcraft/0.54.1/`; without it the tab and tools say
    "not installed".
- `dotnet test engine/PicoForge.sln`: Kit 20/20, ForgeEngine 29/29 (including ENG-PARTS-01).
- `deno task guide:check`: the 5 guide examples build on the real engine through MCP. The new `stack`
  example is a multi-material assembly: two CF plates of 18.6 g and 17.3 g, and Al standoffs of 4.2 g.
- `npx playwright test e2e/flows`: 4/4 (fan-mock, mcp-live, studio-controls, parts).
- **Separate parts.** Design code registers parts with `ctx.Part("name", () => …, "Material")` and
  combines them with `ctx.Op("name", BoolOp.Subtract, "a", "b")`. Then:
  - the engine exports one STL per printable part, with material, mass and which parameters it read;
  - the window shows each part as its own mesh in its material's look, with hover and select per part
    (selection colour), an eye button to hide a part, and an explode slider;
  - the explorer lists each part with material and mass, and each part STL is a separate download;
  - the parts and the brief's parameters land in the scene (one undo step per build).
- **Parameter edits.**
  - `set_param` (agents), or a WS `cmd param.set` (window), changes a value or an expression.
  - The edit is logged with its inverse and undoable; STALE_REV guards concurrent edits.
  - Only the parts that read the parameter are marked for rebuild. The latest design rebuilds with the
    new value (coalesced per project), and the window follows.
  - A user's or agent's value beats the brief's on later builds.
- **Agent tools:** `get_scene`, `set_param`, `transform_part`, `add_op` and `fork_variant`, all
  documented in the guide (§3, §9c, example 5).

- **Performance (2026-12-02):**
  - Engine PFM meshes, simplified once per build on the server to 300 k triangles, cached as
    `view/*.lod.pfm` with normals.
  - The browser does no welding or simplification, AO is memoised, and picking runs on the GPU.
  - Stack bake 4.3–7.9 s → 0.58 s; V8 24 s → 1.0 s; 36.8 MB → 5.3 MB per open.
- **UX-1..4 done:**
  - Move/rotate/scale gizmo with snapping, typed offset and undo.
  - Designs and Runs panels open versions; section, measure and capture tools.
  - Instant project switch.
  - Settings shows live reachable addresses plus a copy-paste agent prompt.

## Half-done (exact files and state)
- No UI yet for editing parameters (the bus and WS `param.set` exist). The inspector sheet is BACKLOG P4.
- The brief card shows the brief's original numbers, not edited scene values; the inspector will show
  scene params.
- Part transforms show in the viewport and are stored in the scene, but builds do not apply them to
  ops or exports yet (the 3MF assembly export will).
- Per-part cache (DATA-CACHE-*), the emitter with the user region (CAD-EQUIV/REGION) and the autosave
  drills (DATA-AUTOSAVE-02/03) are still open in P2.

## Next step (do this first)
0. Accept or amend ADR-004 / docs/16, and SPEC-GAP-CAD-01 (CLAUDE.md rule #1 wording; devlog
   2026-12-03). Then BACKLOG P2-CAD: one queue and one Ctrl+Z across engines, STEP/3MF export from
   the CAD tab, gizmo for B-rep bodies.
1. Try a multi-part design with Claude Code: "using picoforge, design a 3-inch FPV frame as separate
   printable parts …". Guide §9c teaches `ctx.Part`.
2. Continue P2: per-part cache, the emitter/user region, autosave drills; then P3 progressive preview.

## Red items
- Failing tests: none.
- The min-wall probe reads about 25 % low on thin slabs: 1.49 mm on a 2.0 mm CF plate. The guide
  example uses 2.5 mm plates. See BACKLOG P5.
- Budgets not met: first preview 17.9 s (≤ 10 s, P3); param rebuild 6.1 s (< 3 s, P2).

## Open questions for the human
- **Rotate the leaked API key.** It sits in the old `start.bat` and `conversations/15-JJULY.md` in
  `ChaitanyaDewangan/picoForge`. B-014 (fixed) also made `secret.env` readable over `/files` for a while.
- Approve one `smoke:live` run.
- Accept ADR-001/002/003.
- SPEC-GAPs:
  - (a) `engine.build` vs `engine.run`;
  - (b) `engine.convert` in docs/04 §5;
  - (c) "Connected" status text;
  - (d) one accent element;
  - (e) `scene.patch` ops[] = committed commands (PinTarget/PinRule now taken from the docs/06 comments);
  - (f) `post_message` MCP tool;
  - (g) `projectId` stands in for `variantId` (both are accepted now);
  - NEW (h) how parts leave the engine (`parts/<name>.stl` plus rows in report.json; SPEC-GAP-PARTS-01);
  - (i) P10 print spec wording (SPEC-GAP-PRINT-01/02);
  - NEW (j) SPEC-GAP-CAD-01: B-rep changes go through `CadGateway`, not `bus.dispatch`.
- Accept ADR-004 (SolidCraft CLI behind PicoForge's MCP; its brand licence keeps its name, logo and
  icons out of our UI).

## Risks noticed
- SolidCraft is a 333 MB binary per version. At most 3 sessions run at once (about 25 MiB idle
  each); a project without a design starts none.
- The B-rep panel's Undo is SolidCraft's history (anyone's last B-rep change). Ctrl+Z still undoes
  scene edits only, until R6.
- The MCP token in `~/PicoForge/secret.env` lets anyone holding it build on this machine. The server
  binds to 127.0.0.1 and rejects foreign browser Origins.
- User parameter edits share the agent build budget (6 builds per minute per project). A fast slider
  scrub is coalesced to at most two builds.
- 8 GB RAM: a parts build exports the union and every part mesh (about 2× meshing time).
