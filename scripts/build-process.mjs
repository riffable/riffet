// Build the Node-API binding and the task host from the same Rust sources.
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const cwd = join(root, 'crates/riffet-process');
const temp = `.${process.pid}.tmp`;
const platform = process.platform;
if (!['darwin', 'linux'].includes(platform)) process.exit(0);
const arch = process.env.RIFFET_PROCESS_ARCH || process.arch;
const target = platform === 'darwin' && process.arch !== arch ? (arch === 'x64' ? 'x86_64-apple-darwin' : 'aarch64-apple-darwin') : '';
const release = join(cwd, 'target', target, 'release');
const dest = process.env.RIFFET_PROCESS_DIST || join(root, 'bin/process');
const tag = `${platform}-${arch}`;
const musl = platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime;
const addon = join(dest, `riffet-process-${tag}${musl ? '-musl' : ''}.node`);
const host = join(dest, `riffet-task-${tag}${musl ? '-musl' : ''}`);
if (process.argv.includes('--from-build') && process.env.RIFFET_PROCESS_PREBUILT) {
  mkdirSync(dest, { recursive: true });
  for (const item of [addon, host]) {
    copyFileSync(join(process.env.RIFFET_PROCESS_PREBUILT, basename(item)), item + temp);
    chmodSync(item + temp, 0o755);
    renameSync(item + temp, item);
  }
  process.exit(0);
}
const node = [process.env.NODE_INCLUDE_DIR, resolve(dirname(process.execPath), '../include/node'), '/usr/include/node', '/usr/local/include/node']
  .find(dir => dir && existsSync(join(dir, 'node_api.h')));
if (!node) throw new Error('Node headers missing. Set NODE_INCLUDE_DIR to the directory containing node_api.h.');
const flagsEnv = process.env.CARGO_ENCODED_RUSTFLAGS?.split('\x1f') ?? process.env.RUSTFLAGS?.split(/\s+/) ?? [];
const run = (bin, args) => execFileSync(bin, args, { cwd, stdio: 'inherit', env: { ...process.env,
  CARGO_ENCODED_RUSTFLAGS: [...flagsEnv, `--remap-path-prefix=${root}=/riffet/`].filter(Boolean).join('\x1f') } });
run('cargo', ['build', '--locked', '--release', '--target-dir', join(cwd, 'target'), ...(target ? ['--target', target] : [])]);
mkdirSync(dest, { recursive: true });
const flags = platform === 'darwin' ? ['-arch', arch === 'x64' ? 'x86_64' : 'arm64', '-bundle', '-undefined', 'dynamic_lookup', '-Wl,-dead_strip']
  : ['-shared', '-Wl,--gc-sections', '-Wl,--exclude-libs,ALL', '-s', '-ldl', '-lpthread', '-lm'];
run(process.env.CC || 'cc', ['-O2', '-fPIC', '-I', node, 'binding.c', join(release, 'libriffet_process.a'), ...flags, '-o', addon + temp]);
copyFileSync(join(release, 'riffet-task'), host + temp);
chmodSync(host + temp, 0o755);
for (const file of [addon, host]) {
  if (platform === 'darwin') run('codesign', ['--force', '--sign', '-', file + temp]);
  renameSync(file + temp, file);
}
