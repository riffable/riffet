using Microsoft.UI.Xaml.Controls;

namespace Riffet.Features.Composer;

public sealed record ConversationTool(string Id, string Label, bool Enabled, bool Available = true);

public sealed record ToolsPickerState(
    ConversationTool? WindowsDevice,
    IReadOnlyList<ConversationTool> Plugins,
    IReadOnlyList<ConversationTool> McpTools)
{
    public bool HasTools => WindowsDevice is not null || Plugins.Count > 0 || McpTools.Count > 0;
}

internal static class ToolsPicker
{
    public static MenuFlyout Build(ToolsPickerState state, Action<string, bool> update)
    {
        var flyout = new MenuFlyout();
        if (state.WindowsDevice is { } device) flyout.Items.Add(CreateItem(device, update));
        AddGroup(flyout, "插件", state.Plugins, update);
        AddGroup(flyout, "MCP 工具", state.McpTools, update);
        return flyout;
    }

    private static void AddGroup(MenuFlyout flyout, string name, IReadOnlyList<ConversationTool> tools,
        Action<string, bool> update)
    {
        if (tools.Count == 0) return;
        var group = new MenuFlyoutSubItem { Text = name };
        foreach (var tool in tools) group.Items.Add(CreateItem(tool, update));
        flyout.Items.Add(group);
    }

    private static ToggleMenuFlyoutItem CreateItem(ConversationTool tool, Action<string, bool> update)
    {
        var item = new ToggleMenuFlyoutItem
        {
            Text = tool.Label,
            IsChecked = tool.Enabled,
            IsEnabled = tool.Available,
        };
        item.Click += (_, _) => update(tool.Id, item.IsChecked);
        return item;
    }
}
