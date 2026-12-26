using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Xml.Linq;
using Microsoft.UI.Dispatching;
using Microsoft.Windows.AppNotifications;
using Riffet.Core.Bridge;
using Riffet.Shell;
using WinRT.Interop;

namespace Riffet.Services;

public sealed class ToastNotificationService : IDisposable
{
    private AppNotificationManager? _manager;
    private DispatcherQueue? _queue;
    private AppModel? _model;
    private InteractionFrameDto? _lastFrame;

    // A notification may outlive its connection. Only actions this process offered for a live
    // request can submit. Each session holds at most its most recent actionable notification.
    private sealed record Offered(string Token, InteractionKey? Request);
    private readonly Dictionary<string, Offered> _offered = [];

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
            model.Workbench.InteractionsUpdated += OnInteractions;
            model.Workbench.SessionAlert += OnAlert;
            model.Workbench.PropertyChanged += OnStateChanged;
        }
        catch (Exception ex) when (ex is COMException or InvalidOperationException or UnauthorizedAccessException)
        {
            if (manager is not null) manager.NotificationInvoked -= OnInvoked;
            _model = null;
            Debug.WriteLine(ex);
        }
    }

    private void OnStateChanged(object? sender, PropertyChangedEventArgs args)
    {
        if (args.PropertyName == nameof(WorkbenchState.CurrentServer))
        {
            _offered.Clear();
            _lastFrame = null;
        }
        else if (args.PropertyName == nameof(WorkbenchState.SelectedSession) && _model is { } model)
        {
            foreach (var id in _offered.Keys.ToArray())
                if (!model.Workbench.Sessions.Any(item => item.Id == id && !item.Archived))
                    _offered.Remove(id);
        }
    }

    private bool Visible(string sessionId) => _model is { } model && (model.IsVisibleInWindow(sessionId) ||
        model.Workbench.SelectedSessionId == sessionId && global::Riffet.App.Router.MainWindow is { } window &&
        WindowCaptureService.GetForegroundWindow() == WindowNative.GetWindowHandle(window));

    private void OnInteractions(InteractionFrameDto frame)
    {
        var previous = _lastFrame;
        _lastFrame = frame;
        foreach (var (session, offered) in _offered.ToArray())
            if (offered.Request is { } key && !frame.Requests.Any(request => request.Key == key))
                _offered.Remove(session);
        if (!IsAvailable) return;
        foreach (var request in frame.Requests)
        {
            if (request.Source == "inbox" && previous?.InboxLoaded != true) continue;
            if (Visible(request.SessionId) || previous?.Requests.Any(item => item.Key == request.Key) == true) continue;
            var title = string.IsNullOrWhiteSpace(request.Title) ? "需要回答" : request.Title;
            Show(title, request.Message ?? "需要确认", request.SessionId, request);
        }
    }

    private void OnAlert(SessionAlertDto alert)
    {
        if (!IsAvailable || Visible(alert.SessionId)) return;
        if (alert.Kind == "waiting" && (_model?.Workbench.SelectedSessionId == alert.SessionId ||
            _lastFrame?.Requests.Any(item => item.SessionId == alert.SessionId) == true)) return;
        var text = alert.Kind switch
        {
            "finished" => "已完成",
            "waiting" => "需要确认",
            "failed" => "执行失败",
            "interrupted" => "已停止",
            _ => null,
        };
        if (text is not null) Show(alert.Title, text, alert.SessionId, reply: alert.Kind != "waiting");
    }

    internal bool TryShowDeviceNotice(string title, string body) => Show(title, body);

    private bool Show(string title, string body, string? sessionId = null, InteractionRequestDto? request = null, bool reply = false)
    {
        if (!IsAvailable || _manager is not { } manager) return false;
        var serverId = _model?.ActiveServer?.Id;
        var token = Guid.NewGuid().ToString("N");
        string Arguments(string action) => $"action={Uri.EscapeDataString(action)}&server={Uri.EscapeDataString(serverId ?? "")}" +
            $"&session={Uri.EscapeDataString(sessionId ?? "")}&token={token}";

        var toast = new XElement("toast", new XAttribute("launch", Arguments("open")),
            new XElement("visual", new XElement("binding", new XAttribute("template", "ToastGeneric"),
                new XElement("text", title), new XElement("text", body))));
        if (!string.IsNullOrEmpty(sessionId) && serverId is not null)
        {
            var actions = new XElement("actions");
            if (reply || request is { Source: "inbox", Options.Count: 0 })
            {
                actions.Add(new XElement("input", new XAttribute("id", "reply"), new XAttribute("type", "text"),
                    new XAttribute("placeHolderContent", "回复")));
                actions.Add(new XElement("action", new XAttribute("content", "发送"), new XAttribute("arguments", Arguments("reply")),
                    new XAttribute("hint-inputId", "reply")));
            }
            else if (request is not null)
            {
                foreach (var action in request.Actions.Where(item => item.Quick))
                    actions.Add(new XElement("action", new XAttribute("content", action.Label ?? action.Id),
                        new XAttribute("arguments", Arguments(action.Id))));
            }
            if (!actions.HasElements)
                actions.Add(new XElement("action", new XAttribute("content", "查看"), new XAttribute("arguments", Arguments("open"))));
            toast.Add(actions);
        }

        try
        {
            manager.Show(new AppNotification(toast.ToString(SaveOptions.DisableFormatting)));
            if (sessionId is not null) _offered[sessionId] = new(token, request?.Key);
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
        var token = arguments.TryGetValue("token", out var value) ? value : "";
        var reply = args.UserInput.TryGetValue("reply", out var input) ? input : null;
        _queue?.TryEnqueue(async () =>
        {
            if (_model is not { } model) return;
            global::Riffet.App.Router.ShowMainWindow();
            if (string.IsNullOrEmpty(sessionId) || model.ActiveServer?.Id != serverId) return;
            if (!model.Workbench.Sessions.Any(session => session.Id == sessionId && !session.Archived)) return;
            model.Workbench.SelectSession(sessionId);
            var state = model.WorkbenchFor(sessionId);
            if (action == "open" || state.SelectedSessionId != sessionId || !IsAvailable) return;
            if (!_offered.TryGetValue(sessionId, out var offer) || offer.Token != token || !state.IsConnected)
            {
                state.LastErrorBanner = "通知已过期，请在会话中处理";
                return;
            }
            _offered.Remove(sessionId);
            try
            {
                if (offer.Request is { } key)
                {
                    var request = state.LatestInteractions?.Requests.FirstOrDefault(item => item.Key == key);
                    if (request is null) return;
                    var answer = action == "reply" && request is { Source: "inbox", Options.Count: 0 } &&
                        !string.IsNullOrWhiteSpace(reply);
                    var choice = request.Actions.FirstOrDefault(item => answer ? item.Selecting : item.Quick && item.Id == action);
                    if (choice is null) return;
                    (await state.Responses.SubmitAsync(model, request, choice, otherText: answer ? reply : null)).EnsureSuccess();
                }
                else if (action == "reply" && !string.IsNullOrWhiteSpace(reply))
                {
                    var baseUrl = model.ActiveServerBaseUrl;
                    (await Task.Run(() => model.Host.ReplyFor(baseUrl, sessionId, reply))).EnsureSuccess();
                }
            }
            catch (Exception ex)
            {
                if (_model == model && model.ActiveServer?.Id == serverId && state.SelectedSessionId == sessionId)
                    state.LastErrorBanner = ex.Message;
            }
        });
    }

    public void Dispose()
    {
        if (_manager is not { } manager) return;
        if (_model is { } model)
        {
            model.Workbench.InteractionsUpdated -= OnInteractions;
            model.Workbench.SessionAlert -= OnAlert;
            model.Workbench.PropertyChanged -= OnStateChanged;
        }
        _lastFrame = null;
        _offered.Clear();
        _manager = null;
        _model = null;
        manager.NotificationInvoked -= OnInvoked;
        try { manager.Unregister(); }
        catch (Exception ex) when (ex is COMException or InvalidOperationException) { Debug.WriteLine(ex); }
    }
}
