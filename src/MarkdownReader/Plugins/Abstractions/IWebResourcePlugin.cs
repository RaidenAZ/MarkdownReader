using Microsoft.Web.WebView2.Core;

namespace MarkdownReader.Plugins.Abstractions;

public sealed record WebResourceRoute(
    string UriPattern,
    CoreWebView2WebResourceContext Context,
    CoreWebView2WebResourceRequestSourceKinds SourceKinds = CoreWebView2WebResourceRequestSourceKinds.Document);

public interface IWebResourcePlugin
{
    IReadOnlyList<WebResourceRoute> ResourceRoutes { get; }

    /// <summary>
    /// Attempts to handle a WebView2 resource request. Implementations MUST inspect the URI
    /// synchronously and return <c>Task.FromResult(false)</c> immediately when unmatched, and MUST
    /// call <c>args.GetDeferral()</c> synchronously before any asynchronous work when matched.
    /// </summary>
    Task<bool> TryHandleWebResourceAsync(
        CoreWebView2WebResourceRequestedEventArgs args,
        IDocumentSession? activeSession,
        CoreWebView2 core);
}
