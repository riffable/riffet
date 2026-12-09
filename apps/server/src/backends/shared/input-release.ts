import type { Run, Session } from '../../../../../packages/contracts/src/index.js';
import type { NativeBackendHost } from '../types.js';

/**
 * True when an independently sent non-steer run on the same native session completed strictly after
 * `run` crossed its dispatch fence, proving the CLI has moved past the unconfirmed input.
 */
export function hasCompletedLaterRun(host: NativeBackendHost, session: Session, run: Run): boolean {
  const anchor = run.native?.timings?.dispatchAt ?? run.native?.timings?.inputSentAt;
  if (anchor === undefined || !session.nativeSessionId) return false;
  const runs = host.listRuns?.(session.id) ?? [];
  return runs.some(other => other.id !== run.id
    && other.state === 'completed'
    && other.native?.intent !== 'steer'
    && other.native?.nativeSessionId === session.nativeSessionId
    && (other.native.timings?.dispatchAt ?? other.native.timings?.inputSentAt ?? Date.parse(other.createdAt)) > anchor);
}
