/** Opt-in task runner for a dedicated test device. No app-specific recipes or persistent memory. */
import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { AGENT_CALL_BUDGET, DEVICE_BUDGET } from '../../packages/contracts/src/budgets.js';
import { DeviceStop } from '../probe-android-device.js';
import { bindListItem, observedApp, TaskEvidence, type TaskScreen as Screen } from '../probe-android-state.js';
import { openVisionModel, type VisionSession } from '../probe-android-model.js';
import {
  appList,
  contentFingerprint,
  decision,
  fingerprint,
  instructions,
  modelScreen,
  readableScreen,
  screenView,
  type AutonomyOptions,
} from './autonomy-schema.js';
import {
  bindStep,
  blankInput,
  launchObserved,
  nextObservation,
  textInputs,
  watchTap,
  type Launch,
} from './autonomy-checks.js';

export type { AutonomyOptions };

function initialState(options: Pick<AutonomyOptions, 'goal' | 'prior' | 'appearanceOnly' | 'quoteOnHandoff'>) {
  return {
    goal: options.goal,
    appearanceOnly: options.appearanceOnly,
    recent: options.prior?.slice(-6) ?? [],
    evidence: new TaskEvidence(),
    quoteOnHandoff: options.quoteOnHandoff && { ...options.quoteOnHandoff },
    decisions: 0,
    previousWrite: '',
    pending: false,
    resumable: false,
    launch: undefined as Launch | undefined,
  };
}

/** A handle owns one task and cannot be rebound to a different phone or a wider scope on resume. */
export function createAndroidTask(options: Omit<AutonomyOptions, 'cwd' | 'signal'>) {
  const fixed = { ...options, packages: [...options.packages] };
  const state = initialState(fixed);
  let available = true;
  return {
    get canResume() { return available && state.resumable; },
    async run(cwd: string, signal: AbortSignal) {
      if (!available) throw Error('Task is running or closed');
      available = false;
      state.resumable = false;
      const result = await execute({ ...fixed, cwd, signal }, state);
      available = state.resumable && !state.pending && !signal.aborted;
      return result;
    },
  };
}

export function runAndroidAutonomy(options: AutonomyOptions) {
  return createAndroidTask(options).run(options.cwd, options.signal);
}

