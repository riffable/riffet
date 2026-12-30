import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useLingui } from '@lingui/react/macro';
import { AGENT_CALL_TOOL_GROUP, CODE_HOSTING_TOOL_GROUP, MAIL_TOOL_GROUP, RULE_OFF_PREFIX, SESSION_MESSAGE_TOOL_GROUP, TOOL_PICKER_BUDGET, isScreenDelegationGroup, type DeviceInfo, type LoadedExtensions, type NativeBackendId, type PluginDescriptor, type ServerInfo, type ToolGroupId } from '@contracts';
import type { IconComponent } from '@riffet/plugin-web';
import { IconExternalLink, IconGitPullRequest, IconInbox, IconBot, IconCircleAlert, IconLaptop, IconListChecks, IconMessagesSquare, IconPuzzle, IconRotateCw, IconServer, IconSettings2, IconSmartphone, IconSparkle, IconWrench } from '@/components/icons';
import { Spinner } from '@/components/ui/controls';
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger, MenuSub } from '@/components/ui/dropdown-menu';
import { Tip } from '@/components/ui/tooltip';
import { api } from '@/lib/api';
import { localizedText, usePlugins } from '@/lib/plugins';
import { knownViewIcon } from '@/plugins/registry';
import { viewIcon } from '@/plugins/viewIcons';
import { useLists, useStores } from '../state/stores';
import { whenIdle } from './useEarlierHistory';
import { cn, errorMessage, readStored, writeStored } from '@/lib/utils';
import { boundedCache } from '@/lib/bounded-cache';
import { registerBounded } from '@/lib/cache-registry';

const LAST_PICK_KEY = 'riffet.tool-groups.last';
/** `{ [projectId]: server:* groups }`, in the order the projects were last picked in. */
const SERVER_PICK_KEY = 'riffet.tool-groups.servers';
/** Where the linked servers of conversations without a project are remembered; no project id has this form. */
export const PROJECTLESS_PICK_SCOPE = '(projectless)';
const DEVICE_PREFIX = 'device:';
const CALL_SCREEN_PREFIX = 'call-screen:';
const SERVER_PREFIX = 'server:';
const RULE_PREFIX = RULE_OFF_PREFIX;

/** Whether a backend can have the tools injected at all; the picker is not offered otherwise. */
export const offersRiffetTools = (capabilities?: { supportsRiffetTools?: boolean }) => capabilities?.supportsRiffetTools === true;

export const phoneGroup = (deviceId: string) => `${DEVICE_PREFIX}${deviceId}` as ToolGroupId;
export const serverGroup = (serverId: string) => `${SERVER_PREFIX}${serverId}` as ToolGroupId;

type ScreenAccess = 'delegate' | 'received' | undefined;
type ScreenDevice = Pick<DeviceInfo, 'id' | 'platform'>;

/** Only the owner of an existing local conversation can add either grant. */
function screenOptions(device: ScreenDevice, picked: readonly ToolGroupId[], access: ScreenAccess): ToolGroupId[] {
  if (access !== 'delegate' || device.platform !== 'android' || !picked.includes(phoneGroup(device.id))) return [];
  const share: ToolGroupId = `share-screen:${device.id}`;
  return picked.includes(share) ? [share, `share-open:${device.id}`] : [share];
}

export function toggleToolGroup(
  picked: readonly ToolGroupId[], group: ToolGroupId, on: boolean, phones: readonly ScreenDevice[], access: ScreenAccess,
  available: (id: ToolGroupId) => boolean,
): ToolGroupId[] {
  // Recompute eligibility before adding anything. Re-selecting a device or its screen cannot revive a child grant.
  const rest = picked.filter(id => id !== group);
  const grants = phones.flatMap(device => screenOptions(device, rest, access));
  const delegation = isScreenDelegationGroup(group);
  if (on && delegation && !grants.includes(group)) return [...picked];
  const kept = rest.filter(id => id.startsWith(CALL_SCREEN_PREFIX) ||
    (isScreenDelegationGroup(id) ? grants.includes(id) : delegation || available(id)));
  return on ? [...kept, group] : kept;
}

