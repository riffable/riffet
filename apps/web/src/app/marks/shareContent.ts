import type { RootContent } from 'mdast';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { redactOutbound } from '../../../../../packages/contracts/src/outbound-redaction';
import type { ShareMessage, ShareSource, ShareTurn } from './ShareImage';

export interface ShareDraft {
  title: string;
  signature: string;
  projectName?: string;
  note?: string;
  turn?: ShareTurn;
  answer?: ShareSource['answer'];
  rows: (ShareMessage & { selected: boolean })[];
  origin: number;
  agent?: string;
}

export function shareDraft(source: ShareSource, agent?: string): ShareDraft {
  const rows = (source.messages?.() ?? []).map(row => ({ ...row, selected: false }));
  const original = source.answer?.markdown ?? source.text;
  let origin = rows.findIndex(row => row.role === 'assistant' && row.at === source.at && row.text === original);
  if (origin < 0) {
    // Some action menus carry the time of the turn footer, which may follow a tool result.
    origin = rows.findLastIndex(row => row.role === 'assistant' && row.at <= source.at && row.text === original);
  }
  if (origin < 0) {
    origin = rows.findIndex(row => row.at > source.at);
    if (origin < 0) origin = rows.length;
    rows.splice(origin, 0, { text: source.text, at: source.at, role: 'assistant', selected: true });
  } else {
    rows[origin] = { ...rows[origin], text: source.text, selected: true };
  }
  return {
    rows, origin, title: source.title, projectName: source.projectName, signature: '',
    note: source.note, answer: source.answer, agent,
  };
}

export const PAGE_SEPARATOR = '\n\n<!--riffet-page-->\n\n';
export const MASK = '████';

/** Construct a fresh export. A changed passage must never resolve its quote in the unedited answer. */
export function exportContent(input: ShareSource, draft: ShareDraft, roles: Record<ShareMessage['role'], string>) {
  const selected = draft.rows.filter(row => row.selected);
  const single = selected.length === 1 && selected[0] === draft.rows[draft.origin];
  const text = selected.map(row => row.text).join('\n\n');
  const source: ShareSource = {
    kind: single && !text.includes(PAGE_SEPARATOR) ? input.kind : 'message',
    text, title: draft.title, projectName: draft.projectName, note: draft.note,
    at: selected[0]?.at ?? input.at, color: input.color,
    ...(single && draft.answer && text === input.text ? { answer: draft.answer } : {}),
  };
  const messages = !single ? selected.map(row => ({ text: row.text, label: roles[row.role], role: row.role })) : undefined;
  return { source, messages, signature: draft.signature, turn: single ? draft.turn : {}, agent: draft.agent };
}

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkMath);

/** Preserve source ranges for fences, tables and lists. Compute only when opening the paragraph picker. */
export function contentBlocks(text: string) {
  return parser.parse(text).children.map(node => text.slice(node.position!.start.offset, node.position!.end.offset));
}

export const privateFields = ['email', 'phone', 'ip', 'path', 'credential', 'link', 'image'] as const;
export type PrivateField = typeof privateFields[number];

function removeResources(markdown: string, fields: ReadonlySet<PrivateField>): string {
  if (!fields.has('image') && !fields.has('link') && !markdown.includes(MASK)) return markdown;
  if (!markdown.includes('[') && !markdown.includes('<') && !markdown.includes('://') && !markdown.includes('@')) return markdown;
  const cuts: { start: number; end: number; definition?: string }[] = [];
  const removed = new Set<string>();
  function collect(node: RootContent) {
    const { start, end } = node.position!;
    const image = node.type === 'image' || node.type === 'imageReference';
    const link = node.type === 'link' || node.type === 'linkReference';
    if (link || image || node.type === 'definition') {
      // A masked label must not leave a live destination (or trigger a request for the original image).
      const raw = markdown.slice(start.offset, end.offset);
      if ((image && fields.has('image')) || (!image && fields.has('link')) || raw.includes(MASK)) {
        if (node.type === 'imageReference' || node.type === 'linkReference') removed.add(node.identifier);
        cuts.push({ start: start.offset!, end: end.offset! });
        return;
      }
      if (node.type === 'definition') {
        // A definition can precede the reference that caused it to be removed.
        cuts.push({ start: start.offset!, end: end.offset!, definition: node.identifier });
      }
    }
    if ('children' in node) node.children.forEach(collect);
  }
  parser.parse(markdown).children.forEach(collect);
  let position = 0;
  const output: string[] = [];
  for (const { start, end, definition } of cuts) {
    if (definition && !removed.has(definition)) continue;
    output.push(markdown.slice(position, start), MASK);
    position = end;
  }
  return output.join('') + markdown.slice(position);
}

export function maskText(text: string, fields: ReadonlySet<PrivateField>, literal?: string) {
  // Textarea selection offsets count CRLF as one line break. Keep global matches in the same coordinates.
  let value = literal ? text.replace(/\r\n?/g, '\n').replaceAll(literal, MASK) : text;
  if (fields.has('credential')) value = redactOutbound(value).text.replace(/\[REDACTED:[a-z-]+\]/g, MASK);
  if (fields.has('email')) value = value.replace(/[\w.+%-]{1,64}@[\w-]+(?:\.[\w-]+)+/g, MASK);
  if (fields.has('ip')) value = value.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, MASK);
  if (fields.has('phone')) value = value.replace(/(?<!\d)(?:\+?86[- ]?)?1[3-9]\d[- ]?\d{4}[- ]?\d{4}(?!\d)|\+\d(?:[ -]?\d){7,14}(?!\d)/g, MASK);
  if (fields.has('path')) {
    // Consume network URLs first. The end of a scheme and the URL path can both
    // look like local paths, e.g. the s:/ and /home/ in https://example.test/home/.
    value = value.replace(/(\b(?:https?|ftp):\/\/[^\s<>"'`，。；、)\]]+)|(?:\/(?:Users|home|root|var|tmp|opt|etc|mnt|data\d*)\/|~\/|(?<![\w+.-])[A-Za-z]:(?!\/\/)[\\/])[^\s`"'，。；、)\]]+/gi,
      (_, url?: string) => url ?? MASK);
  }
  if (fields.has('link')) value = value.replace(/(?:https?|file|ftp):\/\/[^\s<>"'`)\]]+/gi, MASK);
  return removeResources(value, fields);
}

/** Include disabled rows too, so adding another message cannot reintroduce a masked name. */
export function maskDraft(draft: ShareDraft, fields: ReadonlySet<PrivateField>, literal?: string): ShareDraft {
  const mask = (value: string) => maskText(value, fields, literal);
  return {
    ...draft, answer: undefined, agent: draft.agent && mask(draft.agent),
    title: mask(draft.title), signature: mask(draft.signature), note: draft.note && mask(draft.note), projectName: draft.projectName && mask(draft.projectName),
    turn: draft.turn && { prompt: draft.turn.prompt && mask(draft.turn.prompt), model: draft.turn.model && mask(draft.turn.model) },
    rows: draft.rows.map(row => {
      const text = mask(row.text);
      return text === row.text ? row : { ...row, text };
    }),
  };
}
