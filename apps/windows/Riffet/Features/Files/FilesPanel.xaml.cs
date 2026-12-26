using System.ComponentModel;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Riffet.Shell;
using Riffet.Theme;
using Riffet.Theme.Generated;
using Riffet.Core.State;

namespace Riffet.Features.Files;

public sealed partial class FilesPanel : UserControl
{
    private sealed record FileEntry(string Path, string Name, bool IsDirectory)
    {
        public override string ToString() => Name;
    }

    private sealed record HostFileEntry(string Path, string Name, string Kind);
    private sealed record HostFilePreview(string Content, bool Binary, bool Truncated);

    private AppModel? _model;
    private ProjectLocation? _project;
    private FileEntry? _file;
    private HtmlPreviewHost? _preview;
    private CancellationTokenSource? _read;
    private bool _active;

    public Thickness PanelPadding => new(Space.Sm);

    public FilesPanel()
    {
        InitializeComponent();
        // Retain TreeView's expand/collapse, selection and keyboard automation.
        var tree = DirectoryTree.Resources;
        tree["TreeViewItemMinHeight"] = InterfaceStyles.Riffet.SidebarRow;
        tree["TreeViewItemPresenterMargin"] = new Thickness(0);
        tree["ControlCornerRadius"] = new CornerRadius(InterfaceStyles.Riffet.ControlRadius);
        tree["TreeViewItemForeground"] = ThemeManager.Brush("RiffetFg2Brush");
        tree["TreeViewItemForegroundSelected"] = ThemeManager.Brush("RiffetFgBrush");
        tree["TreeViewItemBackgroundPointerOver"] = ThemeManager.Brush("RiffetBgHoverBrush");
        tree["TreeViewItemBackgroundPressed"] = tree["TreeViewItemBackgroundSelected"] =
            tree["TreeViewItemBackgroundSelectedPointerOver"] = tree["TreeViewItemBackgroundSelectedPressed"] =
            ThemeManager.Brush("RiffetBgActiveBrush");
        tree["TreeViewItemSelectionIndicatorForeground"] = tree["TreeViewItemSelectionIndicatorForegroundPointerOver"] =
            tree["TreeViewItemSelectionIndicatorForegroundPressed"] = ThemeManager.Brush("RiffetPrimaryBrush");

        Unloaded += (_, _) => ClosePreview();
        Loaded += (_, _) =>
        {
            if (_active && PreviewButton.IsChecked == true) _ = ShowPreviewAsync();
        };
    }

    internal void Bind(AppModel model)
    {
        if (_model is not null) _model.Workbench.PropertyChanged -= WorkbenchChanged;
        _model = model;
        if (_active) model.Workbench.PropertyChanged += WorkbenchChanged;
        RefreshProject();
    }

    internal void SetActive(bool active)
    {
        if (_model is null || active == _active) return;
        _active = active;
        if (active)
        {
            _model.Workbench.PropertyChanged += WorkbenchChanged;
            RefreshProject();
            if (PreviewButton.IsChecked == true) _ = ShowPreviewAsync();
        }
        else
        {
            _model.Workbench.PropertyChanged -= WorkbenchChanged;
            ClosePreview();
        }
    }

