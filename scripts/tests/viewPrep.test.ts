// VIEW-PREP-01..03: the app's viewport mesh preparation (app/src/viewport/studio/meshPrep.ts).
import { assert, assertAlmostEquals, assertEquals } from "jsr:@std/assert@^1.0.0";
import { creaseNormals, parsePfm, weldFast } from "../../app/src/viewport/studio/meshPrep.ts";
import { creaseNormals as serverCrease, encodePfm2 } from "../../server/http/viewMesh.ts";

/** Unit cube, 8 shared vertices, 12 triangles, outward winding. */
function cube() {
  // deno-fmt-ignore
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 0, 0, 1, 1, 0, 1, 1, 1, 1, 0, 1, 1]);
  // deno-fmt-ignore
  const indices = new Uint32Array([
    0, 2, 1, 0, 3, 2, // z = 0
    4, 5, 6, 4, 6, 7, // z = 1
    0, 1, 5, 0, 5, 4, // y = 0
    2, 3, 7, 2, 7, 6, // y = 1
    0, 4, 7, 0, 7, 3, // x = 0
    1, 2, 6, 1, 6, 5, // x = 1
  ]);
  return { positions, indices };
}

Deno.test("VIEW-PREP-01 crease normals split a cube's corners: 24 vertices, axis normals", () => {
  const c = creaseNormals(cube());
  assertEquals(c.positions.length / 3, 24, "each corner gets one vertex per face it touches");
  for (let i = 0; i < c.normals.length; i += 3) {
    const n = [c.normals[i], c.normals[i + 1], c.normals[i + 2]].map(Math.abs).sort();
    assertAlmostEquals(n[2], 1, 1e-6); // exactly one axis
  }
  // the server's copy (used once per build) gives the same split
  assertEquals(serverCrease(cube()).positions.length / 3, 24);
});

Deno.test("VIEW-PREP-02 PFM2 round trip: positions and normals turn Z-up → Y-up together", () => {
  const c = serverCrease(cube());
  const m = parsePfm(encodePfm2(c).slice().buffer);
  assert(m.normals);
  assertEquals(m.positions.length, c.positions.length);
  for (let v = 0; v < c.positions.length / 3; v++) {
    // (x, y, z) → (x, z, −y) for positions and normals alike
    assertEquals(m.positions[3 * v + 1], c.positions[3 * v + 2]);
    assertEquals(m.normals[3 * v + 1], c.normals[3 * v + 2]);
    assertEquals(m.normals[3 * v + 2], -c.normals[3 * v + 1]);
  }
  // with normals present the worker computes nothing
  assertEquals(creaseNormals(m).normals, m.normals);
});

Deno.test("VIEW-PREP-03 the integer-hash weld restores shared vertices of a soup", () => {
  const { positions, indices } = cube();
  const soup = new Float32Array(indices.length * 3);
  indices.forEach((v, i) => soup.set(positions.subarray(3 * v, 3 * v + 3), 3 * i));
  const w = weldFast(soup);
  assertEquals(w.positions.length / 3, 8);
  assertEquals(w.indices.length, 36);
});
