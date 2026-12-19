using System.IO;
using Microsoft.Web.WebView2.Core;
using MarkdownReader.Plugins.Abstractions;
using MarkdownReader.Services;

namespace MarkdownReader.Plugins.Text;

public sealed class TextDocumentPlugin : IDocumentPlugin, IWebResourcePlugin
{
    public const string MediaUrl = "https://media.folio.local/image";

    internal static readonly HashSet<string> ImageTypes = new(StringComparer.OrdinalIgnoreCase)
        { ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico", ".avif" };

    public string PluginId => "text";
    public string DisplayName => "Markdown / LaTeX";
    public IReadOnlyList<string> Extensions { get; } = [".md", ".markdown", ".tex"];
    public string FileDialogFilterSegment => "Markdown (*.md;*.markdown)|*.md;*.markdown|LaTeX (*.tex)|*.tex";

    public IReadOnlyList<WebResourceRoute> ResourceRoutes { get; } =
    [
        new WebResourceRoute("https://media.folio.local/*", CoreWebView2WebResourceContext.Image)
    ];

    public static bool IsLatex(string path) =>
        Path.GetExtension(path).Equals(".tex", StringComparison.OrdinalIgnoreCase);

    public bool CanOpen(string path)
    {
        var ext = Path.GetExtension(path);
        return ext.Equals(".md", StringComparison.OrdinalIgnoreCase) ||
            ext.Equals(".markdown", StringComparison.OrdinalIgnoreCase) ||
            ext.Equals(".tex", StringComparison.OrdinalIgnoreCase);
    }

    public string GetBadge(string path) => IsLatex(path) ? "TeX" : "MD";

    public async Task<IDocumentSession> OpenAsync(string path, bool isExample, DocumentHostContext host, CancellationToken ct)
    {
        var text = await LiveFileWatcherService.ReadAsync(path, ct);
        ct.ThrowIfCancellationRequested();
        var name = isExample ? "Folio 排版样张" : Path.GetFileName(path);
        var format = !isExample && IsLatex(path) ? "latex" : "markdown";
        var updated = File.GetLastWriteTimeUtc(path);
        return new TextDocumentSession(this, path, name, text, updated, isExample, format, host.WorkspacePath);
    }

    public Task<bool> TryHandleWebResourceAsync(
        CoreWebView2WebResourceRequestedEventArgs args,
        IDocumentSession? activeSession,
        CoreWebView2 core)
    {
        if (!Uri.TryCreate(args.Request.Uri, UriKind.Absolute, out var uri) ||
            !StringComparer.OrdinalIgnoreCase.Equals(uri.GetLeftPart(UriPartial.Path), MediaUrl))
        {
            return Task.FromResult(false);
        }

        var rawQuery = uri.Query.TrimStart('?');
        var refreshSplit = rawQuery.IndexOf("&t=", StringComparison.OrdinalIgnoreCase);
        if (refreshSplit >= 0)
            rawQuery = rawQuery[..refreshSplit];
        var relative = Uri.UnescapeDataString(rawQuery).Replace('/', '\\');

        if (activeSession is TextDocumentSession { Path: { } path } session &&
            !Path.IsPathRooted(relative) && relative.IndexOfAny([':', '\0']) < 0 &&
            ImageTypes.Contains(Path.GetExtension(relative)))
        {
            try
            {
                var docDir = Path.GetFullPath(Path.GetDirectoryName(path)!);
                var root = GetMediaRoot(path, session.WorkspacePath);
                var source = Path.GetFullPath(relative, docDir);
                if (!IsWithinRoot(source, root))
                {
                    args.Response = core.Environment.CreateWebResourceResponse(Stream.Null, 403, "Forbidden", "");
                    return Task.FromResult(true);
                }

                var contentType = Path.GetExtension(source).ToLowerInvariant() switch
                {
                    ".svg" => "image/svg+xml",
                    ".jpg" or ".jpeg" => "image/jpeg",
                    ".ico" => "image/x-icon",
                    var extension => $"image/{extension[1..]}"
                };
                args.Response = core.Environment.CreateWebResourceResponse(
                    File.Open(source, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete),
                    200, "OK", $"Content-Type: {contentType}\r\nCache-Control: no-store");
                return Task.FromResult(true);
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException or ArgumentException)
            {
            }
        }

        args.Response = core.Environment.CreateWebResourceResponse(Stream.Null, 404, "Not Found", "");
        return Task.FromResult(true);
    }

    internal static string GetMediaRoot(string documentPath, string? workspacePath)
    {
        var docDir = Path.GetFullPath(Path.GetDirectoryName(documentPath)!);
        return workspacePath is not null && IsWithinRoot(documentPath, workspacePath)
            ? Path.GetFullPath(workspacePath)
            : docDir;
    }

    internal static bool IsWithinRoot(string targetPath, string rootPath)
    {
        var normalizedTarget = ResolveRealPath(targetPath)
            .TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        var normalizedRoot = ResolveRealPath(rootPath)
            .TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        return StringComparer.OrdinalIgnoreCase.Equals(normalizedTarget, normalizedRoot) ||
            normalizedTarget.StartsWith(normalizedRoot + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
    }

    private static string ResolveRealPath(string path)
    {
        var full = Path.GetFullPath(path);
        var root = Path.GetPathRoot(full);
        if (string.IsNullOrEmpty(root))
            return full;

        var current = root;
        var segments = full[root.Length..].Split(
            [Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar],
            StringSplitOptions.RemoveEmptyEntries);
        foreach (var segment in segments)
        {
            current = Path.Combine(current, segment);
            if (Directory.Exists(current))
            {
                if (new DirectoryInfo(current).ResolveLinkTarget(true) is { } target)
                    current = target.FullName;
            }
            else if (File.Exists(current))
            {
                if (new FileInfo(current).ResolveLinkTarget(true) is { } target)
                    current = target.FullName;
            }
        }
        return Path.GetFullPath(current);
    }
}
