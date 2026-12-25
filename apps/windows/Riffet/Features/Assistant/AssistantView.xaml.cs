using System.ComponentModel;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Riffet.Shell;
using Riffet.Features.Conversation;
using Riffet.Theme.Controls;
using Riffet.Theme.Generated;

namespace Riffet.Features.Assistant;

public sealed partial class AssistantView : UserControl
{
    private AppModel? _model;
    private bool _subscribed;
    private bool _openingInbox;

    public AssistantView()
    {
        InitializeComponent();
        InboxNotice.Margin = new Thickness(Space.Lg, Space.Sm, Space.Lg, 0);
        Loaded += (_, _) => Subscribe();
        Unloaded += (_, _) => Unsubscribe();
    }

    public ConversationView Conversation => ConversationHost;

    public void Bind(AppModel model)
    {
        Unsubscribe();
        _model = model;
        ConversationHost.Bind(model);
        if (IsLoaded) Subscribe();
        SyncInbox();
    }

    public void ToggleDictation() => ConversationHost.ToggleDictation();

    private void Subscribe()
    {
        if (_subscribed || _model is null) return;
        _subscribed = true;
        _model.Workbench.PropertyChanged += OnWorkbenchChanged;
        SyncInbox();
    }

    private void Unsubscribe()
    {
        if (!_subscribed || _model is null) return;
        _subscribed = false;
        _model.Workbench.PropertyChanged -= OnWorkbenchChanged;
    }

    private void OnWorkbenchChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName is nameof(WorkbenchState.InboxCount) or nameof(WorkbenchState.CurrentServer))
            SyncInbox();
    }

    private void SyncInbox()
    {
        var wb = _model?.Workbench;
        var count = wb?.InboxCount ?? 0;
        InboxNotice.Tone = NoticeTone.Neutral;
        InboxNotice.Visibility = count > 0 && wb?.CurrentServer is not null ? Visibility.Visible : Visibility.Collapsed;
        InboxNotice.Message = $"收件箱有 {count} 条待处理";
    }

    private async void OnOpenInbox(object sender, RoutedEventArgs e)
    {
        if (_openingInbox || _model is not { } model || model.Workbench.CurrentServer is not { } server) return;
        _openingInbox = true;
        try
        {
            await ConversationView.OpenWebAsync(model, server.BaseUrl, "/inbox",
                () => IsLoaded && ReferenceEquals(_model, model) && ReferenceEquals(server, model.Workbench.CurrentServer));
        }
        catch (Exception error)
        {
            if (ReferenceEquals(server, model.Workbench.CurrentServer))
            {
                InboxNotice.Tone = NoticeTone.Danger;
                InboxNotice.Message = error.Message;
            }
        }
        finally
        {
            _openingInbox = false;
        }
    }
}
