import type { RunAction, RunInput, RunStanding, RunStatus } from '@contracts';

const UNWRITTEN: readonly RunStatus[] = ['submitting', 'queued', 'sending', 'resuming', 'waiting_boundary'];
const WRITTEN: readonly RunStatus[] = ['awaiting_receipt', 'unconfirmed'];

/** Fixtures and design samples: the standing the server would send for a run at `status`, with its usual input, occupying and actions. */
export function standingAt(status: RunStatus, kind: RunStanding['kind'] = 'message', patch: Partial<RunStanding> = {}): RunStanding {
  const occupying = ['submitting', 'queued', 'sending', 'resuming', 'waiting_boundary', 'awaiting_receipt', 'running', 'unconfirmed', 'outcome_unknown'].includes(status);
  const actions: RunAction[] = [];
  if (status === 'unconfirmed' || status === 'outcome_unknown') actions.push('check');
  if (['queued', 'sending', 'resuming', 'waiting_boundary'].includes(status)) actions.push('cancel');
  const input: RunInput = UNWRITTEN.includes(status) ? 'unwritten' : WRITTEN.includes(status) ? 'written' : 'received';
  return { status, kind, input, occupying, actions, ...patch };
}
