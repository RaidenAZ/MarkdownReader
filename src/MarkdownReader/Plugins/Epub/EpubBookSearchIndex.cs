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
    IReadOnlyList<EpubSearchChapterGroup> Groups);

public sealed class EpubBookSearchIndex
{
    public const int MaxTotalReturnedHits = 200;
    public const int MaxHitsPerChapter = 30;
    public const int MaxQueryLength = 128;
    private const int SnippetBeforeChars = 28;
    private const int SnippetAfterChars = 44;
    private const long MaxIndexedTotalChars = 32 * 1024 * 1024;

    private static readonly HashSet<string> SkipSubtreeTags = new(StringComparer.OrdinalIgnoreCase)
    {
        "head", "title", "script", "style", "rt", "rp", "noscript", "template",
        "iframe", "object", "embed", "applet", "form", "input", "button",
        "textarea", "select", "option", "optgroup", "canvas", "foreignobject",
        "audio", "video", "source", "track"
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
    private string?[]? chapterTexts;
    private long indexedChars;

    public EpubBookSearchIndex(EpubPackage package)
    {
        this.package = package;
        chapterTexts = new string?[package.Spine.Count];
    }

    public EpubBookSearchResult Search(string? rawQuery, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();

        var query = CollapseSnippetSpaces((rawQuery ?? string.Empty).Trim());
        if (query.Length == 0 || query.Length > MaxQueryLength)
            return new EpubBookSearchResult(query, 0, 0, false, Array.Empty<EpubSearchChapterGroup>());

        var cache = Volatile.Read(ref chapterTexts);
        if (cache is null)
            return new EpubBookSearchResult(query, 0, 0, false, Array.Empty<EpubSearchChapterGroup>());

        var groups = new List<EpubSearchChapterGroup>();
        var totalMatches = 0;
        var returnedMatches = 0;
        var truncated = false;

        for (var i = 0; i < package.Spine.Count; i++)
        {
            ct.ThrowIfCancellationRequested();

            var text = GetOrExtractChapterText(cache, i, ct);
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
            Truncated: truncated,
            Groups: groups);
    }

    public void Clear()
    {
        var cache = Interlocked.Exchange(ref chapterTexts, null);
        if (cache is not null)
            Array.Clear(cache);
        Interlocked.Exchange(ref indexedChars, 0);
    }

    private string GetOrExtractChapterText(string?[] cache, int spineIndex, CancellationToken ct)
    {
        var existing = Volatile.Read(ref cache[spineIndex]);
        if (existing is not null)
            return existing;

        byte[]? bytes;
        try
        {
            bytes = package.Store.TryReadEntryBytes(package.Spine[spineIndex].Href, EpubPathUtils.MaxChapterBytes, ct);
        }
        catch (Exception ex) when (ex is DocumentOpenException or InvalidDataException or IOException or UnauthorizedAccessException)
        {
            bytes = null;
        }

        var extracted = bytes is { Length: > 0 }
            ? ExtractSearchablePlainText(EpubPathUtils.DecodeTextBytes(bytes))
            : string.Empty;

        // Reserve memory budget accurately without double-counting concurrent misses
        if (Volatile.Read(ref indexedChars) + extracted.Length <= MaxIndexedTotalChars)
        {
            if (Interlocked.CompareExchange(ref cache[spineIndex], extracted, null) is null)
            {
                var after = Interlocked.Add(ref indexedChars, extracted.Length);
                if (after > MaxIndexedTotalChars)
                {
                    if (Interlocked.CompareExchange(ref cache[spineIndex], null, extracted) == extracted)
                        Interlocked.Add(ref indexedChars, -extracted.Length);
                }
            }
        }

        return extracted;
    }

    private static EpubSearchHit BuildHit(string text, int index, int length, int matchOrdinal)
    {
        var lineStart = text.LastIndexOf('\n', Math.Max(0, index - 1));
        lineStart = lineStart < 0 ? 0 : lineStart + 1;

        var lineEnd = text.IndexOf('\n', index + length);
        if (lineEnd < 0) lineEnd = text.Length;

        var beforeStart = Math.Max(lineStart, index - SnippetBeforeChars);
        var afterEnd = Math.Min(lineEnd, index + length + SnippetAfterChars);

        var rawBefore = text[beforeStart..index];
        var rawMatch = text[index..(index + length)];
        var rawAfter = text[(index + length)..afterEnd];

        var before = CollapseSnippetSpaces(rawBefore);
        var after = CollapseSnippetSpaces(rawAfter);

        if (beforeStart > lineStart)
            before = "…" + before.TrimStart();
        else
            before = before.TrimStart();

        if (afterEnd < lineEnd)
            after = after.TrimEnd() + "…";
        else
            after = after.TrimEnd();

        return new EpubSearchHit(matchOrdinal, before, rawMatch, after);
    }

    private static string CollapseSnippetSpaces(string raw)
    {
        if (raw.Length == 0)
            return string.Empty;

        var sb = new StringBuilder(raw.Length);
        var prevSpace = false;
        foreach (var ch in raw)
        {
            if (ch is '\r' or '\n' or '\t' or ' ')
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
        List<string>? skipStack = null;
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
                       (skipStack[^1].Equals("rt", StringComparison.OrdinalIgnoreCase) ||
                        skipStack[^1].Equals("rp", StringComparison.OrdinalIgnoreCase)))
                {
                    skipStack.RemoveAt(skipStack.Count - 1);
                }
            }

            // Close unclosed <head> if <body> starts
            if (skipStack is { Count: > 0 } && !isClosing && localTag.Equals("body", StringComparison.OrdinalIgnoreCase))
                skipStack.Clear();

            var attrSlice = nameEnd < inner.Length ? inner[nameEnd..] : ReadOnlySpan<char>.Empty;
            var isAriaHidden = !isClosing && !isSelfClosing && HasAriaHiddenAttribute(attrSlice);

            if (SkipSubtreeTags.Contains(localTag) || isAriaHidden ||
                (isClosing && skipStack is { Count: > 0 } && ContainsTag(skipStack, localTag)))
            {
                if (isClosing)
                {
                    if (skipStack is { Count: > 0 })
                    {
                        for (var k = skipStack.Count - 1; k >= 0; k--)
                        {
                            if (skipStack[k].Equals(localTag, StringComparison.OrdinalIgnoreCase))
                            {
                                skipStack.RemoveRange(k, skipStack.Count - k);
                                break;
                            }
                        }
                    }
                }
                else if (!isSelfClosing)
                {
                    skipStack ??= new List<string>(4);
                    // In HTML5 an opening <rt> or <rp> implicitly closes a sibling unclosed <rt>/<rp>
                    if ((localTag.Equals("rt", StringComparison.OrdinalIgnoreCase) || localTag.Equals("rp", StringComparison.OrdinalIgnoreCase)) &&
                        skipStack.Count > 0 &&
                        (skipStack[^1].Equals("rt", StringComparison.OrdinalIgnoreCase) || skipStack[^1].Equals("rp", StringComparison.OrdinalIgnoreCase)))
                    {
                        skipStack.RemoveAt(skipStack.Count - 1);
                    }
                    skipStack.Add(localTag);
                }
                continue;
            }

            if ((skipStack is null || skipStack.Count == 0) && BlockBoundaryTags.Contains(localTag))
            {
                if (sb.Length > 0 && sb[^1] != '\n')
                    sb.Append('\n');
            }
        }

        return sb.ToString();
    }

    private static bool ContainsTag(List<string> stack, string tag)
    {
        for (var i = stack.Count - 1; i >= 0; i--)
        {
            if (stack[i].Equals(tag, StringComparison.OrdinalIgnoreCase))
                return true;
        }
        return false;
    }

    private static bool HasAriaHiddenAttribute(ReadOnlySpan<char> attrs)
    {
        if (attrs.Length < 11)
            return false;
        var idx = attrs.IndexOf("aria-hidden", StringComparison.OrdinalIgnoreCase);
        if (idx < 0)
            return false;
        // Match JS TreeWalker selector [aria-hidden] (skip any element carrying aria-hidden attribute unless empty/false)
        var after = attrs[(idx + 11)..].TrimStart();
        if (after.Length == 0 || after[0] != '=')
            return true;
        var val = after[1..].TrimStart();
        if (val.Length > 0 && val[0] is '"' or '\'')
            val = val[1..];
        return !val.StartsWith("false", StringComparison.OrdinalIgnoreCase);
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
            if (!char.IsWhiteSpace(ch))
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
            if (ch is '\r' or '\n' or '\t' or ' ')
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
