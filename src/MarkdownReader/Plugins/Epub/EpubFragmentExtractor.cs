using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Xml.Linq;
using MarkdownReader.Plugins.Abstractions;

namespace MarkdownReader.Plugins.Epub;

public sealed record EpubFragmentResult(
    bool Found,
    string? Href,
    string? BaseDir,
    string? ChapterTitle,
    string? Fragment,
    string? Html);

public static partial class EpubFragmentExtractor
{
    public const int MaxFragmentHtmlBytes = 64 * 1024;
    public const int MaxFragmentIdLength = 256;

    private static readonly HashSet<string> TightBlockTags = new(StringComparer.OrdinalIgnoreCase)
    {
        "aside", "li", "p", "dd", "blockquote", "td", "th"
    };

    private static readonly HashSet<string> BroadContainerTags = new(StringComparer.OrdinalIgnoreCase)
    {
        "div", "section", "article"
    };

    private static readonly HashSet<string> InlineAnchorTags = new(StringComparer.OrdinalIgnoreCase)
    {
        "a", "span", "sup", "sub", "b", "i", "em", "strong", "small", "mark", "cite", "abbr"
    };

    private static readonly HashSet<string> HeadingTags = new(StringComparer.OrdinalIgnoreCase)
    {
        "h1", "h2", "h3", "h4", "h5", "h6"
    };

    public static EpubFragmentResult Extract(
        EpubPackage package,
        string? rawHref,
        string? rawFragment,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();

        if (string.IsNullOrWhiteSpace(rawHref) || string.IsNullOrWhiteSpace(rawFragment))
            return NotFound(rawHref, rawFragment);

        var fragment = rawFragment.Trim();
        if (fragment.Length == 0 || fragment.Length > MaxFragmentIdLength)
            return NotFound(rawHref, fragment);

        var unescapedHref = EpubPathUtils.SafeUnescape(rawHref.Trim());
        if (!EpubPathUtils.TryNormalizeArchivePath(unescapedHref, out var normalizedHref))
            return NotFound(rawHref, fragment);

        if (!IsAllowedHtmlDocument(package, normalizedHref, out var resolvedHref, out var spineIndex))
            return NotFound(normalizedHref, fragment);

        byte[]? bytes;
        try
        {
            bytes = package.Store.TryReadEntryBytes(resolvedHref, EpubPathUtils.MaxChapterBytes, ct);
        }
        catch (Exception ex) when (ex is DocumentOpenException or InvalidDataException or IOException or UnauthorizedAccessException)
        {
            return NotFound(resolvedHref, fragment);
        }

        if (bytes is null || bytes.Length == 0)
            return NotFound(resolvedHref, fragment);

        ct.ThrowIfCancellationRequested();
        var html = EpubPathUtils.DecodeTextBytes(bytes);
        var baseDir = EpubPathUtils.GetArchiveDirectory(resolvedHref);
        var chapterTitle = spineIndex >= 0
            ? package.GetSpineTitle(spineIndex)
            : Path.GetFileNameWithoutExtension(resolvedHref);

        var extracted = TryExtractWithXml(html, fragment)
            ?? TryExtractWithTolerantHtmlScan(html, fragment);

        if (string.IsNullOrWhiteSpace(extracted))
            return NotFound(resolvedHref, fragment);

        if (Encoding.UTF8.GetByteCount(extracted) > MaxFragmentHtmlBytes)
            return NotFound(resolvedHref, fragment);

        return new EpubFragmentResult(
            Found: true,
            Href: resolvedHref,
            BaseDir: baseDir,
            ChapterTitle: chapterTitle,
            Fragment: fragment,
            Html: extracted);
    }

    private static EpubFragmentResult NotFound(string? href, string? fragment) =>
        new(Found: false, Href: href, BaseDir: null, ChapterTitle: null, Fragment: fragment, Html: null);

