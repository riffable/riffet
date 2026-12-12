#!/usr/bin/env node
// Records a Perfetto trace of the Android app while you use it, then prints its main-thread frame
// times. Usage: node scripts/android-frame-trace.mjs [seconds=10] [package=io.github.riffable.android.benchmark]
// Replay a local trace without adb: node scripts/android-frame-trace.mjs --replay <file> [package]
// Compare a debug build only against another debug build; release frames are several times faster.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const replay = process.argv[2] === '--replay';
const seconds = replay ? 0 : Number(process.argv[2] ?? 10);
const app = process.argv[replay ? 4 : 3] ?? 'io.github.riffable.android.benchmark';
if (!/^[a-zA-Z0-9_.]+$/.test(app)) throw new Error('Invalid package');
if (replay && !process.argv[3]) throw new Error('Expected --replay <file> [package]');
const local = replay ? resolve(process.argv[3]) : record();
if (!existsSync(local)) throw new Error('Trace file not found');

function record() {
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('Invalid duration');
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
  return local;
}

const prebuilts = join(homedir(), '.local/share/perfetto/prebuilts');
const processor = [
  ...(existsSync(prebuilts) ? readdirSync(prebuilts).filter(name => name.startsWith('trace_processor_shell')).map(name => join(prebuilts, name)) : []),
  'trace_processor_shell',
].find(candidate => {
  try { execFileSync(candidate, ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
});
if (!processor) {
  console.log(`trace: ${local} (trace_processor_shell not found)`);
  process.exit(replay ? 2 : 0);
}

function query(sql) {
  return execFileSync(processor, ['-Q', sql, local], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

const frames = query(`
select round(s.dur / 1e6, 3) as ms from slice s
join thread_track tt on s.track_id = tt.id join thread t using (utid) join process p using (upid)
where p.name = '${app}' and t.tid = p.pid and s.dur > 0 and s.depth = 0 and s.name like 'Choreographer#doFrame%'
order by s.ts;
`).split('\n').slice(1).filter(line => line.trim()).map(Number).filter(Number.isFinite);
if (!frames.length) {
  console.warn('No complete doFrame slices for this process. Check the package and repeat the interaction.');
  process.exitCode = 2;
}
const over = limit => frames.filter(ms => ms > limit).length;
console.log(`${frames.length} main-thread doFrame slices · >16ms ${over(16)} · >32ms ${over(32)} · >100ms ${over(100)}`);
console.log(`in order (ms): ${frames.join(' ')}`);
console.log(`trace: ${local}`);

// postAndWait often waits for the *previous* draw. Intersect time intervals in the
// same process instead of pairing vsync ids. Some devices omit RenderThread names.
// The nested columns can overlap and must never be summed. Keep app content out of the report.
if (frames.length) {
  const waits = query(`
with
  events as materialized (
    select p.upid, t.tid = p.pid as main, t.utid, s.ts, s.ts+s.dur as end_ts, s.dur, s.name
    from slice s join thread_track tt on s.track_id=tt.id join thread t using(utid) join process p using(upid)
    where p.name='${app}' and s.dur > 0 and (
      s.name in ('postAndWait','flush layers','flush commands','CreateGraphicsPipeline')
      or s.name glob 'WebViewFunctor::*' or (s.depth=0 and s.name glob 'DrawFrame*'))
  ),
  waits as (select * from events where main and name='postAndWait' order by dur desc limit 5),
  render as (select * from events where not main and utid in
    (select utid from events where not main and name glob 'DrawFrame*')),
  overlaps as (
    select w.upid,w.ts,w.dur,r.name,(min(w.end_ts,r.end_ts)-max(w.ts,r.ts))/1e6 as ms
    from waits w left join render r on w.upid=r.upid and r.ts<w.end_ts and r.end_ts>w.ts
  )
select round((ts-(select start_ts from trace_bounds))/1e6,2) as at_ms,
       round(dur/1e6,2) as ui_wait_ms,
       round(sum(case when name glob 'DrawFrame*' then ms end),2) as draw_ms,
       round(sum(case when name='flush layers' then ms end),2) as layers_ms,
       round(sum(case when name='flush commands' then ms end),2) as commands_ms,
       round(sum(case when name='CreateGraphicsPipeline' then ms end),2) as pipeline_ms,
       round(sum(case when name glob 'WebViewFunctor::draw*' then ms end),2) as webview_draw_ms
from overlaps group by upid,ts,dur order by dur desc;
`);
  console.log(waits.includes('\n') ? 'Longest postAndWait intervals and overlapping render work (ms)\n' + waits : 'No postAndWait intervals recorded');
}

// A display frame can contain multiple layers. Preserve the layer and reason, avoid a combined rate.
try {
  const rows = query(`
select a.layer_name, a.jank_type, count(*) as samples,
  (select sum(value) from stats where name = 'traced_buf_bytes_overwritten') as overwritten_bytes
from actual_frame_timeline_slice a join process p using (upid)
where p.name = '${app}' and a.dur > 0
group by a.layer_name, a.jank_type order by samples desc;
`);
  console.log(rows.includes('\n') ? rows : 'FrameTimeline unavailable for this capture');
  if (rows.split('\n').slice(1).some(row => Number(row.split(',').at(-1)) > 0)) {
    console.warn('The trace buffer wrapped. Shorten the recording before comparing entire gestures.');
    process.exitCode = 2;
  }
} catch {
  console.warn('FrameTimeline query unavailable. Inspect the saved trace with a current trace processor.');
}
