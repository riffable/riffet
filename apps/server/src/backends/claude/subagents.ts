import { opendir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { AppError } from '../../errors.js';
import { SERVER_BUDGET } from '../../../../../packages/contracts/src/budgets.js';
import { captureTranscriptFile, transcriptChunks, transcriptLines, type TranscriptFileStamp } from '../shared/transcript-file.js';
import { projectOversizedClaudeRow } from './context-transcript.js';

const record = (value: unknown): Record<string, unknown> | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const text = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value.trim() : undefined;
const id = (value: unknown): string | undefined => typeof value === 'string' && /^[\w-]+$/.test(value) ? value : undefined;
const NO_TIME = new Date(0).toISOString();
const PROBE = 64;

/** A successful Skill fork is a child; only an explicit background launch outlives its caller. */
export function forkedSkill(call: { name: string; input: Record<string, unknown> }, result: Record<string, unknown>): { agentId: string; background?: boolean; title: string } | undefined {
  const agentId = id(result.agentId);
  if (call.name !== 'Skill' || result.success !== true || result.status !== 'forked' || !agentId) return undefined;
  const name = text(result.commandName) ?? text(call.input.skill);
  return { agentId, title: name ? `/${name}` : 'Skill', ...(typeof result.background === 'boolean' ? { background: result.background } : {}) };
}

interface Fork {
  agentId: string;
  background?: boolean;
  title: string;
  toolUseId: string;
  resultUuid: string;
}

/** Both transcript readers use the same identity and metadata, independent of their read cursors. */
export interface ClaudeSubagentMeta {
  agentId: string;
  toolUseId: string;
  parentAgentId?: string;
  finished: boolean;
  stopped: boolean;
  background: boolean;
  at: string;
  file: string;
  info: { title?: string; subagentType?: string; model?: string };
  /** The structured result that supplies an identity missing from metadata. */
  fork?: Fork;
}

/** A static share records every file read while discovering the owning tool calls. */
type KeepStamp = (path: string, stamp: TranscriptFileStamp) => void;

function checkReadFailure(error: unknown, signal?: AbortSignal, keepStamp?: KeepStamp): void {
  signal?.throwIfAborted();
  if (keepStamp && error instanceof AppError && error.code === 'NATIVE_HISTORY_CHANGED') throw error;
}

interface Scan {
  stamp: TranscriptFileStamp; offset: number; probe: Buffer;
  valid: boolean;
  calls: Map<string, { name: string; input: Record<string, unknown> }>;
  forks: Map<string, Fork | null>;
}

async function metadata(path: string, stamp: TranscriptFileStamp, signal?: AbortSignal, keepStamp?: KeepStamp): Promise<Record<string, unknown> | undefined> {
  if (stamp.size > SERVER_BUDGET.transcriptLineBytes) return undefined;
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of transcriptChunks(path, { stamp, signal })) chunks.push(chunk);
    const data = record(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    if (!data) return undefined;
    const fields: Record<string, unknown> = {};
    for (const key of ['parentAgentId', 'toolUseId', 'name', 'description', 'agentType', 'model', 'requestShape']) {
      const value = data[key];
      if (typeof value !== 'string') {
        if (key === 'parentAgentId' && value !== undefined) return undefined;
        continue;
      }
      if (value.length > SERVER_BUDGET.transcriptIdChars && ['parentAgentId', 'toolUseId'].includes(key)) return undefined;
      fields[key] = value.slice(0, SERVER_BUDGET.transcriptIdChars);
    }
    return { ...fields, finished: data.finished === true, stoppedByUser: data.stoppedByUser === true };
  } catch (error) { checkReadFailure(error, signal, keepStamp); return undefined; }
}

/**
 * Metadata normally names the spawning call. Forked Skills omit it, but their parent's tool result
 * names both ids. Scan each such owner once, then only its appended complete rows. This also repairs
 * sessions whose ordinary transcript cursor passed the result before this shape was understood.
 */
export class ClaudeSubagentDiscovery {
  private readonly metas = new Map<string, { stamp: string; value?: Record<string, unknown> }>();
  private readonly scans = new Map<string, Scan>();
  /** Only complete, readable evidence can retract a binding. Absence here means unknown. */
  private bindings = new Map<string, string | null>();
  private file?: string;

  clear(): void { this.metas.clear(); this.scans.clear(); this.bindings.clear(); }

  invalidates(agentId: string, toolUseId: string): boolean {
    return this.bindings.has(agentId) && this.bindings.get(agentId) !== toolUseId;
  }

