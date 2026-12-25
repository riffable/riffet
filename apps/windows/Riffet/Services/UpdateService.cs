using System.Reflection;
using Velopack;
using Velopack.Sources;

namespace Riffet.Services;

public sealed class UpdateService
{
    private readonly UpdateManager _manager = new(new GithubSource("https://github.com/riffable/riffet", null, false));

    public string CurrentVersion => _manager.CurrentVersion?.ToString() ??
        typeof(UpdateService).Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion ??
        string.Empty;

    public Task<UpdateInfo?> CheckForUpdatesAsync() =>
        _manager.IsInstalled ? _manager.CheckForUpdatesAsync() : Task.FromResult<UpdateInfo?>(null);

    public async Task<bool> DownloadAndApplyAsync(UpdateInfo update, CancellationToken ct = default)
    {
        if (!_manager.IsInstalled) return false;
        await _manager.DownloadUpdatesAsync(update, cancelToken: ct);
        ct.ThrowIfCancellationRequested();
        _manager.ApplyUpdatesAndRestart(update);
        return true;
    }
}
