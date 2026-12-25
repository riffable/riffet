/**
 * Real Android device, local throwaway Riffet server. See docs/design/android-agent-control.md.
 * Run with node --import tsx scripts/probe-android-control.ts. Only use a dedicated test phone.
 * Deterministic commands exclude LLM time. A3 start/pick records external decision time.
 * The opt-in vision command sends app screenshots to the selected model.
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../apps/server/src/app.js';
import { createPairingCode } from '../apps/server/src/pairing.js';
import { createPluginDevicesHost } from '../apps/server/src/riffet-mcp/plugin-devices-host.js';

type Node = {
  ref: string; resourceId?: string; text?: string; clickable?: boolean; bounds: [number, number, number, number];
  focused?: boolean; editable?: boolean; disabled?: boolean; secret?: boolean;
};
type Observation = {
  package: string; foreground?: boolean; windows?: { type: string; package?: string; active?: boolean; nodes: Node[] }[];
  diff?: { added: Node[]; changed: Node[]; removed: string[] };
  snapshotId: string; base?: string;
};
type Outcome = Observation & {
  steps?: { ok: boolean; verified?: string; effect?: string; code?: string }[];
  observation?: Observation; stoppedAt?: number;
};
type ExpectedStop = { code: string; at?: number };
const targetApp = 'io.github.riffable.android.benchmark';
const settings = 'com.android.settings';
const calculator = 'com.coloros.calculator';
const dir = await mkdtemp(join(tmpdir(), 'riffet-android-control-'));
const server = await createApp({ stateDir: dir, token: randomUUID(), cliPath: '/nonexistent/cursor-agent' });
const input = createInterface({ input: process.stdin });
const project = server.store.createProject(dir, 'Android control probe');
let binding: { id: string; sessionId: string; authorization: string } | undefined;
const phones = () => server.devices.list().filter(d => d.platform === 'android');
async function connect() {
  const list = phones();
  const device = list[0];
  if (list.length !== 1 || !device || !server.devices.online(device.id) || !device.allowControl ||
      !device.capabilities.includes('screen.act')) throw Error('Need one online Android phone with control and accessibility enabled');
  if (binding) {
    if (binding.id !== device.id) throw Error('Device changed');
    return binding.authorization;
  }
  const session = server.store.createSession({ projectId: project.id, kind: 'native', toolGroups: [`device:${device.id}`] });
  const spec = server.riffetMcp.server(session.id)!;
  const path = spec.args[spec.args.indexOf('--credential') + 1]!;
  const { credential } = JSON.parse(await readFile(path, 'utf8'));
  binding = { id: device.id, sessionId: session.id, authorization: `Bearer ${credential}` };
  return binding.authorization;
}

function trackObservation(pkg: string, allowDiff: boolean) {
  const nodes = new Map<string, Node>();
  let base: string | undefined;
  const observation = (value: Observation) => {
    if (value.package !== pkg) throw Error('Unexpected foreground app');
    if (value.windows) {
      nodes.clear();
      const app = value.windows.find(w => w.type === 'app' && w.active && w.package === pkg);
      if (!app) throw Error('No active app window');
      for (const node of app.nodes) nodes.set(node.ref, node);
    } else if (value.diff && base && value.base === base && allowDiff) {
      // Delta steps only check outcomes. Entry refs for system apps always come from a full read.
      for (const ref of value.diff.removed) nodes.delete(ref);
      for (const node of [...value.diff.added, ...value.diff.changed]) nodes.set(node.ref, node);
    } else throw Error('Missing full observation or incompatible delta');
    base = value.snapshotId;
  };
  const find = (predicate: (node: Node) => boolean) => {
    const found = [...nodes.values()].filter(n => !n.disabled && !n.secret && predicate(n));
    if (found.length !== 1) throw Error(`Expected one matching control, found ${found.length}`);
    return found[0]!;
  };
  return { nodes, observation, find, get base() { return base; } };
}

async function request(name: string, args: object, signal?: AbortSignal) {
  const auth = await connect();
  signal?.throwIfAborted();
  return await server.riffetMcp.handle(auth, 'tools/call', { name, arguments: { timeoutSeconds: 10, ...args } }, signal) as {
    isError?: boolean; structuredContent?: { device?: { id: string }; result: Outcome }; content?: { text?: string }[];
  };
}

const tap = ({ ref }: Node) => ({ action: 'tap', ref });
const waitFor = (label: string, timeoutMs = 2000) => ({ action: 'wait_for', target: { label }, timeoutMs });

async function run(scenario: string, mode: string, count: number) {
  const batched = mode !== 'split';
  const pkg = scenario === 'calc' ? calculator : scenario === 'search' ? settings : targetApp;
  const tracked = trackObservation(pkg, pkg === targetApp || mode === 'fast');
  const { nodes, observation, find } = tracked;
  const timings: number[] = [];
  let hits = 0;
  const call = async (name: string, args: object = {}, expected?: ExpectedStop) => {
    const start = performance.now();
    const reply = await request(name, args);
    const elapsed = Math.round(performance.now() - start);
    const result = reply.structuredContent?.result;
    const ok = !!result && !reply.isError && result.stoppedAt === undefined;
    const screen = name === 'device_observe' ? result : result?.observation;
    const error = reply.isError ? reply.content?.[0]?.text?.match(/^([A-Z_]+):/)?.[1] : undefined;
    const unverifiedInput = scenario === 'search' && (mode === 'condition' || mode === 'fast') && error === 'INPUT_UNVERIFIED';
    console.log(JSON.stringify({ scenario, mode, batched, name, ms: elapsed, ok, stoppedAt: result?.stoppedAt,
      observation: screen?.windows ? 'full' : screen?.diff ? 'diff' : undefined,
      error,
      ...(unverifiedInput ? { inputSubmitted: true, inputVerified: false, resultsConfirmed: false } : {}),
      steps: result?.steps?.map(({ ok, effect, verified, code }) => ({ ok, effect, verified, code })) }));
    if (expected) {
      const matches = expected.at === undefined
        ? !result && error === expected.code
        : result?.stoppedAt === expected.at && result.steps?.length === expected.at + 1 &&
          result.steps[expected.at]?.ok === false && result.steps[expected.at]?.code === expected.code &&
          result.steps.slice(0, expected.at).every(step => step.ok);
      if (ok || !matches) throw Error(`Expected ${expected.code}. Check the phone before continuing.`);
    } else if (!ok) throw Error('Device rejected the call or stopped. Check the phone before continuing.');
    return result;
  };
  const observe = async () => observation((await call('device_observe', scenario === 'target' && tracked.base ? { since: tracked.base } : {}))!);
  const act = async (steps: object[], observeAfter = false) => (await call('device_act', { steps, observe: observeAfter }))!;
  const tapWhen = (label: string, timeoutMs = 2000) => ({ action: 'tap_when', target: { label }, timeoutMs });
  const condition = (steps: object[], expected?: ExpectedStop, snapshotId = tracked.base) =>
    call('device_act', { snapshotId, steps, observe: true }, expected);
  await observe();
  let start = performance.now();
  if (scenario === 'target' && mode === 'chain') {
    const button = (label: string) => find(n => n.text === label && !!n.clickable);
    const warmup = await condition([tap(button('A0-0')), waitFor('A0-1')]);
    if (warmup?.steps?.length !== 2 || !warmup.steps.every(step => step.ok)) throw Error('Missing successful warmup steps');
    observation(warmup.observation!);
    button('A0-1');
    start = performance.now();
    for (let first = 1; first <= count; first += 10) {
      const length = Math.min(10, count - first + 1);
      const next = `A0-${first + length}`;
      const steps = Array.from({ length }, (_, offset) => tapWhen(`A0-${first + offset}`));
      const tick = performance.now();
      const result = await condition([...steps, waitFor(next)]);
      if (result?.steps?.length !== length + 1 || !result.steps.every(step => step.ok)) throw Error('Missing successful chain steps');
      const screen = result.observation;
      if (!screen?.diff || screen.base !== tracked.base) throw Error('Missing chain delta');
      observation(screen);
      button(next);
      hits += length;
      timings.push(Math.round(performance.now() - tick));
    }
  } else if (scenario === 'target') {
    for (let i = 0; i < count + 1; i++) {
      const button = find(n => n.text === `A0-${i}` && !!n.clickable);
      const next = `A0-${i + 1}`;
      const tick = performance.now();
      if (mode === 'condition') {
        const result = await condition([tap(button), waitFor(next)]);
        if (result?.steps?.length !== 2 || !result.steps.every(step => step.ok)) throw Error('Missing successful condition steps');
        observation(result.observation!);
      } else {
        const result = await act([tap(button)], batched);
        if (batched) observation(result.observation!);
        else await observe();
      }
      find(n => n.text === next && !!n.clickable);
      if (i === 0) start = performance.now();
      else timings.push(Math.round(performance.now() - tick));
    }
  } else if (scenario === 'form') {
    const entry = () => find(n => n.text === 'A1-OPEN' && !!n.clickable);
    const text = 'riffet-a1';
    const type = { action: 'type_when', target: { resourceId: 'edit', focused: true }, text, timeoutMs: 2000 };
    if (mode === 'expired') {
      const stale = tracked.base;
      await observe();
      if (!stale || stale === tracked.base) throw Error('The baseline did not advance');
      await condition([tap(entry()), type], { code: 'SNAPSHOT_EXPIRED' }, stale);
      await observe();
      entry();
    } else if (mode === 'success') {
      const result = await condition([tap(entry()), type, waitFor('A1-inputs-1')]);
      if (result?.steps?.length !== 3 || !result.steps.every(step => step.ok) || result.steps[1]?.verified !== 'match') {
        throw Error('Missing verified input');
      }
      observation(result.observation!);
      find(n => n.resourceId === 'edit' && !!n.editable && n.text === text);
      find(n => n.text === 'A1-inputs-1');
    } else {
      const ambiguous = mode === 'ambiguous';
      const gate = ambiguous ? waitFor('A1-duplicate') : tapWhen('A1-missing', 800);
      const result = await condition([tap(entry()), gate, type],
        { code: ambiguous ? 'TARGET_AMBIGUOUS' : 'TARGET_TIMEOUT', at: 1 });
      if (result?.observation) observation(result.observation);
      await observe();
      find(n => n.resourceId === 'edit' && !!n.editable && !n.text);
      find(n => n.text === 'A1-inputs-0');
    }
  } else if (scenario === 'calc') {
    const keys = ['1', '2', '3', '4'];
    const digit = (key: string) => tap(find(n => n.resourceId === `digit_${key}` && n.text === key && !!n.clickable));
    if (batched) await act(keys.map(digit));
    else for (const key of keys) await act([digit(key)]);
    await observe();
    find(n => n.resourceId === 'formula' && n.text?.replace(/,/g, '') === keys.join(''));
  } else {
    // ColorOS reports successful node clicks on both search controls without opening search.
    // Keep the ref for on-device validation and request a gesture at the observed field's centre.
    const resourceId = 'search_src_text';
    const field = find(n => n.resourceId === resourceId && !!n.editable && !!n.clickable);
    const [left, top, right, bottom] = field.bounds;
    const search = { ...tap(field), x: Math.round((left + right) / 2), y: Math.round((top + bottom) / 2) };
    const type = { action: 'type', text: '蓝牙' };
    let inputVerified = false;
    if (mode === 'fast') {
      const result = await condition([
        { ...tap(field), method: 'gesture' },
        { action: 'type_when', target: { resourceId, focused: true }, text: type.text, timeoutMs: 2000 },
        waitFor('管理车载蓝牙', 3000),
      ]);
      if (result?.steps?.length !== 3 || !result.steps.every(step => step.ok) || result.steps[1]?.verified !== 'match') {
        throw Error('Missing verified search input or result');
      }
      if (result.package !== settings) throw Error('Unexpected foreground app');
      observation(result.observation!);
      find(n => n.resourceId === resourceId && !!n.editable && n.text === type.text);
      find(n => !n.editable && n.text === '管理车载蓝牙');
    } else if (mode === 'batch') await act([search, type]);
    else {
      await act([search]);
      await observe();
      if (mode === 'condition') {
        find(n => n.resourceId === resourceId && !!n.editable);
        const result = await call('device_act', {
          snapshotId: tracked.base,
          steps: [{ action: 'type_when', target: { resourceId, focused: true }, text: type.text, timeoutMs: 2000 }],
        });
        if (result?.steps?.length !== 1 || !result.steps[0]?.ok || result.steps[0].verified !== 'match') {
          throw Error('Missing verified search input');
        }
        inputVerified = true;
      } else {
        const field = find(n => n.resourceId === resourceId && !!n.editable && !!n.focused);
        await act([{ ...type, ref: field.ref }]);
      }
    }
    if (mode !== 'fast') try {
      await observe();
      find(n => !!n.editable && n.text === type.text);
      if (![...nodes.values()].some(n => !n.editable && n.text?.includes(type.text))) throw Error('No search results yet');
    } catch (error) {
      if (inputVerified) {
        console.log(JSON.stringify({ scenario, mode, completed: false, inputSubmitted: true, inputVerified, resultsConfirmed: false }));
      }
      throw error;
    }
  }
  console.log(JSON.stringify({ scenario, mode, batched, completed: true, totalMs: Math.round(performance.now() - start), timings,
    ...(mode === 'chain' ? { hits } : {}) }));
}

const colors = ['Blue', 'Amber', 'Mint'] as const;
type Color = (typeof colors)[number];
const title = { resourceId: 'title' };
const goalLabel = (color: Color) => `A3-Goal-${color}`;
type Route = {
  tracked: ReturnType<typeof trackObservation>;
  waitMs: number;
  decisionStarted: number;
  goal: Color;
};
let pendingRoute: Route | undefined;

async function routeRequest(name: 'device_observe' | 'device_act', args: object) {
  const reply = await request(name, args).catch(() => { throw Error('A3 device call failed'); });
  const result = reply.structuredContent?.result;
  if (!result || (reply.isError && (name !== 'device_act' || result.stoppedAt === undefined))) {
    throw Error('A3 device call failed');
  }
  return result;
}

function readGoal(tracked: Route['tracked']) {
  const node = tracked.find(n => n.resourceId === title.resourceId);
  const goal = colors.find(color => node.text === goalLabel(color));
  if (!goal) throw Error('Invalid A3 goal');
  for (const color of colors) tracked.find(n => n.text === `A3-${color}` && !!n.clickable);
  return goal;
}

function printGoal(route: Route, correction?: { code: 'GUARD_CHANGED'; stoppedAt: 0; decisionMs: number; actionMs: number }) {
  console.log(JSON.stringify({ goal: goalLabel(route.goal), choices: colors, waitMs: route.waitMs, correction }));
  route.decisionStarted = performance.now();
}

async function startRoute(mode: string): Promise<Route | undefined> {
  const tracked = trackObservation(targetApp, true);
  tracked.observation(await routeRequest('device_observe', {}));
  tracked.find(n => n.resourceId === title.resourceId && n.text === 'A3-PENDING');
  const entry = tracked.find(n => n.text === 'A3-START' && !!n.clickable);
  const started = performance.now();
  const result = await routeRequest('device_act', {
    snapshotId: tracked.base,
    steps: [tap(entry), { action: 'wait_change', target: title, timeoutMs: 2000 }],
    observe: true,
  });
  const waitMs = Math.round(performance.now() - started);
  const steps = result.steps;
  const expected = mode === 'unchanged' ? 'TARGET_TIMEOUT' : mode === 'duplicate' ? 'TARGET_AMBIGUOUS' : undefined;
  if (expected) {
    if (result.stoppedAt !== 1 || steps?.length !== 2 || !steps[0]?.ok || steps[1]?.ok !== false || steps[1].code !== expected) {
      throw Error(`Expected A3 ${expected}`);
    }
    console.log(JSON.stringify({ completed: true, code: expected, stoppedAt: 1, waitMs }));
    return;
  }
  if (result.stoppedAt !== undefined || steps?.length !== 2 || !steps.every(step => step.ok) || !result.observation) {
    throw Error('A3 goal update failed');
  }
  tracked.observation(result.observation);
  const route = { tracked, waitMs, goal: readGoal(tracked), decisionStarted: 0 };
  printGoal(route);
  return route;
}

async function pickRoute(route: Route, color: string, mode: 'pick' | 'auto' | 'stale' | 'corrected') {
  const decisionMs = Math.round(performance.now() - route.decisionStarted);
  if (color !== route.goal) throw Error('A3 choice does not match the current goal');
  const { tracked } = route;
  const snapshotId = tracked.base;
  const started = performance.now();
  const result = await routeRequest('device_act', {
    snapshotId,
    steps: [
      { action: 'tap_when', target: { label: `A3-${color}` }, guard: { ...title, label: goalLabel(route.goal) } },
      waitFor('A3-DONE'),
    ],
    observe: true,
  });
  const actionMs = Math.round(performance.now() - started);
  const steps = result.steps;
  if (result.stoppedAt === 0 && steps?.length === 1 && steps[0]?.ok === false && steps[0].code === 'GUARD_CHANGED') {
    if ((mode !== 'pick' && mode !== 'stale') || !result.observation || result.observation.snapshotId === snapshotId) {
      throw Error('A3 guard changed without a usable correction');
    }
    tracked.observation(result.observation);
    const goal = readGoal(tracked);
    if (goal === route.goal) throw Error('A3 guard changed without a new goal');
    route.goal = goal;
    printGoal(route, { code: 'GUARD_CHANGED', stoppedAt: 0, decisionMs, actionMs });
    return route;
  }
  if (mode === 'stale' || result.stoppedAt !== undefined || steps?.length !== 2 || !steps.every(step => step.ok) || !result.observation) {
    throw Error(mode === 'stale' ? 'Expected A3 GUARD_CHANGED' : 'A3 choice verification failed');
  }
  tracked.observation(result.observation);
  tracked.find(n => n.text === 'A3-DONE');
  console.log(JSON.stringify({ completed: true, waitMs: route.waitMs, decisionMs, actionMs }));
}

async function routeCommand(mode: string, args: string[], previous: Route | undefined) {
  if (mode === 'pick') {
    if (args.length !== 1 || !previous) throw Error('Use route start before route pick Blue|Amber|Mint');
    pendingRoute = await pickRoute(previous, args[0]!, 'pick');
    return;
  }
  if (args.length || !['start', 'auto', 'stale', 'unchanged', 'duplicate'].includes(mode)) throw Error('Unknown A3 command');
  const route = await startRoute(mode);
  if (!route) return;
  if (mode === 'start') pendingRoute = route;
  else if (mode === 'auto') await pickRoute(route, route.goal, 'auto');
  else if (mode === 'stale') {
    await delay(1600);
    const corrected = await pickRoute(route, route.goal, 'stale');
    if (!corrected) throw Error('A3 correction missing');
    await pickRoute(corrected, corrected.goal, 'corrected');
  }
}

async function waitForGoal(signal: AbortSignal) {
  signal.throwIfAborted();
  console.log('awaiting goal');
  const line = (await input.question('', { signal })).trim();
  if (line === 'quit') input.close();
  if (!line.startsWith('goal ')) throw Error('Expected goal <question>');
  return line.slice(5).trim();
}

// This readline interface runs in line mode. Ctrl+C is delivered to the process.
let currentTask: AbortController | undefined;
let paused: ReturnType<typeof import('./probe-android-autonomy.js').createAndroidTask> | undefined;
function interrupt() {
  if (currentTask) currentTask.abort();
  else input.close();
}
process.on('SIGINT', interrupt);
try {
  await server.dispatch.close();
  await server.app.listen({ host: '127.0.0.1', port: 0 });
  const address = server.app.server.address();
  if (!address || typeof address === 'string') throw Error('Missing TCP port');
  console.log(`127.0.0.1:${address.port} — code | status | target [batch|split|condition|chain] [1..100] | form [success|timeout|ambiguous|expired] | calc [batch|split] | search [batch|split|condition|fast] | route start|pick Blue|Amber|Mint|auto|stale|unchanged|duplicate | find <model> <goal> | find-warm <model> | draft[-ask|-shadow] <model> <goal> | journey <model> <goal> | inspect <package> <model> <goal> | auto[-step|-live] <model> <rounds> <package,...> [--appearance-only <label> --] <goal> | auto-resume | auto-forget | task <model|local> <goal> | read <package> <model> <goal> | transfer local|cold|warm <2..9> [model] | vision[-plan|-live] <package> <model> <1..40> <goal> | quit`);
  for await (const line of input) {
    const [name, parameter, ...args] = line.trim().split(/\s+/);
    const mode = parameter ?? 'batch';
    const [n = '5'] = args;
    const previous = pendingRoute;
    pendingRoute = undefined;
    if (name === 'quit') break;
    if (name === 'auto-forget') { paused = undefined; console.log('ready'); continue; }
    if (name !== 'auto-resume' && name !== 'status') paused = undefined;
    const find = name === 'find' || name === 'find-warm' || name === 'journey';
    const draft = name === 'draft' || name === 'draft-ask' || name === 'draft-shadow';
    const auto = name === 'auto' || name === 'auto-step' || name === 'auto-live' || name === 'auto-resume';
    if (auto || draft || name === 'inspect' || find || name === 'task' || name === 'read' || name === 'transfer' || name === 'vision' || name === 'vision-plan' || name === 'vision-live') {
      const controller = new AbortController();
      currentTask = controller;
      const stop = () => controller.abort();
      input.once('close', stop);
      const cwd = await mkdtemp(join(tmpdir(), 'riffet-vision-'));
      try {
        await connect();
        if ((auto || draft || find || name === 'task' || name === 'transfer') && !phones()[0]?.capabilities.includes('screen.act.conditional')) {
          throw Error('This probe needs Android conditional actions');
        }
        const scope = {
          devices: createPluginDevicesHost(server), sessionId: binding!.sessionId, deviceId: binding!.id,
          cwd, signal: controller.signal,
        };
        if (auto) {
          const { createAndroidTask } = await import('./probe-android-autonomy.js');
          let task = paused;
          if (name === 'auto-resume') {
            if (parameter || !task?.canResume) throw Error('Expected auto-resume after a paused task');
          } else {
            const [budget, packages, ...words] = args;
            let appearanceOnly: string | undefined;
            if (words[0] === '--appearance-only') {
              const end = words.indexOf('--');
              if (end < 2) throw Error('Expected --appearance-only <label> -- <goal>');
              appearanceOnly = words.slice(1, end).join(' ');
              words.splice(0, end + 1);
              if (!words.join(' ').includes(appearanceOnly)) throw Error('The goal must name the exact label');
            }
            if (!parameter || !packages || !words.length) throw Error('Expected auto <model> <rounds> <packages> <goal>');
            task = createAndroidTask({
              deviceId: scope.deviceId, request, model: parameter, rounds: Number(budget), packages: packages.split(','),
              recheckOnDevice: process.argv.includes('--recheck-on-device'),
              launcherPackage: process.argv.find(arg => arg.startsWith('--launcher='))?.slice('--launcher='.length),
              observeOnLaunch: process.argv.includes('--observe-on-launch'),
              appearanceOnly,
              goal: words.join(' '), live: name !== 'auto', trace: event => console.log(JSON.stringify(event)),
              review: name !== 'auto-step' ? undefined : async (proposal, signal) => {
                const reply = (await input.question(JSON.stringify(proposal) + ' [go | goal <replacement> | stop] ', { signal })).trim();
                if (reply.startsWith('goal ') && reply.slice(5).trim()) return { goal: reply.slice(5).trim() };
                return reply === 'go' ? 'go' : 'stop';
              },
            });
          }
          paused = undefined;
          const result = await task.run(cwd, controller.signal);
          if (task.canResume) paused = task;
          console.log(JSON.stringify({ ...result, canResume: task.canResume }));
        } else if (draft) {
          const { runDraft } = await import('./probe-android-workflow.js');
          console.log(JSON.stringify(await runDraft({
            ...scope, request, model: mode, goal: args.join(' '),
            mode: name === 'draft-shadow' ? 'shadow' : undefined,
            clarify: name === 'draft-ask' ? (question, signal) => input.question(question + ' ', { signal }) : undefined,
          })));
        } else if (find || name === 'inspect') {
          const { findAndroidValue } = await import('./probe-android-navigate.js');
          const [model, ...words] = name === 'inspect' ? args : [parameter, ...args];
          if (!model) throw Error('Missing lookup model');
          if (name === 'find-warm' && words.length) throw Error('Expected find-warm <model>');
          console.log(JSON.stringify(await findAndroidValue({
            ...scope, request, model, inspectPackage: name === 'inspect' ? mode : undefined, journey: name === 'journey',
            goal: name === 'find-warm' ? waitForGoal : words.join(' '),
          })));
        } else if (name === 'task') {
          const { runAndroidTask } = await import('./probe-android-task.js');
          console.log(JSON.stringify(await runAndroidTask({ ...scope, request, model: mode, goal: args.join(' ') })));
        } else if (name === 'read') {
          const [model, ...words] = args;
          if (!model) throw Error('Expected read <package> <model> <goal>');
          const { runVisualRead } = await import('./probe-android-read.js');
          console.log(JSON.stringify(await runVisualRead({ ...scope, packageName: mode, model, goal: words.join(' ') })));
        } else if (name === 'transfer') {
          const [count, model = ''] = args;
          if ((mode !== 'local' && mode !== 'cold' && mode !== 'warm') || (mode !== 'local' && !model)) {
            throw Error('Expected transfer local|cold|warm <2..9> [model]');
          }
          const { runTransfer } = await import('./probe-android-transfer.js');
          console.log(JSON.stringify(await runTransfer({ ...scope, request, mode, multiplier: Number(count), model })));
        } else {
          const [model, budget, ...words] = args;
          if (!model || !budget || !words.length) throw Error('Expected vision <package> <model> <1..40> <goal>');
          const { runVisionProbe } = await import('./probe-android-vision.js');
          const outcome = await runVisionProbe({
            ...scope, packageName: mode, model, plan: name === 'vision-plan', live: name === 'vision-live',
            steps: Number(budget), goal: words.join(' '),
          });
          console.log(JSON.stringify({ outcome }));
        }
      } catch (error) { console.error(error instanceof Error ? error.message : 'Vision probe failed'); }
      finally {
        currentTask = undefined;
        input.off('close', stop);
        await rm(cwd, { recursive: true, force: true });
      }
    } else if (name === 'route') {
      try { await routeCommand(mode, args, previous); }
      catch (error) { console.error(error instanceof Error ? error.message : 'A3 run failed'); }
    } else if (name === 'code') console.log(createPairingCode().code);
    else if (name === 'status') console.log(phones().map(d => ({ version: d.appVersion, online: server.devices.online(d.id),
      control: d.allowControl, screen: d.capabilities.includes('screen.act') })));
    else if (name && /^(?:[1-9]\d?|100)$/.test(n) && (
      (['target', 'calc', 'search'].includes(name) && ['batch', 'split'].includes(mode)) ||
      ((name === 'target' || name === 'search') && mode === 'condition') ||
      (name === 'target' && mode === 'chain') || (name === 'search' && mode === 'fast') ||
      (name === 'form' && ['success', 'timeout', 'ambiguous', 'expired'].includes(mode))
    )) {
      try { await run(name, mode, Number(n)); }
      catch (error) { console.error(error instanceof Error ? error.message : 'Run failed'); }
    } else console.error('Unknown command');
    console.log('ready');
  }
} finally {
  input.close();
  for (const device of phones()) server.auth.revokeDevice(device.id);
  server.devices.close();
  await server.app.close();
  await rm(dir, { recursive: true, force: true });
  process.off('SIGINT', interrupt);
}
