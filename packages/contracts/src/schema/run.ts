/*
 * Run wire contract as a zod v4 schema.
 *
 * This mirrors `Run` and `NativeRunDetails` in `packages/contracts/src/index.ts`; that interface
 * stays the source callers use. `RunState` and `NativeDeliveryState` are closed because the Kotlin
 * client switches over them exhaustively; the metrics enums decode unknown spellings to `UNKNOWN`
 * and are marked open.
 */
import { z } from 'zod/v4';
import { NativeBackendIdSchema } from './native.js';

export const TextRefSchema = z.object({
  code: z.string(),
  params: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
});

export const MetricsTokenSourceSchema = z.enum(['provider', 'estimated']).meta({ open: true });
export const MetricsWindowSchema = z.enum(['stream', 'transcript', 'observed']).meta({ open: true });
export const RunMetricsTokenSourceSchema = z.enum(['provider', 'estimated', 'mixed']).meta({ open: true });

export const RunStateSchema = z.enum(['queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted']);
export const NativeDeliveryStateSchema = z.enum([
  'queued', 'preparing', 'dispatching', 'input_sent', 'observed', 'uncertain', 'failed', 'cancelled',
]);

/** Token accounting for one assistant response step. */
export const StepMetricsSchema = z.object({
  stepId: z.string(),
  outputTokens: z.number(),
  tokens: MetricsTokenSourceSchema,
  durationMs: z.number(),
  startedAt: z.number().optional(),
  endedAt: z.number().optional(),
  window: MetricsWindowSchema,
  live: z.boolean(),
  reasoningTokens: z.number().optional(),
});

/** Turn-to-date aggregate over the turn's assistant steps. */
export const RunMetricsSchema = z.object({
  outputTokens: z.number(),
  durationMs: z.number(),
  tokens: RunMetricsTokenSourceSchema,
  window: MetricsWindowSchema,
  steps: z.number(),
});

export const SessionReferenceInputSchema = z.object({
  kind: z.literal('session'),
  sessionId: z.string(),
  fromRunId: z.string().optional(),
});

export const AgentMentionSchema = z.object({
  backendId: NativeBackendIdSchema,
  backendProfileId: z.string().optional(),
  model: z.string().optional(),
  memberId: z.string().optional(),
  label: z.string().optional(),
});

export const CapturedSessionReferenceSchema = z.object({
  sessionId: z.string(),
  title: z.string(),
  backendId: NativeBackendIdSchema,
  projectName: z.string(),
  capturedAt: z.string(),
  snapshotRef: z.string(),
  excerpt: z.string(),
  coverage: z.object({
    source: z.enum(['native', 'journal']).meta({ open: true }),
    completeness: z.enum(['complete', 'partial']).meta({ open: true }),
    messages: z.number(),
    bytes: z.number(),
    from: z.string().optional(),
    through: z.string().optional(),
    activeTurnIncomplete: z.boolean().optional(),
    reason: z.string().optional(),
  }),
});

export const ChannelMessageContextSchema = z.object({
  account: z.string(),
  chatId: z.string(),
  chatType: z.enum(['p2p', 'group']),
  chatName: z.string().optional(),
  senderId: z.string(),
  senderName: z.string(),
  senderRef: z.string().optional(),
  sentAt: z.string().optional(),
  initiatorId: z.string().optional(),
  initiatorName: z.string().optional(),
  initiatorRef: z.string().optional(),
  mentions: z.array(z.object({ id: z.string(), name: z.string().optional(), ref: z.string().optional() })).optional(),
  replyTo: z.string().optional(),
  requestRef: z.string().optional(),
});

export const NativeRunInputSchema = z.object({
  text: z.string(),
  attachmentIds: z.array(z.string()),
  context: z.array(z.object({ path: z.string(), line: z.number().optional() })),
  references: z.array(SessionReferenceInputSchema).optional(),
  agents: z.array(AgentMentionSchema).optional(),
  channelMessage: ChannelMessageContextSchema.optional(),
});

