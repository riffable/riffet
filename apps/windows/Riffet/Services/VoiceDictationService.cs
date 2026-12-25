using NAudio.Wave;

namespace Riffet.Services;

public sealed class VoiceDictationService : IDisposable
{
    // DICTATION_BUDGET.maxDurationMs in packages/contracts/src/budgets.ts.
    private const int MaxDurationSeconds = 5 * 60;
    private static readonly WaveFormat Format = new(16_000, 16, 1);
    private readonly object _gate = new();
    private Recording? _recording;
    private bool _disposed;

    public bool IsRecording
    {
        get { lock (_gate) return _recording is not null; }
    }

    public event Action<bool>? RecordingChanged;

    public void StartRecording()
    {
        lock (_gate)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            if (_recording is not null) return;
            // WaveInEvent captures the current SynchronizationContext for RecordingStopped.
            // Create it on a worker so that stopping on the UI thread can wait for the last buffer.
            var recording = Task.Run(() => new Recording()).GetAwaiter().GetResult();
            try
            {
                recording.Input.StartRecording();
                _recording = recording;
            }
            catch
            {
                recording.Dispose();
                throw;
            }
        }
        RecordingChanged?.Invoke(true);
    }

    public byte[] StopRecordingAndGetWav()
    {
        byte[] wav;
        try
        {
            lock (_gate)
            {
                if (_recording is not { } recording) return [];
                _recording = null;
                using (recording)
                {
                    recording.Input.StopRecording();
                    var error = recording.Stopped.Task.WaitAsync(TimeSpan.FromSeconds(3)).GetAwaiter().GetResult();
                    if (error is not null) throw new IOException("Microphone recording failed.", error);
                    recording.Writer.Flush();
                    wav = recording.Output.ToArray();
                }
            }
        }
        catch
        {
            RecordingChanged?.Invoke(false);
            throw;
        }
        RecordingChanged?.Invoke(false);
        return wav;
    }

    public void Dispose()
    {
        lock (_gate)
        {
            if (_disposed) return;
            _disposed = true;
        }
        try { StopRecordingAndGetWav(); }
        catch (Exception ex) { System.Diagnostics.Debug.WriteLine(ex); }
    }

    private sealed class Recording : IDisposable
    {
        private int _remainingBytes = Format.AverageBytesPerSecond * MaxDurationSeconds;
        public WaveInEvent Input { get; } = new() { WaveFormat = Format };
        public MemoryStream Output { get; } = new();
        public WaveFileWriter Writer { get; }
        public TaskCompletionSource<Exception?> Stopped { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public Recording()
        {
            Writer = new WaveFileWriter(Output, Format);
            Input.DataAvailable += (_, e) =>
            {
                var count = Math.Min(_remainingBytes, e.BytesRecorded);
                if (count == 0) return;
                Writer.Write(e.Buffer, 0, count);
                _remainingBytes -= count;
            };
            Input.RecordingStopped += (_, e) => Stopped.TrySetResult(e.Exception);
        }

        public void Dispose()
        {
            Input.Dispose();
            Writer.Dispose();
            Output.Dispose();
        }
    }
}
