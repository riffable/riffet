import { describe, expect, it } from 'vitest';
import { isDescendantOf, parsePsOutput, tokenizeArgs } from './process-table.js';

describe('process-table', () => {
  it('parses ps output lines and ignores headers or malformed rows', () => {
    const entries = parsePsOutput([
      '  PID  PPID ARGS',
      '',
      '  100     1 /opt/homebrew/bin/tmux',
      '  201   200   /usr/local/bin/node "/path/with spaces/cli.js" --resume chat-1  \r',
      'not-a-pid 1 foo',
    ].join('\n'));

    expect(entries).toEqual([
      { pid: 100, ppid: 1, args: '/opt/homebrew/bin/tmux' },
      { pid: 201, ppid: 200, args: '/usr/local/bin/node "/path/with spaces/cli.js" --resume chat-1' },
    ]);
  });

  it('tokenizes arguments while preserving quoted substrings', () => {
    expect(tokenizeArgs('node "/Users/my user/bin/pi" --session \'abc 123\' --flag')).toEqual([
      'node',
      '/Users/my user/bin/pi',
      '--session',
      'abc 123',
      '--flag',
    ]);
    expect(tokenizeArgs('  spaced\t\targs  ')).toEqual(['spaced', 'args']);
  });

  it('walks ancestor chains and terminates safely on cycles or pid <= 1', () => {
    const parentByPid = new Map<number, number>([
      [201, 200],
      [200, 100],
      [100, 1],
      [301, 300],
      [400, 400],
      [500, 501],
      [501, 500],
    ]);

    expect(isDescendantOf(201, new Set([200]), parentByPid)).toBe(true);
    expect(isDescendantOf(201, new Set([100]), parentByPid)).toBe(true);
    expect(isDescendantOf(201, new Set([201]), parentByPid)).toBe(true);
    expect(isDescendantOf(301, new Set([200]), parentByPid)).toBe(false);
    expect(isDescendantOf(400, new Set([200]), parentByPid)).toBe(false);
    expect(isDescendantOf(500, new Set([200]), parentByPid)).toBe(false);
    expect(isDescendantOf(1, new Set([1]), parentByPid)).toBe(false);
  });
});
