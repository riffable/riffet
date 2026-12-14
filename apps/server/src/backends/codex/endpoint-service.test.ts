import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../store.js';
import { MuxHost } from '../../terminal/mux-host.js';
import { TerminalService } from '../../terminal/service.js';
import { codexInvocationFingerprint, codexTerminalEndpoint } from './endpoint.js';

const state = vi.hoisted(() => ({
  processChildren: {} as Record<string, number[]>,
  processErrors: {} as Record<string, string | number>,
  processArgv: {} as Record<string, string[]>,
  processCwd: {} as Record<string, string>,
  marker: undefined as string | undefined,
  launchPid: undefined as number | undefined,
  panePid: 101,
  calls: [] as Array<{ command: string; args: string[] }>,
}));

vi.mock('../../process/index.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../process/index.js')>()),
  snapshot: async () => {
    state.calls.push({ command: 'snapshot', args: [] });
    if (Object.keys(state.processErrors).length) return undefined;
    const children = new Map(Object.entries(state.processChildren).map(([pid, pids]) => [Number(pid), pids]));
    const pids = [...children.keys(), ...[...children.values()].flat()];
    return { rows: new Map(pids.map(pid => [pid, { pid }])), children, complete: true };
  },
  details: async ({ pid }: { pid: number }) => ({ argv: state.processArgv[pid] ?? ['/bin/zsh', '-i'], cwd: state.processCwd[pid] }),
}));

const threadId = 'a9d865e1-b3a4-4910-8487-222c985f0040';
const terminalId = 'terminal-codex-endpoint';
const panePid = 101;
const candidatePid = 102;
const secondCandidatePid = 103;

function commandFor(endpoint: string, cwd: string): string[] {
  return ['/opt/homebrew/bin/codex', '--remote', endpoint, '--cd', cwd, 'resume', threadId];
}

function addCandidate(pid: number, endpoint: string, cwd: string): void {
  state.processArgv[String(pid)] = commandFor(endpoint, cwd);
  state.processCwd[String(pid)] = cwd;
}

