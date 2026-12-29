import type { CDPSession, Page } from 'playwright-core';
import { BROWSER_PLUGIN_BUDGET as budget } from '@contracts';
import { diagnosticText, diagnosticUrl, type MapFrame, type Position } from './diagnostic-data.js';

/** A point-in-time lab reading of buffered entries in the main frame. No observer survives the call. */
export function metrics(page: Page, since = 0, until = Number.MAX_SAFE_INTEGER) {
  return page.evaluate(({ since, until, limit }) => {
    const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    const resources = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
    const paints = Object.fromEntries(performance.getEntriesByType('paint').map(e => [e.name, Math.round(e.startTime)]));
    const observer = new PerformanceObserver(() => {});
    const supported = PerformanceObserver.supportedEntryTypes;
    for (const type of ['largest-contentful-paint', 'layout-shift', 'event', 'longtask']) {
      if (supported.includes(type)) observer.observe({ type, buffered: true, ...(type === 'event' ? { durationThreshold: 16 } : {}) });
    }
    const entries = observer.takeRecords().sort((a, b) => a.startTime - b.startTime);
    observer.disconnect();
    let lcpMs: number | undefined;
    let first = 0, last = 0, cls = 0, score = 0;
    const interactions = new Map<number, number>();
    const longTasks: Array<{ startMs: number; durationMs: number }> = [];
    for (const entry of entries) {
      const start = entry.startTime;
      if (entry.entryType === 'largest-contentful-paint') lcpMs = Math.round(start);
      if (entry.entryType === 'layout-shift') {
        const shift = entry as PerformanceEntry & { hadRecentInput: boolean; value: number };
        if (shift.hadRecentInput) continue;
        // CLS uses the worst five-second window with gaps shorter than one second.
        if (start - last >= 1000 || start - first >= 5000) { score = 0; first = start; }
        last = start;
        score += shift.value;
        cls = Math.max(cls, score);
      }
      if (entry.entryType === 'event') {
        const { interactionId } = entry as PerformanceEntry & { interactionId?: number };
        if (interactionId) interactions.set(interactionId, Math.max(entry.duration, interactions.get(interactionId) ?? 0));
      }
      if (entry.entryType === 'longtask' && performance.timeOrigin + start >= since && performance.timeOrigin + start <= until) {
        longTasks.push({ startMs: Math.round(start), durationMs: Math.round(entry.duration) });
      }
    }
    const latencies = [...interactions.values()].sort((a, b) => b - a);
    return {
      ...(nav ? {
        ttfbMs: Math.round(nav.responseStart - nav.requestStart),
        domContentLoadedMs: Math.round(nav.domContentLoadedEventEnd),
        loadMs: Math.round(nav.loadEventEnd),
        domInteractiveMs: Math.round(nav.domInteractive),
        transferSize: nav.transferSize,
      } : {}),
      paints,
      resourceCount: resources.length,
      resourceTransferBytes: resources.reduce((sum, item) => sum + item.transferSize, 0),
      domNodes: document.getElementsByTagName('*').length,
      timeOrigin: performance.timeOrigin,
      lcpMs, cls: supported.includes('layout-shift') ? cls : undefined,
      // Event Timing is buffered and may omit fast interactions. Do not claim a field INP.
      inpEstimateMs: latencies[Math.floor(latencies.length / 50)],
      observedInteractions: latencies.length,
      longTaskCount: longTasks.length,
      longTasks: longTasks.slice(-limit),
      viewport: {
        width: window.innerWidth, height: window.innerHeight, scrollX: Math.round(window.scrollX), scrollY: Math.round(window.scrollY),
        scrollWidth: document.documentElement.scrollWidth, scrollHeight: document.documentElement.scrollHeight,
      },
    };
  }, { since, until, limit: budget.diagnosticEntries });
}

export async function measureMemory(cdp: CDPSession) {
  const [heap, dom] = await Promise.all([cdp.send('Runtime.getHeapUsage'), cdp.send('Memory.getDOMCounters')]);
  return { heapUsedBytes: heap.usedSize, heapTotalBytes: heap.totalSize, ...dom };
}

