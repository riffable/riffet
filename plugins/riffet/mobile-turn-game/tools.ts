import type { AgentToolContext, AgentToolDefinition, AgentToolGroup, AgentToolResult, PluginHost } from '@riffet/plugin-api';
import { deviceFailure, gridImageBlock, invokeTurnGame, jsonResult, optionalDevice, pickBoardImage } from './bridge.js';

export const TURN_GAME_TOOL_GROUP = 'riffet.mobile-turn-game/turn-game';

const object = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false,
});

const deviceProp = { device: { type: 'string', description: 'Paired device id. Omit when the conversation has exactly one bound phone.' } };
const drawGridProp = { drawGrid: { type: 'boolean', description: 'Overlay the 0–999 coordinate grid on the board image (default true). Set false for the raw frame.' } };

const actionSchema = {
  type: 'object', additionalProperties: true,
  description: [
    'One card action. Coordinates are normalized 0–999 (see the grid image).',
    'tap: {type:"tap", point:{x,y}, holdMs?}',
    'drag_card: {type:"drag_card", from:{x,y}, to:{x,y}, arcHeight?, durationMs?}',
    'select_and_play: {type:"select_and_play", cardPoints:[{x,y}...], confirmPoint:{x,y}, tapDelayMs?}',
    'wait_stable: {type:"wait_stable", roi?:{left,top,right,bottom} in 0..999, timeoutMs?}',
  ].join(' '),
};

export const TOOLS: readonly AgentToolDefinition[] = [
  {
    name: 'game_observe_board',
    description: 'Capture the current turn-based card-game board on the paired phone and return it with a 0–999 coordinate grid overlaid (lines/labels every 100). Use the grid to read tap/drag coordinates; the result also names the matched profile and foreground package. The phone must have the game package owner-approved.',
    inputSchema: object({
      ...deviceProp,
      profileId: { type: 'string', description: 'Built-in or custom profile id (hearthstone, doudizhu, mahjong, generic). Defaults to the profile matching the foreground package.' },
      maxEdge: { type: 'integer', minimum: 64, maximum: 4096, description: 'Capture long edge in pixels (default 1024).' },
      ...drawGridProp,
    }),
  },
  {
    name: 'game_wait_turn',
    description: 'Wait until the watched board regions change (it becomes the Agent\'s turn / a new state), then return the change ratio and the latest board frame with the coordinate grid. Baseline is the last observe_board frame. Use rois to focus on the end-turn button, hand or claim prompts.',
    inputSchema: object({
      ...deviceProp,
      profileId: { type: 'string' },
      rois: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'Rects {left,top,right,bottom} in 0..999 (or [l,t,r,b]). Defaults to the profile turn-watch regions.' },
      minChangeRatio: { type: 'number', minimum: 0, maximum: 1, description: 'Pixel-change threshold (default from profile, ~0.05).' },
      timeoutSeconds: { type: 'integer', minimum: 1, maximum: 100, description: 'How long to wait for a change (default 30).' },
      ...drawGridProp,
    }),
  },
  {
    name: 'game_play',
    description: 'Execute a sequence of card actions on the board inside one exclusive gesture lease, with a safety re-check before every action, then optionally capture the settled board with the coordinate grid. Actions support tap, drag_card, select_and_play and wait_stable; coordinates are normalized 0–999 as read from the grid image.',
    inputSchema: object({
      ...deviceProp,
      actions: { type: 'array', minItems: 1, items: actionSchema, description: 'Ordered actions; each is lowered to taps/drags by the phone.' },
      observeAfter: { type: 'boolean', description: 'Capture the board after the sequence settles (default true).' },
      settleMode: { type: 'string', enum: ['frame_stable', 'delay', 'none'], description: 'How to wait after actions (default frame_stable).' },
      ...drawGridProp,
    }, ['actions']),
  },
  {
    name: 'game_profiles',
    description: 'List built-in and custom game profiles, or upsert one calibrated profile when upsert is given. Profiles define package names, orientation, turn-watch ROIs, hand/board regions, the end-turn point and settle/change thresholds.',
    inputSchema: object({
      ...deviceProp,
      upsert: { type: 'object', additionalProperties: true, description: 'Profile to save: {id,name,packageNames[],orientation:"landscape"|"portrait",turnWatchRois[],handRoi?,boardRoi?,endTurnPoint?,defaultSettleMs?,minChangeRatio?}.' },
    }),
  },
  {
    name: 'game_status',
    description: 'Query the turn-game plugin on the phone: owner-approved game packages (allowlist), available profile ids, whether a baseline frame exists, and the current foreground package/activity.',
    inputSchema: object({ ...deviceProp }),
  },
];

function boolArg(args: Record<string, unknown>, key: string, error: PluginHost['error'], fallback: boolean): boolean {
  if (args[key] === undefined) return fallback;
  if (typeof args[key] !== 'boolean') throw error('INVALID_ARGUMENT', `${key} must be a boolean`, 400);
  return args[key] as boolean;
}

function intArg(args: Record<string, unknown>, key: string, min: number, max: number, error: PluginHost['error']): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw error('INVALID_ARGUMENT', `${key} must be an integer from ${min} to ${max}`, 400);
  }
  return value;
}

