using System.IO;
using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using MarkdownReader.Plugins.Abstractions;

namespace MarkdownReader.Plugins.Epub;

public sealed record EpubResourceResolution(
    int StatusCode,
    string ReasonPhrase,
    string Headers,
    byte[]? Body);

public sealed class EpubDocumentPlugin : IDocumentPlugin, IWebResourcePlugin, IPluginMessageHandler
{
    public const string ResourceOrigin = "https://epub.folio.local/";
    private const string FolioCorsHeaders =
        "Access-Control-Allow-Origin: https://folio.local\r\n" +
        "X-Content-Type-Options: nosniff\r\n" +
        "Cache-Control: private, max-age=3600";

    private static readonly Dictionary<string, (string Mime, bool IsFont)> AllowedExtensions = new(StringComparer.OrdinalIgnoreCase)
    {
        [".jpg"] = ("image/jpeg", false),
        [".jpeg"] = ("image/jpeg", false),
        [".png"] = ("image/png", false),
        [".gif"] = ("image/gif", false),
        [".webp"] = ("image/webp", false),
        [".svg"] = ("image/svg+xml", false),
        [".bmp"] = ("image/bmp", false),
        [".avif"] = ("image/avif", false),
        [".ico"] = ("image/x-icon", false),
        [".ttf"] = ("font/ttf", true),
        [".otf"] = ("font/otf", true),
        [".woff"] = ("font/woff", true),
        [".woff2"] = ("font/woff2", true),
        [".ttc"] = ("font/collection", true)
    };

    public string PluginId => "epub";
    public string DisplayName => "EPUB";
    public IReadOnlyList<string> Extensions { get; } = [".epub"];
    public string FileDialogFilterSegment => "EPUB 电子书 (*.epub)|*.epub";

    public IReadOnlyList<WebResourceRoute> ResourceRoutes { get; } =
    [
        new WebResourceRoute("https://epub.folio.local/*", CoreWebView2WebResourceContext.Image),
        new WebResourceRoute("https://epub.folio.local/*", CoreWebView2WebResourceContext.Font)
    ];

    public bool CanOpen(string path) =>
        Path.GetExtension(path).Equals(".epub", StringComparison.OrdinalIgnoreCase);

    public string GetBadge(string path) => "EPUB";

    public async Task<IDocumentSession> OpenAsync(string path, bool isExample, DocumentHostContext host, CancellationToken ct)
    {
        // Snapshot progress lookup on UI thread before entering Task.Run so PortableState stays single-threaded
        var remember = host.RememberProgress;
        var savedProgressEl = remember ? host.GetPluginProgress(PluginId, path) : null;

        return await Task.Run(() =>
        {
            var package = EpubPackage.Open(path, ct);
            try
            {
                ct.ThrowIfCancellationRequested();
                EpubProgressState? restoredProgress = null;
                var initialIndex = 0;
                if (remember && savedProgressEl is { } el)
                {
                    try
                    {
                        var parsed = el.Deserialize<EpubProgressState>();
                        if (parsed is not null)
                        {
                            var idx = parsed.SpineIndex;
                            if (idx < 0 || idx >= package.Spine.Count)
                            {
                                idx = !string.IsNullOrWhiteSpace(parsed.Href) &&
                                      package.FindSpineIndexByHref(parsed.Href) is { } matched
                                    ? matched
                                    : Math.Clamp(idx, 0, package.Spine.Count - 1);
                            }
                            initialIndex = idx;
                            restoredProgress = parsed with
                            {
                                SpineIndex = idx,
                                Ratio = double.IsFinite(parsed.Ratio) ? Math.Clamp(parsed.Ratio, 0, 1) : 0
                            };
                        }
                    }
                    catch (JsonException)
                    {
                    }
                }

                // Preload initial chapter off the UI thread so BuildInitialPayload never blocks WPF UI or throws post-activate
                var initialChapter = package.LoadChapter(initialIndex, ct);
                ct.ThrowIfCancellationRequested();
                return (IDocumentSession)new EpubDocumentSession(this, path, package, initialChapter, restoredProgress);
            }
            catch
            {
                package.Dispose();
                throw;
            }
        }, ct);
    }

