// `browser_act`: run a validated batch with the same authorization checks for refs, semantic and coordinate targets.
// (docs/BROWSER.md §4, §6). The user may use the page at the same time; a step that would send, submit, delete or
// order waits for the user's answer.

import { realpath } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { BROWSER_PLUGIN_BUDGET as budget } from '@contracts';
import type { ElementHandle, Locator, Page } from 'playwright-core';
import type { AgentToolContext, PluginHost } from '@riffet/plugin-api';
import { isWithin } from '@riffet/plugin-api/kit';
import type { Browsers, SessionBrowser, Tab } from './browsers.js';
import { agentUrl } from './library.js';
import type { BrowserRiskCategory } from './protocol.js';
import { hostMatches, isLocalHost, ofClick, ofEnter, ofSpace, sitePatterns, type TargetInfo } from './risk.js';

import type { Step, StepAction, StepBatch, Target } from './action-plan.js';
export { ACT_DESCRIPTION, ACT_PROPERTIES, ACTIONS, MAX_STEPS, loadSteps, parseSteps, type Step, type StepAction } from './action-plan.js';

const STEP_TIMEOUT = 10_000;
const CONFIRM_MS = 120_000;
type Pinned = ElementHandle<Element>;
type Point = {x: number; y: number};

export interface StepResult {
  index: number;
  action: StepAction;
  ok: boolean;
  code?: string;
  message?: string;
  authorizedBy?: 'site' | 'user';
  skipped?: boolean;
  match?: number;
  value?: unknown;
}

function locate(page: Page, target: Target): Locator {
  if ('label' in target) return page.getByLabel(target.label, { exact: true });
  if ('text' in target) return page.getByText(target.text, { exact: true });
  if ('testId' in target) return page.getByTestId(target.testId);
  return page.getByRole(target.role, { name: target.name, exact: true });
}

interface RawElementInfo {
  names: string[];
  idText: string;
  submits: boolean;
  fieldHints: string;
  activatable: boolean;
  formSubmitNames: string[];
  url: string;
  destination: string;
}

function normalizeTargetInfo(raw: RawElementInfo | undefined): TargetInfo | undefined {
  if (!raw) return undefined;
  const idWords = raw.idText.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return {
    names: raw.names,
    idWords,
    submits: raw.submits,
    fieldHints: raw.fieldHints,
    activatable: raw.activatable,
    ...(raw.formSubmitNames.length ? { formSubmitNames: raw.formSubmitNames } : {}),
  };
}

/** Browser-side inspection helper (serialised into `evaluate` without external closures). */
function inspectDomElement(element: Element, source?: 'focus' | Point): RawElementInfo | undefined {
  if (!element.isConnected) return undefined;
  if (source) {
    let current = source === 'focus' ? document.activeElement : document.elementFromPoint(source.x, source.y);
    while (current?.shadowRoot) {
      const inner = source === 'focus' ? current.shadowRoot.activeElement : current.shadowRoot.elementFromPoint(source.x, source.y);
      if (!inner || inner === current) break;
      current = inner;
    }
    if (current !== element) return undefined;
  }
  const interactiveSelector = 'button,a,[role=button],[role=link],[role=menuitem],input[type=submit],input[type=button]';
  const target = (element.closest(interactiveSelector) ?? element) as HTMLElement & { value?: string; type?: string; form?: HTMLFormElement | null };
  const tag = target.tagName.toLowerCase();
  const role = (target.getAttribute('role') ?? '').toLowerCase();
  const activatable = tag === 'button' || tag === 'a' || (tag === 'input' && ['submit', 'button', 'reset'].includes(String(target.type))) || ['button', 'link', 'menuitem'].includes(role);
  const names = [
    target.getAttribute('aria-label'),
    target === document.body || source === 'focus' && !activatable ? undefined : (target.innerText ?? '').slice(0, 200),
    ['submit', 'button'].includes(String(target.type)) ? target.value : undefined,
    target.getAttribute('title'),
  ].filter((item): item is string => Boolean(item && item.trim()));
  const idText = [target.id, target.getAttribute('name'), target.getAttribute('data-testid'), typeof target.className === 'string' ? target.className : ''].join(' ');
  const form = target.form ?? target.closest('form');
  const formSubmitNames: string[] = [];
  let formHasSubmit = false;
  if (form) {
    const submitters = form.querySelectorAll('button[type=submit], button:not([type]), input[type=submit]');
    for (const node of submitters) {
      formHasSubmit = true;
      const el = node as HTMLElement & { value?: string };
      const label = el.getAttribute('aria-label') || (el.innerText ?? '').trim() || el.value || '';
      if (label) formSubmitNames.push(label.slice(0, 120));
    }
  }
  const directSubmit = (tag === 'button' && (!target.type || target.type === 'submit') && Boolean(form)) || (tag === 'input' && target.type === 'submit');
  const fieldSubmits = tag === 'input' && !activatable && formHasSubmit;
  const fieldHints = [tag, target.getAttribute('type'), target.getAttribute('placeholder'), target.getAttribute('name'), role, target.getAttribute('aria-label')].filter(Boolean).join(' ');
  const destination = target.getAttribute('href') ?? target.getAttribute('formaction') ?? form?.action ?? '';
  return { names, idText, submits: directSubmit || fieldSubmits, fieldHints, activatable, formSubmitNames, url: location.href, destination };
}

