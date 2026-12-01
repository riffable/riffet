/**
 * Validates the workbench's assumptions about Claude Code subagent storage against real sessions.
 *
 * A child transcript is read from `<projectDir>/<sessionId>/subagents/agent-<agentId>.jsonl`, and
 * the tool call it belongs to comes from metadata or a forked Skill's structured result. The layout
 * and the field are the CLI's own private shape: if they change, subagent rows silently stop
 * opening, so run this after a Claude Code update to see which assumption broke:
 *
 *   pnpm tsx scripts/probe-claude-subagents.ts [sessions]
 *
 * It only reads, and the sessions argument (default 40) bounds how many are inspected.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { ClaudeSubagentDiscovery } from '../apps/server/src/backends/claude/subagents.js';
import { projectTranscript } from '../apps/server/src/backends/shared/context-transcript.js';
import { transcriptChunks } from '../apps/server/src/backends/shared/transcript-file.js';

type Level = 'ok' | 'warn' | 'fail';
interface Check { level: Level; name: string; detail: string }
const checks: Check[] = [];
const add = (level: Level, name: string, detail: string) => { checks.push({ level, name, detail }); };

const limit = Number(process.argv[2] ?? 40);
const configDir = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
const projects = join(configDir, 'projects');
console.log(`config dir : ${configDir}`);
console.log('');

/** Find the claimed `tool_use` ids without carrying unclaimed calls or their payloads. */
async function toolUseIds(file: string, expected: ReadonlySet<string>): Promise<Set<string>> {
  const ids = new Set<string>();
  const schema = { message: { content: { '*': { type: true, id: true } } } } as const;
  for await (const result of projectTranscript(transcriptChunks(file, { allowAppend: true }), schema, { includeUnterminated: true })) {
    if (result.overflow) throw new Error(`Transcript row at byte ${result.start} exceeds the tool-use scan budget`);
    const message = result.row.message as { content?: unknown } | undefined;
    if (!Array.isArray(message?.content)) continue;
    for (const block of message.content) {
      if (block?.type === 'tool_use' && typeof block.id === 'string' && expected.has(block.id)) ids.add(block.id);
    }
    if (ids.size === expected.size) break;
  }
  return ids;
}

