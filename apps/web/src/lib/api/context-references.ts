import type { AgentMention, NativeBackendId, Run, SessionReferenceInput } from '@contracts';

export interface FileContextReference { kind?: 'file'; path: string; line?: number; text?: string; inline?: boolean; }
export interface SessionContextReference extends SessionReferenceInput {
  title?: string;
  backendId?: NativeBackendId;
  inline?: boolean;
  path?: never;
  line?: never;
  text?: never;
}
/** An @-mentioned Agent the conversation may call (docs/AGENT-CALLS.md); `label` is for the chip only. */
export interface AgentContextReference extends AgentMention {
  kind: 'agent';
  label?: string;
  path?: never;
  line?: never;
  text?: never;
}
export type PromptContextReference = FileContextReference | SessionContextReference | AgentContextReference;

/** The reference fields a message carries on the wire (`NativeMessageInput`). */
export interface MessageContextInput {
  context?: FileContextReference[];
  references?: SessionReferenceInput[];
  agents?: AgentMention[];
}

export const isSessionReference = (reference: PromptContextReference): reference is SessionContextReference => reference.kind === 'session';
export const isAgentReference = (reference: PromptContextReference): reference is AgentContextReference => reference.kind === 'agent';
export const isFileReference = (reference: PromptContextReference): reference is FileContextReference => reference.kind !== 'session' && reference.kind !== 'agent';
export const sameContextReference = (left: PromptContextReference, right: PromptContextReference): boolean => isSessionReference(left)
  ? isSessionReference(right) && left.sessionId === right.sessionId
  // One mention per team member or per Agent: its provider and model are a choice on the chip, not another mention.
  : isAgentReference(left)
    ? isAgentReference(right) && (left.memberId || right.memberId ? left.memberId === right.memberId : left.backendId === right.backendId)
  : isFileReference(right) && left.path === right.path && left.line === right.line;
export function mergeRestoredReferences(current: PromptContextReference[], restored: PromptContextReference[]): PromptContextReference[] {
  return [...restored, ...current.filter(item => !restored.some(reference => sameContextReference(reference, item)))];
}
export function messageContext(references: readonly PromptContextReference[]): MessageContextInput {
  const context = references.filter(isFileReference).map(({ path, line }) => ({ path, ...(line === undefined ? {} : { line }) }));
  const sessions = references.filter(isSessionReference).map(({ sessionId, fromRunId }) => ({ kind: 'session' as const, sessionId, ...(fromRunId ? { fromRunId } : {}) }));
  const agents = references.filter(isAgentReference).map(({ backendId, backendProfileId, model, memberId, label }) => ({
    backendId,
    ...(backendProfileId ? { backendProfileId } : {}),
    ...(model ? { model } : {}),
    ...(memberId ? { memberId } : {}),
    ...(memberId && label ? { label } : {}),
  }));
  return { ...(context.length ? { context } : {}), ...(sessions.length ? { references: sessions } : {}), ...(agents.length ? { agents } : {}) };
}
export function restoreContext(input: MessageContextInput, run?: Run): PromptContextReference[] {
  return [...input.context ?? [], ...input.references?.map(item => {
    const captured = run?.native?.contextSnapshots?.find(snapshot => snapshot.sessionId === item.sessionId);
    // Exact recovery retains the previously chosen version even when this local Run has no receipt yet.
    return { ...item, ...(captured ? { title: captured.title, backendId: captured.backendId, fromRunId: run!.id } : {}) };
  }) ?? [], ...input.agents?.map(item => ({ kind: 'agent' as const, ...item })) ?? []];
}

/** An editable new-recipient draft starts from source identity, never another recipient's Run. */
export function restoreNewSessionContext(input: MessageContextInput): PromptContextReference[] {
  return restoreContext(input).map(reference => {
    if (!isSessionReference(reference)) return reference;
    const { fromRunId: _previousRecipient, ...source } = reference;
    return source;
  });
}
