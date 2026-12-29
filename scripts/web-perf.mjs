#!/usr/bin/env node
// Web performance checks (docs/guide/web-performance.md §3). Drives a headless Chrome over CDP against
// a production build of the web client and an isolated server; never the dev server (React's dev build
// is several times slower and renders twice) and never the server you use.
//
//   node scripts/web-perf.mjs seed <dir> [--server http://127.0.0.1:4417] [--sessions 3000]
//       Stress data (scripts/perf-seed.mjs): a 260-turn session, 700-line edits, 6,000-line outputs,
//       screenshots and <sessions> short sessions over 4 git projects, imported into the server.
//   node scripts/web-perf.mjs stream <dir> [--turns 20] [--every 500]
//       Appends turns to the seeded 「进行中」 session so the server streams it as a turn in progress.
//   node scripts/web-perf.mjs run [scenario ...] [--mobile] [--cpu 4] [--profile] [--trace] [--url …] [--cdp …]
//       Runs the scenarios (all when none named) and prints one line per step: frames, dropped frames,
//       worst frame, long animation frames and their blocking time, the slowest input-to-paint, layout
//       shift. --profile adds the hottest functions by self time. --mobile emulates a 390×844 touch
//       phone; --cpu slows the CPU by that factor (4 approximates a mid-range phone).
//       `streamingLong [--turns 260] [--stream 24]` tops the 「进行中」 session up to that many turns before streaming.
//   node scripts/web-perf.mjs build <dir> [--minify]   production build into <dir>/public (unminified unless --minify)
//   node scripts/web-perf.mjs preview <dir> [--port 5273] [--server http://127.0.0.1:4417]
//   node scripts/web-perf.mjs list
//
// Set-up (ports chosen so they do not collide with `pnpm dev`):
//   CLAUDE_CONFIG_DIR=<dir>/claude RIFFET_ENV_KEEP=CLAUDE_CONFIG_DIR npx tsx apps/server/src/cli.ts serve --dev \
//     --state-dir <dir>/state --port 4417 --no-auth --no-mdns
//   node scripts/web-perf.mjs build <dir> && node scripts/web-perf.mjs preview <dir>
//   "Google Chrome" --headless=new --remote-debugging-port=9577 --remote-debugging-address=127.0.0.1 \
//     --user-data-dir=<dir>/chrome --window-size=1440,900
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendTurns, seed } from './perf-seed.mjs';

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const at = argv.indexOf(`--${name}`);
  if (at < 0) return fallback;
  const value = argv[at + 1];
  return value === undefined || value.startsWith('--') ? true : value;
};
const booleanFlags = new Set(['--mobile', '--profile', '--alloc', '--minify', '--trace', '--check']);
const positional = argv.filter((value, index) => !value.startsWith('--') && !(index > 0 && argv[index - 1].startsWith('--') && !booleanFlags.has(argv[index - 1])));
const [command, ...names] = positional;

// ---- CDP ----------------------------------------------------------------------------------------

async function connect(cdp) {
  const targets = await (await fetch(`${cdp}/json`)).json();
  let target = targets.find(t => t.type === 'page');
  if (!target) target = await (await fetch(`${cdp}/json/new?about:blank`, { method: 'PUT' })).json();
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((ok, fail) => { socket.onopen = ok; socket.onerror = fail; });
  let id = 0;
  const pending = new Map();
  const listeners = new Map();
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.id && pending.has(message.id)) {
      const { ok, fail } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) fail(new Error(`${message.error.message} ${message.error.data ?? ''}`)); else ok(message.result);
    } else if (message.method) for (const listener of listeners.get(message.method) ?? []) listener(message.params);
  };
  const send = (method, params = {}) => new Promise((ok, fail) => { pending.set(++id, { ok, fail }); socket.send(JSON.stringify({ id, method, params })); });
  const on = (method, listener) => {
    const handlers = listeners.get(method) ?? new Set();
    handlers.add(listener);
    listeners.set(method, handlers);
    return () => handlers.delete(listener);
  };
  const once = method => new Promise(ok => {
    const unsubscribe = on(method, params => { unsubscribe(); ok(params); });
  });
  socket.onclose = () => {
    for (const { fail } of pending.values()) fail(new Error('Chrome DevTools connection closed'));
    pending.clear();
  };
  return { send, on, once, close: () => socket.close() };
}

// Collects long animation frames, slow interactions, layout shifts and frame intervals in the page.
const PROBE = `(() => {
  if (window !== top || window.__perf) return;
  const perf = window.__perf = { loaf: [], events: [], shifts: 0, shiftSources: [], frames: [], recording: true };
  const observers = new Map();
  const observe = (type, options, each) => {
    try {
      if (!PerformanceObserver.supportedEntryTypes.includes(type)) return;
      const observer = new PerformanceObserver(list => list.getEntries().forEach(each));
      observer.observe({ type, ...options });
      observers.set(type, { observer, each });
    } catch {}
  };
  observe('long-animation-frame', { buffered: true }, entry => perf.recording && perf.loaf.push({
    duration: entry.duration, blocking: entry.blockingDuration, render: entry.renderStart ? entry.startTime + entry.duration - entry.renderStart : 0,
    style: entry.styleAndLayoutStart ? entry.startTime + entry.duration - entry.styleAndLayoutStart : 0,
    scripts: entry.scripts.map(s => ({ fn: s.sourceFunctionName, src: (s.sourceURL || '').split('/').pop(), at: s.sourceCharPosition, invoker: s.invoker, duration: s.duration, layout: s.forcedStyleAndLayoutDuration })),
  }));
  observe('event', { durationThreshold: 16, buffered: true }, entry => perf.recording && perf.events.push({ name: entry.name, duration: entry.duration, target: entry.target?.getAttribute?.('aria-label') || entry.target?.tagName }));
  observe('layout-shift', { buffered: true }, entry => {
    if (!perf.recording || entry.hadRecentInput) return;
    perf.shifts += entry.value;
    if (entry.value > 0.02) perf.shiftSources.push({ value: entry.value, sources: entry.sources.map(s => ({ node: s.node?.dataset?.rowKey || s.node?.getAttribute?.('aria-label') || s.node?.className?.toString?.().slice(0, 48) || s.node?.nodeName, dy: Math.round(s.currentRect.top - s.previousRect.top), dh: Math.round(s.currentRect.height - s.previousRect.height) })) });
  });
  let last = 0;
  let raf = 0;
  const tick = now => { if (last) perf.frames.push(now - last); last = now; raf = requestAnimationFrame(tick); };
  const keydowns = () => performance.eventCounts?.get('keydown') ?? 0;
  let initialKeys = 0;
  perf.start = (countFrames = true) => {
    initialKeys = keydowns();
    for (const { observer } of observers.values()) observer.takeRecords();
    perf.loaf = []; perf.events = []; perf.shifts = 0; perf.shiftSources = []; perf.frames = []; perf.recording = true;
    cancelAnimationFrame(raf); last = 0;
    if (countFrames) raf = requestAnimationFrame(tick);
  };
  perf.stop = () => { cancelAnimationFrame(raf); for (const { observer, each } of observers.values()) observer.takeRecords().forEach(each); perf.recording = false; return { keydowns: keydowns() - initialKeys, observed: [...observers.keys()], loaf: perf.loaf, events: perf.events, shifts: perf.shifts, shiftSources: perf.shiftSources.sort((a, b) => b.value - a.value).slice(0, 3), frames: perf.frames, elements: document.getElementsByTagName('*').length }; };
  perf.start();
})()`;

