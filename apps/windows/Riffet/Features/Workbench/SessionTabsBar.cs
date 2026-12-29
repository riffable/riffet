using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Riffet.Shell;
using Riffet.Theme;
using Riffet.Theme.Generated;

namespace Riffet.Features.Workbench;

/// <summary>One tab strip shared by the home and conversation title rows. Native dragging
/// belongs to the remaining space in the row, never to the interactive tabs.</summary>
internal sealed class SessionTabsBar(WorkbenchState state)
{
    private const double MinTab = 96;
    private const double MaxTab = 160;
    private const double MaxSelected = 280;
    private sealed record Tab(string Id, string Title, bool Running, bool Selected);
    private readonly StackPanel _strip = new()
    {
        Orientation = Orientation.Horizontal,
        VerticalAlignment = VerticalAlignment.Center,
        Spacing = Space.Xxs,
    };
    private Tab[] _items = [];
    private Border? _slot;
    private double _width;

    public void Update(Border slot, double width)
    {
        if (_slot != slot)
        {
            if (_slot is not null) _slot.Child = null;
            _slot = slot;
            slot.Child = _strip;
        }
        var items = Array.Empty<Tab>();
        if (state.OpenTabs.Count > 1)
        {
            var sessions = state.Sessions.ToDictionary(s => s.Id);
            items = state.OpenTabs.Select(id =>
            {
                var session = sessions.GetValueOrDefault(id);
                var title = string.IsNullOrWhiteSpace(session?.Title) ? "未命名会话" : session.Title;
                return new Tab(id, title, session?.Status is "starting" or "running" or "cancelling",
                    id == state.SelectedSessionId);
            }).ToArray();
        }

        width = Math.Floor(width);
        if (_width == width && _items.SequenceEqual(items)) return;
        _items = items;
        _width = width;
        Render();
    }

    private void Render()
    {
        _strip.Children.Clear();
        var room = _width - Space.Xxl; // keep a drag handle even with an overflowing tab list
        if (_items.Length == 0 || room < Space.Xl) return;

        var overflowWidth = Math.Min(room, Space.Xxl + Space.Lg);
        var capacity = (int)(room / (MinTab + Space.Xxs));
        var overflow = capacity < _items.Length;
        if (overflow)
        {
            room -= overflowWidth + Space.Xxs;
            capacity = Math.Max(0, (int)(room / (MinTab + Space.Xxs)));
        }
        var shown = _items.Take(capacity).ToArray();
        var current = _items.FirstOrDefault(tab => tab.Selected);
        if (shown.Length > 0)
        {
            if (current is not null && !shown.Contains(current)) shown[^1] = current;
            room -= (shown.Length - 1) * Space.Xxs;
            var otherCount = shown.Length - (current is null ? 0 : 1);
            var activeWidth = current is null ? 0 : Math.Min(MaxSelected, room - otherCount * MinTab);
            var otherWidth = otherCount == 0 ? 0 : Math.Min(MaxTab, (room - activeWidth) / otherCount);
            foreach (var item in shown)
                _strip.Children.Add(TabButton(item, item.Selected ? activeWidth : otherWidth));
        }
        if (overflow)
        {
            var menu = new MenuFlyout();
            var more = new Button
            {
                Content = $"+{_items.Length - shown.Length}",
                Style = (Style)Application.Current.Resources["RiffetChipButtonStyle"],
                Width = overflowWidth,
                Padding = new Thickness(0),
                Flyout = menu,
            };
            Label(more, "全部标签");
            menu.Opening += (_, _) =>
            {
                menu.Items.Clear();
                foreach (var item in _items)
                {
                    var choice = new RadioMenuFlyoutItem { Text = item.Title, IsChecked = item.Selected };
                    choice.Click += (_, _) => Activate(item);
                    menu.Items.Add(choice);
                }
            };
            _strip.Children.Add(more);
        }
    }

    private Grid TabButton(Tab item, double width)
    {
        var row = new Grid
        {
            Width = width,
            CornerRadius = new CornerRadius(InterfaceStyles.Riffet.ControlRadius),
        };
        if (item.Selected) row.Background = ThemeManager.Brush("RiffetBgActiveBrush");
        row.ColumnDefinitions.Add(new ColumnDefinition());
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        var label = new TextBlock { Text = item.Title, TextTrimming = TextTrimming.CharacterEllipsis };
        RiffetFont.Label().ApplyTo(label);
        var content = new Grid { ColumnSpacing = Space.Sm };
        content.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        content.ColumnDefinitions.Add(new ColumnDefinition());
        content.Children.Add(item.Running
            ? new ProgressRing { Width = Space.Lg, Height = Space.Lg, IsActive = true, Foreground = ThemeManager.Brush("RiffetFg3Brush") }
            : new RiffetIcon { NameKey = "Bot", Foreground = ThemeManager.Brush("RiffetAccentBrush") });
        Grid.SetColumn(label, 1);
        content.Children.Add(label);

        var select = new Button
        {
            Content = content,
            Style = (Style)Application.Current.Resources["RiffetButtonBaseStyle"],
            Padding = new Thickness(Space.Sm, 0, Space.Sm, 0),
            HorizontalAlignment = HorizontalAlignment.Stretch,
            HorizontalContentAlignment = HorizontalAlignment.Stretch,
            Foreground = ThemeManager.Brush(item.Selected ? "RiffetFgBrush" : "RiffetFg2Brush"),
        };
        Label(select, item.Title);
        select.Click += (_, _) => Activate(item);
        var close = new MenuFlyoutItem { Text = "关闭标签" };
        close.Click += (_, _) => state.CloseTab(item.Id);
        select.ContextFlyout = new MenuFlyout { Items = { close } };
        select.AddHandler(UIElement.PointerPressedEvent, new PointerEventHandler((_, e) =>
        {
            if (!e.GetCurrentPoint(select).Properties.IsMiddleButtonPressed) return;
            e.Handled = true;
            state.CloseTab(item.Id);
        }), handledEventsToo: true);
        row.Children.Add(select);
        if (item.Selected)
        {
            var button = new Button
            {
                Content = new RiffetIcon { NameKey = "X" },
                Style = (Style)Application.Current.Resources["RiffetIconButtonStyle"],
            };
            Label(button, "关闭标签");
            button.Click += (_, _) => state.CloseTab(item.Id);
            Grid.SetColumn(button, 1);
            row.Children.Add(button);
        }
        return row;
    }

    private void Activate(Tab tab)
    {
        if (tab.Id != state.SelectedSessionId && state.OpenTabs.Contains(tab.Id))
            state.SelectSession(tab.Id);
    }

    private static void Label(Button button, string text)
    {
        AutomationProperties.SetName(button, text);
        ToolTipService.SetToolTip(button, text);
    }
}
