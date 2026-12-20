import type { Command } from 'commander';
import { createHash, randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { ChangesClient, changesExecutable } from '../changes/client.js';
import { changesTransport } from '../workspace/index-client.js';
import { changesSincePass, runVersionTest, versionTestResults, type ChangesCommandContext } from './changes-test.js';
import { stateDir } from './context.js';

/** Local history is scoped to the canonical working directory, independent of Workbench grants. */
export function registerChangesCommands(program: Command): void {
  const group = program.command('changes').description('inspect local file versions in the current directory (JSON)');
  async function withChanges(action: (context: ChangesCommandContext, root: string) => Promise<void>) {
    const root = await realpath(process.cwd());
    const workspaceId = 'local:' + createHash('sha256').update(root).digest('hex');
    const dir = stateDir(group.optsWithGlobals().stateDir);
    const bin = changesExecutable();
    if (!bin) throw new Error('riffet-changes is unavailable');
    const client = new ChangesClient(changesTransport(dir, bin, true));
    try { await action({ client, workspaceId, stateDir: dir }, root); }
    finally { await client.close(); }
  }
  async function run(op: string, fields: Record<string, unknown>) {
    await withChanges(async ({ client, workspaceId }, root) => {
      const data = await client.request({ op, workspaceId, ...fields, ...(op === 'capture' ? { root } : {}) });
      process.stdout.write(JSON.stringify(data) + '\n');
    });
  }
  group.command('capture').description('record a local version including uncommitted files')
    .option('--request-id <id>', 'reuse an interrupted request')
    .action(opts => run('capture', { requestId: opts.requestId ?? randomUUID() }));
  group.command('history').option('--path <file>').option('--cursor <cursor>')
    .action(opts => run('history', { path: opts.path, cursor: opts.cursor }));
  group.command('diff <version>').option('--base <version>').option('--path <file>').option('--cursor <cursor>')
    .action((revisionId, opts) => run('diff', { revisionId, path: opts.path, baseId: opts.base, cursor: opts.cursor }));
  group.command('preview <base> <left> <right>').description('preview a three-way comparison without touching files')
    .option('--undo', 'undo the left-to-base change on the right side').option('--path <file>').option('--cursor <cursor>')
    .action((baseId, leftId, rightId, opts) => run('preview', {
      baseId, leftId, rightId, strategy: opts.undo ? 'undo' : 'merge', path: opts.path, cursor: opts.cursor,
    }));
  group.command('fork <version>').option('--name <name>').option('--request-id <id>')
    .action((revisionId, opts) => run('fork', { revisionId, name: opts.name, requestId: opts.requestId ?? randomUUID() }));
  group.command('capture-fork <branch>').description('record the isolated directory without changing the original history head')
    .option('--parent <version>').option('--request-id <id>')
    .action((branchId, opts) => run('capture_fork', { branchId, expectedParent: opts.parent, requestId: opts.requestId ?? randomUUID() }));
  group.command('compose <base> <left> <right>').description('create a new logical branch from two non-conflicting versions')
    .option('--name <name>').option('--request-id <id>')
    .action((baseId, leftId, rightId, opts) => run('compose', { baseId, leftId, rightId, name: opts.name, requestId: opts.requestId ?? randomUUID() }));
  group.command('materialize <branch>').description('create an isolated writable directory from a logical branch')
    .option('--request-id <id>')
    .action((branchId, opts) => run('materialize', { branchId, requestId: opts.requestId ?? randomUUID() }));
  group.command('drop <branch>').description('release a logical branch')
    .option('--discard', 'permanently delete the isolated directory including any local edits')
    .action((branchId, opts) => run('drop_fork', { branchId, discard: opts.discard === true }));
  group.command('test <version> <command...>').description('run explicit argv in an isolated snapshot and record the result')
    .addHelpText('after', '\nExample: riffet changes test VERSION -- npm test\n')
    .action((revisionId, argv: string[]) => withChanges(context => runVersionTest(context, revisionId, argv)));
  group.command('test-results <command...>').description('list results for an exact test command')
    .option('--cursor <cursor>')
    .action((argv: string[], opts) => withChanges(context => versionTestResults(context, argv, opts.cursor)));
  group.command('since-pass <version> <command...>').description('compare a saved version with the most recent verified pass for the same command')
    .option('--path <file>', 'show file details and available historical symbols')
    .option('--cursor <cursor>', 'continue a comparison page')
    .option('--test-result <id>', 'use a specific passing receipt, including on later pages')
    .action((revisionId, argv: string[], opts) => withChanges(context => changesSincePass(context, revisionId, argv, opts)));
  group.command('verify').description('verify stored file contents and revision references')
    .action(() => run('verify', {}));
}
