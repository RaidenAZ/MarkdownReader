using System.IO;
using System.Text.Json;
using System.Xml;
using Microsoft.Web.WebView2.Core;

namespace MarkdownReader.Plugins.Abstractions;

public sealed class DocumentSessionController : IDisposable
{
    private readonly DocumentPluginRegistry registry;
    private readonly DocumentHostContext host;
    private IDocumentSession? activeSession;
    private CancellationTokenSource? openCts;
    private CancellationTokenSource? sessionCts;
    private object? pendingStartupError;
    private int requestId;

    public DocumentSessionController(DocumentPluginRegistry registry, DocumentHostContext host)
    {
        this.registry = registry;
        this.host = host;
    }

    public IDocumentSession? ActiveSession => activeSession;
    public string? ActiveNonExamplePath => activeSession is { IsExample: false } ? activeSession.Path : null;

    public static bool IsRecoverableDocumentError(Exception error) =>
        error is IOException or UnauthorizedAccessException or InvalidDataException or XmlException;

    public async Task<IDocumentSession?> OpenAsync(string path, bool isExample)
    {
        pendingStartupError = null;
        var plugin = registry.FindPlugin(path)
            ?? throw new DocumentOpenException(
                DocumentOpenErrorKind.UnsupportedFormat,
                "不支持的文档格式",
                $"不支持的文档格式：{Path.GetFileName(path)}");

        CancelPendingOpen();
        var cts = new CancellationTokenSource();
        openCts = cts;
        var current = ++requestId;

        try
        {
            var session = await plugin.OpenAsync(path, isExample, host, cts.Token);
            if (current != requestId || cts.IsCancellationRequested)
            {
                session.Dispose();
                return null;
            }

            try
            {
                host.SetWatchStatus(false);
                session.Activate(host);
            }
            catch
            {
                session.Dispose();
                throw;
            }

            ReplaceActiveSession(session);
            return session;
        }
        catch (OperationCanceledException)
        {
            return null;
        }
        catch (Exception error) when (current != requestId && (error is DocumentOpenException || IsRecoverableDocumentError(error)))
        {
            return null;
        }
        finally
        {
            if (ReferenceEquals(openCts, cts))
                openCts = null;
            cts.Dispose();
        }
    }

    public void Close()
    {
        pendingStartupError = null;
        CancelPendingOpen();
        requestId++;
        ReplaceActiveSession(null);
        host.SetWatchStatus(false);
    }

    public void OnWorkspaceChanged(string? workspacePath) =>
        activeSession?.OnWorkspaceChanged(workspacePath);

    public static object BuildErrorPayload(string message, DocumentOpenException? detail) => detail is not null
        ? new { type = "error", message, kind = detail.Kind.ToString(), title = detail.UserTitle, bookTitle = detail.BookTitle, bookAuthor = detail.BookAuthor }
        : new { type = "error", message };

    public void SetPendingStartupError(object payload) => pendingStartupError = payload;

    public object? BuildReplayPayload()
    {
        if (activeSession is not null)
        {
            pendingStartupError = null;
            return activeSession.BuildInitialPayload(host);
        }
        var err = pendingStartupError;
        pendingStartupError = null;
        return err;
    }

    public Task<bool> TryDispatchPluginMessageAsync(JsonElement message) =>
        registry.TryDispatchPluginMessageAsync(message, activeSession, host, sessionCts?.Token ?? CancellationToken.None);

    public Task<bool> TryHandleWebResourceAsync(CoreWebView2WebResourceRequestedEventArgs args, CoreWebView2 core) =>
        registry.TryHandleWebResourceAsync(args, activeSession, core);

    private void ReplaceActiveSession(IDocumentSession? next)
    {
        sessionCts?.Cancel();
        sessionCts?.Dispose();
        sessionCts = next is null ? null : new CancellationTokenSource();
        activeSession?.Dispose();
        activeSession = next;
    }

    private void CancelPendingOpen()
    {
        var pending = openCts;
        openCts = null;
        if (pending is null)
            return;
        try
        {
            pending.Cancel();
        }
        catch (ObjectDisposedException)
        {
        }
    }

    public void Dispose() => Close();
}
