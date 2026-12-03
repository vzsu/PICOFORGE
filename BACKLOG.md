# BACKLOG

Format: `- [ ] P<phase> · <item> · tests: <IDs> · spec: docs/NN §x`. Top unblocked item goes first. Mark `[in progress: <agent> <date>]` before starting.

## P0 · Make it real
- [ ] P0 · [human: rotate key] [secret scan ✓ SEC-SCAN-01] Rotate the API key that `start.bat` wrote into `.env`; remove that line; add a secret-scan check to `deno task check` · spec: docs/04 §8
- [x] P0 · (proposed, awaiting human accept) ADR-001: replace graphify with codegraph; delete `graphify-out/`, `.graphifyignore`, graphify section of AGENTS.md; `codegraph init` · spec: dev/05
- [x] P0 · (proposed, awaiting human accept) ADR-002: Deno server + system browser window, no Electron in v1 · spec: docs/01 §1
- [x] P0 · (proposed, awaiting human accept) ADR-003: new UI direction (iOS × Nothing, charcoal, red accent) supersedes old amber palette · spec: docs/02
- [x] P0 · (✓ 2026-11-25, 0 warn/0 err, 11/11 Kit tests) Install .NET 9 SDK; `dotnet build engine/PicoForge.sln -warnaserror`; fix compile errors · tests: KIT-GOLD-* · spec: docs/01 §4
- [x] P0 · (✓ 2026-11-25, 120 types/1026 members, 19 analyzer cases) Run `tools/DumpApi` → `picogk_api.json`; generate API card; reconcile Kit with real PicoGK signatures · tests: ENG-ANALYZER-*
- [x] P0 · (✓ 2026-11-25, cube 2.8–4.2 s) Engine gate: cube STL in < 6 s; kill -9 sandbox mid-run leaves host alive · tests: ENG-ISO-01
- [x] P0 · (✓ 2026-11-25 + ENG-PARAMS-01/02) Wire brief parameters into `ctx.Params` (`runPicoGK.ts` passes `params: {}` today) · tests: HARNESS-GOLD-params
- [x] P0 · (✓ 2026-11-25, GEOM-L3-01..07) Write `server/harness/validate.ts` (L3 geometry checks) · tests: HARNESS-GOLD-geometry
- [x] P0 · (✓ 2026-11-25, TOOL-SEARCH/INSPECT/EXPORT-*, ENG-INSPECT-01, ENG-CONVERT-01) Replace stubs in `searchDocs.ts`, `inspectGeometry.ts`, `exportArtifact.ts`, engine `Program.cs` inspect · tests: per tool
- [x] P0 · Add deno tasks (DEV-TASKS-01, DEV-LOGS-01 ✓ 2026-11-25): `doctor`, `start`, `check:engine`, `e2e:visual`, `ui:check`, `logs:tail`, `logs:query`, `smoke:live` · spec: dev/CLAUDE.md
- [x] P0 · (✓ 2026-11-25 bench/baselines/engine.json) Measure and record T0 baselines: cube, fan, gyroid block (time, peak memory) · spec: docs/12 §7
- [ ] P0 · [blocked: needs human approval, costs money] Live smoke: fan prompt → watertight STL with a real model, ≤ 1 repair · tests: smoke:live

