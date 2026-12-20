import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { changesExecutable } from '../changes/client.js';
import { changesTransport } from '../workspace/index-client.js';
import { indexExecutable, preferredIndexBackend } from '../workspace/index-bin.js';

const exec = promisify(execFile);
const bin = changesExecutable();
const entry = fileURLToPath(new URL('../cli.ts', import.meta.url));
const tsx = createRequire(import.meta.url).resolve('tsx');
const tsconfig = fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url));

it.runIf(bin)('reads the last recorded pass after restart and excludes a test that changed its checkout', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'riffet-cli-changes-test-'));
  const stateDir = join(temporary, 'state');
  const source = join(temporary, 'source');
  await mkdir(source);
  async function cli(...args: string[]) {
    const fullArgs = ['--import', tsx, entry, '--state-dir', stateDir, 'changes', ...args];
    try {
      const result = await exec(process.execPath, fullArgs, {
        cwd: source, env: { ...process.env, RIFFET_CHANGES_BIN: bin, TSX_TSCONFIG_PATH: tsconfig }, encoding: 'utf8',
      });
      return { ...result, status: 0, result: JSON.parse(result.stdout) };
    } catch (error) {
      const failure = error as { code?: number; stderr?: string; stdout?: string };
      if (!failure.stdout) throw error;
      return { status: failure.code, stderr: failure.stderr, result: JSON.parse(failure.stdout) };
    }
  }
  async function stopNative() {
    const client = changesTransport(stateDir, bin!, true);
    await client.rpc({ op: 'status' }, { timeoutMs: 3_000 });
    await client.close(true);
  }

  const sample = join(source, 'answer.ts');
  const oldText = 'export function alpha() { return 1; }\n';
  const newText = 'export function beta() { return 2; }\n';
  const program = [
    process.execPath, '-e',
    ['const fs = require("node:fs")', 'console.log("test output on stderr")',
      'if (fs.readFileSync("answer.ts", "utf8").includes("beta")) fs.writeFileSync("answer.ts", "generated")',
      'void "example-cli-argument-marker"'].join('; '),
  ];
  try {
    await writeFile(sample, oldText);
    const original = (await cli('capture')).result.revision.id;
    await writeFile(sample, newText);
    const candidate = (await cli('capture')).result.revision.id;
    const [passed, rewritten] = await Promise.all([
      cli('test', original, '--', ...program),
      cli('test', candidate, '--', ...program),
    ]);
    expect(passed).toMatchObject({
      status: 0, result: { status: 'passed', exitCode: 0, revisionId: original, versionCheck: 'same' },
    });
    expect(passed.stderr).toContain('test output on stderr');
    expect(passed.result.cleanup).toContain(passed.result.branchId);

    expect(rewritten).toMatchObject({
      status: 1, result: { status: 'unverified', exitCode: 0, revisionId: candidate, versionCheck: 'modified' },
    });
    expect(rewritten.result.branchId).not.toBe(passed.result.branchId);
    expect(await readFile(sample, 'utf8')).toBe(newText);
    expect(await readFile(join(rewritten.result.root, 'answer.ts'), 'utf8')).toBe('generated');

    expect((await cli('drop', passed.result.branchId, '--discard')).status).toBe(0);
    await stopNative();
    const database = new DatabaseSync(join(stateDir, 'changes', 'history.sqlite'));
    database.prepare('UPDATE revisions SET created=0 WHERE id=?').run(original);
    database.close();
    const collector = changesTransport(stateDir, bin!, true);
    try {
      const collected = await collector.rpc({ op: 'gc', workspaceId: 'system' }, { timeoutMs: 15_000 });
      expect(collected.revisions).toBe(1);
    } finally { await collector.close(); }
    const results = (await cli('test-results', '--', ...program)).result.results;
    expect(results.map((receipt: { test: { status: string } }) => receipt.test.status).sort()).toEqual(['passed', 'unverified']);
    expect(JSON.stringify(results)).not.toContain('example-cli-argument-marker');

    const compared = (await cli('since-pass', candidate, '--path', 'answer.ts', '--', ...program)).result;
    expect(compared).toMatchObject({
      status: 'compared', testedRevisionId: original, testResultId: passed.result.id,
      diff: { before: oldText, after: newText },
    });
    if (indexExecutable() && preferredIndexBackend() === 'native') {
      expect(compared.diff.symbols).toMatchObject({ before: [{ name: 'alpha' }], after: [{ name: 'beta' }] });
    }
    expect((await cli('since-pass', candidate, '--', process.execPath, '-v')).result).toMatchObject({ status: 'unknown', reason: 'no_passing_test' });
    expect((await cli('history')).result.revisions.map((version: { id: string }) => version.id)).toEqual([candidate]);
    expect((await cli('drop', rewritten.result.branchId, '--discard')).status).toBe(0);
  } finally {
    await stopNative().catch(() => undefined);
    await rm(temporary, { recursive: true, force: true });
  }
}, 90_000);
