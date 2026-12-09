import { sweepOrphanMuxDaemons, sweepOrphanTmuxServers } from '../apps/server/src/terminal/orphans.js';

/**
 * After the run, ends the tmux servers and riffet-mux daemons tests left that nobody can reach
 * (docs/guide/performance.md §3.10): a test that removed its temp directory took the socket with it,
 * and a test worker that exited leaves its temp state directory's server without an owner. The
 * service's own sweep would end them too, but only where a service is running.
 */
export async function teardown(): Promise<void> {
  const [endedTmux, endedMux] = await Promise.all([
    sweepOrphanTmuxServers({ graceMs: 0 }),
    sweepOrphanMuxDaemons({ graceMs: 0 }),
  ]);
  if (endedTmux.length) console.info(`[tests] ended ${endedTmux.length} orphaned tmux server(s)`);
  if (endedMux.length) console.info(`[tests] ended ${endedMux.length} orphaned riffet-mux daemon(s)`);
}
