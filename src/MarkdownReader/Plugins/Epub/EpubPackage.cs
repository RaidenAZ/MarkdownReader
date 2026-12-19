using System.IO;
using System.Text.RegularExpressions;
using System.Xml.Linq;
using MarkdownReader.Plugins.Abstractions;

namespace MarkdownReader.Plugins.Epub;

public sealed partial class EpubPackage : IDisposable
{
    private static readonly char[] WhitespaceSplit = [' ', '\t', '\r', '\n'];

    public EpubArchiveStore Store { get; }
    public string OpfPath { get; }
    public string OpfDir { get; }
    public EpubMetadata Metadata { get; }
    public IReadOnlyDictionary<string, EpubManifestItem> ManifestById { get; }
    public IReadOnlyDictionary<string, EpubManifestItem> ManifestByHref { get; }
    public IReadOnlyList<EpubSpineItem> Spine { get; }
    public IReadOnlyList<EpubTocItem> Toc { get; }
    public IReadOnlyDictionary<string, EpubFontEntry> FontsByPath { get; }
    public IReadOnlyDictionary<string, EpubFontObfuscationAlgorithm> ObfuscatedFonts { get; }

    private readonly Dictionary<string, int> spineIndexByHref;
    private readonly double[] progressStarts;
    private readonly double[] progressSpans;
    private readonly Dictionary<int, string> spineDisplayTitles;

    private EpubPackage(
        EpubArchiveStore store,
        string opfPath,
        string opfDir,
        EpubMetadata metadata,
        Dictionary<string, EpubManifestItem> manifestById,
        Dictionary<string, EpubManifestItem> manifestByHref,
        List<EpubSpineItem> spine,
        List<EpubTocItem> toc,
        Dictionary<string, EpubFontEntry> fontsByPath,
        IReadOnlyDictionary<string, EpubFontObfuscationAlgorithm> obfuscatedFonts)
    {
        Store = store;
        OpfPath = opfPath;
        OpfDir = opfDir;
        Metadata = metadata;
        ManifestById = manifestById;
        ManifestByHref = manifestByHref;
        Spine = spine;
        Toc = toc;
        FontsByPath = fontsByPath;
        ObfuscatedFonts = obfuscatedFonts;

        spineIndexByHref = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        for (var i = 0; i < spine.Count; i++)
            spineIndexByHref.TryAdd(spine[i].Href, i);

        var totalWeight = Math.Max(1L, spine.Sum(item => Math.Max(1L, item.ByteWeight)));
        progressStarts = new double[spine.Count];
        progressSpans = new double[spine.Count];
        long cumulative = 0;
        for (var i = 0; i < spine.Count; i++)
        {
            var weight = Math.Max(1L, spine[i].ByteWeight);
            progressStarts[i] = (double)cumulative / totalWeight;
            progressSpans[i] = (double)weight / totalWeight;
            cumulative += weight;
        }

        spineDisplayTitles = new Dictionary<int, string>();
        CollectTocTitles(toc, spineDisplayTitles);
    }

