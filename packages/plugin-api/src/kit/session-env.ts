/**
 * The Riffet conversation id handed to a launched CLI so the CLI and the shell commands it spawns
 * can scope their own tooling to that conversation. The core sets the same variable
 * (`apps/server/src/session-identity.ts`) for terminals and the Codex app-server; plugins that spawn
 * their own long-lived CLI or side-discussion child use this helper to build the child env.
 */
export const RIFFET_SESSION_ID_ENV = 'RIFFET_SESSION_ID' as const;

/** Returns `env` with `RIFFET_SESSION_ID` set to the trimmed `sessionId`; an empty id leaves it untouched. */
export function withSessionIdEnv(env: NodeJS.ProcessEnv, sessionId: string | undefined | null): NodeJS.ProcessEnv {
  const id = typeof sessionId === 'string' ? sessionId.trim() : '';
  return id ? { ...env, [RIFFET_SESSION_ID_ENV]: id } : env;
}

/** A standalone env record carrying only the session identity, for launch specs built from scratch. */
export function sessionIdEnv(sessionId: string | undefined | null): Record<string, string> {
  const id = typeof sessionId === 'string' ? sessionId.trim() : '';
  return id ? { [RIFFET_SESSION_ID_ENV]: id } : {};
}
