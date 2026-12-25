using System.IO.Compression;
using System.Net;
using System.Resources;
using System.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.Web.WebView2.Core;

namespace Riffet.Features.Files;

/// <summary>Serves a read-only preview entirely from memory, with no device or file-system access.</summary>
internal sealed class HtmlPreviewHost : IDisposable
{
    private const string Page = "https://riffet-preview.invalid/index.html";
    private const string Script = "https://riffet-preview.invalid/mermaid.js";
    private const string RenderScript = "https://riffet-preview.invalid/render.js";
    private const string StaticPolicy =
        "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'";
    private const string MermaidPolicy =
        "sandbox allow-scripts allow-same-origin; default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'";
    private const string Renderer = """
        mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', flowchart: { htmlLabels: false } });
        const source = document.getElementById('source');
        mermaid.render('diagram', source.value).then(({ svg }) => {
            document.getElementById('result').innerHTML = svg;
        }).catch(() => {
            document.getElementById('result').textContent = '无法渲染 Mermaid 图。';
        });
        """;

    private static readonly Lazy<byte[]> Mermaid = new(() =>
    {
        var resources = new ResourceManager("Riffet.Features.Files.MermaidAsset", typeof(HtmlPreviewHost).Assembly);
        var encoded = resources.GetString("ScriptGzip") ?? throw new InvalidOperationException("缺少 Mermaid 资源。");
        using var gzip = new GZipStream(new MemoryStream(Convert.FromBase64String(encoded)), CompressionMode.Decompress);
        using var output = new MemoryStream();
        gzip.CopyTo(output);
        return output.ToArray();
    });

    private readonly WebView2 _view = new();
    private bool _disposed;

    public UIElement View => _view;

    public async Task ShowAsync(string source, bool mermaid)
    {
        var script = mermaid ? await Task.Run(() => Mermaid.Value) : null;
        if (_disposed) return;
        await _view.EnsureCoreWebView2Async();
        if (_disposed) return;
        var core = _view.CoreWebView2!;
        var html = mermaid
            ? $"""
              <!doctype html><meta charset="utf-8"><meta name="color-scheme" content="light dark">
              <textarea id="source" hidden>{WebUtility.HtmlEncode(source)}</textarea>
              <main id="result"></main>
              <script src="/mermaid.js"></script><script src="/render.js"></script>
              """
            : source;

        core.Settings.AreDevToolsEnabled = false;
        core.Settings.AreDefaultScriptDialogsEnabled = false;
        core.Settings.IsScriptEnabled = mermaid;
        core.Settings.IsWebMessageEnabled = false;
        core.Settings.AreHostObjectsAllowed = false;
        core.Settings.AreDefaultContextMenusEnabled = false;
        core.NavigationStarting += (_, args) => args.Cancel = args.Uri != Page;
        core.FrameNavigationStarting += (_, args) => args.Cancel = true;
        core.NewWindowRequested += (_, args) => args.Handled = true;
        core.DownloadStarting += (_, args) => args.Cancel = true;
        core.PermissionRequested += (_, args) => args.State = CoreWebView2PermissionState.Deny;
        core.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All,
            CoreWebView2WebResourceRequestSourceKinds.All);
        core.WebResourceRequested += (_, args) =>
        {
            if (args.Request.Uri.StartsWith("data:", StringComparison.OrdinalIgnoreCase)) return;

            var response = args.Request.Uri switch
            {
                Page => (Encoding.UTF8.GetBytes(html), "text/html; charset=utf-8",
                    mermaid ? MermaidPolicy : StaticPolicy),
                Script when script is not null => (script, "text/javascript; charset=utf-8", ""),
                RenderScript when mermaid => (Encoding.UTF8.GetBytes(Renderer), "text/javascript; charset=utf-8", ""),
                _ => ((byte[]?)null, "", ""),
            };
            if (args.Request.Method != "GET" || response.Item1 is not { } body)
            {
                args.Response = core.Environment.CreateWebResourceResponse(null, 403, "Forbidden", "");
                return;
            }
            var headers = $"Content-Type: {response.Item2}\r\nX-Content-Type-Options: nosniff\r\nCache-Control: no-store\r\nX-DNS-Prefetch-Control: off\r\nReferrer-Policy: no-referrer";
            if (response.Item3.Length > 0) headers += $"\r\nContent-Security-Policy: {response.Item3}";
            args.Response = core.Environment.CreateWebResourceResponse(new MemoryStream(body).AsRandomAccessStream(), 200, "OK", headers);
        };
        core.Navigate(Page);
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        _view.Close();
    }
}
