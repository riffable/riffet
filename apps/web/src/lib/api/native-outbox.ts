import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import type { ModelChatConfigPatch, NativeBackendId, NativeStopRequest, NativeTurnTarget, TextRef, ToolGroupId } from '@contracts';
import { safeDiagnostic, safeErrorParams } from '../../../../../packages/plugin-api/src/kit/error-diagnostics';
import { HttpError } from '../errors';
import { nativeOutboxPayload, readNativeOutbox, removeNativeOutbox, writeNativeOutbox } from '../native-outbox-storage';
import type { MessageContextInput } from './context-references';

export interface NativeMessageInput extends MessageContextInput {
  commandId: string;
  text: string;
  attachments?: Array<{ id: string }>;
  expectedConfigRevision?: number;
  stop?: NativeStopRequest;
}

export interface NativeSteerInput extends Omit<NativeMessageInput, 'expectedConfigRevision' | 'stop'> { target: NativeTurnTarget; }

interface NativeOutboxFailure {
  error: string;
  errorRef?: TextRef;
}

interface NativeOutboxRecovery {
  failure?: NativeOutboxFailure;
  uncertainReason?: NativeOutboxFailure;
  invalidReason?: string;
}

/** Store diagnostics for presentation in the active language. HTTP details are not an outbox field. */
function safeFailure(message: unknown, ref?: Pick<HttpError, 'code' | 'params'>): NativeOutboxFailure {
  const error = typeof message === 'string' ? safeDiagnostic(message) : '';
  if (typeof ref?.code !== 'string' || !/^[A-Z][A-Z0-9_]{0,127}$/.test(ref.code)) return { error };
  const params = safeErrorParams(ref.params);
  return { error, errorRef: { code: ref.code, ...(params ? { params } : {}) } };
}

export function nativeSubmissionFailure(error: unknown): NativeOutboxFailure {
  return safeFailure(error instanceof Error ? error.message : '', error instanceof HttpError ? error : undefined);
}

export function nativeOutboxFailure(record: NativeOutboxRecovery): NativeOutboxFailure | undefined {
  if (record.invalidReason) return safeFailure(record.invalidReason);
  if (record.failure) return safeFailure(record.failure.error, record.failure.errorRef);
}

export function nativeOutboxUncertainReason(record: NativeOutboxRecovery): NativeOutboxFailure | undefined {
  if (record.uncertainReason) return safeFailure(record.uncertainReason.error, record.uncertainReason.errorRef);
}

export interface NativeSessionCreateInput extends NativeOutboxRecovery {
  /** Local acknowledgements, omitted from the create protocol. */
  draftCleared?: boolean;
  rejected?: boolean;
  backendId?: NativeBackendId;
  backendProfileId?: string;
  clientSessionId: string;
  projectId?: string;
  projectless?: boolean;
  title?: string;
  model?: string;
  mode?: string;
  approval?: string;
  /** The phones (`device:<id>`) the agent may control; absent or empty means none. */
  toolGroups?: ToolGroupId[];
  /** MCP servers and skills switched off for this conversation, `mcp:<name>` / `skill:<name>`; absent or empty means all on. */
  extensionsOff?: string[];
  /** The 任务 this conversation starts; absent, it belongs to none. */
  workItemId?: string;
  /** The team member that owns this conversation (docs/TEAM.md). */
  agentMemberId?: string;
  /** Optional initial Model Chat configuration applied before the first turn dispatches. */
  chatConfig?: ModelChatConfigPatch;
  workflowEditorId?: string;
  initialMessage: NativeMessageInput;
}

export interface NativeSendOutboxEntry extends NativeOutboxRecovery { sessionId: string; body: NativeMessageInput; createdAt: string; mode?: 'interrupt'; steerTarget?: NativeTurnTarget; sourceRunId?: string; ownerRunId?: string; version?: 2; }

const nativeCreateOutboxPrefix = 'riffet.native-create.';
const nativeSendOutboxPrefix = 'riffet.native-send.';
const nativeSteerOutboxPrefix = 'riffet.native-steer.v2.';

/** Persist before POST so an uncertain HTTP result can be retried with the same idempotency keys. */
export function saveNativeCreateRequest(body: NativeSessionCreateInput, updateOnly = false): void {
  writeNativeOutbox(`${nativeCreateOutboxPrefix}${body.clientSessionId}`, JSON.stringify(body), updateOnly);
}

export function removeNativeCreateRequest(clientSessionId: string): void {
  removeNativeOutbox(`${nativeCreateOutboxPrefix}${clientSessionId}`);
}

