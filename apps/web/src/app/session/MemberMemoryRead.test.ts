import { describe, expect, it } from 'vitest';
import { memberMemoryReadTarget } from './toolView';

const receipt = { kind: 'member-memory-read', memberId: 'member-a', name: 'release.md', projectId: 'project-b' };

describe('member memory read receipts', () => {
  it('uses the recorded member and project from a Riffet read', () => {
    const row = {
      toolName: 'mcp__riffet__member_memory',
      rawOutput: { content: [{ type: 'text', text: JSON.stringify(receipt) }] },
    };
    expect(memberMemoryReadTarget(row)).toEqual({ memberId: 'member-a', name: 'release.md', projectId: 'project-b' });
  });

  it('requires a distinct tool, a successful result, and an unambiguous owner and scope', () => {
    expect(memberMemoryReadTarget({ toolName: 'file_read', rawOutput: receipt })).toBeUndefined();
    const read = (rawOutput: unknown) => memberMemoryReadTarget({ toolName: 'riffet · member_memory', rawOutput });
    expect(read({ ...receipt, kind: undefined })).toBeUndefined();
    expect(read({ ...receipt, isError: true })).toBeUndefined();
    expect(read({ ...receipt, memberId: undefined })).toBeUndefined();
    expect(read({ ...receipt, projectId: '' })).toBeUndefined();
  });
});
