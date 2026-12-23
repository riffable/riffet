/** A8: a deliberately narrow read-only Settings → offline calculator benchmark. */
import { screenReader, type ReaderOptions } from './probe-android-read.js';
import { calculator, settings, probeDevice, type ProbeDevice } from './probe-android-device.js';

interface Transfer extends ProbeDevice, ReaderOptions {
  mode: 'local' | 'cold' | 'warm';
  multiplier: number;
}

export async function runTransfer(options: Transfer) {
  const { mode, multiplier } = options;
  if (!Number.isInteger(multiplier) || multiplier < 2 || multiplier > 9) throw Error('Expected multiplier 2–9');
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  const { observeSettings, calculate } = probeDevice(options);
  async function reading() {
    const value = (await observeSettings()).field('自动息屏').value;
    const minutes = /^([1-9]\d?)\s*分钟$/.exec(value);
    if (!minutes) throw Error('Expected a visible whole-minute setting');
    return minutes[1]!;
  }
  const { read, decisions, close } = screenReader(options);
  try {
    const minutes = await reading();
    if (mode === 'warm') {
      const seen = await read(settings, 'Read 自动息屏 on the Display screen. Return only its displayed minutes as digits.');
      if (seen !== minutes || await reading() !== minutes) throw Error('Source changed or disagrees');
    }
    const verified = await calculate(Number(minutes), '×', multiplier, start, mode === 'local' ? undefined :
      () => read(calculator, `Check this is a blank calculator. Return the exact visible key labels to multiply ${minutes} by ${multiplier}, concatenated. Exclude equals and clear.`));
    return { mode, minutes, ...verified, decisions, totalMs: elapsed() };
  } finally { await close(); }
}
