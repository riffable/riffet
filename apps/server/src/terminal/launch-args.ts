/**
 * Bounds one argument of an Agent CLI's launch specification in UTF-8 bytes so large prompts go
 * through terminal paste rather than argv. Line breaks are accepted because `riffet-mux` passes
 * argv directly to `execve` without a shell.
 */
export const LAUNCH_ARG_MAX_BYTES = 8 * 1024;

export function launchArgAccepted(arg: unknown): arg is string {
  return typeof arg === 'string' && !arg.includes('\0') && Buffer.byteLength(arg, 'utf8') <= LAUNCH_ARG_MAX_BYTES;
}
