using System.Text.Json;
using Microsoft.Web.WebView2.Core;

namespace MarkdownReader.Plugins.Abstractions;

public sealed class DocumentPluginRegistry
{
    private readonly IReadOnlyList<IDocumentPlugin> plugins;
    private readonly IReadOnlyList<IWebResourcePlugin> webResourcePlugins;
    private readonly Dictionary<string, IDocumentPlugin> byId;
    private readonly Dictionary<string, IPluginMessageHandler> messageHandlers;

    public DocumentPluginRegistry(IEnumerable<IDocumentPlugin> plugins)
    {
        this.plugins = plugins.ToArray();
        webResourcePlugins = this.plugins.OfType<IWebResourcePlugin>().ToArray();
        byId = new Dictionary<string, IDocumentPlugin>(StringComparer.OrdinalIgnoreCase);
        messageHandlers = new Dictionary<string, IPluginMessageHandler>(StringComparer.OrdinalIgnoreCase);

        foreach (var plugin in this.plugins)
        {
            if (!byId.TryAdd(plugin.PluginId, plugin))
                throw new InvalidOperationException($"Duplicate document plugin id: {plugin.PluginId}");
            if (plugin is IPluginMessageHandler handler)
                messageHandlers[plugin.PluginId] = handler;
        }
    }

    public IReadOnlyList<IDocumentPlugin> Plugins => plugins;
    public IReadOnlyList<IWebResourcePlugin> WebResourcePlugins => webResourcePlugins;

    public bool IsSupported(string path) => FindPlugin(path) is not null;

    public IDocumentPlugin? FindPlugin(string path)
    {
        if (string.IsNullOrWhiteSpace(path))
            return null;
        return plugins.FirstOrDefault(plugin => plugin.CanOpen(path));
    }

    public IDocumentPlugin? FindById(string pluginId) =>
        byId.TryGetValue(pluginId, out var plugin) ? plugin : null;

    public IPluginMessageHandler? FindMessageHandler(string pluginId) =>
        messageHandlers.TryGetValue(pluginId, out var handler) ? handler : null;

    public string GetBadge(string path) => FindPlugin(path)?.GetBadge(path) ?? "";

    public string BuildFileDialogFilter()
    {
        var allExtensions = plugins
            .SelectMany(plugin => plugin.Extensions)
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .Select(ext => $"*{ext}")
            .ToArray();
        var allPattern = string.Join(";", allExtensions);
        var segments = new List<string>();
        if (allExtensions.Length > 0)
            segments.Add($"文档 ({allPattern})|{allPattern}");
        foreach (var plugin in plugins)
        {
            if (!string.IsNullOrWhiteSpace(plugin.FileDialogFilterSegment))
                segments.Add(plugin.FileDialogFilterSegment);
        }
        return string.Join("|", segments);
    }

    public string BuildWorkspaceEmptyHint()
    {
        var names = plugins
            .Select(plugin => plugin.DisplayName)
            .Where(name => !string.IsNullOrWhiteSpace(name))
            .ToArray();
        return names.Length > 0 ? $"文件夹内没有 {string.Join(" / ", names)} 文档" : "文件夹内没有支持的文档";
    }

    public async Task<bool> TryHandleWebResourceAsync(
        CoreWebView2WebResourceRequestedEventArgs args,
        IDocumentSession? activeSession,
        CoreWebView2 core)
    {
        foreach (var plugin in webResourcePlugins)
        {
            if (await plugin.TryHandleWebResourceAsync(args, activeSession, core))
                return true;
        }
        return false;
    }

    public Task<bool> TryDispatchPluginMessageAsync(
        JsonElement message,
        IDocumentSession? activeSession,
        DocumentHostContext host,
        CancellationToken ct)
    {
        if (message.ValueKind != JsonValueKind.Object ||
            !message.TryGetProperty("pluginId", out var pluginIdEl) || pluginIdEl.ValueKind != JsonValueKind.String ||
            !message.TryGetProperty("kind", out var kindEl) || kindEl.ValueKind != JsonValueKind.String)
        {
            return Task.FromResult(false);
        }

        var pluginId = pluginIdEl.GetString()!;
        var kind = kindEl.GetString()!;
        if (activeSession is null ||
            !StringComparer.OrdinalIgnoreCase.Equals(activeSession.Plugin.PluginId, pluginId) ||
            FindMessageHandler(pluginId) is not { } handler)
        {
            return Task.FromResult(false);
        }

        var payload = message.TryGetProperty("payload", out var payloadEl) ? payloadEl.Clone() : default;
        return handler.TryHandleMessageAsync(kind, payload, activeSession, host, ct);
    }
}
