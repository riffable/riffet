/*
 * Feishu message bodies as Markdown for an Agent (docs/design/channels.md「读取聊天」). Shared by the
 * long connection's events and the messages read back over the API, which carry the same `content`
 * JSON per message type. Images and files become `[图片]` / `[文件 名称]` marks in place and are
 * handed to `attach` in the same order; nothing is downloaded here.
 */

type Loose = Record<string, unknown>;
export const record = (value: unknown): Loose => (value && typeof value === 'object' && !Array.isArray(value) ? value as Loose : {});
export const text = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

export interface RenderHooks {
  /** A mentioned person by the id the body carries (`@_user_1` key, open_id, or user_id); '' drops the mention. */
  mention(id: string, fallbackName?: string): string;
  attach(kind: 'image' | 'file', key: string, name?: string): void;
}

/** A post's content is `{ title, content }`, or the same under a locale key. */
export function postBody(content: Loose): { title?: string; rows: unknown[][] } {
  const body = Array.isArray(content.content) ? content : Object.values(content).map(record).find(candidate => Array.isArray(candidate.content)) ?? {};
  return { title: text(body.title), rows: list(body.content).filter(Array.isArray) as unknown[][] };
}

/** Bold, italic and strikethrough around the words, leaving the surrounding spaces outside the marks. */
function styled(value: string, style: unknown): string {
  const styles = new Set(list(style).filter((item): item is string => typeof item === 'string'));
  const match = /^(\s*)(.*?)(\s*)$/s.exec(value);
  if (!match || !match[2] || !styles.size) return value;
  let core = match[2];
  if (styles.has('lineThrough')) core = `~~${core}~~`;
  if (styles.has('italic')) core = `*${core}*`;
  if (styles.has('bold')) core = `**${core}**`;
  return `${match[1]}${core}${match[3]}`;
}

function postElement(element: Loose, hooks: RenderHooks): string {
  switch (element.tag) {
    case 'text': return styled(text(element.text) ?? '', element.style);
    case 'a': {
      const href = text(element.href);
      const label = text(element.text) ?? href ?? '';
      return href && label !== href ? `[${styled(label, element.style)}](${href})` : label;
    }
    case 'at': return hooks.mention(text(element.user_id) ?? '', text(element.user_name));
    case 'md': return text(element.text) ?? '';
    case 'code_block': return `\n\`\`\`${text(element.language)?.toLowerCase() ?? ''}\n${text(element.text) ?? ''}\n\`\`\`\n`;
    case 'hr': return '\n---\n';
    case 'emotion': return `[${text(element.emoji_type) ?? '表情'}]`;
    case 'img': { const key = text(element.image_key); if (key) hooks.attach('image', key); return '[图片]'; }
    case 'media': { const key = text(element.file_key); if (key) hooks.attach('file', key, text(element.file_name)); return '[视频]'; }
    default: return text(element.text) ?? '';
  }
}

export function renderPost(content: Loose, hooks: RenderHooks): string {
  const { title, rows } = postBody(content);
  const lines = rows.map(row => row.map(record).map(element => postElement(element, hooks)).join(''));
  return [title ? `**${title}**` : undefined, ...lines].filter(line => line !== undefined).join('\n');
}

// ── Cards ──

/** `<at id=ou_x></at>`, `<at user_id="ou_x"></at>`, `<at id=all></at>` in card Markdown. */
const CARD_AT = /<at\s+(?:id|user_id|open_id|email)\s*=\s*["']?([^"'\s>]+)["']?\s*>(?:[^<]*<\/at>)?/gi;
const CARD_TAGS = /<\/?(?:font|text_tag|local_datetime|number_tag|link)[^>]*>/gi;
const CARD_TABLE_ROWS = 50;

/** Card Markdown allows `** words **` and empty `** **`; standard Markdown reads neither as bold. */
const larkBold = (value: string): string => value.replace(/\*\*[ \t]*([^*\n]*?)[ \t]*\*\*/g, (_, inner: string) => (inner ? `**${inner}**` : ''));