/** Riffet's own tools are always injected; a pick only names phones. Older snapshots may still carry `riffet.core`. */
export const phoneGroups = (groups: readonly string[]): ToolGroupId[] => groups.filter((id): id is ToolGroupId => id.startsWith(DEVICE_PREFIX));
export const serverGroups = (groups: readonly string[]): ToolGroupId[] => groups.filter((id): id is ToolGroupId => id.startsWith(SERVER_PREFIX));

/** A plugin's agent tools, `<pluginId>/<name>` (docs/BROWSER.md §2). */
const isPluginGroup = (id: string) => /^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9.-]*\/[a-z0-9][a-z0-9.-]*$/.test(id);
/** What a pick may name: phones, explicitly mounted linked servers, plugin tool groups, calling any Agent and messaging any conversation. */
const pickedGroups = (groups: readonly string[]): ToolGroupId[] => groups.filter((id): id is ToolGroupId => id.startsWith(DEVICE_PREFIX) || id.startsWith(SERVER_PREFIX) || isPluginGroup(id) || id === AGENT_CALL_TOOL_GROUP || id === SESSION_MESSAGE_TOOL_GROUP || id === MAIL_TOOL_GROUP || id === CODE_HOSTING_TOOL_GROUP);

/**
 * Linked servers this conversation may mount for remote command execution: online, compatible peers that
 * allow this server to operate them, plus any already selected in `value` so they can still be cleared.
 */
export function useLinkableServers(value: readonly string[], enabled = true): { servers: ServerInfo[]; available: ToolGroupId[]; offered: boolean } {
  const all = useLists((state) => state.servers);
  const linkedStatus = useLists((state) => state.linkedStatus);
  if (!enabled) return { servers: [], available: [], offered: false };
  const selected = new Set(serverGroups(value));
  const servers = all.filter((item) => {
    if (item.self) return false;
    const online = item.online && linkedStatus[item.id] !== 'offline';
    const usable = online && item.compatible && item.outbound;
    return usable || selected.has(serverGroup(item.id));
  });
  const available = servers
    .filter((item) => item.online && linkedStatus[item.id] !== 'offline' && item.compatible && item.outbound)
    .map((item) => serverGroup(item.id));
  return { servers, available, offered: servers.length > 0 };
}

/**
 * The tool groups of the plugins that are on, plus any the value already names whose plugin is off now
 * (so the pick can be cleared). `available` lists only the usable ones.
 */
export function usePluginToolGroups(value: readonly string[]): { rows: Array<{ id: ToolGroupId; name: string; off: boolean; icon: IconComponent }>; available: ToolGroupId[] } {
  const plugins = usePlugins();
  const rows: Array<{ id: ToolGroupId; name: string; off: boolean; icon: IconComponent }> = [];
  for (const plugin of plugins ?? []) {
    for (const group of plugin.declared?.agentTools ?? []) {
      const id = group.id as ToolGroupId;
      if (plugin.enabled || value.includes(id)) rows.push({ id, name: localizedText(group.title) ?? group.id, off: !plugin.enabled, icon: pluginGlyph(plugin) });
    }
  }
  return { rows, available: rows.filter((row) => !row.off).map((row) => row.id) };
}

/** A tool group has no glyph of its own on the web; its plugin's first view with one stands for it. */
function pluginGlyph(plugin: PluginDescriptor): IconComponent {
  for (const view of plugin.declared?.views ?? []) {
    const known = knownViewIcon(view.id);
    if (known || view.icon?.svg) return viewIcon({ id: view.id, icon: known ?? 'wrench', iconSvg: !known && Boolean(view.icon?.svg) });
  }
  return IconPuzzle;
}

type ServerPicks = Record<string, ToolGroupId[]>;

function readServerPicks(): ServerPicks {
  try {
    const parsed = JSON.parse(readStored(SERVER_PICK_KEY) || '{}') as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).flatMap(([projectId, groups]) => Array.isArray(groups)
      ? [[projectId, serverGroups(groups.filter((item): item is string => typeof item === 'string'))]] : []));
  } catch { return {}; }
}

