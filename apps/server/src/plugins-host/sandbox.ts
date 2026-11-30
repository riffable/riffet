import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, open, readlink, realpath } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { PLUGIN_SANDBOX_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import { AppError } from '../errors.js';

// Operating-system isolation for the process an installed package runs in (docs/PLUGIN_ARCHITECTURE.md "执行位置").
// Seatbelt uses an outbound rule for the host proxy. Bubblewrap creates a private network namespace
// and mounts only the proxy's Unix socket. The Node permission model stays on as a second layer.

export const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
export const UNSAFE_ENV = 'RIFFET_UNSAFE_PLUGIN_PROCESS';
export const LINUX_EGRESS_SOCKET = '/run/riffet-egress.sock';
export const SYSTEMD_SCOPE_STARTED = 'riffet: systemd scope started';

interface SandboxPolicy {
  /** Real paths the process may read: the shim, the package, its state directory. */
  read: readonly string[];
  /** Real paths the process may write below: its state directory. */
  write: readonly string[];
  cwd: string;
  /** Set only for a plugin with the network grant. */
  egress?: { port: number } | { socketPath: string };
}

type Sandbox =
  | { platform: 'darwin'; node: string; libraries: readonly string[] }
  | { platform: 'linux'; node: string; bwrap: string; systemdRun?: { file: string; env: NodeJS.ProcessEnv } };

export interface SandboxCommand {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  fallback?: SandboxCommand;
}

/** Static facts about the machine, read-only: what Node asks of the kernel to start and to answer `os.*`. */
const SYSCTLS = [
  'hw.ncpu', 'hw.logicalcpu', 'hw.physicalcpu', 'hw.memsize', 'hw.pagesize_compat', 'hw.machine', 'hw.cputype', 'hw.cpusubtype', 'hw.cpufamily',
  'kern.ostype', 'kern.osrelease', 'kern.osversion', 'kern.osproductversion', 'kern.version', 'kern.hostname', 'kern.boottime',
];
const quote = (value: string): string => JSON.stringify(value);

/**
 * `(allow <operations> (<kind> (param "PREFIX0")) ...)` for `count` paths, and nothing for none: a rule without
 * a filter allows the operation everywhere.
 */
const allow = (operations: string, kind: 'literal' | 'subpath', prefix: string, count: number): string[] =>
  count ? [`(allow ${operations} ${Array.from({ length: count }, (_, index) => `(${kind} (param ${quote(`${prefix}${index}`)}))`).join(' ')})`] : [];

/** Every directory above `paths` below `/`: `lstat` on them lets Node's `realpath` walk to a granted path. */
export function ancestors(paths: readonly string[]): string[] {
  const found = new Set<string>();
  for (const path of paths) for (let up = dirname(path); up !== '/' && up !== '.' && !found.has(up); up = dirname(up)) found.add(up);
  return [...found].sort();
}

/** Only the number of path parameters and the validated proxy port vary in the profile text. */
export function sandboxProfile(policy: Pick<SandboxPolicy, 'read' | 'write'> & { libraries?: readonly string[]; port?: number }): string {
  const above = ancestors([...policy.read, ...policy.write, ...(policy.libraries ?? [])]).length;
  const port = policy.port;
  return [
    '(version 1)',
    '(deny default)',
    '; The interpreter is the only thing this process may execute. dyld opens "/" while it starts; /dev/null is the OpenSSL configuration.',
    '(allow process-exec* (literal (param "NODE")))',
    '(allow file-read-data (literal "/") (literal "/dev/null"))',
    '; Reads: the shim, the package, its own state directory. The directories above them answer lstat only.',
    ...allow('file-read*', 'subpath', 'READ', policy.read.length),
    ...allow('file-read-metadata', 'literal', 'ABOVE', above),
    ...allow('file-read-data file-read-metadata file-map-executable', 'literal', 'LIB', policy.libraries?.length ?? 0),
    '; Writes: its own state directory.',
    ...allow('file-write*', 'subpath', 'WRITE', policy.write.length),
    '; Signals: itself.',
    '(allow signal (target self))',
    `(allow sysctl-read (sysctl-name ${SYSCTLS.map(quote).join(' ')}))`,
    ...(port !== undefined && Number.isInteger(port) && port > 0 && port < 65536 ? [
      `(allow network-outbound (remote tcp4 "localhost:${port}"))`,
    ] : []),
    '',
  ].join('\n');
}

function seatbeltArguments(policy: SandboxPolicy, sandbox: Extract<Sandbox, { platform: 'darwin' }>): string[] {
  const { node, libraries } = sandbox;
  const values: Array<[string, string]> = [
    ['NODE', node],
    ...policy.read.map((path, index): [string, string] => [`READ${index}`, path]),
    ...policy.write.map((path, index): [string, string] => [`WRITE${index}`, path]),
    ...libraries.map((path, index): [string, string] => [`LIB${index}`, path]),
    ...ancestors([...policy.read, ...policy.write, ...libraries]).map((path, index): [string, string] => [`ABOVE${index}`, path]),
  ];
  const port = policy.egress && 'port' in policy.egress ? policy.egress.port : undefined;
  return [...values.flatMap(([name, value]) => ['-D', `${name}=${value}`]), '-p', sandboxProfile({ ...policy, libraries, port }), node];
}

// The Linux dynamic loader, libraries and public CA bundles. Bubblewrap resolves host symlinks
// when binding them, so this also covers distributions with /lib symlinked to /usr/lib.
const LINUX_SYSTEM_PATHS = [
  '/lib', '/lib64', '/usr/lib', '/usr/lib64', '/etc/ld.so.cache',
  '/etc/ssl/cert.pem', '/etc/ssl/certs/ca-certificates.crt', '/etc/pki/tls/certs/ca-bundle.crt',
];
const SYSTEMD_ENV = ['XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'] as const;

export function sandboxCommand(sandbox: Sandbox, policy: SandboxPolicy, childEnv: Readonly<Record<string, string>> = { OPENSSL_CONF: '/dev/null' }): SandboxCommand {
  if (sandbox.platform === 'darwin') return { file: SANDBOX_EXEC, args: seatbeltArguments(policy, sandbox), env: {} };

  const readOnly = new Set([sandbox.node, ...policy.read]);
  for (const writable of policy.write) readOnly.delete(writable);
  const socket = policy.egress && 'socketPath' in policy.egress ? policy.egress.socketPath : undefined;
  const args = [
    '--unshare-user', '--disable-userns', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-net',
    '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
    '--dev', '/dev', '--remount-ro', '/dev', '--proc', '/proc', '--remount-ro', '/proc',
    ...LINUX_SYSTEM_PATHS.flatMap(path => ['--ro-bind-try', path, path]),
    ...[...readOnly].flatMap(path => ['--ro-bind', path, path]),
    ...policy.write.flatMap(path => ['--bind', path, path]),
    ...(socket ? ['--ro-bind', socket, LINUX_EGRESS_SOCKET] : []),
    '--remount-ro', '/', '--chdir', policy.cwd,
    // systemd-run needs the user bus and can add its own variables (e.g. INVOCATION_ID).
    '--clearenv', ...Object.entries(childEnv).flatMap(([key, value]) => ['--setenv', key, value]),
    '--', sandbox.node,
  ];
  const bare = { file: sandbox.bwrap, args, env: {} };
  if (!sandbox.systemdRun) return bare;

  // systemd-run only execs this command after the scope starts. Mark that boundary before
  // running bwrap, then replace the shell in place. Plugin paths and arguments are passed verbatim.
  return {
    file: sandbox.systemdRun.file,
    env: sandbox.systemdRun.env,
    fallback: bare,
    args: [
      '--user', '--scope', '--quiet', '--expand-environment=no',
      `--property=MemoryMax=${PLUGIN_SANDBOX_BUDGET.linuxMemoryMaxBytes}`,
      `--property=CPUQuota=${PLUGIN_SANDBOX_BUDGET.linuxCpuQuotaPercent}%`,
      '--', '/bin/sh', '-c', `printf '%s\\n' '${SYSTEMD_SCOPE_STARTED}' || exit; exec "$@"`, 'sh', bare.file, ...bare.args,
    ],
  };
}

// ── The interpreter's own libraries ──────────────────────────────────────────

const MH_MAGIC_64 = 0xfeedfacf;
const FAT_MAGIC = 0xcafebabe;
const CPU_TYPES: Record<string, number> = { arm64: 0x0100000c, x64: 0x01000007 };
/** Load-command numbers as `readUInt32LE` reports them: LC_REQ_DYLD (0x80000000) is part of the number. */
const required = (command: number): number => (command | 0x80000000) >>> 0;
const LC_DEPENDENCIES = new Set([0xc, required(0x18), required(0x1f), 0x20, required(0x23)]);
const LC_RPATH = required(0x1c);
const MAX_LIBRARIES = 128;
/** In the dyld shared cache, never opened as files. */
const isSystemLibrary = (path: string): boolean => path.startsWith('/usr/lib/') || path.startsWith('/System/');

async function loadCommands(file: string): Promise<{ dependencies: string[]; rpaths: string[] } | undefined> {
  const handle = await open(file, 'r').catch(() => undefined);
  if (!handle) return undefined;
  try {
    const read = async (length: number, position: number): Promise<Buffer> => {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, position);
      return buffer.subarray(0, bytesRead);
    };
    let base = 0;
    const first = await read(8, 0);
    if (first.length === 8 && first.readUInt32BE(0) === FAT_MAGIC) {
      const count = Math.min(first.readUInt32BE(4), 8);
      const table = await read(count * 20, 8);
      let found: number | undefined;
      for (let index = 0; index < count; index++) if (table.readUInt32BE(index * 20) === CPU_TYPES[process.arch]) found = table.readUInt32BE(index * 20 + 8);
      if (found === undefined) return undefined;
      base = found;
    }
    const header = await read(32, base);
    if (header.length < 32 || header.readUInt32LE(0) !== MH_MAGIC_64) return undefined;
    const count = header.readUInt32LE(16);
    const size = header.readUInt32LE(20);
    if (size > 1024 * 1024) return undefined;
    const body = await read(size, base + 32);
    const dependencies: string[] = [];
    const rpaths: string[] = [];
    let offset = 0;
    for (let index = 0; index < count && offset + 8 <= body.length; index++) {
      const command = body.readUInt32LE(offset);
      const length = body.readUInt32LE(offset + 4);
      if (length < 8 || offset + length > body.length) break;
      if (LC_DEPENDENCIES.has(command) || command === LC_RPATH) {
        const start = offset + body.readUInt32LE(offset + 8);
        const end = body.indexOf(0, start);
        const text = body.toString('utf8', start, end < 0 || end > offset + length ? offset + length : end);
        (command === LC_RPATH ? rpaths : dependencies).push(text);
      }
      offset += length;
    }
    return { dependencies, rpaths };
  } finally { await handle.close(); }
}

