import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalPathSync } from '@riffet/plugin-api/kit';
import { ModuleContextInjector, estimateTokens, resolveModuleRepoRoot } from './module-context.js';

const tempDirs: string[] = [];

function createTempDir(prefix = 'riffet-module-ctx-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function markRiffetRepo(dir: string): void {
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'riffet', private: true }));
  writeFileSync(join(dir, 'scripts', 'aif.ts'), 'export {};\n');
}

function createRiffetRepo(): string {
  const dir = createTempDir();
  markRiffetRepo(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('ModuleContextInjector', () => {
  it('finds the deepest enclosing AGENTS.md with module frontmatter and ignores plain AGENTS.md', () => {
    const repo = createRiffetRepo();
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(join(repo, 'pkg', 'core', 'nested'), { recursive: true });

    writeFileSync(join(repo, 'AGENTS.md'), [
      '---',
      'module: repo.root',
      '---',
      '## 入口',
      '- `root.ts#main`：root entry',
    ].join('\n'));

    writeFileSync(join(repo, 'pkg', 'core', 'AGENTS.md'), [
      '---',
      'module: pkg.core',
      '---',
      '## 职责',
      'Core engine.',
      '## 入口',
      '- `nested/engine.ts#runEngine`：core entry point',
      '## 不变量',
      '- Keep state transitions pure.',
      '## 排障',
      '- Check logs if stuck.',
    ].join('\n'));

    // Plain AGENTS.md without `module:` frontmatter must be skipped in favor of pkg/core/AGENTS.md.
    writeFileSync(join(repo, 'pkg', 'core', 'nested', 'AGENTS.md'), '# Directory notes\n\nNo frontmatter here.\n');
    const target = join(repo, 'pkg', 'core', 'nested', 'engine.ts');
    writeFileSync(target, 'export function runEngine() {}\n');

    const injector = new ModuleContextInjector();
    const snippet = injector.contextForTool('sess-1', target, repo);

    expect(snippet).toBeDefined();
    expect(snippet).toContain('[AIF module: pkg.core (pkg/core/AGENTS.md)]');
    expect(snippet).toContain('## 入口');
    expect(snippet).toContain('`nested/engine.ts#runEngine`');
    expect(snippet).toContain('## 不变量');
    expect(snippet).toContain('Keep state transitions pure.');
    // Non-priority sections are omitted.
    expect(snippet).not.toContain('## 职责');
    expect(snippet).not.toContain('## 排障');
  });

  it('deduplicates per (session, module) and resets on resetSession', () => {
    const repo = createRiffetRepo();
    mkdirSync(join(repo, 'mod'), { recursive: true });
    writeFileSync(join(repo, 'mod', 'AGENTS.md'), [
      '---',
      'module: demo.mod',
      '---',
      '## 不变量',
      '- Always validate input at the boundary.',
    ].join('\n'));
    const fileA = join(repo, 'mod', 'a.ts');
    const fileB = join(repo, 'mod', 'b.ts');
    writeFileSync(fileA, 'export const a = 1;\n');
    writeFileSync(fileB, 'export const b = 2;\n');

    const injector = new ModuleContextInjector();

    // First touch in session 1 injects.
    const first = injector.contextForTool('sess-1', fileA, repo);
    expect(first).toContain('[AIF module: demo.mod (mod/AGENTS.md)]');
    // Empty ## 入口 is omitted.
    expect(first).not.toContain('## 入口');

    // Subsequent edit to another file in the same module is deduplicated.
    expect(injector.contextForTool('sess-1', fileB, repo)).toBeUndefined();

    // Subagent scope gets its own single injection, then deduplicates.
    expect(injector.contextForTool('sess-1', fileA, repo, 'agent-42')).toContain('[AIF module: demo.mod');
    expect(injector.contextForTool('sess-1', fileB, repo, 'agent-42')).toBeUndefined();

    // Different session gets its own injection.
    expect(injector.contextForTool('sess-2', fileA, repo)).toContain('[AIF module: demo.mod');

    // Resetting sess-1 (e.g. compaction or SessionEnd) clears both main thread and subagent scopes for sess-1 only.
    injector.resetSession('sess-1');
    expect(injector.contextForTool('sess-1', fileB, repo)).toContain('[AIF module: demo.mod');
    expect(injector.contextForTool('sess-1', fileB, repo, 'agent-42')).toContain('[AIF module: demo.mod');
    // sess-2 remains deduplicated.
    expect(injector.contextForTool('sess-2', fileB, repo)).toBeUndefined();
  });

  it('respects the 500-token cap, prioritizes target-matching bullets, preserves backtick spans, and includes matching co-change rules', () => {
    const repo = createRiffetRepo();
    mkdirSync(join(repo, 'svc'), { recursive: true });

    const fillerInvariants = Array.from({ length: 18 }, (_, i) =>
      `- \`other-${i}.ts#handler${i}\`：保持跨节点状态机一致性与幂等重放规则，确保第 ${i} 号队列在重试期间不会丢弃已确认事件或破坏序号单调性。`,
    );

    writeFileSync(join(repo, 'svc', 'AGENTS.md'), [
      '---',
      'module: billing.svc',
      'co-change:',
      '  - when: ledger.ts#postEntry',
      '    with:',
      '      - audit/trail.ts#recordLedger',
      '    reason: 账本入账格式变更必须同步更新审计轨迹解码器',
      '  - when: unrelated.ts#noop',
      '    with:',
      '      - other/file.ts',
      '    reason: should not match ledger.ts',
      '---',
      '## 入口',
      '- `other-0.ts#boot`：general bootstrap entry that does not match target',
      '- `ledger.ts#postEntry`：账本入账唯一入口，写入前校验借贷平衡。',
      '## 不变量',
      ...fillerInvariants,
      '- 修改 `ledger.ts#postEntry` 时必须保留双分录原子提交，禁止在事务外更新余额缓存。',
    ].join('\n'));

    const ledgerFile = join(repo, 'svc', 'ledger.ts');
    writeFileSync(ledgerFile, 'export function postEntry() {}\n');

    const injector = new ModuleContextInjector();
    const snippet = injector.contextForTool('sess-budget', ledgerFile, repo);

    expect(snippet).toBeDefined();
    expect(estimateTokens(snippet!)).toBeLessThanOrEqual(500);
    // Target-matching entry & invariant bullets must be prioritized above unrelated filler.
    expect(snippet).toContain('`ledger.ts#postEntry`');
    expect(snippet).toContain('禁止在事务外更新余额缓存');
    // Matching co-change rule is included; non-matching rule is omitted.
    expect(snippet).toContain('## co-change');
    expect(snippet).toContain('`audit/trail.ts#recordLedger`');
    expect(snippet).not.toContain('unrelated.ts');
    // Never cut inside a backtick span: backtick count must be even on every line.
    for (const line of snippet!.split('\n')) {
      const ticks = line.match(/`/g)?.length ?? 0;
      expect(ticks % 2).toBe(0);
    }
  });

  it('never splits an inline backtick span when truncating a single oversized bullet', () => {
    const repo = createRiffetRepo();
    mkdirSync(join(repo, 'mod'), { recursive: true });
    writeFileSync(join(repo, 'mod', 'AGENTS.md'), [
      '---',
      'module: long.bullet',
      '---',
      '## 不变量',
      `- \`target.ts#importantFn\`：${'保留核心状态不变量并验证边界条件'.repeat(18)}，同时核对 \`very/long/anchor/path/module-helper.ts#validateAllInvariantsBeforeCommit\` 再提交。`,
    ].join('\n'));
    const target = join(repo, 'mod', 'target.ts');
    writeFileSync(target, 'export function importantFn() {}\n');

    const injector = new ModuleContextInjector({ maxTokens: 120 });
    const snippet = injector.contextForTool('sess-trunc', target, repo);

    expect(snippet).toBeDefined();
    expect(estimateTokens(snippet!)).toBeLessThanOrEqual(120);
    expect(snippet).toContain('`target.ts#importantFn`');
    expect(snippet).toContain('…');
    for (const line of snippet!.split('\n')) {
      expect((line.match(/`/g)?.length ?? 0) % 2).toBe(0);
    }
  });

  it('reloads AGENTS.md when mtime changes', () => {
    const repo = createRiffetRepo();
    mkdirSync(join(repo, 'mod'), { recursive: true });
    const docPath = join(repo, 'mod', 'AGENTS.md');
    const target = join(repo, 'mod', 'item.ts');
    writeFileSync(target, 'export const item = 1;\n');

    writeFileSync(docPath, [
      '---',
      'module: hot.reload',
      '---',
      '## 不变量',
      '- Version 1 rule.',
    ].join('\n'));
    utimesSync(docPath, new Date(1_700_000_000_000), new Date(1_700_000_000_000));

    const injector = new ModuleContextInjector();
    const v1 = injector.contextForTool('sess-1', target, repo);
    expect(v1).toContain('Version 1 rule.');

    writeFileSync(docPath, [
      '---',
      'module: hot.reload',
      '---',
      '## 不变量',
      '- Version 2 updated rule.',
    ].join('\n'));
    utimesSync(docPath, new Date(1_700_000_010_000), new Date(1_700_000_010_000));

    const v2 = injector.contextForTool('sess-2', target, repo);
    expect(v2).toContain('Version 2 updated rule.');
    expect(v2).not.toContain('Version 1 rule.');
  });

  it('returns undefined when disabled by env var, when no module AGENTS.md exists, or on invalid paths', () => {
    const repo = createRiffetRepo();
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(join(repo, 'plain'), { recursive: true });
    const plainFile = join(repo, 'plain', 'index.ts');
    writeFileSync(plainFile, 'export {};\n');

    const injector = new ModuleContextInjector();
    // No AGENTS.md anywhere inside repo.
    expect(injector.contextForTool('sess-1', plainFile, repo)).toBeUndefined();

    // Non-path / non-existent inputs return undefined.
    expect(injector.contextForTool('sess-1', '', repo)).toBeUndefined();
    expect(injector.contextForTool('sess-1', 'https://example.com/a.ts', repo)).toBeUndefined();
    expect(injector.contextForTool('sess-1', join(repo, 'missing', 'dir', 'file.ts'), repo)).toBeUndefined();
    expect(injector.contextForTool('sess-1', 'relative/file.ts')).toBeUndefined();

    // Add a valid module AGENTS.md, then test opt-out env var.
    writeFileSync(join(repo, 'plain', 'AGENTS.md'), [
      '---',
      'module: plain.mod',
      '---',
      '## 不变量',
      '- Keep it clean.',
    ].join('\n'));

    const disabled = new ModuleContextInjector({ env: () => ({ RIFFET_DISABLE_AIF_HOOK_INJECT: '1' }) });
    expect(disabled.contextForTool('sess-1', plainFile, repo)).toBeUndefined();

    // Enabled resolves relative path against workspaceRoot and also supports Write to a new file in an existing module dir.
    expect(injector.contextForTool('sess-1', 'plain/new-file.ts', repo)).toContain('[AIF module: plain.mod');
  });

  it('evicts least-recently-used sessions when maxSessions cap is reached', () => {
    const repo = createRiffetRepo();
    mkdirSync(join(repo, 'mod'), { recursive: true });
    writeFileSync(join(repo, 'mod', 'AGENTS.md'), [
      '---',
      'module: cap.mod',
      '---',
      '## 不变量',
      '- Bounded cache.',
    ].join('\n'));
    const target = join(repo, 'mod', 'x.ts');
    writeFileSync(target, 'export {};\n');

    const injector = new ModuleContextInjector({ maxSessions: 2 });
    expect(injector.contextForTool('s1', target, repo)).toBeDefined();
    expect(injector.contextForTool('s2', target, repo)).toBeDefined();
    // Inserting s3 evicts s1.
    expect(injector.contextForTool('s3', target, repo)).toBeDefined();
    // s1 was evicted so it receives context again.
    expect(injector.contextForTool('s1', target, repo)).toBeDefined();
  });

  it('stops at nested .git boundaries and resolves repo-relative co-change rules inside nested worktrees', () => {
    const repo = createRiffetRepo();
    mkdirSync(join(repo, '.git'), { recursive: true });
    writeFileSync(join(repo, 'AGENTS.md'), [
      '---',
      'module: parent.root',
      '---',
      '## 不变量',
      '- Parent rule that must not bleed into a nested worktree.',
    ].join('\n'));

    // Nested git worktree without a module doc must NOT inherit parent's AGENTS.md.
    const emptyWt = join(repo, '.claude', 'worktrees', 'wt-empty');
    mkdirSync(join(emptyWt, 'src'), { recursive: true });
    writeFileSync(join(emptyWt, '.git'), 'gitdir: /tmp/fake\n');
    markRiffetRepo(emptyWt);
    const emptyTarget = join(emptyWt, 'src', 'a.ts');
    writeFileSync(emptyTarget, 'export {};\n');

    // Nested git worktree WITH its own module doc resolves repo-relative co-change relative to worktree root.
    const wt = join(repo, '.claude', 'worktrees', 'wt-mod');
    mkdirSync(join(wt, 'apps', 'web', 'src'), { recursive: true });
    writeFileSync(join(wt, '.git'), 'gitdir: /tmp/fake\n');
    markRiffetRepo(wt);
    writeFileSync(join(wt, 'apps', 'web', 'src', 'AGENTS.md'), [
      '---',
      'module: web.wt',
      'co-change:',
      '  - when: apps/web/src/a.ts#fn',
      '    with: [apps/web/src/b.ts]',
      '    reason: Keep a and b aligned.',
      '---',
      '## 不变量',
      '- Worktree invariant.',
    ].join('\n'));
    const wtTarget = join(wt, 'apps', 'web', 'src', 'a.ts');
    writeFileSync(wtTarget, 'export function fn() {}\n');

    const injector = new ModuleContextInjector();
    expect(injector.contextForTool('s1', emptyTarget, repo)).toBeUndefined();

    const snippet = injector.contextForTool('s1', wtTarget, repo);
    expect(snippet).toBeDefined();
    expect(snippet).toContain('[AIF module: web.wt (apps/web/src/AGENTS.md)]');
    expect(snippet).toContain('## co-change');
    expect(snippet).toContain('Keep a and b aligned.');
  });

  it('prefers the monorepo git root when the workspace is a subproject cwd', () => {
    const root = createTempDir('monorepo-root-');
    mkdirSync(join(root, '.git'), { recursive: true });
    const workspace = join(root, 'apps', 'server');
    mkdirSync(join(workspace, 'src'), { recursive: true });
    writeFileSync(join(workspace, 'AGENTS.md'), [
      '---',
      'module: mono.server',
      'co-change:',
      '  - when: apps/server/src/a.ts#fn',
      '    with: [apps/server/src/b.ts]',
      '    reason: Monorepo root anchors are repo-relative.',
      '---',
      '## 不变量',
      '- Monorepo invariant.',
    ].join('\n'));
    const target = join(workspace, 'src', 'a.ts');
    writeFileSync(target, 'export function fn() {}\n');

    const injector = new ModuleContextInjector();
    const snippet = injector.contextForTool('s-mono', target, workspace);
    expect(snippet).toContain('[AIF module: mono.server (apps/server/AGENTS.md)]');
    expect(snippet).toContain('Monorepo root anchors are repo-relative.');
  });

  it('uses the target sibling repo git root instead of an unrelated workspace', () => {
    const base = createTempDir('sibling-base-');
    const workspace = join(base, 'workspace');
    mkdirSync(workspace, { recursive: true });
    const sibling = join(base, 'sibling-repo');
    mkdirSync(join(sibling, '.git'), { recursive: true });
    mkdirSync(join(sibling, 'packages', 'core', 'src'), { recursive: true });
    writeFileSync(join(sibling, 'packages', 'core', 'AGENTS.md'), [
      '---',
      'module: sibling.core',
      'co-change:',
      '  - when: packages/core/src/a.ts#fn',
      '    with: [packages/core/src/b.ts]',
      '    reason: Sibling repo owns its anchors.',
      '---',
      '## 不变量',
      '- Sibling invariant.',
    ].join('\n'));
    const target = join(sibling, 'packages', 'core', 'src', 'a.ts');
    writeFileSync(target, 'export function fn() {}\n');

    const injector = new ModuleContextInjector();
    const snippet = injector.contextForTool('s-sib', target, workspace);
    expect(snippet).toContain('[AIF module: sibling.core (packages/core/AGENTS.md)]');
    expect(snippet).toContain('Sibling repo owns its anchors.');
  });

  it('activates for any repository with module frontmatter, not only riffet; repos without it stay untouched', () => {
    // An external repository (no riffet package.json, no scripts/aif.ts) with a valid module doc now
    // receives context: AIF is repo-agnostic (docs/guide/aif.md §3.8 / §5.5).
    const otherRepo = createTempDir('other-repo-');
    mkdirSync(join(otherRepo, '.git'), { recursive: true });
    mkdirSync(join(otherRepo, 'src'), { recursive: true });
    writeFileSync(join(otherRepo, 'package.json'), JSON.stringify({ name: 'acme-app' }));
    writeFileSync(join(otherRepo, 'src', 'AGENTS.md'), [
      '---',
      'module: acme.core',
      '---',
      '## 不变量',
      '- External repo rule is injected.',
    ].join('\n'));
    const target = join(otherRepo, 'src', 'index.ts');
    writeFileSync(target, 'export const ok = true;\n');

    const injector = new ModuleContextInjector();
    const snippet = injector.contextForTool('sess-ext', target, otherRepo);
    expect(snippet).toContain('[AIF module: acme.core (src/AGENTS.md)]');
    expect(snippet).toContain('External repo rule is injected.');

    // A repository with no module: frontmatter anywhere stays 100% untouched even if it has AGENTS.md.
    const plainRepo = createTempDir('plain-repo-');
    mkdirSync(join(plainRepo, '.git'), { recursive: true });
    mkdirSync(join(plainRepo, 'src'), { recursive: true });
    writeFileSync(join(plainRepo, 'AGENTS.md'), '# General notes\n\nNo frontmatter.\n');
    writeFileSync(join(plainRepo, 'src', 'AGENTS.md'), '# Team notes\n');
    const plainTarget = join(plainRepo, 'src', 'index.ts');
    writeFileSync(plainTarget, 'export const ok = true;\n');
    expect(injector.contextForTool('sess-plain', plainTarget, plainRepo)).toBeUndefined();

    // A package named "riffet" without scripts/aif.ts is no longer special either: the module doc is the key.
    const fakeRiffet = createTempDir('fake-riffet-');
    mkdirSync(join(fakeRiffet, '.git'), { recursive: true });
    writeFileSync(join(fakeRiffet, 'package.json'), JSON.stringify({ name: 'riffet' }));
    const fakeTarget = join(fakeRiffet, 'index.ts');
    writeFileSync(fakeTarget, 'export const ok = true;\n');
    expect(injector.contextForTool('sess-fake', fakeTarget, fakeRiffet)).toBeUndefined();
  });
});

describe('resolveModuleRepoRoot', () => {
  it('uses the monorepo git root above a subproject workspace (workspaceRoot = /repo/apps/server)', () => {
    expect(resolveModuleRepoRoot('/repo/apps/server/src/a.ts', '/repo/apps/server', '/repo')).toBe('/repo');
  });

  it('uses the target git root when the target is a sibling repo outside the workspace', () => {
    expect(resolveModuleRepoRoot('/sibling-repo/src/a.ts', '/repo/apps/server', '/sibling-repo')).toBe('/sibling-repo');
  });

  it('uses a nested worktree git root inside the workspace', () => {
    const wt = '/repo/.claude/worktrees/wt';
    expect(resolveModuleRepoRoot(`${wt}/apps/web/src/a.ts`, '/repo', wt)).toBe(wt);
  });

  it('falls back to the workspace when no git root is found', () => {
    expect(resolveModuleRepoRoot('/repo/apps/server/a.ts', '/repo/apps/server', undefined)).toBe('/repo/apps/server');
  });

  it('does not let a stray temp-root .git become the root of a temp workspace', () => {
    const tempRoot = tmpdir();
    const workspace = join(tempRoot, 'riffet-workspace');
    const target = join(workspace, 'mod', 'a.ts');
    expect(resolveModuleRepoRoot(target, workspace, tempRoot)).toBe(canonicalPathSync(workspace));
    expect(resolveModuleRepoRoot(target, workspace, tempRoot)).not.toBe(canonicalPathSync(tempRoot));
  });
});
