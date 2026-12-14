import { samePathSync } from '@riffet/plugin-api/kit';
import { sameInput } from './composer.js';
import { composerInput, type AgyRecord } from './protocol.js';
import { userBoundary, type Runtime } from './runtime.js';
import { agyStepIdentity, mapLiveSnapshot } from './transcript.js';

/** Matches pending runs against native USER_INPUT records and emits the receipt that settles their delivery. */
export async function receipts(runtime: Runtime) {
  const snapshot = runtime.snapshot;
  if (!snapshot) return;
  const sessionId = runtime.context.session.id;
  const pending = await runtime.host.runs.find(sessionId, { unfinished: true });
  const mapped = mapLiveSnapshot(snapshot, sessionId).events.filter(event => event.type === 'user_message_chunk');
  const claimedIds = new Set(pending.map(run => run.nativeMessageId).filter((id): id is string => Boolean(id)));
  const current = userBoundary(snapshot);
  const candidatesByRun: Array<{ run: (typeof pending)[number]; matches: Array<{ event: (typeof mapped)[number] }> }> = [];
  for (const run of pending) {
    // A released uncertain run must not claim a future prompt by text (native/AGENTS.md).
    if (run.intent === 'steer' || !run.nativeInputBoundary || run.nativeMessageId || run.queueReleasedAt) continue;
    let boundary: AgyRecord;
    try {
      boundary = JSON.parse(run.nativeInputBoundary);
    } catch {
      continue;
    }
    if (
      boundary.version !== 1 ||
      typeof boundary.root !== 'string' ||
      !boundary.root ||
      !samePathSync(boundary.root, runtime.launch.geminiDir) ||
      !Array.isArray(boundary.users) ||
      (boundary.id && boundary.id !== snapshot.conversationId)
    ) {
      continue;
    }
    if (
      (boundary.trajectoryId && boundary.trajectoryId !== snapshot.trajectoryId) ||
      boundary.users.length > current.length ||
      boundary.users.some((user: string, index: number) => user !== current[index])
    ) {
      continue;
    }
    const hasText = Boolean(run.renderedText?.trim());
    const matches = snapshot.steps.flatMap((step, index) => {
      const identity = composerInput(step) ? agyStepIdentity(snapshot, step, index) : undefined;
      const body = step.userInput?.userResponse;
      const bodyText = typeof body === 'string' ? body : '';
      const hasMedia =
        (Array.isArray(step.userInput?.images) && step.userInput.images.length > 0) ||
        (Array.isArray(step.userInput?.media) && step.userInput.media.length > 0);
      const matchesInput = hasText ? sameInput(body, run.renderedText) : !bodyText.trim() && hasMedia;
      if (
        !identity ||
        boundary.users.includes(identity) ||
        !matchesInput ||
        typeof step.metadata?.executionId !== 'string'
      ) {
        return [];
      }
      const nativeId = `agy:${identity}:user`;
      if (claimedIds.has(nativeId)) return [];
      const event = mapped.find(item => item.nativeTurnId === step.metadata.executionId && item.nativeId === nativeId);
      return event ? [{ event }] : [];
    });
    candidatesByRun.push({ run, matches });
  }
  for (const { run, matches } of candidatesByRun) {
    if (matches.length !== 1) continue;
    const match = matches[0]!;
    const nativeId = match.event.nativeId;
    if (claimedIds.has(nativeId)) continue;
    if (candidatesByRun.filter(other => other.matches.some(candidate => candidate.event.nativeId === nativeId)).length !== 1) continue;
    claimedIds.add(nativeId);
    runtime.host.emitEvent(sessionId, {
      type: 'native_input_receipt',
      // The receipt carries the native user message's own id: the run's `nativeMessageId` is taken from it, and the
      // timeline pairs that message with the run's row by it. Any other id shows the prompt twice.
      nativeId,
      nativeTurnId: match.event.nativeTurnId,
      runId: run.id,
      createdAt: match.event.createdAt,
      data: { commandId: run.commandId, content: { type: 'text', text: run.renderedText ?? '' } },
    });
  }
  return pending;
}
