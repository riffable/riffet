import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SERVER_BUDGET } from '../../packages/contracts/src/budgets.js';
import { readSurface, type TerminalSurfaceFrame } from '../../packages/plugin-api/src/kit/index.js';
import { CLAUDE_SURFACE_PROFILE } from '../../apps/server/src/adapters/cli/claude-code.js';
import { ANTIGRAVITY_SURFACE_PROFILE } from '../../plugins/riffet/antigravity/composer.js';
import { GROK_SURFACE_PROFILE } from '../../plugins/riffet/grok/screen.js';
import { inspectCursorSurface } from '../../plugins/riffet/cursor/native/screen.js';
import type { Check } from '../probe-sync-e2e-lib.js';
import { until, type TckScenarioDefinition } from './tck.js';

function composer(frame: TerminalSurfaceFrame | undefined, backend: string) {
  if (!frame) return undefined;
  const reading = backend === 'cursor' ? inspectCursorSurface(frame).reading
    : backend === 'claude' ? readSurface(frame, CLAUDE_SURFACE_PROFILE)
      : backend === 'antigravity' ? readSurface(frame, ANTIGRAVITY_SURFACE_PROFILE)
        : backend === 'riffet.grok' ? readSurface(frame, GROK_SURFACE_PROFILE) : undefined;
  return reading && { kind: reading.draft, text: reading.draftText };
}

