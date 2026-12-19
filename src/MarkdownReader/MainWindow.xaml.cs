using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Markup;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Threading;
using Microsoft.Web.WebView2.Core;
using Microsoft.Win32;
using MarkdownReader.Services;
using Wpf.Ui.Appearance;
using FluentWindow = Wpf.Ui.Controls.FluentWindow;
using WindowBackdropType = Wpf.Ui.Controls.WindowBackdropType;

namespace MarkdownReader;

public partial class MainWindow : FluentWindow
{
    private const string CanvasUrl = "https://folio.local/index.html";
    private const string MediaUrl = "https://media.folio.local/image";
    private const double SidebarExpandedWidth = 228;
    private const double SheetOuterMargin = 8;
    private const double SidebarInsetDip = SidebarExpandedWidth - SheetOuterMargin;
    private const int WmSettingChange = 0x001A;
    private const int WmDwmColorizationColorChanged = 0x0320;
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    private static readonly HashSet<string> ImageTypes = new(StringComparer.OrdinalIgnoreCase)
        { ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico", ".avif" };
    private readonly PortableStateService storage = new();
    private readonly SystemAccentService accentService = new();
    private readonly PortableState state;
    private readonly string? startupPath;
    private HwndSource? windowSource;
    private LiveFileWatcherService? documentWatcher;
    private LiveFileWatcherService? workspaceWatcher;
    private LiveFileWatcherService? mediaWatcher;
    private WorkspaceEntry? workspace;
    private Document? document;
    private int documentRequest;
    private int reloadingRequest;
    private int workspaceRequest;
    private bool canvasReady;
    private bool followsSystem;
    private bool applyingTheme;
    private bool documentReloadPending;
    private bool sidebarOpen = true;
    private int lastRegionLeft = -1;
    private int lastRegionWidth = -1;
    private int lastRegionHeight = -1;
    private DispatcherTimer? hoverTimer;
    private SidebarHover? sidebarHover;

    private sealed record SidebarHover(FrameworkElement Row, TextBlock Label, string Path, bool IsFile);

    private sealed record Document(string? Path, string Name, string Text, DateTime Updated, bool IsExample, string Format = "markdown");
    private sealed record RecentDocument(string Path, bool IsActive)
    {
        public string Name => System.IO.Path.GetFileName(Path);
        public string DisplayName => System.IO.Path.GetFileNameWithoutExtension(Path) is { Length: > 0 } stem ? stem : Name;
        [JsonIgnore] public Visibility ActiveVisibility => IsActive ? Visibility.Visible : Visibility.Collapsed;
    }

    public MainWindow(string? startupPath)
    {
        this.startupPath = startupPath;
        state = storage.Load();
        InitializeComponent();
        SetSidebarOpen(state.SidebarOpen, animate: false, persist: false);
        ApplyTheme(watchSystem: false);
        if (state.Window is { } placement &&
            new Rect(placement.Left, placement.Top, Math.Max(0, placement.Width), Math.Max(0, placement.Height))
                .IntersectsWith(new Rect(SystemParameters.VirtualScreenLeft, SystemParameters.VirtualScreenTop,
                    SystemParameters.VirtualScreenWidth, SystemParameters.VirtualScreenHeight)))
        {
            WindowStartupLocation = WindowStartupLocation.Manual;
            (Left, Top, Width, Height) = (placement.Left, placement.Top, Math.Max(MinWidth, placement.Width), Math.Max(MinHeight, placement.Height));
            if (placement.Maximized)
                WindowState = WindowState.Maximized;
        }
        UpdateRecent();
    }

    private async void InitializeWindow(object sender, RoutedEventArgs args)
    {
        Loaded -= InitializeWindow;
        ApplicationThemeManager.Changed += OnThemeChanged;
        accentService.Changed += OnSystemAccentChanged;
        if (PresentationSource.FromVisual(this) is HwndSource source)
        {
            windowSource = source;
            windowSource.AddHook(OnWindowMessage);
        }
        if (state.Reading.Theme == "system")
            _ = Dispatcher.InvokeAsync(SyncSystemThemeWatcher, DispatcherPriority.Loaded);

        try
        {
            Directory.CreateDirectory(storage.DataDirectory);
            var environment = await CoreWebView2Environment.CreateAsync(
                userDataFolder: System.IO.Path.Combine(storage.DataDirectory, "webview2"));
            await Canvas.EnsureCoreWebView2Async(environment);
            var core = Canvas.CoreWebView2;
            core.Settings.AreHostObjectsAllowed = false;
            core.Settings.AreDefaultScriptDialogsEnabled = false;
            core.Settings.AreBrowserAcceleratorKeysEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            core.SetVirtualHostNameToFolderMapping("folio.local", System.IO.Path.Combine(AppContext.BaseDirectory, "Assets", "Web"),
                CoreWebView2HostResourceAccessKind.Deny);
            core.NavigationStarting += (_, navigation) => navigation.Cancel = navigation.Uri.Split('#')[0] != CanvasUrl;
            core.NewWindowRequested += (_, request) => request.Handled = true;
            core.AddWebResourceRequestedFilter("https://media.folio.local/*", CoreWebView2WebResourceContext.Image,
                CoreWebView2WebResourceRequestSourceKinds.Document);
            core.WebResourceRequested += ServeImage;
            core.WebMessageReceived += ReceiveMessage;
            core.Navigate(CanvasUrl);
            UpdateCanvasRegion();
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or InvalidOperationException
            or System.Runtime.InteropServices.COMException or WebView2RuntimeNotFoundException)
        {
            ShowError($"无法启动阅读画布：{error.Message}");
        }

        if (state.Workspace is { } folder && Directory.Exists(folder))
            await OpenWorkspace(folder, revealSidebar: false);
        if (!string.IsNullOrWhiteSpace(startupPath))
            await Import(startupPath);
    }

    private void SyncSystemThemeWatcher()
    {
        if (PresentationSource.FromVisual(this) is null)
            return;
        var follow = state.Reading.Theme == "system";
        if (follow && !followsSystem)
            SystemThemeWatcher.Watch(this, WindowBackdropType.Mica, false);
        if (!follow && followsSystem)
            SystemThemeWatcher.UnWatch(this);
        followsSystem = follow;
    }

    private void ApplyTheme(bool watchSystem = true)
    {
        var follow = state.Reading.Theme == "system";
        if (watchSystem)
            SyncSystemThemeWatcher();
        var dark = state.Reading.Theme == "dark" || (follow && ApplicationThemeManager.GetSystemTheme() == SystemTheme.Dark);
        var theme = dark ? ApplicationTheme.Dark : ApplicationTheme.Light;
        applyingTheme = true;
        try
        {
            ApplicationThemeManager.Apply(theme);
            ApplicationAccentColorManager.Apply(accentService.Current.Base, theme);
        }
        finally
        {
            applyingTheme = false;
        }
        UpdateTheme(theme);
    }

    private void ApplyAccentToWpf(ApplicationTheme theme)
    {
        applyingTheme = true;
        try
        {
            ApplicationAccentColorManager.Apply(accentService.Current.Base, theme);
        }
        finally
        {
            applyingTheme = false;
        }
    }

    private void OnSystemAccentChanged(SystemAccentPalette palette)
    {
        _ = Dispatcher.InvokeAsync(() =>
        {
            ApplyAccentToWpf(ApplicationThemeManager.GetAppTheme());
            SendSettings();
        });
    }

    private IntPtr OnWindowMessage(IntPtr hwnd, int msg, IntPtr wParam, IntPtr lParam, ref bool handled)
    {
        if (msg == WmDwmColorizationColorChanged)
        {
            accentService.Refresh();
        }
        else if (msg == WmSettingChange)
        {
            var setting = lParam != IntPtr.Zero ? Marshal.PtrToStringUni(lParam) : null;
            if (setting is null or "ImmersiveColorSet")
                accentService.Refresh();
        }
        return IntPtr.Zero;
    }

    private void OnThemeChanged(ApplicationTheme theme, Color accent)
    {
        if (!applyingTheme)
        {
            ApplyAccentToWpf(theme);
            UpdateTheme(theme);
        }
    }

    private void UpdateTheme(ApplicationTheme theme)
    {
        var dark = theme == ApplicationTheme.Dark;
        var targetBackdrop = dark ? WindowBackdropType.Tabbed : WindowBackdropType.Mica;
        if (WindowBackdropType != targetBackdrop)
            WindowBackdropType = targetBackdrop;
        WatchDot.Fill = new SolidColorBrush(dark ? Color.FromRgb(45, 212, 191) : Color.FromRgb(13, 148, 136));
        SheetContainer.Background = new SolidColorBrush(dark
            ? Color.FromRgb(24, 26, 31)
            : Color.FromRgb(252, 252, 253));
        Canvas.DefaultBackgroundColor = dark
            ? System.Drawing.Color.FromArgb(255, 24, 26, 31)
            : System.Drawing.Color.FromArgb(255, 252, 252, 253);
        SheetContainer.BorderBrush = new SolidColorBrush(dark
            ? Color.FromArgb(36, 255, 255, 255)
            : Color.FromArgb(22, 15, 23, 42));
        HoverCardBorder.Background = new SolidColorBrush(dark
            ? Color.FromRgb(32, 34, 40)
            : Color.FromRgb(253, 253, 254));
        HoverCardBorder.BorderBrush = new SolidColorBrush(dark
            ? Color.FromArgb(42, 255, 255, 255)
            : Color.FromArgb(26, 15, 23, 42));
        SendSettings();
    }

    private void Send<T>(T message)
    {
        if (canvasReady)
            Canvas.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(message, Json));
    }

