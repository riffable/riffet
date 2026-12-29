using Riffet.Core.Bridge;
using Riffet.Shell;

namespace Riffet.Features.Conversation;

// Both a toast and the transcript can answer the same live revision. All access is on the UI dispatcher.
internal sealed class InteractionResponses
{
    private sealed record Attempt(string Action, IReadOnlyList<string> Ids, string? Text)
    {
        internal readonly string RequestId = Guid.NewGuid().ToString("N");
        internal bool Busy;
        internal bool Accepted;
    }

    private readonly Dictionary<InteractionKey, Attempt> _attempts = [];

    internal void Clear() => _attempts.Clear();

    internal bool IsBusy(string id) => _attempts.Any(pair => pair.Key.SessionId == id && pair.Value.Busy);

    internal void Retain(IReadOnlyList<InteractionRequestDto> requests)
    {
        foreach (var key in _attempts.Keys.ToArray())
            if (!requests.Any(request => request.Key == key)) _attempts.Remove(key);
    }

    internal async Task<HostResponse> SubmitAsync(AppModel model, InteractionRequestDto request,
        InteractionActionDto action, IReadOnlyList<string>? selectedIds = null, string? otherText = null)
    {
        var state = model.WorkbenchFor(request.SessionId);
        var server = state.CurrentServer;
        var key = request.Key;
        bool Current() => server is not null && ReferenceEquals(server, state.CurrentServer) && state.IsConnected &&
            state.SelectedSessionId == request.SessionId && state.LatestInteractions?.Requests.Any(
                item => item.Key == key && item.Actions.Contains(action)) == true;
        if (!Current()) return new(false, Error: new("INTERACTION_CHANGED", "此请求已更新"));
        _attempts.TryGetValue(key, out var attempt);
        if (attempt is { Accepted: true }) return new(true);
        if (attempt is { Busy: true }) return new(false, Error: new("INTERACTION_BUSY", "正在提交"));
        // An unconfirmed POST can be retried with exactly the same command id and payload.
        selectedIds ??= [];
        if (attempt is null || attempt.Action != action.Id || attempt.Text != otherText ||
            !attempt.Ids.SequenceEqual(selectedIds))
            _attempts[key] = attempt = new(action.Id, selectedIds.ToArray(), otherText);
        attempt.Busy = true;
        try
        {
            if (action.Approval && model.Preferences.RequireHelloForApprovals &&
                !await model.Hello.VerifyAsync("批准会话请求"))
                return new(false, Error: new("HELLO_REQUIRED", "需要通过 Windows Hello 验证"));
            if (!Current() || !_attempts.TryGetValue(key, out var live) || live != attempt)
                return new(false, Error: new("INTERACTION_CHANGED", "此请求已更新"));
            var result = await Task.Run(() => model.Host.RespondInteraction(server!.BaseUrl, request,
                attempt.Action, attempt.RequestId, attempt.Ids, attempt.Text));
            attempt.Accepted = result.Ok;
            return result;
        }
        finally
        {
            attempt.Busy = false;
        }
    }
}
