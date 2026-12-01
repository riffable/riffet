import type { Projection } from '../shared/context-transcript.js';

const imageAndText = { type: true, text: true, path: 'url', url: 'url', image_url: 'url' } as const;
const content = { '': true, '*': imageAndText, text: true } as const;
const reviewOutput = {
  overall_explanation: true,
  findings: { '*': { title: true, body: true, code_location: { absolute_file_path: true, line_range: { start: true, end: true } } } },
} as const;
const item = {
  type: true, id: true, client_id: true, clientId: true, role: true, phase: true,
  text: true, content, review: true, review_output: reviewOutput, reviewOutput, user_facing_hint: true, userFacingHint: true,
  model: true, provider: true, model_provider: true, effort: true,
  kind: true, tool: true, name: true, call_id: true,
  internal_chat_message_metadata_passthrough: { turn_id: true, content_item_kinds: { '*': true } },
} as const;

/** Fields consumed by the message projector, with inline media and raw tool payloads removed. */
export const codexContextProjection = {
  type: true, timestamp: true,
  payload: {
    ...item, turn_id: true, item_id: true, item, items: { '*': item },
    session_id: true, history_base: { thread_id: true, end_byte_offset: true },
  },
} satisfies Record<string, Projection>;

/** Enough to distinguish visible history from a large internal prompt or reasoning row. */
export const codexContextRowIdentity = {
  type: true,
  payload: { type: true, role: true, item: { type: true }, internal_chat_message_metadata_passthrough: { content_item_kinds: { '*': true } } },
} satisfies Record<string, Projection>;