/** Hold identity across the confirmation pause. Playwright locators by themselves may
 * resolve a different node after a re-render, even when the text is identical. */
async function pointOrFocus(page: Page, source: 'focus' | Point): Promise<Pinned> {
  return page.evaluateHandle(hit => {
    let element = hit === 'focus' ? document.activeElement : document.elementFromPoint(hit.x, hit.y);
    while (element?.shadowRoot) {
      const inner = hit === 'focus' ? element.shadowRoot.activeElement : element.shadowRoot.elementFromPoint(hit.x, hit.y);
      if (!inner || inner === element) break;
      element = inner;
    }
    if (!element || element instanceof HTMLIFrameElement) throw new Error('Use a current element ref for this target');
    return element;
  }, source);
}

/** Return a reusable target only when its unique result is the original element. */
async function normalize(page: Page, original: Locator, signal: AbortSignal) {
  const options = { timeout: STEP_TIMEOUT, signal };
  const element = await original.elementHandle(options);
  try {
    const candidates: Target[] = [];
    const testId = await element.getAttribute('data-testid');
    if (testId && testId.length <= 500) candidates.push({ testId });
    const tree = await original.ariaSnapshotJSON({ ...options, depth: 1 });
    const node = Array.isArray(tree) ? tree[0] : undefined;
    if (node?.role && node.role !== 'text' && node.name && node.name.length <= 500) candidates.push({ role: node.role, name: node.name });
    for (const target of candidates) {
      if (await locate(page, target).evaluateAll((all, pinned) => all.length === 1 && all[0] === pinned, element)) return { target };
    }
    // Playwright can describe more complex paths (for example through a frame)
    // for generated tests. Only a verified target is accepted by browser_act.
    return { playwright: (await original.normalize()).toString().slice(0, budget.readChars) };
  } finally {
    await element.dispose();
  }
}

/** A file path inside the project, or a refusal. */
async function projectFile(path: string, projectPath: string | undefined, error: PluginHost['error']): Promise<string> {
  if (!projectPath) throw error('BROWSER_FAILED', 'This conversation has no project directory to upload from', 400);
  const root = await realpath(projectPath);
  const full = await realpath(isAbsolute(path) ? path : resolve(root, path)).catch(() => { throw error('INVALID_ARGUMENT', `${path} does not exist`); });
  if (full === root || !isWithin(root, full)) throw error('INVALID_ARGUMENT', `${path} is outside the project directory`);
  return full;
}

export class StepRunner {
  constructor(private readonly browsers: Browsers, private readonly host: PluginHost) {}

  private settings() { return this.host.settings(); }

