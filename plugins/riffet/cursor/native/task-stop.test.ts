import { describe, expect, it, vi } from 'vitest';
import { decodeSurfaceGrid, type TerminalSurfaceFrame, type TerminalWriteReceipt } from '@riffet/plugin-api/kit';
import type { AgentSessionView, AgentTerminalView } from '@riffet/plugin-api/experimental/agent';
import { cursorPort } from '../host-port.js';
import { FakeHost } from '../testing/fake-host.js';
import { stopTask, type TaskTarget } from './task-stop.js';

interface FakeTask {
  kind: 'shell' | 'agent';
  title: string;
  elapsed: number;
}

class FakeTaskListCli {
  mode: 'main' | 'pill-focused' | 'pager-empty' | 'pager' = 'main';
  tasks: FakeTask[];
  selected = 0;
  canKill = true;
  draft = '';
  emptyOnOpenMs = 0;
  killDelayMs = 0;
  clockTickBeforeKill = false;
  readonly keys: string[] = [];
  readonly watchers = new Set<(frame: TerminalSurfaceFrame, reason?: string) => void>();
  private frameId = 0;
  private outputRevision = 0;
  private lastSignature = '';

  constructor(tasks: FakeTask[]) {
    this.tasks = tasks.map(task => ({ ...task }));
  }

  private renderLines(): string[] {
    if (this.mode === 'pager-empty' || (this.mode === 'pager' && this.tasks.length === 0)) {
      return [
        '  ────────────────────────────────',
        '   Tasks (0 tasks)',
        '',
        '    No active tasks',
        '',
        '   Esc to close',
      ];
    }
    if (this.mode === 'pager') {
      const shells = this.tasks.filter(task => task.kind === 'shell');
      const agents = this.tasks.filter(task => task.kind === 'agent');
      const both = shells.length > 0 && agents.length > 0;
      const ordered = both ? [...shells, ...agents] : this.tasks;
      const rows: string[] = [
        '  ────────────────────────────────',
        `   Tasks (${ordered.length} ${ordered.length === 1 ? 'task' : 'tasks'})`,
        '',
      ];
      let section: 'shell' | 'agent' | undefined;
      ordered.forEach((task, index) => {
        if (both && task.kind !== section) {
          section = task.kind;
          rows.push(`    ${section === 'shell' ? 'Shells' : 'Subagents'}`);
        }
        const prefix = index === this.selected ? '   → ' : '     ';
        const clock = index === this.selected ? `  ${task.elapsed}s` : '';
        rows.push(`${prefix}${task.title}${clock}`);
      });
      rows.push('');
      const hints = [
        ...(ordered.length > 1 ? ['↑/↓ to navigate'] : []),
        'Enter to view',
        ...(this.canKill ? ['k to kill'] : []),
        'Esc to close',
      ];
      rows.push(`   ${hints.join(' • ')}`);
      return rows;
    }
    const pill = this.tasks.length > 0
      ? this.mode === 'pill-focused'
        ? `   ${this.tasks.length} ${this.tasks.length === 1 ? 'task' : 'tasks'} · Enter to view jobs`
        : `   ${this.tasks.length} ${this.tasks.length === 1 ? 'task' : 'tasks'}`
      : '';
    return [
      '  transcript line',
      `  → ${this.draft || 'Add a follow-up'}`,
      ...(pill ? [pill] : []),
      '  Claude Opus 5.5 300K High · 7.4%       Run Everything',
      '  /srv/home/alice/project · main',
    ];
  }

  frame(coverage: 'continuous' | 'detached' = 'continuous', terminalId = 'terminal-1', epoch = 1): TerminalSurfaceFrame {
    const rawLines = this.renderLines();
    const signature = rawLines.join('\n');
    if (signature !== this.lastSignature) {
      this.lastSignature = signature;
      this.outputRevision += 1;
    }
    const cols = 100;
    const rows = 20;
    const padded = [...rawLines, ...Array(Math.max(0, rows - rawLines.length)).fill('')];
    const grid = decodeSurfaceGrid(padded, { cols, rows, styled: false });
    return {
      terminalId,
      paneId: '%1',
      epoch,
      streamId: 'stream-1',
      frameId: ++this.frameId,
      outputRevision: this.outputRevision,
      capturedAt: Date.now(),
      coverage,
      cols,
      rows,
      cursorX: 4,
      cursorY: 1,
      cursorVisible: true,
      alternateScreen: false,
      paneInMode: false,
      paneDead: false,
      quietMs: 120,
      grid,
    };
  }