/** The real path of `path`, collecting every symbolic link met on the way. */
async function followLinks(path: string, links: Set<string>): Promise<string> {
  let resolved = '/';
  const queue = path.split('/').filter(Boolean);
  for (let hops = 0; queue.length;) {
    const next = join(resolved, queue.shift()!);
    if (!(await lstat(next)).isSymbolicLink()) { resolved = next; continue; }
    if (++hops > 40) throw new Error('too many symbolic links');
    links.add(next);
    const target = await readlink(next);
    if (isAbsolute(target)) resolved = '/';
    queue.unshift(...target.split('/').filter(Boolean));
  }
  return resolved;
}

/**
 * The dynamic libraries `node` loads from files, transitively: none for the official builds (everything is in
 * the system's shared cache), a dozen for Homebrew's. Their real paths, so the profile can list each one
 * instead of a whole prefix.
 */
export async function interpreterLibraries(node: string): Promise<string[]> {
  const found = new Set<string>();
  const visit = async (image: string, executable: string, inherited: readonly string[]): Promise<void> => {
    const commands = await loadCommands(image);
    if (!commands) return;
    const loader = dirname(image);
    const expand = (path: string): string => path.replace(/^@executable_path/, executable).replace(/^@loader_path/, loader);
    const rpaths = [...commands.rpaths.map(expand), ...inherited];
    for (const name of commands.dependencies) {
      if (isSystemLibrary(name)) continue;
      const candidates = name.startsWith('@rpath/') ? rpaths.map(path => join(path, name.slice(7))) : [expand(name)];
      for (const candidate of candidates) {
        if (!isAbsolute(candidate)) continue;
        const links = new Set<string>();
        const real = await followLinks(candidate, links).catch(() => undefined);
        if (!real) continue;
        // dyld opens the path as written, and every link on the way (Homebrew's opt/ and the versioned names are links) is checked too.
        if (!found.has(real) && found.size < MAX_LIBRARIES) { found.add(real); for (const link of links) found.add(link); await visit(real, executable, rpaths); }
        break;
      }
    }
  };
  await visit(node, dirname(node), []);
  return [...found].sort();
}

