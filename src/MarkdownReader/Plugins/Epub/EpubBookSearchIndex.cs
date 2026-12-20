using System.IO;
using System.Net;
using System.Text;
using MarkdownReader.Plugins.Abstractions;

namespace MarkdownReader.Plugins.Epub;

public sealed record EpubSearchHit(
    int MatchIndex,
    string Before,
    string Match,
    string After);

public sealed record EpubSearchChapterGroup(
    int SpineIndex,
    string Title,
    int TotalInChapter,
    IReadOnlyList<EpubSearchHit> Hits);

public sealed record EpubBookSearchResult(
    string Query,
    int TotalMatches,
    int ReturnedMatches,
    bool Truncated,
    IReadOnlyList<EpubSearchChapterGroup> Groups,
    bool QueryTooLong = false,
    int MaxQueryLength = EpubBookSearchIndex.MaxQueryLength);

public sealed class EpubBookSearchIndex
{
    public const int MaxTotalReturnedHits = 200;
    public const int MaxHitsPerChapter = 30;
    public const int MaxQueryLength = 128;
    public const long MaxIndexedTotalChars = 32L * 1024 * 1024;
    public const long MaxIndexedDecompressedBytes = 128L * 1024 * 1024;
    private const int SnippetBeforeChars = 28;
    private const int SnippetAfterChars = 44;

    private static readonly HashSet<string> SkipSubtreeTags = new(StringComparer.OrdinalIgnoreCase)
    {
        "head", "title", "script", "style", "rt", "rp", "noscript", "template",
        "iframe", "object", "embed", "applet", "form", "input", "button",
        "textarea", "select", "option", "optgroup", "canvas", "foreignobject",
        "audio", "video", "source", "track"
    };

    // Visible SVG elements (mirrors parser.js SVG_ALLOWED_TAGS minus non-rendered metadata/defs/title/desc)
    private static readonly HashSet<string> SvgVisibleAllowedTags = new(StringComparer.OrdinalIgnoreCase)
    {
        "svg", "g", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon",
        "text", "tspan", "clippath", "mask", "lineargradient", "radialgradient",
        "stop", "image", "use", "symbol", "pattern"
    };

    // Mirrors parser.js MATH_ALLOWED_TAGS (excludes annotation-xml and unknown subtrees)
    private static readonly HashSet<string> MathAllowedTags = new(StringComparer.OrdinalIgnoreCase)
    {
        "math", "mi", "mn", "mo", "ms", "mtext", "mspace", "mrow", "mfrac", "msqrt", "mroot",
        "mstyle", "merror", "mpadded", "mphantom", "msub", "msup", "msubsup", "munder", "mover",
        "munderover", "mmultiscripts", "mprescripts", "none", "mtable", "mtr", "mtd", "semantics",
        "annotation", "menclose"
    };

    private static readonly HashSet<string> BlockBoundaryTags = new(StringComparer.OrdinalIgnoreCase)
    {
        "p", "div", "li", "ul", "ol", "dl", "dt", "dd",
        "h1", "h2", "h3", "h4", "h5", "h6",
        "blockquote", "pre", "tr", "td", "th", "table", "thead", "tbody", "tfoot", "caption",
        "aside", "section", "article", "header", "footer", "nav", "figure", "figcaption",
        "hr", "br", "address", "main", "details", "summary"
    };

    private readonly EpubPackage package;
    private readonly long maxIndexedChars;
    private readonly long maxDecompressedBytes;
    private string?[]? chapterTexts;
    private long indexedChars;
    private long totalDecompressedBytes;
    private volatile bool indexTruncated;

    public EpubBookSearchIndex(
        EpubPackage package,
        long maxIndexedChars = MaxIndexedTotalChars,
        long maxDecompressedBytes = MaxIndexedDecompressedBytes)
    {
        this.package = package;
        this.maxIndexedChars = Math.Max(1, maxIndexedChars);
        this.maxDecompressedBytes = Math.Max(1, maxDecompressedBytes);
        chapterTexts = new string?[package.Spine.Count];
    }

    public bool IsIndexTruncated => indexTruncated;

