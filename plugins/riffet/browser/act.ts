// `browser_act`: steps by ref (or guarded coordinate fallback), each checked for risk before it runs
// (docs/BROWSER.md §4, §6). The user may use the page at the same time; a step that would send, submit, delete or
// order waits for the user's answer.

import { realpath } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Locator, Page } from 'playwright-core';
import type { AgentToolContext, PluginHost } from '@riffet/plugin-api';
import { isWithin } from '@riffet/plugin-api/kit';
import type { Browsers, SessionBrowser, Tab } from './browsers.js';
import type { BrowserRiskCategory } from './protocol.js';
import { hostMatches, isLocalHost, ofClick, ofEnter, ofSpace, sitePatterns, type TargetInfo } from './risk.js';

export const ACTIONS = [
  'click', 'clickAt', 'fill', 'type', 'insertText', 'press', 'select', 'check',
  'hover', 'scroll', 'drag', 'upload', 'dialog', 'wait', 'back', 'forward', 'reload',
] as const;
export type StepAction = typeof ACTIONS[number];
export interface Step {
  action: StepAction;
  ref?: string;
  to?: string;
  x?: number;
  y?: number;
  text?: string;
  key?: string;
  values?: string[];
  checked?: boolean;
  button?: 'left' | 'middle' | 'right';
  clickCount?: number;
  deltaX?: number;
  deltaY?: number;
  scrollTo?: 'top' | 'bottom';
  paths?: string[];
  accept?: boolean;
  promptText?: string;
  hidden?: string;
  selector?: string;
  loadState?: 'load' | 'domcontentloaded' | 'networkidle';
  url?: string;
  ms?: number;
}

export const MAX_STEPS = 30;
const STEP_TIMEOUT = 10_000;
const CONFIRM_MS = 120_000;
const REF = /^(?:f\d+)?e\d+$/;

const ALLOWED_KEYS: Record<StepAction, string[]> = {
  click: ['ref', 'button', 'clickCount'],
  clickAt: ['x', 'y', 'button', 'clickCount'],
  fill: ['ref', 'text'],
  type: ['ref', 'text'],
  insertText: ['ref', 'text'],
  press: ['key', 'ref'],
  select: ['ref', 'values'],
  check: ['ref', 'checked'],
  hover: ['ref'],
  scroll: ['ref', 'deltaX', 'deltaY', 'scrollTo'],
  drag: ['ref', 'to'],
  upload: ['ref', 'paths'],
  dialog: ['accept', 'promptText'],
  wait: ['text', 'hidden', 'selector', 'url', 'loadState', 'ms'],
  back: [],
  forward: [],
  reload: [],
};