    public Task<bool> TryHandleWebResourceAsync(
        CoreWebView2WebResourceRequestedEventArgs args,
        IDocumentSession? activeSession,
        CoreWebView2 core)
    {
        // Synchronous URI check: immediately return false if not epub.folio.local
        if (!Uri.TryCreate(args.Request.Uri, UriKind.Absolute, out var uri) ||
            !StringComparer.OrdinalIgnoreCase.Equals(uri.Scheme, "https") ||
            !StringComparer.OrdinalIgnoreCase.Equals(uri.Host, "epub.folio.local"))
        {
            return Task.FromResult(false);
        }

        // Synchronous GetDeferral() on UI thread BEFORE any asynchronous work
        var deferral = args.GetDeferral();
        return HandleWebResourceCoreAsync(uri, args, activeSession as EpubDocumentSession, core, deferral);
    }

    private async Task<bool> HandleWebResourceCoreAsync(
        Uri uri,
        CoreWebView2WebResourceRequestedEventArgs args,
        EpubDocumentSession? session,
        CoreWebView2 core,
        CoreWebView2Deferral deferral)
    {
        try
        {
            var resolution = await Task.Run(() => ResolveResourcePayload(uri, session));
            Stream responseStream = resolution.Body is { Length: > 0 } bytes
                ? new MemoryStream(bytes, writable: false)
                : Stream.Null;
            args.Response = core.Environment.CreateWebResourceResponse(
                responseStream,
                resolution.StatusCode,
                resolution.ReasonPhrase,
                resolution.Headers);
            return true;
        }
        catch (Exception ex) when (ex is ObjectDisposedException or InvalidOperationException or COMException)
        {
            return true;
        }
        catch (Exception)
        {
            try
            {
                args.Response = core.Environment.CreateWebResourceResponse(Stream.Null, 500, "Internal Error", FolioCorsHeaders);
            }
            catch (Exception ex) when (ex is ObjectDisposedException or InvalidOperationException or COMException)
            {
            }
            return true;
        }
        finally
        {
            try
            {
                deferral.Complete();
            }
            catch (Exception ex) when (ex is ObjectDisposedException or InvalidOperationException or COMException)
            {
            }
        }
    }

    public static EpubResourceResolution ResolveResourcePayload(Uri uri, EpubDocumentSession? session)
    {
        if (session is null)
            return new EpubResourceResolution(404, "Not Found", FolioCorsHeaders, null);

        var rawPath = uri.AbsolutePath.TrimStart('/');
        var firstSlash = rawPath.IndexOf('/');
        if (firstSlash <= 0 || firstSlash + 1 >= rawPath.Length)
            return new EpubResourceResolution(404, "Not Found", FolioCorsHeaders, null);

        var token = EpubPathUtils.SafeUnescape(rawPath[..firstSlash]);
        if (!string.Equals(token, session.BookToken, StringComparison.Ordinal))
            return new EpubResourceResolution(404, "Not Found", FolioCorsHeaders, null);

        var rawArchivePath = rawPath[(firstSlash + 1)..];
        var unescapedArchivePath = string.Join(
            '/',
            rawArchivePath.Split('/').Select(EpubPathUtils.SafeUnescape));

        if (!EpubPathUtils.TryNormalizeArchivePath(unescapedArchivePath, out var normalizedPath))
            return new EpubResourceResolution(403, "Forbidden", FolioCorsHeaders, null);

        var ext = Path.GetExtension(normalizedPath);
        if (!AllowedExtensions.TryGetValue(ext, out var typeInfo))
            return new EpubResourceResolution(403, "Forbidden", FolioCorsHeaders, null);

        var package = session.Package;
        if (!package.Store.TryResolveEntryKey(normalizedPath, out var resolvedKey))
            return new EpubResourceResolution(404, "Not Found", FolioCorsHeaders, null);

        var maxBytes = typeInfo.IsFont ? EpubPathUtils.MaxSingleFontBytes : EpubPathUtils.MaxImageBytes;
        byte[] bytes;
        try
        {
            bytes = package.Store.ReadEntryBytes(resolvedKey, maxBytes);
        }
        catch (DocumentOpenException ex) when (ex.Kind == DocumentOpenErrorKind.SizeLimitExceeded)
        {
            return new EpubResourceResolution(413, "Payload Too Large", FolioCorsHeaders, null);
        }
        catch (Exception ex) when (ex is DocumentOpenException or ObjectDisposedException or InvalidDataException or IOException or UnauthorizedAccessException)
        {
            return new EpubResourceResolution(404, "Not Found", FolioCorsHeaders, null);
        }

        if (typeInfo.IsFont)
        {
            if (package.ObfuscatedFonts.TryGetValue(resolvedKey, out var algorithm) ||
                package.ObfuscatedFonts.TryGetValue(normalizedPath, out algorithm))
            {
                bytes = EpubFontObfuscation.Deobfuscate(bytes, algorithm, package.Metadata.Identifier);
            }

            if (!EpubFontObfuscation.HasValidFontMagicBytes(bytes))
                return new EpubResourceResolution(415, "Unsupported Media Type", FolioCorsHeaders, null);

            if (!session.TryReserveFontBudget(resolvedKey, bytes.Length))
                return new EpubResourceResolution(413, "Payload Too Large", FolioCorsHeaders, null);
        }

        var headers = $"Content-Type: {typeInfo.Mime}\r\n{FolioCorsHeaders}";
        return new EpubResourceResolution(200, "OK", headers, bytes);
    }

