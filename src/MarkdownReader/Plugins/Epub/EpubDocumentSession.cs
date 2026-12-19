using System.Security.Cryptography;
using System.Text.Json;
using MarkdownReader.Plugins.Abstractions;

namespace MarkdownReader.Plugins.Epub;

public sealed class EpubDocumentSession : IDocumentSession
{
    private readonly EpubPackage package;
    private readonly string path;
    private readonly string bookToken;
    private readonly object sync = new();
    private readonly Dictionary<string, int> servedFontSizes = new(StringComparer.OrdinalIgnoreCase);
    private long servedFontTotalBytes;
    private volatile int currentSpineIndex;
    private EpubChapterPayload? preloadedChapter;
    private EpubProgressState? preloadedProgress;
    private CancellationTokenSource? chapterCts;
    private CancellationTokenSource? fragmentCts;
    private CancellationTokenSource? searchCts;
    private EpubBookSearchIndex? searchIndex;
    private bool disposed;

    public EpubDocumentSession(
        EpubDocumentPlugin plugin,
        string path,
        EpubPackage package,
        EpubChapterPayload? preloadedChapter = null,
        EpubProgressState? preloadedProgress = null)
    {
        Plugin = plugin;
        this.path = path;
        this.package = package;
        this.preloadedChapter = preloadedChapter;
        this.preloadedProgress = preloadedProgress;
        currentSpineIndex = preloadedChapter?.SpineIndex ?? 0;
        bookToken = Convert.ToHexString(RandomNumberGenerator.GetBytes(8)).ToLowerInvariant();
    }

    public IDocumentPlugin Plugin { get; }
    public string? Path => path;
    public string DisplayTitle => package.Metadata.Title;
    public string WindowTitle => $"{package.Metadata.Title} · Folio";
    public string FormatId => "epub";
    public bool IsExample => false;
    public string BookToken => bookToken;
    public EpubPackage Package => package;
    public int CurrentSpineIndex => currentSpineIndex;

    public void Activate(DocumentHostContext host)
    {
        // EPUB books are static finished archives: zero FileSystemWatcher, hide live-sync indicator.
        host.SetWatchStatus(false);
    }

    public static (int SpineIndex, EpubProgressState? Progress) ResolveInitialPosition(
        EpubPackage package,
        string pluginId,
        string path,
        DocumentHostContext host)
    {
        if (!host.RememberProgress || host.GetPluginProgress(pluginId, path) is not { } savedEl)
            return (0, null);

        try
        {
            var parsed = savedEl.Deserialize<EpubProgressState>();
            if (parsed is null)
                return (0, null);

            var targetIdx = parsed.SpineIndex;
            if (targetIdx < 0 || targetIdx >= package.Spine.Count)
            {
                targetIdx = !string.IsNullOrWhiteSpace(parsed.Href) &&
                            package.FindSpineIndexByHref(parsed.Href) is { } matched
                    ? matched
                    : Math.Clamp(targetIdx, 0, package.Spine.Count - 1);
            }

            var cleanProgress = parsed with
            {
                SpineIndex = targetIdx,
                Ratio = double.IsFinite(parsed.Ratio) ? Math.Clamp(parsed.Ratio, 0, 1) : 0
            };
            return (targetIdx, cleanProgress);
        }
        catch (JsonException)
        {
            return (0, null);
        }
    }

    public object BuildInitialPayload(DocumentHostContext host)
    {
        EpubChapterPayload chapter;
        EpubProgressState? restoredProgress;

        var (desiredIndex, desiredProgress) = ResolveInitialPosition(package, Plugin.PluginId, path, host);
        lock (sync)
        {
            if (preloadedChapter is not null && preloadedChapter.SpineIndex == desiredIndex)
            {
                chapter = preloadedChapter;
                restoredProgress = host.RememberProgress ? (desiredProgress ?? preloadedProgress) : null;
                preloadedChapter = null;
                preloadedProgress = null;
            }
            else
            {
                preloadedChapter = null;
                preloadedProgress = null;
                chapter = package.LoadChapter(desiredIndex);
                restoredProgress = desiredProgress;
            }
            currentSpineIndex = chapter.SpineIndex;
        }

        return new
        {
            type = "document",
            format = "epub",
            pluginId = Plugin.PluginId,
            bookToken,
            path,
            metadata = package.Metadata,
            spine = package.BuildSpineSummaries(),
            toc = package.Toc,
            chapter,
            progress = restoredProgress
        };
    }

    public EpubChapterPayload LoadChapter(int? spineIndex, string? href, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (sync)
        {
            ct.ThrowIfCancellationRequested();
            ObjectDisposedException.ThrowIf(disposed, this);
        }

        var targetIndex = spineIndex;
        if (targetIndex is null && !string.IsNullOrWhiteSpace(href))
            targetIndex = package.FindSpineIndexByHref(href);

        var resolvedIndex = Math.Clamp(targetIndex ?? 0, 0, package.Spine.Count - 1);
        // Run ZIP/HTML I/O outside session sync lock (EpubArchiveStore handles its own fine-grained synchronization)
        var chapter = package.LoadChapter(resolvedIndex, ct);
        ct.ThrowIfCancellationRequested();

        lock (sync)
        {
            ct.ThrowIfCancellationRequested();
            ObjectDisposedException.ThrowIf(disposed, this);
            currentSpineIndex = chapter.SpineIndex;
        }
        return chapter;
    }

