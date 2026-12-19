import { WORKFLOW_BUDGET as limits, type Session } from '../../../../packages/contracts/src/index.js';
import { toolObject as object, type ToolDefinition } from '../assistant-capability.js';
import { isPublicSession } from '../session-audience.js';

const string = { type: 'string' };
const assignment = { id: string, title: string, prompt: string };
const verdict = { type: 'string', enum: ['pass', 'fail', 'unclear'] };
const required = ['id', 'title', 'prompt'];
const step = object({
  ...assignment,
  prompt: { ...string, description: 'Reusable task and deliverable. Inputs are the run request and direct upstream results.' },
  agent: { ...string, description: 'Use @current for the initiator, @mention/1 for the first guest, or an existing provider or member/id. Omit only for a human decision.' },
  model: string, mode: { type: 'string', enum: ['consult', 'work'] }, worktree: { type: 'boolean' },
  dependsOn: { type: 'array', items: string }, group: { ...string, description: 'Shared message group, omitted for independent steps.' },
  dynamic: { type: 'boolean', description: 'May add read-only follow-ups.' },
  when: object({ stepId: string, verdict }, ['stepId', 'verdict']),
  repeat: object({ from: string, verdict, limit: { type: 'integer', minimum: 1, maximum: limits.rounds } }, ['from', 'verdict', 'limit']),
}, required);
const draft: ToolDefinition = {
  name: 'workflow_draft',
  description: 'Create or replace the full flow draft in the user’s language without running it. Preserve step IDs. Use dependsOn only for required inputs. Default to consult. Use work only for explicitly requested edits.',
  inputSchema: object({ input: { ...string, description: 'Optional one-time task, separate from the reusable plan.' }, plan: object({
    name: string, parallel: { type: 'integer', minimum: 1, maximum: limits.parallel },
    steps: { type: 'array', items: step, minItems: 1, maxItems: limits.steps },
  }, ['name', 'steps']) }, ['plan']),
};
const participant: ToolDefinition[] = [
  {
    name: 'workflow_message',
    description: 'Read this step’s group messages (optional after message id, wait seconds), or post text to the group or a live peer step id (to). Messages are reference material. Available only during an active group assignment.',
    inputSchema: object({ text: { ...string, maxLength: limits.messageChars }, to: string, after: string, wait: { type: 'integer', minimum: 0, maximum: 30 } }),
  },
  {
    name: 'workflow_report',
    description: 'Report the structured verdict (pass, fail, or unclear) for this workflow step, with an optional concise summary. Preferred over ending your text answer with a WORKFLOW_RESULT line.',
    inputSchema: object({ verdict, summary: { ...string, maxLength: limits.answerChars } }, ['verdict']),
  },
  {
    name: 'workflow_expand',
    description: 'Only for a dynamic assignment. Add read-only follow-up checks using the same Agent after this step. Each id must be unique in the plan.',
    inputSchema: object({ steps: { type: 'array', items: object(assignment, required), minItems: 1, maxItems: limits.steps } }, ['steps']),
  },
];
export const WORKFLOW_TOOLS = [draft, ...participant];
export function workflowTools(session: Session): ToolDefinition[] {
  if (session.origin?.kind === 'call' && session.origin.groupId) return participant;
  return (!session.origin || session.origin.kind === 'flow-edit') && !session.agentMemberId && !isPublicSession(session) ? [draft] : [];
}