- [x] P0+ · (✓ 2026-11-25, 3/3 e2e) Mock-up main screen per docs/02 + image prompt 1 (human request) · tests: UI-VIS-mock-main
- [x] P0 · (✓ 2026-11-25, lead) App end to end with mock model + real engine (deno task start → fan prompt → mesh in viewport) · tests: UI-FLOW-fan-mock, CHAT-RUN-01/02, HARNESS-MOCK-01..05, STATIC-ROOT-01, DB-RUNSTATE-01, MIGRATE-0002-01
- [x] P0 · (✓ 2026-11-25) B-002 real app typecheck in `check` (DEV-TASKS-02)
- [x] P0 · (✓ 2026-11-25) min-wall probe by EDT: fan 19.4 → 6.1 s (ENG-MINWALL-01..03, -perf)
- [x] P0 · (✓ ENG-MEM-01, ENG-MEM-02) Windows job-object memory/process limits for the sandbox · spec: docs/04 §8
- [ ] P9 · Linux sandbox limits (cgroups + seccomp) · spec: docs/04 §8
- [ ] P2 · Fan param rebuild 6.1 s vs < 3 s (est.) budget: `Stats.OfMesh` edge dictionary + double `mshAsMesh` now dominate stats (gyroid 7.9 s) · spec: docs/04 §9
- [ ] P3 · First shape preview ≤ 10 s: today mesh visible at 17.9 s (mock, SwiftShader) · tests: PERF-TTFP-02
- [ ] P2 · Smoother thin-blade edges (serrated tips at 0.5 mm voxels) — investigate engine smoothing/voxel size for blades
- [x] P0 · (✓ FAIL-F15-01, FAIL-F16-01) FAIL-F15/F16 drills for new failure rows · spec: docs/04 §7
- [ ] P1 · Repeated F15 (engine protocol errors) escalates to F5 restart · spec: docs/04 §7
- [x] P0 · (✓ server; app still has a few) Remove `as` casts in server code (SETTINGS-PATCH-01, ENG-CLIENT-TIMEOUT-01, B-006..B-009) · spec: CLAUDE.md #2
- [ ] P0 · SPEC-GAP: settle `engine.build` vs `engine.run`; add `engine.convert` to docs/04 §5

- [ ] P4 · Port or delete the pre-P0 amber UI (chat/, panels/, state/chatStore.ts, viewport/ViewportEngine.ts, ViewportPane.tsx, GpuProbe.ts); it still has `as` casts · spec: docs/02, CLAUDE.md #2
- [x] P0 · (✓ BENCH-CMP-01, BENCH-MED-01) Wire `deno task bench` to real benches, median of 3 · spec: docs/11 §6
- [ ] P5 · UI perf benches (PERF-T0-*, PERF-TTFP-*) into `deno task bench` · spec: docs/11 §3

## P1 · Contracts
- [x] P1 · (✓ 2026-12-01) Command and event schemas in `server/domain/commands.ts` + `events.ts` (cmd, undo, redo, cmd.ack, cmd.reject, scene.patch); generated client types; PinTarget/PinRule from the docs/06 column comments; scene.patch ops[] = committed commands (proposal, awaiting accept) · tests: PROTO-CMD-01/02, PROTO-FRAME-01, PROTO-FUZZ-01/02
- [x] P1 · (✓ 2026-11-26) `PTS1` codec (server + client via gen:protocol) · tests: PREVIEW-CODEC-01, -02
- [x] P1 · (✓ 2026-12-01) Command bus with permissions and `STALE_REV`; WS `cmd`/`undo`/`redo`; REST `/api/projects/:id/variants`, `/api/variants/:id/scene` · tests: DATA-REV-01, BUS-PERM-01, BUS-FORK-01

- [x] P0+ · (✓ 2026-11-26) Mock-up viewport looks from reference images: Loading (x-ray + point dust), CFD (colormap + legend) · tests: UI-VIS-mock-points, UI-VIS-mock-cfd

