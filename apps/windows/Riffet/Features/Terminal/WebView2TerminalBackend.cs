using System.Globalization;
using System.IO.Compression;
using System.Resources;
using System.Text.Json;
using System.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.Web.WebView2.Core;
using Riffet.Theme;
using Riffet.Theme.Generated;

namespace Riffet.Features.Terminal;

public sealed class WebView2TerminalBackend : ITerminalSurfaceBackend
{
    // TERMINAL_BUDGET.webPendingWriteChars and snapshotInflateMaxBytes.
    private const int PendingLimit = 4 * 1024 * 1024;
    private const int SnapshotLimit = 32 * 1024 * 1024;

    private const string PageUrl = "https://riffet-terminal.invalid/index.html";
    private static readonly Lazy<byte[]> Page = new(() => Encoding.UTF8.GetBytes(BuildPage()));
    private readonly WebView2 _view = new();
    private readonly Queue<byte[]> _pending = new();
    private readonly TaskCompletionSource _ready = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private Task? _initialization;
    private bool _awaitingWrite;
    private int _pendingBytes;
    private bool _disposed;

    public UIElement View => _view;
    public event Action<byte[]>? InputBytes;
    public event Action<(int Cols, int Rows)>? Resized;
    internal event Action<string>? Failed;
    internal event Action<int>? StepRequested;

    public Task InitializeAsync() => _initialization ??= InitializeCoreAsync();

    private async Task InitializeCoreAsync()
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        var html = await Task.Run(() => Page.Value);
        if (_disposed) return;
        await _view.EnsureCoreWebView2Async();
        if (_disposed) return;

