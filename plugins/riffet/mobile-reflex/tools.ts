import type { AgentToolContext, AgentToolDefinition, AgentToolGroup, AgentToolResult, PluginHost } from '@riffet/plugin-api';
import { REFLEX_HELP } from './help.js';
import { deviceFailure, invokeReflex, jsonResult, optionalDevice, pickImage, previewImageBlock } from './bridge.js';
import { fetchGkdSubscription, GkdUrlError } from './url-fetch.js';
import { observeRules, observeStats } from './status.js';

export const REFLEX_TOOL_GROUP = 'riffet.mobile-reflex/reflex';

const MAX_NODES = 240;

const object = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false,
});

const deviceProp = { device: { type: 'string', description: 'Paired device id. Omit when the conversation has exactly one bound phone.' } };

export const TOOLS: readonly AgentToolDefinition[] = [
  {
    name: 'reflex_snapshot',
    description: 'Capture the current foreground app and a compact accessibility node tree from the paired Android phone, plus a screenshot image. Use it to read exact text/desc/resource-id before writing a selector rule. Returns packageName, activityName and nodes (id/cls/text/desc/viewId/clickable/bounds).',
    inputSchema: object({ ...deviceProp, includeScreenshot: { type: 'boolean', description: 'Attach a screenshot image (default true).' } }),
  },
  {
    name: 'reflex_list_rules',
    description: 'List the reactive reflex rules currently stored on the phone, including id, selectors, scope, cooldown and approval/enabled state.',
    inputSchema: object({ ...deviceProp }),
  },
  {
    name: 'reflex_propose_rule',
    description: 'Send a reflex rule draft to the phone. The draft is persisted unapproved and disabled and can never act remotely; the owner must approve and enable it in the Riffet app on the device. Build selectors from reflex_snapshot and read reflex_help for the syntax.',
    inputSchema: object({
      ...deviceProp,
      rule: {
        type: 'object',
        description: 'Rule draft: id?, name?, category?, appIds[], activityIds?, matches[], anyMatches[], excludeMatches[], fastQuery?, cdMs?, actionDelayMs?, actionMaximum?, isObstacleClear?.',
        additionalProperties: true,
      },
    }, ['rule']),
  },
  {
    name: 'reflex_import_gkd',
    description: 'Import a GKD-style subscription JSON (a subscription object or its JSON string) into the phone as reflex rules. Imported rules are saved unapproved and disabled; the owner approves them on the device.',
    inputSchema: object({
      ...deviceProp,
      subscription: { description: 'GKD subscription JSON: an object, a JSON string, or the raw apps[] payload.', oneOf: [{ type: 'object' }, { type: 'string' }] },
    }, ['subscription']),
  },
  {
    name: 'reflex_import_gkd_url',
    description: 'Fetch a community GKD subscription over http(s) (SSRF-checked, 10s timeout, 1 MiB cap) and forward its raw text to the phone as unapproved disabled drafts. The owner must approve on the device.',
    inputSchema: object({
      ...deviceProp,
      url: { type: 'string', description: 'Absolute http(s) URL of the GKD subscription JSON/JSON5 file.' },
    }, ['url']),
  },
  {
    name: 'reflex_stats',
    description: 'Return the reflex engine counters on the phone: hits, clicks/actions, rate-limit and safety/arbiter blocks.',
    inputSchema: object({ ...deviceProp }),
  },
  {
    name: 'reflex_help',
    description: 'Return the Apache-2.0 Selector syntax and fastQuery authoring guide for reflex rules.',
    inputSchema: object({}),
  },
];

interface SlimNode {
  id?: string; cls?: string; text?: string; desc?: string; viewId?: string; clickable?: boolean;
  depth?: number; bounds?: unknown;
}

/** Project the device's compact tree down to the fields a selector author needs and cap its size. */
export function slimSnapshot(result: Record<string, unknown>): Record<string, unknown> {
  const place = (result.place ?? {}) as Record<string, unknown>;
  const tree = (result.tree ?? {}) as Record<string, unknown>;
  const rawNodes = Array.isArray(tree.nodes) ? tree.nodes as Record<string, unknown>[] : [];
  const nodes: SlimNode[] = rawNodes.slice(0, MAX_NODES).map(node => {
    const slim: SlimNode = {};
    if (typeof node.id === 'string') slim.id = node.id;
    if (typeof node.cls === 'string') slim.cls = node.cls;
    if (typeof node.text === 'string') slim.text = node.text;
    if (typeof node.desc === 'string') slim.desc = node.desc;
    if (typeof node.viewId === 'string') slim.viewId = node.viewId;
    if (typeof node.clickable === 'boolean') slim.clickable = node.clickable;
    if (typeof node.depth === 'number') slim.depth = node.depth;
    if (node.bounds && typeof node.bounds === 'object') slim.bounds = node.bounds;
    return slim;
  });
  const out: Record<string, unknown> = {
    packageName: place.packageName ?? null,
    activityName: place.activityName ?? null,
    capturedAtMs: result.capturedAtMs ?? tree.capturedAtMs ?? null,
    screenWidth: tree.screenWidth ?? null,
    screenHeight: tree.screenHeight ?? null,
    nodeCount: rawNodes.length,
    nodes,
  };
  if (rawNodes.length > MAX_NODES) out.nodesTruncated = `showing first ${MAX_NODES} of ${rawNodes.length} nodes; narrow the app/activity or use a targeted selector`;
  return out;
}

