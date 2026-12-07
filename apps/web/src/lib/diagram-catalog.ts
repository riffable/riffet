import { createContext, useContext, useSyncExternalStore } from 'react';
import type { DiagramAvailability } from '@contracts';
import { serverOfObject } from './server-routing';

export const DiagramListsContext = createContext<{
  get: () => { diagrams?: DiagramAvailability; linkedDiagrams: Readonly<Record<string, DiagramAvailability | undefined>> };
  subscribe: (listener: () => void) => () => void;
} | undefined>(undefined);
const noSubscription = () => () => {};

export function useServerDiagrams(objectId?: string, projectId?: string) {
  const lists = useContext(DiagramListsContext);
  const server = () => serverOfObject(objectId) ?? serverOfObject(projectId);
  const snapshot = () => {
    const state = lists?.get();
    const serverId = server();
    return serverId ? state?.linkedDiagrams[serverId] : state?.diagrams;
  };
  const diagrams = useSyncExternalStore(lists?.subscribe ?? noSubscription, snapshot, snapshot);
  return { diagrams, serverId: server() };
}
