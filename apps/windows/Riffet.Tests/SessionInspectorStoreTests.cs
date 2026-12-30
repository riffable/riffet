using Riffet.Core.State;
using Xunit;

namespace Riffet.Tests;

public sealed class SessionInspectorStoreTests
{
    [Fact]
    public void IsolatesOpenStateAndActiveTabAcrossConversations()
    {
        var store = new SessionInspectorStore();

        store.SwitchSession("sess-a");
        store.Toggle(InspectorTab.Files);
        Assert.True(store.IsOpen);
        Assert.Equal(InspectorTab.Files, store.ActiveTab);

        // Switching to Session B starts closed and never inherits Session A's Files tab.
        var switchedToB = store.SwitchSession("sess-b");
        Assert.True(switchedToB.OpenChanged);
        Assert.True(switchedToB.TabChanged);
        Assert.False(store.IsOpen);
        Assert.Equal(InspectorTab.Changes, store.ActiveTab);

        // Opening Browser in Session B leaves Session A's state untouched.
        store.Toggle(InspectorTab.Browser);
        Assert.True(store.IsOpen);
        Assert.Equal(InspectorTab.Browser, store.ActiveTab);

        // Returning to Session A restores Session A's Files tab and open state.
        store.SwitchSession("sess-a");
        Assert.True(store.IsOpen);
        Assert.Equal(InspectorTab.Files, store.ActiveTab);
    }

    [Fact]
    public void IsolatesHomeFromConversationsAndClearsOnServerSwitch()
    {
        var store = new SessionInspectorStore();

        // Open on Home (no active session).
        store.SetOpen(true);
        store.SetActiveTab(InspectorTab.Plugins);
        Assert.True(store.IsOpen);

        // Entering a conversation starts closed.
        store.SwitchSession("sess-1");
        Assert.False(store.IsOpen);
        Assert.Equal(InspectorTab.Changes, store.ActiveTab);

        // Returning to Home restores Home's own panel state.
        store.SwitchSession(null);
        Assert.True(store.IsOpen);
        Assert.Equal(InspectorTab.Plugins, store.ActiveTab);

        // Switching server clears stored states and closes the panel.
        var cleared = store.Clear();
        Assert.True(cleared.OpenChanged);
        Assert.True(cleared.TabChanged);
        Assert.False(store.IsOpen);
        Assert.Equal(InspectorTab.Changes, store.ActiveTab);
    }

    [Fact]
    public void TogglingSameTabClosesPanelAndTogglingAnotherTabSwitchesAndOpens()
    {
        var store = new SessionInspectorStore();
        store.SwitchSession("sess-1");

        store.Toggle(InspectorTab.Files);
        Assert.True(store.IsOpen);
        Assert.Equal(InspectorTab.Files, store.ActiveTab);

        // Toggling the already active tab closes the panel while remembering the tab.
        store.Toggle(InspectorTab.Files);
        Assert.False(store.IsOpen);
        Assert.Equal(InspectorTab.Files, store.ActiveTab);

        // Toggling with no explicit tab reopens on the remembered tab.
        store.Toggle();
        Assert.True(store.IsOpen);
        Assert.Equal(InspectorTab.Files, store.ActiveTab);
    }
}
