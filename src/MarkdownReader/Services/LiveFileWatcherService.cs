using System.IO;
using System.Windows.Threading;

namespace MarkdownReader.Services;

public sealed class LiveFileWatcherService : IDisposable
{
    private readonly FileSystemWatcher watcher;
    private readonly DispatcherTimer debounce;
    private readonly HashSet<string> pendingPaths = new(StringComparer.OrdinalIgnoreCase);
    private bool fullResync;
    private bool disposed;

    public LiveFileWatcherService(string directory, string filter, bool recursive, NotifyFilters notifications, Action changed)
        : this(directory, filter, recursive, notifications, _ => changed())
    {
    }

    public LiveFileWatcherService(string directory, string filter, bool recursive, NotifyFilters notifications, Action<string[]?> changed)
    {
        debounce = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(120) };
        debounce.Tick += (_, _) =>
        {
            debounce.Stop();
            var paths = fullResync ? null : pendingPaths.ToArray();
            pendingPaths.Clear();
            fullResync = false;
            changed(paths);
        };

        watcher = new FileSystemWatcher(directory, filter)
        {
            IncludeSubdirectories = recursive,
            NotifyFilter = notifications
        };
        watcher.Changed += Queue;
        watcher.Created += Queue;
        watcher.Deleted += Queue;
        watcher.Renamed += Queue;
        watcher.Error += QueueError;
        watcher.EnableRaisingEvents = true;
    }

    private void Queue(object sender, FileSystemEventArgs args) =>
        Schedule(args is RenamedEventArgs renamed ? [renamed.OldFullPath, renamed.FullPath] : [args.FullPath]);

    private void QueueError(object sender, ErrorEventArgs args) => Schedule(null);

    private void Schedule(string[]? paths) =>
        debounce.Dispatcher.InvokeAsync(() =>
        {
            if (disposed)
                return;

            if (paths is null)
                fullResync = true;
            else
                foreach (var path in paths)
                    pendingPaths.Add(path);

            debounce.Stop();
            debounce.Start();
        });

    public static async Task<string> ReadAsync(string path, CancellationToken ct = default)
    {
        for (var attempt = 0; ; attempt++)
        {
            ct.ThrowIfCancellationRequested();
            try
            {
                await using var stream = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
                using var reader = new StreamReader(stream);
                return await reader.ReadToEndAsync(ct);
            }
            catch (IOException) when (attempt < 5)
            {
                await Task.Delay(60, ct);
            }
        }
    }

    public void Dispose()
    {
        disposed = true;
        watcher.Dispose();
        debounce.Stop();
    }
}