    public static EpubPackage Open(string filePath, CancellationToken ct = default)
    {
        var store = EpubArchiveStore.Open(filePath, ct);
        try
        {
            string opfPath;
            XDocument opfDoc;
            try
            {
                opfPath = ResolveOpfPath(store, ct);
                var opfBytes = store.ReadEntryBytes(opfPath, EpubPathUtils.MaxXmlBytes, ct);
                opfDoc = EpubPathUtils.ParseXmlSafe(opfBytes, opfPath);
            }
            catch (DocumentOpenException) when (
                store.ContainsEntry("META-INF/license.lcpl") ||
                store.ContainsEntry("META-INF/sinf.xml") ||
                EpubFontObfuscation.Analyze(store, [], new Dictionary<string, EpubManifestItem>(), ct).HasRealDrm)
            {
                throw new DocumentOpenException(
                    DocumentOpenErrorKind.DrmProtected,
                    "此电子书受 DRM 加密保护",
                    "检测到 DRM 加密授权文件，Folio 仅支持阅读无 DRM 保护的本地 EPUB 文件。",
                    bookTitle: Path.GetFileNameWithoutExtension(filePath));
            }
            var opfDir = EpubPathUtils.GetArchiveDirectory(opfPath);

            var root = opfDoc.Root
                ?? throw new DocumentOpenException(
                    DocumentOpenErrorKind.CorruptArchive,
                    "电子书缺少 OPF 根节点",
                    $"无法解析 {opfPath}。");

            var metadataEl = FindChild(root, "metadata");
            var manifestEl = FindChild(root, "manifest");
            var spineEl = FindChild(root, "spine");
            var guideEl = FindChild(root, "guide");

            var title = ReadMetadataText(metadataEl, "title");
            if (string.IsNullOrWhiteSpace(title))
                title = Path.GetFileNameWithoutExtension(filePath);
            title = title.Trim();
            var author = (ReadMetadataText(metadataEl, "creator") ?? string.Empty).Trim();
            var language = (ReadMetadataText(metadataEl, "language") ?? "zh-CN").Trim();
            var identifier = ReadUniqueIdentifier(root, metadataEl);

            var isFixedLayout = false;
            string? opf2CoverId = null;
            if (metadataEl is not null)
            {
                foreach (var meta in metadataEl.Elements().Where(e => IsLocalName(e, "meta")))
                {
                    var prop = Attr(meta, "property");
                    if (string.Equals(prop, "rendition:layout", StringComparison.OrdinalIgnoreCase) &&
                        string.Equals(meta.Value.Trim(), "pre-paginated", StringComparison.OrdinalIgnoreCase))
                    {
                        isFixedLayout = true;
                    }
                    var metaName = Attr(meta, "name");
                    if (string.Equals(metaName, "cover", StringComparison.OrdinalIgnoreCase))
                    {
                        var content = Attr(meta, "content");
                        if (!string.IsNullOrWhiteSpace(content))
                            opf2CoverId = content.Trim();
                    }
                    else if (string.Equals(metaName, "fixed-layout", StringComparison.OrdinalIgnoreCase) &&
                             string.Equals(Attr(meta, "content"), "true", StringComparison.OrdinalIgnoreCase))
                    {
                        isFixedLayout = true;
                    }
                }
            }

            var manifestById = new Dictionary<string, EpubManifestItem>(StringComparer.Ordinal);
            var manifestByHref = new Dictionary<string, EpubManifestItem>(StringComparer.OrdinalIgnoreCase);
            string? opf3CoverHref = null;
            var fontsByPath = new Dictionary<string, EpubFontEntry>(StringComparer.OrdinalIgnoreCase);

            if (manifestEl is not null)
            {
                foreach (var itemEl in manifestEl.Elements().Where(e => IsLocalName(e, "item")))
                {
                    var id = Attr(itemEl, "id");
                    var rawHref = Attr(itemEl, "href");
                    var mediaType = Attr(itemEl, "media-type") ?? string.Empty;
                    if (string.IsNullOrWhiteSpace(id) || string.IsNullOrWhiteSpace(rawHref))
                        continue;

                    var resolvedHref = EpubPathUtils.ResolveRelativePath(opfDir, rawHref);
                    if (resolvedHref is null)
                        continue;

                    var propsRaw = Attr(itemEl, "properties") ?? string.Empty;
                    var props = new HashSet<string>(
                        propsRaw.Split(WhitespaceSplit, StringSplitOptions.RemoveEmptyEntries),
                        StringComparer.OrdinalIgnoreCase);

                    var item = new EpubManifestItem(id, resolvedHref, mediaType, props);
                    manifestById.TryAdd(id, item);
                    manifestByHref.TryAdd(resolvedHref, item);

                    if (opf3CoverHref is null && props.Contains("cover-image"))
                        opf3CoverHref = resolvedHref;

                    if (IsFontMediaType(mediaType, resolvedHref))
                        fontsByPath.TryAdd(resolvedHref, new EpubFontEntry(resolvedHref, mediaType, null));
                }
            }

            var pageProgression = Attr(spineEl, "page-progression-direction");
            var spineTocId = Attr(spineEl, "toc");
            var spine = new List<EpubSpineItem>();
            var seenSpineHrefs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            if (spineEl is not null)
            {
                foreach (var itemRef in spineEl.Elements().Where(e => IsLocalName(e, "itemref")))
                {
                    var idref = Attr(itemRef, "idref");
                    if (string.IsNullOrWhiteSpace(idref) || !manifestById.TryGetValue(idref, out var manifestItem))
                        continue;
                    if (!store.ContainsEntry(manifestItem.Href))
                        continue;
                    if (!seenSpineHrefs.Add(manifestItem.Href))
                        continue;

                    var linear = !string.Equals(Attr(itemRef, "linear"), "no", StringComparison.OrdinalIgnoreCase);
                    var itemProps = Attr(itemRef, "properties");

                    var weight = Math.Max(256L, store.GetDeclaredLength(manifestItem.Href));
                    spine.Add(new EpubSpineItem(
                        spine.Count,
                        idref,
                        manifestItem.Href,
                        manifestItem.MediaType,
                        linear,
                        itemProps,
                        IsCoverPage: false,
                        ByteWeight: weight));
                }
            }

            // DRM vs font obfuscation analysis (runs after metadata so we can show unencrypted title/author in DRM card)
            var encryption = EpubFontObfuscation.Analyze(
                store,
                spine.Select(s => s.Href).ToArray(),
                manifestByHref,
                ct);

            if (encryption.HasRealDrm)
            {
                throw new DocumentOpenException(
                    DocumentOpenErrorKind.DrmProtected,
                    "此电子书受 DRM 加密保护",
                    $"{encryption.DrmReason ?? "本书包含 DRM 加密保护内容"}。Folio 仅支持阅读无 DRM 保护的本地 EPUB 文件。",
                    bookTitle: title,
                    bookAuthor: string.IsNullOrWhiteSpace(author) ? null : author);
            }

            // Update font entries with obfuscation metadata
            foreach (var (fontPath, alg) in encryption.ObfuscatedFonts)
            {
                var algLabel = alg == EpubFontObfuscationAlgorithm.Idpf
                    ? EpubFontObfuscation.IdpfAlgorithmUri
                    : EpubFontObfuscation.AdobeAlgorithmUri;
                if (fontsByPath.TryGetValue(fontPath, out var existingFont))
                    fontsByPath[fontPath] = existingFont with { ObfuscationAlgorithm = algLabel };
                else
                    fontsByPath[fontPath] = new EpubFontEntry(fontPath, "font/ttf", algLabel);
            }

            if (spine.Count == 0)
            {
                throw new DocumentOpenException(
                    DocumentOpenErrorKind.CorruptArchive,
                    "电子书不包含可读章节",
                    $"{Path.GetFileName(filePath)} 的书脊（spine）为空或全部章节缺失。");
            }

            // 4-step Cover Detection + spine[0] isCoverPage deduplication
            var (coverHref, firstSpineIsCoverPage) = DetectCoverAndFirstSpine(
                store, opfDir, manifestById, guideEl, spine, opf3CoverHref, opf2CoverId, ct);

            if (firstSpineIsCoverPage)
                spine[0] = spine[0] with { IsCoverPage = true };

            // Build lookup map for 4-tier TOC resolution
            var spineLookup = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
            for (var i = 0; i < spine.Count; i++)
                spineLookup.TryAdd(spine[i].Href, i);

            int? ResolveSpine(string? href)
            {
                if (string.IsNullOrWhiteSpace(href))
                    return null;
                if (spineLookup.TryGetValue(href, out var idx))
                    return idx;
                if (store.TryResolveEntryKey(href, out var resolved) && spineLookup.TryGetValue(resolved, out idx))
                    return idx;
                return null;
            }

            var toc = EpubTocParser.Parse(store, manifestById, spine, ResolveSpine, spineTocId, ct);

            var metadata = new EpubMetadata(
                Title: title,
                Author: author,
                Language: language,
                Identifier: identifier,
                CoverHref: coverHref,
                FirstSpineIsCoverPage: firstSpineIsCoverPage,
                IsFixedLayout: isFixedLayout,
                PageProgressionDirection: pageProgression);

            return new EpubPackage(
                store,
                opfPath,
                opfDir,
                metadata,
                manifestById,
                manifestByHref,
                spine,
                toc,
                fontsByPath,
                encryption.ObfuscatedFonts);
        }
        catch
        {
            store.Dispose();
            throw;
        }
    }

