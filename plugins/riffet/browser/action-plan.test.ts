import type { AgentToolContext, PluginHost } from '@riffet/plugin-api';
import { describe, expect, it, vi } from 'vitest';
import { loadSteps, MAX_STEPS, StepRunner } from './act.js';
import type { Browsers, SessionBrowser, Tab } from './browsers.js';

const error: PluginHost['error'] = (code, message) => Object.assign(new Error(message), { code });
const host = { error, settings: () => ({}) } as unknown as PluginHost;
const context = { sessionId: 's', callId: 'c', signal: new AbortController().signal } satisfies AgentToolContext;
const url = () => 'https://example.test/page';

describe('browser_act', () => {
  it('binds fresh inputs and keeps successful flows within the session, origin and profile', async () => {
    const session = {} as SessionBrowser;
    const fill = vi.fn();
    const field = { fill, dispose: async () => {} };
    const label = () => ({ elementHandle: async () => field });
    const tab = { page: { url, isClosed: () => false, getByLabel: label }, isolated: false } as unknown as Tab;
    const load = (args: Record<string, unknown>) => loadSteps(args, session, error, tab);
    const save = { saveAs: 'find', steps: [{ action: 'fill', target: { label: 'Search' }, input: 'q' }], inputs: { q: 'first' } };
    const replay = { flow: 'find', inputs: { q: 'second' } };
    const runner = new StepRunner({} as Browsers, host);
    expect(() => load({ ...save, steps: [{ action: 'fill', target: { label: 'Search' }, text: 'private' }], inputs: {} })).toThrow();
    fill.mockRejectedValueOnce(new Error('detached'));
    expect((await runner.run(session, tab, load(save), context)).stoppedAt).toBe(0);
    expect(() => load(replay)).toThrow();
    await runner.run(session, tab, load(save), context);
    expect(() => load({ flow: 'find' })).toThrow();
    await runner.run(session, tab, load(replay), context);
    expect(fill.mock.calls.map(call => call[0])).toEqual(['first', 'first', 'second']);
    expect(() => loadSteps(replay, {} as SessionBrowser, error, tab)).toThrow();
    expect(() => loadSteps(replay, session, error, { ...tab, isolated: true })).toThrow();
    expect(() => loadSteps(replay, session, error, { page: { url: () => 'https://other.test' } } as Tab)).toThrow();
  });

  it('checks the total action count before dispatch and stops on a handoff during iteration', async () => {
    const session = {} as SessionBrowser;
    const first = vi.fn(async () => {
      session.pending = { kind: 'handoff', reason: 'login', url: url(), id: 'h', expiresAt: '' };
    });
    const second = vi.fn();
    const dispose = vi.fn(async () => {});
    const matches = { count: () => 2, nth: (i: number) => ({ elementHandle: async () => ({ hover: i ? second : first, dispose }) }) };
    const tab = { page: { getByRole: () => matches, getByText: () => ({ isVisible: () => false }) } } as unknown as Tab;
    const runner = new StepRunner({} as Browsers, host);
    const load = (each: number) => loadSteps({ steps: [
      { action: 'reload', ifVisible: { text: 'offline' } },
      { action: 'hover', target: { role: 'link' }, each },
    ] }, session, error, tab);
    expect(() => load(MAX_STEPS)).toThrow();
    const result = await runner.run(session, tab, load(2), context);
    expect(result.stoppedAt).toBe(1);
    expect(result.results.at(-1)).toMatchObject({ code: 'BROWSER_HANDOFF_PENDING', match: 1 });
    expect(first).toHaveBeenCalledOnce();
    expect(second).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledTimes(2);
  });

  it('stops a saved input if focusing the field navigates away', async () => {
    let current = url();
    const session = {} as SessionBrowser;
    const insertText = vi.fn();
    const field = { focus: async () => { current = 'https://other.test/'; }, dispose: async () => {} };
    const tab = { page: {
      url: () => current, getByLabel: () => ({ elementHandle: async () => field }), keyboard: { insertText },
    } } as unknown as Tab;
    const plan = loadSteps({ saveAs: 'find', inputs: { q: 'example' }, steps: [
      { action: 'insertText', target: { label: 'Search' }, input: 'q' },
    ] }, session, error, tab);
    const result = await new StepRunner({} as Browsers, host).run(session, tab, plan, context);
    expect(result.results[0]?.code).toBe('BROWSER_ORIGIN_CHANGED');
    expect(insertText).not.toHaveBeenCalled();
  });

  it.each([
    { action: 'clickAt', x: 20, y: 30 },
    { action: 'press', key: 'Enter' },
    { action: 'click', target: { role: 'button', name: 'Delete' } },
  ])('refuses a changed target after $action approval', async step => {
    const session = {} as SessionBrowser;
    const click = vi.fn();
    const target = { url: url(), names: ['Delete'], idText: '', activatable: true, formSubmitNames: [], destination: '/a' };
    const element = { evaluate: async () => ({ ...target }), click, dispose: async () => {} };
    const tab = { page: {
      url: () => 'http://localhost/', evaluateHandle: async () => element, getByRole: () => ({ elementHandle: async () => element }),
      mouse: { click }, keyboard: { press: click },
    }, dialogListeners: new Set() } as unknown as Tab;
    const waitForUser = vi.fn(async () => { target.destination = '/b'; return { ok: true }; });
    const runner = new StepRunner({ waitForUser } as unknown as Browsers, host);
    const result = await runner.run(session, tab, loadSteps({ steps: [step] }, session, error, tab), context);
    expect(waitForUser).toHaveBeenCalledOnce();
    expect(result.results[0]).toMatchObject({ ok: false, code: 'BROWSER_STALE_REF' });
    expect(click).not.toHaveBeenCalled();
  });
});
