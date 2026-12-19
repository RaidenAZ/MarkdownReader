using System.IO;
using MarkdownReader.Plugins.Abstractions;
using MarkdownReader.Services;

namespace MarkdownReader.Plugins.Text;

public sealed class TextDocumentSession : IDocumentSession
{
    public sealed record TextDocumentPayload(string? Path, string Name, string Text, DateTime Updated, bool IsExample, string Format);

    private TextDocumentPayload payload;
    private DocumentHostContext? host;
    private LiveFileWatcherService? documentWatcher;
    private LiveFileWatcherService? mediaWatcher;
    private string? workspacePath;
    private readonly CancellationTokenSource reloadCts = new();
    private bool reloading;
    private bool reloadPending;
    private bool disposed;

    public TextDocumentSession(
        TextDocumentPlugin plugin,
        string? path,
        string name,
        string text,
        DateTime updated,
        bool isExample,
        string format,
        string? workspacePath)
    {
        Plugin = plugin;
        payload = new TextDocumentPayload(path, name, text, updated, isExample, format);
        this.workspacePath = workspacePath;
    }

    public IDocumentPlugin Plugin { get; }
    public string? Path => payload.Path;
    public string FormatId => payload.Format;
    public bool IsExample => payload.IsExample;
    public string? WorkspacePath => workspacePath;

    public string DisplayTitle
    {
        get
        {
            if (payload.IsExample || string.IsNullOrEmpty(payload.Path))
                return payload.Name;
            var stem = System.IO.Path.GetFileNameWithoutExtension(payload.Path);
            return string.IsNullOrEmpty(stem) ? payload.Name : stem;
        }
    }

    public string WindowTitle => $"{payload.Name} · Folio";

    public object BuildInitialPayload(DocumentHostContext hostContext) => new
    {
        type = "document",
        document = payload,
        live = false,
        progress = payload.IsExample || payload.Path is null ? null : hostContext.GetLegacyReadingProgress(payload.Path)
    };

    public void Activate(DocumentHostContext hostContext)
    {
        if (disposed)
            return;

        host = hostContext;
        workspacePath = hostContext.WorkspacePath;
        if (payload.IsExample || string.IsNullOrEmpty(payload.Path))
        {
            hostContext.SetWatchStatus(false);
            return;
        }

        var path = payload.Path;
        documentWatcher?.Dispose();
        documentWatcher = new LiveFileWatcherService(
            System.IO.Path.GetDirectoryName(path)!,
            System.IO.Path.GetFileName(path),
            false,
            NotifyFilters.LastWrite | NotifyFilters.FileName | NotifyFilters.Size,
            async () => await ReloadAsync());
        UpdateMediaWatcher();
        hostContext.SetWatchStatus(true);
    }

    public void OnWorkspaceChanged(string? newWorkspacePath)
    {
        workspacePath = newWorkspacePath;
        if (!disposed && !payload.IsExample && host is not null)
            UpdateMediaWatcher();
    }

    private async Task ReloadAsync()
    {
        if (disposed || host is not { } currentHost || payload.Path is not { } path)
            return;
        if (reloading)
        {
            reloadPending = true;
            return;
        }

        reloading = true;
        try
        {
            while (!disposed)
            {
                reloadPending = false;
                try
                {
                    var text = await LiveFileWatcherService.ReadAsync(path, reloadCts.Token);
                    if (disposed)
                        return;

                    currentHost.SetWatchStatus(true);
                    if (payload.Text != text)
                    {
                        payload = payload with { Text = text, Updated = File.GetLastWriteTimeUtc(path) };
                        currentHost.Send(new { type = "document", document = payload, live = true });
                    }
                }
                catch (OperationCanceledException)
                {
                    return;
                }
                catch (Exception error) when (error is IOException or UnauthorizedAccessException)
                {
                    if (disposed)
                        return;
                    currentHost.SetWatchStatus(false, "等待文件恢复");
                }

                if (!reloadPending)
                    return;
            }
        }
        finally
        {
            reloading = false;
        }
    }

    private void UpdateMediaWatcher()
    {
        mediaWatcher?.Dispose();
        mediaWatcher = null;
        if (disposed || host is not { } currentHost || payload.IsExample || string.IsNullOrEmpty(payload.Path))
            return;

        var documentPath = payload.Path;
        var watchRoot = TextDocumentPlugin.GetMediaRoot(documentPath, workspacePath);
        if (!Directory.Exists(watchRoot))
            return;

        var docDir = System.IO.Path.GetDirectoryName(documentPath)!;
        mediaWatcher = new LiveFileWatcherService(
            watchRoot,
            "*.*",
            true,
            NotifyFilters.LastWrite | NotifyFilters.FileName | NotifyFilters.Size,
            paths =>
            {
                if (disposed)
                    return;
                if (paths is null)
                {
                    currentHost.Send(new { type = "refreshMedia", tick = DateTime.UtcNow.Ticks, paths = (string[]?)null });
                    return;
                }
                var changedImages = paths
                    .Where(p => TextDocumentPlugin.ImageTypes.Contains(System.IO.Path.GetExtension(p)))
                    .Select(p => System.IO.Path.GetRelativePath(docDir, p).Replace('\\', '/'))
                    .Distinct(StringComparer.OrdinalIgnoreCase)
                    .ToArray();
                if (changedImages.Length > 0)
                    currentHost.Send(new { type = "refreshMedia", tick = DateTime.UtcNow.Ticks, paths = changedImages });
            });
    }

    public void Dispose()
    {
        if (disposed)
            return;
        disposed = true;
        reloadCts.Cancel();
        reloadCts.Dispose();
        documentWatcher?.Dispose();
        documentWatcher = null;
        mediaWatcher?.Dispose();
        mediaWatcher = null;
        host = null;
    }
}
