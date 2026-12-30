import { z } from 'zod/v4';
import { AppError } from './errors.js';

/** A domain-owned, read-only operation. Only these handlers can be reached through capability_read. */
export function defineRead<T extends z.ZodObject>(
  id: string, description: string, keywords: readonly string[], args: T,
  read: (sessionId: string, args: z.output<T>) => Record<string, unknown> | Promise<Record<string, unknown>>,
) {
  if (!/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/.test(id)) throw new Error(`Invalid assistant capability id: ${id}`);
  const domain = id.split('.')[0]!;
  return {
    entry: { id, domain, description, inputSchema: z.toJSONSchema(args, { target: 'draft-7', io: 'input' }) },
    keywords,
    read(sessionId: string, input: unknown) {
      const parsed = args.safeParse(input);
      if (!parsed.success) throw new AppError('INVALID_ARGUMENT', parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join(', '));
      return read(sessionId, parsed.data);
    },
  };
}

export type AssistantRead = ReturnType<typeof defineRead>;

export interface SettingCommandTurn {
  sessionId: string;
  runId: string;
  previousRunId?: string;
  ownerText?: string;
  assertCurrent(): void;
}

/** A foreground setting command has its own MCP name and cannot be selected by capability_read. */
export function defineSettingCommand<T extends z.ZodObject>(
  name: string, description: string, args: T,
  change: (args: z.output<T>, turn: () => SettingCommandTurn) => Record<string, unknown> | Promise<Record<string, unknown>>,
) {
  return {
    definition: { name, description, inputSchema: z.toJSONSchema(args, {target:'draft-7'}) },
    call(input: unknown, authorize: () => void, turn?: () => Omit<SettingCommandTurn, 'assertCurrent'>) {
      const parsed = args.safeParse(input);
      if (!parsed.success) throw new AppError('INVALID_ARGUMENT', 'Check the tool schema for the accepted setting fields and values.');
      const assertCurrent = () => authorize();
      assertCurrent();
      return change(parsed.data, () => {
        if (!turn) throw new AppError('WORKBENCH_UNAVAILABLE', 'Send a new message from the Riffet workbench.');
        return { ...turn(), assertCurrent };
      });
    },
  };
}
export type AssistantSettingCommand = ReturnType<typeof defineSettingCommand>;

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const toolObject = (properties: Record<string, unknown> = {}, required: string[] = []) => ({ type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false });

export interface BoundAssistantTool {
  definition: ToolDefinition;
  audience: 'assistant' | 'task-read' | 'run' | 'supervise' | 'memory';
  call(args: Record<string,unknown>, context: {sessionId: string; taskScope?: string}): Promise<Record<string,unknown>>;
}

/** Facts shared by the tool dispatcher and the owner of a bounded screen delegation. */
export type ScreenBox = [number, number, number, number];
export function screenBox(input: unknown): ScreenBox {
  if (!Array.isArray(input) || input.length !== 4 || !input.every(n => Number.isInteger(n) && n >= 0 && n <= 999) ||
      input[0] >= input[2] || input[1] >= input[3]) throw new AppError('INVALID_ARGUMENT', 'Expected [left,top,right,bottom] on the 0–999 screen');
  return input as ScreenBox;
}

/** A directed web launch must not be reinterpreted as a custom scheme or a different authority. */
export function screenDestination(value: unknown, delegated = false): URL {
  const authority = typeof value === 'string' && value.length <= 4000 && !/[\s\\\p{Cc}\p{Cf}]/u.test(value)
    ? /^https?:\/\/([^/?#]+)/i.exec(value)?.[1]?.toLowerCase() : undefined;
  const url = authority && typeof value === 'string' ? URL.parse(value) : null;
  const defaultPort = url?.protocol === 'https:' ? '443' : '80';
  if (!url || !url.hostname || url.username || url.password || url.port === '0' ||
      (authority !== url.host && (url.port || authority !== url.hostname + ':' + defaultPort)) ||
      (delegated && (url.protocol !== 'https:' || url.port || url.hostname.length > 253 || !url.hostname.includes('.') ||
        /^[0-9.]+$/.test(url.hostname) || url.hostname.split('.').some(part => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))))) {
    throw new AppError('INVALID_ARGUMENT', 'Expected a public web URL. Delegation requires HTTPS with a DNS name on the default port.');
  }
  return url;
}

export interface ScreenScope {
  open?: { url?: string };
  regions?: Record<string, ScreenBox>;
  visual?: { packageName: string; region: ScreenBox };
  entryLabels: string[];
  roundPrefix: string;
  pageLabel: string;
}

export interface ScreenProgressInput {
  open?: 'request' | 'confirmed';
  tap?: boolean;
  exitOnly?: boolean;
  completedRounds?: unknown;
  currentRound?: unknown;
  settledRound?: unknown;
}

export interface ScreenProgress {
  opening?: 'requested' | 'confirmed';
  startRound: number;
  lastRound: number;
  currentRound?: number;
  settledRound?: number;
  completedRounds: number;
  scope?: ScreenScope;
  exitOnly: boolean;
  hint?: string;
}
