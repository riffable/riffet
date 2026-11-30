import { createContext, useContext } from 'react';
import { useLingui } from '@lingui/react/macro';
import { IconColumns2, IconRows2 } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';
import { useStores } from '../state/stores';
import type { ResolvedSplitOrientation } from './types';
import type { OpenFileOptions } from './workspaceStore';

/** Available to preview surfaces only while the desktop canvas can show both panes. */
export const SplitDirectionContext = createContext<ResolvedSplitOrientation | undefined>(undefined);

export function OpenFileBesideButton({ file, onOpened }: { file: OpenFileOptions; onOpened: () => void }) {
  const direction = useContext(SplitDirectionContext);
  const { workspace } = useStores();
  const { t } = useLingui();
  if (!direction) return null;
  const label = t`并排打开`;
  return (
    <Tip label={label}>
      <Button size="icon-xs" variant="quiet" className="shrink-0 no-hover:size-11" aria-label={label} onClick={() => {
        if (workspace.openFile({ ...file, split: true })) onOpened();
      }}>
        {direction === 'vertical' ? <IconRows2 /> : <IconColumns2 />}
      </Button>
    </Tip>
  );
}
