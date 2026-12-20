namespace MarkdownReader.Plugins.Abstractions;

public interface IDocumentSession : IDisposable
{
    IDocumentPlugin Plugin { get; }
    string? Path { get; }
    string DisplayTitle { get; }
    string WindowTitle { get; }
    string FormatId { get; }
    bool IsExample { get; }

    object BuildInitialPayload(DocumentHostContext host);

    void Activate(DocumentHostContext host)
    {
    }

    void OnWorkspaceChanged(string? workspacePath)
    {
    }
}
