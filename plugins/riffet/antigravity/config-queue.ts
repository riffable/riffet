import type { SurfaceReading } from '@riffet/plugin-api/kit';
import { editableComposer, readyComposer } from './composer.js';
import { agyAppearanceTone } from './config.js';
import { resync } from './poll.js';
import { detach, idle, loadContext, nativeStatus, owned, type Hub, type Runtime } from './runtime.js';

export async function applyPendingRestart(hub: Hub, runtime: Runtime): Promise<void> {
  if (runtime.applying || runtime.stopped) return;
  const session = runtime.host.view.session(runtime.context.session.id);
  if (!session?.configPending && !runtime.appearancePending) return;
  runtime.applying = true;
  try {
    await runtime.host.withSessionLock(
      runtime.context.session.id,
      async () => {
        if (runtime.stopped || runtime.conflict) return;
        const context = await loadContext(runtime.host, runtime.context.session.id);
        const configPending = Boolean(
          context.session.configPending && context.session.configRevision !== runtime.launch.configRevision,
        );
        const wantedTone = agyAppearanceTone(context.session.terminalAppearance);
        const appearancePending = Boolean(
          runtime.appearancePending && wantedTone && wantedTone !== runtime.launch.appearanceTone,
        );
        if (!appearancePending) runtime.appearancePending = false;
        if (context.session.terminalHold || (!configPending && !appearancePending)) return;
        const id = context.session.nativeSessionId;
        if (!idle(runtime, await nativeStatus(runtime)) || runtime.status.connection?.state !== 'connected') return;
        const { frame, reading } = await runtime.surface.read();
        const ready = (reading: SurfaceReading) => configPending
          ? editableComposer(reading) && reading.foreground === 'ready'
          : readyComposer(reading);
        if (!frame || !ready(reading)) return;
        // A message typed into agy whose USER_INPUT has not been seen yet would die with the process: the bridge
        // can report idle before agy records the input.
        const runs = await runtime.host.runs.find(context.session.id, { unfinished: true });
        if (runs.some(run => run.nativeInputBoundary && !run.nativeMessageId)) return;
        if (id && runtime.rpc) await resync(hub, runtime, id);
        if (!idle(runtime, await nativeStatus(runtime))) return;
        await runtime.host.terminals.interact(runtime.launch.terminalId, async control => {
          await owned(runtime);
          const fresh = await nativeStatus(runtime);
          if (!idle(runtime, fresh) || (id && fresh?.conversation_id !== id)) return;
          const current = await runtime.surface.read({ control, expectedEpoch: frame.epoch, expectedPane: frame });
          if (!ready(current.reading)) return;
          await runtime.host.terminals.stop(runtime.launch.terminalId);
          detach(hub, context.session.id);
        });
        if (runtime.stopped) {
          try {
            await hub.reopen(runtime.host, await loadContext(runtime.host, context.session.id));
          } catch (error) {
            const message = error instanceof Error ? error.message : 'Antigravity could not restart to apply settings';
            runtime.host.emit(context.session.id, {
              type: 'status',
              status: { phase: 'offline', notice: message, noticeLevel: 'error', connection: { state: 'failed', message } },
            });
          }
        }
      },
      { detached: true },
    );
  } catch {
    /* keep pending flags for the next idle poll */
  } finally {
    runtime.applying = false;
  }
}

export function queueConfiguration(hub: Hub, runtime: Runtime): void {
  void applyPendingRestart(hub, runtime);
}