        var core = _view.CoreWebView2!;
        core.Settings.AreDevToolsEnabled = false;
        core.Settings.AreDefaultContextMenusEnabled = false;
        core.Settings.AreHostObjectsAllowed = false;
        core.Settings.AreDefaultScriptDialogsEnabled = false;
        core.NavigationStarting += (_, args) => args.Cancel = args.Uri != PageUrl;
        core.NavigationCompleted += (_, args) =>
        {
            if (!args.IsSuccess) Fail("终端页面加载失败。");
        };
        core.ProcessFailed += (_, _) => Fail("终端页面已关闭。");
        core.FrameNavigationStarting += (_, args) => args.Cancel = true;
        core.NewWindowRequested += (_, args) => args.Handled = true;
        core.DownloadStarting += (_, args) => args.Cancel = true;
        core.PermissionRequested += (_, args) => args.State = CoreWebView2PermissionState.Deny;
        core.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All,
            CoreWebView2WebResourceRequestSourceKinds.All);
        core.WebResourceRequested += (_, args) =>
        {
            args.Response = args.Request.Uri == PageUrl && args.ResourceContext == CoreWebView2WebResourceContext.Document
                ? core.Environment.CreateWebResourceResponse(new MemoryStream(html, writable: false).AsRandomAccessStream(),
                    200, "OK", "Content-Type: text/html; charset=utf-8\r\nCache-Control: no-store")
                : core.Environment.CreateWebResourceResponse(null, 403, "Forbidden", "");
        };
        core.WebMessageReceived += Receive;
        ThemeManager.Current.Changed += ApplyTheme;
        core.Navigate(PageUrl);
        await _ready.Task;
        if (!_disposed) ApplyTheme();
    }

    public void WriteBytes(ReadOnlyMemory<byte> bytes)
    {
        if (_disposed || bytes.IsEmpty) return;
        if (bytes.Length > SnapshotLimit || (_pendingBytes > 0 && _pendingBytes + bytes.Length > PendingLimit))
        {
            Fail("终端输出积压过多，请重新连接。");
            return;
        }
        // Chunk large initial snapshots so each message stays within WebView2's message budget.
        for (var offset = 0; offset < bytes.Length; offset += PendingLimit)
        {
            var chunk = bytes.Slice(offset, Math.Min(PendingLimit, bytes.Length - offset)).ToArray();
            _pending.Enqueue(chunk);
            _pendingBytes += chunk.Length;
        }
        Drain();
    }

    private void Drain()
    {
        if (!_ready.Task.IsCompletedSuccessfully || _disposed || _awaitingWrite || !_pending.TryDequeue(out var chunk))
            return;
        _pendingBytes -= chunk.Length;
        _awaitingWrite = true;
        Post(Convert.ToBase64String(chunk));
    }

    public void Resize(int cols, int rows)
    {
        if (cols > 0 && rows > 0) Post(FormattableString.Invariant($"grid:{cols}:{rows}"));
    }

    public void Focus()
    {
        if (_disposed) return;
        _view.Focus(FocusState.Programmatic);
        Post("focus");
    }

    internal void Fit() => Post("fit");
    internal void Clear() => Post("clear");

    internal void Reset()
    {
        _pending.Clear();
        _pendingBytes = 0;
        Post("reset");
    }

    private void ApplyTheme()
    {
        var palette = ThemeManager.Current.Palette;
        _view.DefaultBackgroundColor = ThemeManager.ToWinColor(palette.BgElevated);
        var theme = new
        {
            background = palette.BgElevated.ToHex(),
            foreground = palette.Fg.ToHex(),
            cursor = palette.Accent.ToHex(),
            cursorAccent = palette.BgElevated.ToHex(),
            selectionBackground = palette.AccentSoft.ToHex(),
        };
        Post("theme:" + JsonSerializer.Serialize(theme));
    }

    private void Receive(CoreWebView2 sender, CoreWebView2WebMessageReceivedEventArgs args)
    {
        if (_disposed || args.Source != PageUrl) return;
        var message = args.TryGetWebMessageAsString();
        switch (message)
        {
            case "ready":
                _ready.TrySetResult();
                Drain();
                return;
            case "wrote":
                _awaitingWrite = false;
                Drain();
                return;
            case "nextTab":
                StepRequested?.Invoke(1);
                return;
            case "previousTab":
                StepRequested?.Invoke(-1);
                return;
            case "failed":
                Fail("无法初始化终端。");
                return;
        }

        if (message.StartsWith("size:", StringComparison.Ordinal))
        {
            var parts = message.Split(':');
            if (parts.Length == 3 && int.TryParse(parts[1], NumberStyles.None, CultureInfo.InvariantCulture, out var cols)
                && int.TryParse(parts[2], NumberStyles.None, CultureInfo.InvariantCulture, out var rows)
                && cols > 0 && rows > 0)
                Resized?.Invoke((cols, rows));
            return;
        }

        try
        {
            if (message.StartsWith("input:", StringComparison.Ordinal))
                InputBytes?.Invoke(Convert.FromBase64String(message[6..]));
        }
        catch (FormatException) { }
    }

    private void Post(string message)
    {
        if (!_disposed && _ready.Task.IsCompletedSuccessfully)
            _view.CoreWebView2?.PostWebMessageAsString(message);
    }

    private void Fail(string message)
    {
        if (_disposed) return;
        if (!_ready.TrySetException(new InvalidOperationException(message))) Failed?.Invoke(message);
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        _ready.TrySetCanceled();
        ThemeManager.Current.Changed -= ApplyTheme;
        if (_view.CoreWebView2 is { } core) core.WebMessageReceived -= Receive;
        _pending.Clear();
        _view.Close();
    }

    private static string BuildPage()
    {
        var resources = new ResourceManager("Riffet.Features.Terminal.TerminalAssets", typeof(WebView2TerminalBackend).Assembly);
        string Read(string name)
        {
            var encoded = resources.GetString(name) ?? throw new InvalidOperationException("缺少 xterm.js 资源。");
            using var gzip = new GZipStream(new MemoryStream(Convert.FromBase64String(encoded)), CompressionMode.Decompress);
            using var reader = new StreamReader(gzip);
            return reader.ReadToEnd();
        }

        // TERMINAL_KEPT_ROWS.web.
        return $$"""
            <!doctype html>
            <html><head><meta charset="utf-8">
            <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
            <style>
            {{Read("Style")}}
            html, body, #terminal { width: 100%; height: 100%; margin: 0; overflow: hidden; }
            </style></head><body><div id="terminal"></div>
            <script>{{Read("Xterm")}}</script>
            <script>{{Read("FitAddon")}}</script>
            <script>
            const send = value => chrome.webview.postMessage(value);
            try {
                const terminal = new Terminal({
                    fontFamily: 'Cascadia Mono, Consolas, monospace',
                    fontSize: {{FontSize.Sm}}, scrollback: 10000, screenReaderMode: true,
                    cursorInactiveStyle: 'outline', linkHandler: { activate() {} }
                });
                const element = document.getElementById('terminal');
                const fitAddon = new FitAddon.FitAddon();
                terminal.loadAddon(fitAddon);
                terminal.open(element);
                // A candidate-confirmation Enter belongs to Windows IME. xterm still owns
                // compositionend, ordinary paste, escape sequences and shell shortcuts.
                let composing = false;
                element.addEventListener('compositionstart', () => composing = true, true);
                element.addEventListener('compositionend', () => composing = false, true);
                terminal.attachCustomKeyEventHandler(e => {
                    if (e.key === 'Enter' && (e.isComposing || composing || e.keyCode === 229)) return false;
                    if (e.key !== 'Tab' || !e.ctrlKey || e.altKey || e.isComposing || composing) return true;
                    e.preventDefault();
                    if (e.type === 'keydown') send(e.shiftKey ? 'previousTab' : 'nextTab');
                    return false;
                });
                const encode = bytes => {
                    let binary = '';
                    for (const byte of bytes) binary += String.fromCharCode(byte);
                    return btoa(binary);
                };
                const encoder = new TextEncoder();
                terminal.onData(text => send('input:' + encode(encoder.encode(text))));
                terminal.onBinary(text => send('input:' + btoa(text)));
                let lastSize = '';
                function fit() {
                    if (!element.clientWidth || !element.clientHeight) return;
                    fitAddon.fit();
                    const size = terminal.cols + ':' + terminal.rows;
                    if (lastSize === size) return;
                    lastSize = size;
                    send('size:' + size);
                }
                new ResizeObserver(fit).observe(element);
                chrome.webview.addEventListener('message', ({ data }) => {
                    if (data === 'focus') terminal.focus();
                    else if (data === 'fit') { lastSize = ''; fit(); }
                    else if (data === 'clear') terminal.write('', () => terminal.clear());
                    else if (data === 'reset') terminal.write('', () => terminal.reset());
                    else if (data.startsWith('grid:')) {
                        const [cols, rows] = data.slice(5).split(':').map(Number);
                        if (cols > 0 && rows > 0) terminal.write('', () => terminal.resize(cols, rows));
                    } else if (data.startsWith('theme:')) {
                        const theme = JSON.parse(data.slice(6));
                        terminal.options.theme = theme;
                        document.body.style.backgroundColor = theme.background;
                    } else {
                        terminal.write(Uint8Array.from(atob(data), c => c.charCodeAt(0)), () => send('wrote'));
                    }
                });
                send('ready');
                fit();
            } catch {
                send('failed');
            }
            </script></body></html>
            """;
    }
}
