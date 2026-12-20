using System.Text.Json;

namespace MarkdownReader.Plugins.Abstractions;

public interface IPluginMessageHandler
{
    Task<bool> TryHandleMessageAsync(
        string kind,
        JsonElement payload,
        IDocumentSession? activeSession,
        DocumentHostContext host,
        CancellationToken ct);
}
