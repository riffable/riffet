using System.Collections.ObjectModel;
using System.Text;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Media.Imaging;
using Riffet.Core.Bridge;
using Riffet.Shell;
using Riffet.Theme;
using Riffet.Theme.Generated;

namespace Riffet.Features.Transcript;

public sealed partial class TranscriptView : UserControl
{
    private readonly ObservableCollection<TranscriptRow> _rows = [];
    private readonly Dictionary<string, int> _indices = new(StringComparer.Ordinal);
    private readonly Dictionary<string, bool> _expansion = [];
    private ScrollViewer? _scroll;
    private long _extentToken;
    private bool _following = true;
    private bool _alignmentQueued;
    private bool _aligning;
    // A persistent list footer keeps unsubmitted selections and IME composition alive across streaming
    // frames and list virtualization. A new request revision always gets a fresh editor.
    private readonly StackPanel _requests = new()
    {
        Spacing = Space.Md,
        // ItemsStackPanel pins a short list's footer to the bottom. Reserve the gap inside
        // the footer so the card and its last action stay clear of the viewport edge.
        Padding = new Thickness(0, Space.Sm, 0, Space.Lg),
    };

    public bool HasRows => _rows.Count > 0;

    internal void SetInteractions(AppModel model, IReadOnlyList<InteractionRequestDto> requests)
    {
        var next = requests.Select(item => item.Key).ToHashSet();
        foreach (var card in _requests.Children.OfType<InteractionCard>().ToArray())
            if (!next.Contains(card.Key)) _requests.Children.Remove(card);
        foreach (var request in requests)
        {
            var card = _requests.Children.OfType<InteractionCard>().FirstOrDefault(item => item.Key == request.Key);
            if (card is null)
            {
                card = new InteractionCard();
                card.Bind(model, request);
                _requests.Children.Add(card);
            }
            card.SetConnected(model.WorkbenchFor(request.SessionId).IsConnected);
        }
        MessageList.Footer = _requests.Children.Count > 0 ? _requests : null;
        RefreshLatestButton();
        QueueAlignment();
    }

    internal string ExportMarkdown()
    {
        var markdown = new StringBuilder();
        foreach (var row in _rows)
        {
            var (title, body) = row switch
            {
                UserMessageRow message => (message.Sender ?? "用户", string.Join("\n",
                    new[] { message.Text, message.References, string.Join(" · ", (message.Attachments ?? []).Select(a => a.Name)) }
                        .Where(part => !string.IsNullOrWhiteSpace(part)))),
                AssistantMessageRow message => ("助手", message.Markdown),
                ThinkingRow thinking => ("思考过程", thinking.Markdown),
                ToolCallRow tool => (tool.Title, tool.Details),
                SubAgentRow agent => (agent.Title, agent.Details),
                StatusRow status => (status.Text, status.Detail),
                ProcessRow process => ("执行过程", process.Answer),
                _ => (null, null),
            };
            if (title is null) continue;
            markdown.Append("## ").AppendLine(title).AppendLine().AppendLine(body).AppendLine();
        }
        return markdown.ToString();
    }

    public TranscriptView()
    {
        InitializeComponent();
        MessageList.Padding = new Thickness(0, Space.Xl, 0, 0);
        _requests.SizeChanged += (_, _) =>
        {
            RefreshLatestButton();
            QueueAlignment();
        };
        LatestButton.Margin = new Thickness(0, 0, 0, Space.Sm);
        MessageList.ItemsSource = _rows;
        Loaded += (_, _) => AttachScrollViewer();
        Unloaded += (_, _) =>
        {
            DetachScrollViewer();
            InvalidateDownloads();
        };
    }

    public void Reset(WinHostClient? host = null, Conversation.ConversationTarget? target = null)
    {
        InvalidateDownloads();
        _downloadHost = host;
        _downloadTarget = target;
        _requests.Children.Clear();
        MessageList.Footer = null;
        _rows.Clear();
        _indices.Clear();
        _expansion.Clear();
        FollowLatest();
    }

