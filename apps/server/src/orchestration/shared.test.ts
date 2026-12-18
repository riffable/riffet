import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { CLIENT_LOCALE_HEADER } from '../../../../packages/contracts/src/index.js';
import { registerOrchestrationRoutes } from '../routes/orchestration.js';
import { reviewMessage, wakeupMessage } from './shared.js';

describe('orchestration/shared bilingual reviewMessage and English wakeupMessage', () => {
  it('formats reviewMessage in English by default and Chinese when lang is zh', () => {
    const comments = [{ path: 'src/auth.ts', line: 12, endLine: 14, quote: 'return false;', body: 'Check token expiry.' }];
    expect(reviewMessage(comments)).toBe(
      'Please update the code based on the following review comments:\n\n1. `src/auth.ts:12-14`\n> return false;\nCheck token expiry.',
    );
    expect(reviewMessage(comments, undefined, 'zh')).toBe(
      '请根据以下代码审阅意见修改：\n\n1. `src/auth.ts:12-14`\n> return false;\nCheck token expiry.',
    );
    expect(reviewMessage(comments, 'Custom note', 'zh')).toBe(
      'Custom note\n\n1. `src/auth.ts:12-14`\n> return false;\nCheck token expiry.',
    );
  });

  it('formats wakeupMessage in single-source English instructing continuation in user/conversation language', () => {
    const text = wakeupMessage({
      id: 'wk-1',
      createdAt: '2026-12-18T10:00:00Z',
      dueAt: '2026-12-18T11:00:00Z',
      note: 'Check deploy status',
    });
    expect(text).toBe(
      '[Riffet Wakeup] This is the wakeup (wk-1) you scheduled with schedule_wakeup at 2026-12-18T10:00:00Z for 2026-12-18T11:00:00Z. Continue in the user\'s or conversation\'s language. Note:\n\nCheck deploy status',
    );
  });
});

describe('POST /api/sessions/:id/review locale resolution', () => {
  let app: ReturnType<typeof Fastify> | undefined;
  afterEach(async () => { await app?.close(); app = undefined; });

  it('passes requestPromptLanguage(headers, ownerLocale) into reviewMessage', async () => {
    const sent: Array<{ sessionId: string; text: string; commandId: string }> = [];
    let ownerLocale: string | undefined = 'en';
    app = Fastify();
    registerOrchestrationRoutes(app, {
      settings: { getSettings: () => ({ assistant: { locale: ownerLocale } }) },
      orchestration: {
        message: vi.fn((sessionId: string, text: string, commandId: string) => {
          sent.push({ sessionId, text, commandId });
          return { id: 'run-1', sessionId, commandId, state: 'queued' };
        }),
      },
      nativeBackends: { isModelChat: () => false },
    } as never);

    const payload = { commandId: 'cmd-1', comments: [{ path: 'a.ts', line: 1, body: 'Fix it' }] };
    await app.inject({
      method: 'POST',
      url: '/api/sessions/s1/review',
      headers: { [CLIENT_LOCALE_HEADER]: 'zh-Hans' },
      payload,
    });
    expect(sent.at(-1)?.text).toContain('请根据以下代码审阅意见修改：');

    await app.inject({
      method: 'POST',
      url: '/api/sessions/s1/review',
      headers: { [CLIENT_LOCALE_HEADER]: 'en' },
      payload: { ...payload, commandId: 'cmd-2' },
    });
    expect(sent.at(-1)?.text).toContain('Please update the code based on the following review comments:');

    ownerLocale = 'zh-Hans';
    await app.inject({
      method: 'POST',
      url: '/api/sessions/s1/review',
      payload: { ...payload, commandId: 'cmd-3' },
    });
    expect(sent.at(-1)?.text).toContain('请根据以下代码审阅意见修改：');
  });
});