    public EpubBookSearchResult Search(string? rawQuery, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();

        var query = CollapseSnippetSpaces((rawQuery ?? string.Empty).Trim());
        if (query.Length == 0)
            return new EpubBookSearchResult(query, 0, 0, false, Array.Empty<EpubSearchChapterGroup>());
        if (query.Length > MaxQueryLength)
            return new EpubBookSearchResult(query, 0, 0, false, Array.Empty<EpubSearchChapterGroup>(), QueryTooLong: true, MaxQueryLength: MaxQueryLength);

        var cache = Volatile.Read(ref chapterTexts);
        if (cache is null)
            return new EpubBookSearchResult(query, 0, 0, false, Array.Empty<EpubSearchChapterGroup>());

        var groups = new List<EpubSearchChapterGroup>();
        var totalMatches = 0;
        var returnedMatches = 0;
        var truncated = indexTruncated;

        using var batch = package.Store.OpenBatchReadScope();

        for (var i = 0; i < package.Spine.Count; i++)
        {
            ct.ThrowIfCancellationRequested();

            var text = GetOrExtractChapterText(cache, batch, i, ct);
            if (indexTruncated)
                truncated = true;
            if (text.Length == 0)
                continue;

            var pos = 0;
            var chapterTotal = 0;
            List<EpubSearchHit>? hits = null;

            while (pos < text.Length)
            {
                var found = text.IndexOf(query, pos, StringComparison.OrdinalIgnoreCase);
                if (found < 0)
                    break;

                var matchOrdinal = chapterTotal++;
                totalMatches++;

                if (returnedMatches < MaxTotalReturnedHits && (hits?.Count ?? 0) < MaxHitsPerChapter)
                {
                    hits ??= new List<EpubSearchHit>();
                    hits.Add(BuildHit(text, found, query.Length, matchOrdinal));
                    returnedMatches++;
                }
                else
                {
                    truncated = true;
                }

                pos = found + Math.Max(1, query.Length);
            }

            if (hits is { Count: > 0 })
            {
                groups.Add(new EpubSearchChapterGroup(
                    SpineIndex: i,
                    Title: package.GetSpineTitle(i),
                    TotalInChapter: chapterTotal,
                    Hits: hits));
            }
        }

        return new EpubBookSearchResult(
            Query: query,
            TotalMatches: totalMatches,
            ReturnedMatches: returnedMatches,
            Truncated: truncated || indexTruncated,
            Groups: groups);
    }

    public void Clear()
    {
        var cache = Interlocked.Exchange(ref chapterTexts, null);
        if (cache is not null)
            Array.Clear(cache);
        Interlocked.Exchange(ref indexedChars, 0);
        Interlocked.Exchange(ref totalDecompressedBytes, 0);
        indexTruncated = false;
    }

