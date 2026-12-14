// The browser plugin's server side, loaded once the plugin is on (index.ts). Everything it opens closes with the
// activation; the profiles stay on disk for the next one.

import { spawn, type ChildProcess } from 'node:child_process';
import type { ActivationScope, Contributions, PluginHost } from '@riffet/plugin-api';
import { Browsers } from './browsers.js';
import { describeChoice } from './engine.js';
import { liveChannel } from './live.js';
import { browserPage, type InstallProgress, type Installer } from './page.js';
import { BROWSER_TOOL_GROUP } from './protocol.js';
import { toolGroup } from './tools.js';

const INSTALL_TIMEOUT_MS = 20 * 60_000;
const KILL_GRACE_MS = 3_000;
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

/** Parses one stdout/stderr line from `playwright-core install` into structured download progress. */
export function parseInstallProgressLine(rawLine: string, current: InstallProgress): { progress: InstallProgress; isProgressLine: boolean } {
  const line = rawLine.replace(ANSI, '').trim();
  if (!line) return { progress: current, isProgressLine: false };
  const start = /^Downloading\s+(.+?)\s+from\s+\S+$/i.exec(line);
  if (start) {
    const target = start[1]!.replace(/\s*\(playwright [^)]+\)/i, '').trim() || start[1]!.trim();
    return { progress: { percent: 0, phase: 'downloading', target }, isProgressLine: true };
  }
  const bar = /\|\s*(\d+(?:\.\d+)?)%\s+of\s+([0-9.]+\s*(?:[KMG]i?B|B))\b/i.exec(line);
  if (bar) {
    const percent = Math.min(100, Math.max(0, Math.round(Number(bar[1]))));
    const size = bar[2]!.trim();
    return {
      progress: {
        ...current,
        percent,
        size,
        phase: percent >= 100 ? 'extracting' : 'downloading',
      },
      isProgressLine: true,
    };
  }
  if (/\bdownloaded to\b/i.test(line)) {
    return { progress: { ...current, percent: 100, phase: 'extracting' }, isProgressLine: true };
  }
  return { progress: current, isProgressLine: false };
}

function killProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    if (process.platform !== 'win32') process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch { /* already exited */ }
}