export const NativeRunConfigSchema = z.object({
  model: z.string().optional(),
  mode: z.string(),
  approval: z.string().optional(),
});

/*
 * The lifecycle is a closed union on `kind` (and `role`): a client that does not know a state cannot show the run, so a
 * new one is a contract change. The enums inside a state are open, as elsewhere in the registry. `message` is one
 * branch here although the interface splits it by whether its ingress was written: the schema accepts the superset.
 */
const QueueLaneSchema = z.enum(['ordinary', 'stop_followup', 'steer_fallback']).meta({ open: true });
const UnconfirmedCauseSchema = z.enum(['no_receipt', 'runtime_exit', 'connection_lost', 'server_restart', 'stop_unconfirmed', 'target_stopped']).meta({ open: true });
const ReleaseProofSchema = z.enum(['user', 'later_turn', 'target_turn_ended', 'session_rotated', 'runtime_ended', 'stop_confirmed', 'turn_settled', 'legacy']).meta({ open: true });
const AbortCauseSchema = z.enum(['withdrawn', 'replaced_by_steer', 'not_sent', 'rejected']).meta({ open: true });

const InputReceiptSchema = z.object({
  via: z.enum(['echo', 'provider', 'outcome', 'command']).meta({ open: true }),
  at: z.number().optional(),
  nativeMessageId: z.string().optional(),
  late: z.literal(true).optional(),
});

export const IngressStateSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('queued'), lane: QueueLaneSchema, heldForStop: z.literal(true).optional(),
    refused: z.object({ since: z.number(), reason: z.enum(['cli_busy', 'interaction']).meta({ open: true }) }).optional(),
  }),
  z.object({ kind: z.literal('preparing'), step: z.enum(['runtime', 'resuming', 'awaiting_boundary']).meta({ open: true }), lane: QueueLaneSchema.optional() }),
  z.object({
    kind: z.literal('fenced'), phase: z.enum(['writing', 'awaiting_echo']).meta({ open: true }),
    fencedAt: z.number().optional(), submittedAt: z.number().optional(), providerAcceptedAt: z.number().optional(),
  }),
  z.object({ kind: z.literal('delivered'), receipt: InputReceiptSchema, releasedAt: z.string().optional() }),
  z.object({ kind: z.literal('unconfirmed_blocking'), cause: UnconfirmedCauseSchema }),
  z.object({ kind: z.literal('unconfirmed_released'), cause: UnconfirmedCauseSchema, releasedAt: z.string(), proof: ReleaseProofSchema }),
  z.object({ kind: z.literal('aborted'), cause: AbortCauseSchema, restorable: z.boolean() }),
]);

const TurnBindingSchema = z.object({
  nativeSessionId: z.string().optional(),
  turnId: z.string(),
  previousTurnIds: z.array(z.string()).optional(),
  namedAt: z.number().optional(),
});

/** One branch for `settled`, though the interface splits it by `finality`: the schema accepts the superset. */
export const TurnExecutionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('running'), turn: TurnBindingSchema.optional(), busyAt: z.number().optional(), firstOutputAt: z.number().optional(), stopUnconfirmed: z.literal(true).optional() }),
  z.object({ kind: z.literal('unresolved'), turn: TurnBindingSchema.optional(), cause: z.enum(['stop_unconfirmed', 'runtime_lost']).meta({ open: true }) }),
  z.object({
    kind: z.literal('settled'),
    finality: z.enum(['authoritative', 'inferred']).meta({ open: true }),
    turn: TurnBindingSchema.optional(), at: z.number().optional(), error: z.string().optional(),
    by: z.enum(['provider', 'user_stop', 'user_ack', 'idle', 'superseded', 'continued', 'runtime_exit', 'dropped', 'released']).meta({ open: true }),
    outcome: z.enum(['completed', 'failed', 'cancelled', 'stopped', 'unknown']).meta({ open: true }),
  }),
]);

const SteerTargetSchema = z.object({
  nativeSessionId: z.string(), turnId: z.string(), ownerRunId: z.string().optional(), open: z.literal(true).optional(),
});

