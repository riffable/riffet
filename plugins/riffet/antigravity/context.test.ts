import { describe, expect, it } from 'vitest';
import { applyAgyUpdate } from './protocol.js';
import { buildAgyContext } from './poll.js';

const CONV_ID = '11111111-2222-4333-8444-555555555555';
const TRAJ_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

describe('Antigravity contextWindowUsage breakdown', () => {
  it('retains contextWindowUsage on applyAgyUpdate and maps tokenGroups into NativeContext breakdown', () => {
    const snap = applyAgyUpdate(undefined, {
      conversationId: CONV_ID,
      trajectoryId: TRAJ_ID,
      mainTrajectoryUpdate: {
        stepsUpdate: { indices: [], steps: [], totalLength: 0 },
      },
      contextWindowUsage: {
        estimatedTokensUsed: 401_100,
        maxContextTokens: 512_000,
        tokenGroups: [
          { name: 'System prompt', type: 'TOKEN_TYPE_SYSTEM_PROMPT', numTokens: 3_100 },
          { name: 'System tools', type: 'TOKEN_TYPE_TOOLS', numTokens: 8_600 },
          { name: 'Rules', type: 'TOKEN_TYPE_RULES', numTokens: 4_200 },
          { name: 'MCP tools', type: 'TOKEN_TYPE_MCP_TOOLS', numTokens: 291 },
          { name: 'Skills', type: 'TOKEN_TYPE_SKILLS', numTokens: 6_900 },
          { name: 'Subagents', type: 'TOKEN_TYPE_SUBAGENTS', numTokens: 606 },
          { name: 'Messages', type: 'TOKEN_TYPE_CHAT_MESSAGES', numTokens: 377_403 },
        ],
      },
    });

    const context = buildAgyContext(snap, {
      context_window_size: 512_000,
      current_usage: { input_tokens: 1_100, cache_read_input_tokens: 400_000, cache_creation_input_tokens: 0 },
    });
    expect(context).toEqual({
      used: 401_100,
      size: 512_000,
      breakdownEstimated: true,
      breakdown: [
        { id: 'system_prompt', label: 'System prompt', tokens: 3_100 },
        { id: 'system_tools', label: 'System tools', tokens: 8_600 },
        { id: 'rules', label: 'Rules', tokens: 4_200 },
        { id: 'mcp_tools', label: 'MCP tools', tokens: 291 },
        { id: 'skills', label: 'Skills', tokens: 6_900 },
        { id: 'subagents', label: 'Subagents', tokens: 606 },
        { id: 'messages', label: 'Messages', tokens: 377_403 },
      ],
    });
  });

  it('falls back to status.context_window measured cache buckets when tokenGroups are absent', () => {
    const context = buildAgyContext(undefined, {
      context_window_size: 512_000,
      current_usage: { input_tokens: 2_000, cache_read_input_tokens: 100_000, cache_creation_input_tokens: 5_000 },
    });
    expect(context).toEqual({
      used: 107_000,
      size: 512_000,
      breakdown: [
        { id: 'cacheRead', label: '缓存读取', tokens: 100_000 },
        { id: 'cacheWrite', label: '缓存写入', tokens: 5_000 },
        { id: 'input', label: '未缓存输入', tokens: 2_000 },
      ],
    });
  });
});
