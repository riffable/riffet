/**
 * The platform the page is running on. Workbench shortcuts bind ⌘ on Apple platforms and Ctrl
 * elsewhere, so a Mac text field keeps its own Ctrl+K / Ctrl+B editing keys.
 */
export const isApplePlatform: boolean = typeof navigator !== 'undefined'
  && /Mac|iPhone|iPad|iPod/i.test((navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ?? navigator.platform ?? navigator.userAgent);

/** `⌘K` on Apple platforms, `Ctrl+K` elsewhere. */
export function shortcutLabel(key: string): string {
  return isApplePlatform ? `⌘${key}` : `Ctrl+${key}`;
}

/** URL.hostname normalizes IPv4 spelling and converts mapped IPv6 addresses to hex. */
export function isLoopbackHost(hostname: string): boolean {
  return ['localhost', 'localhost.', '::1', '[::1]'].includes(hostname)
    || /^127(?:\.\d{1,3}){3}$/.test(hostname)
    || /^\[::ffff:7f[\da-f]{2}:[\da-f]{1,4}\]$/.test(hostname);
}

/** Which machine this workbench is served from: the reader's own, or one reached over the network. */
export function hostInfo(): { local: boolean; address: string } {
  return { local: isLoopbackHost(window.location.hostname), address: window.location.host };
}
