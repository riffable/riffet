import { createHash } from 'node:crypto';
import { canonicalPathSync } from '@riffet/plugin-api/kit';
import {
  activeConversationRules,
  CONVERSATION_RULE_INJECT_MAX,
  type ConversationRule,
  type NativeRunInput,
  type Project,
  type Run,
  type Session,
} from '../../../../packages/contracts/src/index.js';
import type { NativeBackendProfileConfig } from '../backends/types.js';
import { backendIdOf } from '../session-identity.js';
import type { SettingsService } from '../settings/index.js';
import type { Store } from '../store.js';

const DELIVERY_KEY_PREFIX = 'conversation-rules-delivery:';
const MAX_DELIVERY_HISTORY = 16;
const DELIVERED_STATES = new Set(['input_sent', 'observed', 'uncertain']);
const SLASH_COMMAND_RE = /^\/(?:clear|compact|new|help|status|cost|context|login|logout|exit|quit|mcp|hooks|plugins|skills|rewind|resume|model|mode|permissions)(?:\s|$)/i;

interface DeliveryEntry {
  runId: string;
  signature: string;
}

export interface ConversationRulesDeps {
  store: Store;
  settings: SettingsService;
  resolveProfile?: (session: Session) => NativeBackendProfileConfig | undefined;
}

function ruleSignature(rules: readonly ConversationRule[]): string {
  if (!rules.length) return '';
  return createHash('sha256')
    .update(JSON.stringify(rules.map((rule) => [rule.id, rule.name, rule.content])))
    .digest('hex');
}

function formatRulesBlock(rules: readonly ConversationRule[]): string {
  if (!rules.length) {
    return '<riffet_rules>\nPrevious workbench rules no longer apply for this conversation.\n</riffet_rules>';
  }
  const sections: string[] = [];
  let used = 0;
  for (const rule of rules) {
    const header = `## ${rule.name}`;
    const body = rule.content.trim();
    if (!body) continue;
    const section = `${header}\n${body}`;
    if (used > 0 && used + section.length + 2 > CONVERSATION_RULE_INJECT_MAX) break;
    const clipped = section.length > CONVERSATION_RULE_INJECT_MAX
      ? `${section.slice(0, CONVERSATION_RULE_INJECT_MAX - 1)}…`
      : section;
    sections.push(clipped);
    used += clipped.length + 2;
  }
  if (!sections.length) return '';
  return `<riffet_rules>\nFollow these workbench instructions for this conversation:\n\n${sections.join('\n\n')}\n</riffet_rules>`;
}

export class ConversationRulesService {
  constructor(private readonly deps: ConversationRulesDeps) {}

  private key(sessionId: string): string {
    return `${DELIVERY_KEY_PREFIX}${sessionId}`;
  }

  private history(sessionId: string): DeliveryEntry[] {
    const raw = this.deps.store.getSetting<unknown>(this.key(sessionId), undefined);
    if (!Array.isArray(raw)) return [];
    return raw.filter((entry): entry is DeliveryEntry => (
      Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry)
      && typeof (entry as DeliveryEntry).runId === 'string'
      && typeof (entry as DeliveryEntry).signature === 'string'
    ));
  }

  private record(sessionId: string, runId: string, signature: string): void {
    const next = [...this.history(sessionId).filter((entry) => entry.runId !== runId), { runId, signature }]
      .slice(-MAX_DELIVERY_HISTORY);
    this.deps.store.setSetting(this.key(sessionId), next);
  }

  private lastDeliveredSignature(sessionId: string, nativeSessionId: string): string {
    const entries = new Map(this.history(sessionId).map((entry) => [entry.runId, entry.signature]));
    if (!entries.size) return '';
    const runs = this.deps.store.listRuns(sessionId);
    for (let index = runs.length - 1; index >= 0; index--) {
      const candidate = runs[index]!;
      const native = candidate.native;
      if (!native || native.intent === 'steer') continue;
      if (!DELIVERED_STATES.has(native.delivery)) continue;
      if ((native.nativeSessionId ?? '') !== nativeSessionId) continue;
      const recorded = entries.get(candidate.id);
      if (recorded !== undefined) {
        if (this.compactedSince(sessionId, candidate.id, candidate.createdAt)) return '';
        return recorded;
      }
    }
    return '';
  }

  private compactedSince(sessionId: string, runId: string, createdAt: string): boolean {
    try {
      const db = this.deps.store.journal.db;
      const compact = db.prepare(`SELECT seq, at FROM journal_events
        WHERE session_id = ?
          AND kind = 'session/update'
          AND json_extract(payload, '$.data.sessionUpdate') = 'activity'
          AND json_extract(payload, '$.data.activity.kind') = 'compaction'
        ORDER BY seq DESC LIMIT 1`).get(sessionId) as { seq: number; at: string } | undefined;
      if (!compact) return false;
      const inputRow = db.prepare(`SELECT seq FROM journal_events
        WHERE session_id = ? AND kind = 'meta.input' AND json_extract(payload, '$.runId') = ?
        ORDER BY seq DESC LIMIT 1`).get(sessionId, runId) as { seq: number } | undefined;
      if (inputRow) return compact.seq > inputRow.seq;
      return Date.parse(compact.at) >= Date.parse(createdAt);
    } catch {
      return false;
    }
  }

  private resolveActive(sessionId: string): { session: Session; active: ConversationRule[] } | undefined {
    let session: Session;
    let project: Project;
    try {
      session = this.deps.store.getSession(sessionId);
      project = this.deps.store.getProject(session.projectId);
    } catch {
      return undefined;
    }
    let originProject: Project | undefined;
    if (project.worktree?.originProjectId) {
      try { originProject = this.deps.store.getProject(project.worktree.originProjectId); } catch { /* ignore */ }
    }
    const profile = this.deps.resolveProfile?.(session);
    const effectiveModel = typeof profile?.config.defaultModel === 'string' && profile.config.defaultModel.trim()
      ? profile.config.defaultModel.trim()
      : undefined;
    const rules = this.deps.settings.getSettings().conversationRules;
    const active = activeConversationRules(
      rules,
      { ...session, backendId: backendIdOf(session) },
      {
        project: { ...project, cwd: canonicalPathSync(project.cwd) },
        ...(originProject ? { originProject: { ...originProject, cwd: canonicalPathSync(originProject.cwd) } } : {}),
        effectiveModel,
      },
    );
    return { session, active };
  }

  activeBlock(sessionId: string): string | undefined {
    const resolved = this.resolveActive(sessionId);
    if (!resolved?.active.length) return undefined;
    return formatRulesBlock(resolved.active) || undefined;
  }

  forget(sessionIds: readonly string[]): void {
    for (const id of sessionIds) {
      this.deps.store.db.prepare('DELETE FROM settings WHERE key=?').run(this.key(id));
    }
  }

  async render(run: Run, input: NativeRunInput): Promise<NativeRunInput> {
    if (!run.native || run.native.intent === 'steer') return input;
    const trimmed = run.native.input.text.trim();
    if (!trimmed || SLASH_COMMAND_RE.test(trimmed)) return input;

    const resolved = this.resolveActive(run.sessionId);
    if (!resolved) return input;
    const { session, active } = resolved;

    const nextSignature = ruleSignature(active);
    const previousSignature = this.lastDeliveredSignature(session.id, session.nativeSessionId ?? '');
    if (nextSignature === previousSignature) return input;

    const block = formatRulesBlock(active);
    this.record(session.id, run.id, nextSignature);
    if (!block) return input;
    return { ...input, text: `${input.text}\n\n${block}` };
  }
}