## P2 · Parts and autosave
- [x] P2 · (✓ 2026-12-01, as 0004_parametric.sql: 0002 was taken) Parametric tables · tests: DATA-PLAN-01..04
- [x] P2 · (✓ 2026-12-01, Pratt parser, no eval) Expression engine; param.set re-evaluates dependents · tests: CAD-EXPR-01..10, BUS-PARAM-01
- [x] P2 · (✓ 2026-12-01) Edits log, undo/redo (groups), snapshots every 50 edits, replay · tests: DATA-UNDO-01/02, DATA-SNAP-01, DATA-AUTOSAVE-01, CAD-DANGLING-01
- [ ] P2 · Autosave drills: slider scrub = one edit; kill between ack and next command · tests: DATA-AUTOSAVE-02/03
- [x] P2 · (✓ 2026-12-01) Brief parameters become scene params; builds register parts as scene nodes (system actor, one undo step); param edits rebuild only the parts that read them (coalesced) · tests: SCENE-SYNC-01/02, UI-FLOW-parts
- [x] P2 · (✓ 2026-12-01) Agent tools get_scene / set_param / transform_part / add_op / fork_variant over the bus · tests: GUIDE-02, UI-FLOW-parts
- [x] P2 · (✓ 2026-12-01) Kit `ctx.Part` / `ctx.Op`; one mesh per printable part with material, mass, reads · tests: CAD-PART-01..04, CAD-BOOL-01..03, ENG-PARTS-01
- [ ] P2 · Per-part cache keyed by (codeHash, part, params it read) · tests: DATA-CACHE-*
- [ ] P2 · Emitter + user region + code panel · tests: CAD-EQUIV-01, CAD-REGION-01

## P3 · Progressive preview
- [ ] P3 · Ghost, recipe match, proxy from streaming brief · tests: PERF-TTFP-01, -02
- [ ] P3 · Recipe-first draft and part streaming · tests: PERF-TTFP-03
- [ ] P3 · Reveal transition, no-flash guarantee · tests: PREVIEW-NOFLASH-01

## P6 · MCP (pulled forward on the human's request, 2026-11-26)
- [x] P6 · (✓ 2026-11-26) Streamable HTTP `/mcp`, stateless; tools open_project, post_message, search_docs, submit_design_brief, run_picogk, inspect_geometry, capture_viewport, export_artifact, get_run; limits and typed errors (docs/14 §4, §9) · tests: MCP-01..06, MCP-HTTP-01..03
- [x] P6 · (✓ 2026-11-26) One-file agent guide `PICOFORGE_AGENT_GUIDE.md` as `picoforge://guide` + `forge_engineer`; examples built for real · tests: GUIDE-01/02, `deno task guide:check`
- [x] P6 · (✓ 2026-11-26) Live view: session.focus, origin chips, AGENTS n, chat history on open, capture from the new viewport · tests: UI-FLOW-mcp-live
- [ ] P6 · stdio transport (`picoforged --mcp` attaching to the running app) · spec: docs/14 §2
- [ ] P6 · variantId / get_scene / set_param / fork_variant / define_part / assemble (needs P1 command bus + P2 parts) · spec: docs/14 §3
- [ ] P6 · Agent state survives restarts (brief + counters in DB, per brief) · spec: docs/14 §2
- [ ] P6 · `agent_clients` table, Settings → MCP connections (token reveal/rotate, revoke) · spec: docs/14 §10, docs/02 §6
- [ ] P6 · Message origin stored in the DB (chips survive reload) · spec: docs/14 §10
- [ ] P6 · MCP Apps inline viewport (`ui://picoforge/viewport`) · spec: docs/14 §7
- [ ] P6 · Acceptance with a second client (Codex or Cursor) · spec: docs/14 §12

## Settings UI and studio controls
- [x] P4 · (✓ 2026-11-28) Settings overlay: Models and keys, Appearance (selection colour), MCP connections, About; autosave · tests: SETTINGS-UI-01, UI-FLOW-studio-controls
- [x] P4 · (✓ 2026-11-28) Sidebar Projects / Runs / Agents panels; project switching · tests: UI-FLOW-studio-controls
- [x] P2 · (✓ 2026-11-28) Saved design files per build + restore on open · tests: SAVE-RUN-01, SAVE-OPEN-01
- [x] P4 · (✓ 2026-11-28) Part hover/selection in `--select` colour, explorer ↔ viewport sync · tests: UI-FLOW-studio-controls
- [ ] P4 · Settings sections still missing: General, Hardware, Rendering, Capture, Modes and budgets, Storage, Shortcuts · spec: docs/02 §6
- [ ] P4 · Inspector sheet for the selected part (parameters editable as expressions via WS `cmd param.set`, material, code); brief card should show scene values · spec: docs/02 §1, docs/08 §3
- [x] P2 · (✓ 2026-12-01) Per-part meshes, material looks, hover/select/hide per part, explode slider · tests: UI-FLOW-parts
- [ ] P2 · Viewport applies part trs (part.transform) and the gizmo (docs/08 §4.2) · tests: CAD-XFORM-01
- [ ] P5 · Big meshes: BVH for hover raycast; AO budget/decimation for > 1 M triangles (V8: 24 s bake, AO 18 s) · spec: docs/10
- [ ] P5 · Min-wall probe insensitive on large parts (reported 36 mm on 1–2.6 mm skins) and ~25 % low on thin slabs (1.49 mm on a 2.0 mm CF plate, 2026-12-01) · spec: docs/13 §7
- [ ] P2 · Min-wall check per part against each part's own material (today: the union against the brief material)
- [ ] P6 · Kit 2D/sheet helpers (polygon union, slots, `voxPlate`) and a `plate` brief category (SPEC-GAP) · from Claude Code feedback
- [ ] P6 · Section inspect returns an image; `Kit.voxOrientedBox` · from Claude Code feedback

