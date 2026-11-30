import type {
  NativeActivity,
  NativeContext,
  NativeStatus,
  Project,
  Session,
} from '../../../../../packages/contracts/src/index.js';
import { KeyedTurnTrackers } from '../shared/turn-tracker.js';
import type { NativeBackendProfileConfig, NativeControlMessage } from '../types.js';
import type { PiEntry } from './history.js';
import type { PiStepMetering } from './metering.js';
import type { PiTerminalBinding, PiTerminalConnection } from './binding.js';
import type { PiRpcTransport } from './transport.js';
import type { PiLiveBranch } from './transcript.js';

const KIB = 1024;
const MIB = KIB * KIB;

export const REQUEST_TIMEOUT_MS = 30_000;
/** A written command stays fenced if its bridge response is lost. */
export const PROMPT_ACK_GRACE_MS = 5 * 60_000;
// perf-rules: allow Pi RPC inline image limit moved from runtime.ts
export const MAX_INLINE_IMAGE_BYTES = 20 * MIB;
export const IMAGE_MEDIA_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

export type RecordValue = Record<string, unknown>;

/** One streamed assistant block that has not reached pi's session file yet. */
export interface PiDraft {
  key: string;
  assistantStep: number;
  contentIndex: number;
  thought: boolean;
  text: string;
  at: string;
  entryId?: string;
  messageTimestamp?: number;
  turnId?: string;
  runId?: string;
}

export interface PiDelivery {
  readonly commandId: string;
  readonly runId: string;
  readonly lastEntryId: string | null;
  readonly at: string;
  entryId?: string;
  receiptTimer?: NodeJS.Timeout;
  readonly recovered?: boolean;
}

export interface PiProcess {
  readonly connection: PiTerminalConnection;
  ready: boolean;
  identityConfirmed: boolean;
  stopping: boolean;
  exited: boolean;
  exitTask?: Promise<void>;
  settling?: Promise<void>;
  syncing?: { rpc: PiRpcTransport; task: Promise<void> };
  pid?: number;
  pendingCommandId?: string;
  eventSequence?: number;
  adopted?: boolean;
  lastSettlement?: string;
  lastAssistant?: RecordValue;
  /** Handshake events that may have arrived in the same read as the state response. */
  snapshotEvents?: { frames: RecordValue[]; bytes: number };
}

export interface PiDesired {
  provider?: string;
  modelId?: string;
  thinkingLevel?: string;
}

export interface PiConversation {
  readonly workbenchSessionId: string;
  session: Session;
  project: Project;
  profile: NativeBackendProfileConfig;
  nativeSessionId?: string;
  readonly listeners: Set<(message: NativeControlMessage) => void>;
  readonly wakers: Set<() => void>;
  context?: NativeContext;
  proc?: PiProcess;
  terminal: PiTerminalBinding;
  starting?: Promise<PiProcess>;
  observing?: Promise<PiProcess | undefined>;
  status: NativeStatus;
  failure?: string;
  connectionFailure?: string;
  disposed: boolean;
  nativeActive: boolean;
  terminalAttention?: RecordValue;
  branch?: PiLiveBranch;
  configuring?: boolean;
  /** A queued turn can start before the previous turn finishes draining. */
  readonly settlingTurns: Set<string>;
  /** The selection a send must apply before its prompt. */
  desired?: PiDesired;
  /** What pi last reported. */
  reported: PiDesired;
  /** Unsettled prompts, by workbench command id. */
  readonly deliveries: Map<string, PiDelivery>;
  /** Confirmed native user entries, mapped to the command they answered. */
  readonly turns: Map<string, { commandId: string; runId: string }>;
  readonly drafts: Map<string, PiDraft>;
  readonly metering: PiStepMetering;
  activeTurn?: string;
  activeRunId?: string;
  /** Increments for each assistant message in a turn; draft keys stay unique across tool loops. */
  assistantStep: number;
  loaded: boolean;
  firstMessage?: string;
  compaction?: NativeActivity;
  compactions: number;
}

export const piTurns = new KeyedTurnTrackers<object>();

export function str(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

export function record(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function messageOf(entry: PiEntry): RecordValue | undefined {
  return record(entry.message);
}

/** The user text of a prompt entry, ignoring images. */
export function promptText(entry: PiEntry): string {
  const content = messageOf(entry)?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.flatMap(value => {
    const block = record(value);
    return block?.type === 'text' && typeof block.text === 'string' ? [block.text] : [];
  }).join('\n');
}

/** The workbench model form pi understands: `provider/modelId[effort=level]`. */
export function piModelValue(provider: string | undefined, modelId: string, thinkingLevel?: string): string {
  return `${provider ? `${provider}/` : ''}${modelId}${thinkingLevel ? `[effort=${thinkingLevel}]` : ''}`;
}

export function splitModel(value: string | undefined): { provider?: string; modelId?: string } {
  const model = value?.trim();
  if (!model) return {};
  const slash = model.indexOf('/');
  if (slash <= 0) return { modelId: model };
  return { provider: model.slice(0, slash), modelId: model.slice(slash + 1) };
}

export function readReported(data: RecordValue): PiDesired {
  const model = record(data.model);
  const provider = str(model?.provider);
  const modelId = str(model?.id);
  const thinking = str(data.thinkingLevel);
  return {
    ...(provider ? { provider } : {}),
    ...(modelId ? { modelId } : {}),
    ...(thinking ? { thinkingLevel: thinking } : {}),
  };
}

/** A model selection is already in force when pi reports the same provider, id and level. */
export function sameSelection(reported: PiDesired, desired: PiDesired): boolean {
  if (desired.modelId && desired.modelId !== reported.modelId) return false;
  if (desired.provider && desired.provider !== reported.provider) return false;
  if (desired.thinkingLevel && desired.thinkingLevel !== reported.thinkingLevel) return false;
  return true;
}

export function notify(state: PiConversation, message: NativeControlMessage): void {
  for (const listener of state.listeners) {
    try { listener(message); } catch { /* one subscriber must not stop the others */ }
  }
}

export function wake(state: PiConversation): void {
  for (const waker of state.wakers) {
    try { waker(); } catch { /* one reader must not stop the others */ }
  }
}