  /** Whether a step of this category may run here without asking; `pay` is never the agent's to do. */
  private async authorize(session: SessionBrowser, page: Page, frameUrl: string, category: BrowserRiskCategory, target: TargetInfo, context: AgentToolContext): Promise<'site' | 'user' | undefined> {
    const host = URL.parse(frameUrl)?.hostname;
    const top = URL.parse(page.url())?.hostname;
    const sites = sitePatterns(this.settings().allowSites);
    const trusted = (domain?: string) => !!domain && (isLocalHost(domain) || hostMatches(domain, sites));
    const label = (target.names[0] ?? '').trim().slice(0, 200);
    if (category === 'pay') {
      throw this.host.error('BROWSER_HANDOFF_REQUIRED', `This step looks like a payment ("${label}"). Payments are completed by the user: call browser_handoff with the reason.`, 409);
    }
    if (category !== 'order' && trusted(top) && trusted(host)) return 'site';
    const answer = await this.browsers.waitForUser(session,
      { id: randomUUID(), kind: 'confirm', category, target: host && host !== top ? `${host} · ${label || category}` : label || category, url: frameUrl, expiresAt: new Date(Date.now() + CONFIRM_MS).toISOString() },
      { title: 'Browser', body: `The agent wants to ${category} on ${host || 'this page'}: "${label || category}". Open the conversation's browser panel to allow or deny.` },
      CONFIRM_MS, context.signal);
    if (answer.ok) return 'user';
    if (answer.timedOut) throw this.host.error('BROWSER_CONFIRM_TIMEOUT', `Nobody answered the confirmation for "${label || category}" within ${CONFIRM_MS / 1000} s`, 408);
    throw this.host.error('BROWSER_DENIED', `The user declined: ${category} "${label || category}"`, 403);
  }

  private async resolved(page: Page, ref: string): Promise<Locator> {
    const locator = page.getByRef(ref);
    const count = await locator.count().catch(() => 0);
    if (count !== 1) throw this.host.error('BROWSER_STALE_REF', `No unique element ${ref} in the latest snapshot; take a new browser_snapshot`, 409);
    return locator;
  }

  private checkAccess(session: SessionBrowser, page: Page, context: AgentToolContext, origin?: string) {
    context.signal.throwIfAborted();
    if (session.pending?.kind === 'handoff') throw this.host.error('BROWSER_HANDOFF_PENDING', 'The user has control', 409);
    if (origin && new URL(page.url()).origin !== origin) throw this.host.error('BROWSER_ORIGIN_CHANGED', 'Named flows stay on their starting origin', 409);
  }

  private async guard(session: SessionBrowser, page: Page, context: AgentToolContext, element: Pinned,
    kind: 'click' | 'enter' | 'space', source?: 'focus' | Point) {
    const changed = () => this.host.error('BROWSER_STALE_REF', 'The target changed; take a new browser_snapshot', 409);
    const url = page.url();
    const before = await element.evaluate(inspectDomElement, source);
    if (!before || page.url() !== url) throw changed();
    const info = normalizeTargetInfo(before)!;
    const category = kind === 'enter' ? ofEnter(info) : kind === 'space' ? ofSpace(info) : ofClick(info);
    this.checkAccess(session, page, context);
    if (!category) return undefined;
    const authorized = await this.authorize(session, page, before.url, category, info, context);
    this.checkAccess(session, page, context);
    if (authorized === 'user') {
      const after = await element.evaluate(inspectDomElement, source).catch(() => undefined);
      if (url !== page.url() || JSON.stringify(before) !== JSON.stringify(after)) throw changed();
    }
    return authorized;
  }

  /**
   * Runs an action that may open a synchronous JS modal dialog (`alert`/`confirm`/`prompt`/`beforeunload`).
   * Because modal dialogs freeze the page's main thread until dismissed, waiting for the action alone would hang until
   * timeout; resolving as soon as the dialog event fires lets the agent inspect and answer it immediately.
   */
  private async raceDialog(tab: Tab, run: () => Promise<void>): Promise<void> {
    let listener: (() => void) | undefined;
    const dialogOpened = new Promise<'dialog'>(resolve => {
      listener = () => resolve('dialog');
      tab.dialogListeners.add(listener);
    });
    const actionPromise = run();
    // Prevent unhandled rejection if the underlying Playwright call later rejects after we yielded to a dialog.
    actionPromise.catch(() => undefined);
    try {
      const winner = await Promise.race([actionPromise.then(() => 'done' as const), dialogOpened]);
      if (winner === 'done') await actionPromise;
    } finally {
      if (listener) tab.dialogListeners.delete(listener);
    }
  }

