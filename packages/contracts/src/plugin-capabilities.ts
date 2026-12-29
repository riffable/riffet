// What each client draws of a plugin's interface (docs/design/plugin-clients.md §4.1). A client lists
// its set in `PLUGIN_CAPABILITIES_HEADER`; the server filters `declared.views`, plugin page items, command
// menus and results by it. The sets here are the only source: `gen:plugin-capabilities` writes them to the
// Kotlin contracts module, and a client that draws one more thing adds the name here in the same change.

import { COMMAND_MENUS, VIEW_LOCATIONS, type CommandDeclaration, type ViewDeclaration } from './plugins.js';
import { PLUGIN_PAGE_EXTRA_KINDS } from './plugin-page.js';

/** Request header naming what the client draws of a plugin, comma-separated. Absent: the server filters nothing. */
export const PLUGIN_CAPABILITIES_HEADER = 'x-riffet-plugin-capabilities';
/** The same list as a query parameter, for EventSource and native loads that cannot set a header (as `?features=`). */
export const PLUGIN_CAPABILITIES_PARAM = 'pluginCapabilities';

export const PLUGIN_RENDERER_KINDS = ['list', 'detail', 'form', 'tasks', 'page'] as const;
export const PLUGIN_COMMAND_RESULT_KINDS = ['done', 'text', 'open', 'task'] as const;
export const PLUGIN_CLIENT_NAMES = ['web', 'macos', 'android', 'ios'] as const;
export type PluginClientName = typeof PLUGIN_CLIENT_NAMES[number];

export const pluginCapability = {
  renderer: (kind: string) => `renderer.${kind}`,
  location: (location: string) => `location.${location}`,
  page: (kind: string) => `page.${kind}`,
  commandMenu: (menu: string) => `command.menu.${menu}`,
  commandResult: (kind: string) => `command.result.${kind}`,
  client: (name: string) => `client.${name}`,
} as const;
/** A client that lists this draws the subpage a `link` item opens; without it the server turns such a link into a row. */
export const PLUGIN_CAPABILITY_SUBPAGE = 'page.subpage';
export const PLUGIN_CAPABILITY_APPROVAL = 'approval';
export const PLUGIN_CAPABILITY_PROGRESS = 'ui.progress';
export const PLUGIN_CAPABILITY_MODEL_PICKER = 'ui.modelPicker';
export const PLUGIN_CAPABILITY_CONTROLS = 'ui.controls';
export const PLUGIN_CAPABILITY_ICON_PATHS = 'icon.paths';
export const PLUGIN_CAPABILITY_VIEWPORT_COMPACT = 'viewport.compact';
export const PLUGIN_CAPABILITY_VIEWPORT_REGULAR = 'viewport.regular';

/** The names a client may list: every renderer, location, page kind, menu, result kind and client. `bridge.*` names are per host and listed below. */
export const PLUGIN_CAPABILITY_NAMES: readonly string[] = [
  ...PLUGIN_RENDERER_KINDS.map(pluginCapability.renderer),
  ...VIEW_LOCATIONS.map(pluginCapability.location),
  ...PLUGIN_PAGE_EXTRA_KINDS.map(pluginCapability.page),
  PLUGIN_CAPABILITY_SUBPAGE,
  ...COMMAND_MENUS.map(pluginCapability.commandMenu),
  ...PLUGIN_COMMAND_RESULT_KINDS.map(pluginCapability.commandResult),
  PLUGIN_CAPABILITY_APPROVAL,
  PLUGIN_CAPABILITY_ICON_PATHS,
  PLUGIN_CAPABILITY_CONTROLS,
  PLUGIN_CAPABILITY_MODEL_PICKER,
  PLUGIN_CAPABILITY_PROGRESS,
  PLUGIN_CAPABILITY_VIEWPORT_COMPACT,
  PLUGIN_CAPABILITY_VIEWPORT_REGULAR,
  ...PLUGIN_CLIENT_NAMES.map(pluginCapability.client),
];

