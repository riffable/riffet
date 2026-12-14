import type { NativeSlashItem } from '../../../../../packages/contracts/src/index.js';
import { AppError } from '../../errors.js';
import type { CodexSettings } from './settings.js';
import type { CodexAppServerClient } from '../shared/codex-app-server.js';

export type GoalAction =
  | { action: 'get' | 'clear' }
  | { action: 'set'; status: 'paused' | 'active'; objective?: string };

interface CommandContext {
  transport: CodexAppServerClient;
  threadId: string;
  settings: CodexSettings;
}

interface CommandDefinition {
  name: string;
  description: string;
  /** Only an explicit turn id or a matching item in a unique new turn can bind that turn to the caller. */
  receipt: 'response' | 'turnId' | { item: string };
  feature?: string;
  goal?: NativeSlashItem['goal'];
  prepare(args: string): {
    canStartTurn: boolean;
    execute(context: CommandContext): Promise<string | void>;
  };
}

export type CodexNativeCommand = Pick<CommandDefinition, 'name' | 'receipt'> & ReturnType<CommandDefinition['prepare']>;

function goalAction(args: string): GoalAction {
  switch (args) {
    case '': return { action: 'get' };
    case 'clear': return { action: 'clear' };
    case 'pause': return { action: 'set', status: 'paused' };
    case 'resume': return { action: 'set', status: 'active' };
    case 'edit': throw new AppError('NATIVE_COMMAND_ARGUMENTS', 'Use /goal followed by the new objective.', 400);
    default: return { action: 'set', status: 'active', objective: args };
  }
}

/** The menu, execution and interruption all use the same definition, even before discovery. */
const commands: CommandDefinition[] = [
  {
    name: 'compact', receipt: { item: 'contextCompaction' }, description: 'Compact conversation context',
    prepare(args) {
      if (args) throw new AppError('NATIVE_COMMAND_ARGUMENTS', 'Use /compact without arguments.', 400);
      return {
        canStartTurn: true,
        async execute({ transport, threadId }) { await transport.request('thread/compact/start', { threadId }); },
      };
    },
  },
  {
    name: 'review', receipt: 'turnId', description: 'Review changes',
    prepare(instructions) {
      const target = instructions ? { type: 'custom', instructions } : { type: 'uncommittedChanges' };
      return {
        canStartTurn: true,
        async execute({ transport, threadId }) {
          const result = await transport.request<{ turn?: { id: string }; reviewThreadId: string }>(
            'review/start', { threadId, delivery: 'inline', target });
          if (!result.turn?.id || result.reviewThreadId !== threadId) throw new Error('Codex did not identify the review turn.');
          return result.turn.id;
        },
      };
    },
  },
  {
    name: 'goal', receipt: 'response', description: 'View or change the thread goal', feature: 'goals', goal: { maxLength: 4000 },
    prepare(args) {
      const action = goalAction(args);
      return {
        canStartTurn: action.action === 'set' && action.status === 'active',
        execute: ({ settings, threadId }) => settings.applyGoal(threadId, action),
      };
    },
  },
];

function codexNativeSlashItems(features?: ReadonlyMap<string, boolean>): NativeSlashItem[] {
  return commands.filter(item => features ? item.feature && features.get(item.feature) : !item.feature)
    .map(({ name, description, goal }) => ({ name, kind: 'command', description, ...(goal ? { goal } : {}) }));
}

/** Project-specific feature switches come from the same app-server as the skills. */
async function codexFeatureCommands(transport: CodexAppServerClient): Promise<NativeSlashItem[]> {
  const features = new Map<string, boolean>();
  let cursor: string | null = null;
  do {
    const page: { data: Array<{ name: string; enabled: boolean }>; nextCursor?: string | null } =
      await transport.request('experimentalFeature/list', { cursor });
    for (const item of page.data) features.set(item.name, item.enabled);
    if (page.nextCursor === cursor || commands.every(item => !item.feature || features.has(item.feature))) break;
    cursor = page.nextCursor ?? null;
  } while (cursor);
  return codexNativeSlashItems(features);
}

/** The same token lookup decides dispatch and whether an unconfirmed turn can be interrupted. */
function leading(text: string) {
  const match = /^\s*\/(\S+)/.exec(text);
  const definition = match && commands.find(item => item.name === match[1]);
  return definition && { definition, args: text.slice(match[0].length).trim() };
}

export const codexCommands = {
  builtins: codexNativeSlashItems(),
  compactCommand: 'compact',
  discover: codexFeatureCommands,
  reserves: (name: string) => commands.some(item => item.name === name),
  parse(text: string): CodexNativeCommand | undefined {
    const found = leading(text);
    if (!found) return undefined;
    const { name, receipt, prepare } = found.definition;
    return { name, receipt, ...prepare(found.args) };
  },
  awaitsTurn(text: string): boolean {
    const command = leading(text)?.definition;
    return !!command && command.receipt !== 'response';
  },
};
