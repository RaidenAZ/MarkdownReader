using System.IO;
using System.Text.Json;

namespace MarkdownReader.Services;

public sealed class PortableStateService
{
    private const int MaxProgressEntriesPerPartition = 50;
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web) { WriteIndented = true };
    public string DataDirectory { get; }
    private string StatePath => Path.Combine(DataDirectory, "state.json");

    public PortableStateService(string? dataDirectory = null)
    {
        DataDirectory = string.IsNullOrWhiteSpace(dataDirectory)
            ? Path.Combine(AppContext.BaseDirectory, "data")
            : dataDirectory;
    }

    public PortableState Load()
    {
        if (!File.Exists(StatePath))
            return new PortableState();

        try
        {
            var state = JsonSerializer.Deserialize<PortableState>(File.ReadAllText(StatePath), Json) ?? new();
            state.Recent = (state.Recent ?? []).Where(File.Exists).Take(12).ToList();
            state.ReadingProgress = (state.ReadingProgress ?? [])
                .Where(pair => !string.IsNullOrWhiteSpace(pair.Key) && File.Exists(pair.Key) && double.IsFinite(pair.Value) && pair.Value is > 0 and <= 1)
                .Take(MaxProgressEntriesPerPartition)
                .ToDictionary(pair => pair.Key, pair => Math.Clamp(pair.Value, 0, 1), StringComparer.OrdinalIgnoreCase);
            state.PluginProgress = NormalizePluginProgress(state.PluginProgress);
            state.Reading = (state.Reading ?? new()).Normalize();
            return state;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException)
        {
            return new PortableState();
        }
    }

    private static Dictionary<string, Dictionary<string, JsonElement>> NormalizePluginProgress(
        Dictionary<string, Dictionary<string, JsonElement>>? raw)
    {
        var normalized = new Dictionary<string, Dictionary<string, JsonElement>>(StringComparer.OrdinalIgnoreCase);
        if (raw is null)
            return normalized;

        foreach (var (pluginId, entries) in raw)
        {
            if (string.IsNullOrWhiteSpace(pluginId) || entries is null)
                continue;

            var validEntries = entries
                .Where(pair => !string.IsNullOrWhiteSpace(pair.Key) &&
                    File.Exists(pair.Key) &&
                    pair.Value.ValueKind is not (JsonValueKind.Undefined or JsonValueKind.Null))
                .TakeLast(MaxProgressEntriesPerPartition);
            var cleanEntries = new Dictionary<string, JsonElement>(StringComparer.OrdinalIgnoreCase);
            foreach (var (filePath, value) in validEntries)
                cleanEntries[filePath] = value.Clone();

            if (cleanEntries.Count > 0)
                normalized[pluginId] = cleanEntries;
        }
        return normalized;
    }

    public void Save(PortableState state)
    {
        Directory.CreateDirectory(DataDirectory);
        File.WriteAllText(StatePath + ".tmp", JsonSerializer.Serialize(state, Json));
        File.Move(StatePath + ".tmp", StatePath, overwrite: true);
    }
}

public sealed class PortableState
{
    public List<string> Recent { get; set; } = [];
    public Dictionary<string, double> ReadingProgress { get; set; } = new(StringComparer.OrdinalIgnoreCase);
    public Dictionary<string, Dictionary<string, JsonElement>> PluginProgress { get; set; } = new(StringComparer.OrdinalIgnoreCase);
    public string? Workspace { get; set; }
    public bool SidebarOpen { get; set; } = true;
    public WindowPlacement? Window { get; set; }
    public ReadingSettings Reading { get; set; } = new();

    public void RecordRecent(string path)
    {
        var existingIndex = Recent.FindIndex(recent => StringComparer.OrdinalIgnoreCase.Equals(recent, path));
        if (existingIndex < 0)
        {
            Recent.Insert(0, path);
            if (Recent.Count > 12)
                Recent.RemoveAt(12);
        }
        else if (Reading.AutoPromoteRecent && existingIndex > 0)
        {
            Recent.RemoveAt(existingIndex);
            Recent.Insert(0, path);
        }
    }

