using System.ComponentModel;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Riffet.Shell;
using Riffet.Theme;
using Riffet.Theme.Generated;
using Riffet.Core.State;
using Riffet.Core.Bridge;

namespace Riffet.Features.Files;

public sealed partial class FilesPanel : UserControl
{
    private sealed record FileEntry(string Path, string Name, bool IsDirectory)
    {
        public override string ToString() => Name;
    }

    private sealed record HostFileEntry(string Path, string Name, string Kind);
    private sealed record HostFilePreview(string Content, string Hash, bool Binary, bool Truncated, bool Editable);
    private sealed record FileVersion(string Hash);

    private AppModel? _model;
    private ProjectLocation? _project;
    private FileEntry? _file;
    private HtmlPreviewHost? _preview;
    private CancellationTokenSource? _read;
    private bool _active;
    private bool _writing;
    private bool _confirming;
    private bool _conflict;
    private HostFilePreview? _document;
    private bool IsDirty => _document is { Editable: true } document && TextContent(Code.Text) != TextContent(document.Content);
    private bool MatchesProject => _project is not null && _project == ProjectLocation.From(_model);
    private bool CanSave => MatchesProject && IsDirty && !_writing && !_confirming && !_conflict;

    public Thickness PanelPadding => new(Space.Sm);