  notify(): void {
    if (!this.watchers.size) return;
    const next = this.frame();
    for (const listener of [...this.watchers]) listener(next, 'sync');
  }

  press(key: string): void {
    this.keys.push(key);
    if (this.mode === 'main' && key === 'Down' && this.tasks.length > 0) {
      this.mode = 'pill-focused';
      this.notify();
      return;
    }
    if (this.mode === 'pill-focused' && key === 'Enter') {
      this.selected = 0;
      if (this.emptyOnOpenMs > 0) {
        this.mode = 'pager-empty';
        this.notify();
        setTimeout(() => {
          if (this.mode === 'pager-empty') {
            this.mode = 'pager';
            this.notify();
          }
        }, this.emptyOnOpenMs);
      } else {
        this.mode = this.tasks.length > 0 ? 'pager' : 'pager-empty';
        this.notify();
      }
      return;
    }
    if ((this.mode === 'pager' || this.mode === 'pager-empty') && key === 'Escape') {
      this.mode = 'main';
      this.notify();
      return;
    }
    if (this.mode === 'pager') {
      if (key === 'Down' && this.selected < this.tasks.length - 1) {
        this.selected += 1;
        this.notify();
      } else if (key === 'Up' && this.selected > 0) {
        this.selected -= 1;
        this.notify();
      } else if (key === 'k' && this.canKill && this.tasks.length > 0) {
        const remove = () => {
          const shells = this.tasks.filter(task => task.kind === 'shell');
          const agents = this.tasks.filter(task => task.kind === 'agent');
          const both = shells.length > 0 && agents.length > 0;
          const ordered = both ? [...shells, ...agents] : this.tasks;
          const victim = ordered[this.selected];
          const idx = victim ? this.tasks.indexOf(victim) : -1;
          if (idx >= 0) this.tasks.splice(idx, 1);
          if (this.selected >= this.tasks.length) this.selected = Math.max(0, this.tasks.length - 1);
          if (this.tasks.length === 0) this.mode = 'pager-empty';
          this.notify();
        };
        if (this.clockTickBeforeKill) {
          this.tasks[this.selected]!.elapsed += 1;
          this.notify();
          setTimeout(remove, Math.max(this.killDelayMs, 40));
        } else if (this.killDelayMs > 0) {
          setTimeout(remove, this.killDelayMs);
        } else {
          remove();
        }
      }
    }
  }
}

function harness(cli: FakeTaskListCli, options: { ownerId?: string; useWatch?: boolean; coverage?: 'continuous' | 'detached' } = {}) {
  const session: AgentSessionView = {
    id: 'session-1',
    projectId: 'project-1',
    title: 'Test',
    state: 'idle',
    model: 'gpt-5',
    mode: 'agent',
    approval: 'unrestricted',
    terminalId: 'terminal-1',
  };
  const terminal: AgentTerminalView = {
    id: 'terminal-1',
    projectId: 'project-1',
    sessionId: session.id,
    kind: 'cursor',
    title: 'Cursor',
    cwd: '/srv/home/alice/project',
    state: 'running',
    epoch: 1,
    persistent: true,
    cols: 100,
    rows: 20,
    ...(options.ownerId ? { ownerId: options.ownerId } : {}),
    createdAt: '2026-01-01T00:00:00.000Z',
  };
  const host = new FakeHost({ sessions: [session], terminals: [terminal] });
  const coverage = options.coverage ?? 'continuous';
  host.control = {
    screen: async () => cli.frame(coverage).grid.plainText(),
    surfaceFrame: async () => cli.frame(coverage),
    keys: async keys => { for (const key of keys) cli.press(key); },
    paste: async () => {},
  };
  if (options.useWatch !== false) {
    host.terminals.watchSurface = (_terminalId, listener) => {
      cli.watchers.add(listener);
      return () => { cli.watchers.delete(listener); };
    };
  }
  return { port: cursorPort(host), session, terminal };
}