    private static (string? CoverHref, bool FirstSpineIsCoverPage) DetectCoverAndFirstSpine(
        EpubArchiveStore store,
        string opfDir,
        Dictionary<string, EpubManifestItem> manifestById,
        XElement? guideEl,
        List<EpubSpineItem> spine,
        string? opf3CoverHref,
        string? opf2CoverId,
        CancellationToken ct)
    {
        // Step 1: OPF 3 properties~="cover-image"
        string? coverHref = opf3CoverHref;

        // Step 2: OPF 2 <meta name="cover" content="..."/>
        if (coverHref is null && opf2CoverId is not null)
        {
            if (manifestById.TryGetValue(opf2CoverId, out var coverItem) && IsImagePathOrType(coverItem.MediaType, coverItem.Href))
                coverHref = coverItem.Href;
            else if (EpubPathUtils.ResolveRelativePath(opfDir, opf2CoverId) is { } directCover &&
                     store.ContainsEntry(directCover) &&
                     IsImagePathOrType(string.Empty, directCover))
                coverHref = directCover;
        }

        // Step 3: <guide><reference type="cover" href="..."/>
        var guideCoverHref = FindGuideCoverHref(guideEl, opfDir);
        var firstSpineIsCover = guideCoverHref is not null &&
            StringComparer.OrdinalIgnoreCase.Equals(guideCoverHref, spine[0].Href);

        if (coverHref is null && guideCoverHref is not null)
        {
            if (IsImagePathOrType(string.Empty, guideCoverHref) && store.ContainsEntry(guideCoverHref))
                coverHref = guideCoverHref;
            else if (TryInspectSingleImagePage(store, guideCoverHref, ct) is { IsSingleImagePage: true, ImageHref: { } imgHref })
                coverHref = imgHref;
        }

        // Step 4: Inspect spine[0] for single-image cover page
        var spine0Check = TryInspectSingleImagePage(store, spine[0].Href, ct);
        if (spine0Check.IsSingleImagePage)
        {
            firstSpineIsCover = true;
            coverHref ??= spine0Check.ImageHref;
        }

        return (coverHref, firstSpineIsCover);
    }

