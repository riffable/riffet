import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { nativeProcessAvailable, probe, snapshot } from '../apps/server/src/process/index.js';

const { values } = parseArgs({options: {
  strict: { type: 'boolean' }, samples: { type: 'string', default: '1000' },
  'minimum-processes': { type: 'string', default: '10000' },
}});
const samples = Number(values.samples), minimum = Number(values['minimum-processes']);
if (!nativeProcessAvailable || !Number.isSafeInteger(samples) || samples < 1 || !Number.isSafeInteger(minimum) || minimum < 1) {
  throw new Error('Build the native module and specify positive integer sample and process counts');
}
const self = await probe(process.pid);
if (self.kind !== 'found') throw new Error('Could not establish the reference process');
const expectedStart = self.start;
let missing = 0, minRows = Infinity, maxRows = 0;
const probeTimes: number[] = [], scanTimes: number[] = [], concurrentTimes: number[] = [];
async function single(result: number[]) {
  const t = performance.now();
  const row = await probe(process.pid);
  if (row.kind !== 'found' || row.start !== expectedStart) missing++;
  result.push(performance.now() - t);
}
async function scan(measure: boolean) {
  const t = performance.now();
  const [a, b] = await Promise.all([snapshot(), snapshot()]);
  if (measure) scanTimes.push(performance.now() - t);
  if (!a || a !== b || !a.complete || a.rows.get(process.pid)?.start !== expectedStart) { missing++; return; }
  minRows = Math.min(minRows, a.rows.size);
  maxRows = Math.max(maxRows, a.rows.size);
}
for (let i = 0; i < 10; ++i) await scan(false);
const rss = process.memoryUsage.rss();
let peak = rss;
for (let i = 0; i < samples; ++i) await single(probeTimes);
const cpu = process.cpuUsage();
for (let i = 0; i < samples; ++i) {
  await Promise.all([scan(true), single(concurrentTimes)]);
  peak = Math.max(peak, process.memoryUsage.rss());
}
const usage = process.cpuUsage(cpu);
function report(data: number[]) {
  data.sort((a, b) => a - b);
  const percentile = (p: number) => Number(data[Math.ceil(p * data.length) - 1]!.toFixed(3));
  return { p50: percentile(.5), p95: percentile(.95), p99: percentile(.99) };
}
const singleMs = report(probeTimes), concurrentMs = report(concurrentTimes), snapshotMs = report(scanTimes);
const cpuMs = (usage.user + usage.system) / 1000 / samples;
const rssMiB = (peak - rss) / 1024 ** 2;
const gates = { enoughSamples: samples >= 1000, enoughProcesses: Number.isFinite(minRows) && minRows >= minimum,
  correct: missing === 0, probe: singleMs.p99 <= 5 && concurrentMs.p99 <= 5, snapshot: snapshotMs.p99 <= 150,
  cpu: cpuMs <= 100, memory: rssMiB <= 32 };
console.log(JSON.stringify({ platform: process.platform, arch: process.arch, samples, minimum, minRows, maxRows, missing,
  singleMs, concurrentMs, snapshotMs, cpuMs, rssMiB, gates }, null, 2));
if (values.strict && !Object.values(gates).every(Boolean)) process.exitCode = 1;