    public FilesPanel()
    {
        InitializeComponent();
        var save = new Microsoft.UI.Xaml.Input.KeyboardAccelerator
        {
            Key = Windows.System.VirtualKey.S,
            Modifiers = Windows.System.VirtualKeyModifiers.Control,
        };
        save.Invoked += async (_, args) =>
        {
            if (!CanSave) return;
            args.Handled = true;
            await SaveAsync();
        };
        Code.KeyboardAccelerators.Add(save);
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
        if (project is not null && project == _project)
        {
            if (_document is not null) ShowStatus(_conflict ? "文件已在服务器上修改。重新加载前可复制当前编辑内容。" : null);
            UpdateEditor();
            return;
        }
        if (_writing || IsDirty)
        {
            _read?.Cancel();
            ClosePreview();
            PreviewButton.IsChecked = false;
            ShowStatus("项目已切换，当前编辑仍保留。");
            UpdateEditor();
            return;
        }
        _project = project;
        DirectoryTree.IsEnabled = project is not null;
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
            || !MatchesProject || _project is not { } project || _model is not { } model) return;
        node.HasUnrealizedChildren = false;
        try
        {
            var entries = await Task.Run(() => model.Host.FilesList(project.BaseUrl, project.ProjectId, directory.Path).ReadData<HostFileEntry[]>()
                .Select(entry => new FileEntry(entry.Path, entry.Name, entry.Kind == "directory"))
                .OrderByDescending(entry => entry.IsDirectory)
                .ThenBy(entry => entry.ToString(), StringComparer.OrdinalIgnoreCase)
                .ToArray());
            if (!MatchesProject || project != _project || model != _model) return;
            foreach (var entry in entries)
                node.Children.Add(new TreeViewNode { Content = entry, HasUnrealizedChildren = entry.IsDirectory });
        }
        catch (IOException ex)
        {
            if (!MatchesProject || project != _project || model != _model) return;
            node.HasUnrealizedChildren = true;
            ShowStatus(ex.Message);
        }
    }

    private async void OpenFile(TreeView sender, TreeViewItemInvokedEventArgs args)
    {
        var item = args.InvokedItem is TreeViewNode node ? node.Content : args.InvokedItem;
        if (item is not FileEntry { IsDirectory: false } entry || _project is not { } project
            || _model is not { } model || !MatchesProject || _writing || _confirming || (_file == entry && _document is not null)) return;
        if (!await CanDiscardAsync() || project != ProjectLocation.From(model) || model != _model) return;
        await ReadFileAsync(model, project, entry);
    }

    private async Task ReadFileAsync(AppModel model, ProjectLocation project, FileEntry entry)
    {
        ResetFile();
        ShowStatus(null);
        _file = entry;
        FileToolbar.Visibility = Visibility.Visible;
        Breadcrumb.ItemsSource = new[] { project.Name }.Concat(RelativeParts(entry.Path)).ToArray();

        using var request = new CancellationTokenSource();
        _read = request;
        try
        {
            var preview = await Task.Run(() => model.Host.FilesRead(project.BaseUrl, project.ProjectId, entry.Path)
                .ReadData<HostFilePreview>(), request.Token);
            if (request.IsCancellationRequested || model != _model || project != _project || !MatchesProject) return;
            if (preview.Binary) throw new IOException("此文件没有文本预览。");
            _document = preview;
            Code.Text = preview.Content;
            UpdateEditor();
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

    private async Task<bool> CanDiscardAsync()
    {
        if (_writing || _confirming) return false;
        if (!IsDirty) return true;
        if (XamlRoot is not { } root) return false;

        _confirming = true;
        UpdateEditor();
        try
        {
            var dialog = new ContentDialog
            {
                XamlRoot = root,
                Title = "放弃修改？",
                PrimaryButtonText = "放弃修改",
                CloseButtonText = "取消",
                DefaultButton = ContentDialogButton.Close,
            };
            return await dialog.ShowAsync() == ContentDialogResult.Primary;
        }
        finally
        {
            _confirming = false;
            UpdateEditor();
        }
    }

    private async void ReloadFile(object sender, RoutedEventArgs args)
    {
        if (_model is not { } model || _project is not { } project || _file is not { } file
            || !await CanDiscardAsync() || model != _model || project != _project) return;
        ResetFile();
        if (project == ProjectLocation.From(model)) await ReadFileAsync(model, project, file);
        else RefreshProject();
    }

    private async void SaveFile(object sender, RoutedEventArgs args) => await SaveAsync();

    private async Task SaveAsync()
    {
        if (!CanSave || _model is not { } model || _project is not { } project
            || _file is not { } file || _document is not { } document) return;
        // WinUI normalizes line breaks in the editor. Keep the original file convention on save.
        var content = TextContent(Code.Text);
        if (document.Content.Contains("\r\n", StringComparison.Ordinal))
            content = content.Replace("\n", "\r\n", StringComparison.Ordinal);
        else if (document.Content.Contains('\r') && !document.Content.Contains('\n'))
            content = content.Replace('\n', '\r');
        _writing = true;
        UpdateEditor();
        try
        {
            var result = await Task.Run(() => model.Host.FilesSave(project.BaseUrl, project.ProjectId,
                file.Path, content, document.Hash));
            if (model != _model || project != _project || file != _file) return;
            if (!result.Ok && result.Error?.Code == "FILE_CHANGED")
            {
                _conflict = true;
                ShowStatus("文件已在服务器上修改。重新加载前可复制当前编辑内容。");
                return;
            }
            var saved = result.ReadData<FileVersion>();
            _document = document with { Content = content, Hash = saved.Hash };
            ShowStatus(null);
        }
        catch (IOException ex)
        {
            if (model == _model && project == _project && file == _file) ShowStatus(ex.Message);
        }
        finally
        {
            _writing = false;
            if (!MatchesProject) RefreshProject();
            UpdateEditor();
        }
    }

    private void DocumentChanged(object sender, TextChangedEventArgs args) => UpdateEditor();

    private static string TextContent(string text) => text.Replace("\r\n", "\n").Replace('\r', '\n');

    private void UpdateEditor()
    {
        if (SaveButton is null || ReloadButton is null) return;
        var editable = _document is { Editable: true, Binary: false, Truncated: false };
        Code.IsReadOnly = !editable || !MatchesProject || _confirming;
        SaveButton.Visibility = editable ? Visibility.Visible : Visibility.Collapsed;
        SaveButton.IsEnabled = CanSave;
        ReloadButton.Content = MatchesProject ? "重新加载" : "放弃修改";
        ReloadButton.Visibility = _conflict || !MatchesProject && IsDirty ? Visibility.Visible : Visibility.Collapsed;
        ReloadButton.IsEnabled = !_writing && !_confirming;
        DirectoryTree.IsEnabled = MatchesProject && !_writing && !_confirming;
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
        _document = null;
        _conflict = false;
        ClosePreview();
        Code.Text = "";
        Code.Visibility = Visibility.Collapsed;
        FileToolbar.Visibility = Visibility.Collapsed;
        PreviewButton.Visibility = Visibility.Collapsed;
        PreviewButton.IsChecked = false;
        UpdateEditor();
    }

    private void ShowStatus(string? text)
    {
        Status.Text = text ?? "";
        Status.Visibility = text is null ? Visibility.Collapsed : Visibility.Visible;
    }
}
