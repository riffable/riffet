import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function timeProfile({ device, seconds, dsym }, log = () => {}) {
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('Expected a positive recording duration');
  const xctrace = (...args) => execFileSync('xcrun', ['xctrace', ...args], { encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'ignore'] });
  const target = device ?? /== Devices ==\n[^\n]*\n.*?\(([0-9A-F-]{20,})\)/s.exec(xctrace('list', 'devices'))?.[1];
  if (!target) throw new Error('No connected iPhone found. Connect and unlock it, or pass --device <udid>.');

  log(`\n[Device] Recording ${seconds}s Time Profiler on ${target}...`);
  const dir = mkdtempSync(join(tmpdir(), 'riffet-ios-gate-'));
  let input = join(dir, 'main.trace');
  let xml;
  try {
    xctrace('record', '--template', 'Time Profiler', '--device', target, '--attach', 'Riffet', '--time-limit', `${seconds}s`, '--output', input);
    if (dsym) {
      const sym = join(dir, 'symbolicated.trace');
      xctrace('symbolicate', '--input', input, '--output', sym, '--dsym', dsym);
      input = sym;
    }
    // A repeated export can recover a crashed xctrace. Empty successful exports are missing evidence.
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        xml = xctrace('export', '--input', input, '--xpath', '/trace-toc/run[@number="1"]/data/table[@schema="time-profile"]');
        break;
      } catch (err) {
        if (attempt === 3) throw err;
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const threads = new Map();
  const frames = new Map();
  const stacks = new Map();
  const mainSamples = [];
  let sampleRows = 0;
  let validSamples = 0;
  for (const row of xml.split('<row>').slice(1)) {
    sampleRows += 1;
    const thread = /<thread id="(\d+)" fmt="([^"]*)"/.exec(row);
    if (thread) threads.set(thread[1], thread[2]);
    const threadName = thread?.[2] ?? threads.get(/<thread ref="(\d+)"/.exec(row)?.[1]);
    for (const [, id, name] of row.matchAll(/<frame id="(\d+)" name="([^"]*)"/g)) frames.set(id, name);
    const stack = /<backtrace id="(\d+)"[^>]*>(.*?)<\/backtrace>/s.exec(row);
    if (stack) stacks.set(stack[1], [...stack[2].matchAll(/<frame (?:id|ref)="(\d+)"/g)].map((m) => m[1]));
    const ids = stack ? stacks.get(stack[1]) : stacks.get(/<backtrace ref="(\d+)"/.exec(row)?.[1]);
    if (!threadName || !ids?.length || ids.some((id) => !frames.has(id))) continue;
    validSamples += 1;
    if (/^(Main Thread|com\.apple\.main-thread)/.test(threadName)) {
      const time = Number(/<sample-time[^>]*>(\d+)</.exec(row)?.[1]);
      mainSamples.push({ time, names: [...new Set(ids.map((id) => frames.get(id)))] });
    }
  }

  const validTrace = validSamples > 0 && validSamples === sampleRows;
  const traceSummary = `Decoded ${validSamples}/${sampleRows} Time Profiler sample rows`;
  return { target, sampleRows, validSamples, validTrace, traceSummary, mainSamples };
}
