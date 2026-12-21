// Agent identity (docs/design/plugin-system.md §5.1). The built-in ids are persisted values and keep
// their meaning; any other id is namespaced by the plugin that provides the Agent. The format is judged
// here and whether the provider is installed is judged separately, so a conversation of an Agent whose
// plugin is gone stays readable.

/**
 * Built-in native runtimes supported by the workbench, in the canonical Agent order: every list of Agents
 * and every "first usable Agent" choice follows it ({@link compareAgentOrder}). Legacy sessions without an
 * id are Cursor sessions, whatever their place here.
 * `chat` is the workbench's own quick chat: no CLI, a model gateway called directly (docs/QUICK-CHAT.md).
 */
export const NATIVE_BACKEND_IDS = ['claude', 'codex', 'antigravity', 'cursor', 'pi', 'traex', 'droid', 'dsh', 'chat'] as const;
export type BuiltinBackendId = typeof NATIVE_BACKEND_IDS[number];

/** `<pluginId>` or `<pluginId>.<name>`: lowercase, dotted, at most {@link PLUGIN_AGENT_ID_MAX} characters. */
export const PLUGIN_AGENT_ID = /^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9.-]*$/;
export const PLUGIN_AGENT_ID_MAX = 64;
/** An Agent id a plugin provides. Built-in ids have no dot, so the two never collide. */
export type PluginAgentId = `${string}.${string}`;
/**
 * Any Agent id. Code that keys a table by id writes `Partial<Record<NativeBackendId, T>>` and falls
 * back for an id it does not list; it does not enumerate the plugin ids, which are not known to it.
 */
export type NativeBackendId = BuiltinBackendId | PluginAgentId;

export function isBuiltinBackendId(value: unknown): value is BuiltinBackendId {
  return typeof value === 'string' && (NATIVE_BACKEND_IDS as readonly string[]).includes(value);
}

export function isPluginAgentId(value: unknown): value is PluginAgentId {
  return typeof value === 'string' && value.length <= PLUGIN_AGENT_ID_MAX && PLUGIN_AGENT_ID.test(value);
}

/** A built-in id or a well-formed plugin Agent id; says nothing about whether anything provides it. */
export function isNativeBackendId(value: unknown): value is NativeBackendId {
  return isBuiltinBackendId(value) || isPluginAgentId(value);
}

/** Whether the plugin `pluginId` may provide the plugin Agent id `id`: it is the plugin's id or lies under it. */
export function isAgentOfPlugin(pluginId: string, id: unknown): id is PluginAgentId {
  return isPluginAgentId(id) && (id === pluginId || id.startsWith(`${pluginId}.`));
}

/**
 * Whether an id is the workbench's own direct model-conversation backend (quick chat): no CLI, no
 * workspace tools, a model gateway called directly. The runtime authority is the driver trait
 * `NativeBackendTraits.modelChat` (`NativeBackendRegistry.isModelChat`); this static predicate is
 * for layers that only hold an id — clients and persisted rows — and names the single built-in that
 * advertises that trait. Keep the vendor spelling here, never above the driver contract.
 */
export function isModelChatBackendId(id: unknown): id is 'chat' {
  return id === 'chat';
}

/** Plugin Agents Riffet ships that sit right after a built-in one: Grok Build is what Cursor's CLI became. */
const PLACED_PLUGIN_AGENTS: ReadonlyMap<string, BuiltinBackendId> = new Map([['riffet.grok', 'cursor']]);

/** Other plugin Agents sort after the built-in ones and keep their registration order among themselves (`Array.sort` is stable). */
function agentRank(id: string): number {
  if (id === 'chat') return Number.MAX_SAFE_INTEGER;
  const after = PLACED_PLUGIN_AGENTS.get(id);
  const index = (NATIVE_BACKEND_IDS as readonly string[]).indexOf(after ?? id);
  if (index < 0) return NATIVE_BACKEND_IDS.length;
  return after ? index + 0.5 : index;
}

/** The canonical Agent order: built-in ids as in {@link NATIVE_BACKEND_IDS} (with the placed plugin Agents), then other plugin Agents, then quick chat. */
export function compareAgentOrder(a: string, b: string): number {
  return agentRank(a) - agentRank(b);
}
