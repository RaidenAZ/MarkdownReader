using System.Text.Json.Serialization;

namespace MarkdownReader.Plugins.Epub;

public sealed record EpubManifestItem(
    string Id,
    string Href,
    string MediaType,
    IReadOnlySet<string> Properties);

public sealed record EpubSpineItem(
    int Index,
    string IdRef,
    string Href,
    string MediaType,
    bool Linear,
    string? Properties,
    bool IsCoverPage,
    long ByteWeight);

public sealed record EpubTocItem(
    string Id,
    string Title,
    string Href,
    string? Fragment,
    int SpineIndex,
    int Level,
    IReadOnlyList<EpubTocItem> Children);

public sealed record EpubStylesheetPayload(
    string Href,
    string BaseDir,
    string Css);

public sealed record EpubChapterPayload(
    int SpineIndex,
    int TotalChapters,
    string Href,
    string BaseDir,
    string Title,
    string Html,
    IReadOnlyList<EpubStylesheetPayload> Stylesheets,
    double ProgressStart,
    double ProgressSpan,
    bool IsCoverPage,
    bool IsFixedLayout,
    bool IsVertical);

public sealed record EpubMetadata(
    string Title,
    string Author,
    string Language,
    string? Identifier,
    string? CoverHref,
    bool FirstSpineIsCoverPage,
    bool IsFixedLayout,
    string? PageProgressionDirection);

public sealed record EpubFontEntry(
    string Path,
    string MediaType,
    string? ObfuscationAlgorithm);

public sealed record EpubSpineSummary(
    int Index,
    string Href,
    string Title,
    bool IsCoverPage,
    double ProgressStart,
    double ProgressSpan);

public sealed record EpubProgressState(
    [property: JsonPropertyName("spineIndex")] int SpineIndex,
    [property: JsonPropertyName("href")] string? Href,
    [property: JsonPropertyName("ratio")] double Ratio,
    [property: JsonPropertyName("fragment")] string? Fragment,
    [property: JsonPropertyName("overallRatio")] double OverallRatio,
    [property: JsonPropertyName("updatedUtc")] DateTime UpdatedUtc);
