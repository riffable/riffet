import { useStore } from '@/lib/store';
import { useStores } from '../state/stores';
import type { WorkspaceState } from './types';

export const useWorkspace = <S,>(selector: (state: WorkspaceState) => S, isEqual?: (a: S, b: S) => boolean): S =>
  useStore(useStores().workspace, selector, isEqual);
