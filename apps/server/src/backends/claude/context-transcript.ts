import { SERVER_BUDGET } from '../../../../../packages/contracts/src/budgets.js';
import { AppError } from '../../errors.js';
import { projectTranscript, type Projection } from '../shared/context-transcript.js';
import { transcriptChunks, type TranscriptFileStamp, type TranscriptLine } from '../shared/transcript-file.js';
import type { ClaudeRow } from './rows.js';

const origin = { kind: true, handback: true, senderTaskId: true, from: true, body: true } as const;

export const claudeContextProjection = {
  type: true, uuid: true, timestamp: true, sessionId: true, promptId: true, prompt_id: true,
  isSidechain: true, agentId: true, isMeta: true, isApiErrorMessage: true, isCompactSummary: true,
  isVisibleInTranscriptOnly: true, queueTranscriptOnly: true, turnOrigin: true, origin,
  message: {
    model: true, prompt_id: true, stop_reason: true,
    content: { '': true, '*': { type: true, text: true, id: true, name: true, input: { message: true }, tool_use_id: true, is_error: true } },
  },
  attachment: { type: true, prompt: true, origin },
} as const satisfies Record<string, Projection>;

// An exceptionally large native row is read again for lifecycle and conversation fields.
// Its raw tool arguments/results and inline image payloads stay in the file.
export const claudeLargeRowProjection = {
  ...claudeContextProjection,
  parentUuid: true, subtype: true, operation: true, reason: true, content: true,
  hookAdditionalContext: { '*': {} },
  message: {
    ...claudeContextProjection.message,
    id: true,
    usage: {
      input_tokens: true, cache_creation_input_tokens: true, cache_read_input_tokens: true, output_tokens: true,
      output_tokens_details: { thinking_tokens: true },
    },
    content: {
      ...claudeContextProjection.message.content,
      '*': {
        ...claudeContextProjection.message.content['*'],
        input: { message: true, skill: true, subagent_type: true, taskId: true, file_path: true, description: true },
      },
    },
  },
  toolUseResult: {
    success: true, status: true, taskId: true, agentId: true, background: true, commandName: true, filePath: true, type: true,
  },
} as const satisfies Record<string, Projection>;

export async function projectOversizedClaudeRow(file: string, stamp: TranscriptFileStamp, line: Pick<TranscriptLine, 'start' | 'end'>, signal?: AbortSignal, allowAppend = true): Promise<ClaudeRow> {
  const range = { stamp, start: line.start, end: line.end, signal, allowAppend };
  const chunks = transcriptChunks(file, range);
  for await (const result of projectTranscript(chunks, claudeLargeRowProjection, { maxRowBytes: SERVER_BUDGET.transcriptLineBytes })) {
    if (result.row) return result.row as ClaudeRow;
  }
  throw new AppError('NATIVE_HISTORY_TOO_LARGE', 'A Claude Code history record exceeds the read limit', 413);
}
