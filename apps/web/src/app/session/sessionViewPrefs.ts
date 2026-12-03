import { createContext, useContext } from 'react';
import { sessionViewShows, type SessionViewChoices, type SessionViewElement } from '@contracts';

/** No choices made: every part at its default. */
export const DEFAULT_SESSION_VIEW: SessionViewChoices = Object.freeze({});

/**
 * The reader's choices for the optional parts of the session view (`AppSettings.sessionView`).
 * Provided once at the workbench from the home server's settings, so a linked server's sessions
 * follow the reader's choice too. Outside a provider (the design page) every part is at its default.
 */
export const SessionViewContext = createContext<SessionViewChoices>(DEFAULT_SESSION_VIEW);

/** Whether an optional part of the session view is shown. Capability gating still applies on top. */
export function useSessionViewShows(): (element: SessionViewElement) => boolean {
  const choices = useContext(SessionViewContext);
  return (element) => sessionViewShows(choices, element);
}