function asObject(value: unknown, error: PluginHost['error'], key: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw error('INVALID_ARGUMENT', `${key} must be an object`, 400);
  return value as Record<string, unknown>;
}

export interface ToolGroupDeps {
  /** Test seam for the SSRF-checked subscription fetch. */
  fetchSubscription?: typeof fetchGkdSubscription;
}

export function toolGroup(host: PluginHost, deps: ToolGroupDeps = {}): AgentToolGroup {
  const fetchSubscription = deps.fetchSubscription ?? fetchGkdSubscription;
  return {
    tools: TOOLS,
    async call(context: AgentToolContext, name: string, args: Record<string, unknown>): Promise<AgentToolResult> {
      const deviceId = optionalDevice(args, host.error);
      const common = { sessionId: context.sessionId, ...(deviceId ? { deviceId } : {}), signal: context.signal };

      if (name === 'reflex_help') {
        return { content: [{ type: 'text', text: REFLEX_HELP }] };
      }

      if (name === 'reflex_snapshot') {
        const includeScreenshot = args.includeScreenshot === undefined ? true : args.includeScreenshot;
        if (typeof includeScreenshot !== 'boolean') throw host.error('INVALID_ARGUMENT', 'includeScreenshot must be a boolean', 400);
        const call = await invokeReflex(host, 'snapshot', { includeScreenshot }, common);
        if (!call.ok) return deviceFailure(call);
        const value = slimSnapshot(call.result ?? {});
        const image = includeScreenshot ? pickImage(call, 'screenshotFileId') : undefined;
        const block = image ? await previewImageBlock(image.path) : undefined;
        if (block) value.hasScreenshot = true;
        return jsonResult(value, block ? [block] : []);
      }

      if (name === 'reflex_list_rules') {
        const call = await invokeReflex(host, 'rules.list', {}, common);
        if (!call.ok) return deviceFailure(call);
        if (call.result) observeRules(call.deviceId, call.result);
        return jsonResult(call.result ?? {});
      }

      if (name === 'reflex_propose_rule') {
        const rule = asObject(args.rule, host.error, 'rule');
        const call = await invokeReflex(host, 'rules.propose', { rule }, common);
        if (!call.ok) return deviceFailure(call);
        const value = {
          ...(call.result ?? {}),
          approval: 'Draft saved on the phone as disabled and unapproved. The owner must approve and enable it in the Riffet app on the device; remote calls can never enable a rule.',
        };
        return jsonResult(value);
      }

      if (name === 'reflex_import_gkd') {
        const subscription = args.subscription;
        const valid = (typeof subscription === 'string' && subscription.trim().length > 0)
          || (subscription && typeof subscription === 'object' && !Array.isArray(subscription));
        if (!valid) throw host.error('INVALID_ARGUMENT', 'subscription must be a non-empty JSON string or an object', 400);
        const call = await invokeReflex(host, 'rules.import_gkd', { subscription }, common);
        if (!call.ok) return deviceFailure(call);
        const value = {
          ...(call.result ?? {}),
          approval: 'Imported rules are unapproved and disabled until the owner approves them on the device.',
        };
        return jsonResult(value);
      }

      if (name === 'reflex_import_gkd_url') {
        const url = args.url;
        if (typeof url !== 'string' || !url.trim()) {
          throw host.error('INVALID_ARGUMENT', 'url must be a non-empty http(s) URL string', 400);
        }
        let fetched;
        try {
          fetched = await fetchSubscription(url.trim(), { signal: context.signal });
        } catch (error) {
          if (error instanceof GkdUrlError) throw host.error(error.code, error.message, error.statusCode);
          throw host.error('FETCH_FAILED', error instanceof Error ? error.message : 'subscription fetch failed', 502);
        }
        const call = await invokeReflex(host, 'rules.import_gkd', { subscription: fetched.text }, common);
        if (!call.ok) return deviceFailure(call);
        const value = {
          ...(call.result ?? {}),
          sourceUrl: fetched.finalUrl,
          bytes: fetched.bytes,
          approval: 'Imported rules are unapproved and disabled until the owner approves them on the device.',
        };
        return jsonResult(value);
      }

      if (name === 'reflex_stats') {
        const call = await invokeReflex(host, 'stats', {}, common);
        if (!call.ok) return deviceFailure(call);
        if (call.result) observeStats(call.deviceId, call.result);
        return jsonResult(call.result ?? {});
      }

      throw host.error('UNKNOWN_TOOL', `Unknown reflex tool ${name}`, 400);
    },
  };
}