    private void WorkbenchChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName is nameof(WorkbenchState.SelectedSession) or nameof(WorkbenchState.CurrentServer) or nameof(WorkbenchState.ConnectionState))
            RefreshProject();
    }

    private void RefreshProject()
    {
        var project = ProjectLocation.From(_model);
        if (!_active) return;
        if (project is not null && project == _project) return;
        _project = project;
        WebButton.Visibility = project is null && _model?.ActiveServer is not null
            ? Visibility.Visible : Visibility.Collapsed;
        ResetFile();
        DirectoryTree.RootNodes.Clear();
        if (project is null)
        {
            ShowStatus(_model?.Workbench.SelectedSession is null
                ? "打开会话以查看项目文件。" : "此服务器的文件可在 Web 中查看。");
            return;
        }
        ShowStatus(null);
        DirectoryTree.RootNodes.Add(new TreeViewNode
        {
            Content = new FileEntry("", project.Name, true),
            HasUnrealizedChildren = true,
        });
    }

    private async void ExpandDirectory(TreeView sender, TreeViewExpandingEventArgs args)
    {
        var node = args.Node;
        if (!node.HasUnrealizedChildren || node.Content is not FileEntry directory
            || _project is not { } project || _model is not { } model) return;
        node.HasUnrealizedChildren = false;
        try
        {
            var entries = await Task.Run(() => model.Host.FilesList(project.ProjectId, directory.Path).ReadData<HostFileEntry[]>()
                .Select(entry => new FileEntry(entry.Path, entry.Name, entry.Kind == "directory"))
                .OrderByDescending(entry => entry.IsDirectory)
                .ThenBy(entry => entry.ToString(), StringComparer.OrdinalIgnoreCase)
                .ToArray());
            if (project != _project || model != _model) return;
            foreach (var entry in entries)
                node.Children.Add(new TreeViewNode { Content = entry, HasUnrealizedChildren = entry.IsDirectory });
        }
        catch (IOException ex)
        {
            if (project != _project || model != _model) return;
            node.HasUnrealizedChildren = true;
            ShowStatus(ex.Message);
        }
    }

    private async void OpenFile(TreeView sender, TreeViewItemInvokedEventArgs args)
    {
        var item = args.InvokedItem is TreeViewNode node ? node.Content : args.InvokedItem;
        if (item is not FileEntry { IsDirectory: false } entry || _project is not { } project
            || _model is not { } model) return;

        ResetFile();
        ShowStatus(null);
        _file = entry;
        FileToolbar.Visibility = Visibility.Visible;
        Breadcrumb.ItemsSource = new[] { project.Name }.Concat(RelativeParts(entry.Path)).ToArray();

        using var request = new CancellationTokenSource();
        _read = request;
        try
        {
            var preview = await Task.Run(() => model.Host.FilesRead(project.ProjectId, entry.Path)
                .ReadData<HostFilePreview>(), request.Token);
            if (request.IsCancellationRequested) return;
            if (preview.Binary) throw new IOException("此文件没有文本预览。");
            Code.Text = preview.Content;
            Code.Visibility = Visibility.Visible;
            PreviewButton.Visibility = !preview.Truncated && PreviewKind(entry.Path) is not null
                ? Visibility.Visible : Visibility.Collapsed;
            if (preview.Truncated) ShowStatus("文件预览已截断。");
        }
        catch (OperationCanceledException) when (request.IsCancellationRequested) { }
        catch (IOException ex)
        {
            if (!request.IsCancellationRequested) ShowStatus(ex.Message);
        }
        finally
        {
            if (ReferenceEquals(_read, request)) _read = null;
        }
    }

    private void OpenBreadcrumb(BreadcrumbBar sender, BreadcrumbBarItemClickedEventArgs args)
    {
        if (DirectoryTree.RootNodes.FirstOrDefault() is not { } node
            || _file is not { } file) return;
        var parts = RelativeParts(file.Path);
        if (args.Index >= parts.Length) return;
        for (var i = 0; i < args.Index; i++)
        {
            var next = node.Children.FirstOrDefault(child =>
                child.Content is FileEntry entry && entry.Name == parts[i]);
            if (next is null) return;
            node.IsExpanded = true;
            node = next;
        }
        node.IsExpanded = true;
        DirectoryTree.SelectedNode = node;
    }

    private static string[] RelativeParts(string path) => path.Split('/', StringSplitOptions.RemoveEmptyEntries);

    private async void OpenWeb(object sender, RoutedEventArgs args)
    {
        if (_model is { } model && !await model.WebHandoff.OpenAsync(new WebPageTarget(WebPageKind.Home)))
            ShowStatus("无法打开服务器网页。");
    }

    private async void TogglePreview(object sender, RoutedEventArgs args)
    {
        if (PreviewButton.IsChecked == true) await ShowPreviewAsync();
        else ClosePreview();
    }

    private async Task ShowPreviewAsync()
    {
        if (!_active || !IsLoaded || _preview is not null
            || _file is not { } file || PreviewKind(file.Path) is not bool mermaid) return;
        var preview = new HtmlPreviewHost();
        _preview = preview;
        Preview.Content = preview.View;
        Code.Visibility = Visibility.Collapsed;
        try
        {
            await preview.ShowAsync(Code.Text, mermaid);
        }
        catch (Exception ex)
        {
            if (_preview != preview) return;
            ClosePreview();
            PreviewButton.IsChecked = false;
            ShowStatus(ex.Message);
        }
    }

    private static bool? PreviewKind(string path) => Path.GetExtension(path).ToLowerInvariant() switch
    {
        ".html" or ".htm" => false,
        ".mmd" or ".mermaid" => true,
        _ => null,
    };

    private void ClosePreview()
    {
        if (_preview is not { } preview) return;
        _preview = null;
        Preview.Content = null;
        preview.Dispose();
        Code.Visibility = Visibility.Visible;
    }

    private void ResetFile()
    {
        _read?.Cancel();
        _file = null;
        ClosePreview();
        Code.Text = "";
        Code.Visibility = Visibility.Collapsed;
        FileToolbar.Visibility = Visibility.Collapsed;
        PreviewButton.Visibility = Visibility.Collapsed;
        PreviewButton.IsChecked = false;
    }

    private void ShowStatus(string? text)
    {
        Status.Text = text ?? "";
        Status.Visibility = text is null ? Visibility.Collapsed : Visibility.Visible;
    }
}
