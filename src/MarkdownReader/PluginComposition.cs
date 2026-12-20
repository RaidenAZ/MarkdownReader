using MarkdownReader.Plugins.Abstractions;
using MarkdownReader.Plugins.Epub;
using MarkdownReader.Plugins.Text;

namespace MarkdownReader;

public static class PluginComposition
{
    public static DocumentPluginRegistry CreateRegistry() => new(
    [
        new TextDocumentPlugin(),
        new EpubDocumentPlugin()
    ]);
}
