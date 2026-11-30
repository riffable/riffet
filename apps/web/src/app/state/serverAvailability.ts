import { useCallback, useRef, useSyncExternalStore } from 'react';
import { useLingui } from '@lingui/react/macro';
import { serverOfObject } from '@/lib/server-routing';
import type { ServerListsState } from './serverLists';
import { useOptionalStores } from './stores';

export interface ServerAvailabilityOptions {
  /** Target server id when the action targets a specific server (e.g. new session on a linked server). */
  serverId?: string;
  /** Any work object id (session, project, terminal) whose hosting server should be checked. */
  objectId?: string;
  /** Additional transport-level offline signal (e.g. a live session's WebSocket lost its connection). */
  transportOffline?: boolean;
  /** Extra reconnect callback invoked alongside list store reconnection. */
  onRetry?: () => void;
}

export interface ServerAvailabilitySnapshot {
  offline: boolean;
  entryOffline: boolean;
  peerOffline: boolean;
  /** The offline linked server's id, when a linked peer (not the entry server) is offline. */
  peerServerId?: string;
  /** Display name of the offline linked server; undefined when the entry server itself is offline. */
  serverName?: string;
}

export interface ServerAvailability extends ServerAvailabilitySnapshot {
  /** Compact status label: "服务器离线" or "{name} 离线". */
  label: string;
  /** Tooltip / reason for disabled server actions. */
  actionDisabledReason: string;
  /** Tooltip / reason for disabled composer send actions. */
  sendDisabledReason: string;
  /** Retries connecting to the affected server (and calls `onRetry` if supplied). */
  retry: () => void;
}

const ONLINE_SNAPSHOT: ServerAvailabilitySnapshot = {
  offline: false,
  entryOffline: false,
  peerOffline: false,
};

/** Pure selector: resolves whether the entry server or target linked server is currently offline. */
export function readServerAvailability(
  state: Pick<ServerListsState, 'status' | 'servers' | 'linkedStatus'>,
  options?: Pick<ServerAvailabilityOptions, 'serverId' | 'objectId' | 'transportOffline'>,
): ServerAvailabilitySnapshot {
  const entryOffline = state.status === 'offline';
  const rawServerId = options?.serverId ?? (options?.objectId ? serverOfObject(options.objectId) : undefined);
  const target = rawServerId ? state.servers.find((item) => item.id === rawServerId) : undefined;
  // The entry server itself may be passed explicitly as `serverId`; treat it as entry, not a peer.
  const peerServerId = rawServerId && !target?.self ? rawServerId : undefined;
  const peerOffline = Boolean(
    peerServerId
    && !entryOffline
    && (state.linkedStatus[peerServerId] === 'offline' || target?.online === false),
  );
  const offline = entryOffline || peerOffline || Boolean(options?.transportOffline);
  if (!offline) return ONLINE_SNAPSHOT;
  return {
    offline: true,
    entryOffline,
    peerOffline,
    ...(peerOffline && peerServerId ? { peerServerId } : {}),
    ...(peerOffline && target?.name ? { serverName: target.name } : {}),
  };
}

function sameSnapshot(a: ServerAvailabilitySnapshot, b: ServerAvailabilitySnapshot): boolean {
  return a.offline === b.offline
    && a.entryOffline === b.entryOffline
    && a.peerOffline === b.peerOffline
    && a.peerServerId === b.peerServerId
    && a.serverName === b.serverName;
}

const FALLBACK_STATE: Pick<ServerListsState, 'status' | 'servers' | 'linkedStatus'> = {
  status: 'fresh',
  servers: [],
  linkedStatus: {},
};
const NOOP_SUBSCRIBE = () => () => {};

/**
 * Single source of truth for server reachability across the workbench (patterns.md §5.4).
 * Checks the entry server, the target linked peer (if any), and an optional transport signal.
 */
export function useServerAvailability(options?: ServerAvailabilityOptions): ServerAvailability {
  const { t } = useLingui();
  const stores = useOptionalStores();
  const serverId = options?.serverId;
  const objectId = options?.objectId;
  const transportOffline = Boolean(options?.transportOffline);
  const onRetry = options?.onRetry;

  const last = useRef<ServerAvailabilitySnapshot | undefined>(undefined);
  const read = () => {
    const state = stores ? stores.lists.get() : FALLBACK_STATE;
    const next = readServerAvailability(state, { serverId, objectId, transportOffline });
    if (last.current && sameSnapshot(last.current, next)) return last.current;
    return (last.current = next);
  };
  const snapshot = useSyncExternalStore(stores ? stores.lists.subscribe : NOOP_SUBSCRIBE, read, read);

  const retry = useCallback(() => {
    stores?.lists.retryConnection(snapshot.peerOffline ? snapshot.peerServerId : undefined);
    onRetry?.();
  }, [stores, snapshot.peerOffline, snapshot.peerServerId, onRetry]);

  const label = snapshot.serverName ? t`${snapshot.serverName} 离线` : t`服务器离线`;
  const sendDisabledReason = snapshot.serverName
    ? t`${snapshot.serverName} 离线，重连后可发送`
    : t`服务器离线，重连后可发送`;

  return {
    ...snapshot,
    label,
    actionDisabledReason: label,
    sendDisabledReason,
    retry,
  };
}
