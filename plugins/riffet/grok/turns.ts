// What the hook bridge (runtime side) and the transcript source (store side) agree on: turn identity, how a turn
// ended, and what the source is built from (docs/GROK.md §3.3).

/**
 * A Grok turn's id: the user message's `providerOptions.cursor.requestId` in `session.sqlite`, which is also the hooks'
 * `promptId` (`UserPromptSubmit`, `Stop`, `StopCancelled`, `StopFailure`). Runs, receipts and lane turns all use it.
 */
export type GrokTurnId = string;

/** `interrupted`: the CLI went away mid-turn (its terminal exited), which no hook reports. */
export type GrokTurnEnd = 'completed' | 'cancelled' | 'failed' | 'interrupted';

/** How a turn ended, as a lifecycle hook reported it. `Stop(reason: "shutdown")` has no `promptId` and is not one. */
export interface GrokTurnOutcome {
  nativeSessionId: string;
  promptId: GrokTurnId;
  end: GrokTurnEnd;
  /** ISO time the hook fired. */
  at: string;
  /** `StopFailure`'s `error` with its details, for a failed turn. */
  error?: string;
}

/** The outcomes the hook bridge has recorded, kept on disk so a restarted server still has them. */
export interface GrokTurnOutcomes {
  outcome(nativeSessionId: string, promptId: GrokTurnId): GrokTurnOutcome | undefined;
}

/** What the runtime hands the transcript source of one Riffet session. */
export interface GrokTranscriptSourceInput {
  /** The Grok session the Riffet session is bound to, or undefined before it has one. */
  nativeSessionId(): string | undefined;
  /** `<GROK_HOME>/agent-host/sessions/<id>` for that session (holds `session.sqlite`, `meta.json`), or undefined. */
  sessionDir(): string | undefined;
  outcomes: GrokTurnOutcomes;
}

/**
 * The lane id of the user row a prompt produces. The transcript source writes the user row under it and the runtime's
 * `native_input_receipt` names the same id, so the timeline pairs them instead of showing the prompt twice.
 */
export function userRowNativeId(promptId: GrokTurnId): string {
  return `user:${promptId}`;
}
