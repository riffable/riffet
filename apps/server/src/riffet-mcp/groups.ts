import { isToolGroupId, TOOL_GROUP_MAX, type ToolGroupId } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';

export { isToolGroupId };

/** A validated, de-duplicated list of tool groups, in the order given. */
export function toolGroupList(value: unknown, name = 'toolGroups'): ToolGroupId[] {
  if (!Array.isArray(value) || value.length > TOOL_GROUP_MAX) throw new AppError('INVALID_TOOL_GROUPS', `${name} must list at most ${TOOL_GROUP_MAX} tool groups`);
  const groups: ToolGroupId[] = [];
  for (const item of value) {
    if (!isToolGroupId(item)) throw new AppError('INVALID_TOOL_GROUPS', `${name} contains an unknown tool group`);
    // `riffet.core` is retired: Riffet's own tools are always given. An older client may still send it.
    if (item !== 'riffet.core' && !groups.includes(item)) groups.push(item);
  }
  return groups;
}

/** Refuses a `device:<id>` group naming a device that is not paired. */
export function requirePairedDevices(groups: readonly ToolGroupId[], paired: (id: string) => boolean): void {
  const unknown = groups.find(group => group.startsWith('device:') && !paired(group.slice('device:'.length)));
  if (unknown) throw new AppError('UNKNOWN_DEVICE', `${unknown} names no paired device`, 400);
}
