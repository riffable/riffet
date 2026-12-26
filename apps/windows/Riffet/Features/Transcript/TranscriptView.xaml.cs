using System.Collections.ObjectModel;
using System.Text;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Media;
using Riffet.Core.Bridge;
using Riffet.Theme;
using Riffet.Theme.Generated;

namespace Riffet.Features.Transcript;

public sealed partial class TranscriptView : UserControl
{
    private readonly ObservableCollection<TranscriptRow> _rows = [];
    private readonly Dictionary<string, int> _indices = new(StringComparer.Ordinal);
    private ScrollViewer? _scroll;
    private long _extentToken;
    private bool _following = true;
    private bool _alignmentQueued;
    private bool _aligning;
    private Func<ApprovalCardRow, InteractionDecision, Task<HostResponse>>? _respond;

    public bool HasRows => _rows.Count > 0;

    internal bool IsPending(ApprovalCardRow row) =>
        _indices.TryGetValue(row.Id, out var index) && _rows[index] is ApprovalCardRow { IsPending: true } current
        && SameContent(current, row);

    internal void SetInteractionResponder(Func<ApprovalCardRow, InteractionDecision, Task<HostResponse>>? respond)
    {
        if (_respond == respond) return;
        _respond = respond;
        for (var i = 0; i < _rows.Count; i++)
        {
            if (_rows[i] is ApprovalCardRow row) _rows[i] = row with { };
        }
    }

    internal void MarkResponded(ApprovalCardRow row)
    {
        if (IsPending(row)) UpsertRow(row with { IsPending = false });
    }

    internal string ExportMarkdown()
    {
        var markdown = new StringBuilder();
        foreach (var row in _rows)
        {
            var (title, body) = row switch
            {
                UserMessageRow message => ("用户", message.Text),
                AssistantMessageRow message => ("助手", message.Markdown),
                ThinkingRow thinking => ("思考过程", thinking.Markdown),
                ToolCallRow tool => (tool.Title, tool.Details),
                SubAgentRow agent => (agent.Title, agent.Details),
                ApprovalCardRow card => (card.Summary, card.Details),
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
        MessageList.Padding = new Thickness(0, Space.Xl, 0, Space.Lg);
        LatestButton.Margin = new Thickness(0, 0, 0, Space.Sm);
        MessageList.ItemsSource = _rows;
        Loaded += (_, _) => AttachScrollViewer();
        Unloaded += (_, _) => DetachScrollViewer();
    }

    public void Reset(Func<ApprovalCardRow, InteractionDecision, Task<HostResponse>>? respond)
    {
        _respond = respond;
        _rows.Clear();
        _indices.Clear();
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
        current == next || current is ApprovalCardRow previous && next is ApprovalCardRow updated
        && (previous with { Options = null }) == (updated with { Options = null })
        && (previous.Options ?? []).SequenceEqual(updated.Options ?? [])
        || current is ProcessRow prior && next is ProcessRow process
        && (prior with { Items = process.Items }) == process
        && prior.Items.SequenceEqual(process.Items);

    private void OnRowDataContextChanged(FrameworkElement sender, DataContextChangedEventArgs args)
    {
        if (sender is not ContentControl container) return;
        var gap = args.NewValue switch
        {
            UserMessageRow or AssistantMessageRow => Space.Xl,
            ProcessRow or ApprovalCardRow => Space.Lg,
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
                Child = ProseBlockRenderer.PlainText(message.Text),
            },
            AssistantMessageRow message => ProseBlockRenderer.RenderAnswer(message),
            ThinkingRow thinking => Disclosure("思考过程", thinking.Markdown, markdown: true),
            ToolCallRow tool => Disclosure(tool.Title, tool.Details),
            SubAgentRow agent => Disclosure(agent.Title, agent.Details),
            ApprovalCardRow approval => CreateInteraction(approval),
            StatusRow status => Disclosure(status.Text, status.Detail),
            ProcessRow process => RenderProcess(process),
            _ => null,
        };

    private FrameworkElement RenderProcess(ProcessRow process)
    {
        var label = process.Running ? "执行中" : "执行过程";
        var title = process.ToolCount > 0 ? $"{label} · {process.ToolCount} 次工具调用" : label;
        return Disclosure(title, () =>
        {
            var details = new StackPanel { Spacing = Space.Sm };
            foreach (var item in process.Items)
            {
                if (RenderRow(item) is { } child) details.Children.Add(child);
            }
            return details;
        }, process.Running);
    }

    private static FrameworkElement Disclosure(string title, string? details, bool markdown = false)
    {
        if (string.IsNullOrWhiteSpace(details)) return ProseBlockRenderer.PlainText(title);
        return Disclosure(title, () => markdown ? ProseBlockRenderer.Render(details) : ProseBlockRenderer.PlainText(details));
    }

    internal static FrameworkElement Disclosure(string title, Func<FrameworkElement> buildDetails, bool active = false)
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
        label.Foreground = ThemeManager.Brush(active ? "RiffetFgBrush" : "RiffetFg3Brush");
        AutomationProperties.SetName(expander, title);
        expander.Expanding += (_, _) =>
        {
            expander.Content ??= buildDetails();
            arrow.NameKey = "ChevronDown";
        };
        expander.Collapsed += (_, _) => arrow.NameKey = "ChevronRight";
        return expander;
    }

    private InteractionCard CreateInteraction(ApprovalCardRow row)
    {
        var card = new InteractionCard();
        var respond = _respond;
        card.Bind(row, respond is null ? null : decision => respond(row, decision));
        return card;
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
        if (!_following || _alignmentQueued || _scroll is null || _rows.Count == 0) return;
        _alignmentQueued = DispatcherQueue.TryEnqueue(DispatcherQueuePriority.Low, () =>
        {
            _alignmentQueued = false;
            if (!_following || _scroll is not { } scroll || _rows.Count == 0) return;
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
        MessageList.Focus(FocusState.Programmatic);
        FollowLatest();
    }

    private void RefreshLatestButton()
    {
        LatestButton.Visibility = !_following && _rows.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
        if (MessageList.ItemsPanelRoot is ItemsStackPanel panel)
        {
            panel.ItemsUpdatingScrollMode = _following
                ? ItemsUpdatingScrollMode.KeepLastItemInView : ItemsUpdatingScrollMode.KeepItemsInView;
        }
    }
}