async function withBoardImage(
  call: Awaited<ReturnType<typeof invokeTurnGame>>,
  drawGrid: boolean,
): Promise<AgentToolResult> {
  if (!call.ok) return deviceFailure(call);
  const value: Record<string, unknown> = { ...(call.result ?? {}) };
  const image = drawGrid ? pickBoardImage(call) : undefined;
  const block = image ? await gridImageBlock(image.path) : undefined;
  value.gridOverlaid = Boolean(block);
  if (block) value.coordinateSpace = 'normalized 0..999; lines every 100, labels are the coordinate values';
  return jsonResult(value, block ? [block] : []);
}

export function toolGroup(host: PluginHost): AgentToolGroup {
  return {
    tools: TOOLS,
    async call(context: AgentToolContext, name: string, args: Record<string, unknown>): Promise<AgentToolResult> {
      const deviceId = optionalDevice(args, host.error);
      const base = { sessionId: context.sessionId, ...(deviceId ? { deviceId } : {}), signal: context.signal };

      if (name === 'game_observe_board') {
        const drawGrid = boolArg(args, 'drawGrid', host.error, true);
        const opArgs: Record<string, unknown> = {};
        if (typeof args.profileId === 'string' && args.profileId) opArgs.profileId = args.profileId;
        const maxEdge = intArg(args, 'maxEdge', 64, 4096, host.error);
        if (maxEdge !== undefined) opArgs.maxEdge = maxEdge;
        const call = await invokeTurnGame(host, 'observe_board', opArgs, { ...base, timeoutSeconds: 60 });
        return withBoardImage(call, drawGrid);
      }

      if (name === 'game_wait_turn') {
        const drawGrid = boolArg(args, 'drawGrid', host.error, true);
        const timeoutSeconds = intArg(args, 'timeoutSeconds', 1, 100, host.error) ?? 30;
        const opArgs: Record<string, unknown> = { timeoutMs: timeoutSeconds * 1000 };
        if (typeof args.profileId === 'string' && args.profileId) opArgs.profileId = args.profileId;
        if (args.rois !== undefined) {
          if (!Array.isArray(args.rois) || args.rois.length === 0) throw host.error('INVALID_ARGUMENT', 'rois must be a non-empty array of rects', 400);
          opArgs.rois = args.rois;
        }
        if (args.minChangeRatio !== undefined) {
          const ratio = args.minChangeRatio;
          if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio < 0 || ratio > 1) throw host.error('INVALID_ARGUMENT', 'minChangeRatio must be a number from 0 to 1', 400);
          opArgs.minChangeRatio = ratio;
        }
        // The device waits up to timeoutMs and then captures a frame; leave headroom for that and upload.
        const call = await invokeTurnGame(host, 'wait_turn', opArgs, { ...base, timeoutSeconds: Math.min(120, timeoutSeconds + 20) });
        return withBoardImage(call, drawGrid);
      }

      if (name === 'game_play') {
        const drawGrid = boolArg(args, 'drawGrid', host.error, true);
        const actions = args.actions;
        if (!Array.isArray(actions) || actions.length === 0) throw host.error('INVALID_ARGUMENT', 'actions must be a non-empty array', 400);
        if (actions.length > 64) throw host.error('INVALID_ARGUMENT', 'actions must contain at most 64 items', 400);
        if (actions.some(action => !action || typeof action !== 'object' || Array.isArray(action))) throw host.error('INVALID_ARGUMENT', 'each action must be an object', 400);
        const opArgs: Record<string, unknown> = { actions };
        if (args.observeAfter !== undefined) opArgs.observeAfter = boolArg(args, 'observeAfter', host.error, true);
        if (args.settleMode !== undefined) {
          if (!['frame_stable', 'delay', 'none'].includes(args.settleMode as string)) throw host.error('INVALID_ARGUMENT', 'settleMode must be frame_stable, delay or none', 400);
          opArgs.settleMode = args.settleMode;
        }
        const call = await invokeTurnGame(host, 'play', opArgs, { ...base, timeoutSeconds: 120 });
        return withBoardImage(call, drawGrid);
      }

      if (name === 'game_profiles') {
        if (args.upsert !== undefined) {
          const upsert = args.upsert;
          if (!upsert || typeof upsert !== 'object' || Array.isArray(upsert)) throw host.error('INVALID_ARGUMENT', 'upsert must be a profile object', 400);
          const call = await invokeTurnGame(host, 'profiles.upsert', { profile: upsert }, base);
          return call.ok ? jsonResult(call.result ?? {}) : deviceFailure(call);
        }
        const call = await invokeTurnGame(host, 'profiles.list', {}, base);
        return call.ok ? jsonResult(call.result ?? {}) : deviceFailure(call);
      }

      if (name === 'game_status') {
        const call = await invokeTurnGame(host, 'status', {}, base);
        return call.ok ? jsonResult(call.result ?? {}) : deviceFailure(call);
      }

      throw host.error('UNKNOWN_TOOL', `Unknown turn-game tool ${name}`, 400);
    },
  };
}
