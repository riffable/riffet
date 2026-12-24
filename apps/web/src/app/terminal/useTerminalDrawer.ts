import { useCallback, useEffect, useRef, useState } from 'react';
import type { Run } from '@contracts';
import { takeTerminalResult } from '../session/delivery';

/** How long an uninterpretable attention state must hold before the terminal drawer opens itself. */
const AUTO_OPEN_TERMINAL_DELAY_MS = 700;

/**
 * Whether the terminal drawer is open, and the one heuristic that opens it on its own.
 *
 * Recognized prompts have native controls. Open the terminal automatically only for an attention
 * state the web client cannot safely interpret, and only once it has settled.
 *
 * Two limits keep this from moving the page around. Interrupting parks the CLI in that state for
 * a moment, so a web-initiated interrupt suppresses the open outright rather than racing the
 * settle timer — that is what made a queued "send now" flash the terminal open. And the opening
 * happens at most once per conversation: it is a hint about where the dialog lives, not the only
 * way to reach it, so after the first time the header's pill (on a phone, the banner's button) carries it. A heuristic that
 * can fire repeatedly will eventually flap, however long its delay.
 */
export function useTerminalDrawer({ runs, unknownAttention, supportsTerminal, interrupting, recognizedId }: {
  runs: readonly Run[];
  unknownAttention: boolean;
  supportsTerminal: boolean;
  interrupting: boolean;
  /** The pending interaction the web client recognizes; it is answered on its card, which the drawer would cover. */
  recognizedId: string | undefined;
}) {
  const [drawer, setDrawer] = useState(false);
  const autoOpened = useRef(false);
  const previousUnknownAttention = useRef(false);
  const autoOpenSpent = useRef(false);
  useEffect(() => {
    const previous = previousUnknownAttention.current;
    previousUnknownAttention.current = unknownAttention;
    if (!unknownAttention || !supportsTerminal) {
      if (previous && autoOpened.current) { autoOpened.current = false; setDrawer(false); }
      return;
    }
    if (previous || drawer || interrupting || autoOpenSpent.current) return;
    // The timer lives in the effect scope only for the transition into the state; a change of the
    // pending interaction must not cancel it, so it is not part of this effect's dependencies.
    const timer = window.setTimeout(() => { autoOpenSpent.current = true; autoOpened.current = true; setDrawer(true); }, AUTO_OPEN_TERMINAL_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [unknownAttention, supportsTerminal, interrupting, drawer]);
  useEffect(() => {
    if (!recognizedId) return;
    autoOpened.current = false;
    setDrawer(false);
  }, [recognizedId]);
  /** The reader opened or closed it: an attention state ending no longer closes it on their behalf. */
  const openDrawer = useCallback(() => { autoOpened.current = false; setDrawer(true); }, []);
  const closeDrawer = useCallback(() => { autoOpened.current = false; setDrawer(false); }, []);

  // A terminal result belongs to the tab that requested it. The outbox publishes its
  // command id before POST, so a stream receipt that beats the HTTP response still opens it once.
  const requested = useRef(new Set<string>());
  const showOnDelivery = useCallback((commandId: string) => { requested.current.add(commandId); }, []);
  useEffect(() => {
    // Stop and send-now receipts travel in separate frames. Keep the request until the stop settles.
    if (interrupting && !recognizedId) return;
    if (takeTerminalResult(requested.current, runs) && supportsTerminal && !recognizedId) openDrawer();
  }, [runs, supportsTerminal, recognizedId, interrupting, openDrawer]);
  return { drawer, openDrawer, closeDrawer, showOnDelivery };
}