    public async Task<bool> TryHandleMessageAsync(
        string kind,
        JsonElement payload,
        IDocumentSession? activeSession,
        DocumentHostContext host,
        CancellationToken ct)
    {
        if (activeSession is not EpubDocumentSession epubSession)
            return false;

        switch (kind)
        {
            case "loadChapter":
            {
                if (!TryReadBookRequest(payload, epubSession, out var requestId))
                    return true;

                int? spineIndex = payload.TryGetProperty("spineIndex", out var idxEl) && idxEl.ValueKind == JsonValueKind.Number && idxEl.TryGetInt32(out var idxVal)
                    ? idxVal
                    : null;
                var href = payload.TryGetProperty("href", out var hrefEl) && hrefEl.ValueKind == JsonValueKind.String
                    ? hrefEl.GetString()
                    : null;
                var fragment = payload.TryGetProperty("fragment", out var fragEl) && fragEl.ValueKind == JsonValueKind.String
                    ? fragEl.GetString()
                    : null;

                CancellationTokenSource requestCts;
                try
                {
                    requestCts = epubSession.BeginChapterRequest(ct);
                }
                catch (Exception ex) when (ex is OperationCanceledException or ObjectDisposedException)
                {
                    return true;
                }

                try
                {
                    var chapter = await Task.Run(
                        () => epubSession.LoadChapter(spineIndex, href, requestCts.Token),
                        requestCts.Token);
                    if (requestCts.IsCancellationRequested || ct.IsCancellationRequested)
                        return true;

                    host.SendPluginMessage(PluginId, "chapter", new
                    {
                        bookToken = epubSession.BookToken,
                        requestId,
                        chapter,
                        targetFragment = fragment
                    });
                }
                catch (Exception ex) when (ex is OperationCanceledException or ObjectDisposedException)
                {
                    return true;
                }
                finally
                {
                    epubSession.CompleteChapterRequest(requestCts);
                }
                return true;
            }
            case "fetchFragment":
            {
                if (!TryReadBookRequest(payload, epubSession, out var requestId))
                    return true;

                var href = payload.TryGetProperty("href", out var hrefEl) && hrefEl.ValueKind == JsonValueKind.String
                    ? hrefEl.GetString()
                    : null;
                var fragment = payload.TryGetProperty("fragment", out var fragEl) && fragEl.ValueKind == JsonValueKind.String
                    ? fragEl.GetString()
                    : null;

                CancellationTokenSource requestCts;
                try
                {
                    requestCts = epubSession.BeginFragmentRequest(ct);
                }
                catch (Exception ex) when (ex is OperationCanceledException or ObjectDisposedException)
                {
                    return true;
                }

                try
                {
                    var result = await Task.Run(
                        () => epubSession.ExtractFragment(href, fragment, requestCts.Token),
                        requestCts.Token);
                    if (requestCts.IsCancellationRequested || ct.IsCancellationRequested)
                        return true;

                    host.SendPluginMessage(PluginId, "fragment", new
                    {
                        bookToken = epubSession.BookToken,
                        requestId,
                        found = result.Found,
                        href = result.Href,
                        baseDir = result.BaseDir,
                        chapterTitle = result.ChapterTitle,
                        fragment = result.Fragment,
                        html = result.Html
                    });
                }
                catch (Exception ex) when (ex is OperationCanceledException or ObjectDisposedException)
                {
                    return true;
                }
                catch (Exception ex) when (ex is DocumentOpenException or InvalidDataException or IOException or UnauthorizedAccessException)
                {
                    if (!requestCts.IsCancellationRequested && !ct.IsCancellationRequested)
                    {
                        host.SendPluginMessage(PluginId, "fragment", new
                        {
                            bookToken = epubSession.BookToken,
                            requestId,
                            found = false,
                            href,
                            baseDir = (string?)null,
                            chapterTitle = (string?)null,
                            fragment,
                            html = (string?)null
                        });
                    }
                    return true;
                }
                finally
                {
                    epubSession.CompleteFragmentRequest(requestCts);
                }
                return true;
            }
            case "searchBook":
            {
                if (!TryReadBookRequest(payload, epubSession, out var requestId))
                    return true;

                var query = payload.TryGetProperty("query", out var queryEl) && queryEl.ValueKind == JsonValueKind.String
                    ? queryEl.GetString() ?? string.Empty
                    : string.Empty;

                // Explicit empty string is the frontend cancel signal; any non-empty whitespace (e.g. U+0085) MUST reply so loading UI never hangs
                if (query.Length == 0)
                {
                    epubSession.CancelActiveSearch();
                    return true;
                }

                if (string.IsNullOrWhiteSpace(query))
                {
                    epubSession.CancelActiveSearch();
                    host.SendPluginMessage(PluginId, "searchResults", new
                    {
                        bookToken = epubSession.BookToken,
                        requestId,
                        query = string.Empty,
                        totalMatches = 0,
                        returnedMatches = 0,
                        truncated = false,
                        queryTooLong = false,
                        maxQueryLength = EpubBookSearchIndex.MaxQueryLength,
                        groups = Array.Empty<object>()
                    });
                    return true;
                }

                CancellationTokenSource requestCts;
                try
                {
                    requestCts = epubSession.BeginSearchRequest(ct);
                }
                catch (Exception ex) when (ex is OperationCanceledException or ObjectDisposedException)
                {
                    return true;
                }

                try
                {
                    var result = await Task.Run(
                        () => epubSession.SearchBook(query, requestCts.Token),
                        requestCts.Token);
                    if (requestCts.IsCancellationRequested || ct.IsCancellationRequested)
                        return true;

                    host.SendPluginMessage(PluginId, "searchResults", new
                    {
                        bookToken = epubSession.BookToken,
                        requestId,
                        query = result.Query,
                        totalMatches = result.TotalMatches,
                        returnedMatches = result.ReturnedMatches,
                        truncated = result.Truncated,
                        queryTooLong = result.QueryTooLong,
                        maxQueryLength = result.MaxQueryLength,
                        groups = result.Groups.Select(g => new
                        {
                            spineIndex = g.SpineIndex,
                            title = g.Title,
                            totalInChapter = g.TotalInChapter,
                            hits = g.Hits.Select(h => new
                            {
                                matchIndex = h.MatchIndex,
                                before = h.Before,
                                match = h.Match,
                                after = h.After
                            })
                        })
                    });
                }
                catch (Exception ex) when (ex is OperationCanceledException or ObjectDisposedException)
                {
                    return true;
                }
                catch (Exception ex) when (ex is DocumentOpenException or InvalidDataException or IOException or UnauthorizedAccessException or ArgumentException or InvalidOperationException or NotSupportedException)
                {
                    if (!requestCts.IsCancellationRequested && !ct.IsCancellationRequested)
                    {
                        host.SendPluginMessage(PluginId, "searchResults", new
                        {
                            bookToken = epubSession.BookToken,
                            requestId,
                            query = query.Trim(),
                            totalMatches = 0,
                            returnedMatches = 0,
                            truncated = false,
                            queryTooLong = false,
                            maxQueryLength = EpubBookSearchIndex.MaxQueryLength,
                            groups = Array.Empty<object>()
                        });
                    }
                    return true;
                }
                finally
                {
                    epubSession.CompleteSearchRequest(requestCts);
                }
                return true;
            }
            case "saveProgress":
            {
                if (!host.RememberProgress || payload.ValueKind != JsonValueKind.Object || epubSession.Path is not { } sessionPath)
                    return true;

                if (payload.TryGetProperty("path", out var pathEl) && pathEl.ValueKind == JsonValueKind.String &&
                    !StringComparer.OrdinalIgnoreCase.Equals(pathEl.GetString(), sessionPath))
                    return true;

                var spineIndex = payload.TryGetProperty("spineIndex", out var spineEl) && spineEl.ValueKind == JsonValueKind.Number && spineEl.TryGetInt32(out var spVal)
                    ? Math.Clamp(spVal, 0, epubSession.Package.Spine.Count - 1)
                    : epubSession.CurrentSpineIndex;
                var ratio = payload.TryGetProperty("ratio", out var ratioEl) && ratioEl.ValueKind == JsonValueKind.Number && ratioEl.TryGetDouble(out var rVal)
                    ? rVal
                    : 0;
                if (!double.IsFinite(ratio))
                    ratio = 0;
                ratio = Math.Clamp(ratio, 0, 1);

                // Clear progress ONLY at top of chapter 0; top of chapter N (N > 0) MUST be preserved!
                if (spineIndex == 0 && ratio <= 0.005)
                {
                    host.SavePluginProgress(PluginId, sessionPath, null);
                    return true;
                }

                var href = payload.TryGetProperty("href", out var hrefEl) && hrefEl.ValueKind == JsonValueKind.String
                    ? hrefEl.GetString()
                    : epubSession.Package.Spine[spineIndex].Href;
                var fragment = payload.TryGetProperty("fragment", out var fragEl) && fragEl.ValueKind == JsonValueKind.String
                    ? fragEl.GetString()
                    : null;
                var overallRatio = payload.TryGetProperty("overallRatio", out var overallEl) && overallEl.ValueKind == JsonValueKind.Number && overallEl.TryGetDouble(out var ovVal)
                    ? ovVal
                    : 0;
                if (!double.IsFinite(overallRatio))
                    overallRatio = 0;
                overallRatio = Math.Clamp(overallRatio, 0, 1);

                var state = new EpubProgressState(
                    spineIndex,
                    href,
                    Math.Round(ratio, 4),
                    string.IsNullOrWhiteSpace(fragment) ? null : fragment,
                    Math.Round(overallRatio, 4),
                    DateTime.UtcNow);
                var element = JsonSerializer.SerializeToElement(state);
                host.SavePluginProgress(PluginId, sessionPath, element);
                return true;
            }
            default:
                return false;
        }
    }

    private static bool TryReadBookRequest(JsonElement payload, EpubDocumentSession session, out int requestId)
    {
        requestId = 0;
        if (payload.ValueKind != JsonValueKind.Object)
            return false;

        var token = payload.TryGetProperty("bookToken", out var tokenEl) && tokenEl.ValueKind == JsonValueKind.String
            ? tokenEl.GetString()
            : null;
        if (!string.Equals(token, session.BookToken, StringComparison.Ordinal))
            return false;

        if (payload.TryGetProperty("requestId", out var reqEl) &&
            reqEl.ValueKind == JsonValueKind.Number &&
            reqEl.TryGetInt32(out var reqVal))
        {
            requestId = reqVal;
        }
        return true;
    }
}