async function browser({ cdp, url, mobile, cpu }) {
  const page = await connect(cdp);
  const { send } = page;
  await send('Page.enable');
  await send('Page.bringToFront');
  await send('Runtime.enable');
  await send('Performance.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', { source: PROBE });
  // A rebuilt client must not come from the previous build's service-worker cache.
  await send('Network.enable');
  await send('Network.setBypassServiceWorker', { bypass: true });
  await send('Network.setCacheDisabled', { cacheDisabled: false });
  const network = observeNetwork(page);
  if (mobile) {
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
    await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1' });
  } else {
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false });
  }
  await send('Emulation.setCPUThrottlingRate', { rate: Number(cpu ?? 1) });
  const evaluate = async (expression, { awaitPromise = true, userGesture = false } = {}) => {
    const result = await send('Runtime.evaluate', { expression, awaitPromise, userGesture, returnByValue: true });
    if (result.exceptionDetails) throw new Error(`${expression.slice(0, 120)}: ${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`);
    return result.result.value;
  };
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const waitFor = async (expression, timeout = 15_000) => {
    const until = Date.now() + timeout;
    while (Date.now() < until) { if (await evaluate(expression).catch(() => false)) return; await sleep(100); }
    throw new Error(`timed out waiting for ${expression}`);
  };
  /** Center of the first element matching a CSS selector, or whose accessible text includes `text`. */
  const locate = async target => evaluate(`(() => {
    const target = ${JSON.stringify(target)};
    const visible = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < innerHeight; };
    let el = null;
    try { const all = [...document.querySelectorAll(target)]; el = all.find(visible) ?? all.find(e => e.getClientRects().length); } catch {}
    if (!el) el = [...document.querySelectorAll('button,a,[role=button],[role=tab],[role=menuitem],[role=option],[role=treeitem],[role=radio],[role=switch],li,label')]
      .find(e => visible(e) && ((e.getAttribute('aria-label') || '').includes(target) || (e.textContent || '').trim().startsWith(target)));
    if (!el) return null;
    el.scrollIntoView({ block: 'nearest' });
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  const click = async target => {
    const at = await locate(target);
    if (!at) throw new Error(`no element for ${target}`);
    if (mobile) {
      await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] });
      await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } else {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...at, button: 'left', clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at, button: 'left', clickCount: 1 });
    }
  };
  const key = async (key, code = key, modifiers = 0, text) => {
    await send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key, code, modifiers, text, windowsVirtualKeyCode: { Enter: 13, Escape: 27, Backspace: 8, ArrowDown: 40, ArrowUp: 38 }[key] ?? 0 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, modifiers });
  };
  const type = async (text, gap = 30) => {
    for (const char of text) {
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key: char, text: char, unmodifiedText: char });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: char });
      await sleep(gap);
    }
  };
  /** A scroll gesture over the element: `distance` px down (negative is up) at `speed` px/s. */
  const scroll = async (target, distance, speed, repeat = 1) => {
    const at = await locate(target);
    if (!at) throw new Error(`no scroll target ${target}`);
    if (!mobile) return send('Input.synthesizeScrollGesture', { ...at, yDistance: -distance, speed, repeatCount: repeat, repeatDelayMs: 50, gestureSourceType: 'mouse' });
    // Some headless builds deliver only touchstart/touchend for a synthesized gesture.
    // Divide the requested travel into swipes that fit inside the visible scroller.
    const [top, bottom] = await evaluate(`(() => {
      const rect = document.querySelector(${JSON.stringify(target)}).getBoundingClientRect();
      return [Math.max(0, rect.top), Math.min(innerHeight, rect.bottom)];
    })()`);
    if (bottom <= top) throw new Error(`no visible scroll area for ${target}`);
    const strokes = Math.ceil(Math.abs(distance) / ((bottom - top) * 0.8));
    const dy = -distance / strokes;
    const start = (top + bottom - dy) / 2;
    const duration = Math.abs(dy) * 1000 / speed;
    const steps = Math.max(2, Math.ceil(duration / (1000 / 60)));
    const touch = (type, y) => send('Input.dispatchTouchEvent', { type, touchPoints: y === undefined ? [] : [{ x: at.x, y }] });
    for (let pass = 0; pass <= repeat; pass++) {
      if (pass) await sleep(50);
      for (let stroke = 0; stroke < strokes; stroke++) {
        await touch('touchStart', start);
        const began = performance.now();
        try {
          for (let i = 1; i <= steps; i++) {
            const wait = began + duration * i / steps - performance.now();
            if (wait > 0) await sleep(wait);
            await touch('touchMove', start + dy * i / steps);
          }
          // End at rest so momentum from a lift cannot change the next stroke's pace.
          await sleep(120);
        } finally { await touch('touchEnd'); }
      }
    }
  };
  const goto = async path => {
    const loaded = page.once('Page.loadEventFired');
    await send('Page.navigate', { url: new URL(path, url).href });
    await loaded;
  };
  const reload = async () => {
    const loaded = page.once('Page.loadEventFired');
    await send('Page.reload');
    await loaded;
  };
  return { ...page, evaluate, waitFor, sleep, click, key, type, scroll, goto, reload, locate, mobile, network };
}

// ---- measuring ----------------------------------------------------------------------------------

function observeNetwork(page) {
  const requests = new Map();
  const listSockets = new Set();
  let counts;
  page.on('Network.requestWillBeSent', ({ requestId, request, redirectResponse }) => {
    if (!counts || !/^https?:/.test(request.url)) return;
    const redirected = requests.get(requestId);
    if (redirectResponse && redirected) redirected.bytes = redirectResponse.encodedDataLength;
    const path = new URL(request.url).pathname;
    const endpoint = path === '/api/terminals' ? 'terminals' : /^\/api\/sessions\/[^/]+\/calls$/.test(path) ? 'calls' : 'other';
    const item = { endpoint, bytes: 0 };
    counts.http.push(item);
    requests.set(requestId, item);
  });
  page.on('Network.responseReceived', ({ requestId, response }) => {
    const request = requests.get(requestId);
    if (request) request.bytes = response.encodedDataLength;
  });
  page.on('Network.dataReceived', ({ requestId, encodedDataLength }) => {
    const request = requests.get(requestId);
    if (request) request.bytes += encodedDataLength;
  });
  page.on('Network.loadingFinished', ({ requestId, encodedDataLength }) => {
    const request = requests.get(requestId);
    if (request) request.bytes = encodedDataLength;
    requests.delete(requestId);
  });
  page.on('Network.loadingFailed', ({ requestId }) => requests.delete(requestId));
  page.on('Network.webSocketCreated', ({ requestId, url }) => {
    if (new URL(url).pathname === '/api/lists/stream') listSockets.add(requestId);
  });
  page.on('Network.webSocketClosed', ({ requestId }) => listSockets.delete(requestId));
  page.on('Network.webSocketFrameReceived', ({ requestId, response }) => {
    if (counts && listSockets.has(requestId) && response.opcode === 1 && response.payloadData.includes('"event":"changed"')) counts.changed++;
  });
  page.on('Network.eventSourceMessageReceived', ({ eventName }) => {
    if (counts && eventName === 'changed') counts.changed++;
  });
  return {
    start() { counts = { http: [], changed: 0 }; },
    stop() {
      const { http, changed } = counts;
      counts = undefined;
      requests.clear();
      const summarize = items => ({ requests: items.length, responseBytes: items.reduce((bytes, item) => bytes + item.bytes, 0) });
      return { ...summarize(http), terminals: summarize(http.filter(item => item.endpoint === 'terminals')), calls: summarize(http.filter(item => item.endpoint === 'calls')), listChanges: changed };
    },
  };
}

const renderEvents = ['UpdateLayoutTree', 'PrePaint', 'Layerize', 'Commit', 'Paint'];

async function startTrace(page) {
  const events = [];
  const unsubscribe = page.on('Tracing.dataCollected', ({ value }) => {
    for (const event of value) {
      if ((event.ph === 'X' && renderEvents.includes(event.name)) || event.name === 'TimeStamp') events.push(event);
    }
  });
  try {
    await page.send('Tracing.start', {
      traceConfig: { includedCategories: ['devtools.timeline', 'disabled-by-default-devtools.timeline'] },
    });
  } catch (error) {
    unsubscribe();
    throw error;
  }
  const mark = name => page.evaluate(`console.timeStamp(${JSON.stringify(`riffet-perf-${name}`)})`);
  const stop = async () => {
    const complete = page.once('Tracing.tracingComplete');
    try {
      await page.send('Tracing.end');
      const { dataLossOccurred } = await complete;
      if (dataLossOccurred) throw new Error('Chrome Trace buffer exhausted; shorten the scenario');
    } finally {
      unsubscribe();
    }
    const marker = name => events.find(event => event.name === 'TimeStamp' && event.args?.data?.message === `riffet-perf-${name}`);
    const start = marker('start');
    const end = marker('end');
    if (!start || !end) throw new Error('Chrome Trace is missing the observation window');
    const threads = new Set([`${start.pid}:${start.tid}`, `${end.pid}:${end.tid}`]);
    const phases = Object.fromEntries(renderEvents.map(name => [name, { count: 0, ms: 0 }]));
    const intervals = [];
    for (const { pid, tid, name, ts, dur } of events) {
      if (!phases[name] || !threads.has(`${pid}:${tid}`) || !(ts >= start.ts && ts < end.ts)) continue;
      const bounded = Math.min(dur, end.ts - ts);
      phases[name].count++;
      phases[name].ms += bounded / 1000;
      intervals.push([ts, ts + bounded]);
    }
    let rendering = 0;
    let right = start.ts;
    for (const [from, to] of intervals.sort((a, b) => a[0] - b[0])) {
      // Paint can nest in other slices. Count overlapping work only once in the total.
      rendering += Math.max(0, to - Math.max(from, right));
      right = Math.max(right, to);
    }
    return { phases, renderingMs: rendering / 1000, renderingPct: rendering / (end.ts - start.ts) * 100 };
  };
  return { mark, stop };
}

const counters = ['Nodes', 'Documents', 'Frames', 'JSEventListeners', 'JSHeapUsedSize'];
async function memory(page) {
  const read = async () => {
    const { metrics } = await page.send('Performance.getMetrics');
    return Object.fromEntries(metrics.filter(({ name }) => counters.includes(name)).map(({ name, value }) => [name, value]));
  };
  const before = await read();
  await page.send('HeapProfiler.collectGarbage');
  const after = await read();
  const storage = await page.evaluate(`Object.entries(localStorage).reduce((bytes, [key, value]) => bytes + 2 * (key.length + value.length), 0)`);
  return { before, after, storage };
}

function printMemory({ before, after, storage }) {
  console.log(`    Full GC ${counters.map(name => `${name} ${before[name] ?? 'n/a'}→${after[name] ?? 'n/a'}`).join(' | ')} | localStorage ${storage} B`);
}

const quantile = (values, q) => { const sorted = [...values].sort((a, b) => a - b); return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0; };

const CHECK_METRICS = new Map([
  ['streaming', 'long-animation-frame'], ['streamingLong', 'long-animation-frame'],
  ['streamingComposer', 'event'], ['composer', 'event'], ['palette', 'event'],
]);

function checkMeasurement(metric, result) {
  if (!result.observed.includes(metric)) throw new Error(`no ${metric} observer`);
  if (metric === 'long-animation-frame') {
    if (!result.frames.length) throw new Error('no animation frame samples');
    if (result.loaf.length) throw new Error(`${result.loaf.length} long animation frames (budget: 0)`);
  } else {
    // Fast key events below Event Timing's reporting threshold still increment eventCounts.
    if (!(result.keydowns > 0) || result.events.some(event => !Number.isFinite(event.duration))) {
      throw new Error('no valid keyboard timing');
    }
    const worst = Math.max(0, ...result.events.map(event => event.duration));
    if (worst > 100) throw new Error(`slowest input ${worst} ms (budget: 100 ms)`);
  }
}

async function measure(page, label, action, { profile, alloc, trace, check, settle = 600, fresh = false, countFrames = true } = {}) {
  // A navigation measures from the new document's start, which records on its own.
  if (!fresh) await page.evaluate(`window.__perf.start(${countFrames})`);
  const traceRun = trace ? await startTrace(page) : undefined;
  if (alloc) { await page.send('HeapProfiler.enable'); await page.send('HeapProfiler.startSampling', { samplingInterval: 16384 }); }
  if (profile) { await page.send('Profiler.enable'); await page.send('Profiler.setSamplingInterval', { interval: 250 }); await page.send('Profiler.start'); }
  await traceRun?.mark('start');
  const started = Date.now();
  page.network.start();
  try {
    await action();
    if (fresh) console.log(`    ${label} ready in ${Date.now() - started}ms`);
    await page.sleep(settle);
  } catch (error) {
    if (profile) await page.send('Profiler.stop').catch(() => {});
    if (alloc) await page.send('HeapProfiler.stopSampling').catch(() => {});
    if (traceRun) await traceRun.stop().catch(() => {});
    page.network.stop();
    await page.evaluate('window.__perf.stop()').catch(() => {});
    throw error;
  }
  const elapsed = Date.now() - started;
  const network = page.network.stop();
  await traceRun?.mark('end');
  const cpu = profile ? (await page.send('Profiler.stop')).profile : null;
  const allocations = alloc ? (await page.send('HeapProfiler.stopSampling')).profile : null;
  const result = await page.evaluate('window.__perf.stop()');
  const rendering = await traceRun?.stop();
  // Garbage collection stays outside the observation window.
  const footprint = await memory(page);
  const frames = result.frames;
  const loaf = result.loaf;
  const blocking = loaf.reduce((sum, f) => sum + f.blocking, 0);
  const worst = loaf.reduce((max, f) => f.duration > (max?.duration ?? 0) ? f : max, null);
  const inp = result.events.reduce((max, e) => e.duration > (max?.duration ?? 0) ? e : max, null);
  const line = [
    label.padEnd(30),
    `${elapsed}ms`.padStart(7),
    ...(countFrames ? [
      `frames ${frames.length}`.padEnd(11),
      `>33ms ${frames.filter(f => f > 33.4).length}`.padEnd(9),
      `p95 ${quantile(frames, 0.95).toFixed(0)}`.padEnd(7),
      `max ${Math.max(0, ...frames).toFixed(0)}`.padEnd(8),
    ] : ['rAF probe off']),
    `LoAF ${loaf.length}/${blocking.toFixed(0)}ms`.padEnd(15),
    `INP ${inp ? `${inp.duration}ms ${inp.name}` : '-'}`.padEnd(22),
    `CLS ${result.shifts.toFixed(3)}`,
    `elements ${result.elements}`,
  ].join(' ');
  console.log(line);
  printMemory(footprint);
  console.log(`    HTTP ${network.requests} requests (${(network.requests / (elapsed / 1000)).toFixed(2)}/s) / ${network.responseBytes} B received | terminals ${network.terminals.requests}/${network.terminals.responseBytes} B | calls ${network.calls.requests}/${network.calls.responseBytes} B | list changed ${network.listChanges}`);
  if (rendering) console.log(`    Chrome Trace ${rendering.renderingMs.toFixed(2)}ms (${rendering.renderingPct.toFixed(2)}%) | ${Object.entries(rendering.phases).map(([name, stats]) => `${name} ${stats.count}/${stats.ms.toFixed(2)}ms`).join(' | ')}`);
  if (worst && worst.duration > 50) {
    const scripts = [...worst.scripts].sort((a, b) => b.duration - a.duration).slice(0, 3)
      .map(s => `${s.invoker} → ${s.fn || '?'}@${s.src}:${s.at} ${s.duration.toFixed(0)}ms${s.layout ? ` (forced layout ${s.layout.toFixed(0)}ms)` : ''}`);
    console.log(`    worst frame ${worst.duration.toFixed(0)}ms (style+layout ${worst.style.toFixed(0)}ms): ${scripts.join(' | ') || 'no script'}`);
  }
  if (result.shifts > 0.1) for (const shift of result.shiftSources) console.log(`    shift ${shift.value.toFixed(3)}: ${shift.sources.map(s => `${s.node} dy ${s.dy} dh ${s.dh}`).join(' | ')}`);
  if (allocations) console.log(allocators(allocations).map(row => `    ${row}`).join('\n'));
  if (cpu) console.log(hottest(cpu).map(row => `    ${row}`).join('\n'));
  if (check) {
    try { checkMeasurement(check, result); }
    catch (error) {
      console.error(`    FAIL ${label}: ${error.message}`);
      process.exitCode = 1;
    }
  }
  return { label, elapsed, frames, loaf, events: result.events };
}

/**
 * The functions with the most self time in a CPU profile, including native (program) samples, then
 * the app's own functions by inclusive time.
 */
function hottest(profile, limit = 12) {
  const deltas = profile.timeDeltas;
  const byId = new Map(profile.nodes.map(node => [node.id, node]));
  const time = new Map();
  profile.samples.forEach((id, index) => time.set(id, (time.get(id) ?? 0) + Math.max(0, deltas[index] ?? 0)));
  const key = ({ callFrame }) => `${callFrame.functionName || '(anonymous)'} ${callFrame.url.split('/').pop()}:${callFrame.lineNumber + 1}`;
  const self = new Map();
  let total = 0;
  let program = 0;
  for (const [id, micros] of time) {
    const node = byId.get(id);
    if (['(idle)', '(root)'].includes(node.callFrame.functionName)) continue;
    if (node.callFrame.functionName === '(program)') program += micros;
    total += micros;
    self.set(key(node), (self.get(key(node)) ?? 0) + micros);
  }
  // Inclusive time of app functions: each sample counts once per distinct function on its stack.
  const parent = new Map();
  for (const node of profile.nodes) for (const child of node.children ?? []) parent.set(child, node.id);
  const inclusive = new Map();
  const app = node => /\/assets\/(?!react-)/.test(node.callFrame.url) && node.callFrame.functionName;
  for (const [id, micros] of time) {
    const seen = new Set();
    for (let at = id; at !== undefined; at = parent.get(at)) {
      const node = byId.get(at);
      if (!app(node) || seen.has(key(node))) continue;
      seen.add(key(node));
      inclusive.set(key(node), (inclusive.get(key(node)) ?? 0) + micros);
    }
  }
  const rows = map => [...map].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([name, micros]) => `${(micros / 1000).toFixed(1).padStart(7)}ms  ${name}`);
  const duration = profile.endTime - profile.startTime;
  return [`busy ${(total / 1000).toFixed(1)}ms (${(100 * total / duration).toFixed(2)}%), (program) ${(program / 1000).toFixed(1)}ms (${(100 * program / duration).toFixed(2)}%)`, 'self:', ...rows(self), 'app functions, inclusive:', ...rows(inclusive)];
}

/** The functions that allocated the most during the step (sampled), by self size. */
function allocators(profile, limit = 14) {
  const self = new Map();
  let total = 0;
  const walk = node => {
    const { callFrame } = node;
    const key = `${callFrame.functionName || '(anonymous)'} ${callFrame.url.split('/').pop()}:${callFrame.lineNumber + 1}`;
    self.set(key, (self.get(key) ?? 0) + node.selfSize);
    total += node.selfSize;
    node.children.forEach(walk);
  };
  walk(profile.head);
  return [`allocated ~${(total / 2 ** 20).toFixed(0)}MB (sampled), by function:`, ...[...self].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([key, bytes]) => `${(bytes / 2 ** 20).toFixed(1).padStart(7)}MB  ${key}`)];
}

// ---- scenarios ----------------------------------------------------------------------------------

/** Finds a seeded session id by title through the server's list. */
const sessionByTitle = (page, title) => page.evaluate(`fetch('/api/sessions').then(r => r.json()).then(list => (list.sessions ?? list).find(s => (s.title || '').startsWith(${JSON.stringify(title)}))?.id)`);
const transcript = '[data-transcript-scroll], [data-testid=transcript], main [class*=overflow-y-auto]';

const searchModifier = async page => (await page.evaluate('/Mac|iPhone|iPad|iPod/i.test(navigator.userAgentData?.platform ?? navigator.platform ?? navigator.userAgent)')) ? 4 : 2;
const typingSample = '性能检查'.repeat(5) + 'check the scroll performance of the list '.slice(0, 40);

const SCENARIOS = {
  async startup(page, opts) {
    await measure(page, 'cold load (/)', async () => {
      await page.goto('/');
      await page.waitFor(`!!document.querySelector('main textarea')${page.mobile ? '' : " && !!document.querySelector('nav [data-sidebar-index] [data-row-trigger]')"}`);
    }, { ...opts, settle: 1500, fresh: true });
    const timing = await page.evaluate(`(() => { const n = performance.getEntriesByType('navigation')[0]; const p = Object.fromEntries(performance.getEntriesByType('paint').map(e => [e.name, e.startTime])); const lcp = performance.getEntriesByType('largest-contentful-paint').at(-1); return { domContentLoaded: Math.round(n.domContentLoadedEventEnd), load: Math.round(n.loadEventEnd), fcp: Math.round(p['first-contentful-paint'] ?? 0), transferKB: Math.round(performance.getEntriesByType('resource').reduce((s, r) => s + r.transferSize, 0) / 1024), scripts: performance.getEntriesByType('resource').filter(r => r.initiatorType === 'script' || r.name.endsWith('.js')).length }; })()`);
    console.log(`    ${JSON.stringify(timing)}`);
  },
  async sidebar(page, opts) {
    await page.goto('/');
    await page.sleep(1500);
    const list = await page.evaluate(`(() => { const el = [...document.querySelectorAll('nav *, aside *')].find(e => e.scrollHeight > e.clientHeight + 200 && getComputedStyle(e).overflowY !== 'visible'); if (!el) return null; el.setAttribute('data-perf-sidebar', ''); return el.scrollHeight; })()`);
    if (!list) return console.log('sidebar: no scrollable list');
    await measure(page, 'sidebar slow scroll', () => page.scroll('[data-perf-sidebar]', 3000, 800), opts);
    await measure(page, 'sidebar fast scroll', () => page.scroll('[data-perf-sidebar]', -6000, 6000, 3), opts);
  },
  async longTranscript(page, opts) {
    const id = await sessionByTitle(page, '转录渲染（超长）');
    await measure(page, 'open 260-turn session', async () => {
      await page.goto(`/c/${id}`);
      await page.waitFor(`document.querySelector('[data-transcript-scroll]')?.innerText.includes('第 260 轮：')`, 30_000);
    }, { ...opts, settle: 1500, fresh: true });
    await markTranscript(page);
    await withJumps(page, 'transcript slow scroll up', () => page.scroll('[data-perf-transcript]', -4000, 1200), opts);
    await withJumps(page, 'transcript fast scroll up', () => page.scroll('[data-perf-transcript]', -20000, 9000, 3), { ...opts, settle: 1200 });
    await withJumps(page, 'transcript fast scroll down', () => page.scroll('[data-perf-transcript]', 30000, 9000, 3), { ...opts, settle: 1200 });
  },
  async bigOutputs(page, opts) {
    const id = await sessionByTitle(page, '大 diff 与长输出');
    await measure(page, 'open big-diff session', async () => {
      await page.goto(`/c/${id}`);
      await page.waitFor(`document.body.innerText.includes('第 6 轮')`, 30_000);
    }, { ...opts, settle: 1500, fresh: true });
    await markTranscript(page);
    await measure(page, 'big-diff scroll', () => page.scroll('[data-perf-transcript]', -8000, 3000), opts);
    await measure(page, 'expand tool rows', async () => {
      for (let i = 0; i < 4; i++) {
        const opened = await page.evaluate(`(() => { const b = [...document.querySelectorAll('[aria-expanded=false]')].find(e => { const r = e.getBoundingClientRect(); return r.top > 60 && r.bottom < innerHeight - 120; }); if (!b) return false; b.setAttribute('data-perf-open', ${i}); return true; })()`);
        if (!opened) break;
        await page.click(`[data-perf-open="${i}"]`);
        await page.sleep(300);
      }
    }, opts);
  },
  async images(page, opts) {
    const id = await sessionByTitle(page, '截图审阅（大量图片）');
    await measure(page, 'open image session', async () => {
      await page.goto(`/c/${id}`);
      await page.waitFor(`document.body.innerText.includes('第 40 轮')`, 30_000);
    }, { ...opts, settle: 1500, fresh: true });
    await markTranscript(page);
    await measure(page, 'image session fast scroll', () => page.scroll('[data-perf-transcript]', -10000, 8000, 2), opts);
    const image = await page.evaluate(`(() => { const img = [...document.querySelectorAll('main img')].find(i => { const r = i.getBoundingClientRect(); return r.top > 60 && r.bottom < innerHeight - 100 && r.width > 20; }); if (!img) return false; img.setAttribute('data-perf-image', ''); return true; })()`);
    if (image) {
      await measure(page, 'open image viewer', () => page.click('[data-perf-image]'), opts);
      await measure(page, 'close image viewer', () => page.key('Escape'), opts);
    }
  },
  async composer(page, opts) {
    const id = await sessionByTitle(page, '转录渲染（超长）');
    await page.goto(`/c/${id}`);
    await page.waitFor(`document.querySelector('[data-transcript-scroll]')?.innerText.includes('第 260 轮：')`, 30_000);
    await page.sleep(800);
    await page.click('textarea');
    await measure(page, 'type 60 chars', () => page.type(typingSample, 25), opts);
    await measure(page, 'type @ mention', () => page.type('@Fix', 60), opts);
    await page.key('Escape');
    await measure(page, 'type / slash', async () => { await page.evaluate(`(() => { const t = document.querySelector('textarea'); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(t, ''); t.dispatchEvent(new Event('input', { bubbles: true })); })()`); await page.type('/', 0); await page.sleep(200); await page.type('mod', 60); }, opts);
    await page.key('Escape');
    if (opts.check) {
      // Event Timing needs trusted input. Dispatch a real paste command with the same payload.
      await page.evaluate(`document.querySelector('textarea').focus(); navigator.clipboard.writeText('log line 0123456789 abcdefghij\\n'.repeat(6500))`, { userGesture: true });
      await measure(page, 'paste 200 KB text', async () => {
        const before = await page.evaluate("document.querySelector('textarea').value.length");
        await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'v', code: 'KeyV', windowsVirtualKeyCode: 86, commands: ['Paste'] });
        await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'v', code: 'KeyV' });
        await page.waitFor(`document.querySelector('textarea').value.length > ${before}`);
      }, opts);
    } else {
      await measure(page, 'paste 200 KB text', () => page.evaluate(`(() => { const t = document.querySelector('textarea'); t.focus(); const data = new DataTransfer(); data.setData('text/plain', 'log line 0123456789 abcdefghij\\n'.repeat(6500)); t.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })); })()`), opts);
    }
  },
  async switching(page, opts) {
    await page.goto('/');
    await page.sleep(1500);
    const sessions = await page.evaluate(`fetch('/api/sessions').then(r => r.json()).then(list => (list.sessions ?? list).slice(0, 8).map(({ id, title }) => ({ id, title })))`);
    await measure(page, 'switch 8 sessions', async () => {
      for (const { id, title } of sessions) {
        if (page.mobile) await page.click('[aria-label="打开侧边栏"], [aria-label="打开导航"]');
        const row = `[data-sidebar-index] > [role="button"][title$=${JSON.stringify(' · ' + title)}]`;
        if (await page.locate(row)) await page.click(row);
        else {
          await page.click('搜索内容');
          await page.waitFor(`document.activeElement?.getAttribute('aria-label') === '搜索会话标题、项目或标签'`);
          await page.type(title, 0);
          await page.waitFor(`[...document.querySelectorAll('[role=option]')].some(row => row.textContent.includes(${JSON.stringify(title)}))`);
          await page.key('Enter');
        }
        await page.waitFor(`location.pathname === ${JSON.stringify('/c/' + id)}`);
        await page.sleep(350);
      }
    }, opts);
    // Pages are reached from the sidebar, as a reader reaches them;「更多」 holds the rest.
    for (const [label, path] of [['open tasks page', ['任务看板']], ['open plugins page', ['插件']], ['open assistant page', ['个人助理']], ['open stats page', ['更多', '数据统计']], ['open automations page', ['更多', '自动化']], ['open extensions page', ['更多', '扩展管理']]]) {
      await measure(page, label, async () => {
        if (page.mobile) { await page.click('[aria-label="打开侧边栏"], [aria-label="打开导航"]').catch(() => {}); await page.sleep(400); }
        for (const step of path) { await page.click(step); await page.sleep(250); }
      }, { ...opts, settle: 1200 });
      await measure(page, `${label.replace('open ', 'scroll ')}`, async () => {
        const found = await page.evaluate(`(() => { const el = [...document.querySelectorAll('main *')].filter(e => e.scrollHeight > e.clientHeight + 100 && /(auto|scroll)/.test(getComputedStyle(e).overflowY)).sort((a, b) => b.clientHeight - a.clientHeight)[0]; document.querySelectorAll('[data-perf-page]').forEach(e => e.removeAttribute('data-perf-page')); el?.setAttribute('data-perf-page', ''); return !!el; })()`);
        if (found) { await page.scroll('[data-perf-page]', 3000, 1500); await page.scroll('[data-perf-page]', -3000, 6000); }
      }, opts);
    }
  },
  async openInApp(page, opts) {
    // Opening a conversation without reloading, as a reader does: search its title and press Enter.
    await page.goto('/');
    await page.sleep(2000);
    for (const [title, last] of [['转录渲染', '第 260 轮'], ['大 diff', '第 6 轮'], ['截图审阅', '第 40 轮'], ['转录渲染', '第 260 轮']]) {
      const id = await sessionByTitle(page, title);
      if (!id) throw new Error(`missing session: ${title}`);
      const path = JSON.stringify('/c/' + id);
      if (await page.evaluate(`location.pathname === ${path}`)) {
        console.log(`    already on ${title}, skipping this navigation`);
        continue;
      }
      await page.key('k', 'KeyK', await searchModifier(page));
      await page.waitFor("document.activeElement?.getAttribute('aria-controls') === 'session-search-results'");
      await page.type(title, 0);
      await page.waitFor(`document.querySelector('#session-search-results [role=option]')?.textContent.includes(${JSON.stringify(title)})`);
      await measure(page, `open「${title}」in app`, async () => {
        await page.key('Enter');
        await page.waitFor(`location.pathname === ${path} && [...document.querySelectorAll('main [data-row-key]')].some(row => row.textContent.includes('${last}：'))`, 30_000);
      }, { ...opts, settle: 1500 });
    }
  },
  async stats(page, opts) {
    await page.goto('/');
    await page.sleep(1500);
    await measure(page, 'open stats page', async () => { await page.click('更多'); await page.sleep(250); await page.click('数据统计'); }, { ...opts, settle: 2000 });
    for (const range of ['7', '30', '90']) {
      const tab = await page.evaluate(`(() => { const b = [...document.querySelectorAll('main button, main [role=tab], main [role=radio]')].find(e => e.textContent.trim().startsWith('${range}')); if (!b) return false; b.setAttribute('data-perf-range', '${range}'); return true; })()`);
      if (tab) await measure(page, `stats range ${range}`, () => page.click(`[data-perf-range="${range}"]`), { ...opts, settle: 1200 });
    }
  },
  async palette(page, opts) {
    await page.goto('/');
    await page.sleep(1500);
    const mod = await searchModifier(page);
    const verifyInput = async (list, value) => {
      if (!opts.check) return;
      await page.waitFor(`document.activeElement?.getAttribute('aria-controls') === ${JSON.stringify(list)} && document.activeElement.value === ${JSON.stringify(value)}`);
    };
    const query = 'Fix flaky';
    await measure(page, 'open command palette', () => page.key('p', 'KeyP', mod | 8), opts);
    await verifyInput('command-palette-list', '');
    await measure(page, 'palette type query', () => page.type(query, 40), opts);
    await verifyInput('command-palette-list', query);
    await measure(page, 'palette arrow to the end', async () => {
      // Backspace on an already empty command query switches to session search.
      for (let i = 0; i < query.length; i++) await page.key('Backspace');
      await page.key('ArrowUp');
      await page.key('ArrowUp');
    }, opts);
    await verifyInput('command-palette-list', '');
    await page.key('Escape');
    await page.sleep(400);
    await measure(page, 'open search', () => page.key('k', 'KeyK', mod), opts);
    await verifyInput('session-search-results', '');
    await measure(page, 'search type title', () => page.type('Fix', 60), opts);
    await verifyInput('session-search-results', 'Fix');
    await page.key('Escape');
  },
  async settings(page, opts) {
    await page.goto('/settings');
    await page.sleep(1500);
    const sections = await page.evaluate(`[...document.querySelectorAll('[role=dialog] nav button, [role=dialog] [role=tab], [role=dialog] nav a')].filter(b => b.getClientRects().length).map((b, i) => { b.setAttribute('data-perf-section', i); return b.textContent.trim(); })`);
    // One line per section: a section that opens slowly or scrolls badly is named.
    const only = flag('section', '');
    for (let i = 0; i < sections.length; i++) {
      if (only && !sections[i].includes(only)) continue;
      await measure(page, `settings · ${sections[i]}`, async () => {
        await page.click(`[data-perf-section="${i}"]`);
        await page.sleep(500);
        const found = await page.evaluate(`(() => { const el = [...document.querySelectorAll('[role=dialog] *')].filter(e => e.scrollHeight > e.clientHeight + 100 && /(auto|scroll)/.test(getComputedStyle(e).overflowY) && !e.closest('nav')).sort((a, b) => b.clientHeight - a.clientHeight)[0]; document.querySelectorAll('[data-perf-pane]').forEach(e => e.removeAttribute('data-perf-pane')); el?.setAttribute('data-perf-pane', ''); return !!el; })()`);
        if (found) await page.scroll('[data-perf-pane]', 2000, 4000);
      }, { ...opts, settle: 300 });
    }
  },
  async streaming(page, opts) {
    const dir = resolve(flag('dir', '/tmp/riffet-web-perf'));
    const manifest = JSON.parse(readFileSync(join(dir, 'seed.json'), 'utf8'));
    const live = manifest.sessions.find(s => s.title.startsWith('进行中'));
    const id = await sessionByTitle(page, '进行中');
    await page.goto(`/c/${id}`);
    await page.sleep(2000);
    await measure(page, 'session receiving 16 turns', () => streamForMeasurement(page, live, 16, opts.check), { ...opts, settle: 2500 });
  },
  async streamingComposer(page, opts) {
    return SCENARIOS.streamingLong(page, opts, true);
  },
  async streamingLong(page, opts, typing = false) {
    // A long session receiving turns: tops the 「进行中」 transcript up to --turns, then streams --stream more.
    const dir = resolve(flag('dir', '/tmp/riffet-web-perf'));
    const manifest = JSON.parse(readFileSync(join(dir, 'seed.json'), 'utf8'));
    const live = manifest.sessions.find(s => s.title.startsWith('进行中'));
    const target = Number(flag('turns', 260));
    const streamed = Number(flag('stream', 24));
    const have = () => (readFileSync(live.file, 'utf8').match(/\.\/gradlew test/g) ?? []).length;
    if (have() < target) await appendTurns(live, target - have(), 0);
    const id = await sessionByTitle(page, '进行中');
    await page.goto(`/c/${id}`);
    await page.sleep(6000);
    if (typing) {
      await page.click('main textarea');
      await page.sleep(300);
      await measure(page, `type at ${have()} turns`, async () => {
        const input = "document.querySelector('main textarea')";
        const before = await page.evaluate(`${input}.value.length`);
        const rows = "Array.from(document.querySelectorAll('main [data-row-key]'), row => row.dataset.rowKey)";
        const keys = await page.evaluate(rows);
        await page.type(typingSample[0], 0);
        const [, changed] = await Promise.all([
          streamForMeasurement(page, live, streamed, true),
          page.type(typingSample.slice(1), 25).then(() => page.evaluate(`
            ${rows}.some(key => !${JSON.stringify(keys)}.includes(key)) && ${input}.value.length === ${before + typingSample.length}`)),
        ]);
        if (!keys.length || !changed) throw new Error('no visible stream update during typing or incomplete input');
      }, opts);
      return;
    }
    await measure(page, `${have()} turns receiving ${streamed}`, () => streamForMeasurement(page, live, streamed, opts.check), { ...opts, settle: 2500 });
  },
  async offline(page, opts) {
    const id = await sessionByTitle(page, '转录渲染（超长）');
    await page.goto(`/c/${id}`);
    await page.sleep(2000);
    await page.send('Network.enable');
    await measure(page, 'offline 20s', async () => {
      await page.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
      await page.sleep(20_000);
    }, opts);
    await measure(page, 'back online', async () => {
      await page.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    }, { ...opts, settle: 4000 });
    await measure(page, 'slow 3G open session', async () => {
      await page.send('Network.emulateNetworkConditions', { offline: false, latency: 400, downloadThroughput: 50_000, uploadThroughput: 20_000 });
      const other = await sessionByTitle(page, '大 diff 与长输出');
      await page.evaluate(`history.pushState(null, '', '/c/${other}'); dispatchEvent(new PopStateEvent('popstate'))`);
    }, { ...opts, settle: 6000 });
    await page.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  },
  async idle(page, opts) {
    const id = await sessionByTitle(page, '转录渲染（超长）');
    await page.goto(`/c/${id}`);
    await page.sleep(3000);
    await observeIdle(page, 'idle on a session', opts);
  },
  async runningAnimations(page, opts) {
    await page.waitFor(`document.visibilityState === 'visible'`);
    const cadence = await page.evaluate(`new Promise(resolve => {
      const intervals = [];
      let last;
      const tick = now => {
        if (last !== undefined) intervals.push(now - last);
        last = now;
        if (intervals.length < 30) requestAnimationFrame(tick); else resolve(intervals);
      };
      requestAnimationFrame(tick);
    })`);
    console.log(`    Chrome rAF cadence before tracing ${(1000 / quantile(cadence, 0.5)).toFixed(1)}Hz (p50 over ${cadence.length} intervals)`);
    const pulseSelector = '.ui-pulse-dot, .animate-pulse-dot';
    await page.goto('/design/components/display');
    await page.waitFor(`!!document.querySelector(${JSON.stringify(pulseSelector)})`);
    const dot = await page.evaluate(`(() => {
      const element = document.querySelector(${JSON.stringify(pulseSelector)});
      const animation = element.getAnimations().find(animation => !(animation instanceof CSSAnimation));
      return { html: element.outerHTML, keyframes: animation?.effect.getKeyframes(), timing: animation?.effect.getTiming() };
    })()`);
    await page.goto('/design/components/feedback');
    await page.waitFor(`!!document.querySelector('.ui-shimmer') && !!document.querySelector('.ui-spinner')`);
    // Use the design page's real controls and bring the dot from Display into the same specimen.
    await page.evaluate(`(() => {
      const shimmer = document.querySelector('.ui-shimmer');
      const dot = ${JSON.stringify(dot)};
      shimmer.insertAdjacentHTML('afterend', dot.html);
      if (dot.keyframes) shimmer.nextElementSibling.animate(dot.keyframes, { ...dot.timing, iterations: Infinity });
      // Placeholder examples are independent of the persistent activity indicators.
      for (const skeleton of document.querySelectorAll('.ui-skeleton')) {
        for (const animation of skeleton.getAnimations({ subtree: true })) animation.pause();
      }
      shimmer.scrollIntoView({ block: 'center', behavior: 'instant' });
    })()`);
    await page.sleep(2500);
    const active = await page.evaluate(`['.ui-shimmer', '.ui-spinner', ${JSON.stringify(pulseSelector)}].map(selector => {
      return [...document.querySelectorAll(selector)].filter(effect => effect.checkVisibility()
        && effect.getBoundingClientRect().bottom > 0 && effect.getBoundingClientRect().top < innerHeight
        && effect.getAnimations({ subtree: true }).some(animation => animation.playState === 'running')).length;
    })`);
    if (active.some(count => !count)) throw new Error(`expected running animations in the viewport; shimmer/spinner/pulse dot ${active.join('/')}`);
    console.log(`    visible running shimmer/spinner/pulse dot ${active.join('/')}`);
    await observeIdle(page, 'visible running animations', opts);
  },
  async terminalActivity(page, opts) {
    // Feed titles to a pane on the isolated server from a separate process during this window.
    await page.goto(flag('path', '/'));
    await page.waitFor(`!!document.querySelector('textarea')`);
    await page.sleep(2500);
    await observeIdle(page, 'terminal title stream', opts);
  },
  async switchReload(page, opts) {
    const seeds = [
      ['转录渲染（超长）', '第 260 轮'], ['大 diff 与长输出', '第 6 轮'], ['截图审阅（大量图片）', '第 40 轮'],
    ];
    const sessions = [];
    for (const [title, last] of seeds) {
      const id = await sessionByTitle(page, title);
      if (!id) throw new Error(`seeded session is missing: ${title}`);
      sessions.push({ id, title, path: `/c/${id}`, last });
    }
    const [anchor] = sessions;
    const ready = ({ path, last }) => page.waitFor(`location.pathname === ${JSON.stringify(path)} && document.querySelector('[data-transcript-scroll]')?.innerText.includes(${JSON.stringify(last)})`, 30_000);
    const switchTo = async session => {
      const tab = `[role="tab"][data-tab-id=${JSON.stringify(session.id)}]`;
      if (await page.locate(tab)) await page.click(tab);
      else {
        if (page.mobile) await page.click('[aria-label="打开侧边栏"], [aria-label="打开导航"]');
        await page.click('搜索内容');
        await page.waitFor(`document.activeElement?.matches('input[aria-controls="session-search-results"]')`);
        await page.send('Input.insertText', { text: session.title });
        const option = `[...document.querySelectorAll('#session-search-results [role=option]')].find(row => row.textContent.includes(${JSON.stringify(session.title)}))?.id`;
        await page.waitFor(option);
        await page.click(`#${await page.evaluate(option)}`);
        await page.waitFor(`!document.querySelector('input[aria-controls="session-search-results"]')`);
      }
      await ready(session);
    };
    await page.goto(anchor.path);
    await ready(anchor);
    await page.sleep(1500);
    console.log('    switch/reload baseline on the 260-turn session');
    printMemory(await memory(page));
    await measure(page, 'switch 18 times in app', async () => {
      for (let cycle = 0; cycle < 6; cycle++) {
        for (const session of [...sessions.slice(1), anchor]) await switchTo(session);
      }
    }, { ...opts, settle: 1500 });
    for (let cycle = 1; cycle <= 4; cycle++) {
      await measure(page, `reload ${cycle}/4 on the anchor`, async () => {
        await page.reload();
        await ready(anchor);
      }, { ...opts, fresh: true, settle: 1500 });
    }
  },
};

