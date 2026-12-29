import { isRecord, records, str } from './values.js';
import {
  cleanLabel,
  compactDisplayPath,
  compactSearchQuery,
  compactSearchScope,
  describeCommandActions,
  formatTargetList,
  isCommandTitle,
  shortFileLabels,
  stripRoot,
  toolDataKind,
} from './toolTitle.js';
import { normalizeShellCommand } from './shellCommandParsing.js';
import { presentShellCommand } from './shellToolPresentation.js';

// Preserve the public export chain for callers/tests that import these helpers from this module.
export { runCommonPrologueSegmentCount } from './shellCommandParsing.js';
export { compactDisplayPath, compactSearchQuery, compactSearchScope } from './toolTitle.js';

/*
 * Unified one-line presentation for tool calls across all agents (docs/design/DECISIONS.md
 * "工具调用统一四槽位语法与 Shell 语义摘要", docs/design/system/surfaces.md §1.4).
 *
 * Pure functions over a tool event's data — no DOM, no locale strings, no LLM calls — so
 * historical sessions and every client render from the same rules while keeping raw commands,
 * outputs and diffs intact for click-to-expand inspection.
 */

export type ToolVerb =
  | 'Read'
  | 'Edit'
  | 'Write'
  | 'Delete'
  | 'Move'
  | 'Search'
  | 'List'
  | 'Run'
  | 'Git'
  | 'Fetch'
  | 'MCP'
  | 'Plan'
  | 'Ask'
  | 'Send'
  | 'Mode'
  | 'Image'
  | 'Skill'
  | 'Agent'
  | 'Tool';

export type ToolIconKind =
  | 'read'
  | 'edit'
  | 'delete'
  | 'move'
  | 'search'
  | 'execute'
  | 'git'
  | 'fetch'
  | 'mcp'
  | 'skill'
  | 'agent'
  | 'message'
  | 'question'
  | 'plan'
  | 'switch_mode'
  | 'image'
  | 'think'
  | 'other';

export interface ToolRowPresentation {
  icon: ToolIconKind;
  verb: ToolVerb;
  /** Muted interpreter/runtime prefix before the primary target (e.g. `python3`, `node`). */
  prefix?: string;
  primary: string;
  primaryKind: 'path' | 'code' | 'prose';
  /** Muted secondary argument or scope (e.g. search file `gen-contracts.ts`, git arg `main`). */
  secondary?: string;
  /** Line range for file reads (`L155–194`). */
  lineRange?: string;
  /** Line count shown for fallback inline scripts (`28 lines`). */
  lineCount?: number;
  /** Additional sub-commands in a chained shell line (`+2`). */
  extraCommands?: number;
  /** Additional edited files beyond those listed inline (`+4 files`). */
  extraFiles?: number;
  /** Adjacent calls sharing a non-empty `mergeKey` collapse into one row with `×N`. */
  mergeKey?: string;
  /** Generalized `secondary` when merged calls differ only by an ID (e.g. `actions/runs/…/jobs`). */
  mergedSecondary?: string;
}


/** Extract line range like `L155–194` from tool input (`offset`/`limit`) or title (`lines 155-194`). */
function extractLineRange(
  title: string,
  input: Record<string, unknown> | undefined,
  locationLine: number | undefined,
): { range?: string; cleanedTitle: string } {
  const titleMatch = /\s+(?:lines?\s+|L)(\d+)(?:\s*[-–]\s*(\d+))?$/i.exec(title);
  if (titleMatch) {
    const start = titleMatch[1]!;
    const end = titleMatch[2];
    return { range: end ? `L${start}–${end}` : `L${start}`, cleanedTitle: title.slice(0, titleMatch.index).trim() };
  }
  const offset = typeof input?.offset === 'number' && input.offset > 0 ? Math.floor(input.offset) : undefined;
  const limit = typeof input?.limit === 'number' && input.limit > 0 ? Math.floor(input.limit) : undefined;
  if (offset !== undefined && limit !== undefined) {
    return { range: `L${offset}–${offset + limit - 1}`, cleanedTitle: title };
  }
  if (offset !== undefined) return { range: `L${offset}+`, cleanedTitle: title };
  if (typeof locationLine === 'number' && locationLine > 0) return { range: `L${locationLine}`, cleanedTitle: title };
  return { cleanedTitle: title };
}

