/** Workbench commands a plugin page can take over while it is shown (`HostCommandService`); the latest taker answers. */
export type TakeableCommand = 'toggleTerminal';

const takers: Record<TakeableCommand, Array<() => void>> = { toggleTerminal: [] };

/** Makes `run` answer `id` until the returned release is called. */
export function takeHostCommand(id: TakeableCommand, run: () => void): () => void {
  const entry = () => run();
  takers[id].push(entry);
  return () => { const index = takers[id].indexOf(entry); if (index >= 0) takers[id].splice(index, 1); };
}

/** Runs the latest taker of `id`; false when none holds it, so the workbench answers itself. */
export function runTakenHostCommand(id: TakeableCommand): boolean {
  const run = takers[id].at(-1);
  if (!run) return false;
  run();
  return true;
}