function observeIdle(page, label, opts) {
  const seconds = Number(flag('seconds', 10));
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('--seconds must be a positive finite number');
  console.log(`    observing ${label} for ${seconds}s`);
  // A perpetual requestAnimationFrame probe would itself drive BeginMainFrame on an otherwise idle page.
  return measure(page, label, () => page.sleep(seconds * 1000), { ...opts, trace: true, settle: 0, countFrames: false });
}

/**
 * A virtualized list that keeps the reader's place compensates rows mounting above by moving
 * scrollTop, so neither CLS nor scrollTop deltas say what the reader sees (CLS counts the
 * compensation as a shift). This tracks the on-screen movement of a row near the top every frame
 * and counts frames whose movement departs from the recent pace of the gesture: those are jumps.
 */
async function withJumps(page, label, action, opts) {
  await page.evaluate(`(() => {
    const el = document.querySelector('[data-perf-transcript]');
    const { top, bottom } = el.getBoundingClientRect();
    // Compare the same visible row in px/ms so a missed frame alone is not a jump.
    const motion = window.__jumps = [];
    let last, time;
    const loop = now => {
      if (window.__jumps !== motion) return;
      const rows = new Map([...el.querySelectorAll('[data-row-key]')].map(r => [r.dataset.rowKey, r.getBoundingClientRect().top]));
      const visible = y => y > top && y < bottom;
      const key = last && [...rows.keys()].find(k => visible(last.get(k)) && visible(rows.get(k)) && rows.get(k) > top + 80);
      if (key && now > time) motion.push([rows.get(key) - last.get(key), now - time]);
      time = now;
      last = rows;
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  })()`);
  let motion;
  try { await measure(page, label, action, opts); }
  finally { motion = await page.evaluate('(() => { const data = window.__jumps; delete window.__jumps; return data; })()'); }
  const velocity = motion.map(([moved, dt]) => moved / dt);
  const sizes = [];
  let samples = 0;
  for (let i = 3; i < motion.length; i++) {
    const [moved, dt] = motion[i];
    let speed = quantile(velocity.slice(Math.max(0, i - 5), i), 0.5);
    // CDP pauses between repeats. When the median is still zero, compare the first
    // moving frame to the next three, excluding the candidate itself. An isolated
    // jump at rest still has a zero baseline.
    if (!speed && moved && i + 3 < velocity.length) speed = quantile(velocity.slice(i + 1, i + 4), 0.5);
    if (speed && moved) samples++;
    const pace = speed * dt;
    if (Math.abs(moved - pace) > Math.max(32, Math.abs(pace))) sizes.push(Math.round(moved - pace));
  }
  if (!samples) throw new Error('no comparable moving reading rows');
  // Touch events may be coalesced across paints, especially in short flings.
  const metric = page.mobile ? 'touch reading-row pace deviations' : 'visible jumps of the reading row';
  console.log(`    ${metric}: ${sizes.length}${sizes.length ? ` (${sizes.slice(0, 12).join(', ')} px)` : ''}`);
}