/** Parse a URL into host (primary) + compact pathname (secondary). */
function presentUrl(rawUrl: string): { primary: string; secondary?: string } {
  try {
    const parsed = new URL(rawUrl);
    const path = `${parsed.pathname}${parsed.search}`.replace(/\/$/, '');
    return {
      primary: parsed.host,
      ...(path && path !== '/' ? { secondary: path.length > 42 ? `${path.slice(0, 40)}…` : path } : {}),
    };
  } catch {
    return { primary: rawUrl.length > 48 ? `${rawUrl.slice(0, 46)}…` : rawUrl };
  }
}

/** Compact step verb for a `device_act` step (never echoes raw user/form input text). */
function summarizeDeviceStep(step: Record<string, unknown>): string | undefined {
  const action = str(step.action);
  if (!action) return undefined;
  if (action === 'scroll' || action === 'swipe') {
    const dir = str(step.direction);
    return dir ? `${action} ${dir}` : action;
  }
  if (action === 'wait_stable' || action === 'wait_for' || action === 'wait_change') return 'wait';
  if (action === 'tap_when') return 'tap';
  if (action === 'type_when') return 'type';
  return action;
}

/** Semantic presentation for Riffet phone/device MCP tools (`device_*`). */
function presentDeviceTool(
  tool: string,
  input: Record<string, unknown> | undefined,
): ToolRowPresentation | undefined {
  if (tool === 'device_observe') {
    const shot = input?.includeScreenshot === true;
    const annotated = shot && input?.annotateRefs === true;
    const since = Boolean(str(input?.since));
    return {
      icon: shot ? 'image' : 'read',
      verb: shot ? 'Image' : 'Read',
      prefix: 'phone',
      primary: shot ? 'screenshot' : since ? 'screen diff' : 'screen',
      primaryKind: 'prose',
      ...(annotated ? { secondary: 'annotated' } : {}),
      mergeKey: shot ? 'mcp:device_observe:shot' : 'mcp:device_observe:tree',
    };
  }
  if (tool === 'device_act') {
    const labels = records(input?.steps).map(summarizeDeviceStep).filter((s): s is string => Boolean(s));
    const shown = labels.slice(0, 3);
    const primary = shown.length ? shown.join(' · ').slice(0, 56) : 'act';
    return {
      icon: 'execute',
      verb: 'Run',
      prefix: 'phone',
      primary,
      primaryKind: 'code',
      ...(labels.length > 3 ? { extraCommands: labels.length - 3 } : {}),
      ...(labels.length === 1 ? { mergeKey: `mcp:device_act:${labels[0]}` } : {}),
    };
  }
  if (tool === 'device_launch_app') {
    const target = str(input?.name) ?? str(input?.package) ?? 'app';
    return {
      icon: 'execute',
      verb: 'Run',
      prefix: 'phone',
      primary: target.slice(0, 56),
      primaryKind: 'code',
      secondary: input?.observe === true ? 'open · observe' : 'open',
    };
  }
  if (tool === 'device_list_apps') {
    const query = str(input?.query);
    return {
      icon: 'search',
      verb: 'List',
      prefix: 'phone',
      primary: (query ?? 'apps').slice(0, 56),
      primaryKind: 'code',
      mergeKey: `mcp:device_list_apps:${query ?? ''}`,
    };
  }
  if (tool === 'device_authorize') {
    const primary = (str(input?.summary) ?? str(input?.action) ?? 'authorize').slice(0, 56);
    const app = str(input?.app);
    return {
      icon: 'question',
      verb: 'Ask',
      prefix: 'phone',
      primary,
      primaryKind: 'prose',
      ...(app ? { secondary: app.slice(0, 40) } : {}),
    };
  }
  if (tool === 'device_help') {
    const topic = str(input?.topic);
    return {
      icon: 'read',
      verb: 'Read',
      prefix: 'phone',
      primary: topic ? `help · ${topic}` : 'help',
      primaryKind: 'prose',
      mergeKey: `mcp:device_help:${topic ?? ''}`,
    };
  }
  if (tool === 'device_notify') {
    const title = str(input?.title) ?? str(input?.body) ?? 'notify';
    return { icon: 'message', verb: 'Send', prefix: 'phone', primary: title.slice(0, 56), primaryKind: 'prose' };
  }
  if (tool === 'device_open_url') {
    const url = str(input?.url);
    const parsed = url ? presentUrl(url) : { primary: 'open url' };
    return {
      icon: 'fetch',
      verb: 'Fetch',
      prefix: 'phone',
      primary: parsed.primary,
      primaryKind: 'code',
      ...(parsed.secondary ? { secondary: parsed.secondary } : {}),
    };
  }
  if (tool === 'device_clipboard_read') {
    return { icon: 'read', verb: 'Read', prefix: 'phone', primary: 'clipboard', primaryKind: 'prose', mergeKey: 'mcp:device_clipboard_read' };
  }
  if (tool === 'device_clipboard_write') {
    return { icon: 'edit', verb: 'Write', prefix: 'phone', primary: 'clipboard', primaryKind: 'prose' };
  }
  if (tool === 'device_take_photo') {
    return { icon: 'image', verb: 'Image', prefix: 'phone', primary: 'photo', primaryKind: 'prose' };
  }
  if (tool === 'device_location') {
    return { icon: 'read', verb: 'Read', prefix: 'phone', primary: 'location', primaryKind: 'prose', mergeKey: 'mcp:device_location' };
  }
  if (tool === 'device_set_alarm') {
    const label = str(input?.label) ?? 'alarm';
    return { icon: 'execute', verb: 'Run', prefix: 'phone', primary: label.slice(0, 56), primaryKind: 'prose' };
  }
  return undefined;
}

