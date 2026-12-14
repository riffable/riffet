import type { IncomingHttpHeaders } from 'node:http';
import {
  PLUGIN_CAPABILITIES_HEADER, PLUGIN_CAPABILITIES_PARAM, PLUGIN_CAPABILITY_SUBPAGE, PLUGIN_PAGE_EXTRA_KINDS, commandForClient, pluginCapability, pluginGroupOf, viewDrawable,
  type PluginCommandResult, type PluginDescriptor, type PluginPageExtraKind, type ViewDeclaration,
} from '../../../../packages/contracts/src/index.js';

// What a client says it draws of a plugin's interface (docs/design/plugin-clients.md §4.1), and what the server hides or
// rewrites for it. A request that does not say gets everything as before: `undefined` is "not negotiated", never "nothing".

export type ClientCapabilities = ReadonlySet<string>;

const MAX_LIST_CHARS = 4096;

/** The set a request names in its header, or, for a load that cannot set one, in `?pluginCapabilities=`. */
export function clientCapabilities(headers: IncomingHttpHeaders | undefined, query?: unknown): ClientCapabilities | undefined {
  const fromHeader = headers?.[PLUGIN_CAPABILITIES_HEADER];
  const queried = query && typeof query === 'object' ? (query as Record<string, unknown>)[PLUGIN_CAPABILITIES_PARAM] : undefined;
  const raw = Array.isArray(fromHeader) ? fromHeader.join(',') : fromHeader ?? (typeof queried === 'string' ? queried : undefined);
  if (raw === undefined || raw.length > MAX_LIST_CHARS) return undefined;
  return new Set(raw.split(',').map(item => item.trim()).filter(Boolean));
}

/** The descriptors as a client with `caps` reads them: views and commands it cannot draw are left out of `declared`. */
export function descriptorsForClient(items: readonly PluginDescriptor[], caps: ClientCapabilities | undefined): PluginDescriptor[] {
  if (!caps) return [...items];
  return items.map(item => {
    const { declared } = item;
    if (!declared) return item;
    const group = pluginGroupOf(declared);
    if (!declared.views && !declared.commands) return { ...item, group };
    return {
      ...item,
      group,
      declared: {
        ...declared,
        ...(declared.views ? { views: declared.views.filter(view => viewDrawable(view, caps)) } : {}),
        ...(declared.commands ? { commands: declared.commands.flatMap(command => commandForClient(command, caps) ?? []) } : {}),
      },
    };
  });
}

/**
 * The page kinds a client draws beyond the base six: what `?kinds=` lists, and what its capabilities name (`page.<kind>`).
 * Both given is the union. A `link` that opens a subpage is drawn only with `page.subpage` too (see {@link pageSubpages}).
 */
export function pageKinds(listed: Set<PluginPageExtraKind>, caps: ClientCapabilities | undefined): Set<PluginPageExtraKind> {
  if (!caps) return listed;
  return new Set([...listed, ...PLUGIN_PAGE_EXTRA_KINDS.filter(kind => caps.has(pluginCapability.page(kind)))]);
}

/** Whether the client draws subpages. Without negotiation it is `true`: a `?kinds=` client lists `link` and has always been sent them. */
export const pageSubpages = (caps: ClientCapabilities | undefined): boolean => !caps || caps.has(PLUGIN_CAPABILITY_SUBPAGE);

/**
 * The result of a command as the client can act on it (§4.4). A view it cannot draw, or a task view it lacks, become
 * `open` with `pluginPage`: the page of the plugin that ran the command, which every client draws.
 * `viewOf` finds a plugin's declared view by id; an id it does not know is the app's own and is left alone.
 */
export function commandResultForClient(result: PluginCommandResult, caps: ClientCapabilities | undefined, viewOf: (id: string) => ViewDeclaration | undefined): PluginCommandResult {
  if (!caps) return result;
  if (result.kind === 'task') return caps.has(pluginCapability.commandResult('task')) ? result : { kind: 'open', pluginPage: true };
  if (result.kind === 'open' && result.view !== undefined) {
    const view = viewOf(result.view);
    if (!view || viewDrawable(view, caps)) return result;
    const { view: _view, ...rest } = result;
    return rest.sessionId !== undefined || rest.path !== undefined ? rest : { kind: 'open', pluginPage: true };
  }
  return result;
}