  async read(file: string, signal?: AbortSignal, allowAppend = true, keepStamp?: KeepStamp): Promise<ClaudeSubagentMeta[]> {
    if (this.file !== file) { this.clear(); this.file = file; }
    const root = join(dirname(file), basename(file).replace(/\.jsonl$/, ''), 'subagents');
    const pending = await opendir(root).catch(() => undefined);
    if (!pending) { this.clear(); return []; }
    const agents = new Set<string>();
    for await (const entry of pending) {
      if (signal?.aborted) return [];
      const agentId = /^agent-([\w-]+)\.(?:meta\.json|jsonl)$/.exec(entry.name)?.[1];
      if (agentId) agents.add(agentId);
      if (agents.size >= SERVER_BUDGET.transcriptIndexEntries) return [];
    }
    const values: Array<{ agentId: string; value: Record<string, unknown>; at: string; metadata: boolean }> = [];
    for (const agentId of agents) {
      if (signal?.aborted) return [];
      const path = join(root, `agent-${agentId}.meta.json`);
      const info = await captureTranscriptFile(path).catch(() => undefined);
      if (!info) { values.push({ agentId, value: {}, at: NO_TIME, metadata: false }); continue; }
      keepStamp?.(path, info);
      const stamp = `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
      let held = this.metas.get(path);
      if (!held || held.stamp !== stamp) {
        const value = await metadata(path, info, signal, keepStamp);
        this.metas.set(path, held = { stamp, value });
      }
      // A partial metadata file cannot tell us which parent owns a nested child yet.
      if (held.value) values.push({ agentId, value: held.value, at: new Date(info.mtimeMs).toISOString(), metadata: true });
    }
    const owners = new Map<string, string | undefined>();
    for (const { value } of values) {
      const parent = id(value.parentAgentId);
      if (value.parentAgentId !== undefined && !parent) continue;
      const owner = parent ? join(root, `agent-${parent}.jsonl`) : file;
      if (!text(value.toolUseId) || value.name !== undefined || this.scans.has(owner)) owners.set(owner, parent);
    }
    const complete = new Set<string>();
    for (const [owner, parent] of owners) {
      if (signal?.aborted) return [];
      if (await this.scan(owner, parent, signal, allowAppend, keepStamp)) complete.add(owner);
    }
    if (signal?.aborted) return [];
    const bindings = new Map([...this.bindings].filter(([agentId]) => agents.has(agentId)));
    const metas: ClaudeSubagentMeta[] = [];
    for (const { agentId, value, at, metadata } of values) {
      const parentAgentId = id(value.parentAgentId);
      if (value.parentAgentId !== undefined && !parentAgentId) continue;
      const owner = parentAgentId ? join(root, `agent-${parentAgentId}.jsonl`) : file;
      const candidate = this.scans.get(owner)?.forks.get(agentId);
      const toolUseId = text(value.toolUseId) ?? candidate?.toolUseId;
      // No metadata means even the owning parent may still be unknown. A partial owner scan
      // similarly cannot prove absence, but a readable explicit metadata id is authoritative.
      const binding = metadata && (text(value.toolUseId) || complete.has(owner)) ? toolUseId ?? null : this.bindings.get(agentId);
      if (binding !== undefined) bindings.set(agentId, binding);
      if (!toolUseId) continue;
      const fork = candidate?.toolUseId === toolUseId ? candidate : undefined;
      if (binding !== undefined && binding !== toolUseId) continue;
      const title = text(value.description) ?? fork?.title, subagentType = text(value.agentType);
      const model = text(value.model) === 'inherit' ? undefined : text(value.model);
      metas.push({ agentId, toolUseId, at, file: join(root, `agent-${agentId}.jsonl`),
        finished: value.finished === true, stopped: value.stoppedByUser === true,
        background: fork?.background ?? (value.requestShape === 'background'),
        info: { ...(title ? { title } : {}), ...(subagentType ? { subagentType } : {}), ...(model ? { model } : {}) },
        ...(parentAgentId ? { parentAgentId } : {}), ...(fork ? { fork } : {}),
      });
    }
    this.bindings = bindings;
    for (const path of this.metas.keys()) if (!agents.has(basename(path, '.meta.json').slice('agent-'.length))) this.metas.delete(path);
    for (const path of this.scans.keys()) if (!owners.has(path)) this.scans.delete(path);
    const byAgent = new Map(metas.map(meta => [meta.agentId, meta]));
    const depth = (meta: ClaudeSubagentMeta, seen = new Set<string>()): number => {
      const parent = meta.parentAgentId ? byAgent.get(meta.parentAgentId) : undefined;
      if (!parent || seen.has(parent.agentId)) return 0;
      seen.add(parent.agentId);
      return 1 + depth(parent, seen);
    };
    return metas.map(meta => ({ meta, depth: depth(meta) }))
      .sort((a, b) => a.depth - b.depth || (a.meta.agentId < b.meta.agentId ? -1 : a.meta.agentId > b.meta.agentId ? 1 : 0)).map(({ meta }) => meta);
  }

  private async scan(file: string, parentAgentId: string | undefined, signal: AbortSignal | undefined, allowAppend: boolean, keepStamp?: KeepStamp): Promise<boolean> {
    try {
      const stamp = await captureTranscriptFile(file);
      keepStamp?.(file, stamp);
      const read = { stamp, signal, allowAppend };
      let previous = this.scans.get(file);
      if (previous) {
        const old = previous.stamp;
        const same = old.dev === stamp.dev && old.ino === stamp.ino;
        if (same && old.size === stamp.size && old.mtimeMs === stamp.mtimeMs && old.ctimeMs === stamp.ctimeMs) {
          return previous.valid && previous.offset === stamp.size;
        }
        const from = previous.offset - previous.probe.length;
        if (!same || stamp.size <= old.size) previous = undefined;
        else {
          const { offset, probe } = previous;
          for await (const chunk of transcriptChunks(file, { ...read, start: from, end: offset })) {
            if (!chunk.equals(probe)) previous = undefined;
          }
        }
      }
      const scan: Scan = {
        stamp, offset: previous?.offset ?? 0, probe: previous?.probe ?? Buffer.alloc(0), valid: previous?.valid ?? true,
        calls: new Map(previous?.calls), forks: new Map(previous?.forks),
      };
      let since = performance.now();
      for await (const line of transcriptLines(file, { ...read, start: scan.offset, probeBytes: PROBE })) {
        if (line.text === undefined) {
          const projected = await projectOversizedClaudeRow(file, stamp, line, signal, allowAppend);
          this.row(scan, projected, parentAgentId);
        } else if (line.text.includes('"tool_use"') || line.text.includes('"tool_result"')) {
          let parsed: Record<string, unknown> | undefined;
          try { parsed = record(JSON.parse(line.text)); } catch { scan.valid = false; }
          if (parsed) this.row(scan, parsed, parentAgentId);
        }
        if (scan.forks.size > SERVER_BUDGET.transcriptIndexEntries) return false;
        scan.offset = line.end;
        const tail = line.tail!;
        scan.probe = tail.length === PROBE ? tail : Buffer.concat([scan.probe, tail]).subarray(-PROBE);
        if (performance.now() - since >= 25) { await new Promise<void>(resolve => setImmediate(resolve)); since = performance.now(); }
      }
      this.scans.set(file, scan);
      return scan.valid && scan.offset === stamp.size;
    } catch (error) { checkReadFailure(error, signal, keepStamp); this.scans.delete(file); return false; }
  }

  private row(scan: Scan, row: Record<string, unknown>, parentAgentId: string | undefined): void {
    if (row.type !== 'assistant' && row.type !== 'user') return;
    if (parentAgentId ? row.agentId !== undefined && row.agentId !== parentAgentId : row.isSidechain === true || row.agentId !== undefined) return;
    const content = record(row.message)?.content;
    if (!Array.isArray(content)) return;
    const parts = content.map(record).filter((part): part is Record<string, unknown> => part !== undefined);
    if (row.type === 'assistant') {
      for (const part of parts) if (part.type === 'tool_use' && part.name === 'Skill' && text(part.id)) {
        const input = record(part.input);
        scan.calls.set(part.id as string, { name: 'Skill', input: { skill: text(input?.skill)?.slice(0, 120) } });
        while (scan.calls.size > 256) scan.calls.delete(scan.calls.keys().next().value!);
      }
      return;
    }
    const results = parts.filter(part => part.type === 'tool_result');
    for (const part of results) {
      const toolUseId = text(part.tool_use_id);
      if (!toolUseId) continue;
      const call = scan.calls.get(toolUseId);
      scan.calls.delete(toolUseId);
      const fork = call && results.length === 1 && part.is_error !== true ? forkedSkill(call, record(row.toolUseResult) ?? {}) : undefined;
      if (!fork) continue;
      const previous = scan.forks.get(fork.agentId);
      scan.forks.set(fork.agentId, previous === null || previous && previous.toolUseId !== toolUseId ? null
        : { ...fork, toolUseId, resultUuid: text(row.uuid) ?? `line-${scan.offset}` });
    }
  }
}
