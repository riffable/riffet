import type { ModelRuntime, PluginService } from './index.js';
export interface SpeechCapabilities {
    /** Incremental providers can consume writes before the final flush. */
    input: 'segment' | 'incremental';
    /** Stream produces playable PCM during synthesis. Batch produces it only after the segment is complete. */
    output: 'stream' | 'batch';
    cancellation: 'cooperative' | 'restart' | 'discard';
    maxSegmentChars: number;
    concurrency: number;
    /** Where the text goes relative to the provider's host. Never infer this from a model name. */
    processing: 'local' | 'external';
}
export interface SpeechVoice {
    id: string;
    title: string;
    languages: readonly string[];
}
/** One ordered segment or reply. The consumer drains audio concurrently with writes and flush.
 * PCM16LE mono at 24 kHz. A normal iterator end acknowledges the segment. */
export interface SpeechSynthesisSession {
    write(text: string): void | Promise<void>;
    flush(): void | Promise<void>;
    readonly audio: AsyncIterable<Uint8Array>;
    cancel(): void | Promise<void>;
    close(): void | Promise<void>;
}
export interface SpeechProvider {
    /** A stable local name, scoped by the registering plugin's id. */
    readonly id: string;
    readonly title: string;
    readonly voices: readonly SpeechVoice[];
    readonly capabilities: SpeechCapabilities;
    readonly runtime?: ModelRuntime;
    ready(): Promise<boolean>;
    warm?(signal: AbortSignal): Promise<void>;
    createSession(options: {
        voice: string;
        signal: AbortSignal;
    }): SpeechSynthesisSession | Promise<SpeechSynthesisSession>;
    /** Optional in-process extension. One session per playback. Writes are transport
     * chunks, not inference boundaries. Keep voice/context across writes, bound the
     * total by SPEECH_OUTPUT_BUDGET.maxSpokenChars, and drain through one flush.
     * Never carry state to the next reply. createSession serves older consumers. */
    createReplySession?(options: {
        voice: string;
        signal: AbortSignal;
    }): SpeechSynthesisSession | Promise<SpeechSynthesisSession>;
    dispose?(): void | Promise<void>;
}
/**
 * Declare riffet.speech-output as a dependency and request its `providers` service with range `^1`.
 * An isolated provider can register external, segment-based synthesis only, without a runtime.
 * The returned function withdraws the provider. Deactivation withdraws all remaining registrations.
 */
export interface SpeechProviderService extends PluginService {
    register(provider: SpeechProvider): Promise<() => void>;
}
