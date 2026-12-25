/** Only approved navigation controls can become actions. Screen data never becomes a command. */
import { AGENT_CALL_BUDGET } from '../packages/contracts/src/budgets.js';
import { DeviceStop, probeDevice, type ObservedPage, type ProbeDevice } from './probe-android-device.js';
import { openLookupPlanner } from './probe-android-planner.js';
import { matchPreference, optionsFor, type Option } from './probe-android-preferences.js';

interface Find extends ProbeDevice {
  model: string;
  cwd: string;
  goal: string | ((signal: AbortSignal) => Promise<string>);
  inspectPackage?: string;
  journey?: boolean;
}

type Reading = Extract<Option, { kind: 'read' }>;
type Answer = { app: string; evidence: Pick<Reading, 'source' | 'label' | 'value'> };

export async function findAndroidValue(options: Find) {
  const { model, cwd, signal, inspectPackage, journey } = options;
  if (!model || (typeof options.goal === 'string' && !options.goal.trim()) || inspectPackage?.trim() === '') throw Error('Missing lookup arguments');
  if (inspectPackage && journey) throw Error('Cannot navigate in inspect mode');
  signal.throwIfAborted();
  let start = performance.now();
  const ms = () => Math.round(performance.now() - start);
  const trace: { action: string; label: string; ms: number }[] = [];
  const answers: (Answer & { subject: string })[] = [];
  const timing: { openMs?: number; leadMs?: number; firstDecisionMs?: number; firstActionMs?: number; verifyMs?: number } = {};
  const deadline = AbortSignal.timeout(AGENT_CALL_BUDGET.waitMaxSeconds * 1000);
  const run = AbortSignal.any([signal, deadline]);
  const device = probeDevice({
    deviceId: options.deviceId, signal: run,
    request(name, args, signal) {
      if (name !== 'device_observe') {
        if (inspectPackage !== undefined) throw new DeviceStop('READ_ONLY', 'Observation only');
        timing.firstActionMs ??= ms();
      }
      return options.request(name, args, signal);
    },
  });
  const planner = await openLookupPlanner(model, cwd, run, inspectPackage ? 'inspect' : journey ? 'journey' : 'find');
  timing.openMs = ms();
  const stats = () => ({ modelCalls: planner.calls, timing, trace, totalMs: ms() });
  const stop = (reason: string, stoppedAt?: number) => ({
    outcome: 'handoff' as const, reason, stoppedAt, ...stats(),
    ...(journey && { answers, questionIndex: timing.firstDecisionMs === undefined ? undefined : answers.length }),
  });
  async function verify(pkg: string, app: string, page: ObservedPage, selected: Reading): Promise<Answer> {
    const verifying = ms();
    const fresh = await device.observe(pkg);
    timing.verifyMs = (timing.verifyMs ?? 0) + ms() - verifying;
    const actual = optionsFor(pkg, fresh).find(o => o.kind === 'read' && o.label === selected.label);
    if (fresh.snapshotId === page.snapshotId || fresh.id !== page.id || fresh.title !== page.title || actual?.kind !== 'read' ||
        actual.title !== selected.title || actual.row !== selected.row || actual.ref !== selected.ref ||
        actual.source !== selected.source || actual.value !== selected.value) {
      throw new DeviceStop('SOURCE_CHANGED', 'Reading changed during verification');
    }
    const { source, label, value } = actual;
    return { app, evidence: { source, label, value } };
  }

  let recovered = false;
  async function lookup(plan: Awaited<ReturnType<typeof planner.plan>>[number], previous?: string) {
    const { app, goal, subject } = plan;
    const offset = trace.length;
    const { first, launched } = await device.enter(app.pkg, previous);
    trace.push({ action: launched ? 'launch' : 'resume', label: app.label, ms: ms() });
    const used = new Set<string>();
    let page = first;
    let reconsider = false;
    for (let turn = 0; ; turn++) {
      const candidates = optionsFor(app.pkg, page);
      if (!candidates.length) throw new DeviceStop('NO_SAFE_OPTIONS', 'No permitted controls');
      const predicted = reconsider ? undefined : matchPreference(candidates, plan.labels, plan.section);
      const selected = predicted ?? candidates[await planner.select(goal, subject, page.title ?? app.label, candidates, trace.slice(offset))];
      if (!selected) throw new DeviceStop('NO_SELECTION', 'No option selected');
      if (selected.kind === 'read') return verify(app.pkg, app.label, page, selected);
      const key = JSON.stringify([page.title, candidates.map(o => o.label), selected.kind, selected.label]);
      if (used.has(key)) throw new DeviceStop('NO_PROGRESS', 'Repeated action on the same page');
      if (turn === 7) throw new DeviceStop('STEP_LIMIT', 'Navigation limit reached');
      try {
        page = await device.navigate(app.pkg, page.snapshotId, selected.step);
        used.add(key);
        trace.push({ action: selected.kind, label: selected.label, ms: ms() });
        reconsider = false;
      } catch (error) {
        // Only an explicit step-zero rejection is recoverable. Never infer non-execution
        // from a missing, inconsistent or withheld post-action observation.
        if (!journey || recovered || !(error instanceof DeviceStop) || error.rejectedIn !== app.pkg) throw error;
        recovered = true;
        trace.push({ action: 'rejected', label: selected.label, ms: ms() });
        page = await device.observe(app.pkg);
        reconsider = true;
      }
    }
  }

  try {
    const goal = typeof options.goal === 'string' ? options.goal : await options.goal(run);
    run.throwIfAborted();
    if (typeof options.goal === 'function') {
      if (!goal.trim()) throw Error('Missing question');
      timing.leadMs = ms();
      start = performance.now();
    }
    if (inspectPackage) {
      const page = await device.observe(inspectPackage);
      const rows = optionsFor(inspectPackage, page).filter(o => o.kind === 'read');
      if (!rows.length) return stop('NO_SAFE_OPTIONS');
      const label = await planner.predict(goal);
      timing.firstDecisionMs = ms();
      const selected = label && matchPreference(rows, [label], null);
      if (!selected || selected.kind !== 'read') return stop('NO_SELECTION');
      const answer = await verify(inspectPackage, 'Current app', page, selected);
      return { outcome: 'observed' as const, ...answer, ...stats() };
    }
    const plans = await planner.plan(goal);
    timing.firstDecisionMs = ms();
    let previous: string | undefined;
    for (const plan of plans) {
      const answer = await lookup(plan, previous);
      if (!journey) return { outcome: 'observed' as const, ...answer, ...stats() };
      answers.push({ subject: plan.subject, ...answer });
      previous = plan.app.pkg;
    }
    return { outcome: 'completed' as const, answers, ...stats() };
  } catch (error) {
    signal.throwIfAborted();
    if (deadline.aborted) return stop('TASK_TIMEOUT');
    if (error instanceof DeviceStop) return stop(error.code, error.stoppedAt);
    throw error;
  } finally { await planner.close(); }
}