/**
 * A new conversation starts with what the last one on this browser was given. Linked servers are remembered per
 * project only (docs/SERVER-LINKS.md §8): another project's conversations do not inherit a machine.
 */
export function lastToolGroups(projectId?: string): ToolGroupId[] {
  let general: ToolGroupId[] = [];
  try {
    const parsed = JSON.parse(readStored(LAST_PICK_KEY) || '[]') as unknown;
    if (Array.isArray(parsed)) general = pickedGroups(parsed.filter((item): item is string => typeof item === 'string')).filter((id) => !id.startsWith(SERVER_PREFIX));
  } catch { /* Storage may be unavailable. */ }
  return projectId ? [...general, ...(readServerPicks()[projectId] ?? [])] : general;
}

/** Keeps the linked servers last picked in [projectId] (or `PROJECTLESS_PICK_SCOPE`); the projects picked longest ago are forgotten first. */
export function rememberServerGroups(projectId: string, groups: readonly string[]): void {
  const picks = readServerPicks();
  delete picks[projectId];
  const servers = serverGroups(groups);
  if (servers.length) picks[projectId] = servers;
  const kept = Object.entries(picks).slice(-TOOL_PICKER_BUDGET.rememberedProjects);
  writeStored(SERVER_PICK_KEY, kept.length ? JSON.stringify(Object.fromEntries(kept)) : undefined);
}

export function rememberToolGroups(groups: readonly ToolGroupId[], projectId?: string): void {
  writeStored(LAST_PICK_KEY, JSON.stringify(pickedGroups(groups).filter((id) => !id.startsWith(SERVER_PREFIX))));
  if (projectId) rememberServerGroups(projectId, groups);
}

/*
 * The paired devices, read once per page and again when the server says they changed (a phone came
 * online or went offline), the menu opens or the window regains focus. Whether the picker is offered
 * depends on them, so the composer that hosts it reads the same copy.
 */
let cached: DeviceInfo[] | undefined;
let inflight: Promise<void> | undefined;
const listeners = new Set<() => void>();

function refreshDevices(): Promise<void> {
  inflight ??= api.devices()
    .then(({ devices }) => { cached = devices; listeners.forEach((listener) => listener()); })
    .finally(() => { inflight = undefined; });
  return inflight;
}

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const snapshot = () => cached;

/**
 * The phones a conversation can be given: those online and allowing control, plus any the value
 * already names (so a pick can still be unticked after the phone went offline or stopped allowing
 * it). `offered` is false when there is nothing to pick, and the caller then leaves the picker out.
 */
export function useControllablePhones(value: readonly string[]): { phones: DeviceInfo[]; offered: boolean } {
  const devices = useSyncExternalStore(subscribe, snapshot);
  const { lists } = useStores();
  useEffect(() => {
    const refresh = () => { refreshDevices().catch(() => { /* The picker reports it when opened. */ }); };
    if (!cached) refresh();
    const offDevices = lists.onDevices(refresh);
    window.addEventListener('focus', refresh);
    return () => { offDevices(); window.removeEventListener('focus', refresh); };
  }, [lists]);
  const named = phoneGroups(value);
  const received = value.filter((id) => id.startsWith(CALL_SCREEN_PREFIX)).map((id) => id.slice(CALL_SCREEN_PREFIX.length));
  const phones = (devices ?? []).filter((device) => device.platform && ((device.allowControl && device.online) || named.includes(phoneGroup(device.id)) || received.includes(device.id)));
  // Until the first answer, a value that names a phone keeps the picker where it was.
  return { phones, offered: phones.length > 0 || received.length > 0 || (!devices && named.length > 0) };
}

export type ExtensionToggles = { mcp: boolean; skills: boolean };