async function streamForMeasurement(page, live, turns, check) {
  if (!check) return appendTurns(live, turns, 400);
  if (!Number.isSafeInteger(turns) || turns < 1) throw new Error('expected a positive number of streamed turns');
  const rowKeys = await page.evaluate(`[...document.querySelectorAll('main [data-row-key]')].map(row => row.dataset.rowKey)`);
  if (!rowKeys.length) throw new Error('transcript has no rendered rows before streaming');
  await appendTurns(live, turns, 400);
  const prompt = JSON.stringify(`第 ${turns} 轮：检查一下性能并给出修改。`);
  await page.waitFor(`[...document.querySelectorAll('main [data-row-key]')].some(row =>
    !${JSON.stringify(rowKeys)}.includes(row.dataset.rowKey) && row.textContent.includes(${prompt}))`);
}

async function markTranscript(page) {
  await page.evaluate(`(() => {
    const candidates = [...document.querySelectorAll('main *')].filter(e => e.scrollHeight > e.clientHeight + 400 && /(auto|scroll)/.test(getComputedStyle(e).overflowY));
    const el = candidates.sort((a, b) => b.clientHeight - a.clientHeight)[0];
    el?.setAttribute('data-perf-transcript', '');
    return !!el;
  })()`);
}

// ---- main ---------------------------------------------------------------------------------------

