import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { lstatSync, readdirSync } from 'node:fs';
import {
  TEAM_BUDGET as limits,
  type AssistantMemory,
  type AssistantMemoryEntry,
  type MemberMemoryChange,
  type MemoryReport,
  type MemberMemoryChangeDetail,
  type MemberMemoryEdit,
  type MemberMemorySource,
  type Project,
} from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import { assistantMemoryFiles } from './home.js';
import { isPrivateMemberInteractiveSession } from '../session-audience.js';
import type { Store } from '../store.js';
import {
  checkName,
  currentIndex,
  digest,
  indexName,
  invalid,
  memoryFolder,
  MemoryFiles,
  missing,
  readTopic,
  stale,
  topicKey,
  type FileChange,
} from './memory-files.js';
import { sourceVersion, type ConsolidationSource } from './consolidation.js';
import { redactOutbound } from '../settings/outbound-redaction.js';
import type { AssistantRun } from './runs.js';
import type { AgentTeamService } from './team.js';

type Source = MemberMemorySource;
interface Edit extends Pick<MemberMemoryEdit, 'name' | 'projectId' | 'text'> {
  sources: Source[];
  inferred?: boolean;
  confirm?: true;
}
interface Topic extends Pick<Edit, 'name' | 'projectId' | 'sources' | 'inferred'> {
  change: string;
  hash?: string;
  protectedAt?: string;
}
interface Change extends Omit<MemberMemoryChange, 'canUndo' | 'canUndoRun'> {
  groupSize: number;
  previous?: Topic;
}
const MAX = limits.memoryEditChars;
const scopeOf = (project: Project) => (project.system ? undefined : project.id);
const keyOf = (entry: { name: string; projectId?: string }) => topicKey(entry.name, entry.projectId);
const optional = (value: string | null) => value ?? undefined;

// Restoring Markdown alone must not reinstate a topic the owner forgot.
function visibleTopics<T extends { name: string; projectId?: string }>(entries: T[], topics: Map<string, Topic>): T[] {
  return entries.filter((entry) => {
    const topic = topics.get(keyOf(entry));
    return !topic || topic.hash;
  });
}

function validateText(text: unknown): asserts text is string {
  if (typeof text !== 'string' || !text.trim() || Buffer.from(text).toString() !== text || text.includes('\0') || text.length > MAX)
    throw invalid('Supply the full text of a nonempty memory within the size limit.');
}

