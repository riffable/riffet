using Microsoft.UI.Xaml;

namespace Riffet.Features.Terminal;

/// <summary>UI-thread terminal surface. The dock owns the remote connection.</summary>
public interface ITerminalSurfaceBackend : IDisposable
{
    UIElement View { get; }
    event Action<byte[]> InputBytes;
    event Action<(int Cols, int Rows)> Resized;
    Task InitializeAsync();
    void WriteBytes(ReadOnlyMemory<byte> bytes);
    void Resize(int cols, int rows);
    void Focus();
}
