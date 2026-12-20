using System.IO;
using System.Net;
using System.Text.RegularExpressions;
using System.Xml.Linq;

namespace MarkdownReader.Plugins.Epub;

public static partial class EpubTocParser
{
    public static List<EpubTocItem> Parse(
        EpubArchiveStore store,
        IReadOnlyDictionary<string, EpubManifestItem> manifestById,
        IReadOnlyList<EpubSpineItem> spine,
        Func<string?, int?> resolveSpineIndex,
        string? spineTocId,
        CancellationToken ct = default)
    {
        var idCounter = 0;

        // Tier 1 & Tier 2: EPUB 3 Navigation Document (properties~="nav")
        var navItem = manifestById.Values.FirstOrDefault(item => item.Properties.Contains("nav"));
        if (navItem is not null)
        {
            var navBytes = store.TryReadEntryBytes(navItem.Href, EpubPathUtils.MaxXmlBytes, ct);
            if (navBytes is not null)
            {
                var navDir = EpubPathUtils.GetArchiveDirectory(navItem.Href);
                var navHtml = EpubPathUtils.DecodeTextBytes(navBytes);

                // Tier 1: Strict XML parse after self-closing HTML5 void tags
                var tier1 = TryParseNavXml(navHtml, navDir, navItem.Href, resolveSpineIndex, ref idCounter);
                if (tier1.Count > 0)
                    return tier1;

                // Tier 2: Tolerant HTML5 <nav ...toc...> <ol>/<li>/<a> state-machine extractor
                var tier2 = TryParseNavHtml5Tolerant(navHtml, navDir, navItem.Href, resolveSpineIndex, ref idCounter);
                if (tier2.Count > 0)
                    return tier2;
            }
        }

        // Tier 3: EPUB 2 toc.ncx
        EpubManifestItem? ncxItem = null;
        if (!string.IsNullOrWhiteSpace(spineTocId) && manifestById.TryGetValue(spineTocId, out var tocById))
            ncxItem = tocById;
        ncxItem ??= manifestById.Values.FirstOrDefault(item =>
            string.Equals(item.MediaType, "application/x-dtbncx+xml", StringComparison.OrdinalIgnoreCase) ||
            item.Href.EndsWith(".ncx", StringComparison.OrdinalIgnoreCase));

        if (ncxItem is not null)
        {
            var ncxBytes = store.TryReadEntryBytes(ncxItem.Href, EpubPathUtils.MaxXmlBytes, ct);
            if (ncxBytes is not null)
            {
                var ncxDir = EpubPathUtils.GetArchiveDirectory(ncxItem.Href);
                var tier3 = TryParseNcx(ncxBytes, ncxDir, resolveSpineIndex, ref idCounter);
                if (tier3.Count > 0)
                    return tier3;
            }
        }

        // Tier 4: Spine-order fallback
        var fallback = new List<EpubTocItem>(spine.Count);
        for (var i = 0; i < spine.Count; i++)
        {
            var stem = Path.GetFileNameWithoutExtension(spine[i].Href);
            var title = string.IsNullOrWhiteSpace(stem) ? $"第 {i + 1} 节" : stem;
            fallback.Add(new EpubTocItem($"epub-toc-{idCounter++}", title, spine[i].Href, null, i, 1, []));
        }
        return fallback;
    }

    private static List<EpubTocItem> TryParseNavXml(
        string navHtml,
        string navDir,
        string navHref,
        Func<string?, int?> resolveSpineIndex,
        ref int idCounter)
    {
        var preprocessed = SelfCloseHtml5VoidTags(navHtml);
        preprocessed = EnsureNavNamespaces(preprocessed);
        var doc = EpubPathUtils.TryParseXmlSafe(preprocessed);
        if (doc?.Root is null)
            return [];

        var navElements = doc.Descendants().Where(e => EpubPackage.IsLocalName(e, "nav")).ToList();
        var tocNav = navElements.FirstOrDefault(IsTocNavElement) ?? navElements.FirstOrDefault();
        var listRoot = tocNav?.Descendants().FirstOrDefault(e => EpubPackage.IsLocalName(e, "ol") || EpubPackage.IsLocalName(e, "ul"));
        if (listRoot is null)
            return [];

        return ParseXmlOl(listRoot, navDir, navHref, resolveSpineIndex, 1, ref idCounter);
    }