    private static (bool IsSingleImagePage, string? ImageHref) TryInspectSingleImagePage(
        EpubArchiveStore store,
        string docHref,
        CancellationToken ct)
    {
        var bytes = store.TryReadEntryBytes(docHref, EpubPathUtils.MaxChapterBytes, ct);
        if (bytes is null)
            return (false, null);

        var html = EpubPathUtils.DecodeTextBytes(bytes);
        var bodyMatch = BodyContentRegex().Match(html);
        var bodyHtml = bodyMatch.Success ? bodyMatch.Groups[1].Value : html;

        // Strip tags to count non-whitespace text characters
        var strippedText = StripStyleScriptRegex().Replace(bodyHtml, " ");
        strippedText = StripTagsRegex().Replace(strippedText, string.Empty);
        var nonWsChars = strippedText.Count(ch => !char.IsWhiteSpace(ch));
        if (nonWsChars > 30)
            return (false, null);

        var docDir = EpubPathUtils.GetArchiveDirectory(docHref);
        var foundImages = new List<string>();
        foreach (Match m in ImgOrSvgImageSrcRegex().Matches(bodyHtml))
        {
            var raw = m.Groups[1].Success ? m.Groups[1].Value : m.Groups[2].Value;
            var resolved = EpubPathUtils.ResolveRelativePath(docDir, raw);
            if (resolved is not null && store.ContainsEntry(resolved))
                foundImages.Add(resolved);
        }

        return foundImages.Count == 1 ? (true, foundImages[0]) : (false, null);
    }