export function listNativeCreateRequests(): NativeSessionCreateInput[] {
  const result = new Map<string, NativeSessionCreateInput>();
  for (const { value } of readNativeOutbox([nativeCreateOutboxPrefix])) {
    try {
      const parsed = JSON.parse(value) as NativeSessionCreateInput | null;
      if (!parsed?.clientSessionId || !parsed.initialMessage?.commandId || !(parsed.projectId || parsed.projectless === true)) continue;
      const prior = result.get(parsed.clientSessionId);
      if (prior && JSON.stringify(nativeOutboxPayload(prior)) !== JSON.stringify(nativeOutboxPayload(parsed))) {
        prior.invalidReason = i18n._(msg`保存的消息存在冲突，无法重试`);
        prior.rejected = undefined;
      }
      else result.set(parsed.clientSessionId, { ...parsed, ...prior, ...(parsed.draftCleared ? { draftCleared: true } : {}), ...(parsed.rejected ? { rejected: true } : {}) });
    } catch { /* Retain unreadable recovery records. */ }
  }
  return [...result.values()];
}

const nativeSendOutboxKey = (sessionId: string, commandId: string, steer = false) => `${steer ? nativeSteerOutboxPrefix : nativeSendOutboxPrefix}${sessionId}.${commandId}`;

/** A steer record: anything that names a target, a format version, or a queued source run. */
export const isSteerEntry = (entry: NativeSendOutboxEntry): boolean => Boolean(entry.steerTarget || entry.version !== undefined || entry.sourceRunId !== undefined);

function validSteerTarget(target: NativeTurnTarget | undefined): boolean {
  return Boolean(target && typeof target.nativeSessionId === 'string' && target.nativeSessionId && typeof target.turnId === 'string' && target.turnId);
}

/** The dedicated mapper is shared by first send and retry; it cannot acquire current config/target. */
export function nativeSteerInput(entry: NativeSendOutboxEntry): NativeSteerInput {
  if (entry.invalidReason || entry.version !== 2 || !validSteerTarget(entry.steerTarget) || entry.mode || entry.body.expectedConfigRevision !== undefined || entry.body.stop !== undefined || entry.sourceRunId !== undefined && (typeof entry.sourceRunId !== 'string' || !entry.sourceRunId)) {
    throw new Error(entry.invalidReason ?? i18n._(msg`补充草稿不完整，请恢复后重试`));
  }
  const { commandId, text, attachments, context, references, agents } = entry.body;
  return { commandId, text, ...(attachments ? { attachments } : {}), ...(context ? { context } : {}), ...(references ? { references } : {}), ...(agents ? { agents } : {}), target: { nativeSessionId: entry.steerTarget!.nativeSessionId, turnId: entry.steerTarget!.turnId } };
}

export function saveNativeSendRequest(entry: NativeSendOutboxEntry, updateOnly = false): void {
  const steer = isSteerEntry(entry);
  if (!entry.invalidReason && steer) nativeSteerInput(entry);
  writeNativeOutbox(nativeSendOutboxKey(entry.sessionId, entry.body.commandId, steer), JSON.stringify(entry), updateOnly);
}

export function removeNativeSendRequest(sessionId: string, commandId: string): void {
  removeNativeOutbox(nativeSendOutboxKey(sessionId, commandId));
  removeNativeOutbox(nativeSendOutboxKey(sessionId, commandId, true));
}

export function listNativeSendRequests(sessionId: string): NativeSendOutboxEntry[] {
  const prefixes = [nativeSendOutboxPrefix, nativeSteerOutboxPrefix].map(prefix => `${prefix}${sessionId}.`);
  const result = new Map<string, NativeSendOutboxEntry>();
  for (const { key, value } of readNativeOutbox(prefixes)) {
    try {
      const parsed = JSON.parse(value) as NativeSendOutboxEntry | null;
      if (parsed?.sessionId !== sessionId || !parsed.body?.commandId || typeof parsed.body.text !== 'string') continue;
      const steer = key.startsWith(nativeSteerOutboxPrefix);
      if (steer) {
        try { nativeSteerInput(parsed); }
        catch { parsed.invalidReason ??= i18n._(msg`补充草稿不完整，请恢复后重试`); }
      } else if (isSteerEntry(parsed)) {
        parsed.invalidReason = i18n._(msg`无法读取补充草稿，请恢复后重试`);
      }
      const prior = result.get(parsed.body.commandId);
      if (prior && JSON.stringify(nativeOutboxPayload(prior)) !== JSON.stringify(nativeOutboxPayload(parsed))) prior.invalidReason = i18n._(msg`保存的消息存在冲突，无法重试`);
      else result.set(parsed.body.commandId, { ...parsed, ...prior });
    } catch {
      // Retain unreadable records for recovery; never turn them into ordinary sends.
    }
  }
  return [...result.values()];
}
