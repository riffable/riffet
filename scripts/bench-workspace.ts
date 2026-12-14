#!/usr/bin/env tsx
/**
 * P0 / SOTA workspace indexing and search benchmark (`docs/RIFFET-INDEX.md`).
 *
 * Compares legacy (`FileIndex` + `rg`) against native `riffet-index` (scan and mmap trigram index)
 * on either an existing repository (`--root <dir>`) or a deterministic synthetic monorepo
 * (`--files 100000`, `--files 500000`).
 *
 * Usage:
 *   pnpm bench:workspace                     # real repo (cwd) + 50k synthetic corpus
 *   pnpm bench:workspace --files 200000      # custom synthetic corpus size
 *   pnpm bench:workspace --root /path/to/repo --iterations 30
 *   pnpm bench:workspace --json
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { FileIndex, rankPaths, ripgrepSearch } from '../apps/server/src/workspace/file-index.js';
import { indexExecutable } from '../apps/server/src/workspace/index-bin.js';
import { IndexDaemonClient } from '../apps/server/src/workspace/index-client.js';

interface LatencyStats {
  samples: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
}

function summarize(values: number[]): LatencyStats {
  const sorted = [...values].sort((a, b) => a - b);
  const pick = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))] ?? 0;
  return {
    samples: sorted.length,
    p50Ms: Number(pick(0.50).toFixed(2)),
    p95Ms: Number(pick(0.95).toFixed(2)),
    p99Ms: Number(pick(0.99).toFixed(2)),
    maxMs: Number((sorted.at(-1) ?? 0).toFixed(2)),
  };
}

async function sample(iterations: number, fn: () => Promise<void>, warmup = 3): Promise<{ latency: LatencyStats; loopMaxMs: number }> {
  for (let i = 0; i < warmup; i++) await fn();
  const h = monitorEventLoopDelay({ resolution: 1 });
  h.enable();
  const times: number[] = [];
  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    await fn();
    times.push(performance.now() - start);
  }
  h.disable();
  return { latency: summarize(times), loopMaxMs: Number((h.max / 1e6).toFixed(2)) };
}

async function waitForPidExit(pid: number, timeoutMs = 5_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
      throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`riffet-index daemon pid ${pid} did not exit within ${timeoutMs}ms`);
}

function dirBytes(dir: string): number {
  if (!existsSync(dir)) return 0;
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop()!;
    let entries;
    try { entries = readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) try { total += statSync(full).size; } catch { /* ignore */ }
    }
  }
  return total;
}

function generateSyntheticRepo(root: string, totalFiles: number): { sourceBytes: number; rareNeedle: string; commonNeedle: string; regexNeedle: string; targetFile: string } {
  const modules = Math.max(10, Math.min(400, Math.ceil(totalFiles / 250)));
  const packagesPerModule = 4;
  mkdirSync(root, { recursive: true });
  writeFileSync(path.join(root, '.gitignore'), 'build/\ngenerated-ignored/\n*.tmp\n');
  mkdirSync(path.join(root, 'build'), { recursive: true });
  writeFileSync(path.join(root, 'build/IgnoredNeedle.kt'), 'class IgnoredNeedle { val mRiffetRareToken99 = 1 }\n');

  const rareNeedle = 'mRiffetRareToken99';
  const commonNeedle = 'onViewCreated';
  const regexNeedle = 'Riffet(?:Rare|Anchor)Token[0-9]{2}';
  const rareAt1 = Math.floor(totalFiles * 0.37);
  const rareAt2 = Math.floor(totalFiles * 0.83);
  let targetFile = '';
  let sourceBytes = 0;

  const createdDirs = new Set<string>();
  const ensureDir = (dir: string) => {
    if (createdDirs.has(dir)) return;
    mkdirSync(dir, { recursive: true });
    createdDirs.add(dir);
  };

  for (let i = 0; i < totalFiles; i++) {
    const mod = i % modules;
    const pkg = Math.floor(i / modules) % packagesPerModule;
    const dir = path.join(root, `modules/mod_${String(mod).padStart(3, '0')}/src/main/kotlin/com/riffet/pkg${pkg}`);
    ensureDir(dir);
    if (i < modules) {
      const gradle = path.join(root, `modules/mod_${String(mod).padStart(3, '0')}/build.gradle.kts`);
      if (!existsSync(gradle)) writeFileSync(gradle, 'plugins { id("com.android.library") }\n');
    }
    const cls = i === rareAt1 ? 'FeedFollowFragment' : `FeatureComponent${i}`;
    const ext = i % 5 === 0 ? 'java' : 'kt';
    const rel = `modules/mod_${String(mod).padStart(3, '0')}/src/main/kotlin/com/riffet/pkg${pkg}/${cls}.${ext}`;
    if (i === rareAt1) targetFile = rel;
    const body = ext === 'kt'
      ? `package com.riffet.pkg${pkg}\nclass ${cls}(val id: Int = ${i}) {\n  fun ${commonNeedle}(tag: String) = "${cls}_$tag"\n  ${i === rareAt1 || i === rareAt2 ? `val ${rareNeedle} = ${i}\n` : ''}  fun renderItem${i % 97}() = id * 2\n}\n`
      : `package com.riffet.pkg${pkg};\npublic class ${cls} {\n  public String ${commonNeedle}(String tag) { return "${cls}_" + tag; }\n  ${i === rareAt1 || i === rareAt2 ? `public int ${rareNeedle} = ${i};\n` : ''}  public int renderItem${i % 97}() { return ${i}; }\n}\n`;
    writeFileSync(path.join(root, rel), body);
    sourceBytes += Buffer.byteLength(body, 'utf8');
  }

  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '-A'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=bench', '-c', 'user.email=bench@riffet.example', 'commit', '-q', '-m', 'seed'], { cwd: root });
  return { sourceBytes, rareNeedle, commonNeedle, regexNeedle, targetFile };
}