const bridge = (methods: readonly string[]) => methods.map(method => `bridge.${method}`);

/** The bridge methods the web client's frame host serves (`apps/web/src/plugins/isolated`). */
const WEB_BRIDGE = bridge([
  'host.info', 'context.get', 'theme.get', 'projects.list', 'sessions.list', 'sessions.get', 'sessions.outline', 'sessions.turnSummary',
  'sessions.turnSummaries', 'sessions.timeline', 'sessions.runs', 'commands.execute', 'plugin.query', 'navigation.openSession',
  'navigation.openPath', 'navigation.openView', 'navigation.openAssistant', 'navigation.openExternal', 'files.read', 'notify.info', 'notify.error',
]);

/** The bridge methods the Mac's `WKWebView` shim serves (`PluginBridgeMethod` in `apps/macos/Riffet/Features/Inspector/PluginBridge.swift`). */
const MACOS_BRIDGE = bridge([
  'host.info', 'projects.list', 'sessions.list', 'sessions.runs', 'context.get', 'theme.get', 'sessions.get', 'sessions.outline',
  'sessions.turnSummary', 'sessions.turnSummaries', 'sessions.timeline', 'files.read', 'plugin.query', 'navigation.openSession',
  'navigation.openPath', 'navigation.openView', 'navigation.openAssistant', 'navigation.openExternal', 'notify.info', 'notify.error', 'commands.execute',
]);

/** The bridge methods Android and iOS isolated WebView hosts serve (`PluginBridgeDispatcher` in `apps/mobile/client`). */
const MOBILE_BRIDGE = bridge([
  'host.info', 'context.get', 'theme.get', 'commands.execute', 'plugin.query',
  'navigation.openExternal', 'notify.info', 'notify.error',
]);

/** Web carries `renderer.page`, all page kinds, both message menus and every result, and the approvals inbox. */
const WEB: readonly string[] = [
  ...PLUGIN_RENDERER_KINDS.map(pluginCapability.renderer),
  ...VIEW_LOCATIONS.map(pluginCapability.location),
  ...PLUGIN_PAGE_EXTRA_KINDS.map(pluginCapability.page),
  PLUGIN_CAPABILITY_SUBPAGE,
  ...COMMAND_MENUS.map(pluginCapability.commandMenu),
  ...PLUGIN_COMMAND_RESULT_KINDS.map(pluginCapability.commandResult),
  PLUGIN_CAPABILITY_APPROVAL,
  pluginCapability.client('web'),
  PLUGIN_CAPABILITY_VIEWPORT_REGULAR,
  PLUGIN_CAPABILITY_CONTROLS,
  PLUGIN_CAPABILITY_MODEL_PICKER,
  PLUGIN_CAPABILITY_PROGRESS,
  ...WEB_BRIDGE,
];

/**
 * The Mac draws list, form, detail and tasks views in the side panel and the settings pages it has native renderers for,
 * the `message` menu, base page items, meters, links and subpages, and hosts web code views of the side panel in a `WKWebView` (which is why it
 * is also a `client.web`: `InspectorViewRegistry.webRenderer` offers views that declare the web).
 */
const MACOS: readonly string[] = [
  ...(['list', 'detail', 'form', 'tasks'] as const).map(pluginCapability.renderer),
  pluginCapability.location('sidebar'),
  pluginCapability.location('file'),
  pluginCapability.location('settings'),
  PLUGIN_CAPABILITY_APPROVAL,
  PLUGIN_CAPABILITY_ICON_PATHS,
  pluginCapability.page('meter'), pluginCapability.page('link'), PLUGIN_CAPABILITY_SUBPAGE,
  pluginCapability.commandMenu('message'),
  ...PLUGIN_COMMAND_RESULT_KINDS.map(pluginCapability.commandResult),
  pluginCapability.client('macos'),
  pluginCapability.client('web'),
  PLUGIN_CAPABILITY_VIEWPORT_REGULAR,
  ...MACOS_BRIDGE,
];

