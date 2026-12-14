// Shared build, freshness-hash, and metadata helpers for native Rust artifacts
// (`scripts/build-mux.mjs`, `scripts/build-process.mjs`, and `scripts/build-index.mjs`).
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';

function compareCodepoint(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function isExecutable(candidate) {
  if (!candidate || !existsSync(candidate)) return false;
  try {
    if (!statSync(candidate).isFile()) return false;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function collectSourceFiles(dir, baseDir, outEntries, relPrefix = '') {
  if (!existsSync(dir)) return;
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => compareCodepoint(a.name, b.name));
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectSourceFiles(fullPath, baseDir, outEntries, relPrefix);
    } else if (entry.isFile()) {
      outEntries.push({
        rel: `${relPrefix}${relative(baseDir, fullPath).replaceAll('\\', '/')}`,
        fullPath,
      });
    }
  }
}

/**
 * Collects and sorts every file contributing to a native crate's build hash.
 * Each spec is `{ dir, fixedFiles, subdirs, prefix? }`.
 * Entries are sorted by UTF-8 / codepoint byte order on `rel` (never `localeCompare`)
 * to match Rust's `build.rs` and the server freshness checks byte-for-byte.
 */
export function collectCrateHashInputs(specs) {
  const entries = [];
  for (const spec of specs) {
    if (!spec?.dir || !existsSync(spec.dir)) continue;
    const prefix = spec.prefix ?? '';
    for (const fixed of spec.fixedFiles ?? []) {
      const fullPath = join(spec.dir, fixed);
      try {
        if (statSync(fullPath).isFile()) {
          entries.push({
            rel: `${prefix}${fixed.replaceAll('\\', '/')}`,
            fullPath,
          });
        }
      } catch { /* ignore missing */ }
    }
    for (const subdir of spec.subdirs ?? []) {
      collectSourceFiles(join(spec.dir, subdir), spec.dir, entries, prefix);
    }
  }
  entries.sort((a, b) => compareCodepoint(a.rel, b.rel));
  return entries;
}

/** Deterministic 64-char lowercase hex SHA-256 over the collected crate inputs. */
export function computeCrateTreeHash(specs) {
  const hash = createHash('sha256');
  for (const { rel, fullPath } of collectCrateHashInputs(specs)) {
    hash.update(rel);
    hash.update('\0');
    hash.update(readFileSync(fullPath));
    hash.update('\0');
  }
  return hash.digest('hex');
}

/** Maximum file modification time (ms) across all collected crate inputs. */
export function newestCrateInputMtimeMs(specs) {
  let newest = 0;
  for (const { fullPath } of collectCrateHashInputs(specs)) {
    const mtime = statSync(fullPath).mtimeMs;
    if (mtime > newest) newest = mtime;
  }
  return newest;
}

/** Resolves `cargo` from PATH or `~/.cargo/bin/cargo` (for shells that have not sourced `~/.cargo/env`). */
export function resolveCargoBin() {
  try {
    const res = spawnSync('cargo', ['--version'], { stdio: 'ignore', timeout: 3_000 });
    if (res.status === 0) return { bin: 'cargo' };
  } catch { /* fall through */ }
  const fallbackDir = join(homedir(), '.cargo', 'bin');
  const fallbackBin = join(fallbackDir, 'cargo');
  if (isExecutable(fallbackBin)) {
    try {
      const res = spawnSync(fallbackBin, ['--version'], { stdio: 'ignore', timeout: 3_000 });
      if (res.status === 0) return { bin: fallbackBin, extraPathDir: fallbackDir };
    } catch { /* ignore */ }
  }
  return undefined;
}

export function readMeta(metaPath) {
  try {
    return JSON.parse(readFileSync(metaPath, 'utf8'));
  } catch {
    return undefined;
  }
}

export function writeMetaAtomic(metaPath, payload, tempSuffix = `.${process.pid}.tmp`) {
  const tmp = `${metaPath}${tempSuffix}`;
  try {
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`);
    renameSync(tmp, metaPath);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}
