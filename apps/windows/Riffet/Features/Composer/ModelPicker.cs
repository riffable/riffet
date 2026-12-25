using Microsoft.UI.Xaml.Controls;

namespace Riffet.Features.Composer;

public sealed record ModelParameterOption(string Id, string Label);
public sealed record ModelChoice(
    string Id,
    string Label,
    string Family,
    IReadOnlyList<ModelParameterOption> Efforts,
    IReadOnlyList<ModelParameterOption> ContextWindows,
    bool SupportsFast = false,
    bool SupportsMax = false);

public sealed record ModelPickerState(
    IReadOnlyList<ModelChoice> Models,
    string? ModelId,
    string? Effort = null,
    bool Fast = false,
    bool Max = false,
    string? ContextWindow = null)
{
    internal ModelChoice? SelectedModel => Models.FirstOrDefault(model => model.Id == ModelId);
}

public enum ModelParameter { Model, Effort, Fast, Max, ContextWindow }

public sealed record ModelPickerChange(ModelParameter Parameter, string? Value = null, bool? Enabled = null);

internal static class ModelPicker
{
    public static MenuFlyout Build(ModelPickerState state, Action<ModelPickerChange> update)
    {
        var flyout = new MenuFlyout();
        foreach (var family in state.Models.GroupBy(model => model.Family))
        {
            var group = new MenuFlyoutSubItem { Text = family.Key };
            foreach (var model in family)
            {
                AddChoice(group.Items, model.Label, model.Id == state.ModelId,
                    () => update(new(ModelParameter.Model, model.Id)));
            }
            flyout.Items.Add(group);
        }

        var selected = state.SelectedModel;
        if (selected is null) return flyout;
        if (selected.Efforts.Count > 0 || selected.SupportsFast || selected.SupportsMax
            || selected.ContextWindows.Count > 0)
        {
            flyout.Items.Add(new MenuFlyoutSeparator());
        }

        AddParameters(flyout, "思考档位", ModelParameter.Effort, selected.Efforts, state.Effort, update);
        if (selected.SupportsFast)
            AddChoice(flyout.Items, "Fast", state.Fast, () => update(new(ModelParameter.Fast, Enabled: !state.Fast)));
        if (selected.SupportsMax)
            AddChoice(flyout.Items, "Max", state.Max, () => update(new(ModelParameter.Max, Enabled: !state.Max)));
        AddParameters(flyout, "上下文窗口", ModelParameter.ContextWindow, selected.ContextWindows,
            state.ContextWindow, update);
        return flyout;
    }

    private static void AddParameters(MenuFlyout flyout, string label, ModelParameter parameter,
        IReadOnlyList<ModelParameterOption> options, string? current, Action<ModelPickerChange> update)
    {
        if (options.Count == 0) return;
        var group = new MenuFlyoutSubItem { Text = label };
        foreach (var option in options)
        {
            AddChoice(group.Items, option.Label, option.Id == current, () => update(new(parameter, option.Id)));
        }
        flyout.Items.Add(group);
    }

    internal static void AddChoice(IList<MenuFlyoutItemBase> items, string name, bool selected, Action choose)
    {
        var item = new ToggleMenuFlyoutItem { Text = name, IsChecked = selected };
        item.Click += (_, _) => choose();
        items.Add(item);
    }
}