    public int? FindSpineIndexByHref(string? href)
    {
        if (string.IsNullOrWhiteSpace(href))
            return null;
        if (spineIndexByHref.TryGetValue(href, out var idx))
            return idx;
        if (Store.TryResolveEntryKey(href, out var resolved) && spineIndexByHref.TryGetValue(resolved, out idx))
            return idx;
        return null;
    }

    public string GetSpineTitle(int spineIndex)
    {
        if (spineIndex < 0 || spineIndex >= Spine.Count)
            return string.Empty;
        if (spineDisplayTitles.TryGetValue(spineIndex, out var tocTitle) && !string.IsNullOrWhiteSpace(tocTitle))
            return tocTitle;
        var stem = Path.GetFileNameWithoutExtension(Spine[spineIndex].Href);
        return string.IsNullOrWhiteSpace(stem) ? $"第 {spineIndex + 1} 节" : stem;
    }

    public IReadOnlyList<EpubSpineSummary> BuildSpineSummaries()
    {
        var list = new EpubSpineSummary[Spine.Count];
        for (var i = 0; i < Spine.Count; i++)
        {
            list[i] = new EpubSpineSummary(
                i,
                Spine[i].Href,
                GetSpineTitle(i),
                Spine[i].IsCoverPage,
                progressStarts[i],
                progressSpans[i]);
        }
        return list;
    }

    public EpubChapterPayload LoadChapter(int spineIndex, CancellationToken ct = default)
    {
        if (spineIndex < 0 || spineIndex >= Spine.Count)
            spineIndex = Math.Clamp(spineIndex, 0, Spine.Count - 1);

        var item = Spine[spineIndex];
        var bytes = Store.ReadEntryBytes(item.Href, EpubPathUtils.MaxChapterBytes, ct);
        var html = EpubPathUtils.DecodeTextBytes(bytes);
        var baseDir = EpubPathUtils.GetArchiveDirectory(item.Href);

        var stylesheets = ExtractLinkedStylesheets(html, baseDir, ct);
        var isVertical = string.Equals(Metadata.PageProgressionDirection, "rtl", StringComparison.OrdinalIgnoreCase) ||
            VerticalWritingModeRegex().IsMatch(CssCommentRegex().Replace(html, string.Empty)) ||
            stylesheets.Any(s => VerticalWritingModeRegex().IsMatch(CssCommentRegex().Replace(s.Css, string.Empty)));

        return new EpubChapterPayload(
            SpineIndex: spineIndex,
            TotalChapters: Spine.Count,
            Href: item.Href,
            BaseDir: baseDir,
            Title: GetSpineTitle(spineIndex),
            Html: html,
            Stylesheets: stylesheets,
            ProgressStart: progressStarts[spineIndex],
            ProgressSpan: progressSpans[spineIndex],
            IsCoverPage: item.IsCoverPage,
            IsFixedLayout: Metadata.IsFixedLayout ||
                (item.Properties?.Contains("rendition:layout-pre-paginated", StringComparison.OrdinalIgnoreCase) ?? false),
            IsVertical: isVertical);
    }

    private List<EpubStylesheetPayload> ExtractLinkedStylesheets(string html, string chapterBaseDir, CancellationToken ct)
    {
        var list = new List<EpubStylesheetPayload>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        foreach (Match match in LinkTagRegex().Matches(html))
        {
            ct.ThrowIfCancellationRequested();
            var tag = match.Value;
            var rel = ExtractAttrValue(tag, "rel");
            var type = ExtractAttrValue(tag, "type");
            var isStylesheet = (rel is not null && rel.Contains("stylesheet", StringComparison.OrdinalIgnoreCase)) ||
                               string.Equals(type, "text/css", StringComparison.OrdinalIgnoreCase);
            if (!isStylesheet)
                continue;

            var href = ExtractAttrValue(tag, "href");
            var resolved = EpubPathUtils.ResolveRelativePath(chapterBaseDir, href);
            if (resolved is null || !seen.Add(resolved))
                continue;

            var cssBytes = Store.TryReadEntryBytes(resolved, EpubPathUtils.MaxChapterBytes, ct);
            if (cssBytes is null)
                continue;

            var cssText = EpubPathUtils.DecodeTextBytes(cssBytes);
            list.Add(new EpubStylesheetPayload(
                Href: resolved,
                BaseDir: EpubPathUtils.GetArchiveDirectory(resolved),
                Css: cssText));
        }

        return list;
    }