    private static bool IsAllowedHtmlDocument(
        EpubPackage package,
        string normalizedHref,
        out string resolvedHref,
        out int spineIndex)
    {
        resolvedHref = normalizedHref;
        spineIndex = -1;

        var matchedSpine = package.FindSpineIndexByHref(normalizedHref);
        if (matchedSpine is { } idx)
        {
            spineIndex = idx;
            resolvedHref = package.Spine[idx].Href;
            return IsHtmlMediaOrExtension(package.Spine[idx].MediaType, resolvedHref);
        }

        if (package.ManifestByHref.TryGetValue(normalizedHref, out var manifestItem) &&
            IsHtmlMediaOrExtension(manifestItem.MediaType, manifestItem.Href) &&
            package.Store.ContainsEntry(manifestItem.Href))
        {
            resolvedHref = manifestItem.Href;
            return true;
        }

        if (package.Store.TryResolveEntryKey(normalizedHref, out var storeKey) &&
            package.ManifestByHref.TryGetValue(storeKey, out var resolvedManifestItem) &&
            IsHtmlMediaOrExtension(resolvedManifestItem.MediaType, resolvedManifestItem.Href))
        {
            resolvedHref = resolvedManifestItem.Href;
            return true;
        }

        return false;
    }

    private static bool IsHtmlMediaOrExtension(string mediaType, string href)
    {
        if (mediaType.Contains("xhtml", StringComparison.OrdinalIgnoreCase) ||
            mediaType.Contains("html", StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }
        var ext = Path.GetExtension(href);
        return ext.Equals(".xhtml", StringComparison.OrdinalIgnoreCase) ||
               ext.Equals(".html", StringComparison.OrdinalIgnoreCase) ||
               ext.Equals(".htm", StringComparison.OrdinalIgnoreCase);
    }

    private static string? TryExtractWithXml(string rawHtml, string fragment)
    {
        var prepared = PrepareXhtmlForXml(rawHtml);
        var doc = EpubPathUtils.TryParseXmlSafe(prepared);
        if (doc?.Root is null)
            return null;

        var body = doc.Root.Descendants().FirstOrDefault(e => EpubPackage.IsLocalName(e, "body")) ?? doc.Root;
        var target = FindTargetElement(body, fragment, StringComparison.Ordinal)
            ?? FindTargetElement(body, fragment, StringComparison.OrdinalIgnoreCase);

        if (target is null)
            return null;

        var resolved = ResolveSemanticContainer(target, body);
        if (resolved is null)
            return null;

        var serialized = resolved.ToString(SaveOptions.DisableFormatting);
        if (string.IsNullOrWhiteSpace(serialized) || Encoding.UTF8.GetByteCount(serialized) > MaxFragmentHtmlBytes)
            return null;

        return serialized;
    }

    private static XElement? FindTargetElement(XElement root, string fragment, StringComparison comparison)
    {
        XElement? anchorByName = null;
        foreach (var el in root.Descendants())
        {
            var id = EpubPackage.Attr(el, "id");
            if (id is not null && string.Equals(id.Trim(), fragment, comparison))
                return el;

            if (anchorByName is null && EpubPackage.IsLocalName(el, "a"))
            {
                var name = EpubPackage.Attr(el, "name");
                if (name is not null && string.Equals(name.Trim(), fragment, comparison))
                    anchorByName = el;
            }
        }
        return anchorByName;
    }

    private static XElement? ResolveSemanticContainer(XElement target, XElement body)
    {
        var local = target.Name.LocalName;
        if (local.Equals("body", StringComparison.OrdinalIgnoreCase) ||
            local.Equals("html", StringComparison.OrdinalIgnoreCase))
        {
            return null;
        }

        var hasOwnText = !string.IsNullOrWhiteSpace(target.Value);
        var needsClimb = !hasOwnText || InlineAnchorTags.Contains(local);
        if (!needsClimb)
            return target;

        // If target is an empty/inline anchor whose parent is body or a broad multi-block wrapper,
        // prefer an immediately following sibling block (e.g. <a id="fn4"></a><p>Note...</p>).
        var parent = target.Parent;
        if (parent is not null)
        {
            var parentLocal = parent.Name.LocalName;
            if (ReferenceEquals(parent, body) || parentLocal.Equals("body", StringComparison.OrdinalIgnoreCase))
                return FindFollowingBlockSibling(target);

            if (BroadContainerTags.Contains(parentLocal))
            {
                var siblingBlocks = parent.Elements().Count(e => TightBlockTags.Contains(e.Name.LocalName));
                if (siblingBlocks >= 2 && FindFollowingBlockSibling(target) is { } nextBlock)
                    return nextBlock;
            }
        }

        var cur = target.Parent;
        while (cur is not null && !ReferenceEquals(cur, body))
        {
            var curLocal = cur.Name.LocalName;
            if (TightBlockTags.Contains(curLocal) && !string.IsNullOrWhiteSpace(cur.Value))
                return cur;
            if (BroadContainerTags.Contains(curLocal) && !string.IsNullOrWhiteSpace(cur.Value))
            {
                if (Encoding.UTF8.GetByteCount(cur.ToString(SaveOptions.DisableFormatting)) <= MaxFragmentHtmlBytes)
                    return cur;
                return FindFollowingBlockSibling(target);
            }
            cur = cur.Parent;
        }

        return hasOwnText ? target : FindFollowingBlockSibling(target);
    }

    private static XElement? FindFollowingBlockSibling(XElement target)
    {
        foreach (var sibling in target.ElementsAfterSelf())
        {
            var name = sibling.Name.LocalName;
            if (HeadingTags.Contains(name))
                return null;
            if ((TightBlockTags.Contains(name) || BroadContainerTags.Contains(name)) &&
                !string.IsNullOrWhiteSpace(sibling.Value))
            {
                return sibling;
            }
            if (!string.IsNullOrWhiteSpace(sibling.Value))
                return null;
        }
        return null;
    }

    private static string PrepareXhtmlForXml(string html)
    {
        var text = html.TrimStart('\uFEFF');
        text = DoctypeRegex().Replace(text, string.Empty);

        // Inject undeclared epub:/xlink: namespaces onto <html> so XML parsing succeeds on wild EPUBs
        var hasEpubPrefix = text.Contains("epub:", StringComparison.OrdinalIgnoreCase);
        var hasXlinkPrefix = text.Contains("xlink:", StringComparison.OrdinalIgnoreCase);
        if (hasEpubPrefix || hasXlinkPrefix)
        {
            text = HtmlOpenTagRegex().Replace(text, match =>
            {
                var attrs = match.Groups[1].Value;
                if (hasEpubPrefix && !attrs.Contains("xmlns:epub", StringComparison.OrdinalIgnoreCase))
                    attrs += " xmlns:epub=\"http://www.idpf.org/2007/ops\"";
                if (hasXlinkPrefix && !attrs.Contains("xmlns:xlink", StringComparison.OrdinalIgnoreCase))
                    attrs += " xmlns:xlink=\"http://www.w3.org/1999/xlink\"";
                return $"<html{attrs}>";
            }, 1);
        }

        return Html5VoidTagRegex().Replace(text, match =>
        {
            var val = match.Value;
            return val.EndsWith("/>", StringComparison.Ordinal) ? val : val[..^1] + " />";
        });
    }

    private static string? TryExtractWithTolerantHtmlScan(string html, string fragment)
    {
        var matchIndex = FindAnchorTagStart(html, fragment, StringComparison.Ordinal);
        if (matchIndex < 0)
            matchIndex = FindAnchorTagStart(html, fragment, StringComparison.OrdinalIgnoreCase);
        if (matchIndex < 0)
            return null;

        var openTagEnd = html.IndexOf('>', matchIndex);
        if (openTagEnd < 0)
            return null;

        var tagNameMatch = OpenTagNameAtOffsetRegex().Match(html, matchIndex);
        if (!tagNameMatch.Success)
            return null;

        var tagName = tagNameMatch.Groups[1].Value;
        if (tagName.Equals("body", StringComparison.OrdinalIgnoreCase) ||
            tagName.Equals("html", StringComparison.OrdinalIgnoreCase))
        {
            return null;
        }

        var outer = ExtractBalancedElement(html, matchIndex, tagName);
        if (outer is null)
            return null;

        var innerText = StripTagsRegex().Replace(outer, string.Empty).Trim();
        if (InlineAnchorTags.Contains(tagName) || innerText.Length == 0)
        {
            var enclosing = FindEnclosingBlockElement(html, matchIndex);
            if (enclosing is not null)
                return enclosing;

            var nextPos = matchIndex + outer.Length;
            var following = FindFollowingBlockInRawHtml(html, nextPos);
            if (following is not null)
                return following;
        }

        return outer;
    }

    private static int FindAnchorTagStart(string html, string fragment, StringComparison comparison)
    {
        foreach (Match m in IdOrNameAttrRegex().Matches(html))
        {
            var attrName = m.Groups[1].Value;
            var value = m.Groups[2].Success ? m.Groups[2].Value : m.Groups[3].Value;
            if (!string.Equals(value.Trim(), fragment, comparison))
                continue;

            var tagStart = html.LastIndexOf('<', m.Index);
            if (tagStart < 0)
                continue;
            var tagCloseBefore = html.LastIndexOf('>', m.Index);
            if (tagCloseBefore > tagStart)
                continue;

            if (attrName.Equals("name", StringComparison.OrdinalIgnoreCase))
            {
                var tagMatch = OpenTagNameAtOffsetRegex().Match(html, tagStart);
                if (!tagMatch.Success || !tagMatch.Groups[1].Value.Equals("a", StringComparison.OrdinalIgnoreCase))
                    continue;
            }
            return tagStart;
        }
        return -1;
    }

    private static string? ExtractBalancedElement(string html, int startIndex, string tagName)
    {
        var openEnd = html.IndexOf('>', startIndex);
        if (openEnd < 0)
            return null;

        if ((openEnd > startIndex && html[openEnd - 1] == '/') || EpubPathUtils.VoidHtmlTags.Contains(tagName))
            return html[startIndex..(openEnd + 1)];

        var depth = 1;
        var pos = openEnd + 1;
        var maxEnd = Math.Min(html.Length, startIndex + MaxFragmentHtmlBytes);

        while (pos < maxEnd)
        {
            var nextLt = html.IndexOf('<', pos);
            if (nextLt < 0 || nextLt >= maxEnd)
                break;

            var nextGt = html.IndexOf('>', nextLt + 1);
            if (nextGt < 0 || nextGt >= maxEnd)
                break;

            var span = html.AsSpan(nextLt + 1, nextGt - nextLt - 1).Trim();
            if (span.Length > 0 && span[0] != '!' && span[0] != '?')
            {
                var isClosing = span[0] == '/';
                var nameSpan = isClosing ? span[1..].TrimStart() : span;
                var nameEnd = 0;
                while (nameEnd < nameSpan.Length && (char.IsLetterOrDigit(nameSpan[nameEnd]) || nameSpan[nameEnd] is ':' or '-' or '_'))
                    nameEnd++;
                var curName = nameSpan[..nameEnd];

                if (curName.Equals(tagName, StringComparison.OrdinalIgnoreCase))
                {
                    if (isClosing)
                    {
                        depth--;
                        if (depth == 0)
                            return html[startIndex..(nextGt + 1)];
                    }
                    else if (!span.EndsWith("/"))
                    {
                        depth++;
                    }
                }
            }
            pos = nextGt + 1;
        }

        return null;
    }

    private static string? FindEnclosingBlockElement(string html, int innerIndex)
    {
        var searchStart = Math.Max(0, innerIndex - 4096);
        var slice = html[searchStart..innerIndex];
        var stack = new Stack<(string Tag, int AbsIndex)>();

        foreach (Match m in SimpleTagTokenRegex().Matches(slice))
        {
            var isClose = m.Groups[1].Success;
            var tag = m.Groups[2].Value;
            var isSelfClosing = m.Groups[3].Success || EpubPathUtils.VoidHtmlTags.Contains(tag);
            if (isSelfClosing)
                continue;

            if (isClose)
            {
                while (stack.Count > 0)
                {
                    var top = stack.Pop();
                    if (top.Tag.Equals(tag, StringComparison.OrdinalIgnoreCase))
                        break;
                }
            }
            else
            {
                stack.Push((tag, searchStart + m.Index));
            }
        }

        string? broadFallback = null;
        while (stack.Count > 0)
        {
            var (tag, absIndex) = stack.Pop();
            if (tag.Equals("body", StringComparison.OrdinalIgnoreCase) ||
                tag.Equals("html", StringComparison.OrdinalIgnoreCase))
            {
                break;
            }
            if (TightBlockTags.Contains(tag))
            {
                var block = ExtractBalancedElement(html, absIndex, tag);
                if (block is not null && !string.IsNullOrWhiteSpace(StripTagsRegex().Replace(block, string.Empty)))
                    return block;
            }
            else if (broadFallback is null && BroadContainerTags.Contains(tag))
            {
                var block = ExtractBalancedElement(html, absIndex, tag);
                if (block is not null &&
                    Encoding.UTF8.GetByteCount(block) <= MaxFragmentHtmlBytes &&
                    !string.IsNullOrWhiteSpace(StripTagsRegex().Replace(block, string.Empty)))
                {
                    broadFallback = block;
                }
            }
        }
        return broadFallback;
    }

    private static string? FindFollowingBlockInRawHtml(string html, int startPos)
    {
        var limit = Math.Min(html.Length, startPos + 256);
        var pos = startPos;
        while (pos < limit)
        {
            var lt = html.IndexOf('<', pos);
            if (lt < 0 || lt >= limit)
                return null;
            var m = OpenTagNameAtOffsetRegex().Match(html, lt);
            if (m.Success)
            {
                var tag = m.Groups[1].Value;
                if (HeadingTags.Contains(tag))
                    return null;
                if (TightBlockTags.Contains(tag) || BroadContainerTags.Contains(tag))
                    return ExtractBalancedElement(html, lt, tag);
            }
            pos = lt + 1;
        }
        return null;
    }

    [GeneratedRegex(@"<!DOCTYPE\s+[^[>]*(?:\[[\s\S]*?\])?\s*>", RegexOptions.IgnoreCase)]
    private static partial Regex DoctypeRegex();

    [GeneratedRegex(@"<html\b([^>]*)>", RegexOptions.IgnoreCase)]
    private static partial Regex HtmlOpenTagRegex();

    [GeneratedRegex(@"<(?:meta|link|br|hr|img|col|wbr|input|area|base|param|source|track)\b(?![^>]*/>)[^>]*>", RegexOptions.IgnoreCase)]
    private static partial Regex Html5VoidTagRegex();

    [GeneratedRegex(@"\b(id|name)\s*=\s*(?:""([^""]+)""|'([^']+)')", RegexOptions.IgnoreCase)]
    private static partial Regex IdOrNameAttrRegex();

    [GeneratedRegex(@"\G<([a-zA-Z][a-zA-Z0-9:-]*)\b")]
    private static partial Regex OpenTagNameAtOffsetRegex();

    [GeneratedRegex(@"<(/)?([a-zA-Z][a-zA-Z0-9:-]*)\b[^>]*?(/)?>")]
    private static partial Regex SimpleTagTokenRegex();

    [GeneratedRegex(@"<[^>]+>")]
    private static partial Regex StripTagsRegex();
}