  async run(session: SessionBrowser, tab: Tab, plan: StepBatch, context: AgentToolContext): Promise<{ results: StepResult[]; stoppedAt?: number }> {
    const { page } = tab;
    const results: StepResult[] = [];
    const check = () => this.checkAccess(session, page, context, plan.origin);
    const options = { timeout: STEP_TIMEOUT, signal: context.signal };
    for (const [index, step] of plan.steps.entries()) {
      const { action } = step;
      const pinned: Pinned[] = [];
      let match: number | undefined;
      try {
        check();
        const condition = step.ifVisible ?? step.unlessVisible;
        if (condition && await locate(page, condition).isVisible() !== Boolean(step.ifVisible)) {
          results.push({ index, action, ok: true, skipped: true });
          continue;
        }
        check();
        const locator = step.ref ? await this.resolved(page, step.ref) : step.target ? locate(page, step.target) : undefined;
        if (step.each) {
          // Bind before any edits. Reading the nth match after every click could act on
          // the wrong row if an earlier click removed a row or changed the ordering.
          const count = Math.min(step.each, await locator!.count());
          if (!count) {
            results.push({ index, action, ok: true, skipped: true });
            continue;
          }
          for (let i = 0; i < count; i++) pinned.push(await locator!.nth(i).elementHandle(options));
        } else if (locator && (['click', 'press', 'upload', 'read', 'check', 'insertText'].includes(action) ||
          (plan.origin && ['fill', 'type'].includes(action)))) {
          pinned.push(await locator.elementHandle(options));
        } else if (action === 'clickAt') {
          pinned.push(await pointOrFocus(page, { x: step.x!, y: step.y! }));
        } else if (action === 'press' && activation(step.key!)) {
          pinned.push(await pointOrFocus(page, 'focus'));
        }
        for (let i = 0; i < Math.max(1, pinned.length); i++) {
          match = step.each ? i : undefined;
          check();
          const result: StepResult = { index, action, ok: true, ...(match === undefined ? {} : { match }) };
          await this.step(session, tab, step, context, locator, pinned[i], result, check);
          results.push(result);
          if (action !== 'dialog' && tab.pendingDialog) return { results };
        }
      } catch (error) {
        const code = (error as { code?: string }).code;
        const message = error instanceof Error ? error.message.split('\n')[0]!.slice(0, 600) : String(error);
        results.push({ index, action, ...(match === undefined ? {} : { match }), ok: false, code: code ?? (/timeout/i.test(message) ? 'BROWSER_TIMEOUT' : 'BROWSER_FAILED'), message });
        return { results, stoppedAt: index };
      } finally {
        await Promise.all(pinned.map(element => element.dispose().catch(() => undefined)));
      }
    }
    if (plan.save && !context.signal.aborted && !page.isClosed() && new URL(page.url()).origin === plan.origin) plan.save();
    return { results };
  }