/** Which kinds of installed extensions a conversation on this backend can switch off, if any. */
export function offersExtensionToggles(capabilities?: { extensionToggles?: ExtensionToggles }): ExtensionToggles | undefined {
  const toggles = capabilities?.extensionToggles;
  return toggles && (toggles.mcp || toggles.skills) ? toggles : undefined;
}

/** What the extension rows are read for and written to: member sessions can load different skills in the same project. */
export interface ExtensionPick {
  backendId: NativeBackendId;
  profileId?: string;
  projectId: string;
  sessionId?: string;
  toggles: ExtensionToggles;
  /** `mcp:<name>` / `skill:<name>` items switched off. */
  off: readonly string[];
  onChange: (next: string[]) => void;
}

const MCP_PREFIX = 'mcp:';
const SKILL_PREFIX = 'skill:';

/*
 * What a launch would load, read when the menu opens (the server probes the CLI, which takes a few
 * seconds, and caches for five minutes). A short copy here makes reopening instant.
 */
const LOADED_FRESH_MS = 60_000;
const loadedCache = boundedCache<string, { at: number; data: LoadedExtensions }>({ limit: 32 });
registerBounded('loaded-extensions', loadedCache, 32);
// perf-rules: allow in-flight loaded-extension requests coalesced by backend/profile/project key; the entry is deleted in finally when the request settles
const loadedInflight = new Map<string, Promise<LoadedExtensions>>();
const loadedListeners = new Set<() => void>();
const subscribeLoaded = (listener: () => void) => { loadedListeners.add(listener); return () => { loadedListeners.delete(listener); }; };

const loadedKey = (pick: ExtensionPick) => JSON.stringify([pick.backendId, pick.profileId ?? '', pick.projectId, pick.sessionId]);

function readLoaded(pick: ExtensionPick): Promise<LoadedExtensions> {
  const key = loadedKey(pick);
  const hit = loadedCache.get(key);
  if (hit && Date.now() - hit.at < LOADED_FRESH_MS) return Promise.resolve(hit.data);
  let inflight = loadedInflight.get(key);
  if (!inflight) {
    inflight = api.loadedExtensions(pick.backendId, pick.profileId, pick.sessionId ? { sessionId: pick.sessionId, view: 'launch' } : pick.projectId)
      .then((data) => { loadedCache.set(key, { at: Date.now(), data }); loadedListeners.forEach((listener) => listener()); return data; })
      .finally(() => { loadedInflight.delete(key); });
    loadedInflight.set(key, inflight);
  }
  return inflight;
}

function useLoadedExtensions(pick: ExtensionPick | undefined, open: boolean) {
  const key = pick ? loadedKey(pick) : undefined;
  const [state, setState] = useState<{ key?: string; data?: LoadedExtensions; failed?: boolean }>({});
  const [attempt, setAttempt] = useState(0);
  const pickRef = useRef(pick);
  pickRef.current = pick;
  useEffect(() => {
    const current = pickRef.current;
    if (!open || !current || !key) return;
    let live = true;
    setState((prev) => (prev.key === key ? { key, data: prev.data } : { key, data: loadedCache.get(key)?.data }));
    readLoaded(current)
      .then((data) => { if (live) setState({ key, data }); })
      .catch(() => { if (live) setState((prev) => ({ key, ...(prev.key === key && prev.data ? { data: prev.data } : {}), failed: true })); });
    return () => { live = false; };
  }, [open, key, attempt]);
  const own = state.key === key ? state : undefined;
  const data = own?.data ?? (key ? loadedCache.get(key)?.data : undefined);
  const failed = own?.failed === true && !own.data;
  return { data, failed, loading: Boolean(key) && !data && !failed, retry: () => { setState({ key }); setAttempt((value) => value + 1); } };
}

/**
 * Whether the extension rows would have anything: a listed MCP server or skill the backend can switch,
 * or one already switched off. The list is read once the page is idle, behind everything the
 * conversation needs; until it lands, or when the read fails, nothing is offered on its account.
 */
