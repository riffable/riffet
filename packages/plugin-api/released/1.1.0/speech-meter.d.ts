/** One segment or reply. No text, audio or clock is retained. Feed time spent waiting on the engine,
 * excluding player backpressure, and PCM size in bytes. */
export declare class SpeechMeter {
    private bytes;
    private elapsed;
    private firstAudioMs;
    private bufferMs;
    private chunks;
    private get audioMs();
    push(pcm: Uint8Array, waitedMs: number, replyChars?: number): void;
    finish(finalWaitMs?: number): {
        firstAudioMs: number;
        audioMs: number;
        elapsedMs: number;
        chunks: number;
        rtf: number;
        bufferMs: number;
    };
}
