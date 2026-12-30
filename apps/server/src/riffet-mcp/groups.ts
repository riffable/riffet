import { isScreenDelegationGroup, isToolGroupId, TOOL_GROUP_MAX, type ToolGroupId } from '../../../../packages/contracts/src/index.js';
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

// The caller picks a share permission. Only AgentCallService can create the child grant.
export function validateScreenGroups(groups: readonly ToolGroupId[], current: readonly ToolGroupId[] = [], member = false): void {
  for (const group of groups) {
    if (member && isScreenDelegationGroup(group) && !current.includes(group)) {
      throw new AppError('INVALID_TOOL_GROUPS', 'Team members cannot grant screen delegation');
    }
    if (group.startsWith('call-screen:') && !current.includes(group)) {
      throw new AppError('INVALID_TOOL_GROUPS', 'Only a new work call can receive a delegated screen');
    }
    if (group.startsWith('share-screen:') && !groups.includes(`device:${group.slice('share-screen:'.length)}`)) {
      throw new AppError('INVALID_TOOL_GROUPS', 'Screen delegation requires control of the same device');
    }
    if (group.startsWith('share-open:') && !groups.includes(`share-screen:${group.slice('share-open:'.length)}`)) {
      throw new AppError('INVALID_TOOL_GROUPS', 'Opening a destination requires screen delegation on the same device');
    }
  }
}

/** Linked pickers may echo or omit hidden machines. Only the host can change the grants. */
export function linkedToolGroups(groups: ToolGroupId[], current: readonly ToolGroupId[] = []): ToolGroupId[] {
  const added = groups.filter(group => !current.includes(group));
  if (added.some(isScreenDelegationGroup)) throw new AppError('INVALID_TOOL_GROUPS', 'Only the local owner can delegate a screen');
  if (added.some(group => group.startsWith('server:'))) {
    throw new AppError('INVALID_TOOL_GROUPS', 'A request over a server link cannot grant access to another server');
  }
  if (!current.length) return groups;
  // Keep launch order stable so an unchanged selection does not restart the CLI.
  const kept = current.filter(group => group.startsWith('server:') || groups.includes(group));
  return toolGroupList([...kept, ...added]);
}

/** Device controls and their delegation grants belong to the same pairing. */
export function isPairedGroup(group: ToolGroupId, paired: (id: string) => boolean): boolean {
  return (!group.startsWith('device:') && !isScreenDelegationGroup(group)) || paired(group.slice(group.indexOf(':') + 1));
}

export function requirePairedDevices(groups: readonly ToolGroupId[], paired: (id: string) => boolean): void {
  const unknown = groups.find(group => !isPairedGroup(group, paired));
  if (unknown) throw new AppError('UNKNOWN_DEVICE', `${unknown} names no paired device`, 400);
}