export function useExtensionsOffered(pick: ExtensionPick | undefined): boolean {
  const key = pick ? loadedKey(pick) : undefined;
  const data = useSyncExternalStore(subscribeLoaded, () => (key ? loadedCache.get(key)?.data : undefined));
  const pickRef = useRef(pick);
  pickRef.current = pick;
  useEffect(() => {
    if (!key) return;
    return whenIdle(() => {
      const current = pickRef.current;
      if (current) readLoaded(current).catch(() => { /* The menu reports it when opened. */ });
    });
  }, [key]);
  if (!pick) return false;
  const has = (on: boolean, listed: readonly unknown[] | undefined, prefix: string) => on && (Boolean(listed?.length) || pick.off.some((item) => item.startsWith(prefix)));
  return has(pick.toggles.mcp, data?.mcp, MCP_PREFIX) || has(pick.toggles.skills, data?.skills, SKILL_PREFIX);
}

/** The listed names plus any already switched off that the list no longer has, so they can be switched back on. */
function extensionRows(listed: readonly string[] | undefined, off: readonly string[], prefix: string): string[] {
  const names = [...(listed ?? [])];
  for (const item of off) if (item.startsWith(prefix) && !names.includes(item.slice(prefix.length))) names.push(item.slice(prefix.length));
  return names;
}

/**
 * Set by the composer around its attach (+) menu: there the picker is a submenu row rather than a
 * button of its own on the toolbar.
 */
export const ToolsPickerInMenu = createContext(false);

export interface RulePickItem {
  id: string;
  name: string;
  reason: string;
}

export interface RulePick {
  items: readonly RulePickItem[];
  off: readonly string[];
  onChange: (next: string[]) => void;
  onManage?: () => void;
}

/**
 * The plugin tools (the browser) and phones a conversation's agent may use (a phone's consent lives on the
 * phone, never here), and the MCP servers and skills it keeps. Riffet's own tools need no pick.
 */
