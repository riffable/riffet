import type { Terminal } from '@xterm/xterm';
import { afterEach, expect, it, vi } from 'vitest';
import { attachSmoothScroll } from './smooth-scroll';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each([-4, -7])('keeps the wheel position after input stops at %s px', (delta) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  vi.stubGlobal('WheelEvent', { DOM_DELTA_LINE: 1, DOM_DELTA_PAGE: 2 });
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 16));
  vi.stubGlobal('cancelAnimationFrame', clearTimeout);

  const host = new EventTarget() as HTMLElement;
  const edge = { style: { display: '' }, setAttribute: vi.fn(), replaceChildren: vi.fn(), remove: vi.fn() };
  const screen = {
    offsetHeight: 100,
    style: { transform: '' },
    ownerDocument: { defaultView: { devicePixelRatio: 1 }, createElement: () => edge },
    after: vi.fn(),
  };
  const buffer = { type: 'normal', viewportY: 20, baseY: 20, getLine: vi.fn() };
  let render: (event: { start: number; end: number }) => void = () => undefined;
  const subscribe = () => ({ dispose() {} });
  const term = {
    rows: 10,
    buffer: { active: buffer, onBufferChange: subscribe },
    modes: { mouseTrackingMode: 'none' },
    element: { querySelector: () => screen },
    onScroll: subscribe,
    onResize: subscribe,
    onRender: (handler: typeof render) => { render = handler; return subscribe(); },
    scrollToLine: (row: number) => {
      buffer.viewportY = row;
      setTimeout(() => render({ start: 0, end: 9 }), 16);
    },
  } as unknown as Terminal;

  const scroll = attachSmoothScroll(term, host);
  const wheel = Object.assign(new Event('wheel', { cancelable: true }), { deltaY: delta, deltaX: 0, deltaMode: 0 });
  host.dispatchEvent(wheel);
  expect(buffer.viewportY).toBe(19);
  expect(screen.style.transform).toBe('');
  vi.advanceTimersByTime(16);
  expect(screen.style.transform).toBe(`translateY(${-10 - delta}px)`);
  expect(buffer.getLine).toHaveBeenCalledWith(29);
  vi.advanceTimersByTime(500);
  expect(buffer.viewportY).toBe(19);
  expect(screen.style.transform).toBe(`translateY(${-10 - delta}px)`);
  scroll.dispose();
  expect(screen.style.transform).toBe('');
  expect(edge.remove).toHaveBeenCalledOnce();
});
