using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Xml;
using System.Xml.Linq;
using MarkdownReader.Plugins.Abstractions;

namespace MarkdownReader.Plugins.Epub;

public static partial class EpubPathUtils
{
    public const int MaxXmlBytes = 4 * 1024 * 1024;
    public const int MaxChapterBytes = 16 * 1024 * 1024;
    public const int MaxImageBytes = 48 * 1024 * 1024;
    public const int MaxSingleFontBytes = 2 * 1024 * 1024;
    public const int MaxTotalFontBytes = 8 * 1024 * 1024;
    public const int MaxFontCount = 12;
    public const int MaxArchiveEntries = 50_000;
    public const long MaxXmlCharacters = 8 * 1024 * 1024;

    internal static readonly HashSet<string> VoidHtmlTags = new(StringComparer.OrdinalIgnoreCase)
    {
        "area", "base", "br", "col", "embed", "hr", "img", "input",
        "link", "meta", "param", "source", "track", "wbr"
    };

    private static readonly Encoding StrictUtf8 = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true);
    private static readonly Lazy<Encoding> Gb18030 = new(() =>
    {
        Encoding.RegisterProvider(CodePagesEncodingProvider.Instance);
        return Encoding.GetEncoding(54936);
    });

    private static readonly Dictionary<string, string> HtmlNamedEntities = new(StringComparer.Ordinal)
    {
        ["nbsp"] = "&#160;", ["copy"] = "&#169;", ["reg"] = "&#174;", ["trade"] = "&#8482;",
        ["mdash"] = "&#8212;", ["ndash"] = "&#8211;", ["hellip"] = "&#8230;",
        ["lsquo"] = "&#8216;", ["rsquo"] = "&#8217;", ["ldquo"] = "&#8220;", ["rdquo"] = "&#8221;",
        ["laquo"] = "&#171;", ["raquo"] = "&#187;", ["bull"] = "&#8226;", ["middot"] = "&#183;",
        ["sect"] = "&#167;", ["para"] = "&#182;", ["dagger"] = "&#8224;", ["Dagger"] = "&#8225;",
        ["deg"] = "&#176;", ["plusmn"] = "&#177;", ["times"] = "&#215;", ["divide"] = "&#247;",
        ["minus"] = "&#8722;", ["prime"] = "&#8242;", ["Prime"] = "&#8243;",
        ["larr"] = "&#8592;", ["uarr"] = "&#8593;", ["rarr"] = "&#8594;", ["darr"] = "&#8595;",
        ["harr"] = "&#8596;", ["ensp"] = "&#8194;", ["emsp"] = "&#8195;", ["thinsp"] = "&#8201;",
        ["zwnj"] = "&#8204;", ["zwj"] = "&#8205;", ["shy"] = "&#173;", ["euro"] = "&#8364;",
        ["pound"] = "&#163;", ["yen"] = "&#165;", ["cent"] = "&#162;",
        ["frac12"] = "&#189;", ["frac14"] = "&#188;", ["frac34"] = "&#190;",
        ["eacute"] = "&#233;", ["egrave"] = "&#232;", ["ecirc"] = "&#234;", ["euml"] = "&#235;",
        ["aacute"] = "&#225;", ["agrave"] = "&#224;", ["acirc"] = "&#226;", ["auml"] = "&#228;",
        ["oacute"] = "&#243;", ["ograve"] = "&#242;", ["ocirc"] = "&#244;", ["ouml"] = "&#246;",
        ["uacute"] = "&#250;", ["ugrave"] = "&#249;", ["ucirc"] = "&#251;", ["uuml"] = "&#252;",
        ["iacute"] = "&#237;", ["igrave"] = "&#236;", ["icirc"] = "&#238;", ["iuml"] = "&#239;",
        ["ccedil"] = "&#231;", ["ntilde"] = "&#241;", ["szlig"] = "&#223;",
        ["Eacute"] = "&#201;", ["Auml"] = "&#196;", ["Ouml"] = "&#214;", ["Uuml"] = "&#220;"
    };

    public static bool TryNormalizeArchivePath(string? rawPath, out string normalized)
    {
        normalized = string.Empty;
        if (string.IsNullOrWhiteSpace(rawPath))
            return false;

        var candidate = rawPath.Trim();
        if (candidate.IndexOf('\0') >= 0 || candidate.IndexOf(':') >= 0)
            return false;

        candidate = candidate.Replace('\\', '/');
        if (candidate.StartsWith('/'))
            return false;

        var stack = new List<string>();
        foreach (var rawSegment in candidate.Split('/', StringSplitOptions.RemoveEmptyEntries))
        {
            if (rawSegment == ".")
                continue;
            if (rawSegment == "..")
            {
                if (stack.Count == 0)
                    return false;
                stack.RemoveAt(stack.Count - 1);
                continue;
            }
            if (rawSegment.IndexOfAny([':', '\0']) >= 0)
                return false;
            stack.Add(rawSegment);
        }

        if (stack.Count == 0)
            return false;

        normalized = string.Join('/', stack);
        return true;
    }

    public static string? ResolveRelativePath(string baseDir, string? relativeHref)
    {
        if (string.IsNullOrWhiteSpace(relativeHref))
            return null;

        var href = relativeHref.Trim();
        var hashIndex = href.IndexOf('#');
        if (hashIndex >= 0)
            href = href[..hashIndex];
        var queryIndex = href.IndexOf('?');
        if (queryIndex >= 0)
            href = href[..queryIndex];
        if (string.IsNullOrWhiteSpace(href))
            return null;

        if (href.Contains("://", StringComparison.Ordinal) ||
            href.StartsWith("data:", StringComparison.OrdinalIgnoreCase) ||
            href.StartsWith("javascript:", StringComparison.OrdinalIgnoreCase) ||
            href.StartsWith("mailto:", StringComparison.OrdinalIgnoreCase) ||
            href.StartsWith("//", StringComparison.Ordinal))
        {
            return null;
        }

        var unescaped = SafeUnescape(href);
        if (unescaped.StartsWith('/'))
            return null;

        var combined = string.IsNullOrEmpty(baseDir) ? unescaped : $"{baseDir.TrimEnd('/')}/{unescaped}";
        return TryNormalizeArchivePath(combined, out var normalized) ? normalized : null;
    }

    public static (string? Path, string? Fragment) SplitHref(string baseDir, string? rawHref, string? currentDocumentPath = null)
    {
        if (string.IsNullOrWhiteSpace(rawHref))
            return (null, null);

        var trimmed = rawHref.Trim();
        var hashIndex = trimmed.IndexOf('#');
        var fragment = hashIndex >= 0 && hashIndex + 1 < trimmed.Length
            ? SafeUnescape(trimmed[(hashIndex + 1)..])
            : null;
        var pathPart = hashIndex >= 0 ? trimmed[..hashIndex] : trimmed;

        if (string.IsNullOrWhiteSpace(pathPart))
            return (currentDocumentPath, fragment);

        var resolved = ResolveRelativePath(baseDir, pathPart);
        return (resolved, fragment);
    }

    public static string GetArchiveDirectory(string archivePath)
    {
        var slash = archivePath.LastIndexOf('/');
        return slash > 0 ? archivePath[..slash] : string.Empty;
    }

    public static string SafeUnescape(string value)
    {
        try
        {
            return Uri.UnescapeDataString(value);
        }
        catch (UriFormatException)
        {
            return value;
        }
    }

    public static string DecodeTextBytes(byte[] bytes)
    {
        if (bytes.Length == 0)
            return string.Empty;

        // 1. BOM detection
        if (bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF)
            return Encoding.UTF8.GetString(bytes, 3, bytes.Length - 3);
        if (bytes.Length >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE)
            return Encoding.Unicode.GetString(bytes, 2, bytes.Length - 2);
        if (bytes.Length >= 2 && bytes[0] == 0xFE && bytes[1] == 0xFF)
            return Encoding.BigEndianUnicode.GetString(bytes, 2, bytes.Length - 2);

        // 2. Inspect ASCII header for <?xml encoding="..."?> or <meta charset="...">
        var probeLen = Math.Min(bytes.Length, 2048);
        var asciiProbe = Encoding.ASCII.GetString(bytes, 0, probeLen);
        var declared = ExtractDeclaredEncoding(asciiProbe);
        if (!string.IsNullOrWhiteSpace(declared) &&
            !declared.Equals("utf-8", StringComparison.OrdinalIgnoreCase) &&
            !declared.Equals("utf8", StringComparison.OrdinalIgnoreCase))
        {
            try
            {
                Encoding.RegisterProvider(CodePagesEncodingProvider.Instance);
                var enc = Encoding.GetEncoding(declared);
                return enc.GetString(bytes);
            }
            catch (ArgumentException)
            {
            }
        }

        // 3. Strict UTF-8
        try
        {
            return StrictUtf8.GetString(bytes);
        }
        catch (DecoderFallbackException)
        {
        }

        // 4. GB18030 fallback (covers GBK / GB2312 / CJK legacy Chinese EPUBs)
        try
        {
            return Gb18030.Value.GetString(bytes);
        }
        catch (Exception)
        {
            return Encoding.UTF8.GetString(bytes);
        }
    }

    public static XDocument ParseXmlSafe(byte[] bytes, string entryName)
    {
        var text = DecodeTextBytes(bytes);
        try
        {
            return LoadXmlString(text);
        }
        catch (XmlException)
        {
            var sanitized = ReplaceHtmlNamedEntities(text);
            try
            {
                return LoadXmlString(sanitized);
            }
            catch (XmlException ex)
            {
                throw new DocumentOpenException(
                    DocumentOpenErrorKind.CorruptArchive,
                    "电子书结构解析失败",
                    $"无法解析 {entryName}：{ex.Message}",
                    innerException: ex);
            }
        }
    }

    public static XDocument? TryParseXmlSafe(string text)
    {
        try
        {
            return LoadXmlString(text);
        }
        catch (XmlException)
        {
            try
            {
                return LoadXmlString(ReplaceHtmlNamedEntities(text));
            }
            catch (XmlException)
            {
                return null;
            }
        }
    }

    public static string ReplaceHtmlNamedEntities(string text) =>
        NamedEntityRegex().Replace(text, match =>
        {
            var name = match.Groups[1].Value;
            return HtmlNamedEntities.TryGetValue(name, out var numeric) ? numeric : match.Value;
        });

    private static XDocument LoadXmlString(string text)
    {
        var settings = new XmlReaderSettings
        {
            DtdProcessing = DtdProcessing.Ignore,
            XmlResolver = null,
            MaxCharactersInDocument = MaxXmlCharacters,
            CheckCharacters = false
        };
        using var stringReader = new StringReader(text);
        using var xmlReader = XmlReader.Create(stringReader, settings);
        return XDocument.Load(xmlReader, LoadOptions.None);
    }

    private static string? ExtractDeclaredEncoding(string asciiHead)
    {
        var xmlMatch = XmlEncodingRegex().Match(asciiHead);
        if (xmlMatch.Success)
            return xmlMatch.Groups[1].Value.Trim();

        var metaCharsetMatch = MetaCharsetRegex().Match(asciiHead);
        if (metaCharsetMatch.Success)
            return metaCharsetMatch.Groups[1].Value.Trim();

        var httpEquivMatch = HttpEquivCharsetRegex().Match(asciiHead);
        if (httpEquivMatch.Success)
            return httpEquivMatch.Groups[1].Value.Trim();

        return null;
    }

    [GeneratedRegex(@"<\?xml[^>]*?\bencoding\s*=\s*[""']([^""']+)[""']", RegexOptions.IgnoreCase)]
    private static partial Regex XmlEncodingRegex();

    [GeneratedRegex(@"<meta[^>]*?\bcharset\s*=\s*[""']?\s*([a-zA-Z0-9_\-]+)", RegexOptions.IgnoreCase)]
    private static partial Regex MetaCharsetRegex();

    [GeneratedRegex(@"<meta[^>]*?content\s*=\s*[""'][^""']*?charset\s*=\s*([a-zA-Z0-9_\-]+)", RegexOptions.IgnoreCase)]
    private static partial Regex HttpEquivCharsetRegex();

    [GeneratedRegex(@"&([a-zA-Z][a-zA-Z0-9]{1,12});")]
    private static partial Regex NamedEntityRegex();
}