export type Memory = Awaited<ReturnType<typeof measureMemory>>;

export function memoryDelta(before: Memory | undefined, after: Memory) {
  if (!before) return;
  return Object.fromEntries((Object.keys(after) as Array<keyof Memory>).map(key => [key, after[key] - before[key]]));
}

async function cpuProfile(cdp: CDPSession) {
  const [{ profile }, memory] = await Promise.all([cdp.send('Profiler.stop'), measureMemory(cdp)]);
  const { samples = [], timeDeltas = [], nodes, startTime, endTime } = profile;
  const frames = new Map(nodes.map(node => [node.id, node.callFrame]));
  const totals = new Map<number, { us: number; firstMs: number }>();
  const durationMs = Math.round((endTime - startTime) / 1000);
  const intervalMs = Math.max(16, Math.ceil(durationMs / budget.diagnosticEntries));
  const busyMs = new Array<number>(Math.ceil(durationMs / intervalMs)).fill(0);
  let time = 0;
  for (const [i, id] of samples.entries()) {
    time += timeDeltas[i] ?? 0;
    if (frames.get(id)?.functionName === '(idle)') continue;
    const total = totals.get(id) ?? { us: 0, firstMs: Math.round(time / 1000) };
    const us = Math.max(0, timeDeltas[i + 1] ?? endTime - startTime - time);
    total.us += us;
    // A sample represents the period until the next sample. Split it across adjacent intervals.
    const stop = Math.min(durationMs, (time + us) / 1000);
    for (let start = Math.max(0, time / 1000); start < stop;) {
      const index = Math.floor(start / intervalMs);
      const end = Math.min(stop, (index + 1) * intervalMs);
      busyMs[index] += end - start;
      start = end;
    }
    totals.set(id, total);
  }
  const hotspots = [...totals].sort((a, b) => b[1].us - a[1].us).slice(0, budget.diagnosticEntries).flatMap(([id, sample]) => {
    const frame = frames.get(id);
    if (!frame) return [];
    const position: Position = { url: diagnosticUrl(frame.url), line: frame.lineNumber + 1, column: frame.columnNumber + 1 };
    return [{ name: diagnosticText(frame.functionName).slice(0, budget.titleChars), firstMs: sample.firstMs, selfMs: Math.round(sample.us / 1000), position }];
  });
  return { durationMs, hotspots, memory, cpuTimeline: { intervalMs, busyMs: busyMs.map(Math.round) } };
}

/** Target-scoped CPU sampling. Chromium Tracing.start records the entire browser, including other sessions. */
export class PerformanceTrace {
  private timer?: NodeJS.Timeout;
  private finished?: Promise<Awaited<ReturnType<typeof cpuProfile>> | undefined>;
  private started?: Promise<void>;
  private before?: Memory;
  private startTime = 0;

  constructor(private readonly cdp: CDPSession) {}

  async start() {
    this.started = (async () => {
      this.before = await measureMemory(this.cdp);
      await this.cdp.send('Profiler.enable');
      this.startTime = Date.now();
      await this.cdp.send('Profiler.start');
    })();
    await this.started;
    if (!this.finished) {
      this.timer = setTimeout(() => { void this.stop(); }, budget.traceDurationMs);
      this.timer.unref();
    }
    return { startedAt: new Date(this.startTime).toISOString(), maxDurationMs: budget.traceDurationMs };
  }

  stop() {
    clearTimeout(this.timer);
    return this.finished ??= this.started!.then(() => cpuProfile(this.cdp)).catch(() => undefined)
      .finally(() => this.cdp.send('Profiler.disable').catch(() => undefined));
  }

  async report(map?: MapFrame) {
    const profile = await this.stop();
    if (!profile) return;
    return {
      since: this.startTime,
      durationMs: profile.durationMs,
      cpuTimeline: profile.cpuTimeline,
      hotspots: profile.hotspots.map(sample => ({ ...sample, original: map?.(sample.position) })),
      memory: profile.memory, memoryDelta: memoryDelta(this.before, profile.memory),
    };
  }
}
