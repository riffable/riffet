import type { LinkedTeamMember } from '@contracts';
import { serverPath } from '../server-routing';
import { isRecord } from '../utils';
import { withClientFeatures } from './transport';

const LINKED_TEAM_AVATAR_PATH = /^\/api\/team\/members\/[\w-]+\/avatar(?:\?v=[\w-]+)?$/;

/** Reads the same roster shape from bootstrap, team pushes and the saved lists. */
export function readLinkedTeamMembers(value: unknown): LinkedTeamMember[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((item: unknown) => {
    if (!isRecord(item) || typeof item.id !== 'string' || typeof item.name !== 'string' || typeof item.projectId !== 'string' || !isRecord(item.scope)) return [];
    const { id, name, projectId, scope, avatar } = item;
    const { kind, projectIds } = scope;
    if (kind !== 'global' && kind !== 'personal' && kind !== 'project') return [];
    const member: LinkedTeamMember = {
      id, name, projectId,
      scope: { kind, ...(Array.isArray(projectIds) ? { projectIds: projectIds.filter((projectId): projectId is string => typeof projectId === 'string') } : {}) },
    };
    if (isRecord(avatar)) {
      if (avatar.kind === 'emoji' && typeof avatar.value === 'string') member.avatar = { kind: 'emoji', value: avatar.value };
      if (avatar.kind === 'image' && typeof avatar.url === 'string' && LINKED_TEAM_AVATAR_PATH.test(avatar.url)) member.avatar = { kind: 'image', url: avatar.url };
    }
    return [member];
  });
}

export function linkedTeamAvatarUrl(url: string, serverId: string): string | undefined {
  return LINKED_TEAM_AVATAR_PATH.test(url) ? withClientFeatures(serverPath(url, serverId)) : undefined;
}