function cardText(value: unknown, hooks: RenderHooks): string {
  const node = record(value);
  const raw = text(node.content) ?? text(node.text) ?? (typeof value === 'string' ? value : '');
  return larkBold(raw.replace(CARD_AT, (_, id: string) => (id === 'all' ? '@所有人' : hooks.mention(id))).replace(CARD_TAGS, '')).trim();
}

function cardTable(element: Loose, hooks: RenderHooks): string {
  const columns = list(element.columns).map(record).filter(column => text(column.name));
  if (!columns.length) return '';
  const rows = list(element.rows).map(record).slice(0, CARD_TABLE_ROWS);
  const cell = (value: unknown): string => {
    if (Array.isArray(value)) return value.map(item => cardText(item, hooks) || text(record(item).text) || '').filter(Boolean).join('、');
    return (typeof value === 'string' || typeof value === 'number' ? String(value) : cardText(value, hooks)).replace(/\|/g, '\\|').replace(/\n/g, ' ');
  };
  return [
    `| ${columns.map(column => text(column.display_name) ?? text(column.name)).join(' | ')} |`,
    `|${columns.map(() => ' --- ').join('|')}|`,
    ...rows.map(row => `| ${columns.map(column => cell(row[text(column.name)!])).join(' | ')} |`),
  ].join('\n');
}

/** Controls a reader cannot act on in a copy of the card; their option lists and placeholders are noise. */
const CARD_CONTROLS = new Set(['input', 'select_static', 'select_person', 'multi_select_static', 'multi_select_person', 'date_picker', 'picker_time', 'picker_datetime', 'overflow', 'checker', 'select_img']);

function cardElement(value: unknown, hooks: RenderHooks, out: string[]): void {
  const element = record(value);
  const tag = text(element.tag);
  if (!tag || CARD_CONTROLS.has(tag)) return;
  const children = (key: string): void => { for (const child of list(element[key])) cardElement(child, hooks, out); };
  switch (tag) {
    case 'markdown': case 'lark_md': case 'plain_text': { const line = cardText(element, hooks); if (line) out.push(line); return; }
    case 'div': {
      const line = cardText(element.text, hooks);
      if (line) out.push(line);
      // Short fields sit side by side in the card; a long one takes its own line.
      let row: string[] = [];
      for (const field of list(element.fields).map(record)) {
        const line = cardText(field.text, hooks);
        if (!line) continue;
        if (field.is_short === true) { row.push(line); continue; }
        if (row.length) { out.push(row.join('　')); row = []; }
        out.push(line);
      }
      if (row.length) out.push(row.join('　'));
      return;
    }
    case 'hr': out.push('---'); return;
    case 'img': case 'image': out.push('[图片]'); return;
    case 'person': { const id = text(element.user_id); if (id) out.push(hooks.mention(id)); return; }
    case 'person_list': { const people = list(element.persons).map(person => text(record(person).id)).filter((id): id is string => Boolean(id)).map(id => hooks.mention(id)); if (people.length) out.push(people.join(' ')); return; }
    case 'text_tag': { const line = cardText(element.text, hooks); if (line) out.push(`[${line}]`); return; }
    case 'button': { const line = cardText(element.text, hooks); if (line) out.push(`[按钮：${line}]`); return; }
    case 'table': { const table = cardTable(element, hooks); if (table) out.push(table); return; }
    case 'note': {
      const parts: string[] = [];
      for (const child of list(element.elements)) cardElement(child, hooks, parts);
      if (parts.length) out.push(parts.join(' '));
      return;
    }
    case 'column_set': { for (const column of list(element.columns)) cardElement(column, hooks, out); return; }
    case 'collapsible_panel': {
      const title = cardText(record(record(element.header).title), hooks);
      if (title) out.push(`**${title}**`);
      children('elements');
      return;
    }
    case 'action': children('actions'); return;
    default: children('elements');
  }
}