async function execute(options: AutonomyOptions, state: ReturnType<typeof initialState>) {
  const { deviceId, cwd, model, rounds, trace, live } = options;
  const { recent, evidence } = state;
  let goal = state.goal;
  const allowed = new Set(options.packages);
  if (options.launcherPackage && allowed.has(options.launcherPackage)) throw Error('Keep launcher outside app scope');
  if (!deviceId || !goal.trim() || !allowed.size || allowed.has('') || !Number.isInteger(rounds) || rounds < 1 || rounds > 100) {
    throw Error('Expected a device, goal, allowed packages and 1..100 rounds');
  }
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(AGENT_CALL_BUDGET.waitMaxSeconds * 1000)]);
  let client: VisionSession | undefined;
  let round = 0;
  const stop = (reason: string) => ({ outcome: 'handoff' as const, reason, round });
  // A stable reading can still change in transit. Recheck before accepting a report.
  let pendingCheck: { id: string; receivedAt: number; identity?: string; field?: string; read: (screen: Screen) => string; value: string } | undefined;
  const pause = (reason: string) => {
    // The next run cannot inherit an unconfirmed observation or its refs.
    state.resumable = live === true && !state.pending && !pendingCheck;
    return stop(reason);
  };
  async function call(name: string, args: object, tapPackage?: string) {
    signal.throwIfAborted();
    const reply = await options.request(name, { ...args, device: deviceId }, signal);
    signal.throwIfAborted();
    const data = reply.structuredContent;
    if (data && data.device?.id !== deviceId) throw new DeviceStop('DEVICE_CHANGED', 'Device mismatch');
    const code = reply.content?.[0]?.text?.match(/^([A-Z_]+):/)?.[1];
    if (reply.isError || !data?.result || data.result.stoppedAt !== undefined) {
      const partial = data?.result;
      const steps = partial?.steps;
      if (tapPackage && code === 'SCREEN_CHANGED' && partial?.package === tapPackage &&
          partial.stoppedAt === 1 && steps?.length === 2 && steps[0]?.action === 'tap' && steps[0].ok === true &&
          steps[1]?.action === 'wait_for' && steps[1].ok === false && steps[1].code === code) {
        return { screen: partial, content: reply.content };
      }
      throw new DeviceStop(code ?? 'DEVICE_FAILED', 'Call stopped', data?.result?.stoppedAt);
    }
    return { screen: data.result, content: reply.content };
  }
  const picture = join(cwd, randomUUID() + '.png');
  try {
    if (!options.decide) client = await openVisionModel({
      cwd, model, instructions, outputSchema: z.toJSONSchema(decision), signal,
    });
    const decide = options.decide ?? client!.decide.bind(client);
    let apps: { package: string; app: string }[] = [];
    let refresh = true;
    let returned: Screen | undefined;
    let previousTap: {
      from?: string;
      ref: string;
      window: number;
      pkg: string;
      expected?: string;
      source?: { size: number; content: string };
    } | undefined;
    let image: { pkg: string; recheck: boolean } | undefined;
    let result = recent.length ? 'RESUME_RECHECK' : 'START';
    let lastScreen = '';
    const rejected = new Set<string>();
    for (round = 1; round <= rounds; round++) {
      if (refresh) {
        const data = await call('device_list_apps', {});
        const list = appList.parse(data.screen);
        apps = list.apps.filter(a => !a.blocked && allowed.has(a.package));
        refresh = false;
      }
      // Let the control call's touch monitor detach before the first follow-up observation.
      if (image?.recheck || (options.observeOnLaunch && state.launch?.foreground && result === 'CHECK_FOREGROUND' && !returned)) {
        await delay(DEVICE_BUDGET.screenRecheckMs, undefined, { signal });
      }
      if (image && options.unavailable?.(image.pkg).includes('picture')) return stop('PICTURE_UNAVAILABLE');
      const previousPage = returned;
      const { screen: observed, content } = returned && !image ? { screen: returned, content: undefined } :
        await call('device_observe', { includeScreenshot: !!image });
      returned = undefined;
      let screen = observed;
      const launch = state.launch;
      if (launch?.foreground && !screen.package && !screen.blocked && !screen.secure && !screen.keyboard &&
          screen.windows?.every(w => w.type === 'system' && !w.active && !w.nodes.some(n => n.secret))) {
        const reply = await call('device_act', { steps: [{ action: 'wait_stable' }], observe: true });
        const next = reply.screen.observation;
        if (reply.screen.steps?.[0]?.ok && next && next.snapshotId !== screen.snapshotId) screen = next;
      }
      if (launch) {
        if (!launchObserved(screen, launch)) return stop('UNCONFIRMED_LAUNCH');
        if (result === 'CHECK_FOREGROUND') result = 'FOREGROUND';
      }
      const launcher = options.launcherPackage;
      const atLauncher = !!launcher && screen.package === launcher;
      if (atLauncher && (state.previousWrite || image || pendingCheck || !observedApp(screen))) return stop('OUT_OF_SCOPE');
      let view = screenView(screen, atLauncher ? new Set([launcher]) : allowed);
      const tap = previousTap;
      previousTap = undefined;
      if (image?.recheck && (!tap || screen.package !== tap.pkg || observedApp(screen)?.id !== tap.window ||
          screen.snapshotId === tap.from || screen.snapshotId === previousPage?.snapshotId || screen.diff || screen.base ||
          fingerprint(view) !== lastScreen)) return stop('SCREEN_CHANGED');
      // During a transition, the tree may contain the entire previous page followed by the new one.
      if (tap?.source && view.nodes.length > tap.source.size &&
          contentFingerprint({ ...view, nodes: view.nodes.slice(0, tap.source.size) }) === tap.source.content) {
        const settled = (await call('device_act', { steps: [{ action: 'wait_stable' }], observe: true })).screen;
        const page = settled.observation;
        if (!settled.steps?.[0]?.ok || settled.steps[0].stable === false || !page ||
            page.package !== tap.pkg || !page.snapshotId || page.snapshotId === screen.snapshotId ||
            page.blocked || page.secure || page.keyboard ||
            (settled.snapshotId && page.snapshotId !== settled.snapshotId)) return stop('SCREEN_CHANGED');
        // Added and removed refs have no window or ordering in a delta. Read the settled page once.
        let fresh = nextObservation(screen, settled);
        if (!fresh && page.diff && !page.windows && page.base === screen.snapshotId) {
          // The control call's touch monitor can still cover the first independent read.
          await delay(DEVICE_BUDGET.screenRecheckMs, undefined, { signal });
          fresh = (await call('device_observe', {})).screen;
          if (fresh.snapshotId === page.snapshotId) return stop('SCREEN_CHANGED');
        }
        if (!fresh || fresh.package !== tap.pkg || fresh.snapshotId === screen.snapshotId || fresh.diff || fresh.base ||
            observedApp(fresh)?.id !== tap.window) return stop('SCREEN_CHANGED');
        screen = fresh;
        view = screenView(screen, allowed);
      }
      const receivedAt = performance.now();
      const frame = fingerprint(view);
      const unavailable = atLauncher ? undefined : options.unavailable?.(view.package);
      if (image && image.pkg !== view.package) return stop('SCREEN_CHANGED');
      const attachment = image ? content?.find(c => c.type === 'image') : undefined;
      const requestedPicture = image && !image.recheck && !!attachment?.data;
      if (attachment?.data) await writeFile(picture, Buffer.from(attachment.data, 'base64'), { mode: 0o600, signal });
      if (image?.recheck && !attachment?.data) return stop('NO_PICTURE');
      if (image && !attachment?.data) result = 'NO_PICTURE';
      const facts = atLauncher ? undefined : await options.observeFacts?.(view.package, signal);
      const turnId = ++state.decisions;
      const visible = atLauncher ? { ...view, title: undefined, nodes: [] } : readableScreen(view);
      const appearanceOnly = state.appearanceOnly && !options.verify && goal.includes(state.appearanceOnly)
        ? { after: state.appearanceOnly, finish: true } : undefined;
      const canType = !atLauncher && !unavailable?.includes('type');
      const focusForType = canType && options.focusForType && !options.review ? blankInput(screen) : undefined;
      const textInput = canType ? textInputs(screen, visible, focusForType) : undefined;
      const context = {
        goal, focusForType, appearanceOnly, recent, history: evidence.history, turnId, round, remaining: rounds - round, apps,
        screen: options.decide ? visible : modelScreen(visible), facts, result: atLauncher ? 'CHOOSE_APP' : result,
        unavailable, textInput,
        inputGuidance: textInput?.length ?
          'Technical limits only. Do not tap unsupported fields for typing. Use available navigation instead. ' +
          'For focus first, tap the field and wait for focus before type.' : undefined,
        unchanged: frame === lastScreen, picture: !!attachment?.data,
        tapGuidance: options.decide || appearanceOnly || atLauncher ? undefined :
          'Use {action:"tap",ref} and inspect the result. No finish permission. Never assume a step size. ' +
          'Use after only for a known new label, not for a field hint, predicted number, button name or switch state.',
        evidenceGuidance: options.decide || atLauncher || apps.length < 2 ? undefined :
          'For comparisons, remember readings before switching apps. Include earlier observations in answer, ' +
          'but evidence must contain ONLY refs from the current screen. Old refs expire on navigation.',
        replyFormat: options.decide ? undefined :
          'Return {stage, expect, next} every turn. Put report inside next and the requested answer only in next.answer.',
      };
      signal.throwIfAborted();
      const turn = AbortSignal.timeout(AGENT_CALL_BUDGET.waitDefaultSeconds * 1000);
      let raw: string;
      try {
        raw = await decide(attachment?.data ? picture : null, JSON.stringify(context), AbortSignal.any([turn, signal]));
      } catch (error) {
        signal.throwIfAborted();
        if (turn.aborted) return pause('MODEL_TIMEOUT');
        throw error;
      }
      if (turn.aborted) return pause('MODEL_TIMEOUT');
      signal.throwIfAborted();
      const parsed = decision.safeParse(JSON.parse(raw));
      if (!parsed.success) return stop('INVALID_PLAN');
      // A timeout before this decision must not discard the target on resume.
      state.launch = undefined;
      const { stage, expect, next } = parsed.data;
      const { action } = next;
      const emit = (status: string) => {
        result = status;
        const event = { round: turnId, stage, expect, action, result };
        if (status !== 'DISPATCH') {
          recent.push(event);
          if (recent.length > 6) recent.shift();
        }
        trace?.({ ...event });
      };
      lastScreen = frame;
      image = undefined;
      if (action === 'handoff') { emit('HANDOFF'); return stop(next.reason); }
      if (atLauncher && action !== 'launch' && action !== 'inspect' && action !== 'apps') return stop('OUT_OF_SCOPE');
      // A replacement page is immediately usable for a conditional action. A claim about it
      // must still hold after the decision, including when the host obtained it by a separate read.
      if (tap && (action === 'report' || action === 'remember') && view.package === tap.pkg &&
          (tap.expected || view.window !== tap.window || !view.nodes.some(n => n.ref === tap.ref))) {
        const disappeared = view.window === tap.window && !view.nodes.some(n => n.ref === tap.ref);
        // Compare only cited, read-only text during keyboard dismissal. If the keyboard
        // persists, a separate host verifier must still confirm the report.
        const textReport = action === 'report' && next.evidence.length > 0 && !attachment?.data &&
          next.evidence.every(idRef => view.nodes.some(n => n.ref === idRef && n.text && !n.editable));
        const read = (page: Screen) => {
          let w = observedApp(page);
          if (!w && textReport && page.keyboard && (page === screen || options.verify) && !page.base && !page.diff) {
            const keyboards = page.windows?.filter(window => window.type === 'ime');
            if (keyboards?.length === 1 && !keyboards[0]!.active && keyboards[0]!.truncated === false) {
              w = observedApp({ ...page, keyboard: false, windows: page.windows?.filter(window => window.type !== 'ime') });
              if (w?.nodes.some(n => n.editable && n.focused)) w = undefined;
            }
          }
          if (!w || page.package !== tap.pkg || w.id !== view.window ||
              (disappeared && w.nodes.some(n => n.ref === tap.ref)) ||
              (tap.expected && w.nodes.filter(n => (n.text || n.desc) === tap.expected && !n.textTruncated).length !== 1)) {
            throw new DeviceStop('SCREEN_CHANGED', 'Recheck the current page');
          }
          return fingerprint([w.title, w.nodes.filter(n => n.selected).map(n => [n.ref, n.text, n.desc, n.lineBreaks])]);
        };
        pendingCheck = { id: screen.snapshotId!, receivedAt, read, value: read(screen) };
      }
      if (pendingCheck) {
        // Only the matching device-side precondition can replace a fresh host read.
        const sameItem = pendingCheck.id === screen.snapshotId && 'watch' in next &&
          next.identity === pendingCheck.identity && next.watch === pendingCheck.field;
        if (!sameItem) {
          let fresh = screen;
          if (pendingCheck.id === screen.snapshotId) {
            // A fast decision can finish while the last operation's touch monitor is detaching.
            const left = DEVICE_BUDGET.screenRecheckMs - (performance.now() - pendingCheck.receivedAt);
            if (left > 0) await delay(left, undefined, { signal });
            fresh = (await call('device_observe', {})).screen;
          }
          if (fresh.snapshotId === pendingCheck.id || pendingCheck.read(fresh) !== pendingCheck.value) {
            return stop('SCREEN_CHANGED');
          }
          const updated = screenView(fresh, allowed);
          if (action === 'report' || action === 'remember') {
            const ids = action === 'report' ? next.evidence : next.refs;
            // A detail can finish sliding into place without changing the cited text.
            // The next action still compares the entire frame, including geometry.
            const cited = (page: typeof view, id: string) => page.nodes.filter(n => n.ref === id)
              .map(n => !pendingCheck?.identity && n.text ? { ...n, bounds: undefined } : n);
            if (ids.some(id => fingerprint(cited(updated, id)) !== fingerprint(cited(view, id)))) return stop('SCREEN_CHANGED');
          } else if (fingerprint(updated) !== frame) {
            // A slide or a passive reading can change while the planner is deciding.
            // This comparison only permits replanning. Never dispatch the stale proposal.
            if (!tap || tap.expected || view.window === tap.window || fresh.diff || fresh.base ||
                contentFingerprint(updated, true) !== contentFingerprint(view, true)) return stop('SCREEN_CHANGED');
            emit('SCREEN_CHANGED');
            previousTap = tap;
            returned = fresh;
            pendingCheck = undefined;
            continue;
          }
          screen = fresh;
          pendingCheck = undefined;
        }
      }
      const eligible = (id: string) => view.nodes.filter(n => n.ref === id && !n.disabled && !n.textTruncated);
      if (action === 'remember') {
        emit(evidence.remember(screen, next.refs, turnId) ? 'OBSERVATION_RECORDED' : 'MISSING_EVIDENCE');
        continue;
      }
      if (action === 'inspect') {
        if (!allowed.has(next.package)) { emit('OUT_OF_SCOPE'); continue; }
        const reply = await call('device_list_apps', { query: next.package });
        const matches = appList.parse(reply.screen).apps.filter(a => a.package === next.package && !a.blocked);
        const app = matches.length === 1 ? matches[0] : undefined;
        evidence.application(next.package, turnId, app);
        apps = apps.filter(a => a.package !== next.package);
        if (app) apps.push({ package: app.package, app: app.app });
        emit(app ? 'LAUNCHABLE' : 'PACKAGE_UNKNOWN');
        continue;
      }
      if (action === 'report') {
        if ((!next.evidence.length && !attachment?.data) || next.evidence.some(id => eligible(id).length !== 1)) {
          emit('MISSING_EVIDENCE'); continue;
        }
        const verified = await options.verify?.(next, screen, signal);
        signal.throwIfAborted();
        if (verified === false) { emit('VERIFICATION_FAILED'); return stop('VERIFICATION_FAILED'); }
        const outcome = verified === true ? 'verified' : 'reported';
        emit(outcome);
        return { outcome, answer: next.answer, evidence: next.evidence, round };
      }
      if ((action === 'picture' || action === 'type') && unavailable?.includes(action)) {
        emit(action === 'picture' ? 'PICTURE_UNAVAILABLE' : 'TYPE_UNAVAILABLE');
        continue;
      }
      if (action === 'picture') { image = { pkg: view.package, recheck: false }; emit('OBSERVE_IMAGE'); continue; }
      if (action === 'apps') { refresh = true; emit('REFRESH_APPS'); continue; }
      if (action === 'launch' && !apps.some(app => app.package === next.package)) {
        emit('APP_NOT_AVAILABLE'); continue;
      }
      if (action === 'wait') {
        if (!live) { emit('PREVIEW'); return { outcome: 'preview', round, next }; }
        await delay(1500, undefined, { signal });
        emit('OBSERVE_AGAIN');
        continue;
      }
      if (action === 'adjust' && options.review) { emit('USE_SINGLE_STEP'); continue; }
      const bound = bindStep(next, view, !!attachment?.data, textInput);
      if ('rejected' in bound) { emit(bound.rejected); continue; }
      const { step } = bound;
      const focus = next.action === 'type' && next.ref === focusForType
        ? { action: 'tap' as const, ref: next.ref, method: 'gesture' as const } : undefined;
      const expected = next.action === 'tap' && 'after' in next ? next.after : undefined;
      const finish = 'finish' in next && next.finish;
      if (finish && (!expected || expected !== appearanceOnly?.after)) {
        return stop('UNSUPPORTED_FINISH');
      }
      const sourceId = screen.snapshotId;
      let watch = 'watch' in next ? watchTap(next, screen, view) : undefined;
      if ('watch' in next && !watch) { emit('USE_SINGLE_STEP'); continue; }
      const scope = state.quoteOnHandoff;
      const quote = scope && !options.verify && scope.package === screen.package &&
        goal.includes(scope.title) && goal.includes(scope.anchor) ? scope : undefined;
      let itemRef = 'item' in next ? next.item : undefined;
      if (quote && step.action === 'tap') {
        // A revised proposal may omit item. Never retarget the tap or drop a named row's checks.
        const hits = view.nodes.filter(n => n.in === step.ref && n.text === quote.title);
        if (hits.length) {
          const id = hits[0]!.ref;
          if (!id || hits.length !== 1 || (itemRef && itemRef !== id) || watch || expected) return stop('AMBIGUOUS_ITEM');
          itemRef = id;
        }
      }
      const item = itemRef ? bindListItem(screen, itemRef) : undefined;
      if (itemRef && (!item || step.action !== 'tap' || item.parent !== step.ref)) return stop('AMBIGUOUS_ITEM');
      const original = observedApp(screen);
      if (expected && (!original || original.nodes.some(n => n.text === expected || n.desc === expected || n.hint === expected))) {
        emit('USE_SINGLE_STEP');
        continue;
      }
      if (!live) { emit('PREVIEW'); return { outcome: 'preview', round, next, step, ...(focus && { focus }) }; }
      // Animation alone does not justify another tap. Dispatch still uses the full snapshot.
      const key = fingerprint([step.action === 'tap' ? contentFingerprint(view) : frame, step]);
      if (key === state.previousWrite) {
        emit('REPEAT_BLOCKED'); return stop('REPEAT_BLOCKED');
      }
      if (rejected.has(key)) {
        emit('TRY_DIFFERENT_METHOD');
        continue;
      }
      if (options.review) {
        const verdict = await options.review(structuredClone({ ...parsed.data, foreground: view.package, step }), signal);
        signal.throwIfAborted();
        if (verdict === 'stop') return stop('OWNER_STOP');
        if (verdict === 'unavailable') {
          rejected.add(key);
          emit('METHOD_UNAVAILABLE_NOT_SENT');
          continue;
        }
        if (verdict !== 'go') {
          goal = verdict.goal.trim();
          if (!goal) return stop('OWNER_STOP');
          state.goal = goal;
          state.appearanceOnly = undefined;
          state.quoteOnHandoff = undefined;
          evidence.clear();
          recent.length = 0;
          rejected.clear();
          emit('GOAL_REPLACED');
          continue;
        }
      }
      const onDevice = options.recheckOnDevice && 'watch' in next ? next.identity : undefined;
      if (watch && !onDevice && 'watch' in next) {
        const fresh = (await call('device_observe', {})).screen;
        const checked = watchTap(next, fresh, screenView(fresh, allowed));
        if (fresh.snapshotId === screen.snapshotId || fresh.diff || fresh.base ||
            checked?.signature !== watch.signature) return stop('SCREEN_CHANGED');
        watch = checked;
        screen = fresh;
      }
      if (item && itemRef) {
        const fresh = (await call('device_observe', {})).screen;
        const checked = bindListItem(fresh, itemRef);
        if (!checked || fresh.snapshotId === screen.snapshotId) return stop('SCREEN_CHANGED');
        if (fingerprint(checked.source) !== fingerprint(item.source)) {
          const updated = screenView(fresh, allowed);
          if (fingerprint(updated) === frame || contentFingerprint(updated) !== contentFingerprint(view)) {
            return stop('SCREEN_CHANGED');
          }
          // No tap was sent. Let the planner choose again on the settled list.
          emit('SCREEN_CHANGED');
          returned = fresh;
          continue;
        }
        screen = fresh;
      }
      if (action === 'back') {
        const current = await call('device_observe', {});
        if (fingerprint(screenView(current.screen, allowed)) !== frame) { emit('SCREEN_CHANGED'); continue; }
      }
      state.pending = step.action !== 'wait_change';
      emit('DISPATCH');
      try {
        if (action === 'launch') {
          const { screen: opened } = await call('device_launch_app', {
            package: next.package,
            ...(options.observeOnLaunch ? { observe: true } : {}),
          });
          if (opened.package !== next.package) return stop('UNCONFIRMED_LAUNCH');
          state.launch = { package: next.package, from: screen.snapshotId, foreground: opened.foreground === true };
          const first = opened.observation;
          if (state.launch.foreground && first && launchObserved(first, state.launch)) returned = first;
          emit(returned ? 'FOREGROUND' : 'CHECK_FOREGROUND');
        } else {
          const conditional = step.action !== 'back';
          const steps = focus ? [focus, step] : step.action === 'adjust' ? step.steps : watch ? [step, onDevice ? { ...watch.wait, identity: onDevice } : watch.wait] :
            expected ? [step, { action: 'wait_for', target: { label: expected } }] : [step];
          const reply = await call('device_act', {
            steps,
            observe: conditional && !finish,
            ...(conditional ? { snapshotId: screen.snapshotId } : {}),
          }, expected ? screen.package : undefined);
          if (expected && reply.screen.stoppedAt === 1) {
            // The tap was delivered. Only a new independent observation can establish appearance.
            emit('SCREEN_CHANGED');
            await delay(DEVICE_BUDGET.screenRecheckMs, undefined, { signal });
            const fresh = (await call('device_observe', {})).screen;
            const hits = observedApp(fresh)?.nodes.filter(n => (n.text || n.desc) === expected);
            if (!fresh.snapshotId || fresh.snapshotId === screen.snapshotId || fresh.package !== screen.package ||
                fresh.secure || fresh.blocked || fresh.diff || fresh.base || fresh.windows?.some(w => w.nodes.some(n => n.secret)) ||
                hits?.length !== 1 || hits[0]?.textTruncated) return { ...stop('SCREEN_CHANGED'), stoppedAt: 1 };
            state.pending = false;
            emit('LABEL_OBSERVED_AFTER_READ');
            if (finish) return { outcome: 'labelObserved' as const, label: expected, round };
            if (step.action !== 'tap' || view.window === undefined) return stop('SCREEN_CHANGED');
            state.previousWrite = key;
            previousTap = { ref: step.ref, window: view.window, pkg: view.package, expected };
            returned = fresh;
            continue;
          }
          const receipts = reply.screen.steps;
          if (receipts?.length !== steps.length || !receipts.every(r => r.ok === true) ||
              ((focus || watch || expected || item) && receipts.some((r, i) => r.action !== steps[i]?.action))) {
            throw new DeviceStop('DEVICE_RESULT_UNKNOWN', 'Missing action receipt');
          }
          if (finish && expected) {
            if (reply.screen.package !== screen.package) return stop('DEVICE_RESULT_UNKNOWN');
            state.pending = false;
            emit('LABEL_OBSERVED');
            return { outcome: 'labelObserved' as const, label: expected, round };
          }
          const receipt = focus ? receipts[1]! : receipts[0]!;
          if (focus && (reply.screen.package !== view.package || !reply.screen.snapshotId ||
              reply.screen.snapshotId === screen.snapshotId || reply.screen.observation?.snapshotId !== reply.screen.snapshotId ||
              reply.screen.observation.package !== view.package)) return stop('DEVICE_RESULT_UNKNOWN');
          if (action === 'type' && receipt.verified !== 'match') throw new DeviceStop('INPUT_UNVERIFIED', 'Check the field');
          if (item) {
            const observation = reply.screen.observation;
            if (reply.screen.package !== screen.package || !reply.screen.snapshotId ||
                observation?.snapshotId !== reply.screen.snapshotId || observation.snapshotId === screen.snapshotId ||
                observation.snapshotId === sourceId || observation.package !== screen.package ||
                observation.blocked || observation.secure) return stop('UNCONFIRMED_DETAIL');
            const read = (page: Screen) => {
              const detail = item.detail(page);
              if (!detail || page.snapshotId === screen.snapshotId) throw new DeviceStop('UNCONFIRMED_DETAIL', 'Check the opened item');
              return fingerprint(detail);
            };
            const allowQuote = quote && 'quote' in item;
            let page = observation;
            if (!observation.windows && observation.diff && observation.base === screen.snapshotId) {
              // This obtains the first complete page. The independent recheck follows it.
              if (allowQuote) await delay(DEVICE_BUDGET.screenRecheckMs, undefined, { signal });
              page = (await call('device_observe', {})).screen;
              if (page.snapshotId === observation.snapshotId) return stop('UNCONFIRMED_DETAIL');
            }
            if (allowQuote && item.quote && !item.detail(page)) {
              // Never give an unconfirmed page to the planner, history, verifier or a resumed turn.
              if (!observedApp(page) || page.package !== quote.package || page.secure || page.blocked ||
                  page.snapshotId === sourceId || page.snapshotId === screen.snapshotId) return stop('UNCONFIRMED_DETAIL');
              await delay(DEVICE_BUDGET.screenRecheckMs, undefined, { signal });
              const fresh = (await call('device_observe', {})).screen;
              if (fresh.snapshotId === sourceId || fresh.snapshotId === observation.snapshotId) return stop('UNCONFIRMED_DETAIL');
              const text = item.quote(page, fresh, quote.title, quote.anchor, quote.position);
              const stopped = stop('UNCONFIRMED_DETAIL');
              return text ? { ...stopped, visibleText: { title: quote.title, text } } : stopped;
            }
            const value = read(page);
            pendingCheck = { id: page.snapshotId!, receivedAt: performance.now(), read, value };
            returned = page;
          } else if (watch) {
            const observation = reply.screen.observation;
            if (reply.screen.package !== screen.package || !reply.screen.snapshotId ||
                observation?.snapshotId !== reply.screen.snapshotId || observation.snapshotId === sourceId) throw new DeviceStop('SCREEN_CHANGED', 'Missing receipt observation');
            const first = watch.read(observation, !onDevice);
            if (onDevice && 'watch' in next) {
              if (receipts[1]?.verified !== 'stable') throw new DeviceStop('DEVICE_RESULT_UNKNOWN', 'Missing reading recheck');
              pendingCheck = { id: observation.snapshotId, receivedAt: performance.now(), identity: next.identity, field: next.watch, read: watch.read, value: first };
              returned = observation;
            } else {
              await delay(DEVICE_BUDGET.screenRecheckMs, undefined, { signal });
              const fresh = (await call('device_observe', {})).screen;
              if (fresh.snapshotId === sourceId || fresh.snapshotId === observation.snapshotId || watch.read(fresh) !== first) {
                throw new DeviceStop('SCREEN_CHANGED', 'The reading changed again');
              }
              returned = fresh;
            }
          } else if (conditional) {
            returned = nextObservation(screen, reply.screen, expected, step.action === 'tap' && view.window !== undefined);
            if (step.action === 'tap' && view.window !== undefined) {
              const provisional = returned && !expected && observedApp(returned)?.id !== view.window;
              previousTap = {
                from: screen.snapshotId, ref: step.ref, window: view.window, pkg: view.package, expected,
                source: { size: view.nodes.length, content: contentFingerprint(view) },
              };
              // The accessibility tree may omit a drawn checkmark. Only an explicit picture
              // request can trigger a follow-up, never another automatic observation.
              if (options.recheckPictureOnTap && requestedPicture && !expected && receipt.effect === 'no_effect' &&
                  returned && observedApp(returned)?.id === view.window &&
                  fingerprint(screenView(returned, allowed)) === frame) {
                if (receipt.action !== 'tap' || reply.screen.package !== view.package ||
                    reply.screen.snapshotId !== returned.snapshotId) return stop('DEVICE_RESULT_UNKNOWN');
                image = { pkg: view.package, recheck: true };
              }
              // Without a known destination the model may plan from this page, but the next
              // decision must match an independent read before it can act or cite evidence.
              if (returned && provisional) {
                const read = (page: Screen) => {
                  const w = observedApp(page);
                  if (!w || page.package !== view.package) throw new DeviceStop('SCREEN_CHANGED', 'Check the new page');
                  return fingerprint([w.id, w.title]);
                };
                pendingCheck = { id: returned.snapshotId!, receivedAt: performance.now(), read, value: read(returned) };
              }
            }
          }
          emit(image?.recheck ? 'CHECK_PICTURE' : step.action === 'adjust' ? 'VALUES_OBSERVED' : receipt.effect ?? 'CHECK_RESULT');
        }
        if (state.pending) state.previousWrite = key;
        state.pending = false;
      } catch (error) {
        if (!(error instanceof DeviceStop)) throw error;
        emit(error.code);
        // A failure at any later step can follow a successful tap. Never retry a prefix.
        if (focus || item || watch || expected || step.action === 'adjust') return { ...stop(error.code), stoppedAt: error.stoppedAt };
        if (step.action === 'wait_change' && error.code === 'TARGET_TIMEOUT') continue;
        if (['SCREEN_CHANGED', 'SNAPSHOT_EXPIRED', 'INPUT_REJECTED'].includes(error.code)) {
          state.pending = false;
          if (error.code === 'INPUT_REJECTED') rejected.add(key);
          continue;
        }
        if (error.code !== 'DEVICE_RESULT_UNKNOWN' && error.code !== 'DEVICE_TIMEOUT') throw error;
        if (step.action === 'wait_change' || (step.action !== 'launch' && !options.reconcile)) throw error;
        // The touch monitor may still cover the app when the transport loses a tap receipt.
        if (step.action === 'tap') await delay(DEVICE_BUDGET.screenRecheckMs, undefined, { signal });
        const after = (await call('device_observe', {})).screen;
        const current = screenView(after, allowed);
        if (after.snapshotId === screen.snapshotId || current.truncated !== false) throw error;
        if (step.action === 'launch') {
          const target = { package: step.package, from: screen.snapshotId, foreground: true };
          if (!launchObserved(after, target)) throw error;
          state.launch = target;
          returned = after;
        } else {
          const confirmed = await options.reconcile?.({ before: screen, after, step }, signal);
          signal.throwIfAborted();
          if (confirmed !== 'applied') throw error;
        }
        state.pending = false;
        state.previousWrite = key;
        emit('EFFECT_CONFIRMED');
      }
    }
    round = rounds;
    return pause('ROUND_LIMIT');
  } catch (error) {
    if (signal.aborted) return options.signal.aborted ? stop('CANCELLED') : pause('TIMEOUT');
    if (error instanceof DeviceStop) return stop(error.code);
    if (error instanceof SyntaxError || error instanceof z.ZodError) return stop('INVALID_DATA');
    throw error;
  } finally {
    try { await client?.close(); } finally { await rm(picture, { force: true }); }
  }
}
