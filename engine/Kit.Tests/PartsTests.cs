// Kit.Tests/PartsTests.cs — named parts and boolean ops (docs/05 §4 Ctx.Part / Ctx.Op, docs/08 §1)
// CAD-PART-01..04 and CAD-BOOL-01..03 (docs/11 §2: union, subtract, intersect within 2 % of analytic).

using System.Numerics;
using PicoForge.Kit;
using PicoGK;
using Xunit;
using KitApi = PicoForge.Kit.Kit;

namespace Kit.Tests;

public class PartsTests
{
    private const double Tolerance = 0.02;

    private static T WithCtx<T>(float voxelMm, Dictionary<string, double> p, Func<Ctx, T> fn)
    {
        using var lib = new Library(voxelMm);
        Library.RegisterGlobalLibrary(lib);
        try
        {
            return fn(new Ctx(voxelMm, p, _ => { }, _ => { }));
        }
        finally
        {
            Library.UnregisterGlobalLibrary();
        }
    }

    private static void Near(double actual, double expected, string label)
    {
        double err = Math.Abs(actual - expected) / expected;
        Assert.True(err <= Tolerance, $"{label}: {actual:F1} vs {expected:F1} mm³ ({err:P2})");
    }

    [Fact(DisplayName = "CAD-PART-01 ctx.Part registers a named part with its material and the parameters it read")]
    public void CAD_PART_01()
    {
        WithCtx(0.5f, new() { ["plate_t"] = 3, ["arm_w"] = 8, ["unused"] = 1 }, ctx =>
        {
            var plate = ctx.Part("plate", () => KitApi.voxBox(ctx, Vector3.Zero, new Vector3(40, 40, ctx.P("plate_t"))));
            var arm = ctx.Part("arm_1", () => KitApi.voxBox(ctx, new Vector3(40, 0, 0), new Vector3(80, ctx.P("arm_w"), 3)), "CF_3K_PLATE");
            Assert.False(plate.bIsEmpty());
            Assert.Equal(2, ctx.Parts.Count);
            var p0 = ctx.Parts[0];
            Assert.Equal("plate", p0.Name);
            Assert.Equal("part", p0.Kind);
            Assert.Equal("PETG", p0.Material.Name); // the brief material by default
            Assert.Equal(["plate_t"], p0.Reads);
            Assert.Equal("CF_3K_PLATE", ctx.Parts[1].Material.Name);
            Assert.Equal(["arm_w"], ctx.Parts[1].Reads);
            Assert.Same(arm, ctx.Parts[1].Vox);
            return 0;
        });
    }

    [Fact(DisplayName = "CAD-PART-02 bad names, duplicates, unknown op inputs and materials are clear errors")]
    public void CAD_PART_02()
    {
        WithCtx(0.5f, [], ctx =>
        {
            ctx.Part("a", () => KitApi.voxSphere(ctx, Vector3.Zero, 4));
            Assert.Contains("already", Assert.Throws<ArgumentException>(() => ctx.Part("a", () => KitApi.voxSphere(ctx, Vector3.Zero, 2))).Message, StringComparison.Ordinal);
            Assert.Contains("name", Assert.Throws<ArgumentException>(() => ctx.Part("1bad", () => KitApi.voxSphere(ctx, Vector3.Zero, 2))).Message, StringComparison.Ordinal);
            Assert.Contains("nope", Assert.Throws<ArgumentException>(() => ctx.Op("u", BoolOp.Union, "a", "nope")).Message, StringComparison.Ordinal);
            Assert.Contains("Unknown material", Assert.Throws<ArgumentException>(() => ctx.Part("b", () => KitApi.voxSphere(ctx, Vector3.Zero, 2), "Unobtainium")).Message, StringComparison.Ordinal);
            Assert.Contains("empty", Assert.Throws<ArgumentException>(() => ctx.Part("c", () => new Voxels())).Message, StringComparison.Ordinal);
            return 0;
        });
    }

    [Fact(DisplayName = "CAD-BOOL-01..03 union, subtract, intersect of two boxes match analytic volumes; inputs are consumed")]
    public void CAD_BOOL_01_03()
    {
        WithCtx(0.25f, [], ctx =>
        {
            // A = [0,20]³, B = [10,30]×[0,20]×[0,20]: overlap 10×20×20
            ctx.Part("A", () => KitApi.voxBox(ctx, Vector3.Zero, new Vector3(20, 20, 20)));
            ctx.Part("B", () => KitApi.voxBox(ctx, new Vector3(10, 0, 0), new Vector3(30, 20, 20)));
            var u = ctx.Op("u", BoolOp.Union, "A", "B");
            var s = ctx.Op("s", BoolOp.Subtract, "A", "B");
            var i = ctx.Op("i", BoolOp.Intersect, "A", "B");
            Near(Stats.VolumeMm3(u), 30.0 * 20 * 20, "union");
            Near(Stats.VolumeMm3(s), 10.0 * 20 * 20, "subtract");
            Near(Stats.VolumeMm3(i), 10.0 * 20 * 20, "intersect");
            // the inputs themselves are untouched by the ops
            Near(Stats.VolumeMm3(ctx.Parts[0].Vox), 20.0 * 20 * 20, "A after ops");
            var display = ctx.DisplayParts().Select(p => p.Name).ToArray();
            Assert.Equal(["u", "s", "i"], display);
            Assert.Equal(["A", "B"], ctx.Parts.Single(p => p.Name == "s").Inputs);
            Assert.Equal(BoolOp.Subtract, ctx.Parts.Single(p => p.Name == "s").Op);
            return 0;
        });
    }

    [Fact(DisplayName = "CAD-PART-03 parts not combined by any op are the separate printable parts")]
    public void CAD_PART_03()
    {
        WithCtx(0.5f, [], ctx =>
        {
            ctx.Part("bottom", () => KitApi.voxBox(ctx, Vector3.Zero, new Vector3(30, 30, 2)));
            ctx.Part("top", () => KitApi.voxBox(ctx, new Vector3(0, 0, 20), new Vector3(30, 30, 22)));
            ctx.Part("standoffs", () => KitApi.voxCylinder(ctx, new Vector3(5, 5, 2), new Vector3(5, 5, 20), 2.5f), "Al6061-T6");
            ctx.Part("cutter", () => KitApi.voxCylinder(ctx, new Vector3(15, 15, -1), new Vector3(15, 15, 3), 4f));
            ctx.Op("bottom_vented", BoolOp.Subtract, "bottom", "cutter");
            Assert.Equal(["top", "standoffs", "bottom_vented"], ctx.DisplayParts().Select(p => p.Name).ToArray());
            // an op takes its first input's material
            Assert.Equal("PETG", ctx.Parts.Single(p => p.Name == "bottom_vented").Material.Name);
            Assert.Equal("Al6061-T6", ctx.Parts.Single(p => p.Name == "standoffs").Material.Name);
            return 0;
        });
    }

    [Fact(DisplayName = "CAD-PART-04 BoolAddAll of the display parts equals the union the design returns")]
    public void CAD_PART_04()
    {
        WithCtx(0.5f, [], ctx =>
        {
            ctx.Part("a", () => KitApi.voxSphere(ctx, Vector3.Zero, 8));
            ctx.Part("b", () => KitApi.voxSphere(ctx, new Vector3(30, 0, 0), 8));
            using var all = ctx.UnionOfParts();
            double sphere = 4.0 / 3.0 * Math.PI * 512;
            Near(Stats.VolumeMm3(all), 2 * sphere, "two separate spheres");
            return 0;
        });
    }
}
