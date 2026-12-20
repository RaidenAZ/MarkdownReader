using System.Security.Cryptography;
using System.Text;
using System.Xml.Linq;
using MarkdownReader.Plugins.Abstractions;

namespace MarkdownReader.Plugins.Epub;

public enum EpubFontObfuscationAlgorithm
{
    None,
    Idpf,
    Adobe
}

public sealed record EpubEncryptionAnalysis(
    bool HasRealDrm,
    string? DrmReason,
    IReadOnlyDictionary<string, EpubFontObfuscationAlgorithm> ObfuscatedFonts);

public static class EpubFontObfuscation
{
    public const string IdpfAlgorithmUri = "http://www.idpf.org/2008/embedding";
    public const string AdobeAlgorithmUri = "http://ns.adobe.com/pdf/enc#RC";

    public static EpubEncryptionAnalysis Analyze(
        EpubArchiveStore store,
        IReadOnlyCollection<string> spineHrefs,
        IReadOnlyDictionary<string, EpubManifestItem> manifestByHref,
        CancellationToken ct = default)
    {
        var obfuscated = new Dictionary<string, EpubFontObfuscationAlgorithm>(StringComparer.OrdinalIgnoreCase);

        if (store.ContainsEntry("META-INF/license.lcpl"))
            return new EpubEncryptionAnalysis(true, "检测到 Readium LCP DRM 加密授权（META-INF/license.lcpl）", obfuscated);

        if (store.ContainsEntry("META-INF/sinf.xml"))
            return new EpubEncryptionAnalysis(true, "检测到 Apple FairPlay DRM 加密（META-INF/sinf.xml）", obfuscated);

        var encBytes = store.TryReadEntryBytes("META-INF/encryption.xml", EpubPathUtils.MaxXmlBytes, ct);
        if (encBytes is null)
            return new EpubEncryptionAnalysis(false, null, obfuscated);

        XDocument doc;
        try
        {
            doc = EpubPathUtils.ParseXmlSafe(encBytes, "META-INF/encryption.xml");
        }
        catch (DocumentOpenException)
        {
            // Malformed encryption.xml cannot be safely trusted as DRM-free
            return new EpubEncryptionAnalysis(true, "无法解析加密声明文件 META-INF/encryption.xml", obfuscated);
        }

        var spineSet = new HashSet<string>(spineHrefs, StringComparer.OrdinalIgnoreCase);
        foreach (var encData in doc.Descendants().Where(e => EpubPackage.IsLocalName(e, "EncryptedData")))
        {
            var methodEl = encData.Descendants().FirstOrDefault(e => EpubPackage.IsLocalName(e, "EncryptionMethod"));
            var algorithm = EpubPackage.Attr(methodEl, "Algorithm")?.Trim() ?? string.Empty;

            var cipherRefEl = encData.Descendants().FirstOrDefault(e => EpubPackage.IsLocalName(e, "CipherReference"));
            var rawUri = EpubPackage.Attr(cipherRefEl, "URI")?.Trim();
            var normalizedUri = string.IsNullOrWhiteSpace(rawUri)
                ? null
                : (EpubPathUtils.TryNormalizeArchivePath(EpubPathUtils.SafeUnescape(rawUri), out var norm) ? norm : null);

            if (normalizedUri is not null && spineSet.Contains(normalizedUri))
            {
                return new EpubEncryptionAnalysis(true, $"正文内容 {normalizedUri} 受 DRM 加密保护", obfuscated);
            }

            if (string.Equals(algorithm, IdpfAlgorithmUri, StringComparison.OrdinalIgnoreCase))
            {
                if (normalizedUri is not null && IsLikelyFont(normalizedUri, manifestByHref))
                {
                    obfuscated[normalizedUri] = EpubFontObfuscationAlgorithm.Idpf;
                    continue;
                }
                return new EpubEncryptionAnalysis(true, $"非字体资源使用加密算法：{normalizedUri ?? "未知条目"}", obfuscated);
            }

            if (string.Equals(algorithm, AdobeAlgorithmUri, StringComparison.OrdinalIgnoreCase))
            {
                if (normalizedUri is not null && IsLikelyFont(normalizedUri, manifestByHref))
                {
                    obfuscated[normalizedUri] = EpubFontObfuscationAlgorithm.Adobe;
                    continue;
                }
                return new EpubEncryptionAnalysis(true, $"非字体资源使用 Adobe 加密：{normalizedUri ?? "未知条目"}", obfuscated);
            }

            // Any other algorithm (e.g., AES-128-CBC, RSA, etc.) is real DRM
            return new EpubEncryptionAnalysis(true, $"受加密保护（算法：{(string.IsNullOrEmpty(algorithm) ? "未知" : algorithm)}）", obfuscated);
        }

        return new EpubEncryptionAnalysis(false, null, obfuscated);
    }