    // The caller passes display rows from the shared timeline, in their visible order.
    public void ApplyRows(IReadOnlyList<TranscriptRow> rows)
    {
        var ids = new HashSet<string>(StringComparer.Ordinal);
        foreach (var row in rows)
        {
            if (!ids.Add(row.Id)) throw new ArgumentException("Transcript row IDs must be unique.", nameof(rows));
        }

        if (_expansion.Count > 0)
        {
            foreach (var process in rows.OfType<ProcessRow>())
                foreach (var item in process.Items) ids.Add(item.Id);
            foreach (var id in _expansion.Keys.ToArray())
                if (!ids.Contains(id)) _expansion.Remove(id);
        }

        var prefix = 0;
        while (prefix < _rows.Count && prefix < rows.Count && _rows[prefix].Id == rows[prefix].Id)
            prefix++;

        var suffix = 0;
        while (suffix < _rows.Count - prefix && suffix < rows.Count - prefix
            && _rows[_rows.Count - suffix - 1].Id == rows[rows.Count - suffix - 1].Id)
        {
            suffix++;
        }

        // Preserve containers at both ends when a history page is added or display groups change.
        var removeEnd = _rows.Count - suffix;
        for (var i = removeEnd - 1; i >= prefix; i--)
        {
            _indices.Remove(_rows[i].Id);
            _rows.RemoveAt(i);
        }
        for (var i = prefix; i < rows.Count - suffix; i++) _rows.Insert(i, rows[i]);
        for (var i = prefix; i < _rows.Count; i++) _indices[_rows[i].Id] = i;

        for (var i = 0; i < rows.Count; i++)
        {
            if (!SameContent(_rows[i], rows[i])) _rows[i] = rows[i];
        }
        QueueAlignment();
        RefreshLatestButton();
    }

    // Streaming deltas use the stable display row ID so completed rows stay realized as-is.
    public void UpsertRow(TranscriptRow row)
    {
        if (_indices.TryGetValue(row.Id, out var index))
        {
            if (SameContent(_rows[index], row)) return;
            _rows[index] = row;
        }
        else
        {
            _indices.Add(row.Id, _rows.Count);
            _rows.Add(row);
        }
        QueueAlignment();
        RefreshLatestButton();
    }

    private static bool SameContent(TranscriptRow current, TranscriptRow next) =>
        current == next ||
        current is UserMessageRow user && next is UserMessageRow incoming &&
            (user with { Attachments = incoming.Attachments }) == incoming &&
            (user.Attachments ?? []).SequenceEqual(incoming.Attachments ?? []) ||
        current is ToolCallRow tool && next is ToolCallRow other &&
            (tool with { Images = other.Images }) == other && (tool.Images ?? []).SequenceEqual(other.Images ?? []) ||
        current is ProcessRow prior && next is ProcessRow process &&
            (prior with { Items = process.Items }) == process && prior.Items.Count == process.Items.Count &&
            prior.Items.Zip(process.Items).All(pair => SameContent(pair.First, pair.Second));

    private void OnRowDataContextChanged(FrameworkElement sender, DataContextChangedEventArgs args)
    {
        if (sender is not ContentControl container) return;
        var gap = args.NewValue switch
        {
            UserMessageRow or AssistantMessageRow => Space.Xl,
            ProcessRow => Space.Lg,
            _ => Space.Sm,
        };
        container.Margin = new Thickness(0, 0, 0, gap);
        container.Content = RenderRow(args.NewValue as TranscriptRow);
    }

    private FrameworkElement? RenderRow(TranscriptRow? row) =>
        row switch
        {
            UserMessageRow message => new Border
            {
                HorizontalAlignment = HorizontalAlignment.Right,
                Margin = new Thickness(Space.Xxl, 0, 0, 0),
                Background = ThemeManager.Brush("RiffetAccentSoftBrush"),
                CornerRadius = new CornerRadius(InterfaceStyles.Riffet.FloatingRadius),
                Padding = new Thickness(Space.Lg, Space.Sm, Space.Lg, Space.Sm),
                Child = UserContent(message),
            },
            AssistantMessageRow message => ProseBlockRenderer.RenderAnswer(message),
            ThinkingRow thinking => Disclosure(thinking.Id, "思考过程", thinking.Markdown, markdown: true),
            ToolCallRow tool => RenderTool(tool),
            SubAgentRow agent => Disclosure(agent.Id, agent.Title, agent.Details),
            ImageRow image => InlineImage(image.Source),
            StatusRow status => Disclosure(status.Id, status.Text, status.Detail, danger: status.Danger),
            ProcessRow process => RenderProcess(process),
            _ => null,
        };

    private FrameworkElement UserContent(UserMessageRow message)
    {
        if (message.Sender is null && message.References is null && message.Attachments is not { Count: > 0 })
            return ProseBlockRenderer.PlainText(message.Text);
        var box = new StackPanel { Spacing = Space.Xs };
        if (!string.IsNullOrWhiteSpace(message.Sender)) box.Children.Add(Caption(message.Sender));
        if (!string.IsNullOrWhiteSpace(message.Text)) box.Children.Add(ProseBlockRenderer.PlainText(message.Text));
        if (message.References is not null) box.Children.Add(Caption(message.References));
        if (message.Attachments is { } files)
            foreach (var file in files) box.Children.Add(AttachmentRow(file));
        return box;
    }

