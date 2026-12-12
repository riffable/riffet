#!/usr/bin/env node
// Records a Perfetto trace of the Android app while you use it, then prints its main-thread frame
// times. Usage: node scripts/android-frame-trace.mjs [seconds=10] [package=io.github.riffable.android.benchmark]
// Replay a local trace without adb: node scripts/android-frame-trace.mjs --replay <file> [package]
// Compare a debug build only against another debug build; release frames are several times faster.
// Append --check-tempo for a paired cold start or --check-tempo=INDEX_WRITE,PREFETCH_BUILD for a specific journey.
import { tempoCheck, tempoReport } from './android-tempo.mjs';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const options = process.argv.slice(2);
const required = tempoCheck(options);
const args = options.filter(arg => arg !== '--check-tempo' && !arg.startsWith('--check-tempo='));
const replay = args[0] === '--replay';
const seconds = replay ? 0 : Number(args[0] ?? 10);
const app = args[replay ? 2 : 1] ?? 'io.github.riffable.android.benchmark';
if (!/^[a-zA-Z0-9_.]+$/.test(app)) throw new Error('Invalid package');
if (replay && !args[1]) throw new Error('Expected --replay <file> [package]');
const local = replay ? resolve(args[1]) : record();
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

// A suspendable task spans a process track. Its content-drawn and outcome markers
// are ordinary thread sections. Keep the process identity when a capture spans relaunches.
const tempo = query(`
select p.upid as process, round((s.ts-(select start_ts from trace_bounds))/1e6,2) as at_ms,
       case s.name
         when 'riffet.open' then 'SESSION_OPEN.run'
         when 'riffet.sync.build' then 'SYNC_BUILD.run'
         when 'riffet.cache.load' then 'CACHE_LOAD.run'
         when 'riffet.cache.meta' then 'CACHE_LOAD.meta'
         when 'riffet.cache.read' then 'CACHE_LOAD.read'
         when 'riffet.cache.replay' then 'CACHE_LOAD.replay'
         when 'riffet.cache.save' then 'CACHE_SAVE.run'
         when 'client.present' then 'PRESENT.run'
         when 'riffet.markdown.prepare' then 'MARKDOWN.run'
         when 'riffet.timeline.layout' then 'TIMELINE_LAYOUT.run'
         else substr(s.name, length('riffet.tempo.')+1)
       end as task,
       case when s.dur >= 0 then s.dur/1e6 end as elapsed_ms
from slice s
left join process_track pt on pt.id=s.track_id
left join thread_track tt on tt.id=s.track_id
left join thread t using(utid)
join process p on p.upid=coalesce(pt.upid,t.upid)
where p.name='${app}' and (s.name glob 'riffet.tempo.*' or s.name in
  ('riffet.open','riffet.sync.build','riffet.cache.load','riffet.cache.save',
   'riffet.cache.meta','riffet.cache.read','riffet.cache.replay',
   'client.present','riffet.markdown.prepare','riffet.timeline.layout'))
order by s.ts;
`);
if (tempo.includes('\n')) console.log('Tempo tasks (elapsed time includes suspension)\n' + tempo);
const report = tempoReport(tempo, required);
if (report.summary.length) {
  console.log('Tempo budget report (ms, wait excluded)');
  console.table(report.summary);
}
if (report.problems.length) {
  console.error('Tempo check failed\n' + report.problems.join('\n'));
  process.exitCode = 2;
}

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

// Only match complete single-pointer dispatch intervals on the same thread and device.
// Report the full length of overlapping work, including frames that straddle a boundary.
if (frames.length) {
  const touch = query(`
with
  events as materialized (
    select p.upid,t.utid,t.tid=p.pid as main,s.id,s.ts,s.ts+s.dur as end_ts,s.dur,s.name
    from slice s join thread_track tt on s.track_id=tt.id join thread t using(utid) join process p using(upid)
    where p.name='${app}' and s.dur>0 and (
      s.name glob 'dispatchInputEvent MotionEvent ACTION_* deviceId=*'
      or s.name glob 'WebViewFunctor::draw*'
      or (s.depth=0 and s.name glob 'Choreographer#doFrame*'))
  ),
  input as (
    select *,substr(name,instr(name,'deviceId=')) as device
    from events where main and (name glob '* ACTION_DOWN *' or name glob '* ACTION_UP *' or name glob '* ACTION_CANCEL *')
  ),
  edges as (
    select *, lead(ts) over win as next_ts, lead(name) over win as next_name
    from input
    window win as (partition by utid,substr(device,1,instr(device||' ',' ')-1) order by ts,id)
  ),
  gestures as (
    select upid,ts,next_ts as end_ts from edges
    where name glob '* ACTION_DOWN *' and (next_name glob '* ACTION_UP *' or next_name glob '* ACTION_CANCEL *')
  ),
  work as (
    select *, exists(select 1 from gestures g
      where g.upid=e.upid and g.ts<e.end_ts and e.ts<g.end_ts) as touching
    from events e where (main and name glob 'Choreographer#doFrame*') or name glob 'WebViewFunctor::draw*'
  )
select (select count(*) from gestures) as gestures,
  (select count(*) from edges) - 2*(select count(*) from gestures) as unmatched_edges,
  round(max(case when name glob 'Choreographer#doFrame*' and touching then dur end)/1e6,2) as max_touch_frame_ms,
  round(max(case when name glob 'WebViewFunctor::draw*' then dur end)/1e6,2) as max_webview_ms,
  round(max(case when name glob 'WebViewFunctor::draw*' and touching then dur end)/1e6,2) as max_touch_webview_ms
from work;
`);
  console.log('Touch dispatch intervals and longest overlapping slices (ms)\n' + touch);
}

const loss = query(`
select name, severity, sum(value) as total from stats
where value > 0 and (severity='data_loss' or name in ('traced_buf_bytes_overwritten','traced_chunks_discarded'))
group by name, severity order by name;
`);
if (loss.includes('\n')) {
  console.warn('Trace buffer diagnostics\n' + loss);
  if (loss.includes('data_loss') || loss.includes('traced_buf_bytes_overwritten')) {
    console.warn('Trace data lost. Shorten the recording before comparing entire gestures.');
    process.exitCode = 2;
  }
}

// A display frame can contain multiple layers. Preserve the layer and reason, avoid a combined rate.
try {
  const rows = query(`
select a.layer_name, a.jank_type, count(*) as samples
from actual_frame_timeline_slice a join process p using (upid)
where p.name = '${app}' and a.dur > 0
group by a.layer_name, a.jank_type order by samples desc;
`);
  console.log(rows.includes('\n') ? rows : 'FrameTimeline unavailable for this capture');
} catch {
  console.warn('FrameTimeline query unavailable. Inspect the saved trace with a current trace processor.');
}
