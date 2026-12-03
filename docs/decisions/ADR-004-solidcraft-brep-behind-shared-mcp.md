# ADR-004 · SolidCraft as the B-rep CAD engine, behind PicoForge's one MCP

- Status: proposed (the human asked for the direction on 2026-12-03; details await accept)
- Date: 2026-12-03
- Deciders: human (owner), Claude (lead agent)
- Spec: docs/16_CAD_ENGINE_AND_SHARED_MCP.md

## Context
PicoGK covers voxel and implicit geometry (lattices, gyroids, organic forms). It is not a
feature-based B-rep modeller: there are no constrained sketches, fillet-by-edge, shells, holes,
threads, sheet metal or STEP. The human asked to build on SolidCraft
(github.com/tangency-labs/solidcraft): an open-source Rust parametric CAD app, MIT OR Apache-2.0
code, with a headless CLI and a built-in MCP server. Every UI action in it is a command (1 028 in
0.54.1, each with a JSON Schema).

Constraints on this machine:
- There is no Rust toolchain.
- 24 GB of disk is free, while building from source needs the 1 GB repository, the toolchain and a
  multi-GB `target/`.
- 8 GB of RAM.

## Options
1. **Fork SolidCraft and add PicoGK into it.**
   - Pros: one app, and its full egui UI from day one.
   - Cons: it cannot be built here. Its UI is not PicoForge's (the human wants the current UI).
     Its brand licence forbids distributing a modified build under its name and icons.
2. **Embed SolidCraft's browser editor (`?embed=editor`) in a PicoForge panel.**
   - Pros: all features at once.
   - Cons: two UI languages side by side, its icon artwork inside our product (brand licence §3a),
     two viewports.
3. **Run the official `solidcraft-cli` headless behind PicoForge.** PicoForge's server starts one
   SolidCraft MCP session per open project and proxies `cad_*` tools through its own `/mcp`. The
   window gets PicoForge-styled CAD panels generated from SolidCraft's command schemas, and one
   shared viewport.

## Decision (proposed)
Option 3.
- It uses the released binary (SHA-256 verified) and no build.
- It keeps one UI and one MCP endpoint.
- It respects the brand licence: our own icons, the name used only to refer to the engine.
- PicoGK stays as it is, and the two meet through linked imports (docs/16 §6).

## Consequences
- PicoForge depends on a third-party binary. It is pinned by version (`vendor/solidcraft/<v>`).
  Upgrades are deliberate: run `CAD-LIVE-01`, then bump.
- SolidCraft's own agent instructions and skills are forwarded to agents through `cad_skill`.
- The schema-driven forms cover every command at once. A visual sketcher (drag-to-constrain) is
  later work; sketches are made by commands and dimensioned with parameters until then.
- Revisit trigger: SolidCraft changes its licence or its MCP contract, or a Rust toolchain becomes
  practical here (then option 1's deeper integration can be weighed again).
