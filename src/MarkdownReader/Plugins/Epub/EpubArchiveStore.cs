using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Text;
using MarkdownReader.Plugins.Abstractions;

namespace MarkdownReader.Plugins.Epub;

public sealed class EpubArchiveStore : IDisposable
{
    public const long Tier1MaxFileBytes = 32L * 1024 * 1024;
    public const long Tier2LruCacheBytes = 24L * 1024 * 1024;

    private static readonly Encoding StrictUtf8 = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true);

    static EpubArchiveStore()
    {
        Encoding.RegisterProvider(CodePagesEncodingProvider.Instance);
    }

    private readonly object sync = new();
    private readonly string filePath;
    private readonly Encoding archiveEncoding;
    private readonly bool isTier1InMemory;
    private MemoryStream? memoryStream;
    private ZipArchive? memoryArchive;

    // Normalized POSIX path -> exact raw ZipArchiveEntry.FullName
    private readonly Dictionary<string, string> exactEntries;
    private readonly Dictionary<string, string> caseInsensitiveEntries;
    private readonly Dictionary<string, long> entryLengths;

    // Tier 2 bounded byte-level LRU cache
    private readonly Dictionary<string, LinkedListNode<(string Key, byte[] Data)>> lruMap = new(StringComparer.Ordinal);
    private readonly LinkedList<(string Key, byte[] Data)> lruList = new();
    private long lruBytes;
    private long tier2ArchiveOpenCount;
    private bool disposed;

    private EpubArchiveStore(
        string filePath,
        Encoding archiveEncoding,
        bool isTier1InMemory,
        MemoryStream? memoryStream,
        ZipArchive? memoryArchive,
        Dictionary<string, string> exactEntries,
        Dictionary<string, string> caseInsensitiveEntries,
        Dictionary<string, long> entryLengths)
    {
        this.filePath = filePath;
        this.archiveEncoding = archiveEncoding;
        this.isTier1InMemory = isTier1InMemory;
        this.memoryStream = memoryStream;
        this.memoryArchive = memoryArchive;
        this.exactEntries = exactEntries;
        this.caseInsensitiveEntries = caseInsensitiveEntries;
        this.entryLengths = entryLengths;
    }

    public bool IsTier1InMemory => isTier1InMemory;
    public int EntryCount => exactEntries.Count;
    public Encoding ArchiveEncoding => archiveEncoding;
    public IReadOnlyCollection<string> NormalizedPaths => exactEntries.Keys;
    public long Tier2ArchiveOpenCount => Interlocked.Read(ref tier2ArchiveOpenCount);

    public BatchReadScope OpenBatchReadScope() => new(this);

    public static EpubArchiveStore Open(string filePath, CancellationToken ct = default)
    {
        if (!File.Exists(filePath))
        {
            throw new DocumentOpenException(
                DocumentOpenErrorKind.CorruptArchive,
                "找不到电子书文件",
                $"文件不存在：{Path.GetFileName(filePath)}");
        }

        var info = new FileInfo(filePath);
        if (info.Length == 0)
        {
            throw new DocumentOpenException(
                DocumentOpenErrorKind.CorruptArchive,
                "电子书文件为空",
                $"{Path.GetFileName(filePath)} 为空文件（0 字节），无法打开。");
        }

        ct.ThrowIfCancellationRequested();

        if (info.Length <= Tier1MaxFileBytes)
        {
            byte[] allBytes;
            using (var fs = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            {
                allBytes = new byte[info.Length];
                var totalRead = 0;
                while (totalRead < allBytes.Length)
                {
                    ct.ThrowIfCancellationRequested();
                    var read = fs.Read(allBytes, totalRead, allBytes.Length - totalRead);
                    if (read == 0)
                        break;
                    totalRead += read;
                }
                if (totalRead != allBytes.Length)
                    Array.Resize(ref allBytes, totalRead);
            }

            if (allBytes.Length == 0)
            {
                throw new DocumentOpenException(
                    DocumentOpenErrorKind.CorruptArchive,
                    "电子书文件为空",
                    $"{Path.GetFileName(filePath)} 为空文件，无法打开。");
            }

            var (archive, stream, encoding, exact, ci, lengths) = OpenZipWithEncodingFallback(
                () => new MemoryStream(allBytes, writable: false),
                keepOpen: true,
                filePath,
                ct);

            return new EpubArchiveStore(filePath, encoding, isTier1InMemory: true, stream, archive, exact, ci, lengths);
        }
        else
        {
            var (_, _, encoding, exact, ci, lengths) = OpenZipWithEncodingFallback(
                () => new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete),
                keepOpen: false,
                filePath,
                ct);

            return new EpubArchiveStore(filePath, encoding, isTier1InMemory: false, null, null, exact, ci, lengths);
        }
    }

    public bool ContainsEntry(string? path) => TryResolveEntryKey(path, out _);

    public long GetDeclaredLength(string? path) =>
        TryResolveEntryKey(path, out var key) && entryLengths.TryGetValue(key, out var len) ? len : 0;

    public byte[]? TryReadEntryBytes(string? path, int maxBytes, CancellationToken ct = default)
    {
        if (!TryResolveEntryKey(path, out var normalizedKey))
            return null;
        return ReadEntryBytesByKey(normalizedKey, maxBytes, ct);
    }

    public byte[] ReadEntryBytes(string path, int maxBytes, CancellationToken ct = default)
    {
        if (!TryResolveEntryKey(path, out var normalizedKey))
        {
            throw new DocumentOpenException(
                DocumentOpenErrorKind.CorruptArchive,
                "缺少电子书内部资源",
                $"归档中不存在条目：{path}");
        }
        return ReadEntryBytesByKey(normalizedKey, maxBytes, ct);
    }

    public bool TryResolveEntryKey(string? path, out string normalizedKey)
    {
        normalizedKey = string.Empty;
        if (string.IsNullOrWhiteSpace(path))
            return false;

        // 1. URI-decoded exact match
        var unescaped = EpubPathUtils.SafeUnescape(path);
        if (EpubPathUtils.TryNormalizeArchivePath(unescaped, out var decodedNorm) &&
            exactEntries.ContainsKey(decodedNorm))
        {
            normalizedKey = decodedNorm;
            return true;
        }

        // 2. Raw exact match
        if (EpubPathUtils.TryNormalizeArchivePath(path, out var rawNorm) &&
            exactEntries.ContainsKey(rawNorm))
        {
            normalizedKey = rawNorm;
            return true;
        }

        // 3. Case-insensitive fallback (decoded first, then raw)
        if (!string.IsNullOrEmpty(decodedNorm) && caseInsensitiveEntries.TryGetValue(decodedNorm, out var ciDecoded))
        {
            normalizedKey = ciDecoded;
            return true;
        }

        if (!string.IsNullOrEmpty(rawNorm) && caseInsensitiveEntries.TryGetValue(rawNorm, out var ciRaw))
        {
            normalizedKey = ciRaw;
            return true;
        }

        return false;
    }

    private byte[] ReadEntryBytesByKey(string normalizedKey, int maxBytes, CancellationToken ct)
    {
        lock (sync)
        {
            ct.ThrowIfCancellationRequested();
            ObjectDisposedException.ThrowIf(disposed, this);

            if (!exactEntries.TryGetValue(normalizedKey, out var rawFullName))
            {
                throw new DocumentOpenException(
                    DocumentOpenErrorKind.CorruptArchive,
                    "缺少电子书内部资源",
                    $"归档中不存在条目：{normalizedKey}");
            }

            if (isTier1InMemory)
            {
                var entry = memoryArchive!.GetEntry(rawFullName)
                    ?? throw new DocumentOpenException(
                        DocumentOpenErrorKind.CorruptArchive,
                        "电子书归档条目读取失败",
                        $"无法定位归档条目：{normalizedKey}");
                return CopyBounded(entry, normalizedKey, maxBytes, ct);
            }

            if (lruMap.TryGetValue(normalizedKey, out var cachedNode))
            {
                lruList.Remove(cachedNode);
                lruList.AddFirst(cachedNode);
                var cached = cachedNode.Value.Data;
                if (cached.Length > maxBytes)
                {
                    throw new DocumentOpenException(
                        DocumentOpenErrorKind.SizeLimitExceeded,
                        "电子书资源超出安全大小限制",
                        $"条目 {normalizedKey} 解压体积超出上限（{maxBytes / (1024 * 1024)} MB）。");
                }
                return cached;
            }
        }

        // Tier 2: short-lived file handle read outside lock, then store into LRU under lock
        byte[] bytes;
        try
        {
            Interlocked.Increment(ref tier2ArchiveOpenCount);
            using var fs = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            using var archive = new ZipArchive(fs, ZipArchiveMode.Read, leaveOpen: false, entryNameEncoding: archiveEncoding);
            var rawFullName = exactEntries[normalizedKey];
            var entry = archive.GetEntry(rawFullName)
                ?? throw new DocumentOpenException(
                    DocumentOpenErrorKind.CorruptArchive,
                    "电子书归档条目读取失败",
                    $"无法定位归档条目：{normalizedKey}");
            bytes = CopyBounded(entry, normalizedKey, maxBytes, ct);
        }
        catch (InvalidDataException ex)
        {
            throw new DocumentOpenException(
                DocumentOpenErrorKind.CorruptArchive,
                "电子书归档已损坏",
                $"解压条目 {normalizedKey} 时发现归档损坏：{ex.Message}",
                innerException: ex);
        }

        if (bytes.Length <= Tier2LruCacheBytes / 2)
        {
            lock (sync)
            {
                if (!disposed)
                    PutLru(normalizedKey, bytes);
            }
        }

        return bytes;
    }

    private void PutLru(string key, byte[] data)
    {
        if (lruMap.TryGetValue(key, out var existing))
        {
            lruBytes -= existing.Value.Data.Length;
            lruList.Remove(existing);
            lruMap.Remove(key);
        }

        var node = new LinkedListNode<(string Key, byte[] Data)>((key, data));
        lruList.AddFirst(node);
        lruMap[key] = node;
        lruBytes += data.Length;

        while (lruBytes > Tier2LruCacheBytes && lruList.Last is { } oldest)
        {
            lruList.RemoveLast();
            lruMap.Remove(oldest.Value.Key);
            lruBytes -= oldest.Value.Data.Length;
        }
    }

    private static byte[] CopyBounded(ZipArchiveEntry entry, string displayKey, int maxBytes, CancellationToken ct)
    {
        try
        {
            using var source = entry.Open();
            using var ms = new MemoryStream(entry.Length > 0 && entry.Length <= maxBytes ? (int)entry.Length : 4096);
            var buffer = new byte[16 * 1024];
            long total = 0;
            while (true)
            {
                ct.ThrowIfCancellationRequested();
                var read = source.Read(buffer, 0, buffer.Length);
                if (read == 0)
                    break;
                total += read;
                if (total > maxBytes)
                {
                    throw new DocumentOpenException(
                        DocumentOpenErrorKind.SizeLimitExceeded,
                        "电子书资源超出安全大小限制",
                        $"条目 {displayKey} 实际解压体积超出上限（{Math.Max(1, maxBytes / (1024 * 1024))} MB），已拦截。");
                }
                ms.Write(buffer, 0, read);
            }
            return ms.ToArray();
        }
        catch (InvalidDataException ex)
        {
            throw new DocumentOpenException(
                DocumentOpenErrorKind.CorruptArchive,
                "电子书归档已损坏",
                $"解压条目 {displayKey} 失败：{ex.Message}",
                innerException: ex);
        }
    }

    private static (
        ZipArchive? Archive,
        MemoryStream? Stream,
        Encoding Encoding,
        Dictionary<string, string> Exact,
        Dictionary<string, string> CaseInsensitive,
        Dictionary<string, long> Lengths)
        OpenZipWithEncodingFallback(
            Func<Stream> streamFactory,
            bool keepOpen,
            string filePath,
            CancellationToken ct)
    {
        Exception? lastDecodeError = null;
        foreach (var encoding in GetCandidateEncodings())
        {
            ct.ThrowIfCancellationRequested();
            Stream? stream = null;
            ZipArchive? archive = null;
            var transferred = false;
            try
            {
                stream = streamFactory();
                archive = new ZipArchive(stream, ZipArchiveMode.Read, leaveOpen: false, entryNameEncoding: encoding);
                var entries = archive.Entries;
                if (entries.Count > EpubPathUtils.MaxArchiveEntries)
                {
                    throw new DocumentOpenException(
                        DocumentOpenErrorKind.SizeLimitExceeded,
                        "电子书条目数量超出安全上限",
                        $"归档包含 {entries.Count} 个条目，超出安全上限 {EpubPathUtils.MaxArchiveEntries}。");
                }

                var exact = new Dictionary<string, string>(entries.Count, StringComparer.Ordinal);
                var ci = new Dictionary<string, string>(entries.Count, StringComparer.OrdinalIgnoreCase);
                var lengths = new Dictionary<string, long>(entries.Count, StringComparer.Ordinal);

                foreach (var entry in entries)
                {
                    ct.ThrowIfCancellationRequested();
                    var rawName = entry.FullName;
                    if (string.IsNullOrEmpty(rawName) || rawName.EndsWith('/') || rawName.EndsWith('\\'))
                        continue;

                    if (!EpubPathUtils.TryNormalizeArchivePath(rawName, out var normalized))
                    {
                        throw new DocumentOpenException(
                            DocumentOpenErrorKind.CorruptArchive,
                            "电子书包含非法路径",
                            $"检测到越界或非法归档路径：{rawName}");
                    }

                    exact.TryAdd(normalized, rawName);
                    ci.TryAdd(normalized, normalized);
                    lengths.TryAdd(normalized, entry.Length);
                }

                if (keepOpen)
                {
                    transferred = true;
                    return (archive, (MemoryStream)stream, encoding, exact, ci, lengths);
                }

                return (null, null, encoding, exact, ci, lengths);
            }
            catch (DecoderFallbackException ex)
            {
                lastDecodeError = ex;
            }
            catch (InvalidDataException ex)
            {
                throw new DocumentOpenException(
                    DocumentOpenErrorKind.CorruptArchive,
                    "电子书不是有效的 EPUB 归档",
                    $"无法打开 {Path.GetFileName(filePath)}：文件损坏或不是标准 ZIP/EPUB 容器。",
                    innerException: ex);
            }
            finally
            {
                if (!transferred)
                {
                    archive?.Dispose();
                    if (archive is null)
                        stream?.Dispose();
                }
            }
        }

        throw new DocumentOpenException(
            DocumentOpenErrorKind.CorruptArchive,
            "无法解码电子书文件名编码",
            $"无法解析 {Path.GetFileName(filePath)} 中的归档目录编码。",
            innerException: lastDecodeError);
    }

    private static IEnumerable<Encoding> GetCandidateEncodings()
    {
        var seen = new HashSet<int>();
        yield return StrictUtf8;
        seen.Add(StrictUtf8.CodePage);

        // Try multi-byte CJK encodings BEFORE single-byte codepages (CP437/850 accept all 0x00..0xFF and would shadow GBK on Western Windows)
        var oem = CultureInfo.CurrentCulture.TextInfo.OEMCodePage;
        Encoding? oemEnc = TryGetStrictCodePage(oem);
        if (oemEnc is not null && !oemEnc.IsSingleByte && seen.Add(oem))
            yield return oemEnc;

        foreach (var cp in new[] { 936, 950, 932 })
        {
            if (seen.Add(cp) && TryGetStrictCodePage(cp) is { } mbEnc)
                yield return mbEnc;
        }

        if (oemEnc is not null && seen.Add(oem))
            yield return oemEnc;

        foreach (var cp in new[] { 437, 1252 })
        {
            if (seen.Add(cp) && TryGetStrictCodePage(cp) is { } sbEnc)
                yield return sbEnc;
        }

        // Last-resort replacement-fallback UTF-8 so non-standard bytes never crash valid ZIPs
        yield return Encoding.UTF8;
    }

    private static Encoding? TryGetStrictCodePage(int codePage)
    {
        if (codePage <= 0)
            return null;
        try
        {
            return Encoding.GetEncoding(codePage, EncoderFallback.ReplacementFallback, DecoderFallback.ExceptionFallback);
        }
        catch (ArgumentException)
        {
            return null;
        }
    }

    private bool TryReadFromTier2Lru(string normalizedKey, int maxBytes, CancellationToken ct, out byte[]? bytes)
    {
        lock (sync)
        {
            ct.ThrowIfCancellationRequested();
            ObjectDisposedException.ThrowIf(disposed, this);
            if (lruMap.TryGetValue(normalizedKey, out var cachedNode))
            {
                var cached = cachedNode.Value.Data;
                if (cached.Length > maxBytes)
                {
                    throw new DocumentOpenException(
                        DocumentOpenErrorKind.SizeLimitExceeded,
                        "电子书资源超出安全大小限制",
                        $"条目 {normalizedKey} 解压体积超出上限（{Math.Max(1, maxBytes / (1024 * 1024))} MB）。");
                }
                bytes = cached;
                return true;
            }
        }
        bytes = null;
        return false;
    }

    private void ThrowIfDisposed(CancellationToken ct)
    {
        lock (sync)
        {
            ct.ThrowIfCancellationRequested();
            ObjectDisposedException.ThrowIf(disposed, this);
        }
    }

    /// <summary>
    /// Short-lived sequential reader for batch operations (e.g., cold full-book search).
    /// Tier 1 reuses the in-memory ZipArchive; Tier 2 lazily opens a single FileStream + ZipArchive
    /// for the duration of the scope without polluting the Tier 2 media LRU cache.
    /// </summary>
    public sealed class BatchReadScope : IDisposable
    {
        private readonly EpubArchiveStore store;
        private FileStream? tier2Stream;
        private ZipArchive? tier2Archive;
        private bool scopeDisposed;

        internal BatchReadScope(EpubArchiveStore store) => this.store = store;

        public byte[]? TryReadEntryBytes(string? path, int maxBytes, CancellationToken ct = default)
        {
            ObjectDisposedException.ThrowIf(scopeDisposed, this);
            if (store.isTier1InMemory)
                return store.TryReadEntryBytes(path, maxBytes, ct);

            if (!store.TryResolveEntryKey(path, out var normalizedKey))
                return null;

            if (store.TryReadFromTier2Lru(normalizedKey, maxBytes, ct, out var cached))
                return cached;

            store.ThrowIfDisposed(ct);

            try
            {
                if (tier2Archive is null)
                {
                    Interlocked.Increment(ref store.tier2ArchiveOpenCount);
                    var fs = new FileStream(store.filePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
                    try
                    {
                        var archive = new ZipArchive(fs, ZipArchiveMode.Read, leaveOpen: false, entryNameEncoding: store.archiveEncoding);
                        tier2Stream = fs;
                        tier2Archive = archive;
                    }
                    catch
                    {
                        fs.Dispose();
                        throw;
                    }
                }

                if (!store.exactEntries.TryGetValue(normalizedKey, out var rawFullName))
                    return null;

                var entry = tier2Archive.GetEntry(rawFullName)
                    ?? throw new DocumentOpenException(
                        DocumentOpenErrorKind.CorruptArchive,
                        "电子书归档条目读取失败",
                        $"无法定位归档条目：{normalizedKey}");
                return CopyBounded(entry, normalizedKey, maxBytes, ct);
            }
            catch (InvalidDataException ex)
            {
                throw new DocumentOpenException(
                    DocumentOpenErrorKind.CorruptArchive,
                    "电子书归档已损坏",
                    $"解压条目 {normalizedKey} 时发现归档损坏：{ex.Message}",
                    innerException: ex);
            }
        }

        public void Dispose()
        {
            if (scopeDisposed)
                return;
            scopeDisposed = true;
            tier2Archive?.Dispose();
            tier2Archive = null;
            tier2Stream?.Dispose();
            tier2Stream = null;
        }
    }

    public void Dispose()
    {
        lock (sync)
        {
            if (disposed)
                return;
            disposed = true;
            memoryArchive?.Dispose();
            memoryArchive = null;
            memoryStream?.Dispose();
            memoryStream = null;
            lruMap.Clear();
            lruList.Clear();
            lruBytes = 0;
        }
    }
}
