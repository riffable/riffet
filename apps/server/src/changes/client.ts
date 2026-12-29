import { accessSync, constants } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHANGES_BUDGET as budget } from '../../../../packages/contracts/src/budgets.js';
import { AppError } from '../errors.js';

/** The host reports its highest readable format. Existing v1 hosts still use the same wire protocol. */
export function supportedChangesFormat(version: unknown): boolean {
  return version === 1 || version === 2;
}

export interface ChangesRevision {
  id: string;
  workspaceId: string;
  rootHash: string;
  complete: boolean;
  createdAt?: string;
}
export interface ChangesFile {
  path: string;
  before: string | null;
  after: string | null;
  beforeBase64?: string;
  afterBase64?: string;
  mode?: string;
}
export interface ChangesDiff {
  complete?: boolean;
  hunks?: Array<{ beforeStart: number; beforeEnd: number; afterStart: number; afterEnd: number }>;
  beforeRef?: { hash: string; mode: string } | null;
  afterRef?: { hash: string; mode: string } | null;
  files?: Array<{ path: string; status: 'created' | 'modified' | 'deleted'; added: number; removed: number; binary?: boolean }>;
  total?: number;
  before?: string | null;
  after?: string | null;
  path?: string;
  status?: string;
  binary?: boolean;
}
/** A page beyond the last file or an empty comparison cannot establish a version read. */
export function hasChangeEvidence(
  diff: Pick<ChangesDiff, 'before' | 'after' | 'total'> & { files?: readonly unknown[] },
  allowEmptyVersion: boolean,
): boolean {
  if (diff.files) return diff.files.length > 0 || (allowEmptyVersion && diff.total === 0);
  return typeof diff.before === 'string' || typeof diff.after === 'string';
}

export interface ChangesPort {
  lookupRequest?(workspaceId: string, requestId: string): Promise<ChangesRevision | undefined>;
  retain?(workspaceId: string, revisionId: string, refId: string, requestId?: string): Promise<void>;
  release?(workspaceId: string, revisionId: string, refId: string, requestId?: string): Promise<void>;
  freeze(input: { workspaceId: string; requestId: string; meta: Record<string, unknown>; files: ChangesFile[] }): Promise<ChangesRevision>;
  diff(workspaceId: string, revisionId: string, options?: { baseId?: string; baseWorkspaceId?: string; path?: string; offset?: number; limit?: number }): Promise<ChangesDiff>;
}

export function changesExecutable(env = process.env): string | undefined {
  if (env.RIFFET_CHANGES_BUILD === 'skip' || env.RIFFET_CHANGES_BIN === 'off') return undefined;
  const here = fileURLToPath(new URL('.', import.meta.url));
  const root = resolve(here, here.endsWith('/src/changes/') ? '../../../..' : '..');
  const platform = `riffet-changes-${process.platform}-${process.arch}`;
  const configured = env.RIFFET_CHANGES_BIN || env.RIFFET_BUNDLED_CHANGES;
  for (const bin of configured ? [configured] : [
    resolve(root, 'bin/changes', platform), resolve(root, 'bin/riffet-changes'),
    resolve(root, 'crates/riffet-changes/target/release/riffet-changes'),
  ]) {
    try { accessSync(bin, constants.X_OK); return bin; } catch { /* not installed */ }
  }
  return undefined;
}

/** Only the framed transport is shared with Index. The two hosts use distinct sockets and stores. */
export interface ChangesTransport {
  rpc(body: Record<string, unknown>, options: { timeoutMs: number; signal?: AbortSignal }): Promise<Record<string, unknown>>;
  close(stopDaemon: boolean): Promise<void>;
}

export class ChangesClient implements ChangesPort {
  private readonly daemon: ChangesTransport;
  private readonly ephemeral: boolean;
  private readonly maxPending: number;
  private pending = 0;
  constructor(daemon: ChangesTransport, options: boolean | { ephemeral?: boolean; maxPending?: number } = false) {
    this.daemon = daemon;
    this.ephemeral = typeof options === 'boolean' ? options : Boolean(options.ephemeral);
    this.maxPending = typeof options === 'boolean' ? budget.maxPending : Math.max(1, options.maxPending ?? budget.maxPending);
  }
  async request(body: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (this.pending >= this.maxPending) throw new AppError('CHANGES_BUSY', 'Too many history requests', 429);
    this.pending++;
    try { return await this.daemon.rpc(body, { timeoutMs: budget.requestMs, signal }); }
    finally { this.pending--; }
  }
  async retain(workspaceId: string, revisionId: string, refId: string, requestId?: string) {
    await this.request({ op: 'retain', workspaceId, revisionId, refId, requestId });
  }
  async release(workspaceId: string, revisionId: string, refId: string, requestId?: string) {
    await this.request({ op: 'release', workspaceId, revisionId, refId, requestId });
  }
  async lookupRequest(workspaceId: string, requestId: string): Promise<ChangesRevision | undefined> {
    const result = await this.request({ op: 'lookup_request', workspaceId, requestId });
    return result.revision ? receipt(result.revision, workspaceId) : undefined;
  }
  async freeze(input: Parameters<ChangesPort['freeze']>[0]): Promise<ChangesRevision> {
    const { revision } = await this.request({ ...input, op: 'freeze' });
    return receipt(revision, input.workspaceId);
  }
  async diff(workspaceId: string, revisionId: string, options: Parameters<ChangesPort['diff']>[2] = {}): Promise<ChangesDiff> {
    return await this.request({ ...options, workspaceId, revisionId, op: 'diff' });
  }
  close(): Promise<void> { return this.daemon.close(this.ephemeral); }
}

function receipt(revision: unknown, workspaceId: string): ChangesRevision {
  const saved = revision as ChangesRevision;
  if (saved?.workspaceId !== workspaceId || !saved.id) throw new AppError('CHANGES_INVALID_RECEIPT', 'Invalid version receipt', 502);
  return { ...saved, ...(saved.createdAt ? { createdAt: new Date(saved.createdAt).toISOString() } : {}) };
}
