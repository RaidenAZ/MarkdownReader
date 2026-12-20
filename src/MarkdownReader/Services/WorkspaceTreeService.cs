using System.IO;

namespace MarkdownReader.Services;

public sealed record WorkspaceEntry(string Name, string Path, bool IsFile, IReadOnlyList<WorkspaceEntry> Children);

public static class WorkspaceTreeService
{
    private static readonly EnumerationOptions Options = new()
    {
        IgnoreInaccessible = true,
        AttributesToSkip = FileAttributes.ReparsePoint | FileAttributes.Hidden | FileAttributes.System
    };

    public static WorkspaceEntry Scan(string path, Func<string, bool> isSupported) => new(
        Path.GetFileName(Path.TrimEndingDirectorySeparator(path)) is { Length: > 0 } name ? name : path,
        path,
        false,
        Directory.EnumerateDirectories(path, "*", Options)
            .Order(StringComparer.OrdinalIgnoreCase)
            .Select(dir => Scan(dir, isSupported))
            .Where(entry => entry.Children.Count > 0)
            .Concat(Directory.EnumerateFiles(path, "*", Options)
                .Where(isSupported)
                .Order(StringComparer.OrdinalIgnoreCase)
                .Select(file => new WorkspaceEntry(Path.GetFileName(file), file, true, [])))
            .ToArray());
}