export const zeroOutputDisconnect: TckScenarioDefinition = {
  id: 'zero-output-disconnect',
  category: 'restart-fault-upgrade',
  title: 'Long paste interrupted before output settles cleanly and releases the next input without replaying',
  requires: { mockLlm: true, mockLlmOnly: true },
  async run(ctx) {
    const checks: Check[] = [];
    const boundStopLimit = SERVER_BUDGET.nativeStopLockMs + SERVER_BUDGET.nativeStopTargetCheckMs
      + SERVER_BUDGET.nativeStopRuntimeMs + SERVER_BUDGET.nativeStopJournalMs;
    for (const cols of [100, 80]) for (const warm of [false, true]) {
      const label = cols + '-' + (warm ? 'warm' : 'cold');
      const { session } = await ctx.createSession({ title: 'TCK zero output ' + label });
      const { terminal, nativeBackends, store } = ctx.server.services;
      const terminalId = (await nativeBackends.ensure(session)).session.terminalId;
      let viewer: (() => void) | undefined;
      if (terminalId) {
        let seeded = false;
        const subscription = terminal.subscribe(terminalId, message => {
          if (message.type === 'snapshot') seeded = true;
          if (message.type === 'snapshot' || message.type === 'output') subscription.ack(message.data.length);
        }, { protocol: 4 });
        viewer = subscription;
        ctx.sandbox.registerCleanup(subscription);
        await until(() => seeded, { timeoutMs: 20_000, describe: () => 'terminal viewer attached before resize' });
        const lease = await terminal.claim(terminalId, 'tck-zero-output');
        try { await terminal.resize(terminalId, 'tck-zero-output', lease.epoch, cols, 40); }
        finally { await terminal.release(terminalId, 'tck-zero-output', lease.epoch); }
      }
      if (terminalId) await until(async () => {
        const frame = await terminal.surfaceFrame(terminalId, { fresh: true });
        return frame?.cols === cols && frame.rows === 40;
      }, { timeoutMs: 10_000, describe: () => 'requested terminal size' });
      if (warm) await ctx.sendAndWait(session.id, '[TCK:basic-turn] warmup');
      const input = ['[TCK:zero-output-disconnect] ' + label,
        ...Array.from({ length: 136 }, (_, i) => String(i).padStart(3, '0') + ' sample ABC xyz 0123456789 synthetic input')].join('\n');
      const before = ctx.mockHub.requests().length;
      const run = await ctx.sendMessage(session.id, input);
      await until(() => ctx.mockHub.requests().slice(before).some(r => r.lastUserText.includes(label)),
        { timeoutMs: ctx.timeoutMs, describe: () => 'faulting model request' });
      const started = Date.now();
      const frames: unknown[] = [];
      let signature = '';
      let done = store.getRun(run.id);
      while (Date.now() - started < 15_000) {
        done = store.getRun(run.id);
        if (ctx.spec.id === 'cursor' && terminalId) {
          const frame = await terminal.surfaceFrame(terminalId, { fresh: true });
          if (frame) {
            const rawLines = Array.from({ length: frame.rows }, (_, row) => frame.grid.rowText(row) ?? '');
            const surface = inspectCursorSurface(frame);
            const next = JSON.stringify([surface.state.phase, surface.reading.draft, surface.reading.draftText, surface.state.error]);
            if (next !== signature) {
              signature = next;
              frames.push({ number: frames.length + 1, elapsedMs: Date.now() - started, cols: frame.cols, rows: frame.rows,
                cursorX: frame.cursorX, cursorY: frame.cursorY, cursorVisible: frame.cursorVisible,
                alternateScreen: frame.alternateScreen, paneInMode: frame.paneInMode, paneDead: frame.paneDead,
                coverage: 'detached', rawLines });
            }
          }
        }
        if (['failed', 'completed', 'interrupted'].includes(done.state)) break;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      const selfFailedWithin15s = done.state === 'failed';
      let stoppedOnReconnect = false;
      let stopElapsedMs: number | undefined;
      if (!['failed', 'completed', 'interrupted'].includes(done.state)) {
        // CLIs whose SDKs keep reconnecting past 15 s must still release cleanly when the user clicks Stop.
        const stopAt = Date.now();
        const accepted = await ctx.server.callRaw('POST', `/api/sessions/${session.id}/cancel?delivery=stream`, {
          requestId: randomUUID(), commandId: run.commandId,
        });
        if (accepted.statusCode === 202) {
          await ctx.waitForRun(run.id, boundStopLimit + 5_000).catch(() => undefined);
          done = store.getRun(run.id);
          stopElapsedMs = Date.now() - stopAt;
          stoppedOnReconnect = ['failed', 'interrupted'].includes(done.state) && stopElapsedMs <= boundStopLimit + 5_000;
        }
      }
      if (frames.length) await writeFile(join(ctx.sandbox.stateDir, 'zero-output-' + label + '.json'),
        JSON.stringify({ cliVersion: ctx.catalog.cliVersion?.version, frames }, null, 2));
      const status = nativeBackends.status(session.id);
      const activeTerminalId = store.getSession(session.id).terminalId;
      const frame = activeTerminalId ? await terminal.surfaceFrame(activeTerminalId, { fresh: true }) : undefined;
      const draft = composer(frame, ctx.spec.id);
      const requests = () => ctx.mockHub.requests().slice(before).filter(r =>
        r.lastUserText.includes('[TCK:zero-output-disconnect]')
        && r.lastUserText.includes(label)
        && !r.lastUserText.includes('[TCK:basic-turn]')
        && (ctx.spec.id !== 'riffet.grok' || r.toolNames.length > 0));
      checks.push({
        name: label + ': settles within 15 s or releases cleanly via bounded Stop',
        ok: selfFailedWithin15s || stoppedOnReconnect,
        detail: {
          selfFailedWithin15s, stoppedOnReconnect, stopElapsedMs,
          state: done.state, stage: done.native?.stage, elapsedMs: Date.now() - started, diagnostic: done.native?.diagnostic,
          requestCount: requests().length, phase: status.phase, activeTurn: status.activeTurn, draft,
          ...(frames.length ? { frames } : {}),
        },
      });
      if (!selfFailedWithin15s && !stoppedOnReconnect) { viewer?.(); continue; }
      await ctx.waitForPhase(session.id, ['idle', 'offline'], 6_000).catch(() => undefined);
      const idle = nativeBackends.status(session.id);
      const currentTerminalId = store.getSession(session.id).terminalId;
      if (ctx.spec.id === 'cursor' && currentTerminalId) await until(async () => {
        const current = await terminal.surfaceFrame(currentTerminalId, { fresh: true });
        return current && ['empty', 'placeholder'].includes(inspectCursorSurface(current).reading.draft);
      }, { timeoutMs: 6_000, describe: () => 'restored draft cleared' }).catch(() => undefined);
      const clearedFrame = currentTerminalId ? await terminal.surfaceFrame(currentTerminalId, { fresh: true }) : undefined;
      const afterDraft = composer(clearedFrame, ctx.spec.id);
      const cleared = !afterDraft || ['empty', 'placeholder'].includes(afterDraft.kind);
      checks.push({
        name: label + ': idle or offline without active turn and draft cleared',
        ok: (idle.phase === 'idle' || idle.phase === 'offline') && !idle.activeTurn && cleared,
        detail: { phase: idle.phase, activeTurn: idle.activeTurn, draft: afterDraft },
      });
      const requestsBeforeNext = requests().length;
      const next = await ctx.sendAndWait(session.id, '[TCK:basic-turn] after-zero-output ' + label, { timeoutMs: 30_000 }).catch(() => undefined);
      // Distinguish CLI SDK retries during the faulted turn from Riffet ever replaying the old prompt on the next turn.
      checks.push({
        name: label + ': next input completes without replaying old request',
        ok: next?.state === 'completed' && requests().length === requestsBeforeNext,
        detail: {
          state: next?.state,
          cliRetriesDuringFault: requestsBeforeNext,
          oldRequestsAfterNext: requests().length,
          replayedAfterNext: requests().length > requestsBeforeNext,
        },
      });
      viewer?.();
    }
    return { ok: checks.every(c => c.ok), checks };
  },
};