    private static List<EpubTocItem> ParseXmlOl(
        XElement ol,
        string navDir,
        string navHref,
        Func<string?, int?> resolveSpineIndex,
        int level,
        ref int idCounter)
    {
        var items = new List<EpubTocItem>();
        foreach (var li in ol.Elements().Where(e => EpubPackage.IsLocalName(e, "li")))
        {
            var childList = li.Elements().FirstOrDefault(e => EpubPackage.IsLocalName(e, "ol") || EpubPackage.IsLocalName(e, "ul"));
            var anchor = FindDirectLabelElement(li, childList, "a");
            var labelEl = anchor ?? FindDirectLabelElement(li, childList, "span");
            var rawTitle = NormalizeWhitespace(labelEl?.Value ?? string.Empty);
            var rawHref = EpubPackage.Attr(anchor, "href");
            var (resolvedPath, fragment) = EpubPathUtils.SplitHref(navDir, rawHref, navHref);
            var spineIndex = resolveSpineIndex(resolvedPath) ?? -1;

            var children = childList is not null
                ? ParseXmlOl(childList, navDir, navHref, resolveSpineIndex, level + 1, ref idCounter)
                : [];

            if (string.IsNullOrWhiteSpace(rawTitle) && children.Count == 0)
                continue;

            var href = resolvedPath ?? string.Empty;
            if (spineIndex < 0 && children.Count > 0)
            {
                spineIndex = children[0].SpineIndex;
                href = children[0].Href;
            }

            items.Add(new EpubTocItem(
                $"epub-toc-{idCounter++}",
                string.IsNullOrWhiteSpace(rawTitle) ? $"第 {Math.Max(1, spineIndex + 1)} 节" : rawTitle,
                href,
                fragment,
                spineIndex,
                level,
                children));
        }
        return items;
    }

    private static XElement? FindDirectLabelElement(XElement li, XElement? childList, string localName)
    {
        foreach (var el in li.Descendants())
        {
            if (childList is not null && (ReferenceEquals(el, childList) || el.Ancestors().Any(a => ReferenceEquals(a, childList))))
                continue;
            if (EpubPackage.IsLocalName(el, localName))
                return el;
        }
        return null;
    }

    private static List<EpubTocItem> TryParseNavHtml5Tolerant(
        string navHtml,
        string navDir,
        string navHref,
        Func<string?, int?> resolveSpineIndex,
        ref int idCounter)
    {
        var navMatch = TocNavBlockRegex().Match(navHtml);
        if (!navMatch.Success)
            navMatch = AnyNavBlockRegex().Match(navHtml);
        if (!navMatch.Success)
            return [];

        var navBody = navMatch.Groups["body"].Value;
        var tokens = Html5TocTokenRegex().Matches(navBody);

        var rootList = new List<MutableTocNode>();
        var listStack = new Stack<List<MutableTocNode>>();
        var liStack = new Stack<(MutableTocNode Node, int ListDepth)>();
        listStack.Push(rootList);

        foreach (Match tok in tokens)
        {
            var isClose = tok.Groups["close"].Value == "/";
            var tag = tok.Groups["tag"].Value.ToLowerInvariant();
            if (tag == "ol" || tag == "ul")
            {
                if (!isClose)
                {
                    if (liStack.Count > 0)
                        listStack.Push(liStack.Peek().Node.Children);
                }
                else
                {
                    while (liStack.Count > 0 && liStack.Peek().ListDepth >= listStack.Count)
                        liStack.Pop();
                    if (listStack.Count > 1)
                        listStack.Pop();
                }
            }
            else if (tag == "li")
            {
                if (!isClose)
                {
                    // Auto-close implicit unclosed sibling <li> at same list depth
                    if (liStack.Count > 0 && liStack.Peek().ListDepth == listStack.Count)
                        liStack.Pop();
                    var node = new MutableTocNode();
                    listStack.Peek().Add(node);
                    liStack.Push((node, listStack.Count));
                }
                else
                {
                    if (liStack.Count > 0 && liStack.Peek().ListDepth == listStack.Count)
                        liStack.Pop();
                }
            }
            else if ((tag == "a" || tag == "span") && !isClose && liStack.Count > 0)
            {
                var currentLi = liStack.Peek().Node;
                if (currentLi.Title is null)
                {
                    string? rawHref = null;
                    if (tag == "a")
                    {
                        var attrs = tok.Groups["attrs"].Value;
                        var hrefMatch = HrefAttrRegex().Match(attrs);
                        rawHref = hrefMatch.Success
                            ? WebUtility.HtmlDecode(hrefMatch.Groups[1].Success ? hrefMatch.Groups[1].Value : hrefMatch.Groups[2].Value)
                            : null;
                    }
                    var closeTag = tag == "a" ? "</a>" : "</span>";
                    var endTag = navBody.IndexOf(closeTag, tok.Index + tok.Length, StringComparison.OrdinalIgnoreCase);
                    var inner = endTag > tok.Index + tok.Length
                        ? navBody[(tok.Index + tok.Length)..endTag]
                        : string.Empty;
                    var text = NormalizeWhitespace(WebUtility.HtmlDecode(StripTagsRegex().Replace(inner, " ")));
                    if (!string.IsNullOrWhiteSpace(text))
                    {
                        currentLi.Title = text;
                        currentLi.RawHref = rawHref;
                    }
                }
            }
        }

        return ConvertMutableNodes(rootList, navDir, navHref, resolveSpineIndex, 1, ref idCounter);
    }