    private string GetOrExtractChapterText(
        string?[] cache,
        EpubArchiveStore.BatchReadScope batch,
        int spineIndex,
        CancellationToken ct)
    {
        var existing = Volatile.Read(ref cache[spineIndex]);
        if (existing is not null)
            return existing;

        // Once the cumulative index budget is exhausted, never re-decompress uncached tail chapters on warm searches
        if (indexTruncated)
            return string.Empty;

        var spineItem = package.Spine[spineIndex];
        if (!IsSearchableSpineItem(spineItem))
        {
            Interlocked.CompareExchange(ref cache[spineIndex], string.Empty, null);
            return string.Empty;
        }

        var remainingDecompress = maxDecompressedBytes - Volatile.Read(ref totalDecompressedBytes);
        var remainingChars = maxIndexedChars - Volatile.Read(ref indexedChars);
        if (remainingDecompress <= 0 || remainingChars <= 0)
        {
            indexTruncated = true;
            return string.Empty;
        }

        var chapterReadCap = (int)Math.Min(EpubPathUtils.MaxChapterBytes, remainingDecompress);
        byte[]? bytes;
        try
        {
            bytes = batch.TryReadEntryBytes(spineItem.Href, chapterReadCap, ct);
        }
        catch (DocumentOpenException ex) when (ex.Kind == DocumentOpenErrorKind.SizeLimitExceeded)
        {
            if (chapterReadCap < EpubPathUtils.MaxChapterBytes)
            {
                // Hit cumulative decompression budget across chapters (anti-ZIP-bomb protection)
                indexTruncated = true;
                return string.Empty;
            }
            // Single oversized chapter (> MaxChapterBytes): cache empty and continue with remaining chapters
            Interlocked.CompareExchange(ref cache[spineIndex], string.Empty, null);
            return string.Empty;
        }
        catch (Exception ex) when (ex is DocumentOpenException or InvalidDataException or IOException or UnauthorizedAccessException)
        {
            bytes = null;
        }

        if (bytes is null || bytes.Length == 0)
        {
            Interlocked.CompareExchange(ref cache[spineIndex], string.Empty, null);
            return string.Empty;
        }

        var afterDecompress = Interlocked.Add(ref totalDecompressedBytes, bytes.Length);
        if (afterDecompress > maxDecompressedBytes)
        {
            indexTruncated = true;
            return string.Empty;
        }

        var extracted = ExtractSearchablePlainText(EpubPathUtils.DecodeTextBytes(bytes));

        // Reserve memory budget accurately without double-counting concurrent misses
        if (Volatile.Read(ref indexedChars) + extracted.Length <= maxIndexedChars)
        {
            if (Interlocked.CompareExchange(ref cache[spineIndex], extracted, null) is null)
            {
                var after = Interlocked.Add(ref indexedChars, extracted.Length);
                if (after > maxIndexedChars)
                {
                    if (Interlocked.CompareExchange(ref cache[spineIndex], null, extracted) == extracted)
                        Interlocked.Add(ref indexedChars, -extracted.Length);
                    indexTruncated = true;
                    return string.Empty;
                }
            }
            return extracted;
        }

        indexTruncated = true;
        return string.Empty;
    }

