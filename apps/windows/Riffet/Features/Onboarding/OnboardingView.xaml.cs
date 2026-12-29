using System.ComponentModel;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Riffet.Shell;
using Riffet.Theme.Generated;

namespace Riffet.Features.Onboarding;

public sealed partial class OnboardingView : UserControl
{
    private AppModel? _model;
    private Action? _onCompleted;

    public Thickness PagePadding => new(Space.Xxl);
    public double PageWidth => InterfaceStyles.Riffet.RightPanel + Space.Xxl * 2;
    public double MarkSize => InterfaceStyles.Riffet.Header + Space.Sm;

    public OnboardingView()
    {
        InitializeComponent();
        Loaded += (_, _) => Subscribe();
        Unloaded += (_, _) =>
        {
            if (_model is not null) _model.PropertyChanged -= OnModelChanged;
        };
    }

    public void Bind(AppModel model, Action onCompleted)
    {
        if (_model is not null) _model.PropertyChanged -= OnModelChanged;
        _model = model;
        _onCompleted = onCompleted;
        ServerConnection.Bind(model);
        ServerStep.Visibility = Visibility.Visible;
        PreferencesStep.Visibility = Visibility.Collapsed;
        NextButton.Content = "下一步";
        if (IsLoaded) Subscribe();
        RefreshConnection();
    }

    private void Subscribe()
    {
        if (_model is not null) _model.PropertyChanged += OnModelChanged;
        RefreshConnection();
    }

    private void OnModelChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName == nameof(AppModel.ActiveServer)) RefreshConnection();
    }

    private void RefreshConnection()
    {
        if (ServerStep.Visibility != Visibility.Visible) return;
        var server = _model?.ActiveServer;
        ConnectedServer.Text = server?.Name ?? string.Empty;
        ConnectedServer.Visibility = server is null ? Visibility.Collapsed : Visibility.Visible;
        ServerConnection.Visibility = server is null ? Visibility.Visible : Visibility.Collapsed;
        NextButton.Visibility = ConnectedServer.Visibility;
    }

    private void OnNext(object sender, RoutedEventArgs e)
    {
        if (_model is not { } model) return;
        if (PreferencesStep.Visibility == Visibility.Visible)
        {
            Complete(applyPreferences: true);
            return;
        }

        Notifications.IsOn = model.Preferences.NotificationsEnabled;
        LaunchAtLogin.IsOn = model.Preferences.LaunchAtLogin;
        ServerStep.Visibility = Visibility.Collapsed;
        PreferencesStep.Visibility = Visibility.Visible;
        NextButton.Content = "完成";
        Notifications.Focus(FocusState.Programmatic);
    }

    private void OnSkip(object sender, RoutedEventArgs e) => Complete(applyPreferences: false);

    private void Complete(bool applyPreferences)
    {
        if (_model is not { } model || model.Preferences.OnboardingCompleted) return;
        model.UpdatePreferences(prefs => prefs with
        {
            OnboardingCompleted = true,
            NotificationsEnabled = applyPreferences ? Notifications.IsOn : prefs.NotificationsEnabled,
            LaunchAtLogin = applyPreferences ? LaunchAtLogin.IsOn : prefs.LaunchAtLogin,
        });
        if (applyPreferences) model.ShellIntegration.SetLaunchAtLogin(LaunchAtLogin.IsOn);
        _onCompleted?.Invoke();
    }
}