    private static string ResolveOpfPath(EpubArchiveStore store, CancellationToken ct)
    {
        var containerBytes = store.TryReadEntryBytes("META-INF/container.xml", EpubPathUtils.MaxXmlBytes, ct);
        if (containerBytes is null)
        {
            throw new DocumentOpenException(
                DocumentOpenErrorKind.CorruptArchive,
                "电子书缺少容器索引",
                "归档中缺少 META-INF/container.xml，不是有效的 EPUB 文件。");
        }

        var containerDoc = EpubPathUtils.ParseXmlSafe(containerBytes, "META-INF/container.xml");
        var rootfile = containerDoc
            .Descendants()
            .FirstOrDefault(e => IsLocalName(e, "rootfile") && !string.IsNullOrWhiteSpace(Attr(e, "full-path")));

        var rawPath = Attr(rootfile, "full-path");
        if (string.IsNullOrWhiteSpace(rawPath) || !EpubPathUtils.TryNormalizeArchivePath(EpubPathUtils.SafeUnescape(rawPath), out var normalized))
        {
            throw new DocumentOpenException(
                DocumentOpenErrorKind.CorruptArchive,
                "电子书 OPF 路径无效",
                "META-INF/container.xml 未声明合法的 content.opf 路径。");
        }

        if (!store.ContainsEntry(normalized))
        {
            throw new DocumentOpenException(
                DocumentOpenErrorKind.CorruptArchive,
                "电子书缺少 OPF 清单文件",
                $"归档中找不到 {normalized}。");
        }

        return normalized;
    }

    private static void CollectTocTitles(IEnumerable<EpubTocItem> items, Dictionary<int, string> map)
    {
        foreach (var item in items)
        {
            if (item.SpineIndex >= 0 && !string.IsNullOrWhiteSpace(item.Title))
                map.TryAdd(item.SpineIndex, item.Title);
            if (item.Children.Count > 0)
                CollectTocTitles(item.Children, map);
        }
    }

    private static string? FindGuideCoverHref(XElement? guideEl, string opfDir)
    {
        if (guideEl is null)
            return null;
        var refEl = guideEl.Elements()
            .FirstOrDefault(e => IsLocalName(e, "reference") &&
                                 string.Equals(Attr(e, "type"), "cover", StringComparison.OrdinalIgnoreCase));
        return EpubPathUtils.ResolveRelativePath(opfDir, Attr(refEl, "href"));
    }

    private static string? ReadMetadataText(XElement? metadataEl, string localName)
    {
        if (metadataEl is null)
            return null;
        var el = metadataEl.Elements().FirstOrDefault(e => IsLocalName(e, localName) && !string.IsNullOrWhiteSpace(e.Value));
        return el?.Value.Trim();
    }

    private static string? ReadUniqueIdentifier(XElement root, XElement? metadataEl)
    {
        if (metadataEl is null)
            return null;
        var uniqueIdAttr = Attr(root, "unique-identifier");
        if (!string.IsNullOrWhiteSpace(uniqueIdAttr))
        {
            var matched = metadataEl.Elements().FirstOrDefault(e =>
                IsLocalName(e, "identifier") &&
                string.Equals(Attr(e, "id"), uniqueIdAttr, StringComparison.Ordinal));
            if (matched is not null && !string.IsNullOrWhiteSpace(matched.Value))
                return matched.Value.Trim();
        }
        return ReadMetadataText(metadataEl, "identifier");
    }

