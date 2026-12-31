import type { LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { addAbortListener } from 'node:events';
import { PLUGIN_EGRESS_BUDGET as budget } from '@riffet/contracts';

export { connectEgress, getPinnedCatalog, getPinnedResponse } from '../../safe-http.js';

export class AddressRefused extends Error {}
export class AddressLookupBusy extends Error {}

let runningLookups = 0;
const queuedLookups = new Set<() => Promise<void>>();

export async function lookupHost(name: string, signal: AbortSignal): Promise<LookupAddress[]> {
  signal.throwIfAborted();
  if (queuedLookups.size >= budget.dnsQueue) throw new AddressLookupBusy('Too many plugin DNS requests');
  return new Promise((resolve, reject) => {
    const abort = addAbortListener(signal, () => {
      queuedLookups.delete(start);
      abort[Symbol.dispose]();
      reject(signal.reason);
    });
    async function start() {
      queuedLookups.delete(start);
      runningLookups++;
      try {
        resolve(await lookup(name, { all: true }));
      } catch (error) {
        reject(error);
      } finally {
        // getaddrinfo can outlive an aborted caller. Keep its slot until it actually completes.
        abort[Symbol.dispose]();
        runningLookups--;
        void queuedLookups.values().next().value?.();
      }
    }
    if (runningLookups < budget.dnsLookups) void start();
    else queuedLookups.add(start);
  });
}