export const RunLifecycleSchema = z.discriminatedUnion('role', [
  z.object({
    role: z.literal('message'), sentOn: z.literal(true).optional(), releaseProofRequired: z.literal(true).optional(),
    ingress: IngressStateSchema, execution: TurnExecutionSchema.optional(),
  }),
  z.object({
    role: z.literal('steer'), ingress: IngressStateSchema, target: SteerTargetSchema,
    releaseProofRequired: z.literal(true).optional(), sourceRunId: z.string().optional(),
  }),
]);

export const RunStatusSchema = z.enum([
  'submitting', 'queued', 'sending', 'resuming', 'waiting_boundary', 'awaiting_receipt', 'received', 'running', 'completed',
  'unconfirmed', 'outcome_unknown', 'task_failed', 'send_failed', 'stopped', 'cancelled',
]).meta({ open: true });
export const RunActionSchema = z.enum(['check', 'restore', 'cancel', 'retry']).meta({ open: true });
export const RunStandingSchema = z.object({
  status: RunStatusSchema,
  kind: z.enum(['message', 'steer']).meta({ open: true }),
  input: z.enum(['unwritten', 'written', 'received']).meta({ open: true }),
  sentOn: z.literal(true).optional(),
  occupying: z.boolean(),
  actions: z.array(RunActionSchema),
});

export const NativeRunDetailsSchema = z.object({
  replaceInput: z.boolean().optional(),
  checkpointAttempted: z.boolean().optional(),
  input: NativeRunInputSchema,
  contextSnapshots: z.array(CapturedSessionReferenceSchema).optional(),
  config: NativeRunConfigSchema,
  intent: z.literal('steer').optional(),
  nativeTurnId: z.string().optional(),
  previousTurnIds: z.array(z.string()).optional(),
  ownerRunId: z.string().optional(),
  sourceRunId: z.string().optional(),
  expectsTurnOutcome: z.boolean().optional(),
  resolvedConfig: NativeRunConfigSchema.optional(),
  fingerprint: z.string(),
  delivery: NativeDeliveryStateSchema,
  attempt: z.number(),
  terminalId: z.string().optional(),
  terminalEpoch: z.number().optional(),
  nativeSessionId: z.string().optional(),
  backendId: NativeBackendIdSchema.optional(),
  cursorSessionId: z.string().optional(),
  nativeMessageId: z.string().optional(),
  stage: z.string().optional(),
  timings: z.record(z.string(), z.number()).optional(),
  inputEntry: z.object({ generation: z.string(), seq: z.number() }).optional(),
  baselineSequence: z.number().optional(),
  renderedText: z.string().optional(),
  nativeInputBoundary: z.string().optional(),
  inputReleaseProofRequired: z.literal(true).optional(),
  queueReleasedAt: z.string().optional(),
  diagnostic: z.object({ code: z.string().optional(), message: z.string(), stage: z.string().optional(), at: z.string() }).optional(),
  slashCommand: z.boolean().optional(),
  configRevision: z.number(),
  metrics: RunMetricsSchema.optional(),
  lifecycle: RunLifecycleSchema.optional(),
  standing: RunStandingSchema.optional(),
});

export const RunSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  commandId: z.string(),
  prompt: z.string(),
  state: RunStateSchema,
  native: NativeRunDetailsSchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  error: z.string().optional(),
  errorRef: TextRefSchema.optional(),
});

export const NativeRunRecoverySchema = z.object({ run: RunSchema, canContinue: z.boolean(), queuedRunIds: z.array(z.string()) });
export const NativeStopRequestSchema = z.object({
  requestId: z.string().min(1).max(200), nativeSessionId: z.string().max(500),
  turnId: z.string().min(1).max(500).optional(), terminalId: z.string().min(1).max(200).optional(),
  terminalEpoch: z.number().int().nonnegative().optional(),
});
export const NativeRunStopRequestSchema = z.object({
  requestId: z.string().min(1).max(200), commandId: z.string().min(1).max(100),
});
