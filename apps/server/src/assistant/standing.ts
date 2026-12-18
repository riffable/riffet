import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { AgentMember, Project, Session } from '../../../../packages/contracts/src/index.js';
import type { NativeStandingHost, StandingLaunch } from '../backends/types.js';
import { AppError } from '../errors.js';
import type { Store } from '../store.js';
import { commitAssistantHome } from './home.js';
import { publicScopeOf } from '../session-audience.js';
import type { AgentTeamService } from './team.js';

/*
 * Standing conversations for team members (docs/TEAM.md): isolated directories, memory commits,
 * and `/new` topic resets.
 */

const COMMIT_DELAY_MS = 5_000;
/** The command that starts a new topic in the main conversation. */
export const NEW_TOPIC = '/new';

export interface AssistantStandingDeps {
  store: Store;
  /** Team service (docs/TEAM.md): resolves per-member isolated directories when present. */
  team?: () => AgentTeamService | undefined;
  /** The main conversation is about to be summarized (§7.4). */
  compacting?(sessionId: string): void;
}

/** What a background run may do without asking: it never stops on a prompt, so the rest is refused (§7.1). */
const RUN_ALLOWED = ['Read', 'Glob', 'Grep', 'Edit(/**)', 'Write(/**)', 'WebFetch', 'WebSearch'];

/** What the CLI notes in one shared chat stays with that chat: another group or person never loads it. */
function publicMemoryDir(base: string, scope: string): string {
  const dir = join(dirname(base), 'chats', createHash('sha256').update(scope).digest('hex').slice(0, 16), 'memory');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export class AssistantStanding implements NativeStandingHost {
  private readonly commitTimers = new Map<string, NodeJS.Timeout>();

  constructor(private readonly deps: AssistantStandingDeps) {}

  private resolve(sessionId: string): { project: Project; session: Session; member: AgentMember } | undefined {
    try {
      const session = this.deps.store.getSession(sessionId);
      const project = this.deps.store.getProject(session.projectId);
      const member = this.deps.team?.()?.resolveFor(project, session);
      return member ? { project, session, member } : undefined;
    } catch { return undefined; }
  }

  launch(project: Project, session?: Pick<Session, 'origin' | 'agentMemberId'>): StandingLaunch | undefined {
    const team = this.deps.team?.();
    const member = team?.resolveFor(project, session);
    if (!member) {
      if (project.system === 'assistant' || (team && (session?.agentMemberId || project.agentMemberId))) {
        throw new AppError('TEAM_MEMBER_NOT_FOUND', 'Team member does not exist', 404);
      }
      return undefined;
    }
    if (!team) return undefined;
    const scope = publicScopeOf(session);
    const home = team.memberHome(member, scope ? 'public' : undefined);
    return {
      systemPromptFile: home.systemPromptFile, memoryDir: scope ? publicMemoryDir(home.memoryDir, scope) : home.memoryDir, mcpConfigFiles: home.mcpConfigFiles(), pluginDirs: [home.pluginDir, ...home.packDirs()], protectedFiles: home.protectedFiles,
      instructionFiles: home.instructionFiles, skillsDir: home.skillsDir,
      ...(home.hiddenPaths?.length ? { hiddenPaths: home.hiddenPaths } : {}),
      ...(home.publicStateRoot ? { publicStateRoot: home.publicStateRoot } : {}),
      ...(session?.origin?.kind === 'assistant' ? { allow: RUN_ALLOWED } : {}),
    };
  }

  /** The main conversation's CLI is about to summarize it. */
  compacting(sessionId: string): void {
    if (!this.isRun(sessionId)) this.deps.compacting?.(sessionId);
  }

  /**
   * `/new` in any interactive conversation of a team member starts a
   * new topic (docs/ASSISTANT.md §5.5): the model's context starts over, the conversation goes on,
   * and the memory files carry over. Server background runs and agent-call seats stay excluded.
   */
  newTopic(sessionId: string, text: string): boolean {
    if (text.trim() !== NEW_TOPIC) return false;
    const resolved = this.resolve(sessionId);
    if (!resolved) return false;
    const kind = resolved.session.origin?.kind;
    return kind !== 'assistant' && kind !== 'call';
  }

  private isRun(sessionId: string): boolean {
    try {
      const kind = this.deps.store.getSession(sessionId).origin?.kind;
      return kind === 'assistant' || kind === 'call';
    } catch { return false; }
  }

  /** Commits the member directory shortly after a turn ends: its edits to its own memory become history. */
  watch(): () => void {
    const stop = this.deps.store.onSessionState((session: Session, from: Session['state']) => {
      // A stopped turn leaves through `cancelling`; what it wrote before the stop is history too.
      if ((from !== 'running' && from !== 'cancelling') || session.state === 'running' || session.state === 'cancelling') return;
      const resolved = this.resolve(session.id);
      if (!resolved) return;
      const { project, member } = resolved;
      const dir = this.deps.team?.()?.memberDir(member.id) ?? project.cwd;
      const prev = this.commitTimers.get(dir);
      if (prev) clearTimeout(prev);
      const timer = setTimeout(() => {
        this.commitTimers.delete(dir);
        void commitAssistantHome(dir);
      }, COMMIT_DELAY_MS);
      timer.unref?.();
      this.commitTimers.set(dir, timer);
    });
    return () => {
      stop();
      for (const timer of this.commitTimers.values()) clearTimeout(timer);
      this.commitTimers.clear();
    };
  }
}

export function zoneOf(timeZone: string | undefined): string {
  if (timeZone) { try { new Intl.DateTimeFormat('en-US', { timeZone }); return timeZone; } catch { /* the server's */ } }
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}
