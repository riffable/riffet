import { muxExecutable } from '../../terminal/mux-bin.js';

const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

/**
 * Resolves the zero-cold-start native hook binary (`riffet-mux`), unless explicitly disabled via
 * `RIFFET_NATIVE_HOOK=0` or missing from the local installation (in which case callers fall back
 * to `node hook-cli.mjs` / `node statusline-cli.mjs`).
 */
export function resolveNativeHookBinary(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.RIFFET_NATIVE_HOOK === '0' || env.RIFFET_NATIVE_HOOK === 'false') return undefined;
  return muxExecutable(env);
}

/** Builds the shell-quoted command prefix for a native CLI hook (`riffet-mux hook` or `node <script>`). */
export function buildHookCommandPrefix(fallbackScriptPath: string, env: NodeJS.ProcessEnv = process.env): string {
  const native = resolveNativeHookBinary(env);
  if (native) return `${quote(native)} hook`;
  return `${quote(process.execPath)} ${quote(fallbackScriptPath)}`;
}

/** Builds the shell-quoted command prefix for Claude's statusline collector (`riffet-mux statusline` or `node <script>`). */
export function buildStatuslineCommandPrefix(fallbackScriptPath: string, env: NodeJS.ProcessEnv = process.env): string {
  const native = resolveNativeHookBinary(env);
  if (native) return `${quote(native)} statusline`;
  return `${quote(process.execPath)} ${quote(fallbackScriptPath)}`;
}
