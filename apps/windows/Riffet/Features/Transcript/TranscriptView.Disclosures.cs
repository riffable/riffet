using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Documents;
using Riffet.Theme;
using Riffet.Theme.Generated;

namespace Riffet.Features.Transcript;

public sealed partial class TranscriptView
{
    private TextBlock RowLabel(string text, string brush, bool mono = false)
    {
        var label = new TextBlock
        {
            Text = text, Foreground = ThemeManager.Brush(brush),
            VerticalAlignment = VerticalAlignment.Center,
            TextTrimming = TextTrimming.CharacterEllipsis, MaxLines = 1,
        };
        if (mono)
        {
            RiffetFont.Caption(_scale).ApplyTo(label);
            label.FontFamily = RiffetFont.MonoFamily;
        }
        else RiffetFont.Label(_scale).ApplyTo(label);
        return label;
    }

    private static RiffetIcon Marker(string name, string color = "RiffetFg4Brush") =>
        new() { NameKey = name, Foreground = ThemeManager.Brush(color), Width = Space.Lg, Height = Space.Lg };

    private FrameworkElement RenderProcess(ProcessRow process)
    {
        var state = process.Stopped ? "已停止" : process.Running ? "处理中" : "已处理";
        var count = process.ToolCount > 0 ? $" · {process.ToolCount} 次工具调用" : "";
        var issues = process.IssueCount > 0 ? $" · {process.IssueCount} 个问题" : "";
        var label = RowLabel(state, "RiffetFg2Brush");
        label.FontWeight = FontWeights.Medium;
        label.Inlines.Add(new Run { Text = count, Foreground = ThemeManager.Brush("RiffetFg3Brush"), FontWeight = FontWeights.Normal });
        if (issues.Length > 0) label.Inlines.Add(new Run { Text = issues, Foreground = ThemeManager.Brush("RiffetDangerBrush") });
        return Disclosure(process.Id, state + count + issues, label, null, process.Running, process.Expanded, null);
    }

    private FrameworkElement RenderStatus(StatusRow status)
    {
        if (string.IsNullOrWhiteSpace(status.Detail))
        {
            var text = ProseBlockRenderer.PlainText(status.Text, _scale);
            if (status.Danger) text.Foreground = ThemeManager.Brush("RiffetDangerBrush");
            return text;
        }
        return Disclosure(status.Id, status.Text, RowLabel(status.Text, status.Danger ? "RiffetDangerBrush" : "RiffetFg3Brush"),
            null, false, false, () => ProseBlockRenderer.PlainText(status.Detail, _scale));
    }

    private FrameworkElement RenderThought(ThinkingRow thinking)
    {
        var preview = thinking.Markdown.AsSpan().Trim();
        var end = preview.IndexOfAny('\r', '\n');
        if (end >= 0) preview = preview[..end];
        return ToolDisclosure(thinking.Id, new ToolSummary("think", "Think", preview.Trim('*').ToString(), "prose"),
            thinking.Markdown, thought: true);
    }

    private FrameworkElement ToolDisclosure(string id, ToolSummary row, string? details,
        bool running = false, bool failed = false, bool thought = false)
    {
        var verb = RowLabel(row.Verb, "RiffetFg3Brush", mono: true);
        verb.MinWidth = Space.Xl * 2 * _scale;
        verb.FontWeight = FontWeights.Medium;
        var primary = RowLabel("", thought ? "RiffetFg3Brush" : "RiffetFg2Brush", row.PrimaryKind != "prose");
        void Append(string text, string brush) =>
            primary.Inlines.Add(new Run { Text = text, Foreground = ThemeManager.Brush(brush) });
        if (!string.IsNullOrWhiteSpace(row.Prefix)) Append(row.Prefix + " ", "RiffetFg4Brush");
        primary.Inlines.Add(new Run { Text = row.Primary });
        if (!string.IsNullOrWhiteSpace(row.Secondary)) Append("  " + row.Secondary, "RiffetFg4Brush");
        if (row.LineRange is { } range) Append("  " + range, "RiffetFg4Brush");
        if (row.LineCount > 0) Append($"  {row.LineCount} 行", "RiffetFg4Brush");
        if (row.ExtraCommands > 0) Append($"  +{row.ExtraCommands}", "RiffetFg4Brush");
        if (row.ExtraFiles > 0) Append($"  +{row.ExtraFiles}", "RiffetFg4Brush");
        if (row.Added > 0) Append($"  +{row.Added}", "RiffetSuccessBrush");
        if (row.Removed > 0) Append($"  −{row.Removed}", "RiffetDangerBrush");
        if (row.Dangling) Append("  未完成", "RiffetFg3Brush");
        var main = new Grid { ColumnSpacing = Space.Sm };
        main.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        main.ColumnDefinitions.Add(new ColumnDefinition());
        Grid.SetColumn(primary, 1);
        main.Children.Add(verb);
        main.Children.Add(primary);

        var glyph = row.Icon switch
        {
            "think" => "Brain", "read" => "FileText", "edit" => "SquarePen", "search" => "Search",
            "git" => "GitBranch", "execute" => "SquareTerminal", "fetch" => "Globe", "plan" => "ListChecks",
            "agent" => "Bot", "image" => "Image", "message" or "question" => "MessageSquare",
            "switch_mode" => "RefreshCw", _ => "Blocks",
        };
        var icon = Marker(glyph, failed ? "RiffetDangerBrush" : "RiffetFg4Brush");
        var title = $"{row.Verb} {row.Primary}" + (failed ? " · 失败" : running ? " · 执行中" : "");
        var result = Disclosure(id, title, main, icon, running, false,
            string.IsNullOrWhiteSpace(details) ? null : () => thought
                ? ProseBlockRenderer.Render(details, scale: _scale, muted: true)
                : ProseBlockRenderer.PlainText(details, _scale), thought ? primary : null);
        if (!string.IsNullOrEmpty(row.Path)) ToolTipService.SetToolTip(result, row.Path);
        return result;
    }

