import type { NativeInteraction } from '../../../../../packages/contracts/src/index.js';
import { asRecord, string } from './launch.js';

type Action = NativeInteraction['actions'][number];

/** The settings file each `destination` of a permission update lands in (probed on Claude Code 2.1.332). */
const SETTINGS_FILE: Record<string, string> = {
  localSettings: '.claude/settings.local.json in this project, not committed',
  projectSettings: '.claude/settings.json in this project, shared with the repository',
  userSettings: 'the user settings file, for every project',
};

const MAX_SUGGESTION_ACTIONS = 3;

/**
 * Updates of the CLI's own `permission_suggestions` that this card may send back as `updatedPermissions`.
 * Each shape was answered through a real PermissionRequest hook and took effect (the next matching call did
 * not ask); everything else (deny/ask rules, replace/remove updates, other modes) draws no action.
 */
export function suggestionActions(raw: unknown): Array<{ action: Action; update: Record<string, unknown> }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ action: Action; update: Record<string, unknown> }> = [];
  raw.forEach((item, index) => {
    const update = asRecord(item);
    const action = update && describe(update, `suggestion:${index}`);
    if (update && action && out.length < MAX_SUGGESTION_ACTIONS) out.push({ action, update });
  });
  return out;
}

function describe(update: Record<string, unknown>, id: string): Action | undefined {
  const destination = string(update.destination);
  if (!destination) return undefined;
  if (update.type === 'addRules' && update.behavior === 'allow' && (destination === 'session' || destination in SETTINGS_FILE)) {
    const rules = (Array.isArray(update.rules) ? update.rules : []).map(ruleText);
    if (!rules.length || rules.some(rule => !rule)) return undefined;
    const where = destination === 'session' ? 'for this session only' : `in ${SETTINGS_FILE[destination]}`;
    const label = destination === 'session' ? 'Allow for this session'
      : destination === 'userSettings' ? 'Always allow for this user' : 'Always allow in this project';
    return {
      id, label, shortLabel: destination === 'session' ? 'This session' : destination === 'userSettings' ? 'Always, any project' : 'Always, this project',
      detail: `Allows matching calls without asking, ${where}:\n${rules.join('\n')}`,
    };
  }
  if (update.type === 'addDirectories' && destination === 'session') {
    const directories = Array.isArray(update.directories) ? update.directories.filter((dir): dir is string => typeof dir === 'string' && dir !== '') : [];
    if (!directories.length) return undefined;
    return { id, label: 'Allow directory for this session', shortLabel: 'Allow directory', detail: `Allows access to this directory for this session only:\n${directories.join('\n')}` };
  }
  if (update.type === 'setMode' && update.mode === 'acceptEdits' && destination === 'session') {
    return { id, label: 'Allow edits for this session', shortLabel: 'Allow edits', detail: 'Switches to accept-edits mode for this session only: file edits run without asking.' };
  }
  return undefined;
}

function ruleText(raw: unknown): string | undefined {
  const rule = asRecord(raw);
  const toolName = rule && string(rule.toolName);
  if (!toolName) return undefined;
  const content = string(rule.ruleContent);
  return content ? `${toolName}(${content})` : toolName;
}
