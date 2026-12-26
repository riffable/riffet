using Microsoft.UI.Xaml.Controls;
using Riffet.Core.Bridge;

namespace Riffet.Features.Composer;

internal static class ModelPicker
{
    public static MenuFlyout Build(ComposerStateDto state, Action<string> update)
    {
        var flyout = new MenuFlyout();
        var families = state.Models.GroupBy(model => model.Family).ToArray();
        foreach (var family in families)
        {
            var items = families.Length == 1 || string.IsNullOrWhiteSpace(family.Key)
                ? flyout.Items : AddGroup(flyout, family.Key);
            AddChoices(items, family, state.ModelId, update);
        }
        if (state.Parameters.Any(parameter => parameter.Options.Count > 0)) flyout.Items.Add(new MenuFlyoutSeparator());
        foreach (var parameter in state.Parameters)
        {
            if (parameter.Options.Count == 0) continue;
            AddChoices(AddGroup(flyout, parameter.Label), parameter.Options, parameter.Value, update);
        }
        return flyout;
    }

    private static IList<MenuFlyoutItemBase> AddGroup(MenuFlyout flyout, string label)
    {
        var group = new MenuFlyoutSubItem { Text = label };
        flyout.Items.Add(group);
        return group.Items;
    }

    internal static void AddChoices(IList<MenuFlyoutItemBase> items, IEnumerable<ComposerChoiceDto> choices,
        string current, Action<string> update)
    {
        foreach (var choice in choices)
        {
            var item = new ToggleMenuFlyoutItem { Text = choice.Label, IsChecked = choice.Id == current };
            item.Click += (_, _) => { if (choice.Id != current) update(choice.Id); };
            items.Add(item);
        }
    }
}
