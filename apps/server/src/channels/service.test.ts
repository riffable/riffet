import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { seedNativeRun } from '../store/testing.js';
import { createApp } from '../app.js';
import { createPairingCode } from '../pairing.js';
import { REPLY } from './commands.js';
import { projectTurn } from './projector.js';
import type { TurnView, AccessRequestView, ChannelConnection, ChannelMessage, ProviderRegistration, ChannelContext, ChannelProvider, InboundMessage, InteractionView, ModelPickerView, PanelView, ProjectPickerView } from './types.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

/** A provider that records what the core renders and lets the test play the platform. */
function fakeProvider() {
  const sent: string[] = [];
  const finished: TurnView[] = [];
  const pickers: ProjectPickerView[] = [];
  const cards: InteractionView[] = [];
  const panels: PanelView[] = [];
  const acknowledge = vi.fn<ChannelConnection['acknowledge']>(async () => undefined);
  let context!: ChannelContext;
  const registrations: ProviderRegistration[] = [];
  /** The platform's messages by id, each in one chat; pages of threads by thread id, newest first. */
  const chat = { messages: new Map<string, ChannelMessage & { chatId: string }>(), threads: new Map<string, string[]>(), reads: [] as string[] };
  const absent = () => Object.assign(new Error('absent'), { readFailure: { reason: 'absent' } });
  const connection: ChannelConnection = {
    openTurn: async () => ({ update: () => undefined, finish: async view => { finished.push(view); }, state: () => ({ kind: 'feishu', data: {} }) }),
    resumeTurn: async () => undefined,
    showInteraction: async (_address, view) => { cards.push(view); return { messageId: 'i' }; },
    updateInteraction: async (_sent, view) => { cards.push(view); },
    showProjectPicker: async (_address, view) => { pickers.push(view); return { messageId: 'p' }; },
    showPanel: async (_address, view) => { panels.push(view); return { messageId: 'panel' }; },
    updatePanel: async (_sent, view) => { panels.push(view); },
    send: async (_address, text) => { sent.push(text); return { messageId: 's' }; },
    acknowledge,
    readMessage: async (chatId, id) => {
      chat.reads.push(`${chatId}/${id}`);
      const found = chat.messages.get(id);
      if (!found || found.chatId !== chatId) throw absent();
      return found;
    },
    readMessages: async (chatId, query) => {
      chat.reads.push(`${chatId}/${query.threadId ?? '*'}`);
      const ids = chat.threads.get(query.threadId ?? '') ?? [];
      if (ids.some(id => chat.messages.get(id)?.chatId !== chatId)) throw absent();
      return { messages: ids.map(id => chat.messages.get(id)!) };
    },
    close: async () => undefined,
  };
  const provider: ChannelProvider = { kind: 'riffet.channel-feishu/feishu', title: { 'zh-Hans': '飞书', en: 'Feishu' }, capabilities: { edit: true, actions: 'buttons', threads: true }, connect: async (_account, ctx) => { context = ctx; return connection; },
    links: account => ({ open: `https://open.test/${account.config.appId ?? ''}` }),
    register: async ({ ready }) => { ready('https://scan.test/code', 600); return registrations.shift()!; },
  };
  const message = (messageId: string, text: string, sender = 'ou_owner', chatType: 'p2p' | 'group' = 'p2p'): InboundMessage => ({
    account: '', messageId, address: { account: '', chatId: 'oc_1', chatType, threadKey: messageId }, sender: { id: sender }, text, attachments: [],
    mentionsBot: true, inThread: false, anchor: { messageId, inThread: false },
  });
  const groupMessage = (id: string, sender?: string): InboundMessage => {
    const inbound = message(id, id, sender, 'group');
    return { ...inbound, address: { ...inbound.address, chatId: 'oc_group' }, mentionsOthers: false };
  };
  return { provider, registrations, sent, pickers, cards, panels, acknowledge, connection, finished, chat, context: () => context, message, groupMessage };
}

async function boot() {
  const stateDir = await mkdtemp(join(tmpdir(), 'riffet-channels-'));
  const projectDir = await mkdtemp(join(tmpdir(), 'riffet-channels-project-'));
  const taskRoot = await mkdtemp(join(tmpdir(), 'riffet-channels-tasks-'));
  const fake = fakeProvider();
  const { app, channels, store, dispatch, nativeBackends, team } = await createApp({ stateDir, auth: false, cliPath: '/nonexistent/cursor-agent', channelProviders: [fake.provider], taskWorkspaceDefaultRoot: taskRoot });
  cleanups.push(async () => { await app.close(); await rm(stateDir, { recursive: true, force: true }); await rm(projectDir, { recursive: true, force: true }); await rm(taskRoot, { recursive: true, force: true }); });
  vi.spyOn(dispatch, 'kick').mockImplementation(() => undefined);
  vi.spyOn(nativeBackends, 'assertAvailable').mockImplementation(() => undefined);
  vi.spyOn(nativeBackends.catalog, 'availableBackendIds').mockResolvedValue(['claude']);
  vi.spyOn(nativeBackends.catalog, 'listBackends').mockResolvedValue([
    { backendId: 'claude', label: 'Claude Code', available: true, models: [], profiles: [], capabilities: {} },
    { backendId: 'codex', label: 'Codex', available: false, models: [], profiles: [], capabilities: {} },
  ] as never);
  const project = store.createProject(projectDir, 'demo');
  const account = await channels.createAccount({ kind: 'feishu', appId: 'cli_x', appSecret: 'secret', domain: 'feishu', enabled: true });
  await channels.connected(account.id);
  const useProject = () => channels.updateAccount(account.id, { rules: { projectId: project.id } });
  const inbound = (message: InboundMessage) => fake.context().inbound({ ...message, account: account.id, address: { ...message.address, account: account.id } });
  const bind = async (sender = 'ou_owner') => {
    inbound(fake.message('m-bind', `/bind ${channels.bindCode(account.id).code}`, sender));
    await vi.waitFor(() => expect(channels.state().identities).toHaveLength(1));
  };
  return { ...fake, app, channels, store, nativeBackends, team, project, account, inbound, bind, useProject, stateDir };
}

