import { Trans } from '@lingui/react/macro';
import type { WorkbenchEvent } from '@contracts';
import { Button } from '@/components/ui/button';
import { isMemberSession } from '@/lib/project-family';
import { useOptionalStores } from '../state/stores';
import type { MemoryReadTarget } from './toolView';

export function MemberMemoryReadAction({ event, target }: { event: WorkbenchEvent; target: MemoryReadTarget }) {
  const stores = useOptionalStores();
  const findMember = () => {
    if (!stores) return;
    const { projects, sessions, teamMembers } = stores.lists.get();
    const session = sessions.find((item) => item.id === event.sessionId);
    if (!session || session.state === 'archived' || session.listed === false) return;
    if (session.origin?.kind === 'channel' && session.origin.channel?.audience === 'public') return;
    if (!projects.some((project) => project.id === session.projectId && !project.archivedAt)) return;
    if (target.projectId && target.projectId !== session.projectId) return;
    if (stores.nav.resolveSelection(session).memberId !== target.memberId) return;
    return teamMembers.find((member) => member.id === target.memberId && !member.archivedAt && isMemberSession(member, session));
  };
  if (!findMember()) return null;
  return (
    <Button variant="secondary" size="sm" className="self-start" onClick={() => {
      const member = findMember();
      if (member) stores?.handlers.openMemberConfig(member.id, 'memory', target);
    }}>
      <Trans>查看当前记忆</Trans>
    </Button>
  );
}