/** Parse an MCP tool name (`mcp__plugin_riffet_tools__browser_snapshot` or `server · tool`). */
function parseMcpTool(
  rawName: string,
  input: Record<string, unknown> | undefined,
  allowDotHeuristic: boolean,
): ToolRowPresentation | undefined {
  let server: string | undefined;
  let tool: string | undefined;
  if (rawName.startsWith('mcp__')) {
    const parts = rawName.slice('mcp__'.length).split('__').filter(Boolean);
    if (parts.length >= 2) {
      server = parts[0]!.replace(/^plugin_/, '').replace(/_tools$/, '').replace(/_/g, '-');
      tool = parts.slice(1).join('_');
    }
  } else if (allowDotHeuristic && rawName.includes(' · ') && !/^(?:Read|Search|List|Edit|Write|Run)\b/.test(rawName)) {
    const [left, right] = rawName.split(' · ');
    if (left && right) { server = left.trim(); tool = right.trim(); }
  }
  if (!server || !tool) return undefined;
  // Remote linked-machine tools (`remote_*`): show target machine clearly apart from local Bash/files.
  if (/riffet/i.test(server) && tool.startsWith('remote_')) {
    const target = str(input?.server) ?? 'remote';
    if (tool === 'remote_exec') {
      const cmd = str(input?.command)
        ?? (Array.isArray(input?.argv) ? input.argv.map(v => typeof v === 'string' ? v : '').filter(Boolean).join(' ') : undefined);
      const label = str(input?.label);
      const cwd = str(input?.cwd);
      const primary = (label || (cmd ? cleanLabel(cmd) : 'remote_exec')).slice(0, 56);
      return {
        icon: 'execute',
        verb: 'Run',
        prefix: target,
        primary,
        primaryKind: 'code',
        ...(cwd ? { secondary: cwd.slice(0, 40) } : {}),
      };
    }
    if (tool === 'remote_list') {
      return { icon: 'mcp', verb: 'List', primary: target === 'remote' ? 'remote servers' : target, primaryKind: 'code', mergeKey: `mcp:remote_list:${target}` };
    }
    if (tool === 'remote_wait') {
      const jobId = str(input?.jobId);
      return { icon: 'execute', verb: 'Run', prefix: target, primary: jobId ? `wait ${jobId.slice(0, 12)}` : 'wait remote job', primaryKind: 'code', mergeKey: `mcp:remote_wait:${target}:${jobId ?? ''}` };
    }
    if (tool === 'remote_read') {
      const jobId = str(input?.jobId);
      const pattern = str(input?.pattern);
      const mode = str(input?.mode) ?? (pattern ? 'grep' : 'log');
      return {
        icon: pattern ? 'search' : 'read',
        verb: pattern ? 'Search' : 'Read',
        prefix: target,
        primary: (pattern || (jobId ? `${jobId.slice(0, 12)} (${mode})` : 'remote log')).slice(0, 56),
        primaryKind: 'code',
        ...(pattern && jobId ? { secondary: jobId.slice(0, 12) } : {}),
      };
    }
    if (tool === 'remote_stop') {
      const jobId = str(input?.jobId);
      return { icon: 'execute', verb: 'Run', prefix: target, primary: jobId ? `stop ${jobId.slice(0, 12)}` : 'stop remote job', primaryKind: 'code' };
    }
    if (tool === 'remote_input') {
      const jobId = str(input?.jobId);
      return { icon: 'execute', verb: 'Run', prefix: target, primary: jobId ? `input ${jobId.slice(0, 12)}` : 'input remote job', primaryKind: 'code' };
    }
    if (tool === 'remote_transfer') {
      const dir = str(input?.direction) ?? 'push';
      const remotePath = str(input?.remotePath) ?? str(input?.localPath) ?? 'file';
      return {
        icon: dir === 'pull' ? 'read' : 'edit',
        verb: dir === 'pull' ? 'Read' : 'Write',
        prefix: target,
        primary: remotePath.slice(0, 56),
        primaryKind: 'path',
      };
    }
    if (tool === 'remote_sync') {
      const dir = str(input?.direction) ?? 'push';
      const path = str(input?.remoteDir) ?? str(input?.localDir) ?? 'directory';
      return {
        icon: dir === 'pull' ? 'read' : 'edit',
        verb: dir === 'pull' ? 'Read' : 'Write',
        prefix: target,
        primary: path.slice(0, 56),
        primaryKind: 'path',
        secondary: input?.dryRun === true ? 'sync · dry run' : 'sync',
      };
    }
  }
  if (/riffet/i.test(server) && tool.startsWith('device_')) {
    const presented = presentDeviceTool(tool, input);
    if (presented) return presented;
  }
  // Normalize `riffet / browser_snapshot` -> `browser · snapshot` when tool carries its own domain prefix.
  let label = `${server} · ${tool}`;
  const underscore = tool.indexOf('_');
  if (underscore > 0 && /riffet/i.test(server)) {
    label = `${tool.slice(0, underscore)} · ${tool.slice(underscore + 1)}`;
  }
  const argVal = str(input?.url) ?? str(input?.path) ?? str(input?.query) ?? str(input?.selector) ?? str(input?.name) ?? str(input?.id);
  const secondary = argVal
    ? (/^https?:\/\//.test(argVal) ? argVal.replace(/^https?:\/\//, '').slice(0, 40) : argVal.slice(0, 40))
    : undefined;
  return { icon: 'mcp', verb: 'MCP', primary: label, primaryKind: 'code', ...(secondary ? { secondary } : {}), mergeKey: `mcp:${label}:${secondary ?? ''}` };
}

/**
 * Produce the unified 4-slot presentation for any tool call event across all backends.
 */
export interface DescribeToolRowOptions {
  /** Number of raw lead segments already factored out as run-common prologue. */
  skipLeadingSegments?: number;
}

export function describeToolRow(
  data: Record<string, unknown>,
  fallbackTitle: string,
  root?: string,
  options: DescribeToolRowOptions = {},
): ToolRowPresentation {
  const skipLeadingSegments = options.skipLeadingSegments ?? 0;
  const rawInput = data.rawInput ?? data.input;
  const input = isRecord(rawInput) ? rawInput : undefined;
  const rawCommand = str(input?.command)
    ?? (Array.isArray(input?.command) ? (input.command as unknown[]).join(' ') : undefined)
    ?? str(data.command);
  const command = rawCommand ? normalizeShellCommand(rawCommand, root) : undefined;
  const contents = records(data.content);
  const diffPaths = [...new Set(contents.flatMap(item => item.type === 'diff' && str(item.path) ? [stripRoot(str(item.path)!, root)] : []))];
  const locations = records(data.locations).flatMap(loc => str(loc.path) ? [{ path: stripRoot(str(loc.path)!, root), line: typeof loc.line === 'number' ? loc.line : undefined }] : []);
  const kind = toolDataKind(data);
  const rawToolName = str(data.toolName) ?? str(data.name) ?? '';
  const rawTitle = cleanLabel(str(data.title) ?? rawToolName ?? fallbackTitle).replace(/^`([^`]*)`$/, '$1');
  const description = str(input?.description)?.trim();
  const actions = isRecord(input) ? records(input.commandActions) : [];

  // 1. Subagents keep their dedicated prose row (handled specially by RegularToolRow).
  if (kind === 'agent') {
    return { icon: 'agent', verb: 'Agent', primary: rawTitle || fallbackTitle, primaryKind: 'prose' };
  }

  if (rawToolName.toLowerCase() === 'skill') {
    return { icon: 'skill', verb: 'Skill', primary: str(input?.skill)?.trim() ?? '', primaryKind: 'code' };
  }

  // 2. MCP tools (before generic fallback; ` · ` heuristic is restricted to other/mcp without a command).
  const mcp = parseMcpTool(rawToolName || rawTitle, input, !command && (kind === 'other' || kind === 'mcp'));
  if (mcp) return mcp;

  // 3. Explicit prose description on a shell command (e.g. Claude Bash `description`).
  //    Pure read/search commands without a custom description fall through to structured display.
  if (command && description && !isCommandTitle(description, command) && kind === 'execute') {
    return { icon: 'execute', verb: 'Run', primary: description, primaryKind: 'prose' };
  }

  // 4. Structured Read (native Read tool or single-action read).
  if (kind === 'read' || /^Read\s+/i.test(rawTitle)) {
    const { range, cleanedTitle } = extractLineRange(rawTitle, input, locations[0]?.line);
    if (!cleanedTitle.includes(' · ')) {
      const explicitTarget = str(input?.file_path) ?? str(input?.path);
      if (!explicitTarget && locations.length > 1) {
        const uniqueLocs = [...new Set(locations.map(l => l.path))];
        const labels = shortFileLabels(uniqueLocs);
        return {
          icon: 'read', verb: 'Read',
          primary: labels.slice(0, 2).join(', '),
          primaryKind: 'code',
          ...(uniqueLocs.length > 2 ? { extraFiles: uniqueLocs.length - 2 } : {}),
        };
      }
      const targetRaw = explicitTarget ?? locations[0]?.path
        ?? cleanedTitle.replace(/^Read(?:\s+image)?\s+/i, '').trim();
      if (targetRaw && targetRaw !== 'file' && !targetRaw.includes(', ')) {
        const display = compactDisplayPath(targetRaw, root);
        return {
          icon: 'read', verb: 'Read', primary: display, primaryKind: 'path',
          ...(range ? { lineRange: range } : {}),
          mergeKey: `read:${stripRoot(targetRaw, root)}`,
        };
      }
      if (targetRaw) {
        return { icon: 'read', verb: 'Read', primary: targetRaw, primaryKind: 'code', ...(range ? { lineRange: range } : {}) };
      }
    }
  }

  // 5. Structured Edit / Write / Delete / Move.
  if (kind === 'edit' || kind === 'delete' || kind === 'move' || /^(?:Edit|Write|MultiEdit|NotebookEdit)\s+/i.test(rawTitle)) {
    const verb: ToolVerb = kind === 'delete' ? 'Delete'
      : kind === 'move' ? 'Move'
      : /^(?:Write)\b/i.test(rawToolName || rawTitle) ? 'Write'
      : 'Edit';
    const icon: ToolIconKind = kind === 'delete' ? 'delete' : kind === 'move' ? 'move' : 'edit';
    const paths = diffPaths.length ? diffPaths
      : locations.length ? locations.map(l => l.path)
      : [str(input?.file_path) ?? str(input?.path) ?? str(input?.target_file) ?? rawTitle.replace(/^(?:Edit|Write|MultiEdit|NotebookEdit)\s+/i, '').trim()].filter(Boolean);
    const uniquePaths = [...new Set(paths.map(p => stripRoot(p, root)))];
    if (uniquePaths.length === 1) {
      const target = uniquePaths[0]!;
      return {
        icon, verb, primary: compactDisplayPath(target, root), primaryKind: 'path',
        mergeKey: `${verb.toLowerCase()}:${target}`,
      };
    }
    if (uniquePaths.length > 1) {
      const labels = shortFileLabels(uniquePaths);
      return {
        icon, verb, primary: labels.slice(0, 2).join(', '), primaryKind: 'code',
        ...(uniquePaths.length > 2 ? { extraFiles: uniquePaths.length - 2 } : {}),
      };
    }
  }

  // 6. Web fetch & Web search (normalize Droid/DSH Chinese titles like `抓取 url`, `网页搜索 q`).
  if (kind === 'fetch' || /^WebFetch$/i.test(rawToolName) || /^抓取\s+/.test(rawTitle)) {
    const url = str(input?.url) ?? /^抓取\s+(\S+)/.exec(rawTitle)?.[1] ?? (/^https?:\/\//.test(rawTitle) ? rawTitle : undefined);
    if (url) {
      const { primary, secondary } = presentUrl(url);
      return { icon: 'fetch', verb: 'Fetch', primary, primaryKind: 'code', ...(secondary ? { secondary } : {}), mergeKey: `fetch:${primary}:${secondary ?? ''}` };
    }
    const query = str(input?.query) ?? rawTitle;
    return { icon: 'fetch', verb: 'Search', primary: compactSearchQuery(query), primaryKind: 'code', secondary: 'web' };
  }
  if (/^WebSearch$|^web_search$/i.test(rawToolName) || /^网页搜索\s*/.test(rawTitle)) {
    const query = str(input?.query) ?? rawTitle.replace(/^网页搜索\s*/, '').trim();
    return { icon: 'fetch', verb: 'Search', primary: compactSearchQuery(query || rawTitle), primaryKind: 'code', secondary: 'web' };
  }

  // 7. Shell command (when raw command is present and not already a pure single-read/edit above).
  if (command) {
    // If Codex/Claude reported pure read/search/list `commandActions` of a single kind, use them with our compact Search/List rules.
    const described = actions.length ? describeCommandActions(actions, root) : undefined;
    if (described && described.kind === 'search' && actions.every(a => a.type === 'listFiles')) {
      const targets = [...new Set(actions.map(a => str(a.path)).filter((p): p is string => Boolean(p)))];
      const primary = targets.length === 1 ? (compactSearchScope(targets[0], root) ?? '.') : targets.length > 1 ? formatTargetList(shortFileLabels(targets), 2) : '.';
      return { icon: 'read', verb: 'List', primary, primaryKind: 'code' };
    }
    if (described && described.kind === 'search' && actions.length === 1 && actions[0]?.type === 'search') {
      const query = str(actions[0].query);
      const scope = compactSearchScope(str(actions[0].path), root);
      if (query) {
        return { icon: 'search', verb: 'Search', primary: compactSearchQuery(query), primaryKind: 'code', ...(scope ? { secondary: scope } : {}) };
      }
    }
    return presentShellCommand(rawCommand!, diffPaths, root, skipLeadingSegments);
  }

  // 8. Native Search / Glob / Grep / List tools across Claude, Droid, DSH, Pi, Cursor.
  if (kind === 'search' || /^(?:Search|grep|glob|find|ls|List files)\b/i.test(rawTitle)) {
    if (/^(?:ls|List files)\b/i.test(rawTitle)) {
      const dir = str(input?.target_directory) ?? str(input?.path) ?? locations[0]?.path ?? rawTitle.replace(/^(?:ls|List files)\s*/i, '').trim();
      return { icon: 'read', verb: 'List', primary: compactSearchScope(dir, root) ?? '.', primaryKind: 'code' };
    }
    const rawTargetDir = str(input?.target_directory) ?? str(input?.path) ?? locations[0]?.path;
    const pattern = str(input?.pattern) ?? str(input?.glob_pattern) ?? str(input?.query);
    if (pattern) {
      const trimmedPattern = pattern.trim();
      if (/^\*(?:\/\*+)?$|^\*\*$/.test(trimmedPattern)) {
        return { icon: 'read', verb: 'List', primary: compactSearchScope(rawTargetDir, root) ?? '.', primaryKind: 'code' };
      }
      const scope = compactSearchScope(rawTargetDir, root);
      return { icon: 'search', verb: 'Search', primary: compactSearchQuery(pattern), primaryKind: 'code', ...(scope ? { secondary: scope } : {}) };
    }
    const stripped = rawTitle.replace(/^(?:Search|grep|glob|find)\s+/i, '').trim();
    const inMatch = /^(.+?)\s+in\s+(.+)$/.exec(stripped);
    if (inMatch) {
      const queryPart = inMatch[1]!.trim();
      if (/^\*(?:\/\*+)?$|^\*\*$/.test(queryPart)) {
        return { icon: 'read', verb: 'List', primary: compactSearchScope(inMatch[2], root) ?? '.', primaryKind: 'code' };
      }
      const scope = compactSearchScope(inMatch[2], root);
      return { icon: 'search', verb: 'Search', primary: compactSearchQuery(queryPart), primaryKind: 'code', ...(scope ? { secondary: scope } : {}) };
    }
    if (/^\*(?:\/\*+)?$|^\*\*$/.test(stripped)) {
      return { icon: 'read', verb: 'List', primary: compactSearchScope(rawTargetDir, root) ?? '.', primaryKind: 'code' };
    }
    const scope = compactSearchScope(rawTargetDir, root);
    return { icon: 'search', verb: 'Search', primary: compactSearchQuery(stripped || rawTitle), primaryKind: 'code', ...(scope ? { secondary: scope } : {}) };
  }

  // 9. Workflow / conversation tools (plan, question, message, switch_mode, image_generation).
  if (kind === 'plan') return { icon: 'plan', verb: 'Plan', primary: rawTitle || fallbackTitle, primaryKind: 'prose' };
  if (kind === 'question') return { icon: 'question', verb: 'Ask', primary: rawTitle || fallbackTitle, primaryKind: 'prose' };
  if (kind === 'message') return { icon: 'message', verb: 'Send', primary: rawTitle || fallbackTitle, primaryKind: 'prose' };
  if (kind === 'switch_mode') return { icon: 'switch_mode', verb: 'Mode', primary: rawTitle || fallbackTitle, primaryKind: 'prose' };
  if (kind === 'image_generation') return { icon: 'image', verb: 'Image', primary: rawTitle || fallbackTitle, primaryKind: 'prose' };

  // 10. Generic tool fallback.
  return {
    icon: (kind as ToolIconKind) || 'other',
    verb: 'Tool',
    primary: stripRoot(rawTitle, root) || fallbackTitle,
    primaryKind: 'code',
  };
}

/**
 * Unified 4-slot presentation for a background shell job or background task row.
 * Uses a natural-language title when distinct from the raw command, otherwise summarizes the command.
 */
export function describeJobRow(
  title: string | undefined,
  command: string | undefined,
  root?: string,
): ToolRowPresentation {
  const cleanTitle = title?.trim();
  const cleanCommand = command?.trim();
  if (cleanTitle && !isCommandTitle(stripRoot(cleanTitle, root), cleanCommand && stripRoot(cleanCommand, root))) {
    return { icon: 'execute', verb: 'Run', primary: cleanTitle, primaryKind: 'prose' };
  }
  if (cleanCommand) return presentShellCommand(cleanCommand, [], root);
  return { icon: 'execute', verb: 'Run', primary: cleanTitle || 'shell', primaryKind: 'code' };
}

/** One-line plain string for search-in-page (`findText`) or non-rich surfaces. */
export function formatToolPresentationText(p: ToolRowPresentation): string {
  return [p.verb, p.prefix, p.primary, p.secondary, p.lineRange].filter(Boolean).join(' ');
}
