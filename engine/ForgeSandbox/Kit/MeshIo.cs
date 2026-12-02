// ForgeSandbox/Kit/MeshIo.cs — compact indexed mesh for the viewport (PFM1)
// A binary STL repeats every vertex per triangle (50 bytes/triangle) and the browser must weld it
// back together. PFM1 is the mesh as PicoGK holds it: shared vertices and an index list.
//
// Layout (little-endian):
//   0  "PFM1"                 4 bytes
//   4  u32 vertexCount
//   8  u32 triangleCount
//  12  f32 bboxMin[3], f32 bboxMax[3]   (mm, engine frame, Z up)
//  36  f32 positions[vertexCount * 3]
//   …  u32 indices[triangleCount * 3]

using System.Runtime.InteropServices;
using PicoGK;

namespace PicoForge.Kit;

public static class MeshIo
{
    public const int HeaderBytes = 36;

    public static void WritePfm(Mesh mesh, string path)
    {
        ArgumentNullException.ThrowIfNull(mesh);
        int nv = mesh.nVertexCount(), nt = mesh.nTriangleCount();
        var pos = new float[(long)nv * 3];
        for (int i = 0; i < nv; i++)
        {
            var v = mesh.vecVertexAt(i);
            pos[3 * i] = v.X;
            pos[3 * i + 1] = v.Y;
            pos[3 * i + 2] = v.Z;
        }
        var idx = new int[(long)nt * 3];
        for (int i = 0; i < nt; i++)
        {
            var t = mesh.oTriangleAt(i);
            idx[3 * i] = t.A;
            idx[3 * i + 1] = t.B;
            idx[3 * i + 2] = t.C;
        }
        var bb = mesh.oBoundingBox();
        var dir = Path.GetDirectoryName(path);
        if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
        using var fs = new FileStream(path, FileMode.Create, FileAccess.Write, FileShare.None, 1 << 20);
        using var bw = new BinaryWriter(fs);
        bw.Write("PFM1"u8);
        bw.Write((uint)nv);
        bw.Write((uint)nt);
        foreach (var f in new[] { bb.vecMin.X, bb.vecMin.Y, bb.vecMin.Z, bb.vecMax.X, bb.vecMax.Y, bb.vecMax.Z }) bw.Write(f);
        bw.Write(MemoryMarshal.AsBytes(pos.AsSpan()));
        bw.Write(MemoryMarshal.AsBytes(idx.AsSpan()));
    }
}
