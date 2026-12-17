import type { AgentToolContent, AgentToolContext, AgentToolDefinition, AgentToolGroup, AgentToolResult, PluginHost } from '@riffet/plugin-api';
import { deviceFailure, gridImageBlock, invokeTurnGame, jsonResult, optionalDevice, pickBoardImage } from './bridge.js';
import {
  CROP_MAX_COUNT,
  cropRoisFromFile,
  parseCropRois,
  resolveCropPlan,
  type CropRoi,
} from './crop-rois.js';
import { buildGameHelp, GAME_HELP_IDS } from './game-help.js';

export const TURN_GAME_TOOL_GROUP = 'riffet.mobile-turn-game/turn-game';

const object = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false,
});

const deviceProp = { device: { type: 'string', description: 'Paired device id. Omit when the conversation has exactly one bound phone.' } };
const drawGridProp = { drawGrid: { type: 'boolean', description: 'Overlay the 0–999 coordinate grid on the board image (default true). Set false for the raw frame.' } };

const cropRoisProp = {
  cropRois: {
    type: 'array', maxItems: CROP_MAX_COUNT,
    description: 'Normalized 0–999 rects to crop from the original frame and return as extra HD image blocks, e.g. the hand cards for small-text reading. Each item: {label?, left, top, right, bottom}.',
    items: {
      type: 'object', additionalProperties: false,
      properties: {
        label: { type: 'string', maxLength: 48 },
        left: { type: 'number', minimum: 0, maximum: 999 },
        top: { type: 'number', minimum: 0, maximum: 999 },
        right: { type: 'number', minimum: 0, maximum: 999 },
        bottom: { type: 'number', minimum: 0, maximum: 999 },
      },
      required: ['left', 'top', 'right', 'bottom'],
    },
  },
};
const includeHandCropProp = {
  includeHandCrop: { type: 'boolean', description: 'Also crop the profile handRoi and boardRoi from the original frame as extra HD image blocks (default false).' },
};
const cropGridProp = {
  cropGrid: { type: 'boolean', description: 'Overlay a local 0–999 grid on each cropped image (default false). The board image already carries the global grid.' },
};