    private static bool IsSearchableSpineItem(EpubSpineItem item)
    {
        var mediaType = (item.MediaType ?? string.Empty).Trim();
        if (mediaType.Length > 0)
        {
            if (mediaType.Equals("application/xhtml+xml", StringComparison.OrdinalIgnoreCase) ||
                mediaType.Equals("text/html", StringComparison.OrdinalIgnoreCase) ||
                mediaType.Equals("application/xml", StringComparison.OrdinalIgnoreCase) ||
                mediaType.Equals("text/xml", StringComparison.OrdinalIgnoreCase) ||
                mediaType.Equals("text/plain", StringComparison.OrdinalIgnoreCase) ||
                mediaType.Equals("image/svg+xml", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
            if (mediaType.StartsWith("image/", StringComparison.OrdinalIgnoreCase) ||
                mediaType.StartsWith("audio/", StringComparison.OrdinalIgnoreCase) ||
                mediaType.StartsWith("video/", StringComparison.OrdinalIgnoreCase) ||
                mediaType.StartsWith("font/", StringComparison.OrdinalIgnoreCase) ||
                mediaType.Equals("application/pdf", StringComparison.OrdinalIgnoreCase) ||
                mediaType.Equals("application/octet-stream", StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }
            return mediaType.EndsWith("+xml", StringComparison.OrdinalIgnoreCase) ||
                   mediaType.StartsWith("text/", StringComparison.OrdinalIgnoreCase);
        }

        var ext = Path.GetExtension(item.Href ?? string.Empty);
        return ext.Equals(".xhtml", StringComparison.OrdinalIgnoreCase) ||
               ext.Equals(".html", StringComparison.OrdinalIgnoreCase) ||
               ext.Equals(".htm", StringComparison.OrdinalIgnoreCase) ||
               ext.Equals(".xml", StringComparison.OrdinalIgnoreCase) ||
               ext.Equals(".txt", StringComparison.OrdinalIgnoreCase) ||
               ext.Equals(".svg", StringComparison.OrdinalIgnoreCase);
    }

    private static EpubSearchHit BuildHit(string text, int index, int length, int matchOrdinal)
    {
        // O(1) bounded window scan instead of scanning entire paragraphs for '\n'
        var rawBeforeStart = Math.Max(0, index - SnippetBeforeChars);
        var beforeLen = index - rawBeforeStart;
        var prevNl = beforeLen > 0 ? text.LastIndexOf('\n', index - 1, beforeLen) : -1;
        int beforeStart;
        bool prependEllipsis;
        if (prevNl >= 0)
        {
            beforeStart = prevNl + 1;
            prependEllipsis = false;
        }
        else
        {
            beforeStart = rawBeforeStart;
            prependEllipsis = rawBeforeStart > 0 && text[rawBeforeStart - 1] != '\n';
        }

        var afterStart = index + length;
        var rawAfterEnd = Math.Min(text.Length, afterStart + SnippetAfterChars);
        var afterLen = rawAfterEnd - afterStart;
        var nextNl = afterLen > 0 ? text.IndexOf('\n', afterStart, afterLen) : -1;
        int afterEnd;
        bool appendEllipsis;
        if (nextNl >= 0)
        {
            afterEnd = nextNl;
            appendEllipsis = false;
        }
        else
        {
            afterEnd = rawAfterEnd;
            appendEllipsis = rawAfterEnd < text.Length && text[rawAfterEnd] != '\n';
        }

        var rawBefore = text[beforeStart..index];
        var rawMatch = text[index..afterStart];
        var rawAfter = text[afterStart..afterEnd];

        var before = CollapseSnippetSpaces(rawBefore);
        var after = CollapseSnippetSpaces(rawAfter);

        before = prependEllipsis ? "…" + before.TrimStart() : before.TrimStart();
        after = appendEllipsis ? after.TrimEnd() + "…" : after.TrimEnd();

        return new EpubSearchHit(matchOrdinal, before, rawMatch, after);
    }

    private static bool IsCollapsibleWhitespace(char ch) =>
        ch is ' ' or '\t' or '\r' or '\n' or '\v' or '\f'
            or '\u0085' or '\u00A0' or '\u1680'
            or '\u2028' or '\u2029' or '\u202F' or '\u205F' or '\u3000' or '\uFEFF'
        || (ch >= '\u2000' && ch <= '\u200A');

    private static bool IsAsciiLetter(char ch) =>
        (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z');

    private static bool IsHtmlTagOpenStart(ReadOnlySpan<char> span, int afterLt)
    {
        if (afterLt >= span.Length)
            return false;
        var next = span[afterLt];
        if (IsAsciiLetter(next) || next is '!' or '?')
            return true;
        if (next == '/' && afterLt + 1 < span.Length && IsAsciiLetter(span[afterLt + 1]))
            return true;
        return false;
    }

    private static string CollapseSnippetSpaces(string raw)
    {
        if (raw.Length == 0)
            return string.Empty;

        var sb = new StringBuilder(raw.Length);
        var prevSpace = false;
        foreach (var ch in raw)
        {
            if (IsCollapsibleWhitespace(ch))
            {
                if (!prevSpace)
                {
                    sb.Append(' ');
                    prevSpace = true;
                }
            }
            else
            {
                sb.Append(ch);
                prevSpace = false;
            }
        }
        return sb.ToString();
    }

    public static string ExtractSearchablePlainText(string html)
    {
        if (string.IsNullOrEmpty(html))
            return string.Empty;

        var span = html.AsSpan();
        var sb = new StringBuilder(Math.Min(html.Length / 2 + 64, 65536));
        List<(string Tag, int Depth)>? skipStack = null;
        var svgDepth = 0;
        var mathDepth = 0;
        var pos = 0;
        var len = span.Length;

        while (pos < len)
        {
            var lt = span[pos..].IndexOf('<');
            var textEnd = lt < 0 ? len : pos + lt;

            if (textEnd > pos && (skipStack is null || skipStack.Count == 0))
                AppendDecodedText(sb, span[pos..textEnd]);

            if (lt < 0)
                break;

            pos = textEnd;

            // HTML5 tag-open rule: bare '<' not followed by [a-zA-Z], '/[a-zA-Z]', '!', or '?' is literal text
            if (!IsHtmlTagOpenStart(span, pos + 1))
            {
                if (skipStack is null || skipStack.Count == 0)
                    AppendRawText(sb, "<");
                pos++;
                continue;
            }

            // Comment <!-- ... -->
            if (pos + 3 < len && span[pos + 1] == '!' && span[pos + 2] == '-' && span[pos + 3] == '-')
            {
                var commentEnd = span[(pos + 4)..].IndexOf("-->", StringComparison.Ordinal);
                pos = commentEnd < 0 ? len : pos + 4 + commentEnd + 3;
                continue;
            }

            // Processing instruction or DOCTYPE (including internal DTD subset [...]) or CDATA
            if (pos + 1 < len && (span[pos + 1] == '?' || span[pos + 1] == '!'))
            {
                if (pos + 8 < len && span.Slice(pos, 9).Equals("<![CDATA[", StringComparison.OrdinalIgnoreCase))
                {
                    var cdataEnd = span[(pos + 9)..].IndexOf("]]>", StringComparison.Ordinal);
                    if (cdataEnd < 0)
                    {
                        if (skipStack is null || skipStack.Count == 0)
                            AppendRawText(sb, span[(pos + 9)..]);
                        break;
                    }
                    if (skipStack is null || skipStack.Count == 0)
                        AppendRawText(sb, span.Slice(pos + 9, cdataEnd));
                    pos = pos + 9 + cdataEnd + 3;
                    continue;
                }
                var declEnd = FindDeclarationClose(span, pos + 2);
                pos = declEnd < 0 ? len : declEnd + 1;
                continue;
            }

            var tagEnd = FindTagClose(span, pos + 1);
            if (tagEnd < 0)
                break;

            var inner = span[(pos + 1)..tagEnd].Trim();
            pos = tagEnd + 1;

            if (inner.Length == 0)
                continue;

            var isClosing = inner[0] == '/';
            var nameStart = isClosing ? 1 : 0;
            while (nameStart < inner.Length && char.IsWhiteSpace(inner[nameStart]))
                nameStart++;

            var nameEnd = nameStart;
            while (nameEnd < inner.Length && (char.IsLetterOrDigit(inner[nameEnd]) || inner[nameEnd] is ':' or '-' or '_'))
                nameEnd++;

            if (nameEnd <= nameStart)
                continue;

            var fullTagName = inner[nameStart..nameEnd];
            var colonIdx = fullTagName.IndexOf(':');
            var localTag = (colonIdx >= 0 ? fullTagName[(colonIdx + 1)..] : fullTagName).ToString();
            var isSelfClosing = !isClosing && (inner[^1] == '/' || EpubPathUtils.VoidHtmlTags.Contains(localTag));

            // Raw-text elements (<script> / <style>) can contain '<' inside JS/CSS, so fast-forward to closing tag
            if (!isClosing && !isSelfClosing &&
                (localTag.Equals("script", StringComparison.OrdinalIgnoreCase) ||
                 localTag.Equals("style", StringComparison.OrdinalIgnoreCase)))
            {
                var closeNeedle = localTag.Equals("script", StringComparison.OrdinalIgnoreCase) ? "</script" : "</style";
                var closeIdx = span[pos..].IndexOf(closeNeedle, StringComparison.OrdinalIgnoreCase);
                if (closeIdx < 0)
                    break;
                var afterClose = FindTagClose(span, pos + closeIdx + closeNeedle.Length);
                pos = afterClose < 0 ? len : afterClose + 1;
                continue;
            }

            // Close unclosed <rt>/<rp> if HTML5 omits </rt> before </ruby>, <rb>, or <rtc>
            if (skipStack is { Count: > 0 } &&
                ((isClosing && localTag.Equals("ruby", StringComparison.OrdinalIgnoreCase)) ||
                 (!isClosing && (localTag.Equals("rb", StringComparison.OrdinalIgnoreCase) || localTag.Equals("rtc", StringComparison.OrdinalIgnoreCase)))))
            {
                while (skipStack.Count > 0 &&
                       (skipStack[^1].Tag.Equals("rt", StringComparison.OrdinalIgnoreCase) ||
                        skipStack[^1].Tag.Equals("rp", StringComparison.OrdinalIgnoreCase)))
                {
                    skipStack.RemoveAt(skipStack.Count - 1);
                }
            }

            // Close unclosed <head> if <body> starts
            if (skipStack is { Count: > 0 } && !isClosing && localTag.Equals("body", StringComparison.OrdinalIgnoreCase))
                skipStack.Clear();

            var attrSlice = nameEnd < inner.Length ? inner[nameEnd..] : ReadOnlySpan<char>.Empty;
            var isAriaHidden = !isClosing && !isSelfClosing && HasAriaHiddenAttribute(attrSlice);

            var isNamespaceSkipped = false;
            if ((skipStack is null || skipStack.Count == 0) && !isClosing && !isSelfClosing)
            {
                if (svgDepth > 0 && !SvgVisibleAllowedTags.Contains(localTag))
                    isNamespaceSkipped = true;
                else if (mathDepth > 0 && !MathAllowedTags.Contains(localTag))
                    isNamespaceSkipped = true;
            }

            var startsSkipSubtree = !isClosing && !isSelfClosing &&
                (SkipSubtreeTags.Contains(localTag) || isAriaHidden || isNamespaceSkipped);

            if (startsSkipSubtree)
            {
                if ((skipStack is null || skipStack.Count == 0) && BlockBoundaryTags.Contains(localTag))
                {
                    if (sb.Length > 0 && sb[^1] != '\n')
                        sb.Append('\n');
                }
                skipStack ??= new List<(string Tag, int Depth)>(4);
                // In HTML5 an opening <rt> or <rp> implicitly closes a sibling unclosed <rt>/<rp>
                if ((localTag.Equals("rt", StringComparison.OrdinalIgnoreCase) || localTag.Equals("rp", StringComparison.OrdinalIgnoreCase)) &&
                    skipStack.Count > 0 &&
                    (skipStack[^1].Tag.Equals("rt", StringComparison.OrdinalIgnoreCase) || skipStack[^1].Tag.Equals("rp", StringComparison.OrdinalIgnoreCase)))
                {
                    skipStack.RemoveAt(skipStack.Count - 1);
                }
                skipStack.Add((localTag, 1));
                continue;
            }

            if (skipStack is { Count: > 0 })
            {
                if (isClosing)
                {
                    for (var k = skipStack.Count - 1; k >= 0; k--)
                    {
                        if (skipStack[k].Tag.Equals(localTag, StringComparison.OrdinalIgnoreCase))
                        {
                            if (skipStack[k].Depth > 1)
                            {
                                skipStack[k] = (skipStack[k].Tag, skipStack[k].Depth - 1);
                            }
                            else
                            {
                                skipStack.RemoveRange(k, skipStack.Count - k);
                                if (skipStack.Count == 0 && BlockBoundaryTags.Contains(localTag) && sb.Length > 0 && sb[^1] != '\n')
                                    sb.Append('\n');
                            }
                            break;
                        }
                    }
                }
                else if (!isSelfClosing)
                {
                    // Track same-tag nesting inside a skipped container (e.g. <div aria-hidden="true"><div>...</div>still hidden</div>)
                    for (var k = skipStack.Count - 1; k >= 0; k--)
                    {
                        if (skipStack[k].Tag.Equals(localTag, StringComparison.OrdinalIgnoreCase))
                        {
                            skipStack[k] = (skipStack[k].Tag, skipStack[k].Depth + 1);
                            break;
                        }
                    }
                }
                continue;
            }

            // Track SVG & MathML namespaces outside skipped subtrees
            if (localTag.Equals("svg", StringComparison.OrdinalIgnoreCase))
            {
                if (isClosing) { if (svgDepth > 0) svgDepth--; }
                else if (!isSelfClosing) svgDepth++;
            }
            else if (localTag.Equals("math", StringComparison.OrdinalIgnoreCase))
            {
                if (isClosing) { if (mathDepth > 0) mathDepth--; }
                else if (!isSelfClosing) mathDepth++;
            }

            if (BlockBoundaryTags.Contains(localTag))
            {
                if (sb.Length > 0 && sb[^1] != '\n')
                    sb.Append('\n');
            }
        }

        return sb.ToString();
    }

    /// <summary>
    /// Quote-aware attribute scanner checking for an exact `aria-hidden` attribute (not `data-aria-hidden` or inside values)
    /// whose value is not `"false"`.
    /// </summary>
    private static bool HasAriaHiddenAttribute(ReadOnlySpan<char> attrs)
    {
        var i = 0;
        var len = attrs.Length;
        while (i < len)
        {
            while (i < len && (char.IsWhiteSpace(attrs[i]) || attrs[i] == '/'))
                i++;
            if (i >= len)
                break;

            var nameStart = i;
            while (i < len && !char.IsWhiteSpace(attrs[i]) && attrs[i] != '=' && attrs[i] != '/')
                i++;
            var name = attrs[nameStart..i];

            while (i < len && char.IsWhiteSpace(attrs[i]))
                i++;

            var hasValue = false;
            var val = ReadOnlySpan<char>.Empty;
            if (i < len && attrs[i] == '=')
            {
                hasValue = true;
                i++;
                while (i < len && char.IsWhiteSpace(attrs[i]))
                    i++;
                if (i < len && attrs[i] is '"' or '\'')
                {
                    var quote = attrs[i++];
                    var valStart = i;
                    while (i < len && attrs[i] != quote)
                        i++;
                    val = attrs[valStart..i];
                    if (i < len && attrs[i] == quote)
                        i++;
                }
                else
                {
                    var valStart = i;
                    while (i < len && !char.IsWhiteSpace(attrs[i]) && attrs[i] != '/')
                        i++;
                    val = attrs[valStart..i];
                }
            }

            if (name.Equals("aria-hidden", StringComparison.OrdinalIgnoreCase))
            {
                if (!hasValue)
                    return true;
                return !val.Trim().Equals("false", StringComparison.OrdinalIgnoreCase);
            }
        }
        return false;
    }

    private static int FindDeclarationClose(ReadOnlySpan<char> span, int start)
    {
        var quote = '\0';
        var bracketDepth = 0;
        for (var i = start; i < span.Length; i++)
        {
            var ch = span[i];
            if (quote != '\0')
            {
                if (ch == quote) quote = '\0';
                continue;
            }
            if (ch is '"' or '\'')
                quote = ch;
            else if (ch == '[')
                bracketDepth++;
            else if (ch == ']' && bracketDepth > 0)
                bracketDepth--;
            else if (ch == '>' && bracketDepth == 0)
                return i;
        }
        return -1;
    }

    private static int FindTagClose(ReadOnlySpan<char> span, int start)
    {
        var quote = '\0';
        for (var i = start; i < span.Length; i++)
        {
            var ch = span[i];
            if (quote != '\0')
            {
                if (ch == quote) quote = '\0';
                continue;
            }
            if (ch is '"' or '\'')
                quote = ch;
            else if (ch == '>')
                return i;
        }
        return -1;
    }

    private static void AppendDecodedText(StringBuilder sb, ReadOnlySpan<char> slice)
    {
        if (slice.IndexOf('&') >= 0)
        {
            var decoded = WebUtility.HtmlDecode(slice.ToString());
            AppendRawText(sb, decoded.AsSpan());
            return;
        }
        AppendRawText(sb, slice);
    }

    private static void AppendRawText(StringBuilder sb, ReadOnlySpan<char> slice)
    {
        var hasNonWs = false;
        foreach (var ch in slice)
        {
            if (!IsCollapsibleWhitespace(ch))
            {
                hasNonWs = true;
                break;
            }
        }

        if (!hasNonWs)
        {
            if (slice.Length > 0 && sb.Length > 0 && sb[^1] != '\n' && sb[^1] != ' ')
                sb.Append(' ');
            return;
        }

        for (var i = 0; i < slice.Length; i++)
        {
            var ch = slice[i];
            if (IsCollapsibleWhitespace(ch))
            {
                if (sb.Length > 0 && sb[^1] != '\n' && sb[^1] != ' ')
                    sb.Append(' ');
            }
            else
            {
                sb.Append(ch);
            }
        }
    }
}