function changedIndex(original: string, edits: Edit[]): string {
  const remove = new Set(edits.flatMap(({ name }) => [name, encodeURIComponent(name)]));
  // Match a complete filename or Markdown target. "a.md" must not remove an unrelated "data.md".
  const lines = original.split('\n').filter((line) => {
    const targets = line.matchAll(/\]\((?:\.\/)?([^)]*)\)|`([^`]+)`|(?:^|\s)([^\s]+\.md)(?=\s|$|[:：])/gu);
    for (const match of targets) if (remove.has((match[1] ?? match[2] ?? match[3])!)) return false;
    return true;
  });
  let size = lines.join('\n').length;
  let count = lines.filter((line) => line.trim()).length;
  for (const { name, text } of edits) {
    if (text === null) continue;
    const title = text
      .trim()
      .split('\n', 1)[0]!
      .replace(/^#+\s*/, '')
      .replace(/[\[\]\r]/g, '')
      .slice(0, 100);
    const entry = '- [' + (title || name) + '](' + encodeURIComponent(name) + ')';
    // The full topic remains available in search. Never trim unrelated, user-maintained index lines.
    if (size + entry.length + 2 > MAX || count >= limits.memoryIndexLines) continue;
    lines.splice(lines[0]?.startsWith('#') ? 1 : 0, 0, entry);
    size += entry.length + 1;
    count++;
  }
  return lines.join('\n').trimEnd() + '\n';
}

/** Markdown owns the current contents. SQL stores provenance and a bounded, owner-only change history. */
export class MemberMemoryService {
  private readonly files: MemoryFiles;
  constructor(
    private readonly store: Store,
    private readonly team: AgentTeamService,
    stateDir: string
  ) {
    this.files = new MemoryFiles(store, stateDir);
    store.db.exec(`CREATE TABLE IF NOT EXISTS member_memory_withdrawn (
      member TEXT NOT NULL, session TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      source TEXT NOT NULL, PRIMARY KEY(member,session,source)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS member_memory_topics (
      member TEXT NOT NULL, topic TEXT NOT NULL, meta TEXT NOT NULL, PRIMARY KEY(member,topic));
      CREATE TABLE IF NOT EXISTS member_memory_changes (
      seq INTEGER PRIMARY KEY, member TEXT NOT NULL, topic TEXT NOT NULL, id TEXT NOT NULL UNIQUE,
      meta TEXT NOT NULL, prior TEXT, next TEXT);
      CREATE INDEX IF NOT EXISTS member_memory_order ON member_memory_changes(member,seq);`);
    // Most starts have no interrupted intent. Avoid initializing or migrating the team during app assembly.
    if (!readdirSync(stateDir).some((name) => name.startsWith('memory-intent-'))) return;
    for (const member of team.list({ includeArchived: true })) {
      try {
        this.files.recover(member.id, team.memberDir(member.id));
      } catch {
        console.warn('[riffet] interrupted memory write requires inspection', member.id);
      }
    }
  }

  clear(id: string) {
    this.store.db.prepare('DELETE FROM member_memory_withdrawn WHERE member=?').run(id);
    this.store.db.prepare('DELETE FROM member_memory_topics WHERE member=?').run(id);
    this.store.db.prepare('DELETE FROM member_memory_changes WHERE member=?').run(id);
    this.files.clear(id);
  }

  private topics(id: string) {
    const rows = this.store.db.prepare('SELECT topic,meta FROM member_memory_topics WHERE member=?').all(id);
    return new Map(rows.map((r) => [String(r.topic), JSON.parse(String(r.meta)) as Topic]));
  }

  private ids(id: string) {
    const member = this.team.get(id);
    const projects = new Set<string | undefined>([undefined]);
    if (member.scope.kind === 'project') for (const project of member.scope.projectIds ?? []) projects.add(project);
    for (const topic of this.topics(id).values()) if (topic.projectId) projects.add(topic.projectId);
    return projects;
  }

  revision(id: string) {
    const home = this.team.memberDir(id);
    const parts = [this.team.get(id).updatedAt, this.store.getSetting('member-memory-receipt:' + id, '')];
    for (const projectId of this.ids(id)) {
      const dir = memoryFolder(home, projectId);
      if (!lstatSync(dir, { throwIfNoEntry: false })) continue;
      parts.push(dir);
      for (const name of readdirSync(dir)
        .filter((n) => n.endsWith('.md'))
        .sort()) {
        const file = lstatSync(join(dir, name), { bigint: true, throwIfNoEntry: false });
        if (file?.isFile()) parts.push(name, String(file.ino), String(file.ctimeNs), String(file.size));
      }
    }
    return digest(JSON.stringify(parts));
  }

  private sources(id: string, sources: Source[]) {
    return sources.map((source) => {
      const session = this.store.findSession(source.sessionId);
      const project = session && this.store.findProject(session.projectId);
      const member = project && this.team.resolveFor(project, session);
      const available =
        session &&
        isPrivateMemberInteractiveSession(session) &&
        project &&
        member?.id === id &&
        this.team.allowsMemoryProject(member, project) &&
        scopeOf(project) === source.projectId &&
        (source.runId || (source.version && sourceVersion(this.store, session.id, source.messageId) === source.version));
      return { ...source, available: Boolean(available), ...(available ? { title: session.title } : {}) };
    });
  }

  private file(id: string, item: { name: string; projectId?: string }) {
    return join(memoryFolder(this.team.memberDir(id), item.projectId), item.name);
  }

  private history(id: string): MemberMemoryChange[] {
    const topics = this.topics(id);
    const rows = this.store.db.prepare('SELECT meta FROM member_memory_changes WHERE member=? ORDER BY seq DESC').all(id);
    const changes = rows.map((row) => {
      const { previous, groupSize, ...change } = JSON.parse(String(row.meta)) as Change;
      const topic = topics.get(keyOf(change));
      const canUndo =
        change.action !== 'forget' &&
        change.action !== 'undo' &&
        topic?.change === change.id &&
        topic.hash === digest(readTopic(this.file(id, change)) ?? '');
      return { ...change, sources: this.sources(id, change.sources), groupSize, canUndo };
    });
    return changes.map(({ groupSize, ...change }) => {
      if (!change.runId) return change;
      const group = changes.filter((c) => c.runId === change.runId);
      return { ...change, canUndoRun: group.length === groupSize && group.every((c) => c.canUndo) };
    });
  }

  private entries(id: string, allowed: Set<string | undefined>, entries: AssistantMemoryEntry[] = this.team.memory(id).entries) {
    const topics = this.topics(id);
    for (const topic of topics.values()) {
      if (!topic.projectId || !topic.hash || !allowed.has(topic.projectId)) continue;
      const path = this.file(id, topic);
      const text = readTopic(path);
      if (text !== undefined)
        entries.push({ name: topic.name, projectId: topic.projectId, text, modifiedAt: lstatSync(path).mtime.toISOString() });
    }
    for (const entry of entries) {
      const topic = topics.get(keyOf(entry));
      if (entry.text.length > MAX) entry.truncated = true;
      if (topic?.hash === digest(entry.text)) Object.assign(entry, { sources: this.sources(id, topic.sources), inferred: topic.inferred });
    }
    entries.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
    return visibleTopics(entries, topics);
  }

  exportFiles(id: string) {
    const files = assistantMemoryFiles(this.team.memberDir(id)) ?? [];
    return visibleTopics(files, this.topics(id));
  }

  legacy(id: string): AssistantMemory {
    const current = this.team.memory(id);
    current.entries = visibleTopics(current.entries, this.topics(id));
    if (current.index && !currentIndex(this.store, id, this.file(id, { name: indexName }))) current.index = '';
    return current;
  }

  snapshot(id: string): AssistantMemory {
    const current = this.legacy(id);
    const entries = this.entries(id, this.ids(id), current.entries);
    return {
      ...current,
      updatedAt: [current.updatedAt, entries[0]?.modifiedAt].filter(Boolean).sort().at(-1),
      entries,
      history: this.history(id),
      revision: this.revision(id),
    };
  }

  detail(id: string, changeId: string): MemberMemoryChangeDetail {
    const change = this.history(id).find((c) => c.id === changeId);
    if (!change) throw missing();
    const row = this.store.db.prepare('SELECT prior,next FROM member_memory_changes WHERE member=? AND id=?').get(id, changeId)!;
    return { ...change, before: optional(row.prior as string | null), after: optional(row.next as string | null) };
  }

  edit(id: string, edit: MemberMemoryEdit) {
    if (!edit || (edit.projectId !== undefined && typeof edit.projectId !== 'string')) throw invalid('Invalid memory edit');
    checkName(edit.name);
    if (!this.ids(id).has(edit.projectId) || readTopic(this.file(id, edit)) === undefined) throw missing();
    const existing = this.topics(id).get(keyOf(edit));
    if (edit.confirm !== undefined && (edit.confirm !== true || !existing?.inferred || !edit.text || digest(edit.text) !== existing.hash))
      throw stale();
    this.apply(
      id,
      edit.revision,
      [
        {
          name: edit.name,
          projectId: edit.projectId,
          text: edit.text,
          sources: edit.confirm ? existing!.sources : [],
          inferred: false,
          confirm: edit.confirm,
        },
      ],
      'owner'
    );
  }

  undo(id: string, revision: string, target: { changeId: string } | { runId: string }) {
    const history = this.history(id);
    const changes = 'runId' in target ? history.filter((c) => c.runId === target.runId) : history.filter((c) => c.id === target.changeId);
    if (!changes.length || !changes.every((c) => ('runId' in target ? c.canUndoRun : c.canUndo))) throw stale();
    const edits = changes.map((change) => {
      const row = this.store.db.prepare('SELECT meta,prior FROM member_memory_changes WHERE member=? AND id=?').get(id, change.id)!;
      const prev = (JSON.parse(String(row.meta)) as Change).previous;
      return {
        name: change.name,
        projectId: change.projectId,
        text: row.prior as string | null,
        sources: prev?.sources ?? [],
        inferred: prev?.inferred,
      };
    });
    this.apply(id, revision, edits, 'owner', undefined, true);
  }

  private apply(id: string, revision: string, edits: Edit[], origin: Change['origin'], runId?: string, undo = false) {
    const member = this.team.get(id);
    if (member.archivedAt || !revision || revision !== this.revision(id)) throw stale();
    if (!edits.length || edits.length > limits.memoryChangeBatch || new Set(edits.map(keyOf)).size !== edits.length)
      throw invalid('Supply a bounded batch with distinct topics.');
    const topics = this.topics(id);
    const home = this.team.memberDir(id);
    const now = new Date().toISOString();
    const files: FileChange[] = [];
    const changes: Change[] = [];
    for (const edit of edits) {
      const { name, projectId, text, sources, inferred } = edit;
      checkName(name);
      if (text !== null) validateText(text);
      const previous = topics.get(keyOf(edit));
      const before = readTopic(this.file(id, edit));
      if (text === null && before === undefined) throw missing();
      if (text !== null && !undo && !edit.confirm && redactOutbound(text).text !== text) throw invalid('Omit credentials from memory.');
      // The same words can change from an inference to a quoted user decision.
      const stated = previous?.inferred && origin !== 'owner' && !inferred;
      if (text === before && !edit.confirm && !undo && !stated) continue;
      if (origin !== 'owner' && inferred && previous && (previous.inferred === false || !previous.hash)) {
        throw invalid('A new inference cannot replace an explicit decision or reopen a forgotten topic.');
      }
      if (origin !== 'owner' && previous && previous.hash !== (before === undefined ? undefined : digest(before))) throw stale();
      if (origin !== 'owner' && sources.some((s) => this.withdrawn(id, s))) throw stale();
      // A delayed turn can have a fresh file revision but only older evidence.
      if (origin !== 'owner' && previous?.sources.some((prior) => sources.every((s) => Date.parse(s.at) < Date.parse(prior.at))))
        throw stale();
      if (origin !== 'owner' && previous?.protectedAt && sources.some((s) => s.at <= previous.protectedAt!)) throw stale();
      if (origin !== 'owner' && text !== null && !previous && !/^[\p{L}\p{N}_.-]+\.md$/u.test(name))
        throw invalid('Use a short topic slug ending in .md');
      if (before && before.length > MAX && text !== null) throw invalid('Topic too large for an in-place edit.');
      const action = undo ? 'undo' : text === null ? 'forget' : before === undefined ? 'create' : 'update';
      changes.push({ id: randomUUID(), name, projectId, origin, runId, action, at: now, sources, previous, groupSize: 0 });
      files.push({ name, projectId, before, after: text ?? undefined });
    }
    if (!changes.length) {
      if (origin === 'consolidation') throw invalid('No topic changed. Report unchanged.');
      return;
    }
    const modified = edits.filter((e) => files.some((file) => file.before !== file.after && keyOf(file) === keyOf(e)));
    for (const projectId of new Set(modified.map((e) => e.projectId))) {
      const path = join(memoryFolder(home, projectId), indexName);
      const before = readTopic(path);
      // Never sign a restored index containing titles from before a correction.
      const refresh = !currentIndex(this.store, id, path, projectId);
      const updates = new Map(modified.filter((e) => e.projectId === projectId).map((e) => [e.name, e]));
      for (const topic of topics.values()) {
        if (topic.projectId !== projectId || (topic.hash && !refresh) || updates.has(topic.name)) continue;
        const text = topic.hash ? readTopic(this.file(id, topic)) : undefined;
        updates.set(topic.name, { ...topic, text: text && digest(text) === topic.hash ? text : null });
      }
      const after = changedIndex(before ?? '', [...updates.values()]);
      files.push({ name: indexName, projectId, before, after });
    }
    this.store.transaction(() => {
      const db = this.store.db;
      for (const [i, change] of changes.entries()) {
        const key = keyOf(change),
          file = files[i]!,
          previous = topics.get(key);
        const source = edits.find((e) => keyOf(e) === key)!;
        const topic: Topic = {
          name: change.name,
          projectId: change.projectId,
          change: change.id,
          sources: source.sources,
          inferred: source.inferred,
          hash: file.after === undefined ? undefined : digest(file.after),
          protectedAt: origin === 'owner' ? now : previous?.protectedAt,
        };
        if (origin === 'owner' && !source.confirm) {
          // Reject the evidence even under another name. Forgetting removes the old history below.
          const revoke = db.prepare('INSERT OR IGNORE INTO member_memory_withdrawn(member,session,source) VALUES(?,?,?)');
          const history = db.prepare('SELECT meta FROM member_memory_changes WHERE member=? AND topic=?').all(id, key);
          const evidence = history.flatMap((row) => (JSON.parse(String(row.meta)) as Change).sources);
          for (const s of [...(previous?.sources ?? []), ...evidence]) {
            if (!this.store.findSession(s.sessionId)) continue;
            revoke.run(id, s.sessionId, digest(s.messageId));
            if (s.runId) revoke.run(id, s.sessionId, digest(s.runId));
          }
        }
        if (file.after !== undefined && !previous?.hash && Array.from(topics.values()).filter((t) => t.hash).length >= limits.memoryTopics)
          throw invalid('Too many memory topics.');
        topics.set(key, topic);
        db.prepare('INSERT OR REPLACE INTO member_memory_topics(member,topic,meta) VALUES(?,?,?)').run(id, key, JSON.stringify(topic));
        if (file.after === undefined) {
          db.prepare('DELETE FROM member_memory_changes WHERE member=? AND topic=?').run(id, key);
          delete change.previous;
        }
        change.groupSize = changes.length;
        db.prepare('INSERT INTO member_memory_changes(member,topic,id,meta,prior,next) VALUES(?,?,?,?,?,?)').run(
          id,
          key,
          change.id,
          JSON.stringify(change),
          file.after === undefined ? null : (file.before ?? null),
          file.after ?? null
        );
      }
      db.prepare(
        'DELETE FROM member_memory_changes WHERE member=? AND seq NOT IN (SELECT seq FROM member_memory_changes WHERE member=? ORDER BY seq DESC LIMIT ?)'
      ).run(id, id, limits.memoryChanges);
      this.files.write(id, home, files);
    });
  }

  withdrawn(id: string, source: Pick<Source, 'sessionId' | 'messageId' | 'runId'>) {
    const check = this.store.db.prepare('SELECT 1 FROM member_memory_withdrawn WHERE member=? AND session=? AND source=?');
    if (check.get(id, source.sessionId, digest(source.messageId))) return true;
    if (!this.store.db.prepare('SELECT 1 FROM member_memory_withdrawn WHERE member=? AND session=? LIMIT 1').get(id, source.sessionId))
      return false;
    const runId = source.runId ?? this.store.findRunByNativeMessage(source.sessionId, source.messageId)?.id;
    return Boolean(runId && check.get(id, source.sessionId, digest(runId)));
  }

  /** The run never chooses its own member, project or free-form source addresses. */
  applyReport(run: AssistantRun, report: MemoryReport, quoted: (source: ConsolidationSource, quote: string) => boolean) {
    const batch = run.memoryBatch;
    if (
      !batch ||
      !run.memberId ||
      batch.memberId !== run.memberId ||
      !this.team.get(run.memberId).memory.consolidation ||
      batch.revision !== this.revision(run.memberId)
    )
      throw stale();
    if (report.result === 'unchanged') {
      if (report.changes !== undefined && (!Array.isArray(report.changes) || report.changes.length))
        throw invalid('An unchanged report cannot change topics.');
      return;
    }
    if (
      report.result !== 'updated' ||
      !Array.isArray(report.changes) ||
      !report.changes.length ||
      report.changes.length > limits.memoryChangeBatch
    )
      throw invalid('Expected topic changes.');
    const byId = new Map(batch.sources.map((s) => [s.sourceId, s]));
    const edits: Edit[] = report.changes.map((value) => {
      if (
        !value ||
        typeof value !== 'object' ||
        !Array.isArray(value.sourceIds) ||
        !value.sourceIds.length ||
        value.sourceIds.length > limits.memorySources ||
        typeof value.inferred !== 'boolean'
      )
        throw invalid('Each topic needs evidence from this batch.');
      checkName(value.name);
      validateText(value.text);
      const sources: Source[] = value.sourceIds.map((ref: unknown) => {
        const evidence = typeof ref === 'string' && byId.get(ref);
        if (!evidence) throw invalid('Unknown source.');
        const s = this.store.findSession(evidence.sessionId);
        const project = s && this.store.findProject(s.projectId);
        if (
          !s ||
          !project ||
          !isPrivateMemberInteractiveSession(s) ||
          project.id !== evidence.projectId ||
          this.team.resolveFor(project, s)?.id !== run.memberId
        )
          throw stale();
        return {
          sessionId: s.id,
          projectId: scopeOf(project),
          messageId: evidence.messageId,
          at: evidence.at,
          version: evidence.version,
          start: evidence.start,
          end: evidence.end,
        };
      });
      if (
        !value.inferred &&
        (typeof value.quote !== 'string' || !value.quote.trim() || !value.sourceIds.some((ref: string) => quoted(byId.get(ref)!, value.quote)))
      )
        throw invalid('Only a direct user statement can be marked as stated.');
      const projectId = sources[0]!.projectId;
      if (!sources.every((s) => s.projectId === projectId)) throw invalid('Keep evidence from different projects in separate topics.');
      return { name: value.name, text: value.text, inferred: value.inferred, sources, projectId };
    });
    this.apply(run.memberId, batch.revision, edits, 'consolidation', run.id);
  }

  /** Recheck the caller on every invocation, including after the member or conversation was archived. */
  tool(sessionId: string, args: Record<string, unknown>, run?: AssistantRun): Record<string, unknown> {
    const session = this.store.getSession(sessionId);
    const project = this.store.getProject(session.projectId);
    const member = this.team.resolveFor(project, session);
    const batch =
      run?.job === 'consolidate' &&
      run.sessionId === sessionId &&
      run.state === 'running' &&
      !run.outcome &&
      run.memberId === member?.id &&
      member?.memory.consolidation
        ? run.memoryBatch
        : undefined;
    if (
      !member ||
      !this.team.allowsMemoryProject(member, project) ||
      session.archivedAt ||
      (!isPrivateMemberInteractiveSession(session) && !batch)
    )
      throw new AppError('TOOL_NOT_AVAILABLE', 'Member memory is unavailable in this conversation.');
    const id = member.id;
    const activeScope = scopeOf(project);
    const allowed = new Set<string | undefined>([undefined]);
    if (batch) {
      if (batch.revision !== this.revision(id)) throw stale();
      for (const source of batch.sources) allowed.add(scopeOf(this.store.getProject(source.projectId)));
    } else allowed.add(activeScope);
    const revision = this.revision(id);
    if (args.action === 'save') {
      if (batch || session.origin?.kind === 'channel' || (!session.agentMemberId && project.system !== 'assistant'))
        throw invalid('Only a foreground member conversation may save a topic here.');
      if (args.projectId !== undefined && args.projectId !== activeScope) throw invalid('The project comes from the current conversation.');
      const current = this.store.listActiveRuns(sessionId).filter((r) => r.state === 'running');
      if (current.length !== 1) throw stale();
      const turn = current[0]!;
      checkName(args.name);
      validateText(args.text);
      const quote = args.quote;
      if (
        quote !== undefined &&
        (session.origin || session.inheritedHistory || typeof quote !== 'string' || !quote.trim() || !turn.prompt.includes(quote))
      )
        throw invalid('Quote the user’s current message exactly.');
      const source: Source = {
        sessionId,
        projectId: activeScope,
        messageId: turn.native?.nativeMessageId ?? 'user:' + (turn.commandId || turn.id),
        at: turn.createdAt,
        runId: turn.id,
      };
      this.apply(
        id,
        String(args.revision),
        [{ name: args.name, text: args.text, sources: [source], inferred: !quote, projectId: activeScope }],
        'conversation'
      );
      return { saved: args.name, revision: this.revision(id), projectId: activeScope };
    }
    if (args.action === 'read') {
      checkName(args.name);
      const projectId = args.projectId;
      if (projectId !== undefined && typeof projectId !== 'string') throw missing();
      if (!allowed.has(projectId)) throw missing();
      const text = readTopic(this.file(id, { name: args.name, projectId }));
      if (text === undefined || text.length > MAX) throw missing();
      const topic = this.topics(id).get(topicKey(args.name, projectId));
      if (topic && topic.hash !== digest(text)) throw missing();
      return {
        kind: 'member-memory-read',
        memberId: id,
        name: args.name,
        projectId,
        text,
        revision,
        ...(topic?.hash === digest(text) ? { sources: this.sources(id, topic.sources), inferred: topic.inferred } : {}),
      };
    }
    if (args.action !== 'list' && args.action !== 'search') throw invalid('Use list, search, read or save.');
    const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
    if (args.action === 'search' && !query) throw invalid('A search query is required.');
    const known = this.topics(id);
    const entries = this.entries(id, allowed).filter((e) => !known.has(keyOf(e)) || known.get(keyOf(e))!.hash === digest(e.text));
    const matches = entries.filter((e) => !query || e.name.toLowerCase().includes(query) || e.text.toLowerCase().includes(query));
    const topics = matches
      .slice(0, query ? limits.memorySearchResults : limits.memoryTopics)
      .map(({ name, projectId, text, modifiedAt, inferred }) => {
        const offset = query ? Math.max(0, text.toLowerCase().indexOf(query) - 80) : 0;
        return { name, projectId, modifiedAt, inferred, excerpt: text.slice(offset, offset + 240) };
      });
    return { revision, topics, total: matches.length };
  }
}