/**
 * A Vite config that wraps the web's own: output in <dir>/public (never dist/, which a running server
 * serves), preview on its own port proxying to the perf server. The runner resolves the base
 * config's imports from the checkout, so the wrapper can stay in the isolated perf directory.
 */
function viteWrapper(dir) {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const folder = resolve(dir);
  mkdirSync(folder, { recursive: true });
  const path = join(folder, 'vite.config.mjs');
  writeFileSync(path, `import base from ${JSON.stringify(join(root, 'apps/web/vite.config.ts'))};
const target = process.env.PERF_BACKEND ?? 'http://127.0.0.1:4417';
const port = Number(process.env.PERF_PORT ?? 5273);
export default async (env) => {
  const config = await (typeof base === 'function' ? base(env) : base);
  const proxy = Object.fromEntries(Object.entries(config.server.proxy).map(([k, v]) => [k, { ...v, target }]));
  return {
    ...config,
    preview: { host: '127.0.0.1', port, strictPort: true, proxy },
    build: { ...config.build, outDir: ${JSON.stringify(join(resolve(dir), 'public'))}, emptyOutDir: true, minify: process.env.PERF_MINIFY !== '0' },
  };
};
`);
  return { root, path };
}

if (command === 'build' || command === 'preview') {
  if (!names[0]) throw new Error(`${command} needs the perf directory`);
  const { root, path } = viteWrapper(names[0]);
  const env = { ...process.env, PERF_MINIFY: flag('minify', false) ? '1' : '0', PERF_PORT: String(flag('port', 5273)), PERF_BACKEND: flag('server', 'http://127.0.0.1:4417') };
  if (command === 'build' && !env.RIFFET_BUILD_INFO_FILE) {
    const info = join(resolve(names[0]), 'build-info.json');
    mkdirSync(resolve(names[0]), { recursive: true });
    writeFileSync(info, execFileSync(process.execPath, [join(root, 'scripts/build-info.mjs'), '--stdout'], { cwd: root }));
    env.RIFFET_BUILD_INFO_FILE = info;
  }
  const result = spawnSync('npx', ['vite', command, '--config', path, '--configLoader', 'runner'], { cwd: root, env, stdio: 'inherit' });
  process.exit(result.status ?? 1);
} else if (command === 'seed') {
  await seed(names[0], flag('server', 'http://127.0.0.1:4417'), { shortSessions: Number(flag('sessions', 3000)) });
} else if (command === 'stream') {
  const manifest = JSON.parse(readFileSync(join(resolve(names[0]), 'seed.json'), 'utf8'));
  await appendTurns(manifest.sessions.find(s => s.title.startsWith('进行中')), Number(flag('turns', 20)), Number(flag('every', 500)));
} else if (command === 'list') {
  console.log(Object.keys(SCENARIOS).join('\n'));
} else if (command === 'run') {
  const opts = { profile: !!flag('profile', false), alloc: !!flag('alloc', false), trace: !!flag('trace', false) };
  const check = argv.includes('--check');
  if (check && names.some(name => !CHECK_METRICS.has(name))) throw new Error(`--check supports only ${[...CHECK_METRICS.keys()].join(', ')}`);
  const page = await browser({ cdp: flag('cdp', 'http://127.0.0.1:9577'), url: flag('url', 'http://127.0.0.1:5273'), mobile: !!flag('mobile', false), cpu: flag('cpu', 1) });
  try {
    // Terminal activity needs an external producer. A run of the built-in scenarios has none.
    const selected = names.length ? names : check ? [...CHECK_METRICS.keys()] : Object.keys(SCENARIOS).filter(name => name !== 'terminalActivity');
    if (selected[0] !== 'startup') {
      await page.goto('/');
      await page.sleep(1000);
    }
    for (const name of selected) {
      try {
        if (!Object.hasOwn(SCENARIOS, name)) throw new Error('unknown scenario');
        await SCENARIOS[name](page, { ...opts, check: check ? CHECK_METRICS.get(name) : undefined });
      } catch (error) {
        console.error(`${name}: ${error.message}`);
        process.exitCode = 1;
      }
    }
  } finally {
    page.close();
  }
} else {
  console.error('usage: web-perf.mjs seed <dir> | build <dir> | preview <dir> | stream <dir> | run [scenario ...] [--mobile] [--cpu N] [--profile] [--alloc] [--trace] [--check] | list');
  process.exit(2);
}