    public double? GetReadingProgress(string path) =>
        Reading.RememberProgress && !string.IsNullOrWhiteSpace(path) && ReadingProgress.TryGetValue(path, out var ratio)
            ? ratio
            : null;

    public bool SetReadingProgress(string path, double ratio, int maxEntries = 50)
    {
        if (!Reading.RememberProgress || string.IsNullOrWhiteSpace(path) || !double.IsFinite(ratio))
            return false;
        if (ratio <= 0.005)
            return ReadingProgress.Remove(path);

        ReadingProgress[path] = Math.Clamp(ratio, 0, 1);
        while (ReadingProgress.Count > maxEntries)
            ReadingProgress.Remove(ReadingProgress.Keys.First(key => !StringComparer.OrdinalIgnoreCase.Equals(key, path)));
        return true;
    }

    public JsonElement? GetPluginProgress(string pluginId, string path)
    {
        if (!Reading.RememberProgress || string.IsNullOrWhiteSpace(pluginId) || string.IsNullOrWhiteSpace(path))
            return null;
        return PluginProgress.TryGetValue(pluginId, out var partition) && partition.TryGetValue(path, out var value)
            ? value.Clone()
            : null;
    }

    public bool SetPluginProgress(string pluginId, string path, JsonElement? value, int maxEntries = 50)
    {
        if (!Reading.RememberProgress || string.IsNullOrWhiteSpace(pluginId) || string.IsNullOrWhiteSpace(path))
            return false;

        if (value is null || value.Value.ValueKind is JsonValueKind.Null or JsonValueKind.Undefined)
        {
            if (PluginProgress.TryGetValue(pluginId, out var existing) && existing.Remove(path))
            {
                if (existing.Count == 0)
                    PluginProgress.Remove(pluginId);
                return true;
            }
            return false;
        }

        if (!PluginProgress.TryGetValue(pluginId, out var partition))
        {
            partition = new Dictionary<string, JsonElement>(StringComparer.OrdinalIgnoreCase);
            PluginProgress[pluginId] = partition;
        }

        // Format-agnostic true LRU: move updated key to tail and evict head past maxEntries.
        var ordered = new Dictionary<string, JsonElement>(StringComparer.OrdinalIgnoreCase);
        foreach (var (key, existingValue) in partition)
        {
            if (!StringComparer.OrdinalIgnoreCase.Equals(key, path))
                ordered[key] = existingValue;
        }
        ordered[path] = value.Value.Clone();
        while (ordered.Count > maxEntries)
            ordered.Remove(ordered.Keys.First());
        PluginProgress[pluginId] = ordered;
        return true;
    }
}

public sealed record WindowPlacement(double Left, double Top, double Width, double Height, bool Maximized);

public sealed record ReadingSettings(
    string Theme = "system",
    string Font = "sans",
    int FontSize = 17,
    int ContentWidth = 820,
    bool OutlineOpen = true,
    bool AutoPromoteRecent = false,
    bool RememberProgress = false,
    string BodyFont = "",
    string CodeFont = "")
{
    public ReadingSettings Normalize() => this with
    {
        Theme = Theme is "light" or "dark" ? Theme : "system",
        Font = Font == "serif" ? Font : "sans",
        FontSize = Math.Clamp(FontSize, 13, 26),
        ContentWidth = ContentWidth == 0 ? 0 : Math.Clamp(ContentWidth, 620, 1800),
        BodyFont = CleanFontName(BodyFont),
        CodeFont = CleanFontName(CodeFont)
    };

    private static string CleanFontName(string? value) =>
        string.IsNullOrWhiteSpace(value) ? "" : new string(value.Trim().Where(ch => ch is not ('"' or '\'' or ';' or '{' or '}' or '\r' or '\n')).Take(80).ToArray());
}
