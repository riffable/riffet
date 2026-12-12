import { release } from 'node:os';
import { runProcess } from '@riffet/plugin-api/kit';
import { AppError } from './errors.js';

// A systemd user service may not inherit WSL_DISTRO_NAME or WSL_INTEROP.
export function inWsl(env: NodeJS.ProcessEnv = process.env): boolean {
  return process.platform === 'linux' && Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP || release().toLowerCase().includes('microsoft'));
}

/** Only a hint for PATH ordering and diagnostics. Drive translation belongs to wslpath. */
export function onWindowsDrive(path: string): boolean {
  return /^\/mnt\/[a-z](?:\/|$)/i.test(path);
}

/** Translate Explorer's "Copy as path" only at a host directory boundary, never inside a project. */
export async function wslHostPath(input: string): Promise<string> {
  if (!inWsl()) return input;
  const path = input.startsWith('"') && input.endsWith('"') ? input.slice(1, -1) : input;
  const share = /^\\\\(?:wsl\.localhost|wsl\$)\\([^\\]+)(?:\\(.*))?$/i.exec(path);
  if (share) {
    if (share[1]!.toLowerCase() !== process.env.WSL_DISTRO_NAME?.toLowerCase()) {
      throw new AppError('INVALID_PATH', 'Use a Linux path in the WSL distribution running Riffet');
    }
    return '/' + (share[2] ?? '').replaceAll('\\', '/');
  }
  if (!/^[a-z]:[\\/]/i.test(path)) return input;
  if (!/[\0\r\n]/.test(path)) {
    const result = await runProcess('wslpath', ['-u', path], { cwd: '/' });
    const linux = result.stdout.replace(/\r?\n$/, '');
    if (result.code === 0 && !result.truncated && linux.startsWith('/') && !/[\0\r\n]/.test(linux)) return linux;
  }
  throw new AppError('INVALID_PATH', 'WSL could not translate this path. Check the drive mount or enter its Linux path.');
}
