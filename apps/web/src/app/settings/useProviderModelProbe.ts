import { useEffect, useMemo, useRef, useState } from 'react';
import type { ModelInfo, NativeBackendId } from '@contracts';
import { api } from '@/lib/api';
import { errorMessage } from '@/lib/utils';

type ProbeInput = Parameters<typeof api.probeBackendModels>[1];
type Reading = { models?: ModelInfo[]; loading?: boolean; error?: string };
const empty: Reading = {};

/** One result per visible connection draft. Only a user action starts the read. */
export function useProviderModelProbe(backendId: NativeBackendId, input?: ProbeInput, revision?: number | readonly ModelInfo[]) {
  const { apiEndpoint, apiKey, apiProtocol, modelSource, profileId } = input ?? {};
  const enabled = Boolean(input);
  const target = useMemo(() => enabled ? Symbol() : undefined,
    [enabled, backendId, apiEndpoint, apiKey, apiProtocol, modelSource, profileId, revision]);
  const [result, setResult] = useState<(Reading & { target: typeof target })>();
  const pending = useRef<{ target: symbol; controller: AbortController } | undefined>(undefined);
  useEffect(() => {
    setResult((last) => last?.target === target ? last : undefined);
    return () => { if (pending.current?.target === target) pending.current?.controller.abort(); };
  }, [target]);
  const current = result && result.target === target ? result : empty;

  async function probe() {
    if (!target || !input) return false;
    pending.current?.controller.abort();
    const controller = new AbortController();
    pending.current = { target, controller };
    const models = current.models;
    setResult({ target, models, loading: true });
    try {
      const result = await api.probeBackendModels(backendId, input, controller.signal);
      if (!controller.signal.aborted) setResult({ target, models: result.models });
    } catch (error) {
      if (!controller.signal.aborted) setResult({ target, models, error: errorMessage(error, '') });
    } finally {
      if (pending.current?.controller === controller) pending.current = undefined;
    }
    return !controller.signal.aborted;
  }
  return { reading: current, probe };
}
