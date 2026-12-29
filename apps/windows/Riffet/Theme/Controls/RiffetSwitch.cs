using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace Riffet.Theme.Controls;

public sealed partial class RiffetSwitch : UserControl
{
    public RiffetSwitch()
    {
        InitializeComponent();
        RiffetFont.Label().ApplyTo(Caption);
        Toggle.Toggled += (_, args) => Toggled?.Invoke(this, args);
    }

    public bool IsOn
    {
        get => Toggle.IsOn;
        set => Toggle.IsOn = value;
    }

    public string Header
    {
        get => Caption.Text;
        set => Caption.Text = value;
    }

    public event RoutedEventHandler? Toggled;
}