## Later phases
P4 UI shell · P5 low-end rendering · P7 modes and analysis · P8 capture · P9 packaging — expand when P3 is green.

## NEXT · UI/UX fixes (human 2026-12-01; start only when the human says "go")
Human: "some ui ux are not working like the move icons and snapping feature and the sidebar icons is
just for showcase and the not realtime UI changes when i select the new object or project with the
side bar and in the settings it should provide the actual ip address that it receives in realtime and
then gives a copyblock prompt for the agent how it can access and know how to properly use this"
- [x] UX-1 · (✓ 2026-12-02; gizmo, snapping 1 mm/15°, Shift 0.1 mm/1°, Ctrl free, Q world/local, typed offset, live Δ readout, one part.transform per release, Ctrl+Z/Ctrl+Shift+Z; pivot = part centre, DECISION) Viewport Move / Rotate tools work: gizmo on the selected part (W move, E rotate, R scale), snapping 1 mm / 15° (Shift 0.1 mm / 1°, Ctrl off), numeric entry, live Δx Δy Δz readout, one `part.transform` command on release, undo; the viewport applies each part's trs · spec: docs/08 §4.2 · tests: CAD-XFORM-01
- [x] UX-2 · (✓ 2026-12-02; Designs panel = saved versions, Runs rows open a part, Section plane, Measure two points, Capture PNG; Agents/Settings already real) Every sidebar rail icon does something real (Projects, Designs, Runs, Agents, Settings): no showcase-only buttons; Section / Measure / Capture tools too, or hidden until built · spec: docs/02 §1
- [x] UX-3 · (✓ 2026-12-02; project switch clears at once, agent focus switch too, scene edits from any actor show live via scene.patch, viewing an earlier version with a way back) Realtime UI on selection: picking a project, design, run or part in the sidebar/explorer updates chat, brief, viewport, parts list and files at once, with no reload and no stale state · spec: docs/02 §1, docs/03
- [x] UX-4 · (✓ 2026-12-02; live list refreshed every 5 s, LAN addresses shown as off unless HOST=0.0.0.0, copy command + copy agent prompt, token masked) Settings → MCP connections shows the address(es) the server is actually reachable at, live (refreshes when it changes), plus a copy block: the connect command and a ready-to-paste agent prompt (read picoforge://guide, open_project, post_message, brief → build → inspect → capture, ctx.Part for separate parts, get_scene / set_param), token masked until revealed · spec: docs/14 §10, docs/02 §6
  - SECURITY (decide at "go"): the server binds 127.0.0.1 only. Showing a LAN IP that other machines can use means binding 0.0.0.0, which exposes the token-protected MCP and API to the network. Default: show the loopback URL; LAN access only as an explicit opt-in toggle.

## P10 · Print (human 2026-12-01: "put this in after the base model of this app is ready")
Starts after P9. Proposed spec wording: devlog 2026-12-01, SPEC-GAP-PRINT-01/02.
- [ ] P10 · Print profiles per material and process (FDM, resin, SLS, SLM): layer height, nozzle, temperatures, density, cost/kg · SPEC-GAP-PRINT-02
- [ ] P10 · Printability checks: bed fit, overhang area, smallest feature vs nozzle, support volume, orientation · SPEC-GAP-PRINT-02
- [ ] P10 · Engine slicing (PicoGK PolySliceStack) → perimeters, infill, supports per layer; G-code / CLI export · SPEC-GAP-PRINT-01
- [ ] P10 · Viewport print playback: nozzle traces paths, beads appear layer by layer; scrubber, speed, time/filament/cost · SPEC-GAP-PRINT-01
- [ ] P10 · Rebuild the FPV frame, V8 and car as multi-part, printable assemblies (needs P2 parts; ask before paid runs)

## Performance (human 2026-12-02: "slow and laggy … no more load on the PC")
- [x] PERF · (✓ 2026-12-02) Engine writes indexed PFM meshes; the union is meshed once per build (was twice: stats + STL; inspect too) · tests: ENG-VIEW-01
- [x] PERF · (✓) Server simplifies each build's viewport meshes once to the T0 budget (300 k triangles, meshoptimizer) with crease normals; cached view/<name>.lod.pfm; old STL-only builds converted on first open · tests: VIEW-LOD-01/02, VIEW-PREP-01..03
- [x] PERF · (✓) Browser: no weld, no simplify, AO memoised per occupancy cell + geometric marching, GPU picking (1 px), memoised chat history, autoscroll only on content change
- [ ] PERF · First open of a big pre-PFM build waits on the server once (V8: 11 s); precompute in the background at boot
- [ ] PERF · Async GPU pick readback (WebGL2 fence) to remove the ~3 ms stall per hover pick
- [ ] PERF · Per-part build cache (DATA-CACHE-*) so a param edit re-voxelises only the parts that read it

## P2-CAD · B-rep CAD next to PicoGK behind one MCP (human 2026-12-03; docs/16, ADR-004 proposed)
- [x] P2-CAD · (✓ 2026-12-03) SolidCraft 0.54.1 CLI vendored (SHA256 verified, not committed); headless loopback session per open project · tests: CAD-LIVE-01..03
- [x] P2-CAD · (✓) Gateway: policy, path scope, per-project queue, STALE_REV, 60 edits/min, audit jsonl, save + simplified view meshes (session epoch names), cad.patch · tests: CAD-GW-01..14, SEC-FILES-02
- [x] P2-CAD · (✓) MCP `cad_*` tools + guide §3/§9d; the in-app agent has the same tools · tests: GUIDE-02, HARNESS-CAD-01
- [x] P2-CAD · (✓) CAD tab: command search + schema forms, parameters, timeline (edit/suppress/roll/delete), bodies (hide/show, material); B-rep bodies in viewport + explorer · tests: CAD-FORM-01..03, UI-FLOW-cad
- [ ] P2-CAD · [needs human: accept ADR-004 + SPEC-GAP-CAD-01 wording for CLAUDE.md rule #1] · spec: docs/16
- [ ] P2-CAD · One queue and one Ctrl+Z across both engines (R4/R6); `edit.checkpoint` around an agent turn · spec: docs/16 §3
- [ ] P2-CAD · R8 16 MiB request cap per call; `pending` polling for long commands; limits as NEEDS_DECISION · spec: docs/16 §3
- [ ] P2-CAD · R10 debounced save; a version per agent turn (Designs panel lists `cad/versions`) · spec: docs/16 §3
- [ ] P2-CAD · Gizmo moves B-rep bodies (body move command); pick edges/faces in the viewport into a form field (`body_topology`) · spec: docs/16 §5
- [ ] P2-CAD · Export from the CAD tab: STEP/3MF downloads served from `cad/<id>/exports/` (served list extended) · spec: docs/16 §4
- [ ] P2-CAD · §6 crossing engines: `ctx.Import` (B-rep → PicoGK), linked PicoGK mesh in B-rep · spec: docs/16 §6