/** Strict parsing: unknown keys and wrong types are refused, so a typo is not silently ignored. */
export function parseSteps(value: unknown, error: PluginHost['error']): Step[] {
  if (!Array.isArray(value) || !value.length || value.length > MAX_STEPS) throw error('INVALID_ARGUMENT', `steps must list 1 to ${MAX_STEPS} steps`);
  return value.map((raw, index) => {
    const fail = (message: string) => error('INVALID_ARGUMENT', `steps[${index}]: ${message}`);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw fail('must be an object');
    const step = raw as Record<string, unknown>;
    if (!ACTIONS.includes(step.action as StepAction)) throw fail(`action must be one of ${ACTIONS.join(', ')}`);
    const action = step.action as StepAction;
    const allowed = new Set(['action', ...ALLOWED_KEYS[action]]);
    const extra = Object.keys(step).find(key => !allowed.has(key));
    if (extra) throw fail(`${action} does not take ${extra}`);

    const needsRef = ['click', 'fill', 'type', 'select', 'check', 'hover', 'drag', 'upload'].includes(action);
    for (const key of ['ref', 'to'] as const) if (step[key] !== undefined && (typeof step[key] !== 'string' || !REF.test(step[key] as string))) throw fail(`${key} must be a ref like e12 from the latest snapshot`);
    if (needsRef && step.ref === undefined) throw fail(`${action} needs ref`);
    if (action === 'drag' && step.to === undefined) throw fail('drag needs to');

    if (action === 'clickAt') {
      if (typeof step.x !== 'number' || !Number.isFinite(step.x) || step.x < 0 || step.x > 10_000) throw fail('clickAt needs numeric x (0 to 10000)');
      if (typeof step.y !== 'number' || !Number.isFinite(step.y) || step.y < 0 || step.y > 10_000) throw fail('clickAt needs numeric y (0 to 10000)');
    }

    for (const key of ['text', 'key', 'url', 'hidden', 'selector', 'promptText'] as const) {
      if (step[key] !== undefined && (typeof step[key] !== 'string' || (step[key] as string).length > 100_000)) throw fail(`${key} must be text`);
    }
    if ((action === 'fill' || action === 'type' || action === 'insertText') && typeof step.text !== 'string') throw fail(`${action} needs text`);
    if (action === 'press' && typeof step.key !== 'string') throw fail('press needs key, e.g. Enter or Control+A');
    if (step.values !== undefined && (!Array.isArray(step.values) || step.values.some(item => typeof item !== 'string'))) throw fail('values must be a list of option values or labels');
    if (action === 'select' && !Array.isArray(step.values)) throw fail('select needs values');
    if (step.paths !== undefined && (!Array.isArray(step.paths) || step.paths.some(item => typeof item !== 'string') || step.paths.length > 20)) throw fail('paths must list at most 20 file paths');
    if (action === 'upload' && !Array.isArray(step.paths)) throw fail('upload needs paths');
    if (step.checked !== undefined && typeof step.checked !== 'boolean') throw fail('checked must be true or false');
    if (step.accept !== undefined && typeof step.accept !== 'boolean') throw fail('accept must be true or false');
    if (action === 'dialog' && typeof step.accept !== 'boolean') throw fail('dialog needs accept (true or false)');
    if (step.button !== undefined && !['left', 'middle', 'right'].includes(step.button as string)) throw fail('button must be left, middle or right');
    if (step.scrollTo !== undefined && step.scrollTo !== 'top' && step.scrollTo !== 'bottom') throw fail('scrollTo must be top or bottom');
    if (step.loadState !== undefined && !['load', 'domcontentloaded', 'networkidle'].includes(step.loadState as string)) throw fail('loadState must be load, domcontentloaded or networkidle');

    for (const [key, min, max] of [['clickCount', 1, 3], ['deltaX', -20_000, 20_000], ['deltaY', -20_000, 20_000], ['ms', 0, 10_000]] as const) {
      if (step[key] !== undefined && (typeof step[key] !== 'number' || !Number.isFinite(step[key]) || (step[key] as number) < min || (step[key] as number) > max)) throw fail(`${key} must be a number from ${min} to ${max}`);
    }
    if (action === 'wait' && step.text === undefined && step.hidden === undefined && step.selector === undefined && step.url === undefined && step.loadState === undefined && step.ms === undefined) {
      throw fail('wait needs text, hidden, selector, url, loadState or ms');
    }
    return step as unknown as Step;
  });
}

export interface StepResult { index: number; action: StepAction; ok: boolean; code?: string; message?: string; authorizedBy?: 'site' | 'user' }