/** A card as sent (`card_msg_content_type=user_card_content`); version 1 keeps `elements` at the top. */
export function renderCard(card: Loose, hooks: RenderHooks): string {
  const header = record(card.header);
  const out: string[] = [];
  const title = cardText(record(header.title), hooks);
  const subtitle = cardText(record(header.subtitle), hooks);
  if (title) out.push(`**${title}**`);
  if (subtitle) out.push(subtitle);
  const body = record(card.body);
  for (const element of list(body.elements ?? card.elements)) cardElement(element, hooks, out);
  // A separator drawn between columns (`|`, `·`) carries nothing once the columns are lines.
  return out.filter(line => !/^[|·•/\\\s]+$/.test(line)).join('\n');
}

/** What the API answers for a card in its compatibility form; the card itself has to be asked for. */
export const isDowngradedCard = (content: Loose): boolean => Array.isArray(content.elements) && content.elements.some(Array.isArray);

// ── Everything else ──

function seconds(value: unknown): string {
  const ms = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(ms) && ms > 0 ? ` ${Math.max(1, Math.round(ms / 1000))} 秒` : '';
}

/** A system message's template with its `{placeholders}` filled from the same content. */
function renderSystem(content: Loose): string {
  const template = text(content.template);
  if (!template) return '[系统消息]';
  return `[系统消息] ${template.replace(/\{(\w+)\}/g, (_, key: string) => {
    const value = content[key];
    return Array.isArray(value) ? value.filter(item => typeof item === 'string').join('、') : typeof value === 'string' ? value : '';
  })}`;
}

/**
 * The body of one message type, or undefined for `merge_forward` (its messages are read separately)
 * and types this file does not know, which the caller marks by type.
 */
export function renderBody(messageType: string, content: Loose, hooks: RenderHooks): string | undefined {
  switch (messageType) {
    case 'text': {
      const raw = text(content.text) ?? '';
      // `@_user_1` style keys and `<at user_id="…">name</at>` both occur.
      return raw
        .replace(/<at\s+user_id\s*=\s*["']?([^"'\s>]+)["']?\s*>([^<]*)<\/at>/g, (_, id: string, name: string) => hooks.mention(id, name || undefined))
        .replace(/@_user_\d+|@_all/g, key => (key === '@_all' ? '@所有人' : hooks.mention(key)));
    }
    case 'post': return renderPost(content, hooks);
    case 'interactive': return renderCard(content, hooks);
    case 'image': { const key = text(content.image_key); if (key) hooks.attach('image', key); return '[图片]'; }
    case 'file': { const key = text(content.file_key); const name = text(content.file_name); if (key) hooks.attach('file', key, name); return `[文件${name ? ` ${name}` : ''}]`; }
    case 'folder': return `[文件夹${text(content.file_name) ? ` ${text(content.file_name)}` : ''}]`;
    case 'media': { const key = text(content.file_key); const name = text(content.file_name); if (key) hooks.attach('file', key, name); return `[视频${name ? ` ${name}` : ''}${seconds(content.duration)}]`; }
    case 'audio': return `[语音${seconds(content.duration)}]`;
    case 'sticker': return '[表情包]';
    case 'share_chat': return '[群名片]';
    case 'share_user': return '[个人名片]';
    case 'location': return `[位置${text(content.name) ? ` ${text(content.name)}` : ''}]`;
    case 'todo': { const summary = record(content.summary); const title = summary.content ? renderPost(summary, hooks) : undefined; return `[任务${title ? ` ${title}` : ''}]`; }
    case 'vote': return `[投票${text(content.topic) ? ` ${text(content.topic)}` : ''}${list(content.options).length ? `：${list(content.options).filter(item => typeof item === 'string').join(' / ')}` : ''}]`;
    case 'share_calendar_event': case 'calendar': case 'general_calendar': return `[日程${text(content.summary) ? ` ${text(content.summary)}` : ''}]`;
    case 'video_chat': return `[视频会议${text(content.topic) ? ` ${text(content.topic)}` : ''}]`;
    case 'hongbao': return '[红包]';
    case 'system': return renderSystem(content);
    case 'merge_forward': return undefined;
    default: return undefined;
  }
}

/** Collapses the blank runs that marks and empty rows leave behind. */
export const tidy = (markdown: string): string => markdown.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