    public CancellationTokenSource BeginChapterRequest(CancellationToken sessionCt) =>
        ReplaceRequestCts(ref chapterCts, sessionCt);

    public void CompleteChapterRequest(CancellationTokenSource requestCts) =>
        ClearRequestCts(ref chapterCts, requestCts);

    public CancellationTokenSource BeginFragmentRequest(CancellationToken sessionCt) =>
        ReplaceRequestCts(ref fragmentCts, sessionCt);

    public void CompleteFragmentRequest(CancellationTokenSource requestCts) =>
        ClearRequestCts(ref fragmentCts, requestCts);

    public EpubFragmentResult ExtractFragment(string? href, string? fragment, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (sync)
        {
            ct.ThrowIfCancellationRequested();
            ObjectDisposedException.ThrowIf(disposed, this);
        }

        var result = EpubFragmentExtractor.Extract(package, href, fragment, ct);
        ct.ThrowIfCancellationRequested();

        lock (sync)
        {
            ct.ThrowIfCancellationRequested();
            ObjectDisposedException.ThrowIf(disposed, this);
        }
        return result;
    }

    public CancellationTokenSource BeginSearchRequest(CancellationToken sessionCt) =>
        ReplaceRequestCts(ref searchCts, sessionCt);

    public void CompleteSearchRequest(CancellationTokenSource requestCts) =>
        ClearRequestCts(ref searchCts, requestCts);

    public void CancelActiveSearch()
    {
        CancellationTokenSource? current;
        lock (sync)
        {
            current = searchCts;
            searchCts = null;
        }
        if (current is not null)
        {
            try { current.Cancel(); } catch (ObjectDisposedException) { }
        }
    }

    private CancellationTokenSource ReplaceRequestCts(ref CancellationTokenSource? slot, CancellationToken sessionCt)
    {
        sessionCt.ThrowIfCancellationRequested();
        CancellationTokenSource? previous;
        CancellationTokenSource next;
        lock (sync)
        {
            sessionCt.ThrowIfCancellationRequested();
            ObjectDisposedException.ThrowIf(disposed, this);
            previous = slot;
            next = CancellationTokenSource.CreateLinkedTokenSource(sessionCt);
            slot = next;
        }

        if (previous is not null)
        {
            try { previous.Cancel(); } catch (ObjectDisposedException) { }
        }
        return next;
    }

    private void ClearRequestCts(ref CancellationTokenSource? slot, CancellationTokenSource requestCts)
    {
        lock (sync)
        {
            if (ReferenceEquals(slot, requestCts))
                slot = null;
        }
        requestCts.Dispose();
    }

    public EpubBookSearchResult SearchBook(string? query, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        EpubBookSearchIndex index;
        lock (sync)
        {
            ct.ThrowIfCancellationRequested();
            ObjectDisposedException.ThrowIf(disposed, this);
            searchIndex ??= new EpubBookSearchIndex(package);
            index = searchIndex;
        }

        var result = index.Search(query, ct);
        ct.ThrowIfCancellationRequested();

        lock (sync)
        {
            ct.ThrowIfCancellationRequested();
            ObjectDisposedException.ThrowIf(disposed, this);
        }
        return result;
    }

    public bool TryReserveFontBudget(string normalizedFontPath, int byteLength)
    {
        if (byteLength <= 0 || byteLength > EpubPathUtils.MaxSingleFontBytes)
            return false;

        lock (sync)
        {
            if (disposed)
                return false;
            if (servedFontSizes.ContainsKey(normalizedFontPath))
                return true;
            if (servedFontSizes.Count >= EpubPathUtils.MaxFontCount)
                return false;
            if (servedFontTotalBytes + byteLength > EpubPathUtils.MaxTotalFontBytes)
                return false;

            servedFontSizes[normalizedFontPath] = byteLength;
            servedFontTotalBytes += byteLength;
            return true;
        }
    }

    public void Dispose()
    {
        CancellationTokenSource? activeChapterCts;
        CancellationTokenSource? activeFragCts;
        CancellationTokenSource? activeSearchCts;
        EpubBookSearchIndex? activeSearchIndex;
        lock (sync)
        {
            if (disposed)
                return;
            disposed = true;
            preloadedChapter = null;
            preloadedProgress = null;
            activeChapterCts = chapterCts;
            chapterCts = null;
            activeFragCts = fragmentCts;
            fragmentCts = null;
            activeSearchCts = searchCts;
            searchCts = null;
            activeSearchIndex = searchIndex;
            searchIndex = null;
            servedFontSizes.Clear();
            servedFontTotalBytes = 0;
        }
        if (activeChapterCts is not null)
        {
            try { activeChapterCts.Cancel(); } catch (ObjectDisposedException) { }
        }
        if (activeFragCts is not null)
        {
            try { activeFragCts.Cancel(); } catch (ObjectDisposedException) { }
        }
        if (activeSearchCts is not null)
        {
            try { activeSearchCts.Cancel(); } catch (ObjectDisposedException) { }
        }
        activeSearchIndex?.Clear();
        package.Dispose();
    }
}
