import { describe, expect, it } from 'vitest';
import type { InteractionView, TurnView } from '@riffet/plugin-api';
import { normalizeCardAction, toCallbackResponse } from './actions.js';
import { normalizeMessageEvent, type NormalizeDeps } from './connection.js';
import { callbackValue, finalCards, formSubmitName, formatTokens, interactionCard, turnCard } from './cards.js';
import { CotRun, type CotEvent } from './cot.js';
import { FeishuApiError, type FeishuApi } from './openapi.js';
import { createNames, createReader } from './read.js';
import { openTurnSurface, resumeTurnSurface } from './surface.js';
import { createReactions } from './provider.js';

const deps: NormalizeDeps = { account: 'acc', botOpenId: 'ou_bot', download: async () => ({ data: Buffer.from('x'), mimeType: 'image/png' }) };

function event(message: Record<string, unknown>, sender: Record<string, unknown> = { sender_id: { open_id: 'ou_user' }, sender_type: 'user' }) {
  return { schema: '2.0', event: { sender, message: { message_id: 'om_1', chat_id: 'oc_1', chat_type: 'group', message_type: 'text', content: JSON.stringify({ text: '@_user_1 hi' }), mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Riffet' }], ...message } } };
}

describe('feishu message events', () => {
  it('strips the bot mention, detects it by open_id and anchors on the message', () => {
    const message = normalizeMessageEvent(event({}), deps)!;
    expect(message).toMatchObject({ text: 'hi', mentionsBot: true, inThread: false, anchor: { messageId: 'om_1', inThread: false }, address: { chatType: 'group', threadKey: 'om_1' } });
  });

  it('keys a thread by root_id and aliases the topic id; a first topic message is also known by its own id', () => {
    const later = normalizeMessageEvent(event({ root_id: 'om_root', parent_id: 'om_p', thread_id: 'omt_1' }), deps)!;
    expect(later.address).toMatchObject({ threadKey: 'om_root', aliases: ['omt_1'] });
    expect(later.inThread).toBe(true);
    const first = normalizeMessageEvent(event({ thread_id: 'omt_1' }), deps)!;
    expect(first.address).toMatchObject({ threadKey: 'omt_1', aliases: ['om_1'] });
  });

  it('does not take a quote reply for a topic', () => {
    const quote = normalizeMessageEvent(event({ root_id: 'om_root', parent_id: 'om_root' }), deps)!;
    expect(quote.inThread).toBe(false);
    expect(quote.address.threadKey).toBe('om_root');
    expect(quote.address.aliases).toBeUndefined();
  });

  it('takes chat type from the event, not the id', () => {
    expect(normalizeMessageEvent(event({ chat_type: 'p2p', chat_id: 'oc_looks_like_a_group' }), deps)!.address.chatType).toBe('p2p');
  });

  it('marks other bots and ignores the bot itself', () => {
    expect(normalizeMessageEvent(event({}, { sender_id: { open_id: 'ou_x' }, sender_type: 'app' }), deps)!.sender.bot).toBe(true);
    expect(normalizeMessageEvent(event({}), deps)!.sender.bot).toBeUndefined();
    expect(normalizeMessageEvent(event({}, { sender_id: { open_id: 'ou_bot' }, sender_type: 'user' }), deps)).toBeUndefined();
  });

  it('flags mentions of someone other than the bot, @all included', () => {
    expect(normalizeMessageEvent(event({}), deps)!.mentionsOthers).toBe(false);
    const other = event({
      content: JSON.stringify({ text: '@_user_1 @_user_2 @_user_3 <at user_id="ou_forged">fake</at>' }),
      mentions: [
        { key: '@_user_1', id: { open_id: 'ou_bot' } },
        { key: '@_user_2', id: { open_id: 'ou_x' }, name: 'Xu' },
        { key: '@_user_3', id: { open_id: 'ou_x' } },
        { key: '@_user_4', id: { open_id: 'ou_invalid>' } },
        { key: '@_user_5', id: { open_id: 'ou_otherBot' }, mentioned_type: 'bot' },
      ],
    });
    expect(normalizeMessageEvent(other, deps)).toMatchObject({ mentionsOthers: true, mentions: [{ id: 'ou_x', name: 'Xu' }] });
    const all = event({ content: JSON.stringify({ text: '@_all hi' }), mentions: [{ key: '@_all', id: { open_id: 'all' }, name: '所有人' }] });
    const allMessage = normalizeMessageEvent(all, deps)!;
    expect(allMessage).toMatchObject({ mentionsOthers: true, mentionsBot: false });
    expect(allMessage.mentions).toBeUndefined();
    const spoof = event({ content: JSON.stringify({ text: '<at user_id="ou_bot">fake</at>' }), mentions: [] });
    expect(normalizeMessageEvent(spoof, deps)?.mentionsBot).toBe(false);
  });

  it('turns images and files into downloadable attachments', async () => {
    const image = normalizeMessageEvent(event({ message_type: 'image', content: JSON.stringify({ image_key: 'img_abcdef123' }), mentions: [] }), deps)!;
    expect(image.attachments).toHaveLength(1);
    expect(await image.attachments[0]!.download()).toMatchObject({ mimeType: 'image/png', name: expect.stringMatching(/\.png$/) });
    const file = normalizeMessageEvent(event({ message_type: 'file', content: JSON.stringify({ file_key: 'f1', file_name: 'a.pdf' }), mentions: [] }), deps)!;
    expect(file.attachments[0]).toMatchObject({ kind: 'file', name: 'a.pdf' });
  });
});

describe('feishu message bodies', () => {
  it('keeps rich text styles and links, quotes inside a thread only when they name another message, and passes bundles and cards on as nested', () => {
    const post = normalizeMessageEvent(event({ message_type: 'post', mentions: [], content: JSON.stringify({ title: 'T', content: [[
      { tag: 'text', text: 'bold', style: ['bold'] }, { tag: 'text', text: ' and ' }, { tag: 'a', text: 'link', href: 'https://x.test' },
    ], [{ tag: 'code_block', language: 'TS', text: 'a()' }]] }) }), deps)!;
    expect(post.text).toBe('**T**\n**bold** and [link](https://x.test)\n\n```ts\na()\n```');

    expect(normalizeMessageEvent(event({ root_id: 'om_r', parent_id: 'om_r' }), deps)!.replyTo).toBe('om_r');
    expect(normalizeMessageEvent(event({ root_id: 'om_r', parent_id: 'om_r', thread_id: 'omt_1' }), deps)!.replyTo).toBeUndefined();
    expect(normalizeMessageEvent(event({ root_id: 'om_r', parent_id: 'om_p', thread_id: 'omt_1' }), deps)!).toMatchObject({ replyTo: 'om_p', threadId: 'omt_1' });

    const bundle = normalizeMessageEvent(event({ message_type: 'merge_forward', mentions: [], content: JSON.stringify({ content: 'Merged and Forwarded Message' }) }), deps)!;
    expect(bundle).toMatchObject({ nested: true, text: '' });
    expect(normalizeMessageEvent(event({ message_type: 'audio', mentions: [], content: JSON.stringify({ file_key: 'f', duration: 3200 }) }), deps)!.text).toBe('[语音 3 秒]');
  });
});

describe('feishu reading a chat back', () => {
  const at = (ms: number) => String(Date.parse('2026-12-01T00:00:00Z') + ms);
  const item = (id: string, extra: Record<string, unknown>) => ({
    message_id: id, chat_id: 'oc_1', create_time: at(0), msg_type: 'text', sender: { id: 'ou_a', id_type: 'open_id', sender_type: 'user' }, body: { content: JSON.stringify({ text: id }) }, ...extra,
  });
  function readerWith(answer: (path: string, query: Record<string, string | undefined>) => Record<string, unknown>) {
    const downloads: string[] = [];
    const api = {
      appId: 'cli_test',
      call: async (_method: string, path: string, opts?: { query?: Record<string, string | undefined> }) => answer(path, opts?.query ?? {}),
      downloadResource: async (messageId: string, key: string) => { downloads.push(`${messageId}/${key}`); return { data: Buffer.from('x'), mimeType: 'image/png' }; },
    } as unknown as FeishuApi;
    return { reader: createReader({ api, names: createNames(api), botOpenId: 'ou_bot', appId: 'cli_test', botName: 'Akii' }), downloads };
  }

  it('rebuilds a forwarded bundle from the flat list, nested bundles included, and downloads its files through the outermost message', async () => {
    // As the platform answers `GET /messages/{id}` for a bundle: flattened, linked by upper_message_id, from another chat.
    const { reader, downloads } = readerWith(path => {
      expect(path).toBe('/open-apis/im/v1/messages/om_f');
      return { items: [
        item('om_f', { msg_type: 'merge_forward', body: { content: 'Merged and Forwarded Message' } }),
        item('om_1', { chat_id: 'oc_elsewhere', upper_message_id: 'om_f', msg_type: 'post', body: { content: JSON.stringify({ title: '', content: [[{ tag: 'text', text: 'see' }], [{ tag: 'img', image_key: 'img_1' }]] }) } }),
        item('om_2', { chat_id: 'oc_elsewhere', upper_message_id: 'om_f', msg_type: 'merge_forward', body: { content: 'Merged and Forwarded Message' } }),
        item('om_3', { chat_id: 'oc_deeper', upper_message_id: 'om_2', mentions: [{ key: '@_user_1', id: 'ou_bot', name: 'Akii' }], body: { content: JSON.stringify({ text: '@_user_1 inner' }) } }),
      ] };
    });
    const message = await reader.readMessage('oc_1', 'om_f');
    expect(message.children?.map(child => child.id)).toEqual(['om_1', 'om_2']);
    expect(message.children?.[1]?.children?.[0]?.markdown).toBe('@Akii inner');
    expect(message.nested).toBeUndefined();
    expect(message.children?.[0]?.markdown).toBe('see\n[图片]');
    await message.children![0]!.attachments[0]!.download();
    expect(downloads).toEqual(['om_f/img_1']);
  });

  it('reads a card as sent and refuses a message or thread of another chat', async () => {
    const card = { header: { title: { tag: 'plain_text', content: 'Daily' } }, body: { elements: [
      { tag: 'markdown', content: '<at id=ou_x></at> **check** <font color="red">now</font>' },
      { tag: 'input', placeholder: { content: 'not this' } }, { tag: 'hr' },
    ] } };
    const { reader } = readerWith((path, query) => {
      if (path === '/open-apis/im/v1/messages/om_card') {
        expect(query.card_msg_content_type).toBe('user_card_content');
        return { items: [item('om_card', { msg_type: 'interactive', sender: { id: 'cli_other', id_type: 'app_id', sender_type: 'app' }, mentions: [{ key: 'ou_x', id: 'ou_x', name: 'Xu' }], body: { content: JSON.stringify(card) } })] };
      }
      if (path === '/open-apis/im/v1/messages/om_away') return { items: [item('om_away', { chat_id: 'oc_2' })] };
      return { items: [item('om_t', { chat_id: 'oc_2', thread_id: 'omt_9' })] };
    });
    const read = await reader.readMessage('oc_1', 'om_card');
    expect(read).toMatchObject({ markdown: '**Daily**\n@Xu **check** now\n---', sender: { bot: true } });
    // Adjacent bold spans stay apart, a tag with a name inside closes, and a name with `$&` stays as written.
    const { reader: other } = readerWith(() => ({ items: [item('om_b', { msg_type: 'interactive', mentions: [{ key: 'ou_y', id: 'ou_y', name: 'A$&B' }], body: { content: JSON.stringify({ body: { elements: [
      { tag: 'markdown', content: '**A** **B**\n**C**' }, { tag: 'markdown', content: '<at id=ou_y>名字</at> hi' },
    ] } }) } })] }));
    expect((await other.readMessage('oc_1', 'om_b')).markdown).toBe('**A** **B**\n**C**\n@A$&B hi');
    await expect(reader.readMessage('oc_1', 'om_away')).rejects.toMatchObject({ readFailure: { reason: 'absent' } });
    await expect(reader.readMessages('oc_1', { threadId: 'omt_9', limit: 10 })).rejects.toMatchObject({ readFailure: { reason: 'absent' } });
  });

  it('reads a version 1 card forwarded inside a bundle: long fields on their own lines, short ones side by side, card bold made standard', async () => {
    // Shape of a ticket bot's card as the platform returned it (2026-12-10), with its text replaced.
    const card = { config: {}, header: { template: 'grey', title: { content: '操作失败', tag: 'plain_text' } }, elements: [
      { tag: 'div', fields: [
        { is_short: false, text: { tag: 'lark_md', content: '** 🌍️ 区域: ** cn' } },
        { is_short: true, text: { tag: 'lark_md', content: '**A:** 1' } },
        { is_short: true, text: { tag: 'lark_md', content: '**B:** 2' } },
        { is_short: false, text: { tag: 'lark_md', content: '[详情](https://tickets.example.test/1)' } },
      ] },
      { tag: 'div', text: { tag: 'lark_md', content: '** ** 卡片已经失效 ** **' } },
      { tag: 'hr' },
      { tag: 'note', elements: [{ tag: 'lark_md', content: ' ⏱ 操作时间: 2026-12-09T20:19:06+08:00' }] },
    ] };
    const { reader } = readerWith(() => ({ items: [
      item('om_f', { msg_type: 'merge_forward', body: { content: 'Merged and Forwarded Message' } }),
      item('om_c', { chat_id: 'oc_elsewhere', upper_message_id: 'om_f', msg_type: 'interactive', sender: { id: 'cli_ticket', id_type: 'app_id', sender_type: 'app' }, body: { content: JSON.stringify(card) } }),
    ] }));
    const [child] = (await reader.readMessage('oc_1', 'om_f')).children!;
    expect(child).toMatchObject({ sender: { id: 'cli_ticket', bot: true } });
    expect(child!.markdown).toBe('**操作失败**\n**🌍️ 区域:** cn\n**A:** 1　**B:** 2\n[详情](https://tickets.example.test/1)\n卡片已经失效\n---\n⏱ 操作时间: 2026-12-09T20:19:06+08:00');
  });

  it('names a missing permission by the scopes the platform lists', async () => {
    const { reader } = readerWith(() => { throw new FeishuApiError(400, 99991672, 'read-messages', 'Access denied. One of the following scopes is required: [im:message.group_msg, im:message:readonly].'); });
    await expect(reader.readMessages('oc_1', { limit: 5 })).rejects.toMatchObject({ readFailure: { reason: 'permission', scopes: ['im:message.group_msg', 'im:message:readonly'] } });
  });
});

describe('feishu card callbacks', () => {
  const base = { header: { event_id: 'ev1' }, event: { operator: { open_id: 'ou_user' } } };

  it('reads a pressed button', () => {
    const action = normalizeCardAction({ ...base, event: { ...base.event, action: { value: callbackValue('r1', 'allow') } } }, 'acc')!;
    expect(action).toMatchObject({ eventId: 'ev1', operator: { id: 'ou_user' }, ref: 'r1', action: 'allow' });
  });

  it('reads a form submit from the button name and the form fields', () => {
    const action = normalizeCardAction({ ...base, event: { ...base.event, action: { name: formSubmitName('r2'), form_value: { pick: ['a', 'b'], other: ' text ' } } } }, 'acc')!;
    expect(action).toMatchObject({ ref: 'r2', action: 'answer', selectedIds: ['a', 'b'], otherText: 'text' });
  });

  it('reads a picker choice and answers with a toast and the card', () => {
    const action = normalizeCardAction({ ...base, event: { ...base.event, action: { value: callbackValue('r3', 'pick'), option: 'p1' } } }, 'acc')!;
    expect(action).toMatchObject({ ref: 'r3', action: 'pick', selectedIds: ['p1'] });
    const response = toCallbackResponse({ toast: { tone: 'success', text: 'ok' }, redraw: { kind: 'project-picker', ref: 'r3', projects: [{ id: 'p1', name: 'P' }], selectedId: 'p1', closed: true } });
    expect(response).toMatchObject({ toast: { type: 'success', content: 'ok' }, card: { type: 'raw', data: { schema: '2.0' } } });
  });

  it('reads a model select as the chosen value', () => {
    const action = normalizeCardAction({ ...base, event: { ...base.event, action: { value: callbackValue('r4', 'param:effort'), option: 'high' } } }, 'acc')!;
    expect(action).toMatchObject({ ref: 'r4', action: 'param:effort', selectedIds: ['high'] });
  });

  it('drops a callback without a ref or an operator', () => {
    expect(normalizeCardAction({ ...base, event: { ...base.event, action: { value: {} } } }, 'acc')).toBeUndefined();
    expect(normalizeCardAction({ header: { event_id: 'e' }, event: { action: { value: callbackValue('r', 'a') } } }, 'acc')).toBeUndefined();
  });
});

function fakeApi() {
  const calls: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
  const sent: Array<{ kind: string; target: string; content: unknown }> = [];
  const api: FeishuApi = {
    appId: 'cli_test',
    call: async (method, path, opts) => {
      calls.push({ method, path, ...(opts?.body ? { body: opts.body as Record<string, unknown> } : {}) });
      if (method === 'POST' && path === '/open-apis/im/v1/message_cot') return { cot_id: 'cot_1', message_id: 'om_cot' };
      return {};
    },
    callRaw: async () => ({}),
    botInfo: async () => ({ openId: 'ou_bot' }),
    sendCard: async (chatId, card) => { sent.push({ kind: 'interactive', target: chatId, content: card }); return 'om_card'; },
    replyCard: async (id, card) => { sent.push({ kind: 'interactive', target: id, content: card }); return 'om_card'; },
    patchCard: async (id, card) => { sent.push({ kind: 'patch', target: id, content: card }); },
    sendMessage: async (chatId, msgType, content) => { sent.push({ kind: msgType, target: chatId, content }); return `om_${msgType}`; },
    replyMessage: async (id, msgType, content) => { sent.push({ kind: msgType, target: id, content }); return `om_${msgType}`; },
    uploadImage: async (_data, name) => { sent.push({ kind: 'upload-image', target: '', content: name }); if (name === 'bad.png') throw new FeishuApiError(400, 234001, 'upload-image', 'bad'); return `img_${name}`; },
    uploadFile: async (_data, name) => { sent.push({ kind: 'upload-file', target: '', content: name }); return `file_${name}`; },
    addReaction: async () => 'r1',
    removeReaction: async () => undefined,
    downloadResource: async () => ({ data: Buffer.alloc(0), mimeType: 'text/plain' }),
  };
  return { api, calls, sent };
}

describe('feishu final delivery', () => {
  const address = { account: 'a', chatId: 'oc_1', chatType: 'group', threadKey: 'om_root' } as const;
  const log = { info: () => undefined, warn: () => undefined };
  const running: TurnView = {
    sessionId: 's1', runId: 'r1', title: 'hi', status: 'running', source: 'channel', steps: [], answer: '',
    card: { header: true, process: true, stopButton: true, footer: { model: true, changes: true, context: true, elapsed: true } }, footer: {},
  };

  const addressed: TurnView = {
    ...running, status: 'completed', answer: 'Report\n\n@[Pat Lee](mention:p-1) **please check**',
    footer: { agent: 'Claude Code', model: 'Model', elapsedMs: 5000 },
    mentionUserIds: ['ou_owner', 'ou_owner', 'all'],
    inlineMentions: [
      { ref: 'p-1', name: 'Pat Lee', id: 'ou_pat' }, { ref: 'me', name: 'Kai', id: 'ou_owner' },
      { ref: 'p_2', name: '小明', id: 'ou_ming' },
    ],
  };
  function footerLeft(card: unknown): string | undefined {
    const { body } = card as { body: { elements: Array<{ columns?: Array<{ elements: Array<{ content: string }> }> }> } };
    return body.elements.at(-1)?.columns?.[0]?.elements[0]?.content;
  }

  it('puts verified mentions only in the last card, with the sender before the model and the addressee in the paragraph', () => {
    const cards = finalCards({ ...addressed, answer: 'paragraph\n\n'.repeat(2500) + addressed.answer });
    expect(cards.length).toBeGreaterThan(1);
    expect(JSON.stringify(cards.slice(0, -1))).not.toContain('<at');
    const last = cards.at(-1)!;
    expect(footerLeft(last)).toBe(`<at id=ou_owner></at> <font color='grey'>Claude Code · Model</font>`);
    expect(JSON.stringify(last)).toContain('<at id=ou_pat></at> **please check**');
    expect(JSON.stringify(cards).match(/<at id=[^>]+>/g)).toEqual(['<at id=ou_pat>', '<at id=ou_owner>']);
    expect(JSON.stringify(turnCard({ ...addressed, status: 'running' }))).not.toContain('<at');
  });

  it('keeps an explicit addressee when completion reminders and all footer fields are off', () => {
    const card = { ...addressed.card, footer: { model: false, elapsed: false, context: false, changes: false } };
    const only = { ...addressed, card, mentionUserIds: [] };
    expect(JSON.stringify(finalCards(only))).toContain('<at id=ou_pat></at> **please check**');
    expect(JSON.stringify(finalCards(only))).not.toContain('ou_owner');
    expect(footerLeft(finalCards({ ...only, answer: 'Complete' })[0])).toBeUndefined();
  });

  it('resolves inline mentions across Markdown blocks, preserving punctuation and suppressing duplicate and footer mentions', () => {
    const answer = '通知 **@[小明](mention:p_2)**，由 @[Pat Lee](mention:p-1) 处理。\n\n- @[Kai](mention:me) 确认\n- 再找 @[小明](mention:p_2)\n\n结束。';
    const shown = finalCards({ ...addressed, answer });
    const json = JSON.stringify(shown);
    expect(json.match(/<at id=[^>]+>/g)).toEqual(['<at id=ou_ming>', '<at id=ou_pat>', '<at id=ou_owner>']);
    expect(json).toContain('**<at id=ou_ming></at>**，由 <at id=ou_pat></at> 处理。');
    expect(json).toContain('- <at id=ou_owner></at> 确认');
    expect(json).toContain('再找 @小明');
    expect(footerLeft(shown[0])).not.toContain('<at');
    const live = JSON.stringify(turnCard({ ...addressed, answer, status: 'running' }));
    expect(live).not.toMatch(/<at|mention:/);
    expect(live).toContain('**@小明**');
  });

  it('keeps table headers and code tables plain and resolves native table body cells', () => {
    const view = { ...addressed, mentionUserIds: [], answer: '| @[Pat Lee](mention:p-1) | Result |\n|---|---|\n| @[小明](mention:p_2) | yes |' };
    const json = JSON.stringify(finalCards(view));
    expect(json).toContain('"display_name":"@Pat Lee"');
    expect(json).toContain('"col_0":"<at id=ou_ming></at>"');
    for (const mode of ['code-tables', 'single'] as const) {
      const fallback = JSON.stringify(finalCards(view, mode));
      expect(fallback).toContain('@小明');
      expect(fallback).not.toMatch(/<at|mention:/);
    }
  });

  it('never notifies from literal names, untrusted links, quotes, code, escaped syntax, images, or raw Feishu tags', () => {
    const view = { ...addressed, mentionUserIds: [], inlineMentions: [...addressed.inlineMentions!,
      { ref: 'everyone', name: '全员', id: 'all' }, { ref: 'bad', name: 'Bad', id: 'ou_bad>' },
    ] };
    const link = '@[Pat Lee](mention:p-1)';
    for (const answer of ['@Pat Lee 请确认？', '@[Pat Lee](mention:wrong)', '@[Pat](mention:p-1)', '[Pat Lee](mention:p-1)',
      '@[Pat Lee](mention:p-1 "title")', '@[Pat Lee](mention:p%2D1)', '@[全员](mention:everyone)', '@[Bad](mention:bad)',
      '@[**Pat Lee**](mention:p-1)', '\\' + link, '@\\[Pat Lee](mention:p-1)', '!' + link, '@![Pat Lee](mention:p-1)',
      '`' + link + '`', '```text\n' + link + '\n```', '> ' + link, '- > ' + link, '    ' + link,
      '<code><!-- </code> -->' + link + '</code>', '<q>' + link + '</q>', '[^unused]: ' + link,
      '<blockquote>\n\nInside <!-- </s> --> ' + link + '\n\n</blockquote>',
      '<code>' + link + '</code>', '<CODE class="demo">' + link + '</CODE>', 'a <pre>' + link + '</pre>',
      '<pre>\n\n' + link + '\n\n</pre>', '~~' + link + '~~', '<del>' + link + '</del>',
      '[see ' + link + ' now](https://example.test)', '[**' + link + '**](https://example.test)',
      '![look ' + link + '](https://example.test/image)', '<a href="https://example.test">' + link + '</a>',
      '<at id=ou_pat></at> &lt;at id=all&gt;', '<at user_id="ou_ming"></at>']) {
      expect(JSON.stringify(finalCards({ ...view, answer })), answer).not.toContain('<at');
    }
    expect(JSON.stringify(finalCards({ ...view, answer: '@[Pat Lee](mention:wrong)' }))).toContain('@Pat Lee');
    expect(JSON.stringify(finalCards({ ...view, answer: 'literal \\[ then ' + link }))).toContain('<at id=ou_pat>');
    expect(JSON.stringify(finalCards({ ...view, answer: '@[Pat Lee](MENTION:p-1)' }))).not.toMatch(/MENTION:|<at/);
  });

  it('caps distinct inline recipients in reading order and leaves other names as text', () => {
    const inlineMentions = Array.from({ length: 7 }, (_, i) => ({ id: 'ou_x' + i, ref: 'r' + i, name: 'User' + i }));
    const answer = inlineMentions.map(({ name, ref }) => `@[${name}](mention:${ref})`).join('、');
    const cards = finalCards({ ...addressed, answer, inlineMentions: inlineMentions.reverse() });
    expect(JSON.stringify(cards).match(/<at id=[^>]+>/g)).toEqual(['<at id=ou_x0>', '<at id=ou_x1>', '<at id=ou_x2>', '<at id=ou_x3>', '<at id=ou_x4>', '<at id=ou_owner>']);
    expect(JSON.stringify(cards)).toContain('@User5、@User6');
    const retry = finalCards({ ...addressed, answer, inlineMentions }, 'native', undefined, ['ou_x0', 'ou_x2']);
    expect(JSON.stringify(retry).match(/<at id=[^>]+>/g)).toEqual(['<at id=ou_x1>', '<at id=ou_x3>', '<at id=ou_x4>', '<at id=ou_owner>']);
  });

  it('never splits a native tag on a long line and never mentions the same person twice across cards', () => {
    const answer = 'x'.repeat(9928) + '@[Pat Lee](mention:p-1)' + 'x'.repeat(20000) + '@[Pat Lee](mention:p-1)';
    const cards = finalCards({ ...addressed, answer });
    expect(cards.length).toBeGreaterThan(1);
    expect(JSON.stringify(cards).match(/<at id=ou_pat><\/at>/g)).toHaveLength(1);
    expect(JSON.stringify(cards.at(-1))).toContain('@Pat Lee');
  });

  it('recovers the full reply and its mentions from a truncated streaming preview', async () => {
    const { api, sent } = fakeApi();
    const surface = await openTurnSurface({ api, log }, address, running);
    const state = surface.state();
    state.data.mode = 'window';
    const resumed = (await resumeTurnSurface({ api, log }, address, state))!;
    const padding = 'word '.repeat(4500);
    await resumed.finish({ ...addressed, answer: padding + addressed.answer + padding });
    expect(sent.length).toBeGreaterThan(1);
    expect(JSON.stringify(sent).match(/<at id=[^>]+>/g)).toEqual(['<at id=ou_pat>', '<at id=ou_owner>']);
  });

  it('suppresses native notifications for direct messages even across restore', async () => {
    const { api, sent } = fakeApi();
    const privateChat = { ...address, chatType: 'p2p' } as const;
    const surface = await openTurnSurface({ api, log }, privateChat, addressed);
    await surface.finish(addressed);
    const resumed = (await resumeTurnSurface({ api, log }, privateChat, surface.state()))!;
    await resumed.finish(addressed);
    expect(JSON.stringify(sent)).not.toContain('<at');
    expect(JSON.stringify(sent)).toContain('@Pat Lee');
  });

  it('retains verified body mentions after a definitive card rejection, never after a lost receipt', async () => {
    for (const rejected of [true, false]) {
      const { api, sent } = fakeApi();
      const reply = api.replyMessage;
      api.replyMessage = async (...args) => {
        if (args[1] === 'interactive') throw rejected ? new FeishuApiError(400, 200621, 'card', 'invalid') : new Error('timeout');
        return reply(...args);
      };
      const final = { ...addressed, answer: addressed.answer + ' @[Kai](mention:me) > <at id=all></at>' };
      const surface = await openTurnSurface({ api, log }, address, final);
      await surface.finish(final);
      const text = (sent[0]!.content as { text: string }).text;
      expect(text.match(/<at user_id="ou_owner">/g)).toHaveLength(1);
      expect(text.includes('<at user_id="ou_pat">')).toBe(rejected);
      expect(text).not.toMatch(/<at id=all|mention:/);
    }
  });

  it('keeps split positions and POST keys when the third part needs recovery', async () => {
    const { api, sent } = fakeApi();
    const id = 'ou_' + 'a'.repeat(32);
    const final = { ...addressed, mentionUserIds: [], inlineMentions: [...addressed.inlineMentions!, { id, name: 'A', ref: 'a' }],
      answer: '@[A](mention:a)' + 'x'.repeat(19835) + '@[Pat Lee](mention:p-1)' + 'x'.repeat(12900) };
    const expected = finalCards(final);
    expect(expected.length).toBeGreaterThanOrEqual(3);
    const reply = api.replyMessage;
    const keys: Array<string | undefined> = [];
    let offline = true;
    api.replyMessage = async (...args) => {
      if (args[1] === 'interactive') keys.push(args[4]);
      if (offline && sent.length === 2) throw new Error('offline');
      return reply(...args);
    };
    const surface = await openTurnSurface({ api, log }, address, final);
    await expect(surface.finish(final)).rejects.toThrow('offline');
    offline = false;
    const restored = (await resumeTurnSurface({ api, log }, address, surface.state()))!;
    await restored.finish(final);
    expect(keys[2]).toBeTruthy();
    expect(keys[3]).toBe(keys[2]);
    expect(sent.map(item => item.content)).toEqual(expected);
  });

  it('keeps a rejected text fallback recoverable and retries it in the original topic with the same UUID', async () => {
    const { api, sent } = fakeApi();
    const cardFailure = new FeishuApiError(400, 200621, 'reply-interactive', 'invalid card');
    const textFailure = new FeishuApiError(400, 230017, 'reply-text', 'rejected');
    const textReplies: Array<{ id: string; text: string; inThread: boolean; uuid?: string }> = [];
    const cardAttempts: string[] = [];
    api.replyMessage = async (id, type, content, inThread, uuid) => {
      if (type === 'interactive') { cardAttempts.push(id); throw cardFailure; }
      textReplies.push({ id, text: (content as { text: string }).text, inThread, uuid });
      if (textReplies.length === 1) throw textFailure;
      return 'om_text';
    };
    const final: TurnView = { ...running, status: 'cancelled', error: '消息尚未执行', mentionUserIds: ['ou_x', 'ou_x', 'all', 'ou_bot', 'ou_invalid"'] };
    const surfaces = { api, log, botOpenId: 'ou_bot' };
    const surface = await openTurnSurface(surfaces, address, final);
    expect(cardAttempts).toEqual([]);
    await expect(surface.finish(final)).rejects.toBe(textFailure);
    expect(surface.state().data.done).toBeUndefined();
    const resumed = (await resumeTurnSurface(surfaces, address, surface.state()))!;
    await resumed.finish(final);
    expect(resumed.state().data.done).toBe(true);
    expect(cardAttempts.length).toBeGreaterThan(2);
    expect(cardAttempts.every(id => id === 'om_root')).toBe(true);
    expect(textReplies[0]).toMatchObject({ id: 'om_root', inThread: true, text: '<at user_id="ou_x"></at>\n已取消：消息尚未执行', uuid: expect.any(String) });
    expect(textReplies[1]).toEqual(textReplies[0]);
    expect(sent).toEqual([]);
  });

  it('keeps blocked answer content out of the fallback when the replacement card also fails', async () => {
    const { api } = fakeApi();
    const deliveries: Array<{ type: string; content: unknown }> = [];
    api.replyMessage = async (_id, type, content) => {
      deliveries.push({ type, content });
      if (type === 'interactive') throw new FeishuApiError(400, deliveries.length === 1 ? 230028 : 200621, 'reply-interactive', 'rejected');
      return 'om_text';
    };
    const surface = await openTurnSurface({ api, log }, address, running);
    await surface.finish({ ...running, status: 'failed', error: 'blocked reason', answer: 'blocked answer' });
    expect(deliveries.map(item => item.type)).toEqual(['interactive', 'interactive', 'text']);
    expect(JSON.stringify(deliveries.slice(1))).not.toContain('blocked');
  });

  it('still delivers the linked file when a continuation needs a text fallback', async () => {
    const { api, sent } = fakeApi();
    const reply = api.replyMessage;
    let cards = 0;
    api.replyMessage = async (...args) => {
      if (args[1] === 'interactive' && ++cards === 2) throw new Error('continuation failed');
      return reply(...args);
    };
    const surface = await openTurnSurface({ api, log }, address, running);
    await surface.finish({
      ...addressed, answer: '[report](report.txt)\n\n' + 'paragraph\n\n'.repeat(4000),
      files: [{ kind: 'file', ref: 'report.txt', name: 'report.txt', mimeType: 'text/plain', size: 1, read: async () => Buffer.from('x') }],
    });
    expect(sent.map(item => item.kind)).toEqual(['interactive', 'text', 'upload-file', 'file']);
    expect(JSON.stringify(sent[0])).not.toContain('<at');
    expect(sent[1]!.content).toEqual({ text: '<at user_id="ou_owner"></at>\n无法显示此内容' });
  });

  it('records only successfully delivered inline mentions when a continuation fails and survives a restart', async () => {
    const { api, sent } = fakeApi();
    const final = { ...addressed, answer: '@[Kai](mention:me)\n\n' + 'word '.repeat(5000) + '\n\n' + addressed.answer };
    const reply = api.replyMessage;
    api.replyMessage = async (...args) => {
      if (sent.length) throw new Error('offline');
      return reply(...args);
    };
    const surface = await openTurnSurface({ api, log }, address, running);
    await expect(surface.finish(final)).rejects.toThrow('offline');
    expect(surface.state().data.mentioned).toEqual(['ou_owner']);
    api.replyMessage = reply;
    const restored = (await resumeTurnSurface({ api, log }, address, surface.state()))!;
    await restored.finish(final);
    expect(JSON.stringify(sent).match(/<at id=[^>]+>/g)).toEqual(['<at id=ou_owner>', '<at id=ou_pat>']);
  });

  it('remembers each delivered mention across a correction and still addresses a new recipient', async () => {
    const { api, sent } = fakeApi();
    const surface = await openTurnSurface({ api, log }, address, running);
    await surface.finish({ ...running, status: 'interrupted', mentionUserIds: ['ou_owner'] });
    const restored = (await resumeTurnSurface({ api, log }, address, surface.state()))!;
    await restored.finish(addressed);
    expect(JSON.stringify(sent[1]!.content).match(/<at id=[^>]+>/g)).toEqual(['<at id=ou_pat>']);
    const legacy = (await resumeTurnSurface({ api, log }, address, {
      kind: 'feishu', data: { ...surface.state().data, mentioned: true },
    }))!;
    await legacy.finish(addressed);
    expect(JSON.stringify(sent[2]!.content)).not.toContain('<at');
  });

  it('retries a failed continuation and text fallback with the mentions still pending', async () => {
    const { api, sent } = fakeApi();
    const reply = api.replyMessage;
    const final = { ...addressed, answer: 'word '.repeat(5000) + '\n\n' + addressed.answer };
    api.replyMessage = async (...args) => {
      if (sent.length) throw new Error('offline');
      return reply(...args);
    };
    const surface = await openTurnSurface({ api, log }, address, running);
    await expect(surface.finish(final)).rejects.toThrow('offline');
    expect(surface.state().data.mentioned).toBeUndefined();
    api.replyMessage = reply;
    const restored = (await resumeTurnSurface({ api, log }, address, surface.state()))!;
    await restored.finish(final);
    expect(JSON.stringify(sent.slice(0, -1))).not.toContain('<at');
    expect(JSON.stringify(sent.at(-1))).toContain('<at id=ou_pat></at>');
    expect(footerLeft(sent.at(-1)!.content)).toContain('<at id=ou_owner></at>');
  });

  it('uses the original card when a provisional result is later reported as failed', async () => {
    const { api, sent } = fakeApi();
    const surface = await openTurnSurface({ api, log }, address, running);
    const partial = `<at id=all></at> &lt;at id=ou_forged>&lt;/at>\n\n${'partial answer\n\n'.repeat(2_000)}`;
    const mentionUserIds = ['ou_x', 'ou_x', 'all', 'ou_invalid>'];
    await surface.finish({ ...running, status: 'interrupted', error: '结果未确认', answer: partial, mentionUserIds });
    const resumed = (await resumeTurnSurface({ api, log }, address, surface.state()))!;
    await resumed.finish({ ...running, status: 'failed', error: '执行服务已断开', answer: partial, mentionUserIds });
    expect(sent.map(item => [item.kind, item.target])).toEqual([['interactive', 'om_root'], ['patch', 'om_interactive']]);
    expect(JSON.stringify(sent[0]!.content).match(/<at[^>]*>/g)).toEqual(['<at id=ou_x>']);
    expect(JSON.stringify(sent[1]!.content)).not.toContain('<at');
  });

  it('includes native mentions only on the initial question or permission card', () => {
    const view: InteractionView = {
      kind: 'interaction', ref: 'ref', mentionUserIds: ['ou_x', 'all'],
      interaction: { id: 'i', revision: '1', title: 'permission', kind: 'permission', options: [], actions: [], message: '<at id=all></at>' },
    };
    expect(JSON.stringify(interactionCard(view, view.mentionUserIds)).match(/<at[^>]*>/g)).toEqual(['<at id=ou_x>']);
    expect(JSON.stringify(interactionCard(view))).not.toContain('<at');
  });
});

describe('feishu COT protocol and card footer', () => {
  it('omits private thought, keeps narration as native text, holds empty task rows until output arrives, closes code fences, and flushes terminal events separately', async () => {
    const { api, calls } = fakeApi();
    const run = (await CotRun.open(api, { chatId: 'oc_1', originMessageId: 'om_u' }, 'run_1', 'sess_1'))!;
    run.sync([
      { id: 't1', kind: 'thought', text: '**Investigating Alien Card Definition**\nChecking section 2.', state: 'done' },
      { id: 'n1', kind: 'narration', text: '\n\n先查一下代码：\n```ts\nconst x = 1', state: 'done' },
      { id: 'tool1', kind: 'tool', title: 'Run · git status', toolName: 'Run', toolIcon: 'bash', text: '', state: 'done', output: 'clean' },
      { id: 'plan1', kind: 'plan', title: '计划', text: '[x] inspect', state: 'done' },
      // Subagent marked done before lane summary arrives stays open until output or final sync.
      { id: 'sub1', kind: 'tool', title: 'Agent · explore · scan', toolName: 'Agent', toolIcon: 'task', text: '', state: 'done' },
      { id: 'tool2', kind: 'tool', title: 'Agent · explore', toolName: 'Agent', toolIcon: 'task', text: '', state: 'running' },
    ]);
    run.sync([
      { id: 'sub1', kind: 'tool', title: 'Agent · explore · scan', toolName: 'Agent', toolIcon: 'task', text: '', state: 'done', output: '2 步 · 14s\n· Read · AGENTS.md' },
      { id: 'tool2', kind: 'tool', title: 'Agent · explore', toolName: 'Agent', toolIcon: 'task', text: '', state: 'running' },
    ]);
    await run.finish('interrupted');

    expect(calls[0]).toMatchObject({
      method: 'POST',
      path: '/open-apis/im/v1/message_cot',
      body: { receive_id: 'oc_1', origin_message_id: 'om_u', reply_in_thread: true, enable_badge: true, update_feed_rank: true, cot_hidden: false },
    });
    const puts = calls.filter(item => item.method === 'PUT' && item.path === '/open-apis/im/v1/message_cot');
    expect(puts.length).toBeGreaterThanOrEqual(2);
    const allEvents = puts.flatMap(put => (put.body?.events as CotEvent[]) ?? []);
    const lastBatch = (puts.at(-1)?.body?.events as CotEvent[]) ?? [];
    expect(lastBatch.map(item => item.event_type)).toEqual(['RUN_FINISHED']);
    expect(JSON.parse(lastBatch[0]!.content)).toMatchObject({ status: 'interrupted' });

    const payloads = allEvents.map(item => ({ type: item.event_type, body: JSON.parse(item.content) as Record<string, unknown> }));
    expect(payloads.some(item => item.type.startsWith('REASONING_MESSAGE'))).toBe(false);
    expect(payloads.some(item => item.body.toolCallId === 't1')).toBe(false);
    expect(payloads.find(item => item.type === 'TOOL_CALL_START' && item.body.toolCallId === 'tool1')?.body).toMatchObject({ icon: 'bash', toolCallName: 'Run', title: 'Run · git status' });
    expect(payloads.find(item => item.type === 'TOOL_CALL_RESULT' && item.body.toolCallId === 'tool1')?.body).toMatchObject({ content: { type: 'text', text: '$ clean' } });
    expect(payloads.find(item => item.type === 'TOOL_CALL_RESULT' && item.body.toolCallId === 'sub1')?.body).toMatchObject({ content: { type: 'text', text: '2 步 · 14s\n· Read · AGENTS.md' } });
    expect(payloads.find(item => item.type === 'TOOL_CALL_RESULT' && item.body.toolCallId === 'tool2')?.body).toMatchObject({ status: 'error', isError: true, content: { type: 'text', text: '已中断' } });
    const textDeltas = payloads.filter(item => item.type === 'TEXT_MESSAGE_CONTENT').map(item => String(item.body.delta));
    expect(textDeltas.join('')).toBe('先查一下代码：\n```ts\nconst x = 1\n```**计划**\n[x] inspect');
  });

  it('opens only the COT card at turn start, then closes COT before sending the final answer card', async () => {
    const order: string[] = [];
    const { api } = fakeApi();
    const baseCall = api.call;
    api.call = async (method, path, opts) => {
      if (method === 'POST' && path === '/open-apis/im/v1/message_cot') order.push('cot-open');
      if (method === 'POST' && path.startsWith('/open-apis/im/v1/message_cot/complete/')) order.push('cot-complete');
      return baseCall(method, path, opts);
    };
    api.replyMessage = async () => { order.push('card-send'); return 'om_card'; };
    api.sendMessage = async () => { order.push('card-send'); return 'om_card'; };

    const view: TurnView = {
      sessionId: 's1', runId: 'r1', title: 'hi', status: 'running', source: 'channel', steps: [], answer: '',
      card: { header: true, process: true, stopButton: true, footer: { model: true, changes: true, context: true, elapsed: true } },
      footer: {},
    };
    const surface = await openTurnSurface({ api, log: { info: () => undefined, warn: () => undefined } }, { account: 'a', chatId: 'oc_1', chatType: 'p2p', threadKey: 'om_1' }, view);
    expect(order).toEqual(['cot-open']);

    await surface.finish({ ...view, status: 'completed', answer: 'final answer' });
    expect(order).toEqual(['cot-open', 'cot-complete', 'card-send']);
  });

  it('shows uploaded answer images in the card and sends linked files after it in the thread', async () => {
    const { api, sent } = fakeApi();
    const file = (kind: 'image' | 'file', ref: string, name: string) => ({ kind, ref, name, mimeType: 'application/octet-stream', size: 1, width: 192, height: 192, read: async () => Buffer.from('x') });
    const view: TurnView = {
      sessionId: 's1', runId: 'r1', title: 'hi', status: 'running', source: 'channel', steps: [], answer: '',
      card: { header: true, process: false, stopButton: true, footer: { model: true, changes: true, context: true, elapsed: true } },
      footer: {},
    };
    const surface = await openTurnSurface({ api, log: { info: () => undefined, warn: () => undefined } }, { account: 'a', chatId: 'oc_1', chatType: 'group', threadKey: 'om_1' }, view);
    await surface.finish({
      ...view, status: 'completed',
      answer: '图表：![趋势](out/chart.png)\n\n失败的：![坏图](bad.png)\n\n报告见 [季度报告](out/report.pdf)，代码在 [main.ts](src/main.ts#L3)。\n\n| 图 |\n| --- |\n| ![表里](out/chart.png) |',
      files: [file('image', 'out/chart.png', 'chart.png'), file('image', 'bad.png', 'bad.png'), file('file', 'out/report.pdf', 'report.pdf')],
    });
    const card = JSON.stringify(sent.find(item => item.kind === 'patch')!.content);
    // An image in running text is cut out into its own element at its pixel size; one in a table cell stays inline.
    expect(card).toContain('{"tag":"img","img_key":"img_chart.png","alt":{"tag":"plain_text","content":"趋势"},"preview":true,"scale_type":"crop_center","size":"large"}');
    expect(card).toContain('![表里](img_chart.png)');
    expect(card).not.toContain('bad.png');
    expect(card).toContain('报告见 季度报告，');
    expect(card).toContain('[main.ts](src/main.ts#L3)');
    // Images upload before the card; the file uploads after it and follows as a reply in the same thread.
    expect(sent.map(item => item.kind)).toEqual(['interactive', 'upload-image', 'upload-image', 'patch', 'upload-file', 'file']);
    expect(sent.at(-1)).toMatchObject({ target: 'om_1', content: { file_key: 'file_report.pdf' } });
  });

  it('renders agent name with model and compact threshold-colored token context in card footer', () => {
    expect(formatTokens(5200)).toBe('5.2k');
    expect(formatTokens(1_048_576)).toBe('1M');
    const base: TurnView = {
      sessionId: 's1', runId: 'r1', title: 'demo', status: 'completed', source: 'channel', steps: [], answer: 'done',
      card: { header: true, process: true, stopButton: true, footer: { model: true, changes: true, context: true, elapsed: true } },
      footer: { agent: 'Cursor', model: 'Gemini 4 Neon', modelMarks: ['high'], context: { used: 5200, size: 1_000_000 }, elapsedMs: 20_000 },
    };
    const low = JSON.stringify(turnCard(base));
    expect(low).toContain('Cursor · Gemini 4 Neon · high');
    expect(low).toContain("<font color='grey'>5.2k/1M</font>");
    expect(low).not.toContain('(1%)');

    expect(JSON.stringify(turnCard({ ...base, footer: { contextPercent: 0 } }))).not.toContain('上下文 0%');
    const warn = JSON.stringify(turnCard({ ...base, footer: { ...base.footer, context: { used: 164_000, size: 200_000 } } }));
    expect(warn).toContain("<font color='orange'>164k/200k (82%)</font>");

    const critical = JSON.stringify(turnCard({ ...base, footer: { ...base.footer, context: { used: 194_000, size: 200_000 } } }));
    expect(critical).toContain("<font color='red'>194k/200k (97%)</font>");
  });

  it('embeds a default-collapsed subagents summary panel on finished cards and omits it in window mode', () => {
    const view: TurnView = {
      sessionId: 's1', runId: 'r1', title: 'demo', status: 'completed', source: 'channel', steps: [], answer: 'done',
      subagents: [
        { id: 'a1', title: 'Inspect workspace', type: 'explore', model: 'Gemini 4 Neon', state: 'done', steps: 3, elapsedMs: 14_000, recentTools: ['Read · AGENTS.md', 'List · .claude'] },
        { id: 'a2', title: 'Audit routes', type: 'general', state: 'failed', steps: 2, elapsedMs: 9_000, changes: { added: 12, removed: 3 } },
      ],
      card: { header: true, process: true, stopButton: true, footer: { model: true, changes: true, context: true, elapsed: true } },
      footer: { agent: 'Cursor', model: 'Gemini 4 Neon', elapsedMs: 25_000 },
    };
    const built = turnCard(view) as { body: { elements: Array<Record<string, unknown>> } };
    const panel = built.body.elements.find(el => el.tag === 'collapsible_panel');
    expect(panel).toBeDefined();
    expect(panel?.expanded).toBe(false);
    expect(panel?.header).toMatchObject({ icon: { tag: 'standard_icon', token: 'down_outlined' }, icon_position: 'follow_text', icon_expanded_angle: -180 });
    const json = JSON.stringify(panel);
    expect(json).toContain('子任务 · 1/2 完成 · 1 失败 · +12 −3');
    expect(json).toContain('**1. explore · Inspect workspace**');
    expect(json).toContain('↳ Read · AGENTS.md → List · .claude');
    expect(json).toContain('**2. general · Audit routes**');

    const degraded = turnCard(view, 'single') as { body: { elements: Array<Record<string, unknown>> } };
    expect(degraded.body.elements.some(el => el.tag === 'collapsible_panel')).toBe(false);

    // More than 10 non-done subagents stay capped at 10 without leaking completed items via slice(-0).
    const overflow = turnCard({
      ...view,
      subagents: [
        ...Array.from({ length: 11 }, (_, i) => ({ id: `f${i}`, title: `fail-${i}`, state: 'failed' as const })),
        { id: 'd1', title: 'done-should-not-leak', state: 'done' as const },
      ],
    }) as { body: { elements: Array<Record<string, unknown>> } };
    const overflowJson = JSON.stringify(overflow.body.elements.find(el => el.tag === 'collapsible_panel'));
    expect(overflowJson).not.toContain('done-should-not-leak');
    expect(overflowJson).toContain('其余 2 个已省略');
  });

  it('transitions reactions cleanly from queued (OneSecond) to received (Typing) to done (DONE) and clears queued markers after restart', async () => {
    const ops: string[] = [];
    let seq = 0;
    const api = {
      addReaction: async (id: string, emoji: string) => { ops.push(`add:${id}:${emoji}`); return `rx_${++seq}`; },
      removeReaction: async (id: string, rx: string) => { ops.push(`del:${id}:${rx}`); },
      call: async (_method: string, path: string, options?: { query?: Record<string, string> }) => {
        ops.push(`list:${path}:${options?.query?.reaction_type ?? ''}`);
        if (options?.query?.reaction_type === 'OneSecond') {
          return { items: [{ reaction_id: 'rx_old_q', operator: { operator_type: 'app' } }] };
        }
        return { items: [] };
      },
    } as unknown as FeishuApi;

    const reactions = createReactions(api);
    // Concurrent transitions on the same message must serialize so the earlier reaction is still cleared.
    await Promise.all([
      reactions.set('om_q', 'queued'),
      reactions.set('om_q', 'queued'),
      reactions.set('om_q', 'received'),
      reactions.set('om_q', 'done'),
    ]);
    expect(ops).toEqual([
      'add:om_q:OneSecond',
      'del:om_q:rx_1',
      'add:om_q:Typing',
      'del:om_q:rx_2',
      'add:om_q:DONE',
    ]);

    ops.length = 0;
    const restarted = createReactions(api);
    await restarted.set('om_after_restart', 'done');
    expect(ops).toEqual([
      'list:/open-apis/im/v1/messages/om_after_restart/reactions:Typing',
      'list:/open-apis/im/v1/messages/om_after_restart/reactions:OneSecond',
      'del:om_after_restart:rx_old_q',
      'add:om_after_restart:DONE',
    ]);
  });
});
