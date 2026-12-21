import type { ApprovalSurfaceSpec } from '@riffet/plugin-api/kit';

/**
 * Cursor Agent's approval-surface wording, declared by the driver rather than hardcoded in the
 * kernel's shape parser (docs/RIFFET-SURFACE.md P2: 驱动层声明语义，内核层零厂商名).
 *
 * The patterns were lifted verbatim from the former `interaction-choice.ts` constants so the
 * generic parser keeps byte-identical extraction for Cursor screens.
 */
export const CURSOR_APPROVAL_SURFACE: ApprovalSurfaceSpec = {
  approvalTitle: /^ *(?:Write to this file\?|Run this command(?: outside the sandbox)?\?) *$/m,
  writeTitle: 'Write to this file?',
  writePreview: /^(.+?)\s+\+\d+\s+-\d+$/,
  // The `in <path>` line under a write title names the operation target.
  writeTarget: /^in (.+)$/,
  batchLabel: /^ *Approval \d+ of \d+ *$/m,
  switchHint: '←/→ to switch approval',
  reviewFooter: 'ctrl+r to review changed files',
  // The feedback box opened after "Skip & tell the agent what to do instead"; an empty Enter dismisses it.
  feedbackPrompt: /^\s*→\s*Tell the agent what to do instead\b/m,
};
