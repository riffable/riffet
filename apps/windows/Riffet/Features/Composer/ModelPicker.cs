using Microsoft.UI.Xaml.Controls;
using Riffet.Core.Bridge;

namespace Riffet.Features.Composer;

internal static class ModelPicker
{
    public static MenuFlyout Build(ComposerStateDto state, Action<string> update)
    {
        var flyout = new MenuFlyout();
        AddModels(flyout, state, update);
        return flyout;
    }

    internal static MenuFlyout BuildCreation(CreationCatalogDto catalog, CreationOptionsDto? picks,
        Action<CreationOptionsDto?> update)
    {
        var flyout = new MenuFlyout();
        var target = new CreationOptionsDto(catalog.ProjectId, catalog.TargetServerId);
        var current = picks ?? target;
        if (catalog.Agents.Count > 0)
            AddChoices(AddGroup(flyout, "Agent"), catalog.Agents, catalog.AgentId,
                value => update(target with { AgentId = value }));
        if (catalog.Profiles.Count > 0)
            AddChoices(AddGroup(flyout, "提供商"), catalog.Profiles, catalog.ProfileId ?? "",
                value => update(target with { AgentId = current.AgentId, ProfileId = value }));
        if (flyout.Items.Count > 0 && catalog.Composer.Models.Count > 0) flyout.Items.Add(new MenuFlyoutSeparator());
        AddModels(flyout, catalog.Composer, value => update(current with { Model = value }));
        if (picks is not null)
        {
            flyout.Items.Add(new MenuFlyoutSeparator());
            var reset = new MenuFlyoutItem { Text = "恢复服务器默认值" };
            reset.Click += (_, _) => update(null);
            flyout.Items.Add(reset);
        }
        return flyout;
    }

    private static void AddModels(MenuFlyout flyout, ComposerStateDto state, Action<string> update)
    {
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