const lumaConditionProp = {
  lumaCondition: {
    type: 'object', additionalProperties: false,
    description: 'Deterministic turn gate: wait until the ROI mean luma (0–255) crosses threshold. mode "above" for a lit End Turn/Play button, "below" for a dimmed one.',
    properties: {
      roi: { type: 'object', additionalProperties: true, description: '{left,top,right,bottom} in 0..999 (or [l,t,r,b]).' },
      mode: { type: 'string', enum: ['above', 'below'] },
      threshold: { type: 'number', minimum: 0, maximum: 255 },
    },
    required: ['roi', 'mode', 'threshold'],
  },
};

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
      ...cropRoisProp,
      ...includeHandCropProp,
      ...cropGridProp,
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
      ...lumaConditionProp,
      ...cropRoisProp,
      ...includeHandCropProp,
      ...cropGridProp,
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
      ...cropRoisProp,
      ...includeHandCropProp,
      ...cropGridProp,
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
  {
    name: 'game_help',
    description: 'Return the out-of-the-box playbook for reading grid coordinates, arc drags, select_and_play multi-card plays and wait_turn ROI/luma configuration for Hearthstone, Dou Dizhu or Mahjong. Call once before first play in a game.',
    inputSchema: object({
      game: { type: 'string', enum: [...GAME_HELP_IDS], description: 'Game id. Omit for the combined guide covering all three.' },
    }),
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

interface CropRequest {
  explicit?: CropRoi[];
  includeHandCrop: boolean;
  cropGrid: boolean;
  profileId?: string;
}

/** Validate the crop arguments up front; the combined cap accounts for up to two auto ROIs. */
function cropRequestArg(args: Record<string, unknown>, error: PluginHost['error']): CropRequest {
  const includeHandCrop = boolArg(args, 'includeHandCrop', error, false);
  const cropGrid = boolArg(args, 'cropGrid', error, false);
  let explicit: CropRoi[] | undefined;
  if (args.cropRois !== undefined) {
    try {
      explicit = parseCropRois(args.cropRois);
    } catch (e) {
      throw error('INVALID_ARGUMENT', e instanceof Error ? e.message : 'invalid cropRois', 400);
    }
    if (explicit.length + (includeHandCrop ? 2 : 0) > CROP_MAX_COUNT) {
      throw error('INVALID_ARGUMENT', `cropRois plus includeHandCrop may produce at most ${CROP_MAX_COUNT} crops`, 400);
    }
  }
  const profileId = typeof args.profileId === 'string' && args.profileId ? args.profileId : undefined;
  return { explicit, includeHandCrop, cropGrid, profileId };
}

async function withBoardImage(
  call: Awaited<ReturnType<typeof invokeTurnGame>>,
  drawGrid: boolean,
  crop?: CropRequest,
): Promise<AgentToolResult> {
  if (!call.ok) return deviceFailure(call);
  const value: Record<string, unknown> = { ...(call.result ?? {}) };
  const image = pickBoardImage(call);
  const blocks: AgentToolContent[] = [];

  if (drawGrid && image) {
    const block = await gridImageBlock(image.path);
    value.gridOverlaid = Boolean(block);
    if (block) {
      blocks.push(block);
      value.coordinateSpace = 'normalized 0..999; lines every 100, labels are the coordinate values';
    }
  } else {
    value.gridOverlaid = false;
  }

  if (crop && image && (crop.explicit?.length || crop.includeHandCrop)) {
    const plan = resolveCropPlan(crop.explicit, crop.includeHandCrop, crop.profileId, call.result);
    if (plan.length) {
      const batch = await cropRoisFromFile(image.path, plan, { grid: crop.cropGrid });
      for (const item of batch.crops) {
        blocks.push({ type: 'image', data: item.data.toString('base64'), mimeType: 'image/jpeg' });
      }
      value.crops = batch.crops.map(item => ({
        label: item.label,
        roi: item.roi,
        width: item.width,
        height: item.height,
        sourceWidth: item.sourceWidth,
        sourceHeight: item.sourceHeight,
        grid: crop.cropGrid,
      }));
      if (batch.errors.length) value.cropErrors = batch.errors;
    }
  }

  return jsonResult(value, blocks);
}

export function toolGroup(host: PluginHost): AgentToolGroup {
  return {
    tools: TOOLS,
    async call(context: AgentToolContext, name: string, args: Record<string, unknown>): Promise<AgentToolResult> {
      const deviceId = optionalDevice(args, host.error);
      const base = { sessionId: context.sessionId, ...(deviceId ? { deviceId } : {}), signal: context.signal };

      if (name === 'game_observe_board') {
        const drawGrid = boolArg(args, 'drawGrid', host.error, true);
        const crop = cropRequestArg(args, host.error);
        const opArgs: Record<string, unknown> = {};
        if (typeof args.profileId === 'string' && args.profileId) opArgs.profileId = args.profileId;
        const maxEdge = intArg(args, 'maxEdge', 64, 4096, host.error);
        if (maxEdge !== undefined) opArgs.maxEdge = maxEdge;
        const call = await invokeTurnGame(host, 'observe_board', opArgs, { ...base, timeoutSeconds: 60 });
        return withBoardImage(call, drawGrid, crop);
      }

      if (name === 'game_wait_turn') {
        const drawGrid = boolArg(args, 'drawGrid', host.error, true);
        const crop = cropRequestArg(args, host.error);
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
        if (args.lumaCondition !== undefined) {
          const condition = args.lumaCondition;
          if (!condition || typeof condition !== 'object' || Array.isArray(condition)) {
            throw host.error('INVALID_ARGUMENT', 'lumaCondition must be an object {roi, mode, threshold}', 400);
          }
          opArgs.lumaCondition = condition;
        }
        // The device waits up to timeoutMs and then captures a frame; leave headroom for that and upload.
        const call = await invokeTurnGame(host, 'wait_turn', opArgs, { ...base, timeoutSeconds: Math.min(120, timeoutSeconds + 20) });
        return withBoardImage(call, drawGrid, crop);
      }

      if (name === 'game_play') {
        const drawGrid = boolArg(args, 'drawGrid', host.error, true);
        const crop = cropRequestArg(args, host.error);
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
        return withBoardImage(call, drawGrid, crop);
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

      if (name === 'game_help') {
        const game = args.game;
        if (game !== undefined && (typeof game !== 'string' || !(GAME_HELP_IDS as readonly string[]).includes(game))) {
          throw host.error('INVALID_ARGUMENT', `game must be one of ${GAME_HELP_IDS.join(', ')}`, 400);
        }
        const { game: resolved, guide } = buildGameHelp(typeof game === 'string' ? game : undefined);
        return {
          content: [{ type: 'text', text: guide }],
          structuredContent: { game: resolved, guide },
        };
      }

      throw host.error('UNKNOWN_TOOL', `Unknown turn-game tool ${name}`, 400);
    },
  };
}