describe('codexTerminalEndpoint', () => {
  let directory: string;
  let cwd: string;
  let store: Store;
  let service: TerminalService;
  let sessionId: string;

  beforeEach(() => {
    state.processChildren = { [String(panePid)]: [] };
    state.processErrors = {};
    state.processArgv = {};
    state.processCwd = {};
    state.marker = undefined;
    state.launchPid = undefined;
    state.panePid = panePid;
    state.calls = [];

    vi.spyOn(MuxHost.prototype, 'status').mockImplementation(async (id: string) => {
      state.calls.push({ command: 'mux:status', args: [id] });
      return { alive: true, paneDead: false, childPid: state.panePid, cols: 100, rows: 40 };
    });
    vi.spyOn(MuxHost.prototype, 'livePanePid').mockImplementation(async (id: string) => {
      state.calls.push({ command: 'mux:livePanePid', args: [id] });
      return state.panePid;
    });
    vi.spyOn(MuxHost.prototype, 'getMeta').mockImplementation(async (id: string, keys?: readonly string[]) => {
      state.calls.push({ command: 'mux:getMeta', args: [id, ...(keys ?? [])] });
      const out: Record<string, string> = {};
      if (state.marker && (!keys || keys.includes('launchMarker'))) out.launchMarker = state.marker;
      if (state.launchPid !== undefined && (!keys || keys.includes('launchPid'))) out.launchPid = String(state.launchPid);
      return out;
    });
    vi.spyOn(MuxHost.prototype, 'setMeta').mockImplementation(async (id: string, entries: Record<string, string>) => {
      state.calls.push({ command: 'mux:setMeta', args: [id, ...Object.keys(entries)] });
      if (entries.launchMarker) state.marker = entries.launchMarker;
      if (entries.launchPid) state.launchPid = Number(entries.launchPid);
    });
    vi.spyOn(MuxHost.prototype, 'connect').mockImplementation(async () => {
      state.calls.push({ command: 'mux:connect', args: [] });
      throw new Error('must not attach');
    });
    vi.spyOn(MuxHost.prototype, 'create').mockImplementation(async () => {
      state.calls.push({ command: 'mux:create', args: [] });
      throw new Error('must not create');
    });

    directory = mkdtempSync(join(tmpdir(), 'riffet-codex-endpoint-'));
    cwd = directory;
    store = new Store(join(directory, 'store.sqlite'));
    const project = store.createProject(cwd, 'codex-endpoint-test');
    const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'codex', nativeSessionId: threadId });
    sessionId = session.id;
    store.updateSession(session.id, { terminalId, state: 'running' });
    store.saveTerminal({
      id: terminalId,
      projectId: project.id,
      sessionId: session.id,
      title: 'Codex',
      kind: 'native',
      host: 'mux',
      state: 'running',
      persistent: true,
      epoch: 0,
      cols: 100,
      rows: 40,
      createdAt: new Date().toISOString(),
    });
    service = new TerminalService(store, { stateDir: join(directory, 'state') });
  });

  const lookup = (thread: string, dir: string, expected?: string) => codexTerminalEndpoint({
    getSession: id => store.getSession(id), getProject: id => store.getProject(id), terminal: service,
  }, sessionId, terminalId, thread, dir, expected);
  const scanned = () => state.calls.some(({ command }) => command === 'snapshot');

  afterEach(() => {
    vi.useRealTimers();
    store.close();
    rmSync(directory, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('rejects an unlinked terminal or wrong provider thread before inspecting processes', async () => {
    expect(await lookup(`${threadId}-wrong`, cwd)).toBeUndefined();
    expect(state.calls).toHaveLength(0);

    store.updateSession(sessionId, { terminalId: 'another-terminal' });
    expect(await lookup(threadId, cwd)).toBeUndefined();
    expect(state.calls).toHaveLength(0);

    store.updateSession(sessionId, { terminalId });
    const otherSession = store.createSession({ projectId: store.getSession(sessionId).projectId, kind: 'native', backendId: 'codex', nativeSessionId: 'other-thread' });
    store.updateSession(otherSession.id, { terminalId });
    store.updateTerminal(terminalId, { sessionId: otherSession.id });
    expect(await lookup(threadId, cwd)).toBeUndefined();
    expect(state.calls).toHaveLength(0);
  });

  it('returns the endpoint from the matching process in the associated pane and does not attach', async () => {
    const endpoint = 'unix:///tmp/codex-app-server.sock';
    state.processChildren[String(panePid)] = [candidatePid];
    state.processArgv[String(panePid)] = ['/bin/zsh', '-i'];
    addCandidate(candidatePid, endpoint, cwd);

    expect(await lookup(threadId, cwd)).toBe(endpoint);
    expect(state.calls.some(({ command }) => command === 'mux:connect' || command === 'mux:create')).toBe(false);
  });

  it('rejects multiple matching processes that point at different app-server sockets', async () => {
    state.processChildren[String(panePid)] = [candidatePid, secondCandidatePid];
    addCandidate(candidatePid, 'unix:///tmp/codex-one.sock', cwd);
    addCandidate(secondCandidatePid, 'unix:///tmp/codex-two.sock', cwd);

    expect(await lookup(threadId, cwd)).toBeUndefined();
  });

  it('rejects an actual process cwd that differs from the project cwd', async () => {
    state.processChildren[String(panePid)] = [candidatePid];
    addCandidate(candidatePid, 'unix:///tmp/codex.sock', cwd);
    state.processCwd[String(candidatePid)] = join(directory, 'different-cwd');

    expect(await lookup(threadId, cwd)).toBeUndefined();
  });

  it('rejects a partial process tree even when its inspected prefix has one matching endpoint', async () => {
    state.processChildren[String(panePid)] = Array.from({ length: 32 }, (_, index) => candidatePid + index);
    addCandidate(candidatePid, 'unix:///first-owner.sock', cwd);
    addCandidate(candidatePid + 31, 'unix:///unvisited-owner.sock', cwd);

    expect(await lookup(threadId, cwd)).toBeUndefined();
  });

  it('rejects an incomplete process tree when sampling fails', async () => {
    state.processChildren[String(panePid)] = [candidatePid, secondCandidatePid];
    addCandidate(candidatePid, 'unix:///first-owner.sock', cwd);
    state.processErrors[String(secondCandidatePid)] = 'unreadable';

    expect(await lookup(threadId, cwd)).toBeUndefined();
  });

  it('rejects a stale launch marker even when process arguments look like Codex', async () => {
    state.processChildren[String(panePid)] = [candidatePid];
    addCandidate(candidatePid, 'unix:///tmp/codex.sock', cwd);
    state.marker = 'f'.repeat(64);

    expect(await lookup(threadId, cwd)).toBeUndefined();
  });

  it('verifies concurrent checks from the host launch record, without a process scan', async () => {
    const endpoint = 'unix:///tmp/codex-owner.sock';
    state.marker = codexInvocationFingerprint({ cwd, threadId, endpoint });
    state.launchPid = panePid;

    expect(await Promise.all(Array.from({ length: 8 }, () => lookup(threadId, cwd, endpoint)))).toEqual(Array(8).fill(endpoint));
    expect(scanned()).toBe(false);
    // A record for another endpoint proves nothing about this one: the pane is scanned.
    expect(await lookup(threadId, cwd, 'unix:///tmp/codex-other.sock')).toBeUndefined();
    expect(scanned()).toBe(true);
  });

  it('scans a pane whose process is not the recorded one, then records the matched launch for the next check', async () => {
    const endpoint = 'unix:///tmp/codex-adopted.sock';
    addCandidate(panePid, endpoint, cwd);
    state.marker = codexInvocationFingerprint({ cwd, threadId, endpoint });
    state.launchPid = panePid + 1000;

    expect(await lookup(threadId, cwd, endpoint)).toBe(endpoint);
    expect(scanned()).toBe(true);
    expect(state.launchPid).toBe(panePid);

    state.calls = [];
    expect(await lookup(threadId, cwd, endpoint)).toBe(endpoint);
    expect(scanned()).toBe(false);
  });

  it('stops the pane scan when its lookup budget expires', async () => {
    state.processChildren[String(panePid)] = [candidatePid];
    addCandidate(candidatePid, 'unix:///tmp/codex.sock', cwd);
    vi.spyOn(Date, 'now').mockReturnValueOnce(1000).mockReturnValue(6000);

    expect(await lookup(threadId, cwd)).toBeUndefined();
    expect(state.calls.some(({ command }) => command === 'snapshot')).toBe(false);
  });

  it('ends a hung lookup at its deadline and allows the next lookup to recover', async () => {
    const endpoint = 'unix:///tmp/recovered-codex.sock';
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.spyOn(service, 'inspectPane').mockImplementationOnce(async () => await new Promise(() => undefined))
      .mockResolvedValue([{ pid: candidatePid, argv: commandFor(endpoint, cwd) }]);

    const result = lookup(threadId, cwd);
    await vi.advanceTimersByTimeAsync(5000);

    expect(await result).toBeUndefined();
    expect(await lookup(threadId, cwd)).toBe(endpoint);
    expect(vi.getTimerCount()).toBe(0);
  });
});