    private static List<EpubTocItem> ConvertMutableNodes(
        List<MutableTocNode> nodes,
        string navDir,
        string navHref,
        Func<string?, int?> resolveSpineIndex,
        int level,
        ref int idCounter)
    {
        var result = new List<EpubTocItem>();
        foreach (var node in nodes)
        {
            var children = ConvertMutableNodes(node.Children, navDir, navHref, resolveSpineIndex, level + 1, ref idCounter);
            var (resolvedPath, fragment) = EpubPathUtils.SplitHref(navDir, node.RawHref, navHref);
            var spineIndex = resolveSpineIndex(resolvedPath) ?? -1;
            if (string.IsNullOrWhiteSpace(node.Title) && children.Count == 0)
                continue;
            var href = resolvedPath ?? string.Empty;
            if (spineIndex < 0 && children.Count > 0)
            {
                spineIndex = children[0].SpineIndex;
                href = children[0].Href;
            }
            result.Add(new EpubTocItem(
                $"epub-toc-{idCounter++}",
                string.IsNullOrWhiteSpace(node.Title) ? $"第 {Math.Max(1, spineIndex + 1)} 节" : node.Title,
                href,
                fragment,
                spineIndex,
                level,
                children));
        }
        return result;
    }

    private static List<EpubTocItem> TryParseNcx(
        byte[] ncxBytes,
        string ncxDir,
        Func<string?, int?> resolveSpineIndex,
        ref int idCounter)
    {
        var text = EpubPathUtils.DecodeTextBytes(ncxBytes);
        var doc = EpubPathUtils.TryParseXmlSafe(text);
        if (doc?.Root is null)
            return [];

        var navMap = doc.Descendants().FirstOrDefault(e => EpubPackage.IsLocalName(e, "navMap"));
        if (navMap is null)
            return [];

        return ParseNcxPoints(navMap, ncxDir, resolveSpineIndex, 1, ref idCounter);
    }

    private static List<EpubTocItem> ParseNcxPoints(
        XElement parent,
        string ncxDir,
        Func<string?, int?> resolveSpineIndex,
        int level,
        ref int idCounter)
    {
        var list = new List<EpubTocItem>();
        foreach (var point in parent.Elements().Where(e => EpubPackage.IsLocalName(e, "navPoint")))
        {
            var labelEl = point.Elements().FirstOrDefault(e => EpubPackage.IsLocalName(e, "navLabel"));
            var textEl = labelEl?.Elements().FirstOrDefault(e => EpubPackage.IsLocalName(e, "text"));
            var title = NormalizeWhitespace(textEl?.Value ?? string.Empty);

            var contentEl = point.Elements().FirstOrDefault(e => EpubPackage.IsLocalName(e, "content"));
            var rawSrc = EpubPackage.Attr(contentEl, "src");
            var (resolvedPath, fragment) = EpubPathUtils.SplitHref(ncxDir, rawSrc);
            var spineIndex = resolveSpineIndex(resolvedPath) ?? -1;

            var children = ParseNcxPoints(point, ncxDir, resolveSpineIndex, level + 1, ref idCounter);
            if (string.IsNullOrWhiteSpace(title) && children.Count == 0)
                continue;

            var href = resolvedPath ?? string.Empty;
            if (spineIndex < 0 && children.Count > 0)
            {
                spineIndex = children[0].SpineIndex;
                href = children[0].Href;
            }

            list.Add(new EpubTocItem(
                $"epub-toc-{idCounter++}",
                string.IsNullOrWhiteSpace(title) ? $"第 {Math.Max(1, spineIndex + 1)} 节" : title,
                href,
                fragment,
                spineIndex,
                level,
                children));
        }
        return list;
    }