  private async step(session: SessionBrowser, tab: Tab, step: Step, context: AgentToolContext,
    locator: Locator | undefined, pinned: Pinned | undefined, result: StepResult, check: () => void): Promise<void> {
    const { page } = tab;
    const { signal } = context;
    const options = { timeout: STEP_TIMEOUT, signal };
    const target = pinned ?? locator!;
    const guard = async (kind: 'click' | 'enter' | 'space', source?: 'focus' | Point) => {
      result.authorizedBy = await this.guard(session, page, context, pinned!, kind, source);
      check();
    };
    switch (step.action) {
      case 'read':
        result.value = await pinned!.evaluate((el, { field, limit }) => {
          if (!el.isConnected) throw new Error('Target is no longer attached');
          if (field === 'checked') return el instanceof HTMLInputElement ? el.checked : el.getAttribute('aria-checked');
          if (field === 'label') return el.getAttribute('aria-label')?.slice(0, limit) ?? null;
          if (field === 'href') {
            const link = el.closest('a');
            if (!link || !['https:', 'http:'].includes(link.protocol)) return null;
            return link.href.slice(0, limit);
          }
          return ((el as HTMLElement).innerText ?? el.textContent ?? '').slice(0, limit);
        }, { field: step.field, limit: budget.readChars });
        if (step.field === 'href' && typeof result.value === 'string') result.value = agentUrl(result.value);
        return;
      case 'normalize':
        result.value = await normalize(page, locator!, signal);
        return;
      case 'click':
        await guard('click');
        return this.raceDialog(tab, () => pinned!.click({ ...options, button: step.button, clickCount: step.clickCount }));
      case 'clickAt':
        await guard('click', { x: step.x!, y: step.y! });
        return this.raceDialog(tab, () => page.mouse.click(step.x!, step.y!, { button: step.button, clickCount: step.clickCount }));
      case 'press': {
        const kind = activation(step.key!);
        if (kind) await guard(kind, locator ? undefined : 'focus');
        return this.raceDialog(tab, () => locator ? pinned!.press(step.key!, options) : page.keyboard.press(step.key!));
      }
      case 'fill': return target.fill(step.text!, options);
      case 'type': return pinned ? pinned.type(step.text!, options) : locator!.pressSequentially(step.text!, options);
      case 'insertText':
        if (pinned) {
          await pinned.focus();
          check();
          if (!await pinned.evaluate(el => el.isConnected && el.matches(':focus'))) {
            throw this.host.error('BROWSER_STALE_REF', 'Focus changed before inserting text', 409);
          }
        }
        check();
        return page.keyboard.insertText(step.text!);
      case 'select': await locator!.selectOption(step.values!, options); return;
      case 'check': await guard('click'); return pinned!.setChecked(step.checked ?? true, options);
      case 'hover': return target.hover(options);
      case 'scroll': {
        if (step.scrollTo) {
          if (locator) {
            await locator.evaluate((el, dir) => { (el as HTMLElement).scrollTop = dir === 'top' ? 0 : (el as HTMLElement).scrollHeight; }, step.scrollTo, options);
          } else {
            await page.evaluate(dir => { window.scrollTo(0, dir === 'top' ? 0 : document.documentElement.scrollHeight); }, step.scrollTo);
          }
          return;
        }
        const dx = step.deltaX ?? 0;
        const dy = step.deltaY ?? (dx === 0 ? 600 : 0);
        if (locator) {
          await locator.scrollIntoViewIfNeeded(options);
          if (!step.deltaX && !step.deltaY) return;
          await locator.hover(options);
          check();
        }
        return page.mouse.wheel(dx, dy);
      }
      case 'drag': return locator!.dragTo(await this.resolved(page, step.to!), options);
      case 'upload': {
        const files = await Promise.all(step.paths!.map(path => projectFile(path, context.projectPath, this.host.error)));
        const isFileInput = await pinned!.evaluate(el => el.tagName === 'INPUT' && (el as HTMLInputElement).type === 'file');
        if (isFileInput) return pinned!.setInputFiles(files, options);
        await guard('click');
        const [chooser] = await Promise.all([page.waitForEvent('filechooser', options), pinned!.click(options)]);
        check();
        return chooser.setFiles(files, options);
      }
      case 'dialog': {
        const pending = tab.pendingDialog;
        if (!pending) throw this.host.error('BROWSER_NO_DIALOG', 'No browser dialog (alert/confirm/prompt) is currently open on this tab', 409);
        tab.pendingDialog = undefined;
        if (step.accept) await pending.dialog.accept(step.promptText);
        else await pending.dialog.dismiss();
        this.browsers.changed(session);
        return;
      }
      case 'wait':
        if (locator) await locator.waitFor({ ...options, state: step.state ?? 'visible' });
        if (step.text !== undefined) await page.getByText(step.text).first().waitFor({ ...options, state: 'visible' });
        if (step.hidden !== undefined) await page.getByText(step.hidden).first().waitFor({ ...options, state: 'hidden' });
        if (step.selector !== undefined) await page.locator(step.selector).first().waitFor({ ...options, state: 'visible' });
        if (step.url !== undefined) await page.waitForURL(url => url.href.includes(step.url!), options);
        if (step.loadState !== undefined) await page.waitForLoadState(step.loadState, options);
        if (step.ms !== undefined) await page.waitForTimeout(step.ms);
        return;
      case 'back': return this.raceDialog(tab, async () => { await page.goBack({ ...options, waitUntil: 'domcontentloaded' }); });
      case 'forward': return this.raceDialog(tab, async () => { await page.goForward({ ...options, waitUntil: 'domcontentloaded' }); });
      case 'reload': return this.raceDialog(tab, async () => { await page.reload({ ...options, waitUntil: 'domcontentloaded' }); });
    }
  }
}

function activation(key: string): 'enter' | 'space' | undefined {
  if (/(^|\+)Enter$/.test(key) && !/Shift\+Enter$/.test(key)) return 'enter';
  if (key === 'Space' || key === ' ') return 'space';
  return undefined;
}