/**
 * What Android and iPhone draw (plugin-clients.md §11 phases 3–4): plugin Agents' icons, approvals, the plugin
 * page with every item kind and its subpages, a `main` view drawn as a plugin page, and responsive
 * (`layout: 'responsive'`) `main` web code views in an isolated WebView backed by `MOBILE_BRIDGE`.
 */
const PHONE: readonly string[] = [
  pluginCapability.renderer('page'),
  pluginCapability.location('main'),
  ...PLUGIN_PAGE_EXTRA_KINDS.map(pluginCapability.page),
  PLUGIN_CAPABILITY_SUBPAGE,
  PLUGIN_CAPABILITY_APPROVAL,
  PLUGIN_CAPABILITY_ICON_PATHS,
  PLUGIN_CAPABILITY_CONTROLS,
  PLUGIN_CAPABILITY_MODEL_PICKER,
  PLUGIN_CAPABILITY_PROGRESS,
];
const ANDROID: readonly string[] = [
  ...PHONE,
  pluginCapability.client('android'),
  pluginCapability.client('web'),
  PLUGIN_CAPABILITY_VIEWPORT_COMPACT,
  ...MOBILE_BRIDGE,
];
const IOS: readonly string[] = [
  ...PHONE,
  pluginCapability.client('ios'),
  pluginCapability.client('web'),
  PLUGIN_CAPABILITY_VIEWPORT_COMPACT,
  ...MOBILE_BRIDGE,
];

export const PLUGIN_CLIENT_CAPABILITIES: Record<PluginClientName, readonly string[]> = { web: WEB, macos: MACOS, android: ANDROID, ios: IOS };

/** The header value of a client. */
export const pluginCapabilitiesValue = (client: PluginClientName): string => PLUGIN_CLIENT_CAPABILITIES[client].join(',');

/**
 * Whether a client with `caps` draws `view`. A declarative view is judged by what it asks to be drawn with; `clients` only names
 * the entries of a code view. The server filters `declared.views` with this, and the web's client preview shows its result.
 */
export function viewDrawable(view: ViewDeclaration, caps: ReadonlySet<string>): boolean {
  if (!view.locations.some(location => caps.has(pluginCapability.location(location)))) return false;
  if (view.requires?.some(capability => !caps.has(capability))) return false;
  if (view.renderer) return caps.has(pluginCapability.renderer(view.renderer.kind));
  // A code view runs the plugin's own page, which reaches the app through the bridge: a client that lists no `bridge.*` cannot host one.
  if (![...caps].some(capability => capability.startsWith('bridge.'))) return false;
  // Compact-only hosts (phones) only take code views that opt into responsive layout so desktop-only views keep falling back to L1 plugin pages.
  if (caps.has(PLUGIN_CAPABILITY_VIEWPORT_COMPACT) && !caps.has(PLUGIN_CAPABILITY_VIEWPORT_REGULAR) && view.layout !== 'responsive') return false;
  return view.clients.some(client => (PLUGIN_CLIENT_NAMES as readonly string[]).includes(client) && caps.has(pluginCapability.client(client)));
}

/** A command listed in menus stays only in the menus the client has; with none left it would read as a palette command, so it goes. */
export function commandForClient(command: CommandDeclaration, caps: ReadonlySet<string>): CommandDeclaration | undefined {
  if (!command.menus) return command;
  const menus = command.menus.filter(menu => caps.has(pluginCapability.commandMenu(menu)));
  return menus.length ? { ...command, menus } : undefined;
}

/** The page item kinds a client draws beyond the base six (the `page.<kind>` it lists) and whether it opens subpages. */
export function pageCapabilitiesOf(caps: ReadonlySet<string>): { kinds: string[]; subpages: boolean } {
  return { kinds: PLUGIN_PAGE_EXTRA_KINDS.filter(kind => caps.has(pluginCapability.page(kind))), subpages: caps.has(PLUGIN_CAPABILITY_SUBPAGE) };
}
