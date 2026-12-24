import type { NativeBackendCapabilities, NativeSlashCatalog } from '@contracts';
import type { SlashCommand } from './model';
import { leadingSlashCommand } from './slashMenu';

type Policy = Pick<NativeBackendCapabilities, 'slashPolicy' | 'interactionTransport' | 'compactCommand' | 'supportsTerminal' | 'slashCommands'>;

/** Only a provider can describe what happens when its CLI receives a command. */
export function nativeSlashRoutes(catalog?: NativeSlashCatalog, capabilities?: Policy) {
  const policy = catalog?.slashPolicy ?? capabilities?.slashPolicy;
  const items = catalog?.items ?? capabilities?.slashCommands?.map(item => ({
    ...item, name: item.name.replace(/^\//, ''), kind: 'command' as const,
  })) ?? [];
  const commands = new Map<string, SlashCommand>(items.map(item => [item.name, item]));
  const target = capabilities?.compactCommand?.replace(/^\//, '').trim();
  const compact = target && commands.get(target)?.kind !== 'skill' ? target : undefined;
  const allowUnknown = policy?.unknown !== 'reject';
  const defaultResult = policy?.result
    ?? (capabilities?.interactionTransport === 'both' ? 'terminal' : 'conversation');

  // A provider may expose compression through the toolbar only. Use its spelling for delivery.
  if (compact && !commands.has(compact)) commands.set(compact, { name: compact, kind: 'command', result: 'conversation' });
  // A partial listing cannot rule out a skill. Leave verification to the provider.
  const complete = !!catalog && !catalog.reason;
  const menu = [...commands.values()];
  const windowCommand = complete ? menu.find(item => item.kind === 'command' && !item.path && item.autoCompact) : undefined;
  const autoCompact = windowCommand?.autoCompact && { name: windowCommand.name, minTokens: windowCommand.autoCompact.minTokens };
  const rejects = (name: string) => !allowUnknown && complete && !commands.has(name);
  const result = (text: string) => {
    const token = leadingSlashCommand(text);
    if (!token) return undefined;
    const item = commands.get(token.name);
    if (item?.kind === 'skill') return undefined;
    // An unresolved command may be discovered after submission. Never steer it into a live turn.
    if (!item && !complete) return 'conversation';
    if (!item && !allowUnknown) return undefined;
    if (token.args && token.name === autoCompact?.name) return 'conversation';
    const destination = item?.result ?? (token.name === compact ? 'conversation' : defaultResult);
    return capabilities?.supportsTerminal === false ? 'conversation' : destination;
  };
  return { commands, complete, menu, allowUnknown, compact, autoCompact, result, policy, rejects };
}

export type NativeRoutes = ReturnType<typeof nativeSlashRoutes>;

/**
 * Menu, submit and scheduling share ownership. A read-only view can answer a bare command;
 * arguments belong to the CLI. Skills and file-backed commands keep every invocation.
 * A disabled action is reserved, so a busy conversation can't turn it into a message by accident.
 */
export function conversationSlashRoutes<T extends SlashCommand & { enabled: boolean; query?: boolean; readOnly?: boolean }>(provider: NativeRoutes, actions: T[]) {
  const local = new Map<string, T>();
  for (const action of actions) {
    const entry = provider.commands.get(action.name);
    if (entry?.kind === 'skill' || entry?.path) continue;
    if (action.query && entry?.result === 'conversation' && !action.autoCompact) continue;
    if (action.query && !action.enabled && (entry || provider.allowUnknown)) continue;
    if (!entry || (entry.goal ? action.goal : action.query)) local.set(action.name, action);
  }
  // A project skill may still claim the name. Until discovery finishes only open views and
  // explicitly delegated provider commands can run without changing an unrelated session.
  const pending = (action: T) => !provider.complete && !action.readOnly && !action.query && !action.goal;
  const menu: SlashCommand[] = [];
  for (const action of local.values()) {
    if (pending(action)) continue;
    const { name, description, enabled, query } = action;
    const hint = query && provider.commands.get(name)?.hint;
    if (enabled) menu.push({ name, description, kind: 'command', ...(hint ? { hint } : {}) });
  }
  for (const entry of provider.commands.values()) {
    if (!local.has(entry.name)) menu.push(entry);
  }
  const resolve = (text: string) => {
    const token = leadingSlashCommand(text);
    if (!token) return undefined;
    const action = local.get(token.name);
    if (action?.query && token.args && (provider.commands.has(token.name) || provider.allowUnknown)) return undefined;
    if (action) return { ...token, action, available: action.enabled && !pending(action), pending: pending(action) };
    if (!provider.rejects(token.name)) return undefined;
    return { ...token, action: undefined, available: false, pending: false };
  };
  const allowUnknown = (name: string) => provider.allowUnknown && !local.has(name);
  return { menu, resolve, allowUnknown };
}
