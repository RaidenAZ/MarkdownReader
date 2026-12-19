namespace MarkdownReader.Plugins.Abstractions;

public interface IDocumentPlugin
{
    string PluginId { get; }
    string DisplayName { get; }
    IReadOnlyList<string> Extensions { get; }
    string FileDialogFilterSegment { get; }
    bool CanOpen(string path);
    string GetBadge(string path);
    Task<IDocumentSession> OpenAsync(string path, bool isExample, DocumentHostContext host, CancellationToken ct);
}