    public static byte[] Deobfuscate(byte[] rawBytes, EpubFontObfuscationAlgorithm algorithm, string? uniqueIdentifier)
    {
        if (algorithm == EpubFontObfuscationAlgorithm.None || string.IsNullOrWhiteSpace(uniqueIdentifier) || rawBytes.Length == 0)
            return rawBytes;

        byte[]? key = algorithm switch
        {
            EpubFontObfuscationAlgorithm.Idpf => BuildIdpfKey(uniqueIdentifier),
            EpubFontObfuscationAlgorithm.Adobe => BuildAdobeKey(uniqueIdentifier),
            _ => null
        };
        if (key is null || key.Length == 0)
            return rawBytes;

        var prefixLen = algorithm == EpubFontObfuscationAlgorithm.Idpf ? 1040 : 1024;
        var limit = Math.Min(prefixLen, rawBytes.Length);
        var output = (byte[])rawBytes.Clone();
        for (var i = 0; i < limit; i++)
            output[i] = (byte)(output[i] ^ key[i % key.Length]);
        return output;
    }

    public static bool HasValidFontMagicBytes(ReadOnlySpan<byte> bytes)
    {
        if (bytes.Length < 4)
            return false;

        // TrueType: 00 01 00 00
        if (bytes[0] == 0x00 && bytes[1] == 0x01 && bytes[2] == 0x00 && bytes[3] == 0x00)
            return true;
        // OpenType CFF: 'OTTO'
        if (bytes[0] == (byte)'O' && bytes[1] == (byte)'T' && bytes[2] == (byte)'T' && bytes[3] == (byte)'O')
            return true;
        // WOFF: 'wOFF'
        if (bytes[0] == (byte)'w' && bytes[1] == (byte)'O' && bytes[2] == (byte)'F' && bytes[3] == (byte)'F')
            return true;
        // WOFF2: 'wOF2'
        if (bytes[0] == (byte)'w' && bytes[1] == (byte)'O' && bytes[2] == (byte)'F' && bytes[3] == (byte)'2')
            return true;
        // TrueType Collection: 'ttcf'
        if (bytes[0] == (byte)'t' && bytes[1] == (byte)'t' && bytes[2] == (byte)'c' && bytes[3] == (byte)'f')
            return true;
        // Apple TrueType: 'true'
        if (bytes[0] == (byte)'t' && bytes[1] == (byte)'r' && bytes[2] == (byte)'u' && bytes[3] == (byte)'e')
            return true;

        return false;
    }

    private static byte[] BuildIdpfKey(string uniqueIdentifier)
    {
        // Per EPUB 3.3 §6.3: remove all ASCII whitespace characters (0x20, 0x09, 0x0D, 0x0A) before SHA-1
        var sb = new StringBuilder(uniqueIdentifier.Length);
        foreach (var ch in uniqueIdentifier)
        {
            if (ch is not (' ' or '\t' or '\r' or '\n'))
                sb.Append(ch);
        }
        return SHA1.HashData(Encoding.UTF8.GetBytes(sb.ToString()));
    }

    private static byte[]? BuildAdobeKey(string uniqueIdentifier)
    {
        var cleaned = uniqueIdentifier.Trim();
        if (cleaned.StartsWith("urn:uuid:", StringComparison.OrdinalIgnoreCase))
            cleaned = cleaned["urn:uuid:".Length..];

        if (Guid.TryParse(cleaned, out var guid))
            return guid.ToByteArray(bigEndian: true);

        // Fallback: first 16 bytes of SHA-1 if identifier is non-UUID
        var sha = SHA1.HashData(Encoding.UTF8.GetBytes(cleaned));
        return sha[..16];
    }

    private static bool IsLikelyFont(string normalizedPath, IReadOnlyDictionary<string, EpubManifestItem> manifestByHref)
    {
        if (manifestByHref.TryGetValue(normalizedPath, out var item) &&
            EpubPackage.IsFontMediaType(item.MediaType, item.Href))
            return true;
        return EpubPackage.IsFontMediaType(string.Empty, normalizedPath);
    }
}
