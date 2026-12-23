import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { modelArgs } from '../apps/server/src/backends/claude/models.js';
import { PROCESS_KIT_BUDGET, SERVER_BUDGET } from '../packages/contracts/src/budgets.js';
import type { VisionOptions, VisionSession } from './probe-android-model.js';

// One request at a time. A cancelled process is never reused, even if it eventually emits a result.
function start({ model, cwd, instructions, outputSchema, effort }: VisionOptions) {
  const args = modelArgs(model);
  const child = spawn(process.env.CLAUDE_CLI || 'claude', [
    '-p', '--bare', '--strict-mcp-config', '--tools', '', '--disable-slash-commands', '--no-session-persistence',
    '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    ...args, ...(!args.includes('--effort') ? ['--effort', effort ?? 'low'] : []),
    '--system-prompt', instructions + '\nReturn raw JSON only, no markdown. Every label must be very short (under 40 characters). Name the visible target only, no explanation. Match this schema: ' + JSON.stringify(outputSchema),
  ], { cwd, stdio: ['pipe', 'pipe', 'ignore'] });
  const closed = once(child, 'close').then(() => {}, () => {});
  let active: { resolve: (text: string) => void; reject: (error: Error) => void } | undefined;
  let stopped: Promise<void> | undefined;
  function close() {
    if (stopped) return stopped;
    active?.reject(Error('Claude vision session closed'));
    active = undefined;
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), SERVER_BUDGET.nativeSoftStopMs);
    timer.unref();
    stopped = closed.finally(() => clearTimeout(timer));
    return stopped;
  }
  child.on('error', close);
  child.stdin.on('error', close);
  child.on('close', close);
  let buffer = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    if (buffer.length > PROCESS_KIT_BUDGET.defaultOutputBytes) return void close();
    for (let end; (end = buffer.indexOf('\n')) !== -1;) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (!line.trim()) continue;
      try {
        const event = JSON.parse(line);
        if (event.type !== 'result') continue;
        if (!active || event.is_error || event.subtype !== 'success' || typeof event.result !== 'string') {
          active?.reject(Error('Claude vision turn failed'));
          return void close();
        }
        active.resolve(event.result.trim());
        active = undefined;
      } catch { return void close(); }
    }
  });
  return {
    async decide(path: string | null, prompt: string, signal: AbortSignal) {
      signal.throwIfAborted();
      const content: object[] = [{ type: 'text', text: prompt }];
      if (path !== null) {
        const data = await readFile(path, { signal });
        const media_type = data[0] === 0x89 ? 'image/png' : 'image/jpeg';
        content.push({ type: 'image', source: { type: 'base64', media_type, data: data.toString('base64') } });
      }
      signal.throwIfAborted();
      if (active || stopped) throw Error('Claude vision session unavailable');
      const cancel = () => { void close(); };
      signal.addEventListener('abort', cancel, { once: true });
      try {
        return await new Promise<string>((resolve, reject) => {
          active = { resolve, reject };
          child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n');
        });
      } finally { signal.removeEventListener('abort', cancel); }
    },
    close,
  };
}

export function openClaudeVisionModel(options: VisionOptions): VisionSession {
  let session: ReturnType<typeof start> | undefined = start(options);
  return {
    async decide(path: string | null, prompt: string, signal: AbortSignal) {
      signal.throwIfAborted();
      const current = session ??= start(options);
      try { return await current.decide(path, prompt, signal); }
      finally {
        if (signal.aborted && current === session) {
          session = undefined;
          await current.close();
        }
      }
    },
    async close() { await session?.close(); },
  };
}
