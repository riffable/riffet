import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function loadScopeHelpers() {
  const source = readFileSync(new URL('./index.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('const MAX_SYMLINK_HOPS = 40');
  const end = source.indexOf('\nfunction sendMessage', start);
  if (start < 0 || end < 0) throw new Error('Could not locate DSH bridge scope helpers');
  const declaration = source.slice(start, end);
  return new Function(
    'requiredString', 'isAbsolute', 'resolve', 'join', 'dirname', 'basename', 'realpathSync', 'lstatSync', 'readlinkSync',
    `${declaration}\nreturn { canonicalCwd, assertEntryScope, assertPersistedScope };`,
  )(
    (value: unknown, label: string) => {
      if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${label} must be a non-empty string`);
      return value;
    },
    isAbsolute, resolve, join, dirname, basename, realpathSync, lstatSync, readlinkSync,
  ) as {
    canonicalCwd: (value: unknown) => string;
    assertEntryScope: (entry: { workbenchSessionId: string; cwd: string }, sessionId: string, cwd: string) => void;
    assertPersistedScope: (snapshot: { session?: { id?: unknown; cwd?: unknown } }, nativeSessionId: string, cwd: string) => void;
  };
}

describe('DSH bridge workspace scope canonicalization', () => {
  it('canonicalizes symlinked workspaces and uncreated subdirectories', () => {
    const base = mkdtempSync(join(tmpdir(), 'riffet-dsh-scope-'));
    dirs.push(base);
    const physical = join(base, 'data00', 'home', 'alice', 'repo');
    const logicalHome = join(base, 'home', 'alice');
    mkdirSync(physical, { recursive: true });
    mkdirSync(join(base, 'home'), { recursive: true });
    symlinkSync(join(base, 'data00', 'home', 'alice'), logicalHome);

    const { canonicalCwd, assertEntryScope, assertPersistedScope } = loadScopeHelpers();
    const logicalRepo = join(logicalHome, 'repo');
    const realRepo = realpathSync(physical);

    expect(canonicalCwd(logicalRepo)).toBe(realRepo);
    expect(canonicalCwd(join(logicalRepo, 'future-subdir'))).toBe(join(realRepo, 'future-subdir'));

    // Both entry scope and persisted scope match logical vs physical spellings.
    expect(() => assertEntryScope({ workbenchSessionId: 's1', cwd: logicalRepo }, 's1', realRepo)).not.toThrow();
    expect(() => assertEntryScope({ workbenchSessionId: 's1', cwd: realRepo }, 's1', logicalRepo)).not.toThrow();
    expect(() => assertPersistedScope({ session: { id: 'n1', cwd: logicalRepo } }, 'n1', realRepo)).not.toThrow();
    expect(() => assertPersistedScope({ session: { id: 'n1', cwd: realRepo } }, 'n1', logicalRepo)).not.toThrow();

    // Unrelated workspace or non-absolute persisted cwd is still rejected.
    const other = join(base, 'other');
    mkdirSync(other);
    expect(() => assertEntryScope({ workbenchSessionId: 's1', cwd: logicalRepo }, 's1', other)).toThrow('another workspace');
    expect(() => assertPersistedScope({ session: { id: 'n1', cwd: other } }, 'n1', logicalRepo)).toThrow('another or unknown workspace');
    expect(() => assertPersistedScope({ session: { id: 'n1', cwd: 'relative/path' } }, 'n1', logicalRepo)).toThrow('another or unknown workspace');
  });
});
