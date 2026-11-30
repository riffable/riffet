import { useEffect, useState } from 'react';
import { useLingui } from '@lingui/react/macro';
import { api, HttpError } from '@/lib/api';
import { textOf } from '@/lib/errors';
import { hostInfo, isApplePlatform } from '@/lib/platform';
import { toast } from '@/lib/toast';

/**
 * Shows a project file in Finder on the server's Mac. Only a browser on that same Mac gets it: the server
 * answers whether it is a Mac reached directly (`GET /api/projects/:id/reveal`). `undefined` elsewhere.
 * [reveal] names files another way than by project path (a team member's `files/`).
 */
export function useRevealInFinder(projectId: string | undefined, onError: (message: string) => void = toast.error, reveal?: (path: string) => Promise<unknown>): ((path: string) => void) | undefined {
  const { t } = useLingui();
  const localMac = hostInfo().local && isApplePlatform;
  const [support, setSupport] = useState<{ projectId: string; supported: boolean }>();
  useEffect(() => {
    if (!localMac || !projectId) return;
    let current = true;
    void api.finderSupport(projectId)
      .then(({ supported }) => { if (current) setSupport({ projectId, supported }); })
      .catch(() => { if (current) setSupport({ projectId, supported: false }); });
    return () => { current = false; };
  }, [projectId, localMac]);
  if (!localMac || !projectId || support?.projectId !== projectId || !support.supported) return undefined;
  return (path: string) => {
    void (reveal ? reveal(path) : api.revealInFinder(projectId, path)).catch((error) => {
      const translated = error instanceof HttpError && error.code
        ? textOf({ code: error.code, ...(error.params ? { params: error.params } : {}) }, error.message) : undefined;
      onError(translated ?? t`无法在 Finder 中显示`);
    });
  };
}