export function ToolsPicker({ value, onChange, extensions, rules, agents, servers: allowServers = false, screenAccess, disabled, footnote, ruleFootnote, onError }: {
  value: readonly ToolGroupId[];
  onChange: (next: ToolGroupId[]) => void;
  /** The conversation's Agent can call other Agents (docs/AGENT-CALLS.md): offers letting it call any of them. */
  agents?: boolean;
  /** Local conversations may mount linked servers for `remote_exec`; disabled on remote conversations to prevent chaining. */
  servers?: boolean;
  /** Only an existing local conversation can delegate. A callee may revoke its own grant. */
  screenAccess?: ScreenAccess;
  /** Absent when the backend cannot switch extensions or the conversation has no project to read them from. */
  extensions?: ExtensionPick;
  /** Workbench conversation rules matching the current session context. */
  rules?: RulePick;
  disabled?: boolean;
  /** Shown under the rows once something is switched, for a change the running CLI does not have yet. */
  footnote?: string;
  /** Shown under the rows when only conversation rules changed. */
  ruleFootnote?: string;
  onError?: (message: string) => void;
}) {
  const { t } = useLingui();
  const inMenu = useContext(ToolsPickerInMenu);
  const [open, setOpen] = useState(false);
  // Whether launch settings vs rule-only settings changed since opening; drives the footnote shown.
  const [changedKind, setChangedKind] = useState<'none' | 'rules' | 'launch'>('none');
  const picked = value;
  const received = picked.filter((id) => id.startsWith(CALL_SCREEN_PREFIX));
  const { phones } = useControllablePhones(value);
  const pluginGroups = usePluginToolGroups(value);
  const linkedServers = useLinkableServers(value, allowServers);
  const linkedStatus = useLists((state) => state.linkedStatus);
  const errorRef = useRef(onError);
  errorRef.current = onError;
  const loaded = useLoadedExtensions(extensions, open);

  const load = () => {
    refreshDevices().catch((error) => errorRef.current?.(errorMessage(error, t`无法读取设备`)));
  };

  const toggle = (group: ToolGroupId, on: boolean) => {
    onChange(toggleToolGroup(picked, group, on, phones, screenAccess, id =>
      id === AGENT_CALL_TOOL_GROUP || id === SESSION_MESSAGE_TOOL_GROUP || id === MAIL_TOOL_GROUP || id === CODE_HOSTING_TOOL_GROUP
      || phones.some((device) => phoneGroup(device.id) === id)
      || linkedServers.servers.some((server) => serverGroup(server.id) === id)
      || pluginGroups.rows.some((row) => row.id === id)
    ));
  };

  const off = extensions?.off ?? rules?.off ?? [];
  const toggleExtension = (item: string, on: boolean) => {
    if (!extensions) return;
    extensions.onChange(on ? off.filter((entry) => entry !== item) : off.includes(item) ? [...off] : [...off, item]);
  };
  const toggleRule = (id: string, on: boolean) => {
    if (!rules) return;
    const item = `${RULE_PREFIX}${id}`;
    rules.onChange(on ? off.filter((entry) => entry !== item) : off.includes(item) ? [...off] : [...off, item]);
  };
  const mcpRows = extensions?.toggles.mcp ? extensionRows(loaded.data?.mcp.map((entry) => entry.name), off, MCP_PREFIX) : [];
  const skillRows = extensions?.toggles.skills ? extensionRows(loaded.data?.skills.map((entry) => entry.name), off, SKILL_PREFIX) : [];
  const ruleRows = rules?.items ?? [];
  const toolCount = new Map(loaded.data?.mcp.map((entry) => [entry.name, entry.tools] as const));
  const offCount = off.filter((item) => (
    (extensions?.toggles.mcp && item.startsWith(MCP_PREFIX))
    || (extensions?.toggles.skills && item.startsWith(SKILL_PREFIX))
    || (ruleRows.some((rule) => `${RULE_PREFIX}${rule.id}` === item))
  )).length;

  const label = t`技能与工具`;
  const rows = phones.flatMap((device) => {
    const id = phoneGroup(device.id);
    const selected = picked.includes(id);
    if (received.length && !selected) return [];
    const row = { id, name: t`控制 ${device.name}`, offline: !device.online, icon: device.platform === 'mac' ? IconLaptop : IconSmartphone };
    const [share, openGrant] = screenOptions(device, picked, screenAccess);
    const deviceRows = [row];
    if (share) deviceRows.push({ id: share, name: t`允许委派 ${device.name} 主屏`, offline: false, icon: IconBot });
    if (openGrant) deviceRows.push({ id: openGrant, name: t`允许委派时打开指定应用和链接`, offline: false, icon: IconExternalLink });
    return deviceRows;
  });
  if (screenAccess === 'received') {
    for (const id of received) {
      const deviceId = id.slice(CALL_SCREEN_PREFIX.length);
      const name = phones.find((device) => device.id === deviceId)?.name ?? deviceId;
      rows.push({ id, name: t`首轮主屏授权 · ${name}`, offline: false, icon: IconSmartphone });
    }
  }
  const serverRows = linkedServers.servers.map((server) => {
    const online = server.online && linkedStatus[server.id] !== 'offline';
    const status = !online ? t`离线` : !server.compatible ? t`版本不兼容` : !server.outbound ? t`未允许` : undefined;
    return { id: serverGroup(server.id), name: server.name, alias: server.alias, status };
  });
  // A revoked phone has no row, so it is not counted; until the list arrives, every pick is.
  const phonePicks = phoneGroups(picked);
  const serverPicks = serverGroups(picked);
  const count = rows.filter((row) => picked.includes(row.id)).length + (phones.length ? 0 : phonePicks.length)
    + serverPicks.filter((id) => serverRows.some((row) => row.id === id)).length
    + picked.filter((id) => pluginGroups.available.includes(id) || (agents && (id === AGENT_CALL_TOOL_GROUP || id === SESSION_MESSAGE_TOOL_GROUP || id === MAIL_TOOL_GROUP || id === CODE_HOSTING_TOOL_GROUP))).length;
  const n = offCount;
  // With switches and nothing changed, everything installed is on: 默认, not 未开启.
  const summary = [count ? t`${count} 项` : '', offCount ? t`已关 ${n}` : ''].filter(Boolean).join(' · ') || (extensions || ruleRows.length ? t`默认` : t`未开启`);
  const checkboxRow = (key: string, Icon: IconComponent, checked: boolean, name: string, onCheckedChange: (on: boolean) => void, trailing?: ReactNode, kind: 'launch' | 'rules' = 'launch') => (
    <DropdownMenuCheckboxItem key={key} checked={checked} textValue={name} onCheckedChange={(on) => { setChangedKind((current) => current === 'launch' || kind === 'launch' ? 'launch' : 'rules'); onCheckedChange(on); }} onSelect={(event) => event.preventDefault()}>
      <Icon />
      <span className="min-w-0 flex-1 truncate">{name}</span>
      {trailing}
    </DropdownMenuCheckboxItem>
  );
  const note = (text: string) => <span className="max-w-28 shrink-0 truncate text-xs text-fg-3">{text}</span>;
  // Each kind is a section of its own, separated by a rule; a section with nothing to pick is left out.
  const sections: Array<{ key: string; title: string; rows: ReactNode[] }> = [
    {
      key: 'riffet', title: t`协作`, rows: agents ? [
        checkboxRow(AGENT_CALL_TOOL_GROUP, IconBot, picked.includes(AGENT_CALL_TOOL_GROUP), t`调用其他 Agent`, (on) => toggle(AGENT_CALL_TOOL_GROUP, on)),
        checkboxRow(SESSION_MESSAGE_TOOL_GROUP, IconMessagesSquare, picked.includes(SESSION_MESSAGE_TOOL_GROUP), t`给其他会话发消息`, (on) => toggle(SESSION_MESSAGE_TOOL_GROUP, on)),
        checkboxRow(MAIL_TOOL_GROUP, IconInbox, picked.includes(MAIL_TOOL_GROUP), t`邮箱（读邮件、起草、审批发信）`, (on) => toggle(MAIL_TOOL_GROUP, on)),
        checkboxRow(CODE_HOSTING_TOOL_GROUP, IconGitPullRequest, picked.includes(CODE_HOSTING_TOOL_GROUP), t`代码托管（MR、CI、仓库、审批操作）`, (on) => toggle(CODE_HOSTING_TOOL_GROUP, on)),
      ] : [],
    },
    { key: 'plugins', title: t`插件`, rows: pluginGroups.rows.map((row) => checkboxRow(row.id, row.icon, picked.includes(row.id), row.name, (on) => toggle(row.id, on), row.off && note(t`已停用`))) },
    { key: 'devices', title: t`设备`, rows: rows.map((row) => checkboxRow(row.id, row.icon, picked.includes(row.id), row.name, (on) => toggle(row.id, on), row.offline && note(t`离线`))) },
    {
      key: 'servers', title: t`互联机器`, rows: serverRows.map((row) => checkboxRow(
        row.id, IconServer, picked.includes(row.id), row.name, (on) => toggle(row.id, on),
        row.status ? note(row.status) : row.alias && row.alias !== row.name && <span className="max-w-28 shrink-0 truncate font-mono text-2xs text-fg-4">{row.alias}</span>,
      )),
    },
    {
      key: 'mcp', title: t`MCP`, rows: mcpRows.map((name) => {
        const tools = toolCount.get(name);
        return checkboxRow(`${MCP_PREFIX}${name}`, IconWrench, !off.includes(`${MCP_PREFIX}${name}`), name, (on) => toggleExtension(`${MCP_PREFIX}${name}`, !on),
          tools !== undefined && <span className="shrink-0 text-xs tabular-nums text-fg-3">{tools}</span>);
      }),
    },
    { key: 'skills', title: t`Skills`, rows: skillRows.map((name) => checkboxRow(`${SKILL_PREFIX}${name}`, IconSparkle, !off.includes(`${SKILL_PREFIX}${name}`), name, (on) => toggleExtension(`${SKILL_PREFIX}${name}`, !on))) },
    {
      key: 'rules',
      title: t`对话规则`,
      rows: ruleRows.length > 0 ? [
        ...ruleRows.map((rule) => checkboxRow(
          `${RULE_PREFIX}${rule.id}`,
          IconListChecks,
          !off.includes(`${RULE_PREFIX}${rule.id}`),
          rule.name,
          (on) => toggleRule(rule.id, !on),
          note(rule.reason),
          'rules',
        )),
        ...(rules?.onManage ? [
          <DropdownMenuItem key="rules:manage" onSelect={() => rules.onManage?.()}>
            <IconSettings2 />
            <span className="text-fg-2">{t`管理规则…`}</span>
          </DropdownMenuItem>,
        ] : []),
      ] : [],
    },
  ].filter((section) => section.rows.length > 0);
  const shownFootnote = changedKind === 'launch' ? footnote : changedKind === 'rules' ? ruleFootnote : undefined;
  const items = (
    <>
      {sections.map((section, index) => (
        <DropdownMenuGroup key={section.key}>
          {index > 0 && <DropdownMenuSeparator />}
          <DropdownMenuLabel>{section.title}</DropdownMenuLabel>
          {section.rows}
        </DropdownMenuGroup>
      ))}
      {extensions && open && loaded.loading && (
        <div className="flex min-h-11 items-center px-3 md:min-h-8 md:px-2"><Spinner /></div>
      )}
      {extensions && open && loaded.failed && (
        <DropdownMenuItem onSelect={(event) => { event.preventDefault(); loaded.retry(); }}>
          <IconCircleAlert />
          <span className="min-w-0 flex-1 truncate text-fg-3">{t`无法读取技能与工具`}</span>
          <span className="shrink-0 text-xs">{t`重试`}</span>
        </DropdownMenuItem>
      )}
      {shownFootnote && (
        <>
          <DropdownMenuSeparator />
          <div className="flex items-start gap-2 px-3 py-2 text-xs text-fg-3 md:px-2 md:py-1.5 [&_svg]:mt-px [&_svg]:size-3.5 [&_svg]:shrink-0">
            <IconRotateCw />
            <span>{shownFootnote}</span>
          </div>
        </>
      )}
    </>
  );
  if (inMenu) {
    // Says what is on only when something differs from the default.
    // align="end" grows the flyout upward from the last row; alignOffset -4 (menuSurface's p-1
    // bottom padding) flushes its outer bottom edge with the parent menu's outer bottom edge.
    return (
      <MenuSub icon={<IconPuzzle />} label={label} value={count || offCount ? summary : undefined} disabled={disabled} align="end" alignOffset={-4} onOpenChange={(next) => { setOpen(next); if (next) { setChangedKind('none'); load(); } }} className="w-[min(22rem,calc(100vw-24px))]">
        {items}
      </MenuSub>
    );
  }
  return (
    <DropdownMenu open={open} onOpenChange={(next) => { setOpen(next); if (next) { setChangedKind('none'); load(); } }}>
      <Tip label={label}>
        <DropdownMenuTrigger
          aria-label={label}
          disabled={disabled}
          className={cn(
            'inline-flex h-11 min-w-0 items-center gap-1.5 rounded-control px-2 text-sm text-fg-3 outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-50 disabled:hover:bg-transparent data-[state=open]:bg-hover data-[state=open]:text-fg md:h-7 md:min-w-7 md:justify-center md:px-1.5 md:text-xs [&_svg]:size-4 [&_svg]:shrink-0',
            count > 0 && 'text-fg-2',
          )}
        >
          <IconPuzzle />
          {/* In the mobile sheet the section heading already names the picker, so the button says what is on. */}
          <span className="min-w-0 flex-1 truncate text-left md:hidden">{summary}</span>
          {count > 0 && <span className="hidden tabular-nums md:inline">{count}</span>}
        </DropdownMenuTrigger>
      </Tip>
      <DropdownMenuContent side="top" align="start" className="w-[min(22rem,calc(100vw-24px))] overflow-y-auto">
        {items}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
