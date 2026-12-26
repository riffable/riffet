using Microsoft.UI.Input;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Riffet.Theme.Generated;
using Windows.System;
using Windows.UI.Core;

namespace Riffet.Features.Composer;

/// <summary>Handles plain Enter for the lifetime of one prompt, including the IME commit key.</summary>
public sealed class ComposerInput
{
    internal const VirtualKey ImeProcessKey = (VirtualKey)0xE5;
    private readonly Action _submit;
    private readonly Action? _compositionChanged;
    private bool _imeEnter;

    public bool IsComposing { get; private set; }

    public ComposerInput(TextBox prompt, Action submit, Action? compositionChanged = null)
    {
        prompt.Padding = new Thickness(Space.Sm);
        _submit = submit;
        _compositionChanged = compositionChanged;
        prompt.TextCompositionStarted += OnCompositionStarted;
        prompt.TextCompositionEnded += OnCompositionEnded;
        prompt.LostFocus += OnPromptLostFocus;
        prompt.PreviewKeyDown += OnPromptPreviewKeyDown;
        prompt.AddHandler(UIElement.KeyUpEvent, new KeyEventHandler(OnPromptKeyUp), handledEventsToo: true);
    }

    internal static bool KeyDownNow(VirtualKey key) =>
        (InputKeyboardSource.GetKeyStateForCurrentThread(key) & CoreVirtualKeyStates.Down) != 0;

    private void OnCompositionStarted(TextBox sender, TextCompositionStartedEventArgs e)
    {
        IsComposing = true;
        _compositionChanged?.Invoke();
    }

    private void OnCompositionEnded(TextBox sender, TextCompositionEndedEventArgs e)
    {
        // TSF can commit a candidate before the routed Enter reaches the XAML text box.
        _imeEnter |= KeyDownNow(VirtualKey.Enter);
        IsComposing = false;
        _compositionChanged?.Invoke();
    }

    private void OnPromptLostFocus(object sender, RoutedEventArgs e)
    {
        IsComposing = _imeEnter = false;
        _compositionChanged?.Invoke();
    }

    private void OnPromptKeyUp(object sender, KeyRoutedEventArgs e)
    {
        if (e.Key == VirtualKey.Enter || !KeyDownNow(VirtualKey.Enter)) _imeEnter = false;
    }

    private void OnPromptPreviewKeyDown(object sender, KeyRoutedEventArgs e)
    {
        if (e.Handled || e.Key != VirtualKey.Enter || e.OriginalKey == ImeProcessKey) return;
        if (IsComposing)
        {
            _imeEnter = true;
            return;
        }
        if (_imeEnter)
        {
            e.Handled = true;
            return;
        }
        if (KeyDownNow(VirtualKey.Shift) || KeyDownNow(VirtualKey.Control) || KeyDownNow(VirtualKey.Menu)) return;
        e.Handled = true;
        if (e.KeyStatus.WasKeyDown) return;
        _submit();
    }
}
