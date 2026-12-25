using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Xml.Linq;
using Microsoft.UI.Dispatching;
using Microsoft.Windows.AppNotifications;
using Riffet.Shell;

namespace Riffet.Services;

public sealed class ToastNotificationService : IDisposable
{
    private AppNotificationManager? _manager;
    private DispatcherQueue? _queue;
    private AppModel? _model;

    internal bool IsAvailable => _manager is not null && _model?.Preferences.NotificationsEnabled == true;

    public void Initialize(AppModel model)
    {
        if (_manager is not null) return;
        AppNotificationManager? manager = null;
        try
        {
            manager = AppNotificationManager.Default;
            _model = model;
            _queue = DispatcherQueue.GetForCurrentThread();
            manager.NotificationInvoked += OnInvoked;
            manager.Register();
            _manager = manager;
        }
        catch (Exception ex) when (ex is COMException or InvalidOperationException or UnauthorizedAccessException)
        {
            if (manager is not null) manager.NotificationInvoked -= OnInvoked;
            _model = null;
            Debug.WriteLine(ex);
        }
    }

    public void ShowNotice(string title, string body, string? sessionId = null) =>
        Show(title, body, sessionId, null);

    public void ShowApproval(string title, string body, string sessionId, string interactionId, string revision = "1") =>
        Show(title, body, sessionId, interactionId, revision);

    internal bool TryShowDeviceNotice(string title, string body) => Show(title, body, null, null);

    private bool Show(string title, string body, string? sessionId, string? interactionId, string revision = "1")
    {
        if (!IsAvailable || _manager is not { } manager) return false;
        var serverId = _model?.ActiveServer?.Id;
        string Arguments(string action) => $"action={action}&server={Uri.EscapeDataString(serverId ?? "")}" +
            $"&session={Uri.EscapeDataString(sessionId ?? "")}&interaction={Uri.EscapeDataString(interactionId ?? "")}" +
            $"&revision={Uri.EscapeDataString(revision)}";

        var toast = new XElement("toast", new XAttribute("launch", Arguments("open")),
            new XElement("visual", new XElement("binding", new XAttribute("template", "ToastGeneric"),
                new XElement("text", title), new XElement("text", body))));
        if (!string.IsNullOrEmpty(sessionId) && serverId is not null)
        {
            var actions = new XElement("actions");
            if (interactionId is null)
            {
                actions.Add(new XElement("input", new XAttribute("id", "reply"), new XAttribute("type", "text"),
                    new XAttribute("placeHolderContent", "回复")));
                actions.Add(new XElement("action", new XAttribute("content", "发送"), new XAttribute("arguments", Arguments("reply")),
                    new XAttribute("hint-inputId", "reply")));
            }
            else
            {
                actions.Add(new XElement("action", new XAttribute("content", "批准"), new XAttribute("arguments", Arguments("approve"))),
                    new XElement("action", new XAttribute("content", "拒绝"), new XAttribute("arguments", Arguments("reject"))));
            }
            toast.Add(actions);
        }

        try
        {
            manager.Show(new AppNotification(toast.ToString(SaveOptions.DisableFormatting)));
            return true;
        }
        catch (Exception ex) when (ex is COMException or ArgumentException or InvalidOperationException or UnauthorizedAccessException)
        {
            Debug.WriteLine(ex);
            return false;
        }
    }

    private void OnInvoked(AppNotificationManager sender, AppNotificationActivatedEventArgs args)
    {
        var arguments = args.Arguments;
        var action = arguments.TryGetValue("action", out var a) ? a : "";
        var serverId = arguments.TryGetValue("server", out var server) ? server : "";
        var sessionId = arguments.TryGetValue("session", out var session) ? session : "";
        var interactionId = arguments.TryGetValue("interaction", out var interaction) ? interaction : "";
        var revision = arguments.TryGetValue("revision", out var value) ? value : "1";
        var reply = args.UserInput.TryGetValue("reply", out var input) ? input : null;
        _queue?.TryEnqueue(async () =>
        {
            if (_model is not { } model) return;
            global::Riffet.App.Router.ShowMainWindow();
            // A notification may outlive the selected connection.
            if (string.IsNullOrEmpty(sessionId) || model.ActiveServer?.Id != serverId) return;
            if (!model.Workbench.Sessions.Any(session => session.Id == sessionId)) return;
            model.Workbench.SelectSession(sessionId);
            try
            {
                if (action == "reply" && !string.IsNullOrWhiteSpace(reply) &&
                    model.Host.QuerySummary() is { Connected: true } summary &&
                    string.Equals(summary.BaseUrl.TrimEnd('/'), model.ActiveServerBaseUrl.TrimEnd('/'), StringComparison.OrdinalIgnoreCase) &&
                    summary.SelectedSessionId == sessionId)
                {
                    model.Host.SendMessage(reply).EnsureSuccess();
                }
                else if (!string.IsNullOrWhiteSpace(interactionId) && action is "approve" or "reject")
                {
                    if (action == "approve" && model.Preferences.RequireHelloForApprovals &&
                        !await model.Hello.VerifyAsync("批准会话请求")) return;
                    if (_model != model || model.ActiveServer?.Id != serverId || !model.Workbench.IsConnected) return;
                    var response = await Task.Run(() => model.Host.RespondInteraction(sessionId, interactionId,
                        action == "approve" ? "approve" : "deny", revision));
                    response.EnsureSuccess();
                }
            }
            catch (Exception ex)
            {
                if (_model == model && model.ActiveServer?.Id == serverId) model.Workbench.LastErrorBanner = ex.Message;
            }
        });
    }

    public void Dispose()
    {
        if (_manager is not { } manager) return;
        _manager = null;
        _model = null;
        manager.NotificationInvoked -= OnInvoked;
        try { manager.Unregister(); }
        catch (Exception ex) when (ex is COMException or InvalidOperationException) { Debug.WriteLine(ex); }
    }
}