    // Only the nested detail needs an indent. Process children already live in the virtualized list.
    private FrameworkElement Disclosure(string id, string name, FrameworkElement content, RiffetIcon? icon,
        bool running, bool expanded, Func<FrameworkElement>? buildDetails, TextBlock? collapsedPreview = null)
    {
        var process = icon is null && buildDetails is null;
        var leading = new Grid { Width = Space.Lg, VerticalAlignment = VerticalAlignment.Center };
        var arrow = Marker("ChevronRight", "RiffetFg3Brush");
        var symbol = running
            ? (FrameworkElement)new ProgressRing { Width = Space.Lg, Height = Space.Lg, IsActive = true,
                Foreground = ThemeManager.Brush("RiffetAccentBrush") }
            : icon;
        if (symbol is not null) leading.Children.Add(symbol);
        var header = new Grid { ColumnSpacing = Space.Sm, MinHeight = (process ? Space.Xl + Space.Xs : Space.Xl) * _scale };
        header.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        header.ColumnDefinitions.Add(new ColumnDefinition());
        Grid.SetColumn(content, 1);
        header.Children.Add(leading);
        header.Children.Add(content);
        if (!process && buildDetails is null)
        {
            AutomationProperties.SetName(header, name);
            return header;
        }

        leading.Children.Add(arrow);
        var button = new ToggleButton
        {
            Content = header, Style = (Style)Application.Current.Resources["RiffetDisclosureStyle"],
            CornerRadius = new CornerRadius(process ? InterfaceStyles.Riffet.ControlRadius : InterfaceStyles.Riffet.SmallRadius),
            HorizontalAlignment = process ? HorizontalAlignment.Left : HorizontalAlignment.Stretch,
            Padding = new Thickness(Space.Sm, 0, Space.Sm, 0),
            Margin = new Thickness(-Space.Sm, 0, 0, 0),
            IsChecked = _expansion.GetValueOrDefault(id, expanded),
        };
        AutomationProperties.SetName(button, name);
        var detail = new Border
        {
            BorderThickness = new Thickness(1, 0, 0, 0), BorderBrush = ThemeManager.Brush("RiffetLineBrush"),
            Margin = new Thickness(Space.Sm, Space.Xs, 0, Space.Sm),
            Padding = new Thickness(Space.Lg, 0, 0, 0),
        };
        var hovered = false;
        void Refresh()
        {
            var open = button.IsChecked == true;
            var point = symbol is null || hovered || button.FocusState == FocusState.Keyboard || open && !running;
            arrow.NameKey = open ? "ChevronDown" : "ChevronRight";
            arrow.Visibility = point ? Visibility.Visible : Visibility.Collapsed;
            if (symbol is not null) symbol.Visibility = point ? Visibility.Collapsed : Visibility.Visible;
            if (collapsedPreview is not null) collapsedPreview.Visibility = open ? Visibility.Collapsed : Visibility.Visible;
            if (buildDetails is null) return;
            if (open) detail.Child ??= buildDetails();
            detail.Visibility = open ? Visibility.Visible : Visibility.Collapsed;
        }
        button.PointerEntered += (_, _) => { hovered = true; Refresh(); };
        button.PointerExited += (_, _) => { hovered = false; Refresh(); };
        button.GotFocus += (_, _) => Refresh();
        button.LostFocus += (_, _) => Refresh();
        button.Click += (_, _) =>
        {
            _expansion[id] = button.IsChecked == true;
            Refresh();
            if (process) ApplyRows(_rows.Where(row => row is not ProcessChild).ToArray());
        };
        Refresh();
        return process ? button : new StackPanel { Children = { button, detail } };
    }
}