describe('channel core', () => {
  it('notifies an unbound sender, ignores bots, accepts a bind code, and holds a message until a project is set, once', async () => {
    const { channels, store, project, account, inbound, bind, message, sent, useProject } = await boot();
    inbound({ ...message('m1', 'hello', 'ou_stranger'), mentionsBot: false });
    // A device pairing code is no bind code.
    inbound(message('m2', `/bind ${createPairingCode().code}`, 'ou_stranger'));
    await vi.waitFor(() => expect(sent).toEqual([REPLY.accessDenied, expect.stringContaining('无效')]));
    expect(store.listSessions()).toHaveLength(0);

    await bind();
    expect(channels.state().identities[0]).toMatchObject({ userId: 'ou_owner', account: account.id });
    // Another bot's message never starts anything, whoever it claims to be.
    await useProject();
    inbound({ ...message('m-bot', 'hello'), sender: { id: 'ou_owner', bot: true } });
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(store.listSessions()).toHaveLength(0);
    await channels.updateAccount(account.id, { rules: { projectId: null } });
    sent.length = 0;

    // No project yet: the message is held, and the same platform message id is not processed again.
    inbound({ ...message('m3', 'hello'), mentionsBot: false });
    inbound({ ...message('m3', 'hello'), mentionsBot: false });
    await vi.waitFor(() => expect(sent).toEqual([expect.stringContaining('项目')]));
    expect(store.listSessions()).toHaveLength(0);

    await channels.updateAccount(account.id, { rules: { projectId: project.id } });
    await vi.waitFor(() => expect(store.listSessions()).toHaveLength(1), { timeout: 5_000 });
    const [session] = store.listSessions();
    expect(session!.origin).toMatchObject({ kind: 'channel', channel: { account: account.id, chatId: 'oc_1' } });
    expect(session!.origin?.channel?.audience).toBeUndefined();
    expect(store.listRuns(session!.id).map(run => run.commandId)).toEqual(['m3']);
    // Saving again does not send it a second time.
    await channels.updateAccount(account.id, { rules: { trigger: 'mention' } });

    // The conversation continues in its thread; a replay of the same message adds nothing.
    inbound({ ...message('m4', 'more'), mentionsBot: false, inThread: true, address: { account: account.id, chatId: 'oc_1', chatType: 'p2p', threadKey: 'm3' } });
    await vi.waitFor(() => expect(store.listRuns(session!.id)).toHaveLength(2));
    expect(store.listSessions()).toHaveLength(1);
    expect(store.listRuns(session!.id).map(run => run.commandId)).toEqual(['m3', 'm4']);
  });

  it('requires a bot mention for each group message by default, including in an open group topic', async () => {
    const { channels, account, store, inbound, bind, useProject, groupMessage, sent, acknowledge } = await boot();
    await bind();
    await useProject();
    await channels.updateAccount(account.id, { rules: { groupAccess: 'open' } });

    inbound({ ...groupMessage('unaddressed'), mentionsBot: false });
    expect(channels.state().chats.every(chat => chat.chatType === 'p2p')).toBe(true);

    const root = groupMessage('g1', 'ou_guest');
    inbound(root);
    await vi.waitFor(() => expect(store.listSessions()).toHaveLength(1));
    const session = store.listSessions()[0]!;
    expect(session.origin?.channel?.audience).toBe('public');

    const followUp = (id: string): InboundMessage => ({
      ...groupMessage(id, 'ou_guest'), address: root.address, inThread: true,
      anchor: { messageId: id, inThread: true }, threadId: 'topic1',
    });
    const download = vi.fn<InboundMessage['attachments'][number]['download']>();
    inbound({ ...followUp('noise'), mentionsBot: false, attachments: [{ kind: 'file', download }] });
    inbound({ ...followUp('another-person'), mentionsBot: false, mentionsOthers: true });
    inbound({ ...followUp('command'), sender: { id: 'ou_owner' }, text: '/new', mentionsBot: false });
    inbound(followUp('g2'));
    await vi.waitFor(() => expect(store.listRuns(session.id).map(run => run.commandId)).toEqual(['g1', 'g2']));
    expect(acknowledge.mock.calls.map(([anchor]) => anchor.messageId)).toEqual(['g1', 'g2']);
    expect(download).not.toHaveBeenCalled();
    expect(sent).toEqual([REPLY.bound]);
  });

  it('keeps sender, question, stop and mention candidates on the active group turn while someone else queues', async () => {
    const { channels, account, store, inbound, bind, useProject, groupMessage, connection, provider, nativeBackends, context, cards, finished, sent } = await boot();
    await bind();
    await useProject();
    provider.meta = { fields: [], card: { mentionOnComplete: true } };
    connection.resolveSenderName = async () => 'Sam';
    connection.resolveChatName = async () => 'Design';
    await channels.updateAccount(account.id, { rules: { groupAccess: 'open' } });
    const root = groupMessage('one', 'ou_alice');
    inbound({ ...root, mentions: [{ id: 'ou_tagged', name: 'Pat' }], time: '2026-01-01T01:02:03Z' });
    await vi.waitFor(() => expect(store.listSessions()).toHaveLength(1));
    const session = store.listSessions()[0]!;
    const follow = { ...groupMessage('two', 'ou_bob'), address: root.address, inThread: true };
    inbound(follow);
    await vi.waitFor(() => expect(store.listRuns(session.id)).toHaveLength(2));
    const [first, second] = store.listRuns(session.id);
    const alice = first!.native!.input.channelMessage!;
    const bob = second!.native!.input.channelMessage!;
    expect(first!.prompt).toBe('one');
    expect(alice).toMatchObject({ chatName: 'Design', senderId: 'ou_alice', senderName: 'Sam', sentAt: '2026-01-01T01:02:03.000Z' });
    expect(bob).toMatchObject({ senderName: 'Sam', senderId: 'ou_bob', initiatorId: 'ou_alice' });
    expect(bob.initiatorRef).not.toBe(alice.senderRef);
    expect(bob.initiatorRef).not.toBe(bob.senderRef);
    expect(bob.senderRef).not.toBe(alice.senderRef);

    const question = { id: 'ask', revision: 'rev', title: '?', kind: 'question' as const, multiple: false, options: [], actions: [] };
    vi.spyOn(nativeBackends, 'status').mockReturnValue({ phase: 'attention', activeTurnId: first!.id, interaction: question });
    seedNativeRun(store, first!.id, ['queued'], { delivery: 'observed', stage: 'executing', nativeTurnId: 't', nativeMessageId: 'p' }, { state: 'running' });
    const service = channels as unknown as { follows: Map<string, unknown>; syncInteraction(follow: unknown, next: unknown): void };
    service.syncInteraction(service.follows.get(session.id), question);
    await vi.waitFor(() => expect(cards[0]?.mentionUserIds).toEqual(['ou_alice']));
    const denied = await context().action({ account: account.id, eventId: 'e1', operator: { id: 'ou_bob' }, ref: cards[0]!.ref, action: 'submit' });
    expect(denied.toast?.text).toBe(REPLY.turnOwnerOnly);
    inbound({ ...follow, messageId: 'other-stop', text: '/stop' });
    await vi.waitFor(() => expect(sent).toContain(REPLY.turnOwnerOnly));

    seedNativeRun(store, first!.id, ['observed'], { stage: 'completed' }, { state: 'completed' });
    await vi.waitFor(() => expect(finished[0]?.mentionUserIds).toEqual(['ou_alice']));
    expect(finished[0]?.inlineMentions).toEqual([
      { id: 'ou_alice', name: 'Sam', ref: alice.senderRef }, { id: 'ou_tagged', name: 'Pat', ref: alice.mentions![0]!.ref },
    ]);
    seedNativeRun(store, second!.id, ['queued'], { delivery: 'failed', stage: 'provider_failed' }, { state: 'failed', error: '409' });
    await vi.waitFor(() => expect(finished[1]?.mentionUserIds).toEqual(['ou_bob']));
    expect(finished[1]?.inlineMentions).toBeUndefined();
  });

  it('uses the group member name for a bound owner, keeping the private binding nickname out of the topic', async () => {
    const { channels, account, store, inbound, useProject, groupMessage, message, connection } = await boot();
    inbound({ ...message('bind', `/bind ${channels.bindCode(account.id).code}`), sender: { id: 'ou_owner', name: 'Private' } });
    await vi.waitFor(() => expect(channels.state().identities[0]?.name).toBe('Private'));
    await useProject();
    connection.resolveSenderName = async () => 'Group name';
    inbound(groupMessage('hello'));
    await vi.waitFor(() => expect(store.listSessions()).toHaveLength(1));
    const run = store.listRuns(store.listSessions()[0]!.id)[0]!;
    expect(run.native!.input.channelMessage).toMatchObject({ senderName: 'Group name', initiatorName: 'Group name' });
  });

  it('issues turn-scoped refs for real participants from the thread, independently of the footer', async () => {
    const { channels, account, store, inbound, bind, useProject, groupMessage, connection, provider, nativeBackends, chat, finished } = await boot();
    await bind();
    await useProject();
    provider.meta = { fields: [], card: { mentionOnComplete: true } };
    await channels.updateAccount(account.id, { rules: { card: { mentionOnComplete: true } } });
    const root = groupMessage('question');
    connection.resolveSenderName = async () => { throw new Error('no permission'); };
    const put = (id: string, threadId: string, user: string, time: string) => chat.messages.set(id, {
      id, threadId, chatId: root.address.chatId, sender: { id: user }, time, markdown: 'message', attachments: [],
    });
    put('question', 'here', 'ou_owner', '2026-01-02T00:00:00Z');
    put('previous', 'here', 'ou_match', '2026-01-01T00:00:00Z');
    put('other', 'elsewhere', 'ou_other', '2026-01-01T00:00:00Z');
    put('later', 'here', 'ou_later', '2026-01-03T00:00:00Z');
    put('catchup', 'here', 'ou_early', '2026-01-01T10:00:00Z');
    chat.threads.set('here', ['catchup']);
    inbound({ ...root, threadId: 'here', inThread: true, time: '2026-01-02T00:00:00Z' });
    await vi.waitFor(() => expect(store.listSessions()).toHaveLength(1));
    const session = store.listSessions()[0]!;
    const run = store.listRuns(session.id)[0]!;
    const message = run.native!.input.channelMessage!;
    expect(message.senderName).not.toContain(root.sender.id);
    vi.spyOn(nativeBackends, 'status').mockReturnValue({ phase: 'busy', activeTurnId: run.id });
    seedNativeRun(store, run.id, ['queued'], { delivery: 'observed', stage: 'executing', nativeTurnId: 't', nativeMessageId: 'p' }, { state: 'running' });
    const read = async (id: string) => (await channels.chatReading.call(session, 'im_message', { message: id })).content[0];
    for (const id of ['other', 'later']) expect(JSON.stringify(await read(id))).not.toContain('ref=');
    const previous = JSON.stringify(await read('previous'));
    const ref = previous.match(/ref=([a-f0-9]+)/)?.[1];
    expect(ref).toBeTruthy();
    expect(previous).not.toContain('ou_match');
    const nested = chat.messages.get('other')!;
    put('bot', 'here', 'ou_bot', '2026-01-01T00:00:00Z');
    put('gone', 'here', 'ou_deleted', '2026-01-01T00:00:00Z');
    chat.messages.get('bot')!.sender.bot = true;
    chat.messages.get('gone')!.deleted = true;
    chat.messages.get('previous')!.children = [{ ...nested, threadId: 'here' }];
    chat.threads.set('here', ['later', 'bot', 'gone', 'previous']);
    const page = await channels.chatReading.call(session, 'im_history', { thread: 'here' });
    expect(JSON.stringify(page).match(/ref=[a-f0-9]+/g)).toEqual([`ref=${ref}`]);
    seedNativeRun(store, run.id, ['observed'], { stage: 'completed' }, { state: 'completed' });
    await vi.waitFor(() => expect(finished[0]?.mentionUserIds).toEqual(['ou_owner']));
    expect(finished[0]?.inlineMentions?.map(person => person.id)).toEqual(['ou_owner', 'ou_early', 'ou_match']);
    expect(finished[0]?.inlineMentions?.at(-1)?.ref).toBe(ref);
    expect(run.prompt).toContain(`ref=${finished[0]?.inlineMentions?.[1]?.ref}`);
    expect(JSON.stringify(await read('previous'))).not.toContain('ref=');
  });

  it.each(['topic', 'chat'] as const)('admits unmentioned messages only in a bound topic with known mentions in %s session mode', async sessions => {
    const { channels, account, store, inbound, bind, useProject, groupMessage, sent, acknowledge } = await boot();
    await bind();
    await useProject();
    await channels.updateAccount(account.id, { rules: { sessions } });

    const root = groupMessage('g1');
    inbound(root);
    await vi.waitFor(() => expect(store.listSessions()).toHaveLength(1));
    const session = store.listSessions()[0]!;
    const key = `${account.id}:${root.address.chatId}`;
    channels.patchChat(key, { rules: { trigger: 'topic' } });

    const followUp = (id: string): InboundMessage => ({
      ...groupMessage(id), address: { ...root.address, threadKey: 'topic1', aliases: ['g1'] },
      mentionsBot: false, inThread: true, anchor: { messageId: id, inThread: true }, threadId: 'topic1',
    });
    const bindings = store.getSetting('channels:conversations', {});
    inbound({ ...groupMessage('top-level'), mentionsBot: false });
    inbound({ ...followUp('new-topic'), address: { ...root.address, threadKey: 'topic2' }, threadId: 'topic2' });
    inbound({ ...followUp('mentions-other'), mentionsOthers: true });
    inbound({ ...followUp('unknown-mentions'), mentionsOthers: undefined });
    expect(store.getSetting('channels:conversations', {})).toEqual(bindings);

    inbound(followUp('g2'));
    await vi.waitFor(() => expect(store.listRuns(session.id).map(run => run.commandId)).toEqual(['g1', 'g2']));
    expect(store.listSessions()).toHaveLength(1);
    expect(acknowledge.mock.calls.map(([anchor]) => anchor.messageId)).toEqual(['g1', 'g2']);
    expect(sent).toEqual([REPLY.bound]);
  });

  it('lets a stranger ask under request access, sends the held message once on approval, and keeps approvals from a guest', async () => {
    const { channels, store, account, inbound, bind, message, panels, cards, context, nativeBackends, useProject } = await boot();
    await bind();
    await useProject();
    await channels.updateAccount(account.id, { rules: { access: 'request' } });
    // The owner is known by a private chat, which is where the card goes.
    inbound(message('m1', 'hi'));
    await vi.waitFor(() => expect(store.listSessions()).toHaveLength(1));
    const guestMessage = (id: string) => ({ ...message(id, 'can I?', 'ou_guest'), address: { account: account.id, chatId: 'oc_2', chatType: 'p2p' as const, threadKey: id } });
    inbound(guestMessage('g1'));
    await vi.waitFor(() => expect(panels.filter(view => view.kind === 'access-request')).toHaveLength(1));
    inbound(guestMessage('g2'));
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(channels.state().requests).toEqual([expect.objectContaining({ userId: 'ou_guest', preview: 'can I?' })]);
    expect(store.listSessions()).toHaveLength(1);
    const card = panels.find(view => view.kind === 'access-request') as AccessRequestView;

    const press = (operator: string, eventId: string) => context().action({ account: account.id, eventId, operator: { id: operator }, ref: card.ref, action: 'approve-chat' });
    expect((await press('ou_guest', 'e1')).toast?.tone).toBe('error');
    expect(store.listSessions()).toHaveLength(1);
    expect((await press('ou_owner', 'e2')).redraw).toMatchObject({ kind: 'access-request', closed: { outcome: 'approved' } });
    await vi.waitFor(() => expect(store.listSessions()).toHaveLength(2), { timeout: 5_000 });
    expect((await press('ou_owner', 'e3')).toast?.tone).toBe('info');
    const guestSession = store.listSessions().find(session => store.listRuns(session.id).some(run => run.commandId === 'g1'))!;
    expect(store.listRuns(guestSession.id).map(run => run.commandId)).toEqual(['g1']);
    expect(channels.state()).toMatchObject({ requests: [], grants: [expect.objectContaining({ userId: 'ou_guest', scope: 'chat' })] });

    // A guest may answer a question, but not approve a permission.
    let current = { id: 'q1', revision: 'r1', kind: 'permission', multiple: false, options: [], actions: [] } as never;
    vi.spyOn(nativeBackends, 'status').mockImplementation(() => ({ interaction: current }) as never);
    const service = channels as unknown as { follows: Map<string, unknown>; syncInteraction(follow: unknown, next: unknown): void };
    await vi.waitFor(() => expect(service.follows.get(guestSession.id)).toBeDefined());
    service.syncInteraction(service.follows.get(guestSession.id), current);
    await vi.waitFor(() => expect(cards).toHaveLength(1));
    const answer = (operator: string, eventId: string, ref: string) => context().action({ account: account.id, eventId, operator: { id: operator }, ref, action: 'submit' });
    expect((await answer('ou_guest', 'e4', cards[0]!.ref)).toast?.text).toBe('只有绑定的人能审批');
    current = { ...(current as object), id: 'q2', revision: 'r2', kind: 'question' } as never;
    service.syncInteraction(service.follows.get(guestSession.id), current);
    await vi.waitFor(() => expect(cards.length).toBeGreaterThan(1));
    expect((await answer('ou_guest', 'e5', cards.at(-1)!.ref)).toast?.text).not.toBe('只有绑定的人能审批');
    expect((await answer('ou_guest', 'e6', card.ref)).toast?.tone).toBe('error');
  });

  it('applies a /model press to the session with the shared selection, and refuses an unbound operator', async () => {
    const { store, account, inbound, bind, message, panels, context, nativeBackends, useProject } = await boot();
    await bind();
    await useProject();
    inbound(message('m1', 'hello'));
    await vi.waitFor(() => expect(store.listSessions()).toHaveLength(1), { timeout: 5_000 });
    const effort = { id: 'effort', name: 'Effort', category: 'thought_level', type: 'select' as const, currentValue: 'low', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] };
    const models = [{ value: 'opus', name: 'Opus', configOptions: [effort] }, { value: 'haiku', name: 'Haiku', configOptions: [] }];
    vi.spyOn(nativeBackends.catalog, 'entry').mockResolvedValue({ backendId: 'cursor', label: 'Cursor', available: true, models, profiles: [], capabilities: {} } as never);
    vi.spyOn(nativeBackends, 'capabilities').mockResolvedValue({ supportsModelSelection: true } as never);
    const configure = vi.spyOn(nativeBackends, 'configure').mockImplementation(async session => session);
    const sessionId = store.listSessions()[0]!.id;
    store.updateSession(sessionId, { model: 'opus[effort=low]' });

    inbound({ ...message('m2', '/model'), address: { account: account.id, chatId: 'oc_1', chatType: 'p2p', threadKey: 'm1' } });
    await vi.waitFor(() => expect(panels).toHaveLength(1));
    const card = panels[0] as ModelPickerView;
    expect(card).toMatchObject({ kind: 'model-picker', scope: 'session', modelId: 'opus', summary: 'Opus · low' });

    const press = (operator: string, eventId: string) => context().action({ account: account.id, eventId, operator: { id: operator }, ref: card.ref, action: 'param:effort', selectedIds: ['high'] });
    expect((await press('ou_stranger', 'e2')).toast?.tone).toBe('error');
    expect(configure).not.toHaveBeenCalled();
    const reply = await press('ou_owner', 'e3');
    expect(reply.redraw).toMatchObject({ summary: 'Opus · high' });
    await vi.waitFor(() => expect(configure).toHaveBeenCalledWith(expect.objectContaining({ id: sessionId }), { model: 'opus[effort=high]' }));
  });

  it('routes a member by channel session rules in a private chat, and opens a public, projectless one for it in a group', async () => {
    const { channels, store, team, account, inbound, bind, message, sent } = await boot();
    const member = await team.create({ name: '个人助理', scope: { kind: 'global' } }, { commit: false });
    await bind();
    await channels.updateAccount(account.id, { rules: { handler: { kind: 'member', memberId: member.id }, sessions: 'chat' } });
    inbound(message('m1', 'hello'));
    // Its agent is chosen from the catalog, which a first read probes.
    await vi.waitFor(() => expect(store.listSessions().filter(session => session.agentMemberId === member.id)).toHaveLength(1), { timeout: 15_000 });
    const main = store.listSessions()[0]!;
    expect(main.origin?.channel?.audience).toBeUndefined();
    // With sessions: 'chat', another topic of the same chat continues the same conversation.
    inbound({ ...message('m2', 'again'), address: { account: account.id, chatId: 'oc_1', chatType: 'p2p', threadKey: 't2' } });
    await vi.waitFor(() => expect(store.listRuns(main.id).map(run => run.commandId)).toEqual(['m1', 'm2']));
    expect(store.listSessions()).toHaveLength(1);

    // In a group the member sees no private context: a conversation of its own, in a fresh task workspace.
    inbound({ ...message('g1', 'hi', 'ou_owner', 'group'), address: { account: account.id, chatId: 'oc_group', chatType: 'group', threadKey: 'g1' } });
    await vi.waitFor(() => expect(store.listSessions()).toHaveLength(2), { timeout: 15_000 });
    const pub = store.listSessions().find(session => session.id !== main.id)!;
    expect(pub.origin).toMatchObject({ kind: 'channel', channel: { audience: 'public', chatId: 'oc_group' } });
    expect(pub.agentMemberId).toBe(member.id);
    expect(store.getProject(pub.projectId).system).toBe('task-workspace');
    expect(sent).toEqual(['已绑定']);
  });

  it('reads the project, flat and model a chat stored before rules as its overrides', async () => {
    const { channels, store, team, project, account } = await boot();
    const member = await team.create({ name: '个人助理', scope: { kind: 'global' } }, { commit: false });
    const assistant = store.getProject(member.projectId);
    const at = new Date().toISOString();
    const chat = (chatId: string, extra: object) => [`${account.id}:${chatId}`, { key: `${account.id}:${chatId}`, account: account.id, chatId, chatType: 'p2p', updatedAt: at, ...extra }];
    store.setSetting('channels:chats', Object.fromEntries([
      chat('a', { projectId: project.id, flat: true }),
      chat('b', { projectId: assistant.id }),
      chat('c', {}),
    ]));
    store.setSetting('channels:chat-models', { [`${account.id}:c`]: { backendId: 'claude', model: 'opus' } });
    const chats = Object.fromEntries(channels.state().chats.map(item => [item.chatId, item]));
    expect(chats.a).toMatchObject({ projectId: project.id, flat: true, rules: { projectId: project.id, sessions: 'chat' } });
    expect(chats.b!.rules).toEqual({ handler: { kind: 'member', memberId: expect.any(String) } });
    expect(chats.c!.rules).toEqual({ handler: { kind: 'agent', backendId: 'claude', model: 'opus' } });
    // Old clients still save through projectId and flat.
    expect(channels.patchChat(`${account.id}:c`, { projectId: project.id, flat: true }).rules).toMatchObject({ projectId: project.id, sessions: 'chat' });
  });

  it('keeps one session for two quick messages, and turns away a press from a superseded question card', async () => {
    const { channels, store, account, inbound, bind, message, cards, context, useProject } = await boot();
    await bind();
    await useProject();
    inbound(message('m1', 'hello'));
    await vi.waitFor(() => expect(store.listSessions()).toHaveLength(1));

    const topic = (id: string) => ({ ...message(id, id), address: { account: account.id, chatId: 'oc_1', chatType: 'p2p' as const, threadKey: 't2' } });
    inbound(topic('m2'));
    inbound(topic('m3'));
    await vi.waitFor(() => expect(store.listSessions()).toHaveLength(2));
    await vi.waitFor(() => expect(store.listRuns(store.listSessions().find(item => item.origin?.kind === 'channel' && store.listRuns(item.id).some(run => run.commandId === 'm2'))!.id)).toHaveLength(2));
    expect(store.listSessions()).toHaveLength(2);

    const interaction = (revision: string) => ({ id: 'q1', revision, multiple: false, questions: [], options: [] }) as never;
    let current = interaction('r1');
    const deps = (channels as unknown as { deps: { nativeBackends: { status: (id: string) => unknown } } }).deps;
    vi.spyOn(deps.nativeBackends, 'status').mockImplementation(() => ({ interaction: current }));
    const service = channels as unknown as { follows: Map<string, unknown>; syncInteraction(follow: unknown, next: unknown): void };
    await vi.waitFor(() => expect(service.follows.size).toBeGreaterThan(0));
    const sessionId = [...service.follows.keys()][0]!;
    service.syncInteraction(service.follows.get(sessionId), current);
    await vi.waitFor(() => expect(cards).toHaveLength(1));
    current = interaction('r2');
    service.syncInteraction(service.follows.get(sessionId), current);
    await vi.waitFor(() => expect(cards).toHaveLength(2));
    expect(cards[1]!.ref).not.toBe(cards[0]!.ref);
    const stale = await context().action({ account: account.id, eventId: 'e2', operator: { id: 'ou_owner' }, ref: cards[0]!.ref, action: 'submit' });
    expect(stale.toast?.text).toBe('已在其他端处理');
  });

  it('creates a bot from a scan with its secret kept private, binds the scanner, and updates rather than duplicates on the same app', async () => {
    const { channels, registrations } = await boot();
    const run = async (result: ProviderRegistration) => {
      registrations.push(result);
      const started = await channels.startRegistration({ kind: 'feishu' });
      expect(started.qr).toContain('<svg');
      await vi.waitFor(() => expect(channels.registration(started.id).state).toBe('done'));
      return channels.registration(started.id).accountId!;
    };
    const id = await run({ appId: 'cli_scan', appSecret: 'scan-secret', domain: 'feishu', userId: 'ou_scanner' });
    const account = channels.state().accounts.find(item => item.id === id)!;
    expect(account).toMatchObject({ appId: 'cli_scan', secretSet: true, enabled: true });
    expect(JSON.stringify(channels.state())).not.toContain('scan-secret');
    expect(channels.state().identities).toEqual([expect.objectContaining({ account: id, userId: 'ou_scanner' })]);

    expect(await run({ appId: 'cli_scan', appSecret: 'rotated', domain: 'lark', userId: 'ou_scanner' })).toBe(id);
    const state = channels.state();
    expect(state.accounts.filter(item => item.appId === 'cli_scan')).toHaveLength(1);
    expect(state.accounts.find(item => item.id === id)!.domain).toBe('lark');
    expect(state.identities.filter(item => item.account === id)).toHaveLength(1);
  });

  it('merges a card-only patch into the bot without reconnecting it, and rejects a non-boolean', async () => {
    const { channels, account, provider } = await boot();
    const connect = vi.spyOn(provider, 'connect');
    const id = account.id;
    expect(channels.state().accounts[0]!.card).toEqual({ mentionOnComplete: true, header: true, process: true, stopButton: true, footer: { model: true, changes: true, context: true, elapsed: true } });
    const info = await channels.updateAccount(id, { card: { mentionOnComplete: false, process: false, footer: { context: false } } });
    expect(info.card).toEqual({ mentionOnComplete: false, header: true, process: false, stopButton: true, footer: { model: true, changes: true, context: false, elapsed: true } });
    expect(connect).not.toHaveBeenCalled();
    await expect(channels.updateAccount(id, { card: { header: 'no' as unknown as boolean } })).rejects.toThrow();
  });

  it('connects a token-only channel using declared fields without leaking secrets or requiring Feishu fields', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'riffet-channels-generic-'));
    const seen: Array<{ config: Record<string, string>; secrets: Record<string, string> }> = [];
    const tokenProvider: ChannelProvider = {
      kind: 'riffet.channel-telegram/telegram',
      title: { 'zh-Hans': 'Telegram', en: 'Telegram' },
      capabilities: { edit: true, actions: 'buttons', threads: true },
      meta: {
        fields: [
          { key: 'botToken', label: { en: 'Bot Token' }, kind: 'secret', required: true, mono: true },
          { key: 'proxy', label: { en: 'Proxy' }, kind: 'text', mono: true },
        ],
        card: { header: true, stopButton: true, footer: true },
      },
      connect: async account => {
        seen.push({ config: account.config, secrets: account.secrets });
        return {
          botName: 'RiffetBot',
          identity: { label: { en: 'Username' }, value: '@riffet_bot' },
          links: { open: 'https://t.me/riffet_bot' },
          openTurn: async () => ({ update: () => undefined, finish: async () => undefined, state: () => ({ kind: 'riffet.channel-telegram/telegram', data: {} }) }),
          resumeTurn: async () => undefined,
          showInteraction: async () => ({ messageId: 'i' }),
          updateInteraction: async () => undefined,
          showProjectPicker: async () => ({ messageId: 'p' }),
          showPanel: async () => ({ messageId: 'panel' }),
          updatePanel: async () => undefined,
          send: async () => ({ messageId: 's' }),
          acknowledge: async () => undefined,
          close: async () => undefined,
        };
      },
    };
    const { app, channels } = await createApp({ stateDir, auth: false, cliPath: '/nonexistent/cursor-agent', channelProviders: [tokenProvider] });
    cleanups.push(async () => { await app.close(); await rm(stateDir, { recursive: true, force: true }); });

    await expect(channels.createAccount({ kind: 'riffet.channel-telegram/telegram', config: {}, secrets: {} })).rejects.toThrow(/botToken/);
    const created = await channels.createAccount({ kind: 'riffet.channel-telegram/telegram', config: { proxy: 'http://127.0.0.1:7890' }, secrets: { botToken: '123:secret-token' } });
    await channels.connected(created.id);

    expect(seen).toEqual([{ config: { proxy: 'http://127.0.0.1:7890' }, secrets: { botToken: '123:secret-token' } }]);
    const state = channels.state();
    expect(JSON.stringify(state)).not.toContain('123:secret-token');
    expect(state.providers[0]).toMatchObject({ id: 'riffet.channel-telegram/telegram', register: false, card: { header: true, stopButton: true, footer: true } });
    expect(state.accounts[0]).toMatchObject({ botName: 'RiffetBot', identity: { value: '@riffet_bot' }, links: { open: 'https://t.me/riffet_bot' }, secretSet: true });
    // Platforms without `hints.manualSetupStep` never ask for Feishu's long-connection console step.
    expect((await channels.health(created.id)).needsLongConnection).toBeUndefined();

    // Updating only non-secret config keeps the stored botToken intact.
    await channels.updateAccount(created.id, { config: { proxy: '' } });
    await channels.connected(created.id);
    expect(seen[1]).toEqual({ config: {}, secrets: { botToken: '123:secret-token' } });
  });

  it('supports secretless self-authenticated channels with defaultProjectId, chatName sync, actions:none fallback and mirrorOtherClients:false', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'riffet-channels-proxy-'));
    const projectDir = await mkdtemp(join(tmpdir(), 'riffet-channels-proxy-project-'));
    const sent: string[] = [];
    const openedTurns: Array<{ runId: string; source: string }> = [];
    const pickers: ProjectPickerView[] = [];
    let ctx!: ChannelContext;
    const connectSpy = vi.fn(async (_account, context: ChannelContext): Promise<ChannelConnection> => {
      ctx = context;
      return {
        botName: 'Local Proxy',
        ownerIdentity: { id: 'ou_self', name: 'Owner' },
        openTurn: async (_address, view) => {
          openedTurns.push({ runId: view.runId, source: view.source });
          return { update: () => undefined, finish: async () => undefined, state: () => ({ kind: 'demo.proxy/proxy', data: {} }) };
        },
        resumeTurn: async () => undefined,
        showInteraction: async () => ({ messageId: 'i' }),
        updateInteraction: async () => undefined,
        showProjectPicker: async (_address, view) => { pickers.push(view); return { messageId: 'p' }; },
        showPanel: async () => ({ messageId: 'panel' }),
        updatePanel: async () => undefined,
        send: async (_address, text) => { sent.push(text); return { messageId: 's' }; },
        acknowledge: async () => undefined,
        close: async () => undefined,
      };
    });
    const proxyProvider: ChannelProvider = {
      kind: 'demo.proxy/proxy',
      title: { 'zh-Hans': '本地代理', en: 'Local Proxy' },
      capabilities: { edit: false, actions: 'none', threads: true, mirrorOtherClients: false },
      meta: { fields: [] },
      connect: connectSpy,
    };
    const { app, channels, store, dispatch, nativeBackends, team } = await createApp({ stateDir, auth: false, cliPath: '/nonexistent/cursor-agent', channelProviders: [proxyProvider] });
    cleanups.push(async () => { await app.close(); await rm(stateDir, { recursive: true, force: true }); await rm(projectDir, { recursive: true, force: true }); });
    vi.spyOn(dispatch, 'kick').mockImplementation(() => undefined);
    vi.spyOn(nativeBackends, 'assertAvailable').mockImplementation(() => undefined);
    vi.spyOn(nativeBackends.catalog, 'availableBackendIds').mockResolvedValue(['claude']);
    const project = store.createProject(projectDir, 'workspace');
    const member = await team.create({ name: '个人助理', scope: { kind: 'global' } }, { commit: false });
    const assistant = store.getProject(member.projectId);

    // Secretless channel connects without any secret fields and auto-binds `ownerIdentity`.
    const account = await channels.createAccount({ kind: 'demo.proxy/proxy', enabled: true });
    await channels.connected(account.id);
    expect(channels.state().accounts[0]!.status.state).toBe('connected');
    expect(channels.state().identities).toEqual([expect.objectContaining({ account: account.id, userId: 'ou_self', name: 'Owner' })]);

    // Without a default project, an `actions: 'none'` channel replies with plain text instead of hanging on a picker card.
    ctx.inbound({
      account: account.id, messageId: 'm0', sender: { id: 'ou_self' }, text: 'hello', attachments: [], mentionsBot: true, inThread: false,
      address: { account: account.id, chatId: 'oc_team', chatType: 'group', chatName: 'Core Team', threadKey: 'm0' },
      anchor: { messageId: 'm0', inThread: true },
    });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(pickers).toHaveLength(0);
    expect(channels.state().chats).toEqual([expect.objectContaining({ chatId: 'oc_team', name: 'Core Team' })]);

    // System projects are refused as account-level defaultProjectId; setting a normal project updates without reconnecting.
    await expect(channels.updateAccount(account.id, { defaultProjectId: assistant.id })).rejects.toThrow();
    const updated = await channels.updateAccount(account.id, { defaultProjectId: project.id });
    expect(updated.defaultProjectId).toBe(project.id);
    expect(updated.rules.projectId).toBe(project.id);
    expect(connectSpy).toHaveBeenCalledTimes(1);

    // The message held above goes now, then a new one routes straight to the account's project.
    await vi.waitFor(() => expect(store.listSessions()).toHaveLength(1), { timeout: 5_000 });
    ctx.inbound({
      account: account.id, messageId: 'm1', sender: { id: 'ou_self' }, text: 'summarize thread', attachments: [], mentionsBot: true, inThread: false,
      address: { account: account.id, chatId: 'oc_team', chatType: 'group', chatName: 'Core Team', threadKey: 'm1' },
      anchor: { messageId: 'm1', inThread: true },
    });
    await vi.waitFor(() => expect(store.listSessions()).toHaveLength(2), { timeout: 5_000 });
    const session = store.listSessions().find(item => store.listRuns(item.id).some(run => run.commandId === 'm1'))!;
    expect(session.projectId).toBe(project.id);
    await vi.waitFor(() => expect(openedTurns).toHaveLength(2));
    expect(openedTurns[1]!.source).toBe('channel');

    // A follow-up turn started from another client is never mirrored back to this IM channel.
    store.acceptNativeRun(session.id, 'web-cmd-1', { text: 'private follow-up from web', attachmentIds: [], context: [] }, { model: session.model, mode: session.mode, approval: session.approval });
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(openedTurns).toHaveLength(2);
  });

  it('brings a quote and the unseen thread messages along, and reads back nothing outside the bound chat', async () => {
    const { channels, store, inbound, bind, message, useProject, chat } = await boot();
    await bind();
    await useProject();
    // Sent in this order, a second apart.
    const order = ['q1', 'h1', 'b1', 'm1', 'h2', 'm2', 'x1', 'v1'];
    const at = (id: string) => new Date(Date.parse('2026-12-01T00:00:00Z') + order.indexOf(id) * 1000).toISOString();
    const put = (id: string, text: string, chatId = 'oc_1', sender: ChannelMessage['sender'] = { id: 'ou_someone', name: 'Someone' }) =>
      chat.messages.set(id, { id, chatId, time: at(id), sender, markdown: text, attachments: [] });
    put('q1', 'the quoted words');
    put('h1', 'said before the bot was asked');
    put('b1', 'the bot itself', 'oc_1', { id: 'ou_bot', self: true });
    put('h2', 'said between two turns');
    put('x1', 'another chat', 'oc_2');
    const inThread = (id: string, text: string, extra: Partial<InboundMessage> = {}): InboundMessage => ({
      ...message(id, text), address: { account: '', chatId: 'oc_1', chatType: 'p2p', threadKey: 'root' }, threadId: 't1', inThread: true, time: at(id), ...extra,
    });

    chat.threads.set('t1', ['m1', 'b1', 'h1']);
    put('m1', 'look at this');
    inbound(inThread('m1', 'look at this', { replyTo: 'q1' }));
    await vi.waitFor(() => expect(store.listSessions()).toHaveLength(1), { timeout: 5_000 });
    const session = store.listSessions()[0]!;
    const first = store.listRuns(session.id)[0]!.prompt;
    expect(first).toContain('the quoted words');
    expect(first).toContain('said before the bot was asked');
    expect(first).not.toContain('the bot itself');

    // The next turn gets only what came after the message the conversation last took in, by its time even
    // when that message is not in the page read (it was in another thread or chat).
    chat.threads.set('t1', ['m2', 'h2', 'b1', 'h1']);
    put('m2', 'and now');
    inbound(inThread('m2', 'and now'));
    await vi.waitFor(() => expect(store.listRuns(session.id)).toHaveLength(2));
    const second = store.listRuns(session.id)[1]!.prompt;
    expect(second).toContain('said between two turns');
    expect(second).not.toContain('said before the bot was asked');

    // The tools read the bound chat and no other, whatever id they are given.
    expect(channels.chatReading.allowed(session)).toBe(true);
    expect(channels.chatReading.allowed({ ...session, id: 'not-bound' })).toBe(false);
    await expect(channels.chatReading.call(session, 'im_message', { message: 'x1' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    chat.threads.set('t2', ['x1']);
    await expect(channels.chatReading.call(session, 'im_history', { thread: 't2' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const read = await channels.chatReading.call(session, 'im_message', { message: 'h2' });
    expect(read.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('said between two turns') });
    // Claude Code gives the model only `structuredContent` when a result has one; the transcript must be all there is.
    expect(read.structuredContent).toBeUndefined();
    expect((await channels.chatReading.call(session, 'im_history', {})).structuredContent).toBeUndefined();
    // A video in a message is saved for the Agent to open; the result names where.
    const video = { kind: 'file' as const, name: 'clip.mp4', download: async () => ({ data: Buffer.from('mp4'), mimeType: 'video/mp4', name: 'clip.mp4' }) };
    chat.messages.set('v1', { ...chat.messages.get('h2')!, id: 'v1', markdown: '[视频 clip.mp4]', attachments: [video] });
    const withVideo = await channels.chatReading.call(session, 'im_message', { message: 'v1' });
    const path = /\(Attachments: (\S+clip\.mp4)\)/.exec((withVideo.content[0] as { text: string }).text)?.[1];
    expect(path && (await readFile(path, 'utf8'))).toBe('mp4');
    expect(chat.reads.every(entry => entry.startsWith('oc_1/'))).toBe(true);
  });

  it('collects private-chat bind candidates only while unbound and confirms once without replaying', async () => {
    const { channels, store, account, inbound, message, sent, useProject } = await boot();
    await useProject();

    // Group messages and bot messages never become bind candidates.
    await channels.updateAccount(account.id, { rules: { trigger: 'all' } });
    inbound({ ...message('g0', 'hi everyone', 'ou_group_user', 'group'), mentionsBot: false });
    inbound(message('g1', 'hi group', 'ou_group_user', 'group'));
    inbound(message('g1', 'hi group', 'ou_group_user', 'group'));
    inbound({ ...message('b1', 'hi bot', 'ou_bot'), sender: { id: 'ou_bot', bot: true } });
    await vi.waitFor(() => expect(sent).toEqual([REPLY.accessDenied]));
    expect(channels.state().bindCandidates).toEqual([]);

    // Private messages from unbound senders create candidates; repeat messages from the same sender update in place.
    inbound(message('p1', 'first hi', 'ou_me'));
    await vi.waitFor(() => expect(channels.state().bindCandidates).toHaveLength(1));
    const firstId = channels.state().bindCandidates![0]!.id;
    inbound(message('p2', 'second hi', 'ou_me'));
    await vi.waitFor(() => expect(channels.state().bindCandidates?.[0]?.preview).toBe('second hi'));
    expect(channels.state().bindCandidates).toHaveLength(1);
    expect(channels.state().bindCandidates![0]!.id).toBe(firstId);

    // Another sender creates a separate candidate; dismissing removes only that one without binding.
    inbound({ ...message('p3', 'stranger ping', 'ou_other'), address: { account: account.id, chatId: 'oc_2', chatType: 'p2p', threadKey: 'p3' } });
    await vi.waitFor(() => expect(channels.state().bindCandidates).toHaveLength(2));
    const other = channels.state().bindCandidates!.find(item => item.userId === 'ou_other')!;
    channels.decideBindCandidate(other.id, { decision: 'dismiss' });
    expect(channels.state().bindCandidates?.map(item => item.userId)).toEqual(['ou_me']);
    expect(channels.state().identities).toHaveLength(0);

    // Confirming binds the sender, records the p2p chat, replies bound without starting a turn, and clears candidates.
    sent.length = 0;
    channels.decideBindCandidate(firstId, { decision: 'confirm' });
    expect(channels.state().identities).toEqual([expect.objectContaining({ account: account.id, userId: 'ou_me' })]);
    expect(channels.state().chats).toEqual([expect.objectContaining({ account: account.id, chatId: 'oc_1', peerId: 'ou_me' })]);
    expect(channels.state().bindCandidates).toEqual([]);
    await vi.waitFor(() => expect(sent).toEqual(['已绑定']));
    expect(store.listSessions()).toHaveLength(0);

    // Confirming the same candidate a second time is rejected.
    expect(() => channels.decideBindCandidate(firstId, { decision: 'confirm' })).toThrow(/expired|handled/i);

    // Once at least one identity is bound, private messages from other strangers never create bind candidates.
    inbound({ ...message('p4', 'later stranger', 'ou_stranger_2'), address: { account: account.id, chatId: 'oc_3', chatType: 'p2p', threadKey: 'p4' } });
    await vi.waitFor(() => expect(sent).toEqual(['已绑定', REPLY.accessDenied]));
    expect(channels.state().requests).toEqual([]);
    expect(channels.state().bindCandidates).toEqual([]);
    expect(store.listSessions()).toHaveLength(0);
  });

  it('holds trailing unphased assistant text while COT is active, promotes earlier ones to narration, and streams explicit final_answer', () => {
    const session = { id: 's1', projectId: 'p1', title: 'demo', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' } as never;
    const runOf = (state: 'running' | 'completed') => ({ id: 'r1', sessionId: 's1', state, prompt: 'hi', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:05Z' }) as never;
    const running = runOf('running');
    const completed = runOf('completed');
    const card = { header: true, process: true, stopButton: true, footer: { model: true, changes: true, context: true, elapsed: true } };
    const assistant = (key: string, text: string, phase?: 'commentary' | 'final_answer') => ({ key, turn: 1, kind: 'assistant', text, ...(phase ? { phase } : {}) }) as never;
    const tool = (key: string) => ({ key, turn: 1, kind: 'tool', event: { data: { kind: 'read', title: 'Read a.ts', status: 'completed' } } }) as never;

    // Mid-turn unphased trailing assistant text is held so no premature answer card opens.
    const held = projectTurn({ session, run: running, rows: [assistant('a1', '先看下文档')], source: 'channel', card });
    expect(held.answer).toBe('');
    expect(held.steps).toEqual([]);

    // Once a tool follows it, that unphased row becomes narration in COT; the next trailing row is held.
    const mid = projectTurn({ session, run: running, rows: [assistant('a1', '先看下文档'), tool('t1'), assistant('a2', '最终答案')], source: 'channel', card });
    expect(mid.answer).toBe('');
    expect(mid.steps.map(step => [step.kind, step.text])).toEqual([['narration', '先看下文档'], ['tool', '']]);

    // At turn end, the trailing row becomes the final answer without duplicating in steps.
    const done = projectTurn({ session, run: completed, rows: [assistant('a1', '先看下文档'), tool('t1'), assistant('a2', '最终答案')], source: 'channel', card });
    expect(done.answer).toBe('最终答案');
    expect(done.steps.map(step => [step.kind, step.text])).toEqual([['narration', '先看下文档'], ['tool', '']]);

    // An explicit final_answer streams immediately even while running.
    const explicit = projectTurn({ session, run: running, rows: [assistant('a1', '先看下文档'), tool('t1'), assistant('a2', '流式正文', 'final_answer')], source: 'channel', card });
    expect(explicit.answer).toBe('流式正文');
    expect(explicit.steps.map(step => step.kind)).toEqual(['narration', 'tool']);

    // Subagent tool rows enrich both the COT step output and TurnView.subagents from lane metadata + child tools.
    const subRow = {
      key: 'sub1', turn: 1, kind: 'tool',
      event: { data: { kind: 'agent', title: 'Agent', status: 'completed' }, createdAt: '2026-01-01T00:00:00Z', lastAt: '2026-01-01T00:00:14Z' },
      subagent: {
        lane: 'sub:sub1', agentId: 'ag-1', running: false, title: 'Inspect workspace', subagentType: 'explore', model: 'gemini-4-neon',
        rows: 5, status: 'completed', startedAt: '2026-01-01T00:00:00Z', endedAt: '2026-01-01T00:00:14Z',
        changes: [{ path: 'a.ts', added: 10, removed: 2, created: false }],
      },
    } as never;
    const childTools = [
      { key: 'c1', turn: 1, kind: 'tool', event: { data: { kind: 'read', title: 'Read AGENTS.md', status: 'completed' } } } as never,
      { key: 'c2', turn: 1, kind: 'tool', event: { data: { kind: 'search', title: 'Search SKILL.md', status: 'completed' } } } as never,
    ];
    const withSub = projectTurn({ session, run: completed, rows: [subRow, assistant('a3', 'done')], subagentRows: new Map([['sub1', { rows: childTools, truncated: false }]]), source: 'channel', card });
    expect(withSub.subagents).toEqual([expect.objectContaining({
      id: 'ag-1', title: 'Inspect workspace', type: 'explore', model: 'gemini-4-neon', state: 'done', steps: 2, elapsedMs: 14_000,
      changes: { added: 10, removed: 2 }, recentTools: ['Read · AGENTS.md', 'Search · SKILL.md'],
    })]);
    expect(withSub.steps[0]).toMatchObject({
      kind: 'tool', toolName: 'Agent', toolIcon: 'task', title: 'Agent · explore · Inspect workspace',
      output: expect.stringContaining('gemini-4-neon · 2 步 · 14s · +10 −2'),
    });

    // A trailing thought after the final assistant row never demotes the final answer into narration.
    const trailingThought = { key: 'th1', turn: 1, kind: 'thought', text: 'trailing', channel: 'thinking' } as never;
    const withThought = projectTurn({ session, run: completed, rows: [assistant('a1', '最终答复'), trailingThought], source: 'channel', card });
    expect(withThought.answer).toBe('最终答复');
    expect(withThought.steps.some(step => step.kind === 'narration')).toBe(false);
  });

  it('routes prefixes to separate session slots, continues active session on unprefixed follow-ups, and resets via /new', async () => {
    const { store, project, team, channels, account, inbound, bind, message } = await boot();
    const opsMember = await team.create({
      name: '主机管家',
      description: 'Host steward',
      scope: { kind: 'project', projectIds: [project.id] },
      target: { backendId: 'claude' },
    });
    await channels.updateAccount(account.id, {
      rules: {
        projectId: project.id,
        handler: { kind: 'agent', backendId: 'claude' },
        sessions: 'chat',
        routes: [
          { prefix: '/dev', handler: { kind: 'agent', backendId: 'codex' } },
          { prefix: '/ops', handler: { kind: 'member', memberId: opsMember.id } },
        ],
      },
    });
    await bind();
    const addr = { account: account.id, chatId: 'oc_route', chatType: 'p2p' as const, threadKey: 'root' };
    const p2p = (id: string, text: string) => ({ ...message(id, text, 'ou_owner'), address: addr });

    // 1. /dev opens a codex session and becomes active.
    inbound(p2p('m1', '/dev 查这个 bug'));
    await vi.waitFor(() => expect(store.listSessions()).toHaveLength(1));
    const devSession = store.listSessions()[0]!;
    expect(devSession.backendId).toBe('codex');
    expect(store.listRuns(devSession.id)[0]?.prompt).toBe('查这个 bug');

    // 2. Unprefixed follow-up continues the active /dev session instead of jumping back to default.
    inbound(p2p('m2', '再看下日志'));
    await vi.waitFor(() => expect(store.listRuns(devSession.id)).toHaveLength(2));
    expect(store.listSessions()).toHaveLength(1);

    // 3. /ops switches to a separate member session slot and becomes active.
    inbound(p2p('m3', '/ops 看磁盘'));
    await vi.waitFor(() => expect(store.listSessions()).toHaveLength(2));
    const opsSession = store.listSessions().find(item => item.id !== devSession.id)!;
    expect(opsSession.agentMemberId).toBe(opsMember.id);
    expect(store.listRuns(opsSession.id)[0]?.prompt).toBe('看磁盘');

    // 4. Unprefixed follow-up now continues /ops.
    inbound(p2p('m4', '清理 /tmp'));
    await vi.waitFor(() => expect(store.listRuns(opsSession.id)).toHaveLength(2));

    // 5. /dev resumes its original session slot and activates it again.
    inbound(p2p('m5', '/dev 修好了吗'));
    await vi.waitFor(() => expect(store.listRuns(devSession.id)).toHaveLength(3));
    expect(store.listSessions()).toHaveLength(2);

    // 6. Plain /new clears the active (/dev) session; next unprefixed message starts fresh on default (claude),
    // while /ops keeps its own slot intact.
    inbound(p2p('m6', '/new'));
    await new Promise(resolve => setTimeout(resolve, 40));
    inbound(p2p('m7', '默认问候'));
    await vi.waitFor(() => expect(store.listSessions()).toHaveLength(3));
    const defaultSession = store.listSessions().find(item => item.id !== devSession.id && item.id !== opsSession.id)!;
    expect(defaultSession.backendId).toBe('claude');
    expect(defaultSession.agentMemberId ?? null).toBeNull();

    // 7. /ops still resumes its prior slot, and /ops /new resets only /ops.
    inbound(p2p('m8', '/ops 再查一次'));
    await vi.waitFor(() => expect(store.listRuns(opsSession.id)).toHaveLength(3));
    inbound(p2p('m9', '/ops /new'));
    await new Promise(resolve => setTimeout(resolve, 40));
    inbound(p2p('m10', '/ops 新排查'));
    await vi.waitFor(() => expect(store.listSessions()).toHaveLength(4));
  });

  it('acknowledges queued messages with queued reaction and opens their surface only after the prior turn completes', async () => {
    const { channels, account, store, inbound, bind, useProject, groupMessage, provider, connection, acknowledge } = await boot();
    await bind();
    await useProject();
    provider.capabilities.queuedAck = true;
    await channels.updateAccount(account.id, { rules: { groupAccess: 'open' } });
    const opened: string[] = [];
    const origOpen = connection.openTurn.bind(connection);
    connection.openTurn = async (addr, view, anchor) => {
      opened.push(view.runId);
      return origOpen(addr, view, anchor);
    };

    const firstMsg = groupMessage('first', 'ou_alice');
    inbound(firstMsg);
    await vi.waitFor(() => expect(store.listSessions()).toHaveLength(1));
    const session = store.listSessions()[0]!;
    const [first] = store.listRuns(session.id);
    seedNativeRun(store, first!.id, ['queued'], { delivery: 'observed', stage: 'executing', nativeTurnId: 't1', nativeMessageId: 'p1' }, { state: 'running' });
    await vi.waitFor(() => expect(opened).toEqual([first!.id]));

    const secondMsg = { ...groupMessage('second', 'ou_bob'), address: firstMsg.address, inThread: true };
    inbound(secondMsg);
    await vi.waitFor(() => expect(store.listRuns(session.id)).toHaveLength(2));
    const [, second] = store.listRuns(session.id);
    await new Promise(resolve => setTimeout(resolve, 500));

    expect(acknowledge.mock.calls.map(([anchor, state]) => [anchor.messageId, state])).toEqual([
      [firstMsg.messageId, 'received'],
      [secondMsg.messageId, 'queued'],
    ]);
    expect(opened).toEqual([first!.id]);

    seedNativeRun(store, first!.id, ['observed'], { stage: 'completed' }, { state: 'completed' });
    seedNativeRun(store, second!.id, ['queued'], { delivery: 'observed', stage: 'executing', nativeTurnId: 't2', nativeMessageId: 'p2' }, { state: 'running' });
    await vi.waitFor(() => expect(opened).toEqual([first!.id, second!.id]));
    expect(acknowledge).toHaveBeenCalledWith(secondMsg.anchor, 'received');
  });
});