interface RawElementInfo {
  names: string[];
  idText: string;
  submits: boolean;
  fieldHints: string;
  activatable: boolean;
  formSubmitNames: string[];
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
function inspectDomElement(element: Element | null): RawElementInfo | undefined {
  if (!element) return undefined;
  const interactiveSelector = 'button,a,[role=button],[role=link],[role=menuitem],input[type=submit],input[type=button]';
  const target = (element.closest(interactiveSelector) ?? element) as HTMLElement & { value?: string; type?: string; form?: HTMLFormElement | null };
  const tag = target.tagName.toLowerCase();
  const role = (target.getAttribute('role') ?? '').toLowerCase();
  const activatable = tag === 'button' || tag === 'a' || (tag === 'input' && ['submit', 'button', 'reset'].includes(String(target.type))) || ['button', 'link', 'menuitem'].includes(role);
  const names = [
    target.getAttribute('aria-label'),
    (target.innerText ?? '').slice(0, 200),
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
  return { names, idText, submits: directSubmit || fieldSubmits, fieldHints, activatable, formSubmitNames };
}

/** What the element a click or key press lands on says about itself, read in the page. */
async function targetInfo(locator: Locator): Promise<TargetInfo | undefined> {
  try {
    const raw = await locator.evaluate(inspectDomElement, undefined, { timeout: 2000 });
    return normalizeTargetInfo(raw);
  } catch { return undefined; }
}

/** What element sits at viewport coordinates (x, y), for `clickAt` risk inspection. */
async function targetInfoAt(page: Page, x: number, y: number): Promise<TargetInfo | undefined> {
  try {
    const raw = await page.evaluate(({ px, py }) => {
      const element = document.elementFromPoint(px, py);
      if (!element) return undefined;
      const interactiveSelector = 'button,a,[role=button],[role=link],[role=menuitem],input[type=submit],input[type=button]';
      const target = (element.closest(interactiveSelector) ?? element) as HTMLElement & { value?: string; type?: string; form?: HTMLFormElement | null };
      const tag = target.tagName.toLowerCase();
      const role = (target.getAttribute('role') ?? '').toLowerCase();
      const activatable = tag === 'button' || tag === 'a' || (tag === 'input' && ['submit', 'button', 'reset'].includes(String(target.type))) || ['button', 'link', 'menuitem'].includes(role);
      const names = [target.getAttribute('aria-label'), (target.innerText ?? '').slice(0, 200), ['submit', 'button'].includes(String(target.type)) ? target.value : undefined, target.getAttribute('title')].filter((item): item is string => Boolean(item && item.trim()));
      const idText = [target.id, target.getAttribute('name'), target.getAttribute('data-testid'), typeof target.className === 'string' ? target.className : ''].join(' ');
      const form = target.form ?? target.closest('form');
      const directSubmit = (tag === 'button' && (!target.type || target.type === 'submit') && Boolean(form)) || (tag === 'input' && target.type === 'submit');
      const fieldHints = [tag, target.getAttribute('type'), target.getAttribute('placeholder'), target.getAttribute('name'), role, target.getAttribute('aria-label')].filter(Boolean).join(' ');
      return { names, idText, submits: directSubmit, fieldHints, activatable, formSubmitNames: [] as string[] };
    }, { px: x, py: y });
    return normalizeTargetInfo(raw);
  } catch { return undefined; }
}

/** The focused element of the page, for a press without a ref. */
async function focused(page: Page): Promise<TargetInfo | undefined> {
  try {
    const raw = await page.evaluate(() => {
      const element = document.activeElement;
      if (!element || element === document.body) return undefined;
      const interactiveSelector = 'button,a,[role=button],[role=link],[role=menuitem],input[type=submit],input[type=button]';
      const target = (element.closest(interactiveSelector) ?? element) as HTMLElement & { value?: string; type?: string; form?: HTMLFormElement | null };
      const tag = target.tagName.toLowerCase();
      const role = (target.getAttribute('role') ?? '').toLowerCase();
      const activatable = tag === 'button' || tag === 'a' || (tag === 'input' && ['submit', 'button', 'reset'].includes(String(target.type))) || ['button', 'link', 'menuitem'].includes(role);
      const names = [target.getAttribute('aria-label'), activatable ? (target.innerText ?? '').slice(0, 200) : undefined, ['submit', 'button'].includes(String(target.type)) ? target.value : undefined].filter((item): item is string => Boolean(item && item.trim()));
      const idText = [target.id, target.getAttribute('name'), target.getAttribute('data-testid')].join(' ');
      const form = target.form ?? target.closest('form');
      const formSubmitNames: string[] = [];
      let formHasSubmit = false;
      if (form) {
        for (const node of form.querySelectorAll('button[type=submit], button:not([type]), input[type=submit]')) {
          formHasSubmit = true;
          const el = node as HTMLElement & { value?: string };
          const label = el.getAttribute('aria-label') || (el.innerText ?? '').trim() || el.value || '';
          if (label) formSubmitNames.push(label.slice(0, 120));
        }
      }
      const directSubmit = (tag === 'button' && (!target.type || target.type === 'submit') && Boolean(form)) || (tag === 'input' && target.type === 'submit');
      const fieldSubmits = tag === 'input' && !activatable && formHasSubmit;
      const fieldHints = [tag, target.getAttribute('type'), target.getAttribute('placeholder'), target.getAttribute('name'), role, target.getAttribute('aria-label')].filter(Boolean).join(' ');
      return { names, idText, submits: directSubmit || fieldSubmits, fieldHints, activatable, formSubmitNames };
    });
    return normalizeTargetInfo(raw);
  } catch { return undefined; }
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
  private async authorize(session: SessionBrowser, page: Page, category: BrowserRiskCategory, target: TargetInfo | undefined, context: AgentToolContext): Promise<'site' | 'user' | undefined> {
    let host = '';
    try { host = new URL(page.url()).hostname; } catch { /* about:blank */ }
    const label = (target?.names[0] ?? '').trim().slice(0, 200);
    if (category === 'pay') {
      throw this.host.error('BROWSER_HANDOFF_REQUIRED', `This step looks like a payment ("${label}"). Payments are completed by the user: call browser_handoff with the reason.`, 409);
    }
    if (category !== 'order' && (isLocalHost(host) || hostMatches(host, sitePatterns(this.settings().allowSites)))) return 'site';
    const answer = await this.browsers.waitForUser(session,
      { id: randomUUID(), kind: 'confirm', category, target: label || category, url: page.url(), expiresAt: new Date(Date.now() + CONFIRM_MS).toISOString() },
      { title: 'Browser', body: `The agent wants to ${category} on ${host || page.url()}: "${label || category}". Open the conversation's browser panel to allow or deny.` },
      CONFIRM_MS, context.signal);
    if (answer.ok) return 'user';
    if (answer.timedOut) throw this.host.error('BROWSER_CONFIRM_TIMEOUT', `Nobody answered the confirmation for "${label || category}" within ${CONFIRM_MS / 1000} s`, 408);
    throw this.host.error('BROWSER_DENIED', `The user declined: ${category} "${label || category}"`, 403);
  }

  private locate(page: Page, ref: string): Locator { return page.getByRef(ref); }

  private async resolved(page: Page, ref: string): Promise<Locator> {
    const locator = this.locate(page, ref);
    const count = await locator.count().catch(() => 0);
    if (!count) throw this.host.error('BROWSER_STALE_REF', `No element ${ref} in the latest snapshot; take a new browser_snapshot`, 409);
    return locator.first();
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

  async run(session: SessionBrowser, tab: Tab, steps: Step[], context: AgentToolContext): Promise<{ results: StepResult[]; stoppedAt?: number }> {
    const results: StepResult[] = [];
    for (const [index, step] of steps.entries()) {
      if (context.signal.aborted) return { results, stoppedAt: index };
      try {
        const authorizedBy = await this.step(session, tab, step, context);
        results.push({ index, action: step.action, ok: true, ...(authorizedBy ? { authorizedBy } : {}) });
        // A newly opened modal dialog freezes the page; stop running further steps so the agent can answer it first.
        if (step.action !== 'dialog' && tab.pendingDialog) break;
      } catch (error) {
        const code = (error as { code?: string }).code;
        const message = error instanceof Error ? error.message.split('\n')[0]!.slice(0, 600) : String(error);
        results.push({ index, action: step.action, ok: false, code: code ?? (/timeout/i.test(message) ? 'BROWSER_TIMEOUT' : 'BROWSER_FAILED'), message });
        return { results, stoppedAt: index };
      }
    }
    return { results };
  }

  private async step(session: SessionBrowser, tab: Tab, step: Step, context: AgentToolContext): Promise<'site' | 'user' | undefined> {
    const { page } = tab;
    const timeout = STEP_TIMEOUT;
    switch (step.action) {
      case 'click': {
        const locator = await this.resolved(page, step.ref!);
        const info = await targetInfo(locator);
        const category = ofClick(info ?? { names: [], idWords: [], submits: false });
        const authorizedBy = category ? await this.authorize(session, page, category, info, context) : undefined;
        // The page may have changed while the user decided: the ref is resolved again.
        const target = authorizedBy === 'user' ? await this.resolved(page, step.ref!) : locator;
        await this.raceDialog(tab, () => target.click({ timeout, ...(step.button ? { button: step.button } : {}), ...(step.clickCount ? { clickCount: step.clickCount } : {}) }));
        return authorizedBy;
      }
      case 'clickAt': {
        const info = await targetInfoAt(page, step.x!, step.y!);
        const category = ofClick(info ?? { names: [], idWords: [], submits: false });
        const authorizedBy = category ? await this.authorize(session, page, category, info, context) : undefined;
        await this.raceDialog(tab, () => page.mouse.click(step.x!, step.y!, { ...(step.button ? { button: step.button } : {}), ...(step.clickCount ? { clickCount: step.clickCount } : {}) }));
        return authorizedBy;
      }
      case 'press': {
        const locator = step.ref ? await this.resolved(page, step.ref) : undefined;
        const isEnter = /(^|\+)Enter$/.test(step.key!) && !/Shift\+Enter$/.test(step.key!);
        const isSpace = step.key === 'Space' || step.key === ' ';
        let authorizedBy: 'site' | 'user' | undefined;
        if (isEnter || isSpace) {
          const target = locator ? await targetInfo(locator) : await focused(page);
          const category = isEnter ? ofEnter(target) : ofSpace(target);
          if (category) authorizedBy = await this.authorize(session, page, category, target, context);
        }
        await this.raceDialog(tab, () => (locator ? locator.press(step.key!, { timeout }) : page.keyboard.press(step.key!)));
        return authorizedBy;
      }
      case 'fill': await (await this.resolved(page, step.ref!)).fill(step.text!, { timeout }); return undefined;
      case 'type': await (await this.resolved(page, step.ref!)).pressSequentially(step.text!, { timeout }); return undefined;
      case 'insertText': {
        if (step.ref) await (await this.resolved(page, step.ref)).focus({ timeout });
        await page.keyboard.insertText(step.text!);
        return undefined;
      }
      case 'select': await (await this.resolved(page, step.ref!)).selectOption(step.values!, { timeout }); return undefined;
      case 'check': await (await this.resolved(page, step.ref!)).setChecked(step.checked ?? true, { timeout }); return undefined;
      case 'hover': await (await this.resolved(page, step.ref!)).hover({ timeout }); return undefined;
      case 'scroll': {
        if (step.scrollTo) {
          if (step.ref) {
            const locator = await this.resolved(page, step.ref);
            await locator.evaluate((el, dir) => { (el as HTMLElement).scrollTop = dir === 'top' ? 0 : (el as HTMLElement).scrollHeight; }, step.scrollTo, { timeout });
          } else {
            await page.evaluate(dir => { window.scrollTo(0, dir === 'top' ? 0 : document.documentElement.scrollHeight); }, step.scrollTo);
          }
          return undefined;
        }
        const dx = step.deltaX ?? 0;
        const dy = step.deltaY ?? (dx === 0 ? 600 : 0);
        if (step.ref) {
          const locator = await this.resolved(page, step.ref);
          await locator.scrollIntoViewIfNeeded({ timeout });
          if (step.deltaX || step.deltaY) { await locator.hover({ timeout }); await page.mouse.wheel(dx, dy); }
        } else {
          await page.mouse.wheel(dx, dy);
        }
        return undefined;
      }
      case 'drag': await (await this.resolved(page, step.ref!)).dragTo(await this.resolved(page, step.to!), { timeout }); return undefined;
      case 'upload': {
        const files = await Promise.all(step.paths!.map(path => projectFile(path, context.projectPath, this.host.error)));
        const locator = await this.resolved(page, step.ref!);
        const isFileInput = await locator.evaluate(el => el.tagName === 'INPUT' && (el as HTMLInputElement).type === 'file').catch(() => false);
        if (isFileInput) {
          await locator.setInputFiles(files, { timeout });
        } else {
          // Many modern UIs wrap a hidden <input type="file"> behind a button: intercept the file chooser triggered by clicking it.
          const [chooser] = await Promise.all([page.waitForEvent('filechooser', { timeout }), locator.click({ timeout })]);
          await chooser.setFiles(files);
        }
        return undefined;
      }
      case 'dialog': {
        const pending = tab.pendingDialog;
        if (!pending) throw this.host.error('BROWSER_NO_DIALOG', 'No browser dialog (alert/confirm/prompt) is currently open on this tab', 409);
        tab.pendingDialog = undefined;
        if (step.accept) await pending.dialog.accept(step.promptText);
        else await pending.dialog.dismiss();
        this.browsers.changed(session);
        return undefined;
      }
      case 'wait':
        if (step.text !== undefined) await page.getByText(step.text).first().waitFor({ state: 'visible', timeout });
        if (step.hidden !== undefined) await page.getByText(step.hidden).first().waitFor({ state: 'hidden', timeout });
        if (step.selector !== undefined) await page.locator(step.selector).first().waitFor({ state: 'visible', timeout });
        if (step.url !== undefined) await page.waitForURL(url => url.href.includes(step.url!), { timeout });
        if (step.loadState !== undefined) await page.waitForLoadState(step.loadState, { timeout });
        if (step.ms !== undefined) await page.waitForTimeout(step.ms);
        return undefined;
      case 'back': await this.raceDialog(tab, async () => { await page.goBack({ timeout, waitUntil: 'domcontentloaded' }); }); return undefined;
      case 'forward': await this.raceDialog(tab, async () => { await page.goForward({ timeout, waitUntil: 'domcontentloaded' }); }); return undefined;
      case 'reload': await this.raceDialog(tab, async () => { await page.reload({ timeout, waitUntil: 'domcontentloaded' }); }); return undefined;
    }
  }
}
