// VIEW-LOD-01/02 (docs/10, docs/12): viewport meshes are simplified once per build to the T0
// budget and cached as view/<name>.lod.pfm; old STL-only builds get the same from their STL.
import { assert, assertEquals } from "jsr:@std/assert@^1.0.0";
import { join } from "jsr:@std/path@^1.0.0";
import { encodePfm, lodPath, prepareViewMeshes, readPfm, readStl } from "../viewMesh.ts";

/** A dense closed box surface: (n×n quads per face) × 6 faces × 2 triangles, shared vertices. */
function denseBox(
  n: number,
  size: number,
  offset = 0,
): { positions: Float32Array; indices: Uint32Array } {
  const pos: number[] = [];
  const idx: number[] = [];
  const key = new Map<string, number>();
  const vert = (x: number, y: number, z: number) => {
    const k = `${x},${y},${z}`;
    let i = key.get(k);
    if (i === undefined) {
      i = pos.length / 3;
      key.set(k, i);
      pos.push(x * size / n + offset, y * size / n, z * size / n);
    }
    return i;
  };
  const face = (f: (u: number, v: number) => [number, number, number], flip: boolean) => {
    for (let u = 0; u < n; u++) {
      for (let v = 0; v < n; v++) {
        const a = vert(...f(u, v)),
          b = vert(...f(u + 1, v)),
          c = vert(...f(u + 1, v + 1)),
          d = vert(...f(u, v + 1));
        if (flip) idx.push(a, c, b, a, d, c);
        else idx.push(a, b, c, a, c, d);
      }
    }
  };
  face((u, v) => [u, v, 0], true);
  face((u, v) => [u, v, n], false);
  face((u, v) => [u, 0, v], false);
  face((u, v) => [u, n, v], true);
  face((u, v) => [0, u, v], true);
  face((u, v) => [n, u, v], false);
  return { positions: new Float32Array(pos), indices: new Uint32Array(idx) };
}

function toStl(m: { positions: Float32Array; indices: Uint32Array }): Uint8Array {
  const nt = m.indices.length / 3;
  const out = new Uint8Array(84 + 50 * nt);
  const dv = new DataView(out.buffer);
  dv.setUint32(80, nt, true);
  for (let t = 0; t < nt; t++) {
    for (let v = 0; v < 3; v++) {
      const p = m.indices[3 * t + v];
      for (let a = 0; a < 3; a++) {
        dv.setFloat32(84 + 50 * t + 12 + 12 * v + 4 * a, m.positions[3 * p + a], true);
      }
    }
  }
  return out;
}

Deno.test("VIEW-LOD-01 parts are simplified together to the budget and cached as valid PFM1", async () => {
  const run = await Deno.makeTempDir({ prefix: "pf_view_" });
  await Deno.mkdir(join(run, "view"));
  const big = denseBox(120, 60); // 172 800 triangles
  const small = denseBox(30, 10, 100); // 10 800 triangles
  await Deno.writeFile(join(run, "view", "plate.pfm"), encodePfm(big));
  await Deno.writeFile(join(run, "view", "bolt.pfm"), encodePfm(small));
  const t0 = performance.now();
  await prepareViewMeshes(run, ["plate", "bolt"], 20_000);
  const ms = performance.now() - t0;
  const plate = readPfm(await Deno.readFile(lodPath(run, "plate")));
  const bolt = readPfm(await Deno.readFile(lodPath(run, "bolt")));
  const total = (plate.indices.length + bolt.indices.length) / 3;
  assert(total <= 20_000 * 1.1, `${total} triangles over budget`);
  assert(plate.indices.length / 3 < 172_800 / 5, "the big part was simplified");
  assert(
    plate.indices.every((i) => i < plate.positions.length / 3),
    "indices in range after compaction",
  );
  // a flat box keeps its extent exactly (meshoptimizer keeps corners)
  const xs = [...plate.positions].filter((_, i) => i % 3 === 0);
  assertEquals([Math.min(...xs), Math.max(...xs)], [0, 60]);
  // second call is a cache hit
  const t1 = performance.now();
  await prepareViewMeshes(run, ["plate", "bolt"], 20_000);
  assert(performance.now() - t1 < ms / 4 + 5, "cached");
});

Deno.test("VIEW-LOD-02 an STL-only (pre-PFM) build gets a cached viewport mesh from its STL", async () => {
  const run = await Deno.makeTempDir({ prefix: "pf_view_" });
  const box = denseBox(60, 40);
  await Deno.writeFile(join(run, "part.stl"), toStl(box));
  const welded = readStl(await Deno.readFile(join(run, "part.stl")));
  assertEquals(
    welded.positions.length,
    box.positions.length,
    "welding restores the shared vertices",
  );
  await prepareViewMeshes(run, ["part"], 5_000);
  const lod = readPfm(await Deno.readFile(lodPath(run, "part")));
  assert(lod.indices.length / 3 <= 5_500 && lod.indices.length > 0);
});