describe('stopTask declarative navigation', () => {
  it('opens empty-first pager, disambiguates duplicate titles by start order, kills target and closes with Escape', async () => {
    const cli = new FakeTaskListCli([
      { kind: 'shell', title: 'npm run dev', elapsed: 40 },
      { kind: 'shell', title: 'npm run dev', elapsed: 12 },
      { kind: 'agent', title: 'review the diff', elapsed: 5 },
    ]);
    cli.emptyOnOpenMs = 60;
    const { port, session, terminal } = harness(cli);
    const target: TaskTarget = {
      kind: 'shell',
      titles: ['npm run dev'],
      startedAt: '2026-01-01T00:01:00.000Z',
      peers: [
        { titles: ['npm run dev'], startedAt: '2026-01-01T00:00:00.000Z' },
        { titles: ['npm run dev'], startedAt: '2026-01-01T00:01:00.000Z' },
      ],
    };

    await stopTask(port, session.id, terminal.id, target, '2026.12.02-5c6ebdc');
    expect(cli.keys).toEqual(['Down', 'Enter', 'Down', 'k', 'Escape']);
    expect(cli.mode).toBe('main');
    expect(cli.tasks.map(t => `${t.kind}:${t.title}:${t.elapsed}`)).toEqual([
      'shell:npm run dev:40',
      'agent:review the diff:5',
    ]);
    expect(cli.watchers.size).toBe(0);
  });

  it('refuses to press k when `k to kill` hint is absent and still closes the pager with Escape', async () => {
    const cli = new FakeTaskListCli([{ kind: 'shell', title: 'sleep 60', elapsed: 3 }]);
    cli.canKill = false;
    const { port, session, terminal } = harness(cli);
    const target: TaskTarget = {
      kind: 'shell',
      titles: ['sleep 60'],
      peers: [{ titles: ['sleep 60'] }],
    };

    await expect(stopTask(port, session.id, terminal.id, target, '2026.12.02-5c6ebdc')).rejects.toMatchObject({ code: 'ACTIVITY_NOT_STOPPABLE' });
    expect(cli.keys).toEqual(['Down', 'Enter', 'Escape']);
    expect(cli.mode).toBe('main');
    expect(cli.tasks).toHaveLength(1);
    expect(cli.watchers.size).toBe(0);
  });

  it('refuses an unverified or unknown CLI version without pressing any keys', async () => {
    const cli = new FakeTaskListCli([{ kind: 'shell', title: 'sleep 60', elapsed: 3 }]);
    const { port, session, terminal } = harness(cli);
    const target: TaskTarget = {
      kind: 'shell',
      titles: ['sleep 60'],
      peers: [{ titles: ['sleep 60'] }],
    };

    await expect(stopTask(port, session.id, terminal.id, target, '2027.01.01-deadbee')).rejects.toMatchObject({
      code: 'ACTIVITY_NOT_STOPPABLE',
    });
    await expect(stopTask(port, session.id, terminal.id, target, undefined)).rejects.toMatchObject({
      code: 'ACTIVITY_NOT_STOPPABLE',
    });
    expect(cli.keys).toEqual([]);
    expect(cli.mode).toBe('main');
    expect(cli.watchers.size).toBe(0);
  });

  it('waits out a 1 s elapsed-clock tick after k without pressing k a second time', async () => {
    const cli = new FakeTaskListCli([{ kind: 'shell', title: 'sleep 60', elapsed: 9 }]);
    cli.clockTickBeforeKill = true;
    cli.killDelayMs = 60;
    const { port, session, terminal } = harness(cli);
    const target: TaskTarget = {
      kind: 'shell',
      titles: ['sleep 60'],
      peers: [{ titles: ['sleep 60'] }],
    };

    await stopTask(port, session.id, terminal.id, target, '2026.12.02-5c6ebdc');
    expect(cli.keys).toEqual(['Down', 'Enter', 'k', 'Escape']);
    expect(cli.tasks).toHaveLength(0);
    expect(cli.mode).toBe('main');
    expect(cli.watchers.size).toBe(0);
  });

  it('aborts cleanly with ACTIVITY_ENDED and Escape when the target exits before k', async () => {
    const cli = new FakeTaskListCli([
      { kind: 'shell', title: 'build', elapsed: 10 },
      { kind: 'shell', title: 'watch', elapsed: 4 },
    ]);
    const { port, session, terminal } = harness(cli);
    const origPress = cli.press.bind(cli);
    cli.press = (key: string) => {
      if (key === 'Enter') {
        origPress(key);
        // Target vanishes before selection moves onto it.
        cli.tasks = [{ kind: 'shell', title: 'build', elapsed: 11 }];
        cli.notify();
        return;
      }
      origPress(key);
    };
    const target: TaskTarget = {
      kind: 'shell',
      titles: ['watch'],
      peers: [{ titles: ['watch'] }],
    };

    await expect(stopTask(port, session.id, terminal.id, target, '2026.12.02-5c6ebdc')).rejects.toMatchObject({ code: 'ACTIVITY_ENDED' });
    expect(cli.keys).toEqual(['Down', 'Enter', 'Escape']);
    expect(cli.mode).toBe('main');
    expect(cli.tasks).toHaveLength(1);
  });

  it('refuses browser-owned terminals, drafts, or empty task pills before typing anything', async () => {
    const ownedCli = new FakeTaskListCli([{ kind: 'shell', title: 'sleep 60', elapsed: 2 }]);
    const owned = harness(ownedCli, { ownerId: 'browser-1' });
    const target: TaskTarget = { kind: 'shell', titles: ['sleep 60'], peers: [{ titles: ['sleep 60'] }] };
    await expect(stopTask(owned.port, owned.session.id, owned.terminal.id, target)).rejects.toMatchObject({ code: 'CLI_BUSY' });
    expect(ownedCli.keys).toEqual([]);

    const draftCli = new FakeTaskListCli([{ kind: 'shell', title: 'sleep 60', elapsed: 2 }]);
    draftCli.draft = 'unsent draft';
    const draft = harness(draftCli);
    await expect(stopTask(draft.port, draft.session.id, draft.terminal.id, target)).rejects.toMatchObject({ code: 'CLI_BUSY' });
    expect(draftCli.keys).toEqual([]);

    const noneCli = new FakeTaskListCli([]);
    const none = harness(noneCli);
    await expect(stopTask(none.port, none.session.id, none.terminal.id, target)).rejects.toMatchObject({ code: 'ACTIVITY_ENDED' });
    expect(noneCli.keys).toEqual([]);
  });

  it('forwards expectSurfaceEpoch through writeKeys for every task-stop navigation and close step', async () => {
    const cli = new FakeTaskListCli([{ kind: 'shell', title: 'sleep 60', elapsed: 3 }]);
    const { port, session, terminal } = harness(cli);
    const writeKeys = vi.fn(async (keys: string[], _opts?: { expectSurfaceEpoch?: number }): Promise<TerminalWriteReceipt> => {
      const beforeRev = cli.frame().outputRevision!;
      for (const key of keys) cli.press(key);
      return { outputRevision: beforeRev, surfaceEpoch: 15 };
    });
    const origInteract = port.terminals.interact.bind(port.terminals);
    port.terminals.interact = (id, task, opts) => origInteract(id, raw => task({
      ...raw,
      surfaceFrame: async () => ({ ...cli.frame(), surfaceEpoch: 15 }),
      keys: async () => { throw new Error('expected writeKeys'); },
      writeKeys,
    }), opts);

    const target: TaskTarget = { kind: 'shell', titles: ['sleep 60'], peers: [{ titles: ['sleep 60'] }] };
    await stopTask(port, session.id, terminal.id, target, '2026.12.02-5c6ebdc');
    expect(writeKeys.mock.calls).toEqual([
      [['Down'], { expectSurfaceEpoch: 15 }],
      [['Enter'], { expectSurfaceEpoch: 15 }],
      [['k'], { expectSurfaceEpoch: 15 }],
      [['Escape'], { expectSurfaceEpoch: 15 }],
    ]);
    expect(cli.mode).toBe('main');
    expect(cli.tasks).toHaveLength(0);
  });
});