if (!existsSync(projects)) {
  add('fail', 'projects', `no ${projects} — has Claude Code ever run on this machine?`);
} else {
  const dirs = readdirSync(projects).filter((name) => !name.startsWith('.'));
  add(dirs.length ? 'ok' : 'warn', 'projects', `${dirs.length} project director${dirs.length === 1 ? 'y' : 'ies'}`);

  interface Session { project: string; sessionId: string; root: string; mtime: number }
  const sessions: Session[] = [];
  for (const project of dirs) {
    let entries: string[];
    try { entries = readdirSync(join(projects, project), { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name); } catch { continue; }
    for (const sessionId of entries) {
      const root = join(projects, project, sessionId, 'subagents');
      if (!existsSync(root)) continue;
      let mtime = 0;
      try { mtime = statSync(root).mtimeMs; } catch { /* keep zero */ }
      sessions.push({ project, sessionId, root, mtime });
    }
  }
  add(sessions.length ? 'ok' : 'warn', 'sessions with subagents', `${sessions.length} session director${sessions.length === 1 ? 'y' : 'ies'} hold a subagents/ folder`);

  const selected = sessions.sort((left, right) => right.mtime - left.mtime).slice(0, limit);
  let metas = 0, linked = 0, recovered = 0, unlinked = 0, missingFiles = 0, missingMeta = 0, nested = 0;
  const depths = new Map<number, number>();
  const sample: string[] = [];
  for (const session of selected) {
    const transcriptDir = join(projects, session.project);
    const sessionFile = join(transcriptDir, `${session.sessionId}.jsonl`);
    if (!existsSync(sessionFile)) { add('fail', `session ${session.sessionId.slice(0, 8)}`, 'subagents/ exists but the session JSONL does not'); continue; }
    const discovered = new Map((await new ClaudeSubagentDiscovery().read(sessionFile)).map(meta => [meta.agentId, meta]));
    const claims = new Map<string, Array<{ agentId: string; toolUseId: string; depth: number; agentType?: string; fromMeta: boolean }>>();
    let agentFiles: string[];
    try { agentFiles = readdirSync(session.root).filter(name => name.startsWith('agent-') && name.endsWith('.jsonl')); } catch { continue; }
    for (const agentFile of agentFiles) {
      const agentId = agentFile.slice('agent-'.length, -'.jsonl'.length);
      const metaFile = join(session.root, `agent-${agentId}.meta.json`);
      if (!existsSync(metaFile)) { missingMeta += 1; continue; }
      let meta: { toolUseId?: string; agentType?: string; spawnDepth?: number; parentAgentId?: string };
      try { meta = JSON.parse(readFileSync(metaFile, 'utf8')) as typeof meta; } catch { add('fail', `meta ${agentId}`, 'not JSON'); continue; }
      metas += 1;
      const depth = typeof meta.spawnDepth === 'number' ? meta.spawnDepth : -1;
      depths.set(depth, (depths.get(depth) ?? 0) + 1);
      const toolUseId = meta.toolUseId || discovered.get(agentId)?.toolUseId;
      if (!toolUseId) { unlinked += 1; continue; }
      // A nested child's tool call lives in its parent agent's transcript, not in the session's.
      const owner = meta.parentAgentId ? join(session.root, `agent-${meta.parentAgentId}.jsonl`) : sessionFile;
      if (meta.parentAgentId) nested += 1;
      const owned = claims.get(owner) ?? [];
      owned.push({ agentId, toolUseId, depth, agentType: meta.agentType, fromMeta: Boolean(meta.toolUseId) });
      claims.set(owner, owned);
    }
    for (const [owner, owned] of claims) {
      if (!existsSync(owner)) { missingFiles += owned.length; continue; }
      const ids = await toolUseIds(owner, new Set(owned.map(({ toolUseId }) => toolUseId))).catch((error: unknown) => {
        add('warn', basename(owner), error instanceof Error ? error.message : String(error));
        return undefined;
      });
      if (!ids) { missingFiles += owned.length; continue; }
      for (const claim of owned) {
        if (ids.has(claim.toolUseId)) {
          linked += 1;
          if (!claim.fromMeta) recovered += 1;
          if (sample.length < 5) sample.push(`${session.sessionId.slice(0, 8)} depth ${claim.depth} ${claim.agentType ?? '?'} → ${basename(owner)}`);
        } else add('warn', `child ${claim.agentId}`, `toolUseId ${claim.toolUseId} is not in ${basename(owner)}`);
      }
    }
  }

  add(metas ? 'ok' : 'fail', 'child metas', `${metas} read from ${selected.length} session(s)`);
  add(linked === metas ? 'ok' : 'warn', 'toolUseId linkage', `${linked - recovered} from metadata, ${recovered} from fork results, ${unlinked} unresolved, ${missingFiles} with an unreadable owner transcript`);
  add(missingMeta ? 'warn' : 'ok', 'meta beside every child', missingMeta ? `${missingMeta} child file(s) have no .meta.json` : 'every child file has a meta');
  add(nested ? 'ok' : 'warn', 'nested children', `${nested} child(ren) name a parentAgentId`);
  console.log(`depths     : ${[...depths].sort(([a], [b]) => a - b).map(([depth, count]) => `${depth}:${count}`).join('  ')}`);
  if (sample.length) console.log(`sample     :\n  ${sample.join('\n  ')}`);
  console.log('');
}

for (const check of checks) console.log(`${check.level === 'ok' ? '  ok' : check.level === 'warn' ? 'warn' : 'FAIL'}  ${check.name}: ${check.detail}`);
const failed = checks.filter(check => check.level === 'fail').length;
const warned = checks.filter(check => check.level === 'warn').length;
console.log('');
console.log(failed ? `${failed} assumption(s) broken${warned ? `, ${warned} warning(s)` : ''}.` : warned ? `All hard assumptions hold; ${warned} warning(s).` : 'All assumptions hold.');
process.exitCode = failed ? 1 : 0;
