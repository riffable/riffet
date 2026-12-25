using System.Diagnostics;
using System.Security;
using Microsoft.Win32;

namespace Riffet.Services;

public sealed class ProtocolAndShellService
{
    private const string Protocol = @"Software\Classes\riffet";
    private const string ExplorerMenu = @"Software\Classes\Directory\Background\shell\Riffet";
    private const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";

    public void EnsureProtocolRegistered() => UpdateRegistry(() =>
    {
        using var key = Registry.CurrentUser.CreateSubKey(Protocol);
        key.SetValue("", "URL:Riffet");
        key.SetValue("URL Protocol", "");
        using var command = key.CreateSubKey(@"shell\open\command");
        command.SetValue("", Executable + " \"%1\"");
    });

    public void SetExplorerContextMenu(bool enabled) => UpdateRegistry(() =>
    {
        if (!enabled)
        {
            Registry.CurrentUser.DeleteSubKeyTree(ExplorerMenu, throwOnMissingSubKey: false);
            return;
        }
        using var menu = Registry.CurrentUser.CreateSubKey(ExplorerMenu);
        menu.SetValue("", "打开 Riffet");
        menu.SetValue("Icon", Executable);
        using var command = menu.CreateSubKey("command");
        command.SetValue("", Executable + " riffet://home");
    });

    public void SetLaunchAtLogin(bool enabled) => UpdateRegistry(() =>
    {
        using var key = Registry.CurrentUser.CreateSubKey(RunKey);
        if (enabled) key.SetValue("Riffet", Executable);
        else key.DeleteValue("Riffet", throwOnMissingValue: false);
    });

    private static string Executable => "\"" + Environment.ProcessPath + "\"";

    private static void UpdateRegistry(Action update)
    {
        if (Environment.ProcessPath is null) return;
        try { update(); }
        catch (Exception ex) when (ex is UnauthorizedAccessException or SecurityException or IOException)
        {
            Debug.WriteLine(ex);
        }
    }
}
