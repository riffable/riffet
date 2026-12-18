import { describe, expect, it } from 'vitest';
import { CLIENT_LOCALE_HEADER } from '../../../../packages/contracts/src/index.js';
import { briefLanguage, sourceLanguage, writeBrief, writeMaterial, type BriefSource } from './brief.js';

function makeSource(title: string, prompt: string, fileCount = 0, reply = 'Done.'): BriefSource {
  return {
    session: { id: 's1', title, backendId: 'claude', model: 'opus' } as BriefSource['session'],
    runs: [{ id: 'r1', sessionId: 's1', commandId: 'c1', prompt, state: 'completed', createdAt: '2026-12-01T00:00:00.000Z' }] as BriefSource['runs'],
    messages: [
      { kind: 'user', text: prompt, at: '2026-12-01T00:00:01.000Z' },
      { kind: 'assistant', text: reply, at: '2026-12-01T00:00:02.000Z' },
    ],
    ...(fileCount > 0 ? {
      status: {
        branch: 'main',
        entries: Array.from({ length: fileCount }, (_, index) => ({
          index: 'M',
          worktree: ' ',
          path: `src/file-${index}.ts`,
        })),
      } as BriefSource['status'],
    } : {}),
  };
}

describe('orchestration brief', () => {
  it('renders English and Chinese overflow file counts in writeBrief and English in writeMaterial', () => {
    const enBrief = writeBrief(makeSource('Refactor auth', 'Clean up auth middleware', 83));
    expect(enBrief).toContain('## Uncommitted changes (branch main)');
    expect(enBrief).toContain('- …and 3 more file(s)');

    const zhBrief = writeBrief(makeSource('重构认证', '清理认证中间件', 83));
    expect(zhBrief).toContain('## 当前未提交的改动（分支 main）');
    expect(zhBrief).toContain('- …另有 3 个文件');

    const material = writeMaterial(makeSource('重构认证', '清理认证中间件', 405));
    expect(material).toContain('- …and 5 more file(s)');
  });

  it('resolves briefLanguage via resolvePromptLanguage with headers and ownerLocale fallback', () => {
    expect(briefLanguage(['```ts\nconst x = 1;\n```'], { ownerLocale: 'zh-Hans' })).toBe('zh');
    expect(briefLanguage(['12345'], { headers: { [CLIENT_LOCALE_HEADER]: 'zh-Hans' }, ownerLocale: 'en' })).toBe('zh');
    expect(briefLanguage([''], { ownerLocale: 'en' })).toBe('en');
    expect(briefLanguage(['Check why "连接失败" appears in the modal'], { headers: { [CLIENT_LOCALE_HEADER]: 'en' } })).toBe('en');
    expect(sourceLanguage(makeSource('`status`', '```sh\npnpm test\n```', 0, '`200`'), { ownerLocale: 'zh-Hans' })).toBe('zh');
  });
});