    private static XElement? FindChild(XElement parent, string localName) =>
        parent.Elements().FirstOrDefault(e => IsLocalName(e, localName));

    internal static bool IsLocalName(XElement element, string name) =>
        string.Equals(element.Name.LocalName, name, StringComparison.OrdinalIgnoreCase);

    internal static string? Attr(XElement? element, string localName) =>
        element?.Attributes().FirstOrDefault(a => string.Equals(a.Name.LocalName, localName, StringComparison.OrdinalIgnoreCase))?.Value;

    internal static bool IsFontMediaType(string mediaType, string href)
    {
        if (mediaType.Contains("font", StringComparison.OrdinalIgnoreCase) ||
            mediaType.Equals("application/vnd.ms-opentype", StringComparison.OrdinalIgnoreCase))
            return true;
        var ext = Path.GetExtension(href);
        return ext.Equals(".ttf", StringComparison.OrdinalIgnoreCase) ||
               ext.Equals(".otf", StringComparison.OrdinalIgnoreCase) ||
               ext.Equals(".woff", StringComparison.OrdinalIgnoreCase) ||
               ext.Equals(".woff2", StringComparison.OrdinalIgnoreCase) ||
               ext.Equals(".ttc", StringComparison.OrdinalIgnoreCase);
    }

    internal static bool IsImagePathOrType(string mediaType, string href)
    {
        if (mediaType.StartsWith("image/", StringComparison.OrdinalIgnoreCase))
            return true;
        var ext = Path.GetExtension(href);
        return ext.Equals(".jpg", StringComparison.OrdinalIgnoreCase) ||
               ext.Equals(".jpeg", StringComparison.OrdinalIgnoreCase) ||
               ext.Equals(".png", StringComparison.OrdinalIgnoreCase) ||
               ext.Equals(".gif", StringComparison.OrdinalIgnoreCase) ||
               ext.Equals(".webp", StringComparison.OrdinalIgnoreCase) ||
               ext.Equals(".svg", StringComparison.OrdinalIgnoreCase) ||
               ext.Equals(".bmp", StringComparison.OrdinalIgnoreCase) ||
               ext.Equals(".avif", StringComparison.OrdinalIgnoreCase);
    }

    private static string? ExtractAttrValue(string tag, string attrName)
    {
        var match = Regex.Match(tag, $@"\b{attrName}\s*=\s*(?:""([^""]*)""|'([^']*)'|([^\s>]+))", RegexOptions.IgnoreCase);
        if (!match.Success)
            return null;
        return match.Groups[1].Success ? match.Groups[1].Value
            : match.Groups[2].Success ? match.Groups[2].Value
            : match.Groups[3].Value;
    }

    public void Dispose() => Store.Dispose();

    [GeneratedRegex(@"<link\b[^>]*>", RegexOptions.IgnoreCase)]
    private static partial Regex LinkTagRegex();

    [GeneratedRegex(@"writing-mode\s*:\s*vertical-(?:rl|lr)", RegexOptions.IgnoreCase)]
    private static partial Regex VerticalWritingModeRegex();

    [GeneratedRegex(@"<body\b[^>]*>([\s\S]*?)</body>", RegexOptions.IgnoreCase)]
    private static partial Regex BodyContentRegex();

    [GeneratedRegex(@"<(?:style|script)\b[^>]*>[\s\S]*?</(?:style|script)>", RegexOptions.IgnoreCase)]
    private static partial Regex StripStyleScriptRegex();

    [GeneratedRegex(@"<[^>]+>")]
    private static partial Regex StripTagsRegex();

    [GeneratedRegex(@"<(?:img|image)\b[^>]*\s(?:src|xlink:href|href)\s*=\s*(?:""([^""]+)""|'([^']+)')", RegexOptions.IgnoreCase)]
    private static partial Regex ImgOrSvgImageSrcRegex();

    [GeneratedRegex(@"/\*[\s\S]*?\*/")]
    private static partial Regex CssCommentRegex();
}
