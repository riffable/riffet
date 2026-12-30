namespace Riffet.Core.State;

public enum InspectorTab
{
    Changes,
    Files,
    Browser,
    Plugins,
}

public readonly record struct SessionInspectorState(bool Open, InspectorTab Tab)
{
    public static readonly SessionInspectorState Default = new(false, InspectorTab.Changes);
}

/// <summary>
/// Holds side-panel open state and active tab isolated per conversation (`session:<id>`) and home
/// page (`home`), so switching conversations never carries one session's panel into another.
/// </summary>
public sealed class SessionInspectorStore
{
    private readonly Dictionary<string, SessionInspectorState> _states = [];
    private string _currentKey = "home";

    public static string KeyFor(string? sessionId) =>
        string.IsNullOrEmpty(sessionId) ? "home" : $"session:{sessionId}";

    public SessionInspectorState Current =>
        _states.TryGetValue(_currentKey, out var state) ? state : SessionInspectorState.Default;

    public bool IsOpen => Current.Open;

    public InspectorTab ActiveTab => Current.Tab;

    public (bool OpenChanged, bool TabChanged) SwitchSession(string? sessionId)
    {
        var nextKey = KeyFor(sessionId);
        if (nextKey == _currentKey) return (false, false);
        var before = Current;
        _currentKey = nextKey;
        var after = Current;
        return (before.Open != after.Open, before.Tab != after.Tab);
    }

    public bool SetOpen(bool open)
    {
        var current = Current;
        if (current.Open == open) return false;
        Write(current with { Open = open });
        return true;
    }

    public bool SetActiveTab(InspectorTab tab)
    {
        var current = Current;
        if (current.Tab == tab) return false;
        Write(current with { Tab = tab });
        return true;
    }

    public (bool OpenChanged, bool TabChanged) Toggle(InspectorTab? tab = null)
    {
        var before = Current;
        if (tab is not null && before.Tab != tab.Value)
        {
            Write(new SessionInspectorState(true, tab.Value));
            return (!before.Open, true);
        }
        Write(before with { Open = !before.Open });
        return (true, false);
    }

    public (bool OpenChanged, bool TabChanged) Clear()
    {
        var before = Current;
        _states.Clear();
        var after = Current;
        return (before.Open != after.Open, before.Tab != after.Tab);
    }

    private void Write(SessionInspectorState next)
    {
        if (next == SessionInspectorState.Default)
            _states.Remove(_currentKey);
        else
            _states[_currentKey] = next;
    }
}