    private static TextBlock Caption(string text)
    {
        var caption = ProseBlockRenderer.PlainText(text);
        RiffetFont.Caption().ApplyTo(caption);
        caption.Foreground = ThemeManager.Brush("RiffetFg2Brush");
        return caption;
    }

    private FrameworkElement RenderTool(ToolCallRow tool)
    {
        var row = Disclosure(tool.Id, tool.Title, tool.Details);
        if (tool.Images is not { Count: > 0 }) return row;
        var stack = new StackPanel { Spacing = Space.Sm, Children = { row } };
        foreach (var image in tool.Images) stack.Children.Add(InlineImage(image));
        return stack;
    }

    // Inline media only. The host bounds the encoded size. Never make requests to arbitrary image URLs.
    private static FrameworkElement InlineImage(string src)
    {
        var placeholder = Caption("图片无法显示");
        var split = src.IndexOf(',');
        if (split < 0 || src[..split] is not ("data:image/png;base64" or "data:image/jpeg;base64" or
            "data:image/gif;base64" or "data:image/webp;base64")) return placeholder;
        var holder = new Border { Child = placeholder };
        holder.Loaded += LoadAsync;
        async void LoadAsync(object sender, RoutedEventArgs args)
        {
            holder.Loaded -= LoadAsync;
            try
            {
                var bytes = await Task.Run(() => Convert.FromBase64String(src[(split + 1)..]));
                using var stream = new MemoryStream(bytes, writable: false).AsRandomAccessStream();
                var decoder = await Windows.Graphics.Imaging.BitmapDecoder.CreateAsync(stream);
                if ((ulong)decoder.PixelWidth * decoder.PixelHeight > FileBudget.InlineAttachmentBytes / 4) return;
                stream.Seek(0);
                var image = new BitmapImage();
                await image.SetSourceAsync(stream);
                var view = new Image { Source = image, Stretch = Stretch.Uniform, MaxWidth = image.PixelWidth,
                    MaxHeight = InterfaceStyles.Riffet.RightPanel, HorizontalAlignment = HorizontalAlignment.Left };
                AutomationProperties.SetName(view, "图片");
                holder.Child = view;
            }
            catch (Exception ex) when (ex is FormatException or ArgumentException or IOException or
                System.Runtime.InteropServices.COMException or InvalidOperationException or NotSupportedException)
            {
                // Malformed or unsupported media keeps the placeholder and the rest of the row.
            }
        }
        return holder;
    }

    private FrameworkElement RenderProcess(ProcessRow process)
    {
        var label = process.Stopped ? "已停止" : process.Running ? "执行中" : "执行过程";
        var title = process.ToolCount > 0 ? $"{label} · {process.ToolCount} 次工具调用" : label;
        if (process.IssueCount > 0) title += $" · {process.IssueCount} 个问题";
        return Disclosure(process.Id, title, () =>
        {
            var details = new StackPanel { Spacing = Space.Sm };
            foreach (var item in process.Items)
            {
                if (RenderRow(item) is { } child) details.Children.Add(child);
            }
            return details;
        }, process.Running, process.Expanded);
    }

    private FrameworkElement Disclosure(string id, string title, string? details, bool markdown = false, bool danger = false)
    {
        if (!string.IsNullOrWhiteSpace(details))
            return Disclosure(id, title, () => markdown ? ProseBlockRenderer.Render(details) : ProseBlockRenderer.PlainText(details),
                danger: danger);
        var body = ProseBlockRenderer.PlainText(title);
        if (danger) body.Foreground = ThemeManager.Brush("RiffetDangerBrush");
        return body;
    }

    private FrameworkElement Disclosure(string id, string title, Func<FrameworkElement> buildDetails, bool active = false,
        bool expanded = false, bool danger = false)
    {
        var arrow = new RiffetIcon { NameKey = "ChevronRight", Width = Space.Md, Height = Space.Md };
        var label = new TextBlock
        {
            Text = title,
            VerticalAlignment = VerticalAlignment.Center,
            TextTrimming = TextTrimming.CharacterEllipsis,
        };
        RiffetFont.Label().ApplyTo(label);
        var header = new Grid { ColumnSpacing = Space.Sm };
        header.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        header.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        Grid.SetColumn(label, 1);
        header.Children.Add(arrow);
        header.Children.Add(label);
        var expander = new Expander
        {
            Template = (ControlTemplate)Application.Current.Resources["RiffetDisclosureTemplate"],
            Header = header,
            HorizontalAlignment = HorizontalAlignment.Stretch,
        };
        label.Foreground = ThemeManager.Brush(danger ? "RiffetDangerBrush" : active ? "RiffetFgBrush" : "RiffetFg3Brush");
        AutomationProperties.SetName(expander, title);
        expander.Expanding += (_, _) =>
        {
            expander.Content ??= buildDetails();
            arrow.NameKey = "ChevronDown";
        };
        expander.Collapsed += (_, _) => arrow.NameKey = "ChevronRight";
        expander.IsExpanded = _expansion.GetValueOrDefault(id, expanded);
        expander.Expanding += (_, _) => _expansion[id] = true;
        expander.Collapsed += (_, _) => _expansion[id] = false;
        return expander;
    }

