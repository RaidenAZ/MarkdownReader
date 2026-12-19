using System.Text.Json;

namespace MarkdownReader.Plugins.Abstractions;

public sealed class DocumentHostContext
{
    private readonly Action<object> send;
    private readonly Action<bool, string> setWatchStatus;
    private readonly Action<string> showError;
    private readonly Func<string?> getWorkspacePath;
    private readonly Func<bool> getRememberProgress;
    private readonly Func<string, double?> getLegacyProgress;
    private readonly Func<string, string, JsonElement?> getPluginProgress;
    private readonly Action<string, string, JsonElement?> savePluginProgress;

    public DocumentHostContext(
        Action<object> send,
        Action<bool, string> setWatchStatus,
        Action<string> showError,
        Func<string?> getWorkspacePath,
        Func<bool> getRememberProgress,
        Func<string, double?> getLegacyProgress,
        Func<string, string, JsonElement?> getPluginProgress,
        Action<string, string, JsonElement?> savePluginProgress)
    {
        this.send = send;
        this.setWatchStatus = setWatchStatus;
        this.showError = showError;
        this.getWorkspacePath = getWorkspacePath;
        this.getRememberProgress = getRememberProgress;
        this.getLegacyProgress = getLegacyProgress;
        this.getPluginProgress = getPluginProgress;
        this.savePluginProgress = savePluginProgress;
    }

    public string? WorkspacePath => getWorkspacePath();
    public bool RememberProgress => getRememberProgress();

    public void Send(object message) => send(message);

    public void SendPluginMessage(string pluginId, string kind, object payload) =>
        send(new { type = "plugin", pluginId, kind, payload });

    public void SetWatchStatus(bool active, string message = "") => setWatchStatus(active, message);

    public void ShowError(string message) => showError(message);

    public double? GetLegacyReadingProgress(string path) => getLegacyProgress(path);

    public JsonElement? GetPluginProgress(string pluginId, string path) => getPluginProgress(pluginId, path);

    public void SavePluginProgress(string pluginId, string path, JsonElement? value) =>
        savePluginProgress(pluginId, path, value);
}