    private static bool IsTocNavElement(XElement nav)
    {
        foreach (var attr in nav.Attributes())
        {
            var local = attr.Name.LocalName;
            if (string.Equals(local, "type", StringComparison.OrdinalIgnoreCase) &&
                attr.Value.Split([' ', '\t', '\r', '\n'], StringSplitOptions.RemoveEmptyEntries)
                    .Any(token => string.Equals(token, "toc", StringComparison.OrdinalIgnoreCase)))
                return true;
            if (string.Equals(local, "role", StringComparison.OrdinalIgnoreCase) &&
                attr.Value.Contains("doc-toc", StringComparison.OrdinalIgnoreCase))
                return true;
            if (string.Equals(local, "id", StringComparison.OrdinalIgnoreCase) &&
                string.Equals(attr.Value.Trim(), "toc", StringComparison.OrdinalIgnoreCase))
                return true;
        }
        return false;
    }

    private static string SelfCloseHtml5VoidTags(string html) =>
        Html5VoidTagRegex().Replace(html, m =>
        {
            var raw = m.Value;
            return raw.EndsWith("/>", StringComparison.Ordinal) ? raw : raw[..^1] + " />";
        });

    private static string EnsureNavNamespaces(string html)
    {
        var text = html;
        if (text.Contains("epub:", StringComparison.OrdinalIgnoreCase) &&
            !text.Contains("xmlns:epub", StringComparison.OrdinalIgnoreCase))
        {
            text = HtmlOpenTagRegex().Replace(text, "<html$1 xmlns:epub=\"http://www.idpf.org/2007/ops\">", 1);
        }
        return text;
    }

    private static string NormalizeWhitespace(string value) =>
        WhitespaceRegex().Replace(value.Trim(), " ");

    private sealed class MutableTocNode
    {
        public string? Title { get; set; }
        public string? RawHref { get; set; }
        public List<MutableTocNode> Children { get; } = [];
    }

    [GeneratedRegex(@"<(?:meta|link|br|hr|img|input)\b[^>]*?>", RegexOptions.IgnoreCase)]
    private static partial Regex Html5VoidTagRegex();

    [GeneratedRegex(@"<html\b([^>]*)>", RegexOptions.IgnoreCase)]
    private static partial Regex HtmlOpenTagRegex();

    [GeneratedRegex(@"<nav\b[^>]*(?:epub:type\s*=\s*[""'][^""']*\btoc\b[^""']*[""']|role\s*=\s*[""'][^""']*doc-toc[^""']*[""']|id\s*=\s*[""']toc[""'])[^>]*>(?<body>[\s\S]*?)</nav>", RegexOptions.IgnoreCase)]
    private static partial Regex TocNavBlockRegex();

    [GeneratedRegex(@"<nav\b[^>]*>(?<body>[\s\S]*?)</nav>", RegexOptions.IgnoreCase)]
    private static partial Regex AnyNavBlockRegex();

    [GeneratedRegex(@"<(?<close>/?)(?<tag>ol|ul|li|a|span)\b(?<attrs>[^>]*)>", RegexOptions.IgnoreCase)]
    private static partial Regex Html5TocTokenRegex();

    [GeneratedRegex(@"\bhref\s*=\s*(?:""([^""]*)""|'([^']*)')", RegexOptions.IgnoreCase)]
    private static partial Regex HrefAttrRegex();

    [GeneratedRegex(@"<[^>]+>")]
    private static partial Regex StripTagsRegex();

    [GeneratedRegex(@"\s+")]
    private static partial Regex WhitespaceRegex();
}
