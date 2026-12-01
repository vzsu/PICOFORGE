// ForgeSandbox/Kit/Parts.cs — named parts and boolean ops (docs/05 §4, docs/08 §1)
// ctx.Part("name", () => …) registers a part: its voxels, material and the parameters it read.
// ctx.Op("name", BoolOp.X, "a", "b") combines registered parts. Every part no op consumes is a
// separate printable part: the runner exports one mesh per part next to the union.

using System.Text.RegularExpressions;
using PicoGK;

namespace PicoForge.Kit;

public enum BoolOp
{
    Union,
    Subtract,
    Intersect,
}

/// <summary>One registered part or op (scene_nodes row on the server).</summary>
public sealed class PartEntry
{
    public required string Name { get; init; }
    /// <summary>"part" (built by a function) or "op" (combines other parts).</summary>
    public required string Kind { get; init; }
    public required Voxels Vox { get; init; }
    public required Material Material { get; init; }
    /// <summary>Parameters read while building it (drives which parts rebuild on a param edit).</summary>
    public required IReadOnlyList<string> Reads { get; init; }
    public BoolOp? Op { get; init; }
    public IReadOnlyList<string> Inputs { get; init; } = [];
}

public sealed partial class Ctx
{
    /// <summary>More parts than this is a design smell and a memory risk on 8 GB machines.</summary>
    public const int MaxParts = 64;

    private readonly List<PartEntry> _parts = [];
    private readonly List<List<string>> _readStack = [];

    [GeneratedRegex("^[A-Za-z][A-Za-z0-9_]{0,63}$")]
    private static partial Regex PartName();

    public IReadOnlyList<PartEntry> Parts => _parts;

    private void NoteRead(string name)
    {
        foreach (var frame in _readStack)
            if (!frame.Contains(name)) frame.Add(name);
    }

    private void CheckNewName(string name)
    {
        ArgumentNullException.ThrowIfNull(name);
        if (!PartName().IsMatch(name))
            throw new ArgumentException($"Part name '{name}' is invalid: use a letter, then letters, digits or _ (max 64).", nameof(name));
        if (_parts.Any(p => p.Name == name))
            throw new ArgumentException($"A part named '{name}' is already registered; part names must be unique.", nameof(name));
        if (_parts.Count >= MaxParts)
            throw new ArgumentException($"More than {MaxParts} parts; group repeated features with a pattern instead.", nameof(name));
    }

    /// <summary>
    /// Register a named part built by <paramref name="build"/>. <paramref name="material"/> is a
    /// material name (e.g. "CF_3K_PLATE"); null takes the brief material.
    /// </summary>
    public Voxels Part(string name, Func<Voxels> build, string? material = null)
    {
        ArgumentNullException.ThrowIfNull(build);
        CheckNewName(name);
        var mat = material is null ? oMat : Material.FromName(material);
        var reads = new List<string>();
        _readStack.Add(reads);
        Voxels vox;
        try
        {
            vox = build();
        }
        finally
        {
            _readStack.RemoveAt(_readStack.Count - 1);
        }
        return Register(name, vox, mat, reads);
    }

    /// <summary>Register voxels you already built as a named part.</summary>
    public Voxels Part(string name, Voxels vox, string? material = null)
    {
        CheckNewName(name);
        var mat = material is null ? oMat : Material.FromName(material);
        return Register(name, vox, mat, []);
    }

    private Voxels Register(string name, Voxels? vox, Material mat, List<string> reads)
    {
        if (vox is null || vox.bIsEmpty())
            throw new ArgumentException($"Part '{name}' is empty: its build function returned no solid.", nameof(vox));
        _parts.Add(new PartEntry { Name = name, Kind = "part", Vox = vox, Material = mat, Reads = reads });
        return vox;
    }

    /// <summary>
    /// Combine registered parts into a new named part. Subtract removes every later input from the
    /// first; the inputs stay unchanged (and are no longer separate printable parts).
    /// </summary>
    public Voxels Op(string name, BoolOp op, params string[] inputs)
    {
        ArgumentNullException.ThrowIfNull(inputs);
        CheckNewName(name);
        if (inputs.Length < 2) throw new ArgumentException($"Op '{name}' needs at least two inputs.", nameof(inputs));
        var src = inputs.Select(i => _parts.FirstOrDefault(p => p.Name == i)
            ?? throw new ArgumentException($"Op '{name}': no part named '{i}'. Registered: {string.Join(", ", _parts.Select(p => p.Name))}", nameof(inputs))).ToArray();
        var vox = new Voxels(src[0].Vox);
        foreach (var other in src.Skip(1))
        {
            switch (op)
            {
                case BoolOp.Union: vox.BoolAdd(other.Vox); break;
                case BoolOp.Subtract: vox.BoolSubtract(other.Vox); break;
                case BoolOp.Intersect: vox.BoolIntersect(other.Vox); break;
            }
        }
        if (vox.bIsEmpty())
            throw new ArgumentException($"Op '{name}' ({op}) left nothing: check that its inputs overlap as intended.", nameof(inputs));
        var reads = src.SelectMany(s => s.Reads).Distinct(StringComparer.Ordinal).ToList();
        _parts.Add(new PartEntry
        {
            Name = name, Kind = "op", Vox = vox, Material = src[0].Material, Reads = reads, Op = op, Inputs = inputs,
        });
        return vox;
    }

    /// <summary>Parts no op consumes, in registration order: the separate printable parts.</summary>
    public IReadOnlyList<PartEntry> DisplayParts()
    {
        var consumed = new HashSet<string>(_parts.SelectMany(p => p.Inputs), StringComparer.Ordinal);
        return _parts.Where(p => !consumed.Contains(p.Name)).ToArray();
    }

    /// <summary>A new Voxels holding every display part (what an assembly's voxBuild can return).</summary>
    public Voxels UnionOfParts()
    {
        var display = DisplayParts();
        if (display.Count == 0) throw new InvalidOperationException("No parts registered.");
        var all = new Voxels(display[0].Vox);
        foreach (var p in display.Skip(1)) all.BoolAdd(p.Vox);
        return all;
    }
}