// ── Whether the machine can isolate ──────────────────────────────────────────

export type Isolation =
  | ({ kind: 'os' } & Sandbox)
  | { kind: 'none'; warning: string };

type SandboxSupport = ({ ok: true } & Sandbox) | { ok: false; reason: string };
let support: Promise<SandboxSupport> | undefined;

async function findExecutable(name: string): Promise<string | undefined> {
  const paths = new Set(['/usr/bin', '/bin', ...(process.env.PATH ?? '').split(delimiter).filter(isAbsolute)]);
  for (const directory of paths) {
    const file = join(directory, name);
    if (await access(file, constants.X_OK).then(() => true, () => false)) return file;
  }
}

// Actually run Node inside the sandbox. A missing wrapper, unavailable user namespaces and
// rejected profiles show up before the server tries to run plugin code.
function probeCommand({ file, args, env }: SandboxCommand): Promise<string | undefined> {
  return new Promise(done => {
    execFile(file, [...args, '-e', 'process.exit(0)'], {
      timeout: PLUGIN_SANDBOX_BUDGET.probeTimeoutMs,
      killSignal: 'SIGKILL',
      env: { OPENSSL_CONF: '/dev/null', ...env },
      windowsHide: true,
    }, (error, _stdout, stderr) => {
      if (!error) return done(undefined);
      const detail = (stderr.trim().split('\n')[0] ?? '').slice(0, 200) || error.message;
      done((error as NodeJS.ErrnoException).code === 'ENOENT' ? `${file} is not available` : `${file} could not run Node (${detail})`);
    });
  });
}