export interface InstallCommandSpec {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

/** Runs `playwright-core install chromium-headless-shell` in the background while tracking live stdout progress. */
export function createInstaller(
  installCommand: () => InstallCommandSpec,
  cwd: string,
  signal: AbortSignal,
): Installer {
  let installing = false;
  let progress: InstallProgress | undefined;
  let failure: string | undefined;
  let activeCancel: (() => void) | undefined;

  return {
    running: () => installing,
    progress: () => progress,
    failure: () => failure,
    cancel() { activeCancel?.(); },
    start() {
      if (installing || signal.aborted) return;
      installing = true;
      failure = undefined;
      progress = { percent: 0, phase: 'preparing' };
      void (async () => {
        let cancelRequested = false;
        let timedOut = false;
        let timeout: NodeJS.Timeout | undefined;
        let killTimer: NodeJS.Timeout | undefined;
        let child: ChildProcess | undefined;
        let onAbort: (() => void) | undefined;

        const terminate = () => {
          if (!child || child.exitCode !== null || child.signalCode !== null) return;
          killProcessTree(child, 'SIGTERM');
          if (!killTimer) {
            killTimer = setTimeout(() => { if (child) killProcessTree(child, 'SIGKILL'); }, KILL_GRACE_MS);
            killTimer.unref();
          }
        };

        try {
          const command = installCommand();
          child = spawn(command.file, command.args, {
            cwd,
            env: command.env,
            stdio: ['ignore', 'pipe', 'pipe'],
            detached: process.platform !== 'win32',
          });
          activeCancel = () => { cancelRequested = true; terminate(); };
          onAbort = () => terminate();
          signal.addEventListener('abort', onAbort, { once: true });
          timeout = setTimeout(() => { timedOut = true; terminate(); }, INSTALL_TIMEOUT_MS);
          timeout.unref();

          let lastStdout = '';
          let lastStderr = '';
          const consume = (stream: NodeJS.ReadableStream | null, kind: 'stdout' | 'stderr') => {
            if (!stream) return () => undefined;
            let buffer = '';
            const handleLine = (line: string) => {
              const parsed = parseInstallProgressLine(line, progress ?? { percent: 0, phase: 'preparing' });
              progress = parsed.progress;
              if (!parsed.isProgressLine) {
                const clean = line.replace(ANSI, '').trim();
                if (clean) {
                  if (kind === 'stderr') lastStderr = clean.slice(0, 200);
                  else lastStdout = clean.slice(0, 200);
                }
              }
            };
            stream.setEncoding('utf8');
            stream.on('data', (chunk: string) => {
              buffer += chunk;
              const parts = buffer.split(/\r\n|\r|\n/);
              buffer = parts.pop() ?? '';
              for (const part of parts) handleLine(part);
            });
            return () => { if (buffer) { handleLine(buffer); buffer = ''; } };
          };
          const flushStdout = consume(child.stdout, 'stdout');
          const flushStderr = consume(child.stderr, 'stderr');

          const { code, exitSignal } = await new Promise<{ code: number | null; exitSignal: NodeJS.Signals | null }>((resolve, reject) => {
            child!.once('error', reject);
            child!.once('close', (exitCode, termSignal) => resolve({ code: exitCode, exitSignal: termSignal }));
          });
          flushStdout();
          flushStderr();

          if (!cancelRequested && !signal.aborted && code !== 0) {
            failure = timedOut
              ? 'timed out'
              : lastStderr || lastStdout || (code !== null ? `exit ${code}` : `killed (${exitSignal ?? 'signal'})`);
          }
        } catch (error) {
          if (!cancelRequested && !signal.aborted) failure = error instanceof Error ? error.message : String(error);
        } finally {
          if (timeout) clearTimeout(timeout);
          if (killTimer) clearTimeout(killTimer);
          if (onAbort) signal.removeEventListener('abort', onAbort);
          activeCancel = undefined;
          installing = false;
          progress = undefined;
        }
      })();
    },
  };
}

export async function activate(host: PluginHost, scope: ActivationScope): Promise<Contributions> {
  const stateDir = await host.stateDir();
  const browsers = new Browsers(host, stateDir);
  scope.onDispose(() => browsers.dispose());

  // `playwright-core install chromium-headless-shell` into the plugin's own directory. It runs on after the page's button returns.
  const installer = createInstaller(() => browsers.engine.installCommand(), stateDir, scope.signal);

  return {
    agentTools: { [BROWSER_TOOL_GROUP]: toolGroup(browsers, host) },
    channels: { 'riffet.browser/live': liveChannel(browsers, host) },
    page: browserPage(browsers, host, installer),
    async status() {
      const choice = browsers.choice;
      if (installer.running()) {
        const progress = installer.progress();
        const message = progress?.phase === 'extracting'
          ? 'Extracting the browser…'
          : progress && progress.percent > 0
            ? `Downloading the browser… (${progress.percent}%)`
            : 'Downloading the browser…';
        return { state: 'attention', message };
      }
      return browsers.installed() ? { state: 'ready', message: describeChoice(choice) } : { state: 'attention', message: choice.kind === 'bundled' ? 'Download the browser to use it' : `${describeChoice(choice)} was not found` };
    },
    async doctorChecks() {
      const choice = browsers.choice;
      const installed = browsers.installed();
      return [{
        id: 'browser', label: 'Browser', status: installed ? 'ok' : 'warn',
        detail: installed ? describeChoice(choice) : `${describeChoice(choice)} is not installed`,
        ...(installed ? {} : { fix: choice.kind === 'bundled' ? 'Plugins › Browser › Settings: download it' : 'Install it, or choose another browser in Plugins › Browser › Settings' }),
      }];
    },
  };
}