    private void AttachScrollViewer()
    {
        if (_scroll is not null) return;
        MessageList.ApplyTemplate();
        _scroll = FindScrollViewer(MessageList);
        if (_scroll is null) return;
        _scroll.ViewChanging += OnViewChanging;
        _scroll.ViewChanged += OnViewChanged;
        _scroll.SizeChanged += OnScrollSizeChanged;
        _extentToken = _scroll.RegisterPropertyChangedCallback(ScrollViewer.ExtentHeightProperty, OnExtentChanged);
        QueueAlignment();
    }

    private void DetachScrollViewer()
    {
        if (_scroll is not { } scroll) return;
        scroll.ViewChanging -= OnViewChanging;
        scroll.ViewChanged -= OnViewChanged;
        scroll.SizeChanged -= OnScrollSizeChanged;
        scroll.UnregisterPropertyChangedCallback(ScrollViewer.ExtentHeightProperty, _extentToken);
        _scroll = null;
    }

    private static ScrollViewer? FindScrollViewer(DependencyObject root)
    {
        for (var i = 0; i < VisualTreeHelper.GetChildrenCount(root); i++)
        {
            var child = VisualTreeHelper.GetChild(root, i);
            var scroll = child as ScrollViewer ?? FindScrollViewer(child);
            if (scroll is not null) return scroll;
        }
        return null;
    }

    private void OnViewChanging(object? sender, ScrollViewerViewChangingEventArgs e)
    {
        if (_aligning || _scroll is not { } scroll) return;
        if (e.NextView.VerticalOffset < scroll.VerticalOffset - 1) _following = false;
        else if (scroll.ScrollableHeight - e.FinalView.VerticalOffset <= Space.Sm) _following = true;
        RefreshLatestButton();
    }

    private void OnViewChanged(object? sender, ScrollViewerViewChangedEventArgs e)
    {
        if (!e.IsIntermediate && _scroll is { } scroll
            && scroll.ScrollableHeight - scroll.VerticalOffset <= Space.Sm) _following = true;
        RefreshLatestButton();
    }

    private void OnExtentChanged(DependencyObject sender, DependencyProperty property) => QueueAlignment();
    private void OnScrollSizeChanged(object sender, SizeChangedEventArgs e) => QueueAlignment();

    private void QueueAlignment()
    {
        if (!_following || _alignmentQueued || _scroll is null || (_rows.Count == 0 && _requests.Children.Count == 0)) return;
        _alignmentQueued = DispatcherQueue.TryEnqueue(DispatcherQueuePriority.Low, () =>
        {
            _alignmentQueued = false;
            if (!_following || _scroll is not { } scroll || (_rows.Count == 0 && _requests.Children.Count == 0)) return;
            if (scroll.ScrollableHeight - scroll.VerticalOffset <= 1) return;
            _aligning = true;
            try { scroll.ChangeView(null, scroll.ScrollableHeight, null, disableAnimation: true); }
            finally { _aligning = false; }
        });
    }

    public void FollowLatest()
    {
        _following = true;
        RefreshLatestButton();
        QueueAlignment();
    }

    private void OnLatestClick(object sender, RoutedEventArgs e)
    {
        if (_requests.Children.FirstOrDefault() is InteractionCard card)
        {
            card.StartBringIntoView();
            card.FocusEditor();
        }
        else
        {
            MessageList.Focus(FocusState.Programmatic);
            FollowLatest();
        }
    }

    private void RefreshLatestButton()
    {
        var pending = _requests.Children.Count != 0;
        LatestButton.Content = pending ? "需要确认 · 查看" : "回到最新消息";
        var show = !_following && (pending || HasRows);
        if (show && pending && _requests.IsLoaded && _scroll is { } scroll)
        {
            var top = _requests.TransformToVisual(scroll).TransformPoint(default).Y;
            show = top >= scroll.ViewportHeight - Space.Lg;
        }
        LatestButton.Visibility = show ? Visibility.Visible : Visibility.Collapsed;
        if (MessageList.ItemsPanelRoot is ItemsStackPanel panel)
        {
            panel.ItemsUpdatingScrollMode = _following
                ? ItemsUpdatingScrollMode.KeepLastItemInView : ItemsUpdatingScrollMode.KeepItemsInView;
        }
    }
}