async function probe(): Promise<SandboxSupport> {
  const platform = process.platform;
  if (platform !== 'darwin' && platform !== 'linux') {
    return { ok: false, reason: `no operating-system isolation is implemented for ${platform}` };
  }
  let sandbox: Sandbox;
  try {
    const node = await realpath(process.execPath);
    if (platform === 'darwin') {
      sandbox = { platform, node, libraries: await interpreterLibraries(node) };
    } else {
      const bwrap = await findExecutable('bwrap');
      if (!bwrap) return { ok: false, reason: 'bubblewrap (bwrap) is not available' };
      sandbox = { platform, node, bwrap };
    }
  } catch (error) {
    return { ok: false, reason: `the Node binary could not be inspected (${error instanceof Error ? error.message : String(error)})` };
  }

  const policy = { read: [], write: [], cwd: '/' };
  const failure = await probeCommand(sandboxCommand(sandbox, policy));
  if (failure) return { ok: false, reason: failure };
  if (sandbox.platform === 'linux') {
    const file = await findExecutable('systemd-run');
    if (file) {
      const env = Object.fromEntries(SYSTEMD_ENV.map(name => [name, process.env[name]]));
      const scoped = { ...sandbox, systemdRun: { file, env } };
      if (!(await probeCommand(sandboxCommand(scoped, policy)))) sandbox = scoped;
    }
  }
  return { ok: true, ...sandbox };
}

/** Probe once per server. A later scope startup failure can fall back to the verified bwrap command. */
export function sandboxSupport(): ReturnType<typeof probe> { return (support ??= probe()); }

/**
 * Decides how an installed package may run. With operating-system isolation it always does. Without it the
 * package is refused, unless `RIFFET_UNSAFE_PLUGIN_PROCESS=1` says to run it with only Node's permission model,
 * which does not stop network use or signals (the caller shows the warning for as long as it runs).
 */
export async function requireIsolation(env: NodeJS.ProcessEnv = process.env, available: ReturnType<typeof sandboxSupport> = sandboxSupport()): Promise<Isolation> {
  const result = await available;
  if (result.ok) {
    const { ok: _ok, ...sandbox } = result;
    return { kind: 'os', ...sandbox };
  }
  if (env[UNSAFE_ENV] === '1') return { kind: 'none', warning: `Running without operating-system isolation (${result.reason}); ${UNSAFE_ENV}=1 allows it. The package can use the network and signal other processes.` };
  throw new AppError('PLUGIN_ISOLATION_UNAVAILABLE', `Installed packages need operating-system isolation, and ${result.reason}. Set ${UNSAFE_ENV}=1 to run them with only Node's permission model, which does not restrict the network or signals.`, 409);
}