async function runSuite(options: {
  name: string;
  root: string;
  sourceBytes?: number;
  findQuery: string;
  rareNeedle: string;
  commonNeedle: string;
  regexNeedle: string;
  targetFile?: string;
  iterations: number;
  bin?: string;
}) {
  const stateDir = mkdtempSync(path.join(tmpdir(), 'riffet-idx-bench-state-'));
  const legacyIndex = new FileIndex();
  let client: IndexDaemonClient | undefined;
  try {
    // Legacy cold path listing
    const legacyListStart = performance.now();
    const candidates = await legacyIndex.paths(options.root);
    const legacyListMs = Number((performance.now() - legacyListStart).toFixed(2));
    const totalPaths = candidates?.paths.length ?? 0;

    // Legacy fuzzy path search
    const legacyFind = candidates
      ? await sample(options.iterations, async () => { await rankPaths(candidates, options.findQuery, 50); })
      : undefined;

    // Legacy ripgrep search
    const legacyRare = await sample(Math.min(10, options.iterations), async () => {
      await ripgrepSearch(options.root, options.root, options.rareNeedle, 50, 0);
    }, 1);
    const legacyCommon = await sample(Math.min(15, options.iterations), async () => {
      await ripgrepSearch(options.root, options.root, options.commonNeedle, 50, 0);
    }, 1);
    const legacyRegex = await sample(Math.min(10, options.iterations), async () => {
      await ripgrepSearch(options.root, options.root, options.regexNeedle, 50, 0, undefined, { regex: true });
    }, 1);

    let nativeReport: Record<string, unknown> = { available: false };
    if (options.bin) {
      client = new IndexDaemonClient({ bin: options.bin, stateDir, idleExitMs: 120_000 });
      // Native cold find (includes daemon start + initial parallel walk)
      const nativeColdStart = performance.now();
      const firstFind = await client.findPaths(options.root, options.findQuery, 50, 0);
      const nativeColdFindMs = Number((performance.now() - nativeColdStart).toFixed(2));

      const nativeFind = await sample(options.iterations, async () => {
        await client!.findPaths(options.root, options.findQuery, 50, 0);
      });

      // Native unindexed scan (before trigram build)
      const nativeScanRare = await sample(Math.min(10, options.iterations), async () => {
        await client!.search(options.root, '', options.rareNeedle, 50, 0);
      }, 1);

      // Build persistent mmap trigram index + native multi-language symbol index
      const buildStart = performance.now();
      const built = await client.ensureIndex(options.root, { trigram: true, symbols: true, watch: true });
      const indexBuildMs = Number((performance.now() - buildStart).toFixed(2));
      const indexDiskBytes = dirBytes(path.join(stateDir, 'workspace-index'));

      // Native symbol search & outline benchmarks
      const nativeSymbolSearch = await sample(options.iterations, async () => {
        await client!.symbolSearch(options.root, options.findQuery, { types: true, limit: 20 });
      });
      const nativeOutline = options.targetFile
        ? await sample(options.iterations, async () => {
            await client!.outline(options.root, options.targetFile!);
          })
        : undefined;

      let rareHits = 0;
      let usedIndexRare = false;
      const nativeIndexedRare = await sample(options.iterations, async () => {
        const res = await client!.search(options.root, '', options.rareNeedle, 50, 0);
        rareHits = res.hits.length;
        usedIndexRare = Boolean(res.usedIndex);
      });
      const nativeIndexedCommon = await sample(options.iterations, async () => {
        await client!.search(options.root, '', options.commonNeedle, 50, 0);
      });
      let regexHits = 0;
      let usedIndexRegex = false;
      const nativeIndexedRegex = await sample(options.iterations, async () => {
        const res = await client!.search(options.root, '', options.regexNeedle, 50, 0, undefined, { regex: true });
        regexHits = res.hits.length;
        usedIndexRegex = Boolean(res.usedIndex);
      });

      // Incremental edit visibility via notify_dirty
      let editVisibleMs: number | undefined;
      if (options.targetFile) {
        const probeToken = `mRiffetLiveEdit_${Date.now()}`;
        const full = path.join(options.root, options.targetFile);
        const orig = readFileSync(full, 'utf8');
        try {
          writeFileSync(full, `${orig}\n// ${probeToken}\n`);
          const t0 = performance.now();
          await client.notifyDirty(options.root, [options.targetFile]);
          const res = await client.search(options.root, '', probeToken, 10, 0);
          editVisibleMs = res.hits.length > 0 ? Number((performance.now() - t0).toFixed(2)) : -1;
        } finally {
          writeFileSync(full, orig);
          await client.notifyDirty(options.root, [options.targetFile]);
        }
      }

      // Linked Git worktree shared-base benchmark (synthetic repo)
      let worktreeReport: Record<string, unknown> | undefined;
      if (options.targetFile) {
        const wtParent = mkdtempSync(path.join(tmpdir(), 'riffet-bench-wt-'));
        const wtDir = path.join(wtParent, 'wt');
        const wtBranch = `bench-wt-${process.pid}-${Date.now()}`;
        try {
          execFileSync('git', ['worktree', 'add', '-q', '-b', wtBranch, wtDir], { cwd: options.root });
          const wtToken = `mRiffetWorktreeToken_${Date.now()}`;
          const wtFile = path.join(wtDir, options.targetFile);
          writeFileSync(wtFile, `${readFileSync(wtFile, 'utf8')}\n// ${wtToken}\n`);
          const diskBefore = dirBytes(path.join(stateDir, 'workspace-index'));
          const wtStart = performance.now();
          const wtStatus = await client.ensureIndex(wtDir, { trigram: true, symbols: true, watch: false });
          const wtHit = await client.search(wtDir, '', wtToken, 10, 0);
          const wtMs = Number((performance.now() - wtStart).toFixed(2));
          const diskAfter = dirBytes(path.join(stateDir, 'workspace-index'));
          worktreeReport = {
            indexAndSearchMs: wtMs,
            sharedBase: Boolean(wtStatus.sharedBase),
            extraDiskBytes: Math.max(0, diskAfter - diskBefore),
            wtTokenHits: wtHit.hits.length,
          };
        } finally {
          try { execFileSync('git', ['worktree', 'remove', '--force', wtDir], { cwd: options.root }); } catch { /* ignore */ }
          try { execFileSync('git', ['branch', '-D', wtBranch], { cwd: options.root, stdio: 'ignore' }); } catch { /* ignore */ }
          rmSync(wtParent, { recursive: true, force: true });
        }
      }

      const daemonStatus = await client.status();

      // Restart recovery (stop daemon, wait for process exit, respawn, reload persisted mmap base.tidx)
      await client.close(true);
      await waitForPidExit(daemonStatus.pid, 5_000);
      client = new IndexDaemonClient({ bin: options.bin, stateDir, idleExitMs: 120_000 });
      const restartStart = performance.now();
      await client.ensureIndex(options.root, { trigram: true, watch: false });
      const afterRestart = await client.search(options.root, '', options.rareNeedle, 50, 0);
      const restartRecoverMs = Number((performance.now() - restartStart).toFixed(2));
      const restartedStatus = await client.status();
      const restartPidChanged = restartedStatus.pid !== daemonStatus.pid;
      if (!restartPidChanged) {
        throw new Error(`Restart recovery did not spawn a new daemon process (still pid ${restartedStatus.pid})`);
      }

      nativeReport = {
        available: true,
        binaryBytes: statSync(options.bin).size,
        coldFindMs: nativeColdFindMs,
        firstFindHits: firstFind.length,
        find: nativeFind,
        scanRare: nativeScanRare,
        indexBuildMs,
        indexStatus: built,
        indexDiskBytes,
        ...(options.sourceBytes ? { indexRatio: Number((indexDiskBytes / options.sourceBytes).toFixed(2)) } : {}),
        indexedRare: { ...nativeIndexedRare, hits: rareHits, usedIndex: usedIndexRare },
        indexedCommon: nativeIndexedCommon,
        indexedRegex: { ...nativeIndexedRegex, hits: regexHits, usedIndex: usedIndexRegex },
        symbolSearch: nativeSymbolSearch,
        ...(nativeOutline ? { outline: nativeOutline } : {}),
        ...(worktreeReport ? { worktree: worktreeReport } : {}),
        ...(editVisibleMs !== undefined ? { editVisibleMs } : {}),
        restartRecoverMs,
        restartPidChanged,
        restartUsedIndex: Boolean(afterRestart.usedIndex),
        daemonStatus,
      };
    }

    return {
      suite: options.name,
      root: options.root,
      totalPaths,
      ...(options.sourceBytes ? { sourceBytes: options.sourceBytes } : {}),
      legacy: {
        coldListMs: legacyListMs,
        find: legacyFind,
        rare: legacyRare,
        common: legacyCommon,
        regex: legacyRegex,
      },
      native: nativeReport,
    };
  } finally {
    await client?.close(true).catch(() => undefined);
    rmSync(stateDir, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  const flagValue = (name: string): string | undefined => {
    const idx = args.indexOf(name);
    return idx >= 0 ? args[idx + 1] : undefined;
  };
  const json = args.includes('--json');
  const rootArg = flagValue('--root');
  const rawFiles = flagValue('--files');
  const parsedFiles = rawFiles === undefined ? 0 : Number(rawFiles);
  if (!Number.isFinite(parsedFiles) || parsedFiles < 0 || !Number.isInteger(parsedFiles)) {
    throw new Error(`Invalid --files value: ${String(rawFiles)} (expected a non-negative integer)`);
  }
  const filesArg = parsedFiles;
  const rawIterations = flagValue('--iterations');
  const parsedIterations = rawIterations === undefined ? 25 : Number(rawIterations);
  if (!Number.isFinite(parsedIterations) || parsedIterations < 1 || !Number.isInteger(parsedIterations)) {
    throw new Error(`Invalid --iterations value: ${String(rawIterations)} (expected a positive integer)`);
  }
  const iterations = Math.max(5, parsedIterations);
  const bin = indexExecutable();

  const results: Array<Record<string, unknown>> = [];

  if (rootArg) {
    results.push(await runSuite({
      name: path.basename(rootArg),
      root: path.resolve(rootArg),
      findQuery: flagValue('--find') ?? 'FileIndex',
      rareNeedle: flagValue('--rare') ?? 'WORKSPACE_INDEX_BUDGET',
      commonNeedle: flagValue('--common') ?? 'export',
      regexNeedle: flagValue('--regex') ?? 'WORKSPACE_INDEX_(?:BUDGET|BACKEND)',
      iterations,
      bin,
    }));
  } else {
    results.push(await runSuite({
      name: 'riffet-repo',
      root: process.cwd(),
      findQuery: 'fileindex',
      rareNeedle: 'WORKSPACE_INDEX_BUDGET',
      commonNeedle: 'export async function',
      regexNeedle: 'WORKSPACE_INDEX_(?:BUDGET|BACKEND)',
      iterations,
      bin,
    }));

    const synthCount = filesArg > 0 ? filesArg : 50_000;
    const synthDir = mkdtempSync(path.join(tmpdir(), 'riffet-synth-repo-'));
    try {
      const genStart = performance.now();
      const synth = generateSyntheticRepo(synthDir, synthCount);
      const genMs = Math.round(performance.now() - genStart);
      const report = await runSuite({
        name: `synthetic-${synthCount}`,
        root: synthDir,
        sourceBytes: synth.sourceBytes,
        findQuery: 'fff',
        rareNeedle: synth.rareNeedle,
        commonNeedle: synth.commonNeedle,
        regexNeedle: synth.regexNeedle,
        targetFile: synth.targetFile,
        iterations,
        bin,
      });
      results.push({ ...report, generateMs: genMs });
    } finally {
      rmSync(synthDir, { recursive: true, force: true });
    }
  }

  if (json) {
    console.log(JSON.stringify(results, null, 2));
  } else {
    for (const r of results) {
      console.log(`\n=== ${String(r.suite)} (${String(r.totalPaths)} paths) ===`);
      console.log(JSON.stringify(r, null, 2));
    }
  }
}

void main();
