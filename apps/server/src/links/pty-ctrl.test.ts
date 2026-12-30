import { describe, expect, it } from 'vitest';
import { muxExecutable } from '../terminal/mux-bin.js';
import { spawnPtyStdio } from './pty-ctrl.js';

describe('spawnPtyStdio cross-platform PTY control channel', () => {
  it('spawns riffet-mux pty-stdio, relays input/output, accepts resize frames, and exits on closeControl', async () => {
    const muxBin = muxExecutable();
    if (!muxBin) return;

    const shell = process.platform === 'win32' ? (process.env.COMSPEC || 'cmd.exe') : '/bin/sh';
    const { child, ctrl, closeControl } = spawnPtyStdio({
      muxBin,
      command: shell,
      args: process.platform === 'win32' ? [] : ['-i'],
      cols: 80,
      rows: 24,
      cwd: process.cwd(),
      env: { ...process.env, TERM: 'xterm-256color' },
    });

    let output = '';
    child.stdout?.on('data', chunk => { output += chunk.toString('utf8'); });

    const resize = Buffer.alloc(4);
    resize.writeUInt16LE(110, 0);
    resize.writeUInt16LE(32, 2);
    ctrl.write(resize);

    const marker = 'RIFFET_PTY_CTRL_OK_42';
    child.stdin?.write(process.platform === 'win32' ? `echo ${marker}\r\n` : `echo ${marker}\n`);

    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && !output.includes(marker)) {
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    expect(output).toContain(marker);

    const exited = new Promise<void>(resolve => child.once('close', () => resolve()));
    closeControl();
    child.stdin?.destroy();
    await Promise.race([
      exited,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('PTY child did not exit after closeControl')), 5_000)),
    ]);
  });
});
