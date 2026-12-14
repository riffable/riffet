import { describe, expect, it } from 'vitest';
import type { AgentSessionView } from '@riffet/plugin-api/experimental/agent';
import { discoverWorkingChat, type WorkspaceChat } from './chat-discovery.js';
import { subagentWorking } from './service.js';
import { adoptOpenSubagents } from './subagents.js';
import { stateForPhase, Watch, type WatchMessage } from './watch.js';

const now = 1_000_000;
const uuid = (index: number): string => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;

function sessionOf(nativeSessionId: string): AgentSessionView {
  return {
    id: 'session-1',
    projectId: 'project-1',
    title: 'Test',
    state: 'running',
    mode: 'agent',
    nativeSessionId,
    terminalId: 'term-1',
    configRevision: 0,
  };
}

describe('subagentWorking', () => {
  it('keeps a subagent whose store the CLI holds open working however long it stays quiet', () => {
    expect(subagentWorking('call-1', now - 5 * 60_000, ['call-1', 'call-2'], now)).toBe(true);
  });

  it('settles a subagent the CLI no longer holds open even right after its last write', () => {
    expect(subagentWorking('call-1', now - 1_000, ['call-2'], now)).toBe(false);
    expect(subagentWorking('call-1', now - 1_000, [], now)).toBe(false);
  });

  it('falls back to recent writes when the open stores could not be read', () => {
    expect(subagentWorking('call-1', now - 5_000, undefined, now)).toBe(true);
    expect(subagentWorking('call-1', now - 20_000, undefined, now)).toBe(false);
  });

  it('keeps the session running after the main turn ends until all subagents settle', () => {
    expect(stateForPhase('idle', true)).toBe('running');
    expect(stateForPhase('offline', true)).toBeUndefined();
    expect(stateForPhase('idle', false)).toBe('idle');
    expect(stateForPhase('attention', true)).toBe('waiting');
  });
});

describe('discoverWorkingChat subagent discovery in large workspaces', () => {
  it('retains and adopts a fresh open subagent that appears early in unsorted directory order', async () => {
    const parentId = uuid(1);
    const activeSubId = uuid(2);
    const activeToolCallId = 'call-active';
    const entries: WorkspaceChat[] = [
      { id: parentId, mtime: 900_000, meta: { agentId: parentId } },
      {
        id: activeSubId,
        mtime: 999_999,
        meta: {
          agentId: activeSubId,
          subagentInfo: { parentAgentId: parentId, rootParentAgentId: parentId, toolCallId: activeToolCallId },
        },
      },
    ];
    // Add > 512 older chats and > 256 older subagents AFTER the active one to simulate `readdir` order.
    for (let i = 3; i <= 620; i += 1) {
      const id = uuid(i);
      const isSub = i <= 300;
      entries.push({
        id,
        mtime: 100_000 + i,
        meta: {
          agentId: id,
          ...(isSub ? { subagentInfo: { parentAgentId: uuid(9999), toolCallId: `old-call-${i}` } } : {}),
        },
      });
    }

    const watch = new Watch('session-1');
    const emitted: WatchMessage[] = [];
    watch.listeners.add((msg) => emitted.push(msg));
    const session = sessionOf(parentId);
    try {
      await discoverWorkingChat(watch, session, '/nonexistent-chats', {
        workspaceChats: async () => entries,
        openChats: async () => [parentId, activeSubId],
        terminalRunning: () => true,
        recordChat: () => session,
      });

      expect(watch.openSubagentCalls).toEqual([activeToolCallId]);
      expect(watch.metas.has(activeSubId)).toBe(true);
      expect(watch.subagentByToolCallId.get(activeToolCallId)).toBe(activeSubId);

      adoptOpenSubagents(watch, session, '/nonexistent-chats');
      expect(watch.subagents.has(activeToolCallId)).toBe(true);
      expect(emitted).toContainEqual(expect.objectContaining({
        type: 'subagent',
        toolCallId: activeToolCallId,
        agentId: activeSubId,
        running: true,
      }));
    } finally {
      watch.close();
    }
  });

  it('pins a currently open quiet subagent even when more than 512 newer chats exist', async () => {
    const parentId = uuid(10);
    const quietSubId = uuid(11);
    const quietToolCallId = 'call-quiet';
    const entries: WorkspaceChat[] = [
      { id: parentId, mtime: 500_000, meta: { agentId: parentId } },
      {
        id: quietSubId,
        mtime: 1_000,
        meta: {
          agentId: quietSubId,
          subagentInfo: { parentAgentId: parentId, rootParentAgentId: parentId, toolCallId: quietToolCallId },
        },
      },
    ];
    for (let i = 12; i <= 580; i += 1) {
      const id = uuid(i);
      const isSub = i <= 300;
      entries.push({
        id,
        mtime: 200_000 + i,
        meta: {
          agentId: id,
          ...(isSub ? { subagentInfo: { parentAgentId: uuid(9999), toolCallId: `newer-call-${i}` } } : {}),
        },
      });
    }

    const watch = new Watch('session-1');
    const session = sessionOf(parentId);
    try {
      await discoverWorkingChat(watch, session, '/nonexistent-chats', {
        workspaceChats: async () => entries,
        openChats: async () => [parentId, quietSubId],
        terminalRunning: () => true,
        recordChat: () => session,
      });

      expect(watch.openSubagentCalls).toEqual([quietToolCallId]);
      expect(watch.metas.has(quietSubId)).toBe(true);
      expect(watch.subagentByToolCallId.get(quietToolCallId)).toBe(quietSubId);
      expect(watch.metas.size).toBeLessThanOrEqual(512);
      expect(watch.subagentByToolCallId.size).toBeLessThanOrEqual(256);

      adoptOpenSubagents(watch, session, '/nonexistent-chats');
      expect(watch.subagents.has(quietToolCallId)).toBe(true);
    } finally {
      watch.close();
    }
  });
});
