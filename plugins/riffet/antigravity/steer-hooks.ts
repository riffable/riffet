import { createHmac, randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDescendantProcess, NativeHookServer, runProcess } from '@riffet/plugin-api/kit';
import { installCapture, readJson, writeJson } from './bridge.js';
import type { PreparedAgySession } from './config.js';
import { agyRecord, type AgyRecord } from './protocol.js';

type HookHandler = (sessionId: string, nonce: string, hook: AgyRecord, signal: AbortSignal) => Promise<AgyRecord | void>;
type Launch = Pick<PreparedAgySession, 'root' | 'settingsPath'> & { nonce: string };

/** One loopback listener per plugin. Only sessions that use steer need an endpoint. */
export class AgySteerHookServer {
  private readonly server: NativeHookServer;
  private endpoint?: ReturnType<NativeHookServer['start']>;
  private readonly bindings = new Map<string, { nonce: string; root: string; path: string; replyKey: string; ready: Promise<void> }>();
  private readonly releasing = new Set<Promise<void>>();
  private closed = false;

  constructor(handle: HookHandler) {
    this.server = new NativeHookServer(async ({ sessionId, nonce, hook }, deliveryId, signal) => {
      if (typeof sessionId !== 'string' || typeof nonce !== 'string' || !agyRecord(hook) || this.closed) return;
      const binding = this.bindings.get(sessionId);
      if (!binding || binding.nonce !== nonce) return;
      const decision = await handle(sessionId, nonce, hook, signal);
      if (!decision || signal.aborted || this.bindings.get(sessionId) !== binding) return;
      // The CLI can outlive this listener. A process reusing its port cannot sign a decision.
      const body = JSON.stringify(decision);
      const mac = createHmac('sha256', binding.replyKey).update(deliveryId).update(body).digest('hex');
      return { body, mac };
    });
  }

  async bind(launch: Launch, sessionId: string): Promise<void> {
    if (this.closed) throw new Error('Antigravity hook bridge is closed');
    const existing = this.bindings.get(sessionId);
    if (existing?.nonce === launch.nonce) return existing.ready;
    this.endpoint ??= this.server.start().catch(error => {
      this.endpoint = undefined;
      throw error;
    });
    if (existing) this.unbind(sessionId, existing.nonce);
    const path = join(dirname(launch.settingsPath), 'steer-hook.json');
    const replyKey = randomBytes(32).toString('hex');
    const ready = this.endpoint.then(async endpoint => {
      // A CLI surviving a server update still calls the same hook script on disk.
      await installCapture(launch, launch.nonce, true);
      await writeJson(path, { ...endpoint, sessionId, nonce: launch.nonce, replyKey }, launch.root);
    });
    this.bindings.set(sessionId, { nonce: launch.nonce, root: launch.root, path, replyKey, ready });
    try { await ready; }
    catch (error) {
      this.unbind(sessionId, launch.nonce);
      throw error;
    }
  }

  unbind(sessionId: string, nonce: string): void {
    const binding = this.bindings.get(sessionId);
    if (!binding || binding.nonce !== nonce) return;
    this.bindings.delete(sessionId);
    const release = binding.ready.then(async () => {
      const current = await readJson(binding.path, binding.root);
      if (current?.replyKey === binding.replyKey && this.bindings.get(sessionId)?.path !== binding.path) {
        await rm(binding.path, { force: true });
      }
    }).catch(() => undefined);
    this.releasing.add(release);
    void release.finally(() => this.releasing.delete(release));
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const [id, binding] of this.bindings) this.unbind(id, binding.nonce);
    await Promise.all(this.releasing);
    await this.endpoint?.catch(() => undefined);
    await this.server.close();
  }
}

/** The stable hook script can also be invoked by an old CLI. Only the current pane's agy may consume a steer. */
export async function isAgyHookProcess(pid: unknown, agyPid: number, signal?: AbortSignal): Promise<boolean> {
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 1 || pid === agyPid || agyPid <= 1) return false;
  if (signal?.aborted) return false;
  const native = await isDescendantProcess(pid, agyPid, 1500);
  if (native !== undefined) return signal?.aborted ? false : native;
  const ps = await runProcess('/bin/ps', ['-A', '-o', 'pid=,ppid='], {
    cwd: '/', signal, timeoutMs: 1500, maxOutputBytes: 1024 * 1024,
  });
  if (ps.code !== 0 || ps.truncated || signal?.aborted) return false;
  const parents = new Map<number, number>();
  for (const line of ps.stdout.trim().split('\n')) {
    const [child, parent] = line.trim().split(/\s+/).map(Number);
    if (child && parent) parents.set(child, parent);
  }
  let current = pid;
  while (parents.has(current)) {
    const parent = parents.get(current)!;
    if (parent === agyPid) return true;
    parents.delete(current);
    current = parent;
  }
  return false;
}
