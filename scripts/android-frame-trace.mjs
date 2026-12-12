#!/usr/bin/env node
// Records a Perfetto trace of the Android app while you use it, then prints its main-thread frame
// times. Usage: node scripts/android-frame-trace.mjs [seconds=10] [package=io.github.riffable.android.benchmark]
// Compare a debug build only against another debug build; release frames are several times faster.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const seconds = Number(process.argv[2] ?? 10);
const app = process.argv[3] ?? 'io.github.riffable.android.benchmark';
if (!/^[a-zA-Z0-9_.]+$/.test(app) || !Number.isFinite(seconds) || seconds <= 0) throw new Error('Invalid package or duration');
const work = mkdtempSync(join(tmpdir(), 'riffet-trace-'));
const device = `/data/misc/perfetto-traces/riffet-${Date.now()}.pftrace`;
const local = join(work, 'trace.pftrace');

const config = `
buffers { size_kb: 65536 fill_policy: RING_BUFFER }
data_sources { config { name: "linux.ftrace" ftrace_config {
  ftrace_events: "sched/sched_switch"
  atrace_categories: "gfx" atrace_categories: "view" atrace_categories: "input"
  atrace_apps: "${app}" } } }
data_sources { config { name: "linux.process_stats" } }
data_sources { config { name: "android.surfaceflinger.frametimeline" } }
duration_ms: ${seconds * 1000}
`;

console.log(`Recording ${seconds}s — use the app now.`);
// End the config on the device. Some remote adb transports never forward stdin EOF.
const deviceConfig = `/data/local/tmp/${device.split('/').at(-1)}.txt`;
const localConfig = join(work, 'trace.txt');
writeFileSync(localConfig, config);
try {
  execFileSync('adb', ['push', localConfig, deviceConfig], { stdio: 'ignore' });
  execFileSync('adb', ['shell', `cat ${deviceConfig} | perfetto --txt -c - -o ${device}`], { stdio: 'inherit' });
  execFileSync('adb', ['pull', device, local], { stdio: 'ignore' });
} finally {
  execFileSync('adb', ['shell', 'rm', '-f', device, deviceConfig]);
}

const prebuilts = join(homedir(), '.local/share/perfetto/prebuilts');
const processor = [
  ...(existsSync(prebuilts) ? readdirSync(prebuilts).filter(name => name.startsWith('trace_processor_shell')).map(name => join(prebuilts, name)) : []),
  'trace_processor_shell',
].find(candidate => {
  try { execFileSync(candidate, ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
});
if (!processor) {
  console.log(`Trace saved to ${local}. Open it in https://ui.perfetto.dev (trace_processor_shell not found).`);
  process.exit(0);
}

const query = join(work, 'frames.sql');
writeFileSync(query, `
select round(s.dur / 1e6, 3) as ms from slice s
join thread_track tt on s.track_id = tt.id join thread t using (utid) join process p using (upid)
where p.name = '${app}' and t.tid = p.pid and s.dur > 0 and s.depth = 0 and s.name like 'Choreographer#doFrame%'
order by s.ts;
`);
const frames = execFileSync(processor, ['-q', query, local], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  .split('\n').slice(1).filter(line => line.trim()).map(Number).filter(Number.isFinite);
if (!frames.length) {
  console.warn('No complete doFrame slices for this process. Check the package and repeat the interaction.');
  process.exitCode = 2;
}
const over = limit => frames.filter(ms => ms > limit).length;
console.log(`${frames.length} main-thread doFrame slices · >16ms ${over(16)} · >32ms ${over(32)} · >100ms ${over(100)}`);
console.log(`in order (ms): ${frames.join(' ')}`);
console.log(`trace: ${local}`);

// A display frame can contain multiple layers. Preserve the layer and reason, avoid a combined rate.
const layers = join(work, 'layers.sql');
writeFileSync(layers, `
select a.layer_name, a.jank_type, count(*) as samples,
  (select sum(value) from stats where name = 'traced_buf_bytes_overwritten') as overwritten_bytes
from actual_frame_timeline_slice a join process p using (upid)
where p.name = '${app}' and a.dur > 0
group by a.layer_name, a.jank_type order by samples desc;
`);
try {
  const rows = execFileSync(processor, ['-q', layers, local], { encoding: 'utf8' }).trim();
  console.log(rows.includes('\n') ? rows : 'FrameTimeline unavailable for this capture');
  if (rows.split('\n').slice(1).some(row => Number(row.split(',').at(-1)) > 0)) {
    console.warn('The trace buffer wrapped. Shorten the recording before comparing entire gestures.');
    process.exitCode = 2;
  }
} catch {
  console.warn('FrameTimeline query unavailable. Inspect the saved trace with a current trace processor.');
}
