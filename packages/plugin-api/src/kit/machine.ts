import type { TailscaleCapability } from '@riffet/contracts';
import { runProcess } from './exec.js';

// What a capability report says of the machine around an Agent, not of the Agent itself.

/** Optional remote access; absence or a logged-out client is informational, never a doctor failure. */
export async function detectTailscale(cwd = process.cwd()): Promise<TailscaleCapability> {
  const probe = await runProcess('tailscale', ['version'], { cwd, timeoutMs: 3000, maxOutputBytes: 16 * 1024 });
  const present = probe.code !== null || probe.timedOut;
  if (!present) return { present: false, message: 'Tailscale was not found on PATH.' };
  const version = probe.code === 0 ? probe.stdout.split('\n').map(line => line.trim()).find(Boolean) : undefined;
  const address = await runProcess('tailscale', ['ip', '-4'], { cwd, timeoutMs: 3000, maxOutputBytes: 16 * 1024 });
  const ip = address.code === 0 ? address.stdout.split('\n').map(line => line.trim()).find(Boolean) : undefined;
  const loggedIn = address.code === 0 && Boolean(ip);
  return {
    present: true,
    ...(version ? { version } : {}),
    loggedIn,
    ...(ip ? { ip } : {}),
    message: loggedIn ? `Tailscale is connected${ip ? ` at ${ip}` : ''}.` : 'Tailscale is installed but this machine has no Tailscale IP; run `tailscale up`.',
  };
}
