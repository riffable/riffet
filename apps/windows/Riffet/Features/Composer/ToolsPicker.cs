using Microsoft.UI.Xaml.Controls;
using Riffet.Core.Bridge;

namespace Riffet.Features.Composer;

internal static class ToolsPicker
{
    public static MenuFlyout Build(ComposerToolsDto state, IReadOnlyList<string> selected, Action<string, bool> update)
    {
        var flyout = new MenuFlyout();
        foreach (var group in state.Options.GroupBy(o => o.Kind))
        {
            var parent = group.Key switch
            {
                "device" => new MenuFlyoutSubItem { Text = "设备" },
                "server" => new MenuFlyoutSubItem { Text = "服务器" },
                "plugin" => new MenuFlyoutSubItem { Text = "插件" },
                _ => null,
            };
            if (parent is not null) flyout.Items.Add(parent);
            foreach (var tool in group)
            {
                var on = selected.Contains(tool.Id);
                var item = new ToggleMenuFlyoutItem { Text = tool.Label, IsChecked = on, IsEnabled = on || tool.Available };
                item.Click += (_, _) => update(tool.Id, item.IsChecked);
                (parent?.Items ?? flyout.Items).Add(item);
            }
        }
        if (flyout.Items.Count == 0)
            flyout.Items.Add(new MenuFlyoutItem { Text = "没有可用的工具", IsEnabled = false });
        return flyout;
    }
}