    private void SendSettings()
    {
        var palette = accentService.Current;
        Send(new
        {
            type = "settings",
            reading = state.Reading,
            dark = ApplicationThemeManager.GetAppTheme() == ApplicationTheme.Dark,
            sidebarInset = sidebarOpen ? (int)SidebarInsetDip : 0,
            accent = new
            {
                light = palette.Light,
                dark = palette.Dark
            }
        });
    }

    private async void ReceiveMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs args)
    {
        if (args.Source.Split('#')[0] != CanvasUrl)
            return;

        using var json = JsonDocument.Parse(args.WebMessageAsJson);
        var message = json.RootElement;
        if (message.ValueKind != JsonValueKind.Object ||
            !message.TryGetProperty("action", out var action) || action.ValueKind != JsonValueKind.String)
            return;

        switch (action.GetString())
        {
            case "ready":
                canvasReady = true;
                SendFonts();
                SendSettings();
                UpdateRecent();
                if (document is { } current)
                    Send(new { type = "document", document = current, live = false, progress = GetSavedProgress(current) });
                break;
            case "openFile":
                ChooseFile(this, new RoutedEventArgs());
                break;
            case "openFolder":
                ChooseFolder(this, new RoutedEventArgs());
                break;
            case "home":
                GoHome();
                break;
            case "toggleSidebar":
                ToggleSidebar(this, new RoutedEventArgs());
                break;
            case "openRecent" when message.TryGetProperty("path", out var recent) && recent.ValueKind == JsonValueKind.String:
                if (state.Recent.FirstOrDefault(path => path == recent.GetString()) is { } path)
                    await OpenDocument(path);
                break;
            case "removeRecent" when message.TryGetProperty("path", out var removed) && removed.ValueKind == JsonValueKind.String:
                RemoveRecent(removed.GetString()!);
                break;
            case "clearRecent":
                ClearRecent();
                break;
            case "example":
                await OpenDocument(System.IO.Path.Combine(AppContext.BaseDirectory, "Assets", "Web", "example.md"), example: true);
                break;
            case "drop":
                if (args.AdditionalObjects?.OfType<CoreWebView2File>().FirstOrDefault() is { Path: { Length: > 0 } droppedPath })
                    await Import(droppedPath);
                break;
            case "settings" when message.TryGetProperty("reading", out var reading):
                try
                {
                    if (reading.Deserialize<ReadingSettings>(Json) is not { } settings)
                        break;
                    state.Reading = settings.Normalize();
                    ApplyTheme();
                    SaveState();
                }
                catch (JsonException)
                {
                }
                break;
            case "progress" when message.TryGetProperty("path", out var progressPath) && progressPath.ValueKind == JsonValueKind.String
                && message.TryGetProperty("ratio", out var ratioElement) && ratioElement.ValueKind == JsonValueKind.Number:
                SaveProgress(progressPath.GetString()!, ratioElement.GetDouble());
                break;
            case "externalLink" when message.TryGetProperty("url", out var link) && link.ValueKind == JsonValueKind.String:
                if (Uri.TryCreate(link.GetString(), UriKind.Absolute, out var uri) && uri.Scheme is "http" or "https" or "mailto")
                {
                    try
                    {
                        Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true });
                    }
                    catch (System.ComponentModel.Win32Exception error)
                    {
                        ShowError($"无法打开链接：{error.Message}");
                    }
                }
                break;
        }
    }

    private void SendFonts()
    {
        var en = XmlLanguage.GetLanguage("en-us");
        var zh = XmlLanguage.GetLanguage("zh-cn");
        var fonts = Fonts.SystemFontFamilies
            .Select(family =>
            {
                var css = family.FamilyNames.TryGetValue(en, out var english) ? english : family.Source;
                var label = family.FamilyNames.TryGetValue(zh, out var chinese) && chinese != css ? $"{chinese} ({css})" : css;
                return new { css, label };
            })
            .Where(font => !font.css.StartsWith("Global ", StringComparison.OrdinalIgnoreCase) &&
                !font.css.Contains("Icons", StringComparison.OrdinalIgnoreCase) &&
                !font.css.Contains("MDL2", StringComparison.OrdinalIgnoreCase) &&
                font.css is not ("Marlett" or "Symbol" or "Webdings" or "Wingdings" or "Wingdings 2" or "Wingdings 3"))
            .DistinctBy(font => font.css, StringComparer.OrdinalIgnoreCase)
            .OrderBy(font => font.label, StringComparer.CurrentCultureIgnoreCase)
            .ToArray();
        Send(new { type = "fonts", fonts });
    }

    private void ServeImage(object? sender, CoreWebView2WebResourceRequestedEventArgs args)
    {
        var uri = new Uri(args.Request.Uri);
        var rawQuery = uri.Query.TrimStart('?');
        var refreshSplit = rawQuery.IndexOf("&t=", StringComparison.OrdinalIgnoreCase);
        if (refreshSplit >= 0)
            rawQuery = rawQuery[..refreshSplit];
        var relative = Uri.UnescapeDataString(rawQuery).Replace('/', '\\');
        if (document?.Path is { } path && uri.GetLeftPart(UriPartial.Path) == MediaUrl &&
            !System.IO.Path.IsPathRooted(relative) && relative.IndexOfAny([':', '\0']) < 0 &&
            ImageTypes.Contains(System.IO.Path.GetExtension(relative)))
        {
            try
            {
                var docDir = System.IO.Path.GetFullPath(System.IO.Path.GetDirectoryName(path)!);
                var root = GetMediaRoot(path);
                var source = System.IO.Path.GetFullPath(relative, docDir);
                if (!IsWithinRoot(source, root))
                {
                    args.Response = Canvas.CoreWebView2.Environment.CreateWebResourceResponse(Stream.Null, 403, "Forbidden", "");
                    return;
                }
                var contentType = System.IO.Path.GetExtension(source).ToLowerInvariant() switch
                {
                    ".svg" => "image/svg+xml",
                    ".jpg" or ".jpeg" => "image/jpeg",
                    ".ico" => "image/x-icon",
                    var extension => $"image/{extension[1..]}"
                };
                args.Response = Canvas.CoreWebView2.Environment.CreateWebResourceResponse(
                    File.Open(source, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete),
                    200, "OK", $"Content-Type: {contentType}\r\nCache-Control: no-store");
                return;
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException or ArgumentException)
            {
            }
        }
        args.Response = Canvas.CoreWebView2.Environment.CreateWebResourceResponse(Stream.Null, 404, "Not Found", "");
    }

    private string GetMediaRoot(string documentPath)
    {
        var docDir = System.IO.Path.GetFullPath(System.IO.Path.GetDirectoryName(documentPath)!);
        return workspace is not null && IsWithinRoot(documentPath, workspace.Path)
            ? System.IO.Path.GetFullPath(workspace.Path)
            : docDir;
    }

    private static bool IsWithinRoot(string targetPath, string rootPath)
    {
        var normalizedTarget = ResolveRealPath(targetPath)
            .TrimEnd(System.IO.Path.DirectorySeparatorChar, System.IO.Path.AltDirectorySeparatorChar);
        var normalizedRoot = ResolveRealPath(rootPath)
            .TrimEnd(System.IO.Path.DirectorySeparatorChar, System.IO.Path.AltDirectorySeparatorChar);
        return StringComparer.OrdinalIgnoreCase.Equals(normalizedTarget, normalizedRoot) ||
            normalizedTarget.StartsWith(normalizedRoot + System.IO.Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
    }

    private static string ResolveRealPath(string path)
    {
        var full = System.IO.Path.GetFullPath(path);
        var root = System.IO.Path.GetPathRoot(full);
        if (string.IsNullOrEmpty(root))
            return full;

        var current = root;
        var segments = full[root.Length..].Split(
            [System.IO.Path.DirectorySeparatorChar, System.IO.Path.AltDirectorySeparatorChar],
            StringSplitOptions.RemoveEmptyEntries);
        foreach (var segment in segments)
        {
            current = System.IO.Path.Combine(current, segment);
            if (Directory.Exists(current))
            {
                if (new DirectoryInfo(current).ResolveLinkTarget(true) is { } target)
                    current = target.FullName;
            }
            else if (File.Exists(current))
            {
                if (new FileInfo(current).ResolveLinkTarget(true) is { } target)
                    current = target.FullName;
            }
        }
        return System.IO.Path.GetFullPath(current);
    }

    private async Task Import(string path)
    {
        if (Directory.Exists(path))
        {
            await OpenWorkspace(System.IO.Path.GetFullPath(path));
            return;
        }
        if (File.Exists(path) && WorkspaceTreeService.IsSupportedDocument(path))
        {
            await OpenDocument(System.IO.Path.GetFullPath(path));
            return;
        }
        ShowError($"无法打开：{path}");
    }

    private async Task OpenDocument(string path, bool example = false)
    {
        var request = ++documentRequest;
        documentReloadPending = false;
        try
        {
            var text = await LiveFileWatcherService.ReadAsync(path);
            if (request != documentRequest)
                return;

            documentWatcher?.Dispose();
            documentWatcher = example ? null : new LiveFileWatcherService(
                System.IO.Path.GetDirectoryName(path)!, System.IO.Path.GetFileName(path), false,
                NotifyFilters.LastWrite | NotifyFilters.FileName | NotifyFilters.Size, async () => await ReloadDocument(path, request));
            UpdateMediaWatcher(example ? null : path);
            document = new Document(path, example ? "Folio 排版样张" : System.IO.Path.GetFileName(path),
                text, File.GetLastWriteTimeUtc(path), example,
                !example && WorkspaceTreeService.IsLatex(path) ? "latex" : "markdown");
            var shortTitle = example ? document.Name : System.IO.Path.GetFileNameWithoutExtension(path);
            DocumentName.Text = string.IsNullOrEmpty(shortTitle) ? document.Name : shortTitle;
            TitleSeparator.Visibility = Visibility.Visible;
            DocumentName.ToolTip = example ? null : path;
            Title = $"{document.Name} · Folio";
            SetWatchStatus(!example);
            Send(new { type = "document", document, live = false, progress = GetSavedProgress(document) });
            if (example)
            {
                UpdateRecent();
                return;
            }

            var existingIndex = state.Recent.FindIndex(recent => StringComparer.OrdinalIgnoreCase.Equals(recent, path));
            if (existingIndex < 0)
            {
                state.Recent.Insert(0, path);
                if (state.Recent.Count > 12)
                    state.Recent.RemoveAt(12);
            }
            else if (state.Reading.AutoPromoteRecent && existingIndex > 0)
            {
                state.Recent.RemoveAt(existingIndex);
                state.Recent.Insert(0, path);
            }
            UpdateRecent();
            SaveState();
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            if (request == documentRequest)
                ShowError($"无法读取 {System.IO.Path.GetFileName(path)}：{error.Message}");
        }
    }

    private async Task ReloadDocument(string path, int request)
    {
        if (request != documentRequest || document?.Path != path)
            return;
        if (reloadingRequest == request)
        {
            documentReloadPending = true;
            return;
        }

        reloadingRequest = request;
        try
        {
            while (true)
            {
                documentReloadPending = false;
                try
                {
                    var text = await LiveFileWatcherService.ReadAsync(path);
                    if (request != documentRequest || document?.Path != path)
                        return;

                    SetWatchStatus(true);
                    if (document.Text != text)
                    {
                        document = document with { Text = text, Updated = File.GetLastWriteTimeUtc(path) };
                        Send(new { type = "document", document, live = true });
                    }
                }
                catch (Exception error) when (error is IOException or UnauthorizedAccessException)
                {
                    if (request != documentRequest || document?.Path != path)
                        return;
                    SetWatchStatus(false, "等待文件恢复");
                }

                if (!documentReloadPending)
                    return;
            }
        }
        finally
        {
            if (reloadingRequest == request)
                reloadingRequest = 0;
        }
    }

    private async Task OpenWorkspace(string path, bool refresh = false, bool revealSidebar = true)
    {
        if (!refresh)
        {
            workspaceWatcher?.Dispose();
            workspaceWatcher = null;
        }
        var request = ++workspaceRequest;
        try
        {
            var entries = await Task.Run(() => WorkspaceTreeService.Scan(path));
            if (request != workspaceRequest)
                return;

            if (!refresh)
            {
                workspaceWatcher = new LiveFileWatcherService(path, "*", true,
                    NotifyFilters.FileName | NotifyFilters.DirectoryName, async () => await OpenWorkspace(path, refresh: true));
                state.Workspace = path;
                if (revealSidebar && !sidebarOpen)
                    SetSidebarOpen(true, animate: true, persist: false);
                SaveState();
            }
            workspace = entries;
            RenderWorkspace();
            if (!refresh && document is { IsExample: false, Path: { } docPath })
                UpdateMediaWatcher(docPath);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            if (request == workspaceRequest && !refresh)
                ShowError($"无法打开文件夹：{error.Message}");
        }
    }

    private void UpdateMediaWatcher(string? documentPath)
    {
        mediaWatcher?.Dispose();
        mediaWatcher = null;
        if (string.IsNullOrEmpty(documentPath))
            return;

        var watchRoot = GetMediaRoot(documentPath);
        if (!Directory.Exists(watchRoot))
            return;

        var docDir = System.IO.Path.GetDirectoryName(documentPath)!;
        mediaWatcher = new LiveFileWatcherService(
            watchRoot, "*.*", true,
            NotifyFilters.LastWrite | NotifyFilters.FileName | NotifyFilters.Size,
            paths =>
            {
                if (document?.Path != documentPath)
                    return;
                if (paths is null)
                {
                    Send(new { type = "refreshMedia", tick = DateTime.UtcNow.Ticks, paths = (string[]?)null });
                    return;
                }
                var changedImages = paths
                    .Where(p => ImageTypes.Contains(System.IO.Path.GetExtension(p)))
                    .Select(p => System.IO.Path.GetRelativePath(docDir, p).Replace('\\', '/'))
                    .Distinct(StringComparer.OrdinalIgnoreCase)
                    .ToArray();
                if (changedImages.Length > 0)
                    Send(new { type = "refreshMedia", tick = DateTime.UtcNow.Ticks, paths = changedImages });
            });
    }

    private void RenderWorkspace()
    {
        HideSidebarHover();
        WorkspaceSection.Visibility = workspace is null ? Visibility.Collapsed : Visibility.Visible;
        if (workspace is null)
        {
            WorkspaceTree.Items.Clear();
            return;
        }

        WorkspaceTitle.Text = workspace.Name;
        WorkspaceTitle.ToolTip = workspace.Path;
        var totalFiles = CountFiles(workspace);
        WorkspaceFilter.Visibility = totalFiles > 5 || WorkspaceFilter.Text.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
        var filter = WorkspaceFilter.Text.Trim();
        var expanded = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        CollectExpanded(WorkspaceTree.Items);
        WorkspaceTree.Items.Clear();
        foreach (var child in workspace.Children)
            if (Build(child) is { } childItem)
                WorkspaceTree.Items.Add(childItem);
        WorkspaceHint.Visibility = WorkspaceTree.Items.Count == 0 ? Visibility.Visible : Visibility.Collapsed;
        WorkspaceHint.Text = filter.Length > 0 ? "没有匹配的文档" : "文件夹内没有 Markdown / LaTeX 文档";

        static int CountFiles(WorkspaceEntry entry) =>
            (entry.IsFile ? 1 : 0) + entry.Children.Sum(CountFiles);

        void CollectExpanded(ItemCollection items)
        {
            foreach (TreeViewItem item in items)
            {
                if (item.IsExpanded)
                    expanded.Add(((WorkspaceEntry)item.Tag).Path);
                CollectExpanded(item.Items);
            }
        }

        TreeViewItem? Build(WorkspaceEntry entry)
        {
            if (entry.IsFile && !entry.Name.Contains(filter, StringComparison.OrdinalIgnoreCase))
                return null;
            var label = entry.IsFile && System.IO.Path.GetFileNameWithoutExtension(entry.Name) is { Length: > 0 } stem ? stem : entry.Name;
            var item = new TreeViewItem
            {
                Header = label,
                Tag = entry,
                Style = WorkspaceTree.ItemContainerStyle,
                ContextMenu = BuildPathContextMenu(entry.Path)
            };
            foreach (var child in entry.Children)
                if (Build(child) is { } childItem)
                    item.Items.Add(childItem);

            if (!entry.IsFile && item.Items.Count == 0)
                return null;

            item.IsExpanded = !entry.IsFile && (filter.Length > 0 || expanded.Contains(entry.Path));
            return item;
        }
    }

    private ContextMenu BuildPathContextMenu(string path)
    {
        var menu = new ContextMenu();
        var reveal = new MenuItem { Header = "在资源管理器中显示" };
        reveal.Click += (_, _) => RevealInExplorer(path);
        var copy = new MenuItem { Header = "复制完整路径" };
        copy.Click += (_, _) => Clipboard.SetText(path);
        menu.Items.Add(reveal);
        menu.Items.Add(copy);
        return menu;
    }

    private void RevealInExplorer(string path)
    {
        try
        {
            var winDir = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
            var explorer = System.IO.Path.Combine(winDir, "explorer.exe");
            var arg = File.Exists(path) ? $"/select,\"{path}\"" : $"\"{path}\"";
            Process.Start(new ProcessStartInfo(explorer, arg) { UseShellExecute = false });
        }
        catch (Exception error) when (error is System.ComponentModel.Win32Exception or IOException)
        {
            ShowError($"无法打开资源管理器：{error.Message}");
        }
    }

    private void OnTreeRowMouseDown(object sender, MouseButtonEventArgs args)
    {
        var item = (TreeViewItem)((FrameworkElement)sender).TemplatedParent;
        if (((WorkspaceEntry)item.Tag).IsFile)
            return;

        args.Handled = true;
        if (args.ClickCount != 1)
            return;

        HideSidebarHover();
        item.IsExpanded = !item.IsExpanded;
    }

    private void OnTreeRowMouseEnter(object sender, MouseEventArgs args)
    {
        var row = (FrameworkElement)sender;
        var item = (TreeViewItem)row.TemplatedParent;
        var entry = (WorkspaceEntry)item.Tag;
        var label = (TextBlock)item.Template.FindName("ItemLabel", item);
        BeginSidebarHover(new SidebarHover(row, label, entry.Path, entry.IsFile));
    }

    private void HoverRecentRow(object sender, MouseEventArgs args)
    {
        var row = (Button)sender;
        var label = (TextBlock)((Grid)((Grid)row.Content).Children[1]).Children[0];
        BeginSidebarHover(new SidebarHover(row, label, (string)row.Tag, IsFile: true));
    }

    private void LeaveSidebarRow(object sender, MouseEventArgs args)
    {
        if (ReferenceEquals(sidebarHover?.Row, sender))
            HideSidebarHover();
    }

    private void OnSidebarScroll(object sender, ScrollChangedEventArgs args)
    {
        if (ReferenceEquals(args.OriginalSource, sender) && args.VerticalChange != 0)
            HideSidebarHover();
    }

    private void BeginSidebarHover(SidebarHover hover)
    {
        HideSidebarHover();
        sidebarHover = hover;
        if (hoverTimer is null)
        {
            hoverTimer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(300) };
            hoverTimer.Tick += (_, _) =>
            {
                hoverTimer.Stop();
                if (sidebarHover is not { Row.IsMouseOver: true } current)
                    return;
                ShowHoverCard(current);
                if (SystemParameters.ClientAreaAnimation)
                    StartMarquee(current.Label);
            };
        }
        hoverTimer.Start();
    }

    private void HideSidebarHover()
    {
        hoverTimer?.Stop();
        SidebarHoverCard.IsOpen = false;
        if (sidebarHover is { } hover)
            ResetMarquee(hover.Label);
        sidebarHover = null;
    }

    private void ShowHoverCard(SidebarHover hover)
    {
        HoverCardTitle.Text = hover.Label.Text;
        HoverCardFormatBadge.Visibility = hover.IsFile ? Visibility.Visible : Visibility.Collapsed;
        if (hover.IsFile)
        {
            HoverCardFormat.Text = WorkspaceTreeService.IsLatex(hover.Path) ? "TeX" : "MD";
            HoverCardTime.Text = File.Exists(hover.Path) ? $"修改于 {File.GetLastWriteTime(hover.Path):yyyy-MM-dd HH:mm}" : "文件已移除";
        }
        else
        {
            HoverCardTime.Text = "文件夹";
        }

        var folder = System.IO.Path.GetDirectoryName(hover.Path) ?? hover.Path;
        if (workspace is { } currentWorkspace)
        {
            var relative = System.IO.Path.GetRelativePath(currentWorkspace.Path, folder);
            if (!System.IO.Path.IsPathRooted(relative) && relative != ".." && !relative.StartsWith(@"..\", StringComparison.Ordinal))
                folder = relative == "." ? currentWorkspace.Name : $"{currentWorkspace.Name} / {relative.Replace('\\', '/')}";
        }
        HoverCardFolder.Text = folder;
        SidebarHoverCard.VerticalOffset = hover.Row.TranslatePoint(new Point(0, 0), Sidebar).Y - 4;
        SidebarHoverCard.IsOpen = true;
    }

    private static void StartMarquee(TextBlock label)
    {
        var viewport = (Grid)label.Parent;
        var text = new FormattedText(label.Text, System.Globalization.CultureInfo.CurrentCulture, label.FlowDirection,
            new Typeface(label.FontFamily, label.FontStyle, label.FontWeight, label.FontStretch),
            label.FontSize, label.Foreground, VisualTreeHelper.GetDpi(label).PixelsPerDip);
        var overflow = Math.Ceiling(text.WidthIncludingTrailingWhitespace) - viewport.ActualWidth;
        if (overflow <= 1)
            return;

        label.TextTrimming = TextTrimming.None;
        label.Margin = new Thickness(0, 0, -overflow, 0);
        var travelTime = TimeSpan.FromSeconds(Math.Clamp(overflow / 48, 0.7, 5));
        var pause = travelTime + TimeSpan.FromMilliseconds(650);
        var animation = new DoubleAnimationUsingKeyFrames();
        animation.KeyFrames.Add(new LinearDoubleKeyFrame(0, TimeSpan.Zero));
        animation.KeyFrames.Add(new LinearDoubleKeyFrame(-overflow, travelTime));
        animation.KeyFrames.Add(new LinearDoubleKeyFrame(-overflow, pause));
        animation.KeyFrames.Add(new EasingDoubleKeyFrame(0, pause + TimeSpan.FromMilliseconds(300), new CubicEase()));
        var transform = new TranslateTransform();
        label.RenderTransform = transform;
        animation.Completed += (_, _) =>
        {
            if (ReferenceEquals(label.RenderTransform, transform))
                ResetMarquee(label);
        };
        transform.BeginAnimation(TranslateTransform.XProperty, animation);
    }

    private static void ResetMarquee(TextBlock label)
    {
        label.ClearValue(UIElement.RenderTransformProperty);
        label.Margin = new Thickness(0);
        label.TextTrimming = TextTrimming.CharacterEllipsis;
    }

    private void CloseWorkspace(object sender, RoutedEventArgs args)
    {
        workspaceRequest++;
        workspaceWatcher?.Dispose();
        workspaceWatcher = null;
        workspace = null;
        state.Workspace = null;
        WorkspaceFilter.Text = "";
        if (document is { IsExample: false, Path: { } docPath })
            UpdateMediaWatcher(docPath);
        RenderWorkspace();
        SaveState();
    }

    private void GoHome()
    {
        documentRequest++;
        documentReloadPending = false;
        documentWatcher?.Dispose();
        documentWatcher = null;
        mediaWatcher?.Dispose();
        mediaWatcher = null;
        document = null;
        DocumentName.Text = "";
        TitleSeparator.Visibility = Visibility.Collapsed;
        DocumentName.ToolTip = null;
        Title = "Folio";
        SetWatchStatus(false);
        UpdateRecent();
        Send(new { type = "home" });
    }

    private void UpdateRecent()
    {
        var activePath = document is { IsExample: false } ? document.Path : null;
        var recent = state.Recent
            .Select(path => new RecentDocument(path, StringComparer.OrdinalIgnoreCase.Equals(path, activePath)))
            .ToArray();
        RecentEmptyHint.Visibility = recent.Length == 0 ? Visibility.Visible : Visibility.Collapsed;
        ClearRecentButton.Visibility = recent.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
        RecentFiles.ItemsSource = recent;
        Send(new { type = "recent", recent });
    }

    private void RemoveRecent(string path)
    {
        if (state.Recent.RemoveAll(recent => StringComparer.OrdinalIgnoreCase.Equals(recent, path)) == 0)
            return;
        UpdateRecent();
        SaveState();
    }

    private void ClearRecent()
    {
        if (state.Recent.Count == 0)
            return;
        state.Recent.Clear();
        UpdateRecent();
        SaveState();
    }

    private void SetWatchStatus(bool active, string message = "")
    {
        var text = active ? "实时同步" : message;
        WatchStatus.Text = text;
        WatchBadge.Visibility = string.IsNullOrEmpty(text) ? Visibility.Collapsed : Visibility.Visible;
        WatchDot.Visibility = active ? Visibility.Visible : Visibility.Collapsed;
    }

    private void ShowError(string message)
    {
        if (canvasReady)
        {
            Send(new { type = "error", message });
            return;
        }
        HostError.Text = message;
        HostError.Visibility = Visibility.Visible;
    }

    private void SaveState()
    {
        try
        {
            storage.Save(state);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            ShowError($"无法保存阅读状态：{error.Message}");
        }
    }

    private double? GetSavedProgress(Document current) =>
        state.Reading.RememberProgress && !current.IsExample && current.Path is { } path &&
        state.ReadingProgress.TryGetValue(path, out var ratio) ? ratio : null;

    private void SaveProgress(string path, double ratio)
    {
        if (!state.Reading.RememberProgress || string.IsNullOrWhiteSpace(path) || !double.IsFinite(ratio))
            return;
        if (ratio <= 0.005)
        {
            if (state.ReadingProgress.Remove(path))
                SaveState();
            return;
        }
        state.ReadingProgress[path] = Math.Clamp(ratio, 0, 1);
        if (state.ReadingProgress.Count > 50)
            state.ReadingProgress.Remove(state.ReadingProgress.Keys.First(key => !StringComparer.OrdinalIgnoreCase.Equals(key, path)));
        SaveState();
    }

    private void OnWindowClosing(object? sender, System.ComponentModel.CancelEventArgs args)
    {
        var bounds = RestoreBounds;
        if (!bounds.IsEmpty)
            state.Window = new WindowPlacement(bounds.Left, bounds.Top, bounds.Width, bounds.Height, WindowState == WindowState.Maximized);
        state.SidebarOpen = sidebarOpen;
        SaveState();

        if (followsSystem)
        {
            SystemThemeWatcher.UnWatch(this);
            followsSystem = false;
        }
    }

    private void CloseWindow(object? sender, EventArgs args)
    {
        HideSidebarHover();
        documentRequest++;
        workspaceRequest++;
        canvasReady = false;
        windowSource?.RemoveHook(OnWindowMessage);
        windowSource = null;
        accentService.Changed -= OnSystemAccentChanged;
        accentService.Dispose();
        ApplicationThemeManager.Changed -= OnThemeChanged;
        documentWatcher?.Dispose();
        workspaceWatcher?.Dispose();
        mediaWatcher?.Dispose();
        Canvas.Dispose();
    }

    private async void ChooseFile(object sender, RoutedEventArgs args)
    {
        var dialog = new OpenFileDialog { Filter = "文档 (*.md;*.markdown;*.tex)|*.md;*.markdown;*.tex|Markdown (*.md;*.markdown)|*.md;*.markdown|LaTeX (*.tex)|*.tex" };
        if (dialog.ShowDialog(this) == true)
            await OpenDocument(dialog.FileName);
    }

    private async void ChooseFolder(object sender, RoutedEventArgs args)
    {
        var dialog = new OpenFolderDialog { Title = "打开文档工作区" };
        if (dialog.ShowDialog(this) == true)
            await OpenWorkspace(dialog.FolderName);
    }

    private async void OpenRecentFile(object sender, RoutedEventArgs args) => await OpenDocument((string)((FrameworkElement)sender).Tag);
    private void RemoveRecentFile(object sender, RoutedEventArgs args) => RemoveRecent((string)((FrameworkElement)sender).Tag);
    private void ClearRecentFiles(object sender, RoutedEventArgs args) => ClearRecent();
    private void ReturnHome(object sender, RoutedEventArgs args) => GoHome();
    private void FilterWorkspace(object sender, TextChangedEventArgs args) => RenderWorkspace();
    private async void SelectWorkspaceFile(object sender, RoutedPropertyChangedEventArgs<object> args)
    {
        if (args.NewValue is TreeViewItem { Tag: WorkspaceEntry { IsFile: true } entry })
            await OpenDocument(entry.Path);
    }
    private void ToggleSidebar(object sender, RoutedEventArgs args) => SetSidebarOpen(!sidebarOpen, animate: true);

    private void SetSidebarOpen(bool open, bool animate, bool persist = true)
    {
        HideSidebarHover();
        sidebarOpen = open;
        if (state.SidebarOpen != open)
        {
            state.SidebarOpen = open;
            if (persist)
                SaveState();
        }

        var label = open ? "隐藏侧栏" : "展开侧栏";
        SidebarToggleButton.ToolTip = $"{label} (Ctrl+B)";
        AutomationProperties.SetName(SidebarToggleButton, label);

        var reduceMotion = !animate || !SystemParameters.ClientAreaAnimation;

        // Single-shot layout & Win32 clip update: zero per-frame SetWindowRgn calls during prose transition.
        SidebarHost.Visibility = open ? Visibility.Visible : Visibility.Collapsed;
        SidebarHost.IsHitTestVisible = open;
        SheetContainer.Margin = open
            ? new Thickness(SidebarExpandedWidth, 0, SheetOuterMargin, SheetOuterMargin)
            : new Thickness(SheetOuterMargin, 0, SheetOuterMargin, SheetOuterMargin);
        UpdateCanvasRegion();

        Send(new { type = "sidebar", open, inset = open ? (int)SidebarInsetDip : 0, instant = reduceMotion });

        var targetScaleY = open ? 1.0 : 0.52;
        var targetOffsetX = open ? 0.0 : -1.2;
        if (reduceMotion)
        {
            SidebarDividerScale.BeginAnimation(ScaleTransform.ScaleYProperty, null);
            SidebarDividerOffset.BeginAnimation(TranslateTransform.XProperty, null);
            SidebarSlide.BeginAnimation(TranslateTransform.XProperty, null);
            Sidebar.BeginAnimation(OpacityProperty, null);
            SidebarDividerScale.ScaleY = targetScaleY;
            SidebarDividerOffset.X = targetOffsetX;
            SidebarSlide.X = 0;
            Sidebar.Opacity = 1;
            return;
        }

        var ease = new CubicEase { EasingMode = EasingMode.EaseOut };
        var iconDuration = TimeSpan.FromMilliseconds(140);
        SidebarDividerScale.BeginAnimation(ScaleTransform.ScaleYProperty,
            new DoubleAnimation { To = targetScaleY, Duration = iconDuration, EasingFunction = ease });
        SidebarDividerOffset.BeginAnimation(TranslateTransform.XProperty,
            new DoubleAnimation { To = targetOffsetX, Duration = iconDuration, EasingFunction = ease });

        if (open)
        {
            var revealDuration = TimeSpan.FromMilliseconds(150);
            SidebarSlide.BeginAnimation(TranslateTransform.XProperty,
                new DoubleAnimation { From = -12, To = 0, Duration = revealDuration, EasingFunction = ease });
            Sidebar.BeginAnimation(OpacityProperty,
                new DoubleAnimation { From = 0.25, To = 1, Duration = revealDuration, EasingFunction = ease });
        }
        else
        {
            SidebarSlide.BeginAnimation(TranslateTransform.XProperty, null);
            Sidebar.BeginAnimation(OpacityProperty, null);
            SidebarSlide.X = 0;
            Sidebar.Opacity = 1;
        }
    }
    private void OpenFind(object sender, RoutedEventArgs args) => Send(new { type = "panel", panel = "find" });
    private void OpenTypography(object sender, RoutedEventArgs args) => Send(new { type = "panel", panel = "typography" });
    private void OpenTheme(object sender, RoutedEventArgs args) => Send(new { type = "panel", panel = "theme" });

    private void OnWindowKey(object sender, KeyEventArgs args)
    {
        if (Keyboard.Modifiers != ModifierKeys.Control)
            return;

        switch (args.Key)
        {
            case Key.O: ChooseFile(sender, args); break;
            case Key.F: OpenFind(sender, args); break;
            case Key.B: ToggleSidebar(sender, args); break;
            case Key.Home: GoHome(); break;
            default: return;
        }
        args.Handled = true;
    }

    private void DragOverWindow(object sender, DragEventArgs args)
    {
        args.Effects = args.Data.GetData(DataFormats.FileDrop) is string[] { Length: > 0 } paths &&
            (Directory.Exists(paths[0]) || WorkspaceTreeService.IsSupportedDocument(paths[0])) ? DragDropEffects.Copy : DragDropEffects.None;
        args.Handled = true;
    }

    private async void DropOnWindow(object sender, DragEventArgs args)
    {
        args.Handled = true;
        if (args.Data.GetData(DataFormats.FileDrop) is string[] { Length: > 0 } paths)
            await Import(paths[0]);
    }

    private void UpdateCanvasRegion(object? sender = null, SizeChangedEventArgs? args = null)
    {
        var handle = Canvas.Handle;
        if (handle == IntPtr.Zero || Canvas.ActualWidth <= 0 || Canvas.ActualHeight <= 0)
            return;
        var dpi = VisualTreeHelper.GetDpi(Canvas);
        var left = sidebarOpen ? (int)Math.Round(SidebarInsetDip * dpi.DpiScaleX) : 0;
        var width = Math.Max(left + 1, (int)Math.Ceiling(Canvas.ActualWidth * dpi.DpiScaleX));
        var height = Math.Max(1, (int)Math.Ceiling(Canvas.ActualHeight * dpi.DpiScaleY));
        if (left == lastRegionLeft && width == lastRegionWidth && height == lastRegionHeight)
            return;
        lastRegionLeft = left;
        lastRegionWidth = width;
        lastRegionHeight = height;
        var diameter = Math.Max(2, (int)Math.Round(18 * dpi.DpiScaleX));
        var region = CreateRoundRectRgn(left, 0, width + 1, height + 1, diameter, diameter);
        if (region == IntPtr.Zero)
            return;
        if (SetWindowRgn(handle, region, true) == 0)
            DeleteObject(region);
    }

    [DllImport("gdi32.dll")]
    private static extern IntPtr CreateRoundRectRgn(int left, int top, int right, int bottom, int ellipseWidth, int ellipseHeight);

    [DllImport("gdi32.dll")]
    private static extern bool DeleteObject(IntPtr hObject);

    [DllImport("user32.dll")]
    private static extern int SetWindowRgn(IntPtr hWnd, IntPtr hRgn, bool redraw);
}
